import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type {
  BridgeJobError,
  BridgeJobResult,
  BridgeJobResultItem,
  BridgeRequest
} from '@shared/bridge/bridge-contract.js';
import {
  BRIDGE_DEFAULT_ALLOWED_OUTPUT_ROOT,
  BRIDGE_DEFAULT_DIR,
  BRIDGE_ERROR_SCHEMA,
  BRIDGE_POLL_INTERVAL_MS,
  BRIDGE_RESULT_SCHEMA,
  bridgeProjectCode,
  bridgeRequestSchema,
  sanitizeBridgeJobIdFallback,
  validateBridgeUrl
} from '@shared/bridge/bridge-contract.js';
import { sanitizeFilename } from '@shared/utils/filename.js';
import { safeUiText } from '@shared/utils/ui-error.js';
import type { QueueJob } from '@shared/types/domain.js';
import type { ProjectRepository } from '../database/repositories/project-repository.js';
import type { MediaSourceRepository } from '../database/repositories/media-source-repository.js';
import { isInside } from '../files/path-containment.js';
import type { InputService } from '../input/input-service.js';
import type { Logger } from '../logging/logger.js';
import type { ProjectService } from '../projects/project-service.js';
import type { QueueManager } from '../queue/queue-manager.js';
import type { SettingsService } from '../settings/settings-service.js';
import type { PathService } from '../storage/path-service.js';

export interface BridgePaths {
  bridgeDir: string;
  inboxDir: string;
  processingDir: string;
  outboxDir: string;
  failedDir: string;
  allowedOutputRoot: string;
  explicitlyConfigured: boolean;
}

export function resolveBridgePaths(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: { bridgeDir?: string; allowedOutputRoot?: string }
): BridgePaths {
  const envBridge = env.TUBMEDIA_BRIDGE_DIR?.trim();
  const explicitBridge = explicit?.bridgeDir?.trim();
  const bridgeDir = explicitBridge || envBridge || BRIDGE_DEFAULT_DIR;
  const resolvedBridge = resolve(bridgeDir);
  const envAllowedRoot = env.TUBMEDIA_BRIDGE_ALLOWED_OUTPUT_ROOT?.trim();
  const allowedOutputRoot =
    explicit?.allowedOutputRoot?.trim() ||
    envAllowedRoot ||
    (envBridge ? dirname(resolvedBridge) : BRIDGE_DEFAULT_ALLOWED_OUTPUT_ROOT);
  return {
    bridgeDir,
    inboxDir: join(bridgeDir, 'inbox'),
    processingDir: join(bridgeDir, 'processing'),
    outboxDir: join(bridgeDir, 'outbox'),
    failedDir: join(bridgeDir, 'failed'),
    allowedOutputRoot,
    explicitlyConfigured: Boolean(explicitBridge || envBridge)
  };
}

export function validateBridgeOutputDir(
  rawOutputDir: string,
  allowedOutputRoot: string,
  bridgeDir: string
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
  const value = rawOutputDir.trim();
  if (!value || value.includes('\0')) {
    return { ok: false, reason: 'output_dir không hợp lệ hoặc chứa ký tự rỗng.' };
  }
  if (/^\\\\[?.]\\/.test(value)) {
    return { ok: false, reason: `Không cho phép đường dẫn thiết bị Windows trong output_dir: ${value}` };
  }
  if (!isAbsolute(value)) {
    return { ok: false, reason: `output_dir phải là đường dẫn tuyệt đối: ${value}` };
  }
  const segments = value.split(/[\\/]+/);
  if (segments.includes('..')) {
    return { ok: false, reason: `Chặn path traversal (..) trong output_dir: ${value}` };
  }
  const resolvedRoot = resolve(allowedOutputRoot);
  const resolvedTarget = resolve(value);
  if (!isInside(resolvedRoot, resolvedTarget)) {
    return {
      ok: false,
      reason: `output_dir phải nằm trong ${resolvedRoot}: ${resolvedTarget}`
    };
  }
  if (resolvedRoot.toLowerCase() === resolvedTarget.toLowerCase()) {
    return {
      ok: false,
      reason: `output_dir phải là thư mục con bên trong ${resolvedRoot}, không được ghi trực tiếp vào thư mục gốc.`
    };
  }
  if (isInside(resolve(bridgeDir), resolvedTarget)) {
    return {
      ok: false,
      reason: `output_dir không được nằm bên trong thư mục cầu nối ${bridgeDir}`
    };
  }
  return { ok: true, resolvedPath: resolvedTarget };
}

export type ParsedBridgeValidation =
  | {
      ok: true;
      request: BridgeRequest;
      resolvedOutputDir: string;
      cleanUrls: string[];
    }
  | {
      ok: false;
      safeJobId: string;
      errors: string[];
    };

export function parseAndValidateBridgeRequest(
  rawText: string,
  options: { fallbackJobId: string; paths: BridgePaths }
): ParsedBridgeValidation {
  const fallbackSafeId = sanitizeBridgeJobIdFallback(options.fallbackJobId);
  const cleanJson = rawText.replace(/^\uFEFF/, '');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleanJson) as unknown;
  } catch (error) {
    return {
      ok: false,
      safeJobId: fallbackSafeId,
      errors: [`JSON không hợp lệ: ${error instanceof Error ? error.message : String(error)}`]
    };
  }

  const candidateJobId =
    parsedJson && typeof parsedJson === 'object' && typeof (parsedJson as { job_id?: unknown }).job_id === 'string'
      ? (parsedJson as { job_id: string }).job_id.trim()
      : '';
  const schemaCheck = bridgeRequestSchema.safeParse(parsedJson);
  if (!schemaCheck.success) {
    const errors = schemaCheck.error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`);
    const safeFromSchema =
      candidateJobId && /^[A-Za-z0-9._-]+$/.test(candidateJobId) && !candidateJobId.includes('..')
        ? candidateJobId
        : fallbackSafeId;
    return { ok: false, safeJobId: safeFromSchema, errors };
  }

  const request = schemaCheck.data;
  const dirCheck = validateBridgeOutputDir(
    request.output_dir,
    options.paths.allowedOutputRoot,
    options.paths.bridgeDir
  );
  if (!dirCheck.ok) {
    return { ok: false, safeJobId: request.job_id, errors: [dirCheck.reason] };
  }

  const cleanUrls: string[] = [];
  const urlErrors: string[] = [];
  for (const rawUrl of request.urls) {
    const checked = validateBridgeUrl(rawUrl);
    if (checked.ok) cleanUrls.push(checked.url);
    else urlErrors.push(checked.reason);
  }
  if (urlErrors.length > 0 || cleanUrls.length === 0) {
    return {
      ok: false,
      safeJobId: request.job_id,
      errors: urlErrors.length > 0 ? urlErrors : ['Danh sách urls không có liên kết http(s) hợp lệ.']
    };
  }

  return {
    ok: true,
    request: { ...request, urls: cleanUrls },
    resolvedOutputDir: dirCheck.resolvedPath,
    cleanUrls
  };
}

const TERMINAL_JOB_STATUSES = new Set<QueueJob['status']>(['completed', 'skipped', 'failed', 'cancelled']);
const BRIDGE_BLOCKING_PAUSE_CODES = new Set<string>([
  'COOKIES_EXPIRED',
  'AUTHENTICATION_REQUIRED',
  'BROWSER_COOKIE_DATABASE_LOCKED',
  'SOURCE_RATE_LIMITED',
  'DISK_FULL',
  'PERMISSION_DENIED',
  'TOOL_NOT_FOUND',
  'TOOL_HEALTH_CHECK_FAILED',
  'NETWORK_CIRCUIT_OPEN'
]);
const DEFAULT_BRIDGE_MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000;

function pickPrimaryBridgeErrorCode(jobs: QueueJob[]): string | undefined {
  const codes = jobs
    .map((job) => job.errorCode)
    .filter((code): code is string => typeof code === 'string' && code.length > 0);
  if (codes.includes('COOKIES_EXPIRED')) return 'COOKIES_EXPIRED';
  if (codes.includes('SOURCE_RATE_LIMITED')) return 'SOURCE_RATE_LIMITED';
  return codes[0];
}

async function writeJsonAtomic(targetPath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await rename(tmpPath, targetPath);
}

async function moveFileAtomic(sourcePath: string, targetPath: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await rename(sourcePath, targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV') throw error;
    const text = await readFile(sourcePath, 'utf8');
    const tmpTarget = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpTarget, text, 'utf8');
    await rename(tmpTarget, targetPath);
    await rm(sourcePath, { force: true });
  }
}

function isInboxCandidateFile(name: string): boolean {
  if (!name || name.startsWith('.')) return false;
  const lower = name.toLowerCase();
  if (lower.endsWith('.tmp')) return false;
  return lower.endsWith('.json');
}

export interface BridgeInboxDependencies {
  projectRepo: ProjectRepository;
  projects: ProjectService;
  input: InputService;
  queue: QueueManager;
  sources: MediaSourceRepository;
  settings: SettingsService;
  logger: Logger;
  paths: PathService;
}

export interface BridgeInboxOptions {
  bridgeDir?: string;
  allowedOutputRoot?: string;
  pollIntervalMs?: number;
  /** Thời gian tối đa Bridge chờ nền tảng đang cooldown SOURCE_RATE_LIMITED trước khi chốt biên lai lỗi/partial (mặc định 5 phút). */
  maxRateLimitWaitMs?: number;
}

export class BridgeInboxService {
  public readonly bridgePaths: BridgePaths;
  private readonly pollIntervalMs: number;
  private readonly maxRateLimitWaitMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private unsubscribeQueue: (() => void) | null = null;
  private inFlightPoll: Promise<void> | null = null;
  private hasActiveProcessing = false;
  private readonly rateLimitBlockedSince = new Map<string, number>();
  private stopped = false;
  private available = false;

  public constructor(
    private readonly deps: BridgeInboxDependencies,
    options: BridgeInboxOptions = {}
  ) {
    this.bridgePaths = resolveBridgePaths(process.env, {
      ...(options.bridgeDir ? { bridgeDir: options.bridgeDir } : {}),
      ...(options.allowedOutputRoot ? { allowedOutputRoot: options.allowedOutputRoot } : {})
    });
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? BRIDGE_POLL_INTERVAL_MS);
    this.maxRateLimitWaitMs = Math.max(50, options.maxRateLimitWaitMs ?? DEFAULT_BRIDGE_MAX_RATE_LIMIT_WAIT_MS);
  }

  public async start(): Promise<void> {
    this.stopped = false;
    if (!this.bridgePaths.explicitlyConfigured) {
      const hasDefaultRoot = await stat(this.bridgePaths.bridgeDir)
        .then((info) => info.isDirectory())
        .catch(() => false);
      if (!hasDefaultRoot) {
        this.available = false;
        return;
      }
    }
    try {
      await Promise.all([
        mkdir(this.bridgePaths.inboxDir, { recursive: true }),
        mkdir(this.bridgePaths.processingDir, { recursive: true }),
        mkdir(this.bridgePaths.outboxDir, { recursive: true }),
        mkdir(this.bridgePaths.failedDir, { recursive: true })
      ]);
      this.available = true;
    } catch (error) {
      this.available = false;
      this.deps.logger.warn(
        'bridge',
        'BRIDGE_DIR_UNAVAILABLE',
        `Không thể khởi tạo thư mục TubMedia Bridge tại ${this.bridgePaths.bridgeDir}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return;
    }

    if (!this.unsubscribeQueue) {
      this.unsubscribeQueue = this.deps.queue.onJobSettled(() => {
        if (!this.stopped && this.hasActiveProcessing) this.scheduleReconcile();
      });
    }

    await this.pollOnce();
    this.scheduleNextPoll();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }
    if (this.inFlightPoll) {
      await this.inFlightPoll.catch(() => undefined);
    }
  }

  private scheduleNextPoll(): void {
    if (this.stopped || !this.available || this.pollTimer) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.stopped) return;
      void this.pollOnce().finally(() => {
        this.scheduleNextPoll();
      });
    }, this.pollIntervalMs);
  }

  private scheduleReconcile(): void {
    if (this.stopped || !this.available || this.reconcileTimer || !this.hasActiveProcessing) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (this.stopped || !this.hasActiveProcessing) return;
      void this.reconcileOnly();
    }, 30);
  }

  private async reconcileOnly(): Promise<void> {
    if (!this.available || this.inFlightPoll) return;
    this.inFlightPoll = this.reconcileProcessing().finally(() => {
      this.inFlightPoll = null;
    });
    await this.inFlightPoll;
  }

  public async pollOnce(): Promise<void> {
    if (!this.available) return;
    if (this.inFlightPoll) {
      await this.inFlightPoll;
      return;
    }
    this.inFlightPoll = this.runPollCycle().finally(() => {
      this.inFlightPoll = null;
    });
    await this.inFlightPoll;
  }

  private async runPollCycle(): Promise<void> {
    await this.reconcileProcessing();
    if (this.stopped) return;
    await this.ingestInbox();
    if (this.stopped) return;
    await this.reconcileProcessing();
  }

  private async writeFailedRecord(
    safeJobId: string,
    sourceFile: string,
    errors: string[],
    extra?: Partial<Omit<BridgeJobError, 'schema' | 'job_id' | 'status' | 'error' | 'errors' | 'source_file' | 'failed_at'>>
  ): Promise<void> {
    const payload: BridgeJobError = {
      schema: BRIDGE_ERROR_SCHEMA,
      job_id: safeJobId,
      status: 'failed',
      error: errors.join(' | '),
      errors,
      source_file: sourceFile,
      failed_at: new Date().toISOString(),
      ...(extra ?? {})
    };
    const target = join(this.bridgePaths.failedDir, `${safeJobId}.error.json`);
    await writeJsonAtomic(target, payload);
  }

  private async ingestInbox(): Promise<void> {
    const entries = await readdir(this.bridgePaths.inboxDir, { withFileTypes: true }).catch(() => []);
    const files = entries
      .filter((entry) => entry.isFile() && isInboxCandidateFile(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of files) {
      if (this.stopped) return;
      const inboxFilePath = join(this.bridgePaths.inboxDir, fileName);
      const fallbackId = basename(fileName, extname(fileName));

      let rawText: string;
      try {
        rawText = await readFile(inboxFilePath, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') continue;
        await this.writeFailedRecord(sanitizeBridgeJobIdFallback(fallbackId), fileName, [
          `Không đọc được tệp lệnh: ${error instanceof Error ? error.message : String(error)}`
        ]);
        await rm(inboxFilePath, { force: true }).catch(() => undefined);
        continue;
      }

      const validation = parseAndValidateBridgeRequest(rawText, {
        fallbackJobId: fallbackId,
        paths: this.bridgePaths
      });
      if (!validation.ok) {
        await this.writeFailedRecord(validation.safeJobId, fileName, validation.errors);
        await rm(inboxFilePath, { force: true }).catch(() => undefined);
        this.deps.logger.warn(
          'bridge',
          'BRIDGE_JOB_REJECTED',
          `Từ chối lệnh Bridge ${fileName}: ${validation.errors.join(' | ')}`
        );
        continue;
      }

      const { request, resolvedOutputDir, cleanUrls } = validation;
      const processingPath = join(this.bridgePaths.processingDir, `${request.job_id}.json`);
      const alreadyProcessing = await stat(processingPath)
        .then((info) => info.isFile())
        .catch(() => false);
      if (alreadyProcessing) {
        await this.writeFailedRecord(`${request.job_id}.duplicate-${Date.now()}`, fileName, [
          `Lệnh ${request.job_id} đang được xử lý trong processing/.`
        ]);
        await rm(inboxFilePath, { force: true }).catch(() => undefined);
        continue;
      }

      await rm(join(this.bridgePaths.outboxDir, `${request.job_id}.done.json`), { force: true }).catch(
        () => undefined
      );
      await rm(join(this.bridgePaths.failedDir, `${request.job_id}.error.json`), { force: true }).catch(
        () => undefined
      );

      try {
        await moveFileAtomic(inboxFilePath, processingPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.writeFailedRecord(request.job_id, fileName, [
          `Không thể chuyển lệnh sang processing/: ${message}`
        ]);
        await rm(inboxFilePath, { force: true }).catch(() => undefined);
        continue;
      }

      try {
        await this.enqueueBridgeJob(request, resolvedOutputDir, cleanUrls);
        this.hasActiveProcessing = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger.error(
          'bridge',
          'BRIDGE_ENQUEUE_FAILED',
          `Không thể đưa lệnh Bridge ${request.job_id} vào hàng đợi: ${message}`
        );
        await this.writeFailedRecord(request.job_id, fileName, [message]);
        await rm(processingPath, { force: true }).catch(() => undefined);
      }
    }
  }

  private async enqueueBridgeJob(
    request: BridgeRequest,
    resolvedOutputDir: string,
    cleanUrls: string[]
  ): Promise<void> {
    const writableOutput = await this.deps.paths.ensureWritable(resolvedOutputDir);
    const appSettings = this.deps.settings.get();
    const resources = this.deps.settings.profiles().resources;
    const defaultResourceId =
      resources.find((profile) => profile.id === appSettings.defaultResourceProfileId)?.id ??
      resources[0]?.id ??
      'resource-balanced';

    const code = bridgeProjectCode(request.job_id);
    const existing = this.deps.projectRepo.getByCode(code);
    if (existing) {
      this.deps.queue.prepareProject(existing.id);
    }

    const commonProject = {
      name: `[Bridge · ${request.requester}] ${request.job_id}`,
      code,
      description: `Lệnh tải tự động từ ${request.requester} (${request.job_id}) · ${cleanUrls.length} liên kết.`,
      sourceFolder: writableOutput.path,
      tempFolder: join(writableOutput.path, '_yt_tmp'),
      outputFolder: writableOutput.path,
      finalFileName: sanitizeFilename(`bridge-${request.job_id}`, 'bridge-download'),
      qualityProfileId: 'quality-highest',
      resourceProfileId: defaultResourceId
    };

    const project = existing
      ? await this.deps.projects.update(existing.id, commonProject)
      : await this.deps.projects.create(commonProject);

    this.deps.input.import(project.id, cleanUrls.join('\n'), 'replace');
    const enqueued = this.deps.queue.enqueueDownloads(project.id, {
      jobInputDefaults: {
        bridgeJob: true,
        bridgeJobId: request.job_id,
        bridgeRequester: request.requester,
        bridgeMinHeight: request.min_height,
        bridgePreferredContainer: request.preferred_container,
        bridgeAudioMode: request.audio_mode
      }
    });

    this.deps.logger.info(
      'bridge',
      'BRIDGE_JOB_ENQUEUED',
      `Đã nhận lệnh Bridge ${request.job_id} từ ${request.requester}: ${enqueued.length} tác vụ tải → ${writableOutput.path}.`,
      {
        projectId: project.id,
        metadata: {
          jobId: request.job_id,
          requester: request.requester,
          outputDir: writableOutput.path,
          urlCount: cleanUrls.length
        }
      }
    );
  }

  private async reconcileProcessing(): Promise<void> {
    const entries = await readdir(this.bridgePaths.processingDir, { withFileTypes: true }).catch(() => []);
    const files = entries
      .filter((entry) => entry.isFile() && isInboxCandidateFile(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    let remainingProcessing = 0;

    for (const fileName of files) {
      if (this.stopped) return;
      const processingPath = join(this.bridgePaths.processingDir, fileName);
      const fallbackId = basename(fileName, extname(fileName));

      let rawText: string;
      try {
        rawText = await readFile(processingPath, 'utf8');
      } catch {
        continue;
      }

      const validation = parseAndValidateBridgeRequest(rawText, {
        fallbackJobId: fallbackId,
        paths: this.bridgePaths
      });
      if (!validation.ok) {
        await this.writeFailedRecord(validation.safeJobId, fileName, validation.errors);
        await rm(processingPath, { force: true }).catch(() => undefined);
        continue;
      }

      const { request, resolvedOutputDir } = validation;
      const project = this.deps.projectRepo.getByCode(bridgeProjectCode(request.job_id));
      if (!project) {
        await this.writeFailedRecord(request.job_id, fileName, [
          'Không tìm thấy dự án hàng đợi tương ứng cho lệnh Bridge.'
        ]);
        await rm(processingPath, { force: true }).catch(() => undefined);
        continue;
      }

      const jobs = this.deps.queue.list(project.id);
      if (jobs.length === 0) {
        this.rateLimitBlockedSince.delete(request.job_id);
        await this.writeFailedRecord(request.job_id, fileName, [
          'Tất cả tác vụ của lệnh Bridge đã bị xóa khỏi hàng đợi.'
        ]);
        await rm(processingPath, { force: true }).catch(() => undefined);
        continue;
      }

      const allTerminal = jobs.every((job) => TERMINAL_JOB_STATUSES.has(job.status));
      let blockedErrorCode: string | undefined;
      if (!allTerminal) {
        const nonTerminal = jobs.filter((job) => !TERMINAL_JOB_STATUSES.has(job.status));
        const hasActiveRunning = nonTerminal.some(
          (job) => job.status !== 'pending' && job.status !== 'paused'
        );
        const allPausedByBlockingError =
          nonTerminal.length > 0 &&
          nonTerminal.every(
            (job) =>
              job.status === 'paused' &&
              typeof job.errorCode === 'string' &&
              BRIDGE_BLOCKING_PAUSE_CODES.has(job.errorCode)
          );

        if (allPausedByBlockingError) {
          blockedErrorCode = pickPrimaryBridgeErrorCode(nonTerminal);
        } else if (!hasActiveRunning && nonTerminal.every((job) => job.status === 'pending' || job.status === 'paused')) {
          const now = Date.now();
          const rateWaits = this.deps.queue.rateLimitWaits();
          const hasRateLimitBlock =
            nonTerminal.some((job) => job.errorCode === 'SOURCE_RATE_LIMITED') ||
            rateWaits.some((state) => state.stopped || (state.resumeAt !== null && now < state.resumeAt));
          const hasStoppedRateLimit = rateWaits.some((state) => state.stopped);

          if (hasRateLimitBlock) {
            const firstBlockedAt = this.rateLimitBlockedSince.get(request.job_id) ?? now;
            this.rateLimitBlockedSince.set(request.job_id, firstBlockedAt);
            if (hasStoppedRateLimit || now - firstBlockedAt >= this.maxRateLimitWaitMs) {
              // BUG #2B: Quá ngưỡng chờ SOURCE_RATE_LIMITED hoặc nền tảng đã stopped → dừng dự án Bridge & trả biên lai lỗi/partial ngay.
              await this.deps.queue.pauseProject(project.id).catch(() => undefined);
              blockedErrorCode = 'SOURCE_RATE_LIMITED';
            } else {
              remainingProcessing += 1;
              continue;
            }
          } else {
            this.rateLimitBlockedSince.delete(request.job_id);
            remainingProcessing += 1;
            continue;
          }
        } else {
          this.rateLimitBlockedSince.delete(request.job_id);
          remainingProcessing += 1;
          continue;
        }
      }
      this.rateLimitBlockedSince.delete(request.job_id);

      const items = this.deps.input.list(project.id);
      const jobBySourceId = new Map<string, QueueJob>();
      for (const job of jobs) {
        if (job.sourceId) jobBySourceId.set(job.sourceId, job);
      }

      const resultItems: BridgeJobResultItem[] = request.urls.map((url, index) => {
        const matchedItem =
          items.find((entry) => entry.position === index + 1) ??
          items.find((entry) => entry.originalText.trim() === url);
        const matchedJob = matchedItem?.sourceId ? jobBySourceId.get(matchedItem.sourceId) : undefined;
        if (!matchedJob) {
          const itemError = matchedItem?.errors.filter(Boolean).join('; ');
          return {
            url,
            status: 'error',
            file_path: null,
            error: itemError || 'Không tìm thấy tác vụ tải tương ứng trong hàng đợi.'
          };
        }
        if (matchedJob.status === 'completed' || matchedJob.status === 'skipped') {
          const outputPath =
            typeof matchedJob.input.outputPath === 'string' && matchedJob.input.outputPath.trim()
              ? matchedJob.input.outputPath.trim()
              : null;
          return outputPath
            ? { url, status: 'ok', file_path: outputPath, error: null }
            : {
                url,
                status: 'error',
                file_path: null,
                error: 'Tác vụ hoàn tất nhưng không có đường dẫn tệp đầu ra.'
              };
        }
        const fallbackError =
          matchedJob.status === 'cancelled'
            ? 'Tác vụ đã bị hủy bởi người dùng.'
            : blockedErrorCode === 'COOKIES_EXPIRED'
              ? 'Cookies YouTube đã hết hạn hoặc bị xoay.'
              : blockedErrorCode === 'SOURCE_RATE_LIMITED'
                ? 'Nguồn đang giới hạn yêu cầu (SOURCE_RATE_LIMITED).'
                : 'Tải thất bại.';
        return {
          url,
          status: 'error',
          file_path: null,
          error: matchedJob.errorMessage ? safeUiText(matchedJob.errorMessage, fallbackError) : fallbackError
        };
      });

      const succeeded = resultItems.filter((item) => item.status === 'ok').length;
      const failed = resultItems.length - succeeded;
      const overallStatus: BridgeJobResult['status'] =
        failed === 0 ? 'completed' : succeeded > 0 ? 'partial' : 'failed';
      const primaryErrorCode = blockedErrorCode ?? pickPrimaryBridgeErrorCode(jobs);

      if (overallStatus === 'failed') {
        const itemErrors = resultItems
          .map((item) => (item.error ? `${item.url}: ${item.error}` : `${item.url}: Tải thất bại.`))
          .slice(0, 20);
        await this.writeFailedRecord(request.job_id, fileName, itemErrors, {
          ...(primaryErrorCode ? { error_code: primaryErrorCode } : {}),
          requester: request.requester,
          output_dir: resolvedOutputDir,
          project_id: project.id,
          total: resultItems.length,
          succeeded: 0,
          failed,
          items: resultItems
        });
        await rm(processingPath, { force: true }).catch(() => undefined);
        this.deps.logger.warn(
          'bridge',
          'BRIDGE_JOB_FAILED',
          `Lệnh Bridge ${request.job_id} thất bại toàn bộ (0/${resultItems.length} thành công${primaryErrorCode ? `, mã ${primaryErrorCode}` : ''}).`,
          {
            projectId: project.id,
            metadata: {
              jobId: request.job_id,
              status: overallStatus,
              ...(primaryErrorCode ? { errorCode: primaryErrorCode } : {}),
              succeeded: 0,
              failed
            }
          }
        );
        continue;
      }

      const partialErrorSummary =
        overallStatus === 'partial'
          ? resultItems.find((item) => item.status === 'error')?.error ?? undefined
          : undefined;
      const resultPayload: BridgeJobResult = {
        schema: BRIDGE_RESULT_SCHEMA,
        job_id: request.job_id,
        requester: request.requester,
        status: overallStatus,
        output_dir: resolvedOutputDir,
        ...(request.created_at ? { created_at: request.created_at } : {}),
        finished_at: new Date().toISOString(),
        project_id: project.id,
        total: resultItems.length,
        succeeded,
        failed,
        ...(overallStatus === 'partial' && primaryErrorCode ? { error_code: primaryErrorCode } : {}),
        ...(partialErrorSummary ? { error: partialErrorSummary } : {}),
        items: resultItems
      };

      const donePath = join(this.bridgePaths.outboxDir, `${request.job_id}.done.json`);
      await writeJsonAtomic(donePath, resultPayload);
      await rm(processingPath, { force: true }).catch(() => undefined);

      this.deps.logger.info(
        'bridge',
        'BRIDGE_JOB_FINISHED',
        `Hoàn tất lệnh Bridge ${request.job_id} (${overallStatus}: ${succeeded}/${resultItems.length} thành công).`,
        {
          projectId: project.id,
          metadata: {
            jobId: request.job_id,
            status: overallStatus,
            succeeded,
            failed,
            outboxFile: donePath
          }
        }
      );
    }

    this.hasActiveProcessing = remainingProcessing > 0;
  }
}
