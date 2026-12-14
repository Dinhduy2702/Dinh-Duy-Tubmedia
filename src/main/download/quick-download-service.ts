import { malformedYouTubeVideoUrlMessage } from '@shared/utils/youtube-url-validation.js';
import { formatDiskShortfall } from '@shared/utils/disk-shortfall-format.js';
import { isDiskFullOutput, requiredFreeDiskBytesForDownload } from '@shared/utils/disk-space-policy.js';
import { app, shell } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { driveLetterOf } from '@shared/utils/adaptive-download.js';
import type { DiskKind } from '@shared/utils/disk-load.js';
import { effectiveConcurrentFragments } from '@shared/utils/hardware-recommendation.js';
import { formatAutoResumeEta, rateLimitPlatformLabel } from '@shared/utils/rate-limit-backoff.js';
import { detectPlatform, normalizeUrl } from '@shared/utils/url.js';
import type { PlatformRateLimitGate } from '../queue/platform-rate-limit-gate.js';
import {
  formatQuickDownloadTime,
  validateQuickDownloadRequest,
  type QuickDownloadErrorCode,
  type QuickDownloadStatus,
  type ValidatedQuickDownloadRequest
} from '@shared/quick-download.js';
import { ProcessCancelledError, ToolNotFoundError } from '@shared/errors/app-errors.js';
import { hasConfiguredCookies } from '@shared/utils/cookie-policy.js';
import { cleanExternalText } from '@shared/utils/text-encoding.js';
import { AUDIO_STREAM_MISSING_REASON, type FileVerifier } from '../media/file-verifier.js';
import type { Logger } from '../logging/logger.js';
import type { ProcessManager } from '../processes/process-manager.js';
import type { SettingsService } from '../settings/settings-service.js';
import type { ToolManager } from '../tools/tool-manager.js';
import { nonConflictingPath, renameWithRetry } from '../files/non-conflicting-path.js';
import { sanitizeFilename } from '@shared/utils/filename.js';
import type { GoogleDriveService } from '../downloader/google-drive-service.js';
import { buildQuickDownloadArguments } from './quick-download-command.js';
import { ytDlpJsRuntimeArguments } from '../downloader/ytdlp-js-runtime.js';
import { acceptPathInside } from '../files/path-containment.js';
import type { CookieJarStore, CookieRunOutcome } from '../cookies/cookie-jar-store.js';

import {
  classifyYtDlpFailure,
  finalDownloadFailureMessage,
  isBrowserCookieDpapiErrorText,
  isCookieRotationText,
  isExplicitlyRemovedYoutubeSource,
  isGeoRestrictedText
} from '@shared/utils/download-failure.js';
import { browserCookieDpapiMessage, cookieRotatedMessage } from '@shared/utils/cookie-guidance.js';

interface PersistedQuickDownloadState {
  version: 1;
  statuses: QuickDownloadStatus[];
}

interface ActiveQuickTask {
  status: QuickDownloadStatus;
  request: ValidatedQuickDownloadRequest;
  controller: AbortController;
  tempDirectory: string;
  outputToken: string;
  runToken: string;
  cookiesAttached: boolean;
  compactFilename: boolean;
  skipSubtitlesFallback: boolean;
  genericFallbackTried: boolean;
  /** Giai đoạn 6 mục 1: tên kênh/nguồn lấy từ yt-dlp (--print before_dl) để ghi credit metadata. */
  uploaderName: string;
  recentLines: string[];
  lastDiskCheckAt: number;
  diskCheckInFlight: boolean;
  diskCheckWarningLogged: boolean;
  done: Promise<void>;
}

const TERMINAL_PHASES = new Set<QuickDownloadStatus['phase']>([
  'completed',
  'cancelled',
  'failed',
  'skipped',
  'interrupted'
]);

/** Thư mục tạm Tải nhanh không được ghi thêm gì chừng này mới coi là mồ côi (xem sweepOrphanTemp). */
export const QUICK_TEMP_ORPHAN_AFTER_MS = 60 * 60 * 1_000;
/** V7 (1.7.7): thư mục resume-<hash> giữ .part khi lỗi mạng tạm thời / tắt app để tải nối tiếp, dọn sau 7 ngày. */
export const QUICK_RESUME_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const QUICK_RESUME_RECEIPT_FILE = '.tubmedia-qd-resume.json';

function quickResumeKey(request: ValidatedQuickDownloadRequest): string {
  const payload = JSON.stringify([
    request.url.trim(),
    resolve(request.outputDirectory).toLowerCase(),
    request.mediaMode,
    request.quality,
    request.mode,
    request.startSeconds,
    request.endSeconds,
    request.accurateCut
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 12);
}

function detectQuickPlatform(url: string): string | null {
  try {
    return detectPlatform(url).platform;
  } catch {
    return null;
  }
}

async function cancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolveSleep, rejectSleep) => {
    if (signal.aborted) {
      rejectSleep(new ProcessCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(new ProcessCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Lần ghi tệp gần nhất trong thư mục (cả thư mục con); không có tệp nào → thời điểm của chính thư mục. */
async function newestModificationDeep(folder: string): Promise<number> {
  const newestFile = async (current: string): Promise<number> => {
    let newest = 0;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) newest = Math.max(newest, await newestFile(path));
      else newest = Math.max(newest, (await stat(path).catch(() => null))?.mtimeMs ?? 0);
    }
    return newest;
  };
  const newest = await newestFile(folder);
  return newest > 0 ? newest : ((await stat(folder).catch(() => null))?.mtimeMs ?? 0);
}

function cloneStatus(status: QuickDownloadStatus): QuickDownloadStatus {
  return {
    ...status,
    warnings: [...status.warnings]
  };
}

function parseByteValue(value: string): number {
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseProgressPercent(value: string): number {
  const parsed = Number.parseFloat(value.replace('%', '').trim());
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(99.5, parsed));
}

function classifyCookieFailure(lines: string[], cookiesAttached: boolean): QuickDownloadErrorCode | null {
  const text = lines.join('\n');
  const lower = text.toLowerCase();

  if (
    isBrowserCookieDpapiErrorText(text) ||
    lower.includes('could not copy chrome cookie database') ||
    lower.includes('cookie database is locked') ||
    (lower.includes('permission denied') && lower.includes('cookie'))
  ) {
    return 'BROWSER_COOKIE_DATABASE_LOCKED';
  }

  // 1.7.6 V1: "Sign in to confirm you're not a bot" (không kèm báo cookie bị xoay) là YouTube tạm chặn theo lượng yêu cầu,
  // không phải cookie hỏng — xử lý riêng ở execute() như DownloadEngine để giữ cookie xoay vòng và không báo nhầm hết hạn.
  if (classifyYtDlpFailure(text).subtype === 'bot_check') {
    return null;
  }

  if (
    /sign in|login required|confirm (?:you(?:'|’)?re|you are) not a bot|not a bot|cookies-from-browser|use --cookies|authentication|members.only|age.restricted|account required/.test(
      lower
    )
  ) {
    return cookiesAttached ? 'COOKIES_EXPIRED' : 'AUTHENTICATION_REQUIRED';
  }

  return null;
}

function quickBotCheckFailureMessage(cookiesAttached: boolean): string {
  return cookiesAttached
    ? 'YouTube đang tạm chặn tải tự động theo lượng yêu cầu ("Sign in to confirm you’re not a bot"). Lỗi này không phải do cookies; hãy đợi vài phút hoặc đổi mạng rồi bấm Tải lại.'
    : 'YouTube đang tạm chặn tải tự động theo lượng yêu cầu ("Sign in to confirm you’re not a bot"). Hãy đợi vài phút, đổi mạng hoặc cấu hình thêm Cookies rồi thử lại.';
}

/** 1.7.6 việc B: `lines` là các dòng yt-dlp vừa in — có câu "cookie bị xoay" thì nói đúng lý do + cách xuất từ cửa sổ ẩn danh. */
export function quickCookieFailureMessage(
  code: QuickDownloadErrorCode,
  lines: readonly string[],
  cookiesBrowser?: string | null
): string {
  const joined = lines.join('\n');
  if (code === 'BROWSER_COOKIE_DATABASE_LOCKED' && isBrowserCookieDpapiErrorText(joined)) {
    return browserCookieDpapiMessage(cookiesBrowser);
  }
  if (code === 'COOKIES_EXPIRED' && isCookieRotationText(joined)) {
    return `${cookieRotatedMessage()} Tải nhanh sẽ tự tiếp tục tác vụ này sau khi bạn lưu cookies mới.`;
  }
  return cookieFailureMessage(code);
}

function cookieFailureMessage(code: QuickDownloadErrorCode): string {
  if (code === 'BROWSER_COOKIE_DATABASE_LOCKED') {
    return 'Trình duyệt đang khóa dữ liệu đăng nhập. Hãy đóng hoàn toàn trình duyệt hoặc dùng Dán cookies / Chọn tệp cookies.txt; Tải nhanh sẽ tự tiếp tục sau khi cập nhật.';
  }

  if (code === 'COOKIES_EXPIRED') {
    return 'Cookies hiện tại đã hết hạn hoặc không còn được YouTube chấp nhận. Hãy cập nhật cookies mới; Tải nhanh sẽ tự tiếp tục tác vụ này.';
  }

  return 'Video yêu cầu đăng nhập để xác nhận bạn không phải bot. Hãy mở Cookies và chọn một trong ba cách cấu hình; Tải nhanh sẽ tự tiếp tục sau khi lưu.';
}

function classifyOutputPathFailure(lines: string[]): boolean {
  const lower = lines.join('\n').toLowerCase();
  return /unable to open for writing|no such file or directory|filename or extension is too long|file name too long|winerror 206|cannot create (?:the )?file|path too long/.test(
    lower
  );
}

function classifyUnsupportedUrlFailure(lines: string[]): boolean {
  const lower = lines.join('\n').toLowerCase();
  return /unsupported url|no suitable extractor|url could not be handled|not a valid url|unknown url type/.test(
    lower
  );
}

function outputPathFailureMessage(): string {
  return 'Không thể tạo tệp tải xuống vì tên hoặc đường dẫn không hợp lệ/quá dài. Tubmedia đã tự thử lại bằng tên ngắn; hãy chọn thư mục có đường dẫn ngắn hơn, còn dung lượng và có quyền ghi.';
}

function unsupportedUrlMessage(): string {
  return 'Liên kết này chưa được yt-dlp hỗ trợ. Tubmedia đã thử bộ trích xuất chuyên dụng và chế độ liên kết trực tiếp/chung nhưng chưa tìm thấy luồng media. Hãy cập nhật yt-dlp trong Công cụ, kiểm tra lại liên kết bài/video cụ thể hoặc mở trang gốc để lấy liên kết trực tiếp.';
}

/* TUBMEDIA AUDIO MODE TEXT R30 */
function quickMediaLabel(mediaMode: ValidatedQuickDownloadRequest['mediaMode']): 'âm thanh' | 'video' {
  return mediaMode === 'audio-only' ? 'âm thanh' : 'video';
}

// Giai đoạn 6 mục 7 (2026-09-24): mẫu tên tệp giờ do người dùng cấu hình nên KHÔNG còn chắc chắn có
// dấu ngoặc [id] đứng ngay trước "[QD-token]" nữa (ví dụ mẫu chỉ có {channel}, không có {id}) — tách
// thành 2 bước độc lập thay vì một biểu thức chính quy giả định luôn có đúng 2 nhóm ngoặc, để không lộ
// "[QD-...]"/khoảng cắt ra ngoài tên hiển thị dù người dùng chọn mẫu nào.
function titleFromOutputPath(outputPath: string): string | null {
  const withoutExtension = basename(outputPath).replace(/\.[^.]+$/, '');
  const withoutQdToken = withoutExtension.replace(/\s+\[QD-[^\]]+\]$/, '');
  const withoutRangeSuffix = withoutQdToken.replace(/\s+\[\d{2}(-\d{2}){3,5}\]$/, '');
  return cleanExternalText(withoutRangeSuffix) ?? cleanExternalText(withoutExtension);
}

function isPersistedState(value: unknown): value is PersistedQuickDownloadState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PersistedQuickDownloadState>;
  return candidate.version === 1 && Array.isArray(candidate.statuses);
}

export class QuickDownloadService {
  private activeTask: ActiveQuickTask | null = null;
  private readonly statuses = new Map<string, QuickDownloadStatus>();
  private persistTail: Promise<void> = Promise.resolve();
  private startTail: Promise<void> = Promise.resolve();
  private readonly statePath: string;
  private readonly tempRoot: string;
  private cookieBlockedRequest: ValidatedQuickDownloadRequest | null = null;
  private cookieJar: CookieJarStore | null = null;
  private googleDrive: GoogleDriveService | null = null;
  private creditTask: Promise<void> | null = null;
  private diskKindOf: (letter: string) => DiskKind = () => 'unknown';
  private sharedRateLimits: {
    gate: () => PlatformRateLimitGate;
    activeOfPlatform?: (platform: string) => number;
  } | null = null;

  /** yt-dlp nhận bản sao tạm của tệp cookies cho mỗi lượt (xem cookie-jar-store.ts). */
  public setCookieJar(jar: CookieJarStore): void {
    this.cookieJar = jar;
  }

  public setGoogleDrive(service: GoogleDriveService): void {
    this.googleDrive = service;
  }

  public setDiskKindLookup(lookup: (letter: string) => DiskKind): void {
    this.diskKindOf = lookup;
  }

  public setSharedRateLimits(provider: {
    gate: () => PlatformRateLimitGate;
    activeOfPlatform?: (platform: string) => number;
  }): void {
    this.sharedRateLimits = provider;
  }

  private resolveQuickDiskKind(paths: readonly string[]): DiskKind {
    let sawSsd = false;
    for (const folder of paths) {
      const letter = driveLetterOf(folder);
      if (!letter) continue;
      const kind = this.diskKindOf(letter);
      if (kind === 'hdd') return 'hdd';
      if (kind === 'ssd') sawSsd = true;
    }
    return sawSsd ? 'ssd' : 'unknown';
  }

  public constructor(
    private readonly processes: ProcessManager,
    private readonly tools: ToolManager,
    private readonly verifier: FileVerifier,
    private readonly logger: Logger,
    stateDirectory: string,
    private readonly settings?: SettingsService
  ) {
    this.statePath = join(stateDirectory, 'state.json');
    this.tempRoot = join(app.getPath('temp'), 'TubmediaQD');
  }

  /** 2026-10-24: số mảnh mỗi video theo ô Cài đặt dùng chung (tự động theo máy / tự chọn); chưa có cài đặt → tự dò. */
  private concurrentFragments(): number | undefined {
    const settings = this.settings?.get();
    return settings ? effectiveConcurrentFragments(settings, cpus().length, totalmem()) : undefined;
  }

  private cookieSettings(): {
    cookiesFilePath: string;
    cookiesBrowser: 'none' | 'chrome' | 'edge' | 'firefox';
    cookiesBrowserProfile: string;
  } {
    const settings = this.settings?.get();
    return settings
      ? {
          cookiesFilePath: settings.cookiesFilePath,
          cookiesBrowser: settings.cookiesBrowser,
          cookiesBrowserProfile: settings.cookiesBrowserProfile
        }
      : {
          cookiesFilePath: '',
          cookiesBrowser: 'none',
          cookiesBrowserProfile: ''
        };
  }

  public isActive(): boolean {
    return Boolean(this.activeTask && !TERMINAL_PHASES.has(this.activeTask.status.phase));
  }

  public currentStatus(): QuickDownloadStatus | null {
    const active = this.activeTask?.status;
    if (active) return cloneStatus(active);

    const latest = [...this.statuses.values()].sort(
      (left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)
    )[0];
    return latest ? cloneStatus(latest) : null;
  }

  /**
   * Đợt 5 mục 13 (rà soát bản cài 1.5.0): các video Tải nhanh đã xong mà tệp vẫn còn trên máy, mới nhất trước — cho trang
   * "Xem trước & Cắt". Trước đây trang chỉ xét tác vụ gần nhất, nên chỉ cần một lần hủy là báo "Chưa có video nào tải xong".
   */
  public async recentCompleted(limit = 5): Promise<QuickDownloadStatus[]> {
    const completed = [...this.statuses.values()]
      .filter((status) => status.phase === 'completed' && status.outputPath)
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    const result: QuickDownloadStatus[] = [];
    for (const status of completed) {
      if (result.length >= limit) break;
      const info = await stat(status.outputPath!).catch(() => null);
      if (info?.isFile()) result.push(cloneStatus(status));
    }
    return result;
  }

  public async pauseActive(): Promise<QuickDownloadStatus | null> {
    const taskId = this.activeTask?.status.taskId;
    return taskId ? this.pause(taskId) : null;
  }

  public async resumeActive(): Promise<QuickDownloadStatus | null> {
    const taskId = this.activeTask?.status.taskId;
    return taskId ? this.resume(taskId) : null;
  }

  public async cancelActive(): Promise<QuickDownloadStatus | null> {
    const taskId = this.activeTask?.status.taskId;
    return taskId ? this.cancel(taskId) : null;
  }

  public defaultOutputDirectory(): string {
    return app.getPath('downloads');
  }

  public cleanupRoots(): { outputDirectories: string[]; tempRoot: string } {
    return {
      outputDirectories: [
        ...new Set(
          [...this.statuses.values()]
            .map((status) => status.outputDirectory.trim())
            .filter((directory) => directory.length > 0)
        )
      ],
      tempRoot: this.tempRoot
    };
  }

  public async recover(): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true });
    const sweptTemp = await this.sweepOrphanTemp();
    if (sweptTemp > 0) {
      this.logger.info('cleanup', 'QUICK_DOWNLOAD_TEMP_SWEPT', `Đã dọn ${sweptTemp} thư mục tạm Tải nhanh còn sót từ phiên trước.`);
    }
    const raw = await readFile(this.statePath, 'utf8').catch(() => null);
    if (!raw) return;

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isPersistedState(parsed)) return;

      for (const stored of parsed.statuses.slice(-30)) {
        const recovered = cloneStatus({
          ...stored,
          mediaMode: (stored as Partial<QuickDownloadStatus>).mediaMode ?? 'video-audio',
          errorCode: (stored as Partial<QuickDownloadStatus>).errorCode ?? null
        });
        if (!TERMINAL_PHASES.has(recovered.phase)) {
          recovered.phase = 'interrupted';
          recovered.message =
            'Tác vụ Tải nhanh bị gián đoạn khi ứng dụng đóng. Hãy kiểm tra file hiện có rồi tải lại khi cần.';
          recovered.error = 'Tác vụ trước đó chưa hoàn tất.';
          recovered.completedAt = new Date().toISOString();
        }
        this.statuses.set(recovered.taskId, recovered);
      }
      this.pruneStatuses();
      await this.persist();
    } catch (error) {
      this.logger.warn(
        'quick-download',
        'QUICK_DOWNLOAD_STATE_RECOVERY_FAILED',
        `Không thể đọc trạng thái Tải nhanh cũ: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  public async start(rawRequest: unknown): Promise<QuickDownloadStatus> {
    return this.enqueueStart(rawRequest, false);
  }

  public async retryCookieBlocked(): Promise<QuickDownloadStatus | null> {
    const request = this.cookieBlockedRequest;
    if (!request || !hasConfiguredCookies(this.cookieSettings())) {
      return this.currentStatus();
    }

    if (this.isActive()) return this.currentStatus();
    this.cookieBlockedRequest = null;
    return this.enqueueStart(request, true);
  }

  private async enqueueStart(rawRequest: unknown, forceCookies: boolean): Promise<QuickDownloadStatus> {
    const previousStart = this.startTail;
    let releaseStart!: () => void;
    this.startTail = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });

    await previousStart;

    try {
      return await this.startLocked(rawRequest, forceCookies);
    } finally {
      releaseStart();
    }
  }

  private async startLocked(rawRequest: unknown, forceCookies: boolean): Promise<QuickDownloadStatus> {
    const request = validateQuickDownloadRequest(rawRequest);

    if (this.activeTask && TERMINAL_PHASES.has(this.activeTask.status.phase)) {
      await this.activeTask.done.catch(() => undefined);
    }

    if (this.isActive()) {
      throw new Error('Một video đang được tải nhanh. Hãy chờ hoàn tất hoặc hủy tác vụ hiện tại.');
    }

    /* TUBMEDIA_R34_QUICK_YOUTUBE_VALIDATION */
    const malformedYouTubeMessage = malformedYouTubeVideoUrlMessage(request.url);
    if (malformedYouTubeMessage) {
      throw new Error(malformedYouTubeMessage);
    }

    await this.assertWritableDirectory(request.outputDirectory);
    await this.tools.ensureRequiredReady();

    const ytDlp = this.tools.get('yt-dlp');
    const ffmpeg = this.tools.get('ffmpeg');
    const ffprobe = this.tools.get('ffprobe');

    for (const tool of [ytDlp, ffmpeg, ffprobe]) {
      if (!tool.available || !tool.executablePath) {
        throw new ToolNotFoundError(tool.name, tool.error ?? undefined);
      }
    }

    const ytDlpPath = ytDlp.executablePath;
    const ffmpegPath = ffmpeg.executablePath;
    if (!ytDlpPath || !ffmpegPath) {
      throw new Error('Đường dẫn công cụ Tải nhanh chưa sẵn sàng.');
    }

    const taskId = randomUUID();
    const resumeKey = quickResumeKey(request);
    const tempDirectory = join(this.tempRoot, `resume-${resumeKey}`);
    await mkdir(tempDirectory, { recursive: true });
    const receiptPath = join(tempDirectory, QUICK_RESUME_RECEIPT_FILE);
    let outputToken = taskId.replaceAll('-', '').slice(0, 12);
    const existingReceipt = await readFile(receiptPath, 'utf8').catch(() => null);
    if (existingReceipt) {
      try {
        const parsed = JSON.parse(existingReceipt) as { outputToken?: unknown };
        if (typeof parsed.outputToken === 'string' && /^[a-z0-9]{6,24}$/i.test(parsed.outputToken)) {
          outputToken = parsed.outputToken;
        }
      } catch {
        // receipt hỏng → ghi lại token mới bên dưới
      }
    }
    await writeFile(receiptPath, JSON.stringify({ outputToken }), 'utf8').catch(() => undefined);
    const runToken = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}` + `-${outputToken}`;
    await this.assertQuickDiskSpace([request.outputDirectory, tempDirectory]);

    const status: QuickDownloadStatus = {
      taskId,
      mode: request.mode,
      mediaMode: request.mediaMode,
      phase: 'preparing',
      progress: 0,
      title: '',
      message:
        request.mediaMode === 'audio-only'
          ? request.mode === 'range'
            ? 'Đang chuẩn bị tải đoạn âm thanh.'
            : 'Đang chuẩn bị tải toàn bộ tệp âm thanh.'
          : request.mode === 'range'
            ? 'Đang chuẩn bị tải đoạn video.'
            : 'Đang chuẩn bị tải toàn bộ video.',
      speed: '',
      eta: '',
      downloadedBytes: 0,
      totalBytes: 0,
      outputPath: null,
      outputDirectory: request.outputDirectory,
      requestedStartSeconds: request.startSeconds,
      requestedEndSeconds: request.endSeconds,
      actualDurationSeconds: null,
      accurateCut: request.accurateCut,
      startedAt: new Date().toISOString(),
      completedAt: null,
      error: null,
      errorCode: null,
      warnings: []
    };

    const active: ActiveQuickTask = {
      status,
      request,
      controller: new AbortController(),
      tempDirectory,
      outputToken,
      runToken,
      cookiesAttached: forceCookies && hasConfiguredCookies(this.cookieSettings()),
      compactFilename: false,
      skipSubtitlesFallback: false,
      genericFallbackTried: false,
      uploaderName: '',
      recentLines: [],
      lastDiskCheckAt: 0,
      diskCheckInFlight: false,
      diskCheckWarningLogged: false,
      done: Promise.resolve()
    };

    if (!forceCookies) this.cookieBlockedRequest = null;
    this.activeTask = active;
    this.publish(active);
    active.done = this.execute(active, ytDlpPath, ffmpegPath);
    return cloneStatus(status);
  }

  public status(taskId: string): QuickDownloadStatus | null {
    const current = this.statuses.get(taskId);
    return current ? cloneStatus(current) : null;
  }

  public async pause(taskId: string): Promise<QuickDownloadStatus | null> {
    const active = this.activeTask;
    if (!active || active.status.taskId !== taskId) return this.status(taskId);
    if (TERMINAL_PHASES.has(active.status.phase) || active.status.phase === 'paused') {
      return cloneStatus(active.status);
    }

    active.status.phase = 'pausing';
    active.status.message = 'Đang tạm dừng cây tiến trình Tải nhanh.';
    this.publish(active);

    await this.processes.pauseByJob(taskId);
    if (!this.processes.hasJob(taskId)) {
      await Promise.resolve();
      if (!TERMINAL_PHASES.has(active.status.phase)) {
        throw new Error('Tiến trình Tải nhanh đã kết thúc trước khi có thể tạm dừng.');
      }
      return cloneStatus(active.status);
    }

    active.status.phase = 'paused';
    active.status.message = 'Đã tạm dừng Tải nhanh.';
    this.publish(active);
    return cloneStatus(active.status);
  }

  public async resume(taskId: string): Promise<QuickDownloadStatus | null> {
    const active = this.activeTask;
    if (!active || active.status.taskId !== taskId) return this.status(taskId);
    if (active.status.phase !== 'paused') return cloneStatus(active.status);

    try {
      await this.assertQuickDiskSpace([active.request.outputDirectory, active.tempDirectory]);
    } catch (error) {
      active.status.errorCode = 'DISK_FULL';
      active.status.error = error instanceof Error ? error.message : String(error);
      active.status.message = active.status.error;
      this.publish(active);
      return cloneStatus(active.status);
    }

    active.status.phase = 'resuming';
    active.status.message = 'Đang tiếp tục cây tiến trình Tải nhanh.';
    this.publish(active);

    await this.processes.resumeByJob(taskId);
    if (!this.processes.hasJob(taskId)) {
      await Promise.resolve();
      if (!TERMINAL_PHASES.has(active.status.phase)) {
        throw new Error('Tiến trình Tải nhanh không còn tồn tại để tiếp tục.');
      }
      return cloneStatus(active.status);
    }

    active.status.phase = 'downloading';
    active.status.error = null;
    active.status.errorCode = null;
    active.status.message = 'Đang tiếp tục tải video.';
    this.publish(active);
    return cloneStatus(active.status);
  }

  public async cancel(taskId: string): Promise<QuickDownloadStatus | null> {
    const active = this.activeTask;
    if (!active || active.status.taskId !== taskId) return this.status(taskId);
    if (TERMINAL_PHASES.has(active.status.phase)) return cloneStatus(active.status);

    active.status.phase = 'cancelling';
    active.status.message = 'Đang dừng yt-dlp và toàn bộ tiến trình con.';
    this.publish(active);

    active.controller.abort();
    await this.processes.killByJob(taskId).catch(() => undefined);
    await active.done;
    return cloneStatus(active.status);
  }

  public revealOutput(taskId: string): boolean {
    const current = this.statuses.get(taskId);
    if (!current?.outputPath || !existsSync(current.outputPath)) return false;
    shell.showItemInFolder(current.outputPath);
    return true;
  }

  public async shutdown(preserve = true): Promise<void> {
    const active = this.activeTask;
    if (!active || TERMINAL_PHASES.has(active.status.phase)) {
      // 2026-10-27: lượt vừa kết thúc có thể còn đang dọn thư mục tạm + ghi trạng thái — chờ xong rồi mới coi là đã thoát
      // (trước đây thoát luôn, bước ghi trạng thái chạy sau khi thư mục đã bị dọn → lỗi EPERM không ai bắt).
      if (active) await active.done.catch(() => undefined);
      if (this.creditTask) await this.creditTask.catch(() => undefined);
      await this.persist().catch(() => undefined);
      return;
    }

    active.status.phase = preserve ? 'interrupted' : 'cancelling';
    active.status.message = preserve
      ? 'Tác vụ bị gián đoạn do ứng dụng đang đóng.'
      : 'Đang hủy Tải nhanh do ứng dụng đang đóng.';
    active.status.error = preserve ? 'Ứng dụng đã đóng trước khi tác vụ hoàn tất.' : null;
    active.status.errorCode = null;
    active.status.completedAt = preserve ? new Date().toISOString() : null;
    this.publish(active);

    active.controller.abort();
    await this.processes.killByJob(active.status.taskId).catch(() => undefined);
    await active.done;
    await this.persist();
  }

  private async waitPlatformRateLimitIfNeeded(active: ActiveQuickTask, platform: string | null): Promise<void> {
    if (!platform || !this.sharedRateLimits) return;
    while (true) {
      const gate = this.sharedRateLimits.gate();
      const now = Date.now();
      if (gate.isStopped(platform)) {
        const label = rateLimitPlatformLabel(platform);
        throw new Error(
          `${label} vẫn đang giới hạn yêu cầu (HTTP 429). Hãy mở video trong trình duyệt, hoàn tất xác minh nếu có rồi bấm Tiếp tục ở Hàng đợi trước khi tải lại.`
        );
      }
      const otherActive = this.sharedRateLimits.activeOfPlatform?.(platform) ?? 0;
      if (gate.canStart(platform, otherActive, now)) return;

      const snap = gate.snapshot(now).find((entry) => entry.platform === platform);
      const waitMs = snap?.resumeAt ? Math.max(250, Math.min(2_000, snap.resumeAt - now)) : 500;
      const label = rateLimitPlatformLabel(platform);
      const etaText = snap?.resumeAt ? ` (${formatAutoResumeEta(snap.resumeAt, now)})` : '';
      active.status.phase = 'preparing';
      active.status.message = `Đang chờ hết giới hạn yêu cầu từ ${label}${etaText} rồi tự tải tiếp...`;
      this.publish(active);
      await cancellableSleep(waitMs, active.controller.signal);
    }
  }

  private async tryGoogleDriveApiDownload(active: ActiveQuickTask): Promise<boolean> {
    if (!this.googleDrive?.isConfigured()) return false;
    if (active.request.mediaMode !== 'video-audio' || active.request.mode !== 'full') return false;
    const normalized = normalizeUrl(active.request.url);
    const fileId = normalized ? detectPlatform(normalized).mediaId : null;
    if (!fileId) return false;

    const partPath = join(active.tempDirectory, `gdrive-${fileId}.part`);
    try {
      const outcome = await this.googleDrive.downloadFile({
        fileId,
        partPath,
        signal: active.controller.signal,
        onProgress: (progress) => {
          active.status.phase = 'downloading';
          active.status.title = progress.displayName;
          active.status.progress = progress.percent;
          active.status.speed = progress.speed ?? '';
          active.status.eta = progress.etaSeconds !== null ? `${progress.etaSeconds}s` : '';
          active.status.downloadedBytes = progress.downloadedBytes;
          active.status.totalBytes = progress.totalBytes ?? 0;
          active.status.message = 'Đang tải tệp trực tiếp qua Google Drive API.';
          this.publish(active);
        }
      });
      if (outcome.kind !== 'downloaded') {
        this.logger.info(
          'quick-download',
          'QUICK_GOOGLE_DRIVE_API_FALLBACK',
          `Google Drive API không tải được (${outcome.reason}); chuyển sang yt-dlp.`,
          { jobId: active.status.taskId, metadata: { fileId, httpStatus: outcome.httpStatus } }
        );
        return false;
      }

      const rawExt = extname(outcome.fileName).toLowerCase();
      const safeExt = /\.(?:mp4|mkv|webm|mov|m4v)$/.test(rawExt) ? rawExt : '.mp4';
      const stem = sanitizeFilename(basename(outcome.fileName, rawExt), `GoogleDrive_${fileId}`);
      const targetPath = await nonConflictingPath(join(active.request.outputDirectory, `${stem}${safeExt}`));
      try {
        await renameWithRetry(outcome.partPath, targetPath, { jobId: active.status.taskId });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        await copyFile(outcome.partPath, targetPath);
        const [srcStat, dstStat] = await Promise.all([stat(outcome.partPath), stat(targetPath)]);
        if (srcStat.size !== dstStat.size) {
          await rm(targetPath, { force: true }).catch(() => undefined);
          throw new Error('Dung lượng tệp Google Drive sau khi sao chép không khớp.');
        }
        await rm(outcome.partPath, { force: true }).catch(() => undefined);
      }
      active.status.title = stem;
      active.status.outputPath = targetPath;
      active.status.phase = 'processing';
      active.status.progress = 99;
      active.status.message = 'Đang kiểm tra tệp tải từ Google Drive API.';
      this.publish(active);
      await this.finishTask(active, 0);
      return true;
    } catch (error) {
      if (active.controller.signal.aborted) throw error;
      this.logger.warn(
        'quick-download',
        'QUICK_GOOGLE_DRIVE_API_ERROR',
        `Lỗi tải Google Drive API (${error instanceof Error ? error.message : String(error)}); chuyển sang yt-dlp.`,
        { jobId: active.status.taskId, metadata: { fileId } }
      );
      return false;
    }
  }

  private async execute(active: ActiveQuickTask, ytDlpPath: string, ffmpegPath: string): Promise<void> {
    const platform = detectQuickPlatform(active.request.url);
    try {
      if (platform === 'google-drive' && (await this.tryGoogleDriveApiDownload(active))) {
        return;
      }
      while (true) {
        await this.waitPlatformRateLimitIfNeeded(active, platform);
        const attemptStartedAt = Date.now();
        // yt-dlp ghi ngược tệp --cookies: mỗi lượt nhận một bản sao riêng (cookie-jar-store.ts).
        const cookieLease = active.cookiesAttached && this.cookieJar
          ? await this.cookieJar.lease(this.cookieSettings())
          : null;
        const authentication = active.cookiesAttached ? (cookieLease?.settings ?? this.cookieSettings()) : undefined;
        let cookieOutcome: CookieRunOutcome = 'aborted';
        let result: Awaited<ReturnType<ProcessManager['run']>>;
        try {
          const appSettings = this.settings?.get();
          const gate = this.sharedRateLimits?.gate();
          const samePlatformActive =
            1 + (platform ? (this.sharedRateLimits?.activeOfPlatform?.(platform) ?? 0) : 0);
          const rateLimitStrikes = platform && gate ? gate.strikesOf(platform) : 0;
          const args = buildQuickDownloadArguments(
            active.request,
            {
              ffmpegDirectory: dirname(ffmpegPath),
              tempDirectory: active.tempDirectory,
              runToken: active.runToken,
              outputToken: active.outputToken
            },
            authentication,
            {
              compactFilename: active.compactFilename,
              skipSubtitles: active.skipSubtitlesFallback,
              forceGenericExtractor: active.genericFallbackTried,
              filenameTemplate: appSettings?.quickDownloadFilenameTemplate,
              concurrentFragments: this.concurrentFragments(),
              fragmentsAuto: appSettings?.downloadFragmentsAuto,
              diskKind: this.resolveQuickDiskKind([active.request.outputDirectory, active.tempDirectory]),
              rateLimit: appSettings?.rateLimit,
              proxy: appSettings?.proxy,
              platform,
              pacing: { samePlatformActive, rateLimitStrikes },
              jsRuntimeArgs: ytDlpJsRuntimeArguments(this.tools.get('yt-dlp'))
            }
          );

          active.recentLines = [];
          result = await this.processes.run({
            jobId: active.status.taskId,
            tool: 'yt-dlp',
            executablePath: ytDlpPath,
            args,
            cwd: active.request.outputDirectory,
            signal: active.controller.signal,
            timeoutMs: 24 * 60 * 60 * 1000,
            priority: 'below_normal',
            onStdoutLine: (line) => this.consumeLine(active, line.trim()),
            onStderrLine: (line) => this.consumeLine(active, line.trim())
          });
          cookieOutcome =
            active.controller.signal.aborted
              ? 'aborted'
              : result.code === 0
                ? 'success'
                : classifyCookieFailure(active.recentLines, active.cookiesAttached)
                  ? 'cookie-failure'
                  : 'other-failure';
        } finally {
          await cookieLease?.release(cookieOutcome);
        }

        if (
          active.controller.signal.aborted ||
          active.status.phase === 'cancelling' ||
          active.status.phase === 'interrupted'
        ) {
          throw new ProcessCancelledError();
        }

        if (result.code !== 0) {
          const cookieCode = classifyCookieFailure(active.recentLines, active.cookiesAttached);
          const isBotCheck =
            cookieCode === null && classifyYtDlpFailure(active.recentLines.join('\n')).subtype === 'bot_check';

          if (
            (cookieCode === 'AUTHENTICATION_REQUIRED' || isBotCheck) &&
            !active.cookiesAttached &&
            hasConfiguredCookies(this.cookieSettings())
          ) {
            active.cookiesAttached = true;
            active.status.phase = 'preparing';
            active.status.progress = 0;
            active.status.speed = '';
            active.status.eta = '';
            active.status.downloadedBytes = 0;
            active.status.totalBytes = 0;
            active.status.outputPath = null;
            active.status.error = null;
            active.status.errorCode = null;
            active.status.message = 'Video yêu cầu đăng nhập. Đang tự thử lại bằng cookies đã cấu hình.';
            this.publish(active);
            this.logger.info(
              'quick-download',
              'QUICK_DOWNLOAD_COOKIES_ATTACHED_ON_DEMAND',
              'Tải nhanh tự thử lại bằng cookies sau khi nền tảng yêu cầu xác thực.',
              { jobId: active.status.taskId }
            );
            continue;
          }

          if (isBotCheck) {
            this.failTask(active, quickBotCheckFailureMessage(active.cookiesAttached), 'BOT_CHECK');
            await this.cleanupActive(active, false);
            return;
          }

          if (cookieCode) {
            this.cookieBlockedRequest = active.request;
            this.failTask(
              active,
              quickCookieFailureMessage(cookieCode, active.recentLines, this.cookieSettings().cookiesBrowser),
              cookieCode
            );
            // 2026-10-24: thử lại bằng cookies là một lượt Tải nhanh MỚI (thư mục tạm mới) → tệp tạm lượt này không dùng lại.
            await this.cleanupActive(active, true);
            return;
          }

          if (isExplicitlyRemovedYoutubeSource(active.recentLines.join('\n'))) {
            this.skipRemovedTask(active);
            await this.cleanupActive(active, true);
            return;
          }

          if (classifyOutputPathFailure(active.recentLines)) {
            if (!active.compactFilename) {
              active.compactFilename = true;
              await this.prepareAutomaticRetry(
                active,
                'Tên tệp từ nền tảng quá dài hoặc không phù hợp với Windows. Đang tự thử lại bằng tên rút gọn an toàn.'
              );
              this.logger.warn(
                'quick-download',
                'QUICK_DOWNLOAD_SAFE_FILENAME_RETRY',
                'Tải nhanh tự thử lại bằng tên tệp ngắn sau lỗi mở tệp để ghi.',
                { jobId: active.status.taskId }
              );
              continue;
            }

            this.failTask(active, outputPathFailureMessage(), 'OUTPUT_PATH_INVALID');
            await this.cleanupActive(active, true);
            return;
          }

          if (classifyUnsupportedUrlFailure(active.recentLines)) {
            if (!active.genericFallbackTried) {
              active.genericFallbackTried = true;
              active.compactFilename = true;
              await this.prepareAutomaticRetry(
                active,
                'Nền tảng chưa có bộ trích xuất riêng. Đang thử chế độ liên kết trực tiếp/chung.'
              );
              this.logger.info(
                'quick-download',
                'QUICK_DOWNLOAD_GENERIC_EXTRACTOR_RETRY',
                'Tải nhanh tự thử lại liên kết bằng generic/default extractors.',
                { jobId: active.status.taskId }
              );
              continue;
            }

            this.failTask(active, unsupportedUrlMessage(), 'UNSUPPORTED_URL');
            await this.cleanupActive(active, true);
            return;
          }

          if (active.genericFallbackTried) {
            this.failTask(active, unsupportedUrlMessage(), 'UNSUPPORTED_URL');
            await this.cleanupActive(active, true);
            return;
          }

          const joinedOutput = active.recentLines.join('\n');
          if (
            active.request.downloadSubtitles &&
            !active.skipSubtitlesFallback &&
            /(?:unable to download|failed to download).*subtitles|timedtext.*429|subtitles.*(?:429|too many requests)/i.test(
              joinedOutput
            )
          ) {
            active.skipSubtitlesFallback = true;
            active.status.warnings.push(
              'Không tải được phụ đề do nền tảng giới hạn yêu cầu (HTTP 429); đã tải tiếp video không kèm phụ đề.'
            );
            active.status.phase = 'preparing';
            active.status.speed = '';
            active.status.eta = '';
            active.status.message = 'Phụ đề bị giới hạn (HTTP 429) — đang tải lại video không kèm phụ đề.';
            this.publish(active);
            this.logger.warn(
              'quick-download',
              'QUICK_DOWNLOAD_SUBTITLE_429_FALLBACK',
              'Tải phụ đề bị giới hạn (HTTP 429); tự thử lại không kèm phụ đề để giữ nguyên video.',
              { jobId: active.status.taskId }
            );
            continue;
          }

          const classified = classifyYtDlpFailure(joinedOutput, {
            platform,
            progressPercent: active.status.progress
          });
          if (classified.category === 'disk' || classified.subtype === 'disk_full') {
            this.failTask(
              active,
              `Ổ đĩa chứa ${active.request.outputDirectory} hoặc thư mục tạm đã hết dung lượng trống. Đã giữ nguyên phần tải dở (.part); hãy dọn dung lượng rồi bấm Tải lại.`,
              'DISK_FULL'
            );
            await this.cleanupActive(active, false);
            return;
          }
          if (classified.subtype === 'google_drive_access_denied') {
            if (!active.cookiesAttached && hasConfiguredCookies(this.cookieSettings())) {
              active.cookiesAttached = true;
              active.recentLines = [];
              active.status.phase = 'preparing';
              active.status.message = 'Google Drive từ chối tải ẩn danh (HTTP 403); đang thử lại kèm cookies đã cấu hình.';
              this.publish(active);
              continue;
            }
            const saEmail = this.googleDrive?.isConfigured() ? this.googleDrive.status().clientEmail : '';
            const msg = saEmail
              ? `Tệp Google Drive này chưa mở chia sẻ công khai và email dịch vụ ${saEmail} chưa có quyền xem (HTTP 403). Hãy chia sẻ tệp cho ${saEmail} (Người xem) hoặc đổi sang "Bất kỳ ai có đường liên kết", rồi bấm Tải lại.`
              : finalDownloadFailureMessage('google_drive_access_denied', 'Google Drive', joinedOutput);
            this.failTask(active, msg, null);
            await this.cleanupActive(active, false);
            return;
          }
          const isRateLimit = classified.category === 'rate_limit' || classified.subtype === 'http_429';
          if (isRateLimit && platform && this.sharedRateLimits) {
            const gate = this.sharedRateLimits.gate();
            const now = Date.now();
            const hit = gate.recordHit(platform, attemptStartedAt, now);
            const label = rateLimitPlatformLabel(platform);
            if (hit.kind === 'stopped') {
              this.failTask(
                active,
                `${label} vẫn giới hạn yêu cầu (HTTP 429) sau nhiều lần chờ. Phần đã tải (.part) được giữ nguyên; hãy mở trình duyệt xác minh rồi bấm Tải lại.`,
                'SOURCE_RATE_LIMITED'
              );
              await this.cleanupActive(active, false);
              return;
            }
            const resumeAt =
              hit.kind === 'cooldown'
                ? hit.resumeAt
                : (gate.snapshot(now).find((entry) => entry.platform === platform)?.resumeAt ?? now + 1_000);
            active.status.phase = 'preparing';
            active.status.speed = '';
            active.status.eta = '';
            active.status.message = `${label} đang giới hạn yêu cầu (HTTP 429) — Tải nhanh tự chờ ${formatAutoResumeEta(resumeAt, now)} rồi tải tiếp từ phần đã có.`;
            this.publish(active);
            this.logger.warn('quick-download', 'QUICK_DOWNLOAD_RATE_LIMIT_WAIT', active.status.message, {
              jobId: active.status.taskId,
              metadata: { platform, waitMs: Math.max(0, resumeAt - now) }
            });
            await cancellableSleep(Math.max(10, resumeAt - Date.now()), active.controller.signal);
            continue;
          }

          if (classified.retryable || isRateLimit) {
            const detail = this.lastUsefulError(active.recentLines);
            const contentLabel = active.status.mediaMode === 'audio-only' ? 'âm thanh' : 'video';
            const message =
              (detail ? `Tải ${contentLabel} tạm gián đoạn do mạng: ${detail}. ` : `Tải ${contentLabel} tạm gián đoạn do mạng. `) +
              'Đã giữ lại phần tải dở (.part); hãy bấm Tải lại để nối tiếp.';
            this.failTask(
              active,
              message,
              isRateLimit ? 'SOURCE_RATE_LIMITED' : 'NETWORK_ERROR'
            );
            await this.cleanupActive(active, false);
            return;
          }
        }

        if (result.code === 0 && platform && this.sharedRateLimits) {
          this.sharedRateLimits.gate().recordSuccess(platform);
        }
        await this.finishTask(active, result.code);
        return;
      }
    } catch (error) {
      if (active.status.phase === 'interrupted') {
        await this.cleanupActive(active, false);
        return;
      }

      if (
        active.status.phase === 'cancelling' ||
        error instanceof ProcessCancelledError ||
        active.controller.signal.aborted
      ) {
        active.status.phase = 'cancelled';
        active.status.message = 'Đã hủy Tải nhanh.';
        active.status.error = null;
        active.status.errorCode = null;
        active.status.completedAt = new Date().toISOString();
        this.publish(active);
        await this.cleanupActive(active, true);
        return;
      }

      const errorMessage = error instanceof Error ? error.message : String(error);
      if (isDiskFullOutput(errorMessage)) {
        this.failTask(active, errorMessage, 'DISK_FULL');
        await this.cleanupActive(active, false);
        return;
      }
      this.failTask(active, error instanceof Error ? error.message : String(error), null);
      // 2026-10-24: Tải nhanh không tải tiếp từ phần dở (lượt sau luôn tạo thư mục tạm mới) → lỗi thì dọn ngay.
      await this.cleanupActive(active, true);
    }
  }

  /**
   * 2026-10-24: thư mục tạm Tải nhanh còn sót (app tắt đột ngột / mất điện giữa lúc tải — đóng app bình thường giữ lại để
   * an toàn trong lúc thoát). Gọi khi mở app. %TEMP%\TubmediaQD dùng CHUNG với Tubmedia khác đang mở trên cùng máy (bản cài
   * + bản thử, hoặc nhiều người dùng chung một tài khoản) → chỉ xoá thư mục không có tệp nào được ghi thêm suốt
   * QUICK_TEMP_ORPHAN_AFTER_MS (lượt tải đang chạy ghi liên tục), và không bao giờ xoá thư mục của lượt đang chạy ở đây.
   * @returns số thư mục đã xoá.
   */
  public async sweepOrphanTemp(now = Date.now()): Promise<number> {
    let entries;
    try {
      entries = await readdir(this.tempRoot, { withFileTypes: true });
    } catch {
      return 0;
    }
    const activeDirectory = this.activeTask?.tempDirectory.toLowerCase();
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const folder = join(this.tempRoot, entry.name);
      if (folder.toLowerCase() === activeDirectory) continue;
      const retentionMs = entry.name.startsWith('resume-')
        ? QUICK_RESUME_RETENTION_MS
        : QUICK_TEMP_ORPHAN_AFTER_MS;
      if (now - (await newestModificationDeep(folder)) < retentionMs) continue;
      await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
        .then(() => {
          removed += 1;
        })
        .catch(() => undefined);
    }
    return removed;
  }

  private async prepareAutomaticRetry(active: ActiveQuickTask, message: string): Promise<void> {
    await rm(active.tempDirectory, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(active.tempDirectory, { recursive: true });
    await writeFile(
      join(active.tempDirectory, QUICK_RESUME_RECEIPT_FILE),
      JSON.stringify({ outputToken: active.outputToken }),
      'utf8'
    ).catch(() => undefined);
    active.status.phase = 'preparing';
    active.status.progress = 0;
    active.status.title = '';
    active.uploaderName = '';
    active.status.speed = '';
    active.status.eta = '';
    active.status.downloadedBytes = 0;
    active.status.totalBytes = 0;
    active.status.outputPath = null;
    active.status.error = null;
    active.status.errorCode = null;
    active.status.message = message;
    active.recentLines = [];
    this.publish(active);
  }

  private consumeLine(active: ActiveQuickTask, line: string): void {
    if (!line) return;

    this.scheduleQuickDiskGuard(active);

    active.recentLines.push(line);
    if (active.recentLines.length > 80) {
      active.recentLines.splice(0, active.recentLines.length - 80);
    }

    if (line.startsWith('TUBMEDIA_TITLE|')) {
      const cleanTitle = cleanExternalText(line.slice('TUBMEDIA_TITLE|'.length));
      if (cleanTitle) active.status.title = cleanTitle;
      active.status.phase = 'downloading';
      active.status.message = `Đang tải dữ liệu ${quickMediaLabel(active.request.mediaMode)}.`;
      this.publish(active);
      return;
    }

    if (line.startsWith('TUBMEDIA_UPLOADER|')) {
      const cleanUploader = cleanExternalText(line.slice('TUBMEDIA_UPLOADER|'.length));
      if (cleanUploader && cleanUploader !== 'NA') active.uploaderName = cleanUploader;
      return;
    }

    if (line.startsWith('TUBMEDIA_FILE|')) {
      // Chỉ tin đường dẫn nằm hẳn trong thư mục đích; nếu không, bước tìm theo mã (findOutputByToken) sẽ xử lý.
      const reportedPath = line.slice('TUBMEDIA_FILE|'.length);
      const acceptedPath = acceptPathInside(active.request.outputDirectory, reportedPath);
      if (!acceptedPath) {
        this.logger.warn(
          'quick-download',
          'OUTPUT_PATH_REJECTED',
          'Bỏ qua đường dẫn tệp do yt-dlp báo về vì nằm ngoài thư mục đích.',
          { jobId: active.status.taskId, metadata: { reportedPath } }
        );
        return;
      }
      active.status.outputPath = acceptedPath;
      if (!active.status.title) {
        const recoveredTitle = titleFromOutputPath(active.status.outputPath);
        if (recoveredTitle) active.status.title = recoveredTitle;
      }
      active.status.phase = 'processing';
      active.status.progress = Math.max(99, active.status.progress);
      active.status.message = `Đang hoàn tất tệp ${quickMediaLabel(active.request.mediaMode)}.`;
      this.publish(active);
      return;
    }

    if (line.startsWith('TUBMEDIA_PROGRESS|')) {
      const parts = line.split('|');
      active.status.phase = 'downloading';
      active.status.progress = parseProgressPercent(parts[1] ?? '');
      active.status.speed = (parts[2] ?? '').trim();
      active.status.eta = (parts[3] ?? '').trim();
      active.status.downloadedBytes = parseByteValue(parts[4] ?? '');
      active.status.totalBytes = parseByteValue(parts[5] ?? '');
      active.status.message =
        active.status.mediaMode === 'audio-only'
          ? active.status.mode === 'range'
            ? 'Đang tải đoạn âm thanh đã chọn.'
            : 'Đang tải toàn bộ tệp âm thanh.'
          : active.status.mode === 'range'
            ? 'Đang tải đoạn video đã chọn.'
            : 'Đang tải toàn bộ video.';
      this.publish(active);
    }
  }

  private quickDiskMinimumBytes(estimatedBytes = 0): number {
    const settings = this.settings?.get();
    const profiles = this.settings?.profiles().resources ?? [];
    const selected = profiles.find((profile) => profile.id === settings?.defaultResourceProfileId);
    return requiredFreeDiskBytesForDownload(selected, estimatedBytes);
  }

  private async quickDiskState(
    paths: readonly string[],
    estimatedBytes = 0
  ): Promise<{
    ready: boolean;
    folder: string;
    freeBytes: number;
    requiredBytes: number;
  }> {
    const requiredBytes = this.quickDiskMinimumBytes(estimatedBytes);
    for (const folder of new Set(paths)) {
      const info = await statfs(folder);
      const freeBytes = Number(info.bavail) * Number(info.bsize);
      if (freeBytes < requiredBytes) return { ready: false, folder, freeBytes, requiredBytes };
    }
    return { ready: true, folder: paths[0] ?? '', freeBytes: 0, requiredBytes };
  }

  private formatDiskBytes(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return '0 GB';
    return `${(value / 1024 ** 3).toFixed(1)} GB`;
  }

  private async assertQuickDiskSpace(paths: readonly string[]): Promise<void> {
    const disk = await this.quickDiskState(paths);
    if (disk.ready) return;
    throw new Error(
      `Ổ đĩa chứa ${disk.folder} chỉ còn ${this.formatDiskBytes(disk.freeBytes)}, cần tối thiểu ` +
        `${this.formatDiskBytes(disk.requiredBytes)} để tải an toàn. Hãy dọn dung lượng rồi thử lại.`
    );
  }

  private scheduleQuickDiskGuard(active: ActiveQuickTask): void {
    const now = Date.now();
    if (active.diskCheckInFlight || now - active.lastDiskCheckAt < 5_000) return;
    active.lastDiskCheckAt = now;
    active.diskCheckInFlight = true;

    void this.quickDiskState([active.request.outputDirectory, active.tempDirectory])
      .then(async (disk) => {
        active.diskCheckWarningLogged = false;
        if (disk.ready || this.activeTask !== active || TERMINAL_PHASES.has(active.status.phase)) return;
        const shown = formatDiskShortfall(disk.freeBytes, disk.requiredBytes);
        const message =
          `Ổ đĩa chứa ${disk.folder} chỉ còn ${shown.free}, thấp hơn mức an toàn ` +
          `${shown.required}. Tải nhanh đã tạm dừng để tránh đầy ổ; ` +
          'hãy dọn dung lượng rồi nhấn Tiếp tục.';
        const pausedProcesses = await this.processes.pauseByJob(active.status.taskId).catch(() => 0);
        if (pausedProcesses === 0) {
          active.controller.abort();
          return;
        }
        active.status.phase = 'paused';
        active.status.errorCode = 'DISK_FULL';
        active.status.error = message;
        active.status.message = message;
        active.status.speed = '';
        active.status.eta = '';
        this.publish(active);
        this.logger.warn('quick-download', 'QUICK_DOWNLOAD_DISK_GUARD_PAUSED', message, {
          jobId: active.status.taskId,
          metadata: {
            folder: disk.folder,
            freeBytes: disk.freeBytes,
            requiredBytes: disk.requiredBytes
          }
        });
      })
      .catch((error: unknown) => {
        if (active.diskCheckWarningLogged) return;
        active.diskCheckWarningLogged = true;
        this.logger.warn(
          'quick-download',
          'QUICK_DOWNLOAD_DISK_CHECK_WARNING',
          `Không thể kiểm tra dung lượng trong khi tải: ${error instanceof Error ? error.message : String(error)}`,
          { jobId: active.status.taskId }
        );
      })
      .finally(() => {
        active.diskCheckInFlight = false;
      });
  }

  private async finishTask(active: ActiveQuickTask, code: number): Promise<void> {
    if (code !== 0) {
      const joinedLines = active.recentLines.join('\n');
      if (isGeoRestrictedText(joinedLines)) {
        throw new Error(finalDownloadFailureMessage('unavailable', null, joinedLines));
      }
      const detail = this.lastUsefulError(active.recentLines);
      const contentLabel = active.status.mediaMode === 'audio-only' ? 'âm thanh' : 'video';
      throw new Error(detail ? `Tải ${contentLabel} thất bại: ${detail}` : `yt-dlp kết thúc với mã ${code}.`);
    }

    if (!active.status.outputPath || !existsSync(active.status.outputPath)) {
      active.status.outputPath = await this.findOutputByToken(
        active.status.outputDirectory,
        active.outputToken
      );
    }

    if (!active.status.outputPath || !existsSync(active.status.outputPath)) {
      throw new Error('yt-dlp báo hoàn tất nhưng không tìm thấy file đầu ra.');
    }

    if (active.status.mediaMode === 'video-only') await this.stripAudioTrack(active, active.status.outputPath);

    active.status.phase = 'verifying';
    active.status.progress = 99.5;
    active.status.message = 'Đang kiểm tra file đầu ra bằng ffprobe/FFmpeg.';
    this.publish(active);

    const expectedDuration =
      active.status.mode === 'range' &&
      active.status.requestedStartSeconds !== null &&
      active.status.requestedEndSeconds !== null
        ? active.status.requestedEndSeconds - active.status.requestedStartSeconds
        : undefined;

    const durationToleranceExtraSeconds =
      active.status.mode === 'range' && !active.request.accurateCut ? 15 : undefined;
    const verifyWith = (audio: boolean): ReturnType<FileVerifier['verify']> =>
      this.verifier.verify(active.status.outputPath!, 'standard', expectedDuration, {
        jobId: active.status.taskId,
        signal: active.controller.signal,
        expectedStreams: { video: active.status.mediaMode !== 'audio-only', audio },
        ...(durationToleranceExtraSeconds !== undefined ? { durationToleranceExtraSeconds } : {})
      });
    let checked = await verifyWith(active.status.mediaMode !== 'video-only');

    // Nhiều video hợp lệ vốn không có kênh âm thanh (clip im lặng, hoạt họa, ghi màn hình). yt-dlp đã tải
    // đúng thứ nguồn cung cấp nên chỉ báo cảnh báo, không đánh dấu thất bại nếu đây là lỗi duy nhất.
    if (
      !checked.ok &&
      active.status.mediaMode === 'video-audio' &&
      checked.reasons.length === 1 &&
      checked.reasons[0] === AUDIO_STREAM_MISSING_REASON
    ) {
      const silent = await verifyWith(false);
      if (silent.ok) {
        checked = silent;
        active.status.warnings.push('Video nguồn không có kênh âm thanh nên tệp đầu ra chỉ có hình.');
      }
    }

    active.status.actualDurationSeconds = checked.duration;
    if (!checked.ok) {
      throw new Error(`File đầu ra không đạt kiểm tra: ${checked.reasons.join('; ')}`);
    }

    active.status.phase = 'completed';
    active.status.progress = 100;
    active.status.message =
      active.status.mediaMode === 'audio-only'
        ? 'Đã tải và kiểm tra xong tệp âm thanh.'
        : active.status.mediaMode === 'video-only'
          ? 'Đã tải và kiểm tra xong video không âm thanh.'
          : active.status.mode === 'range'
            ? 'Đã tải và kiểm tra xong đoạn video.'
            : 'Đã tải và kiểm tra xong video.';
    active.status.completedAt = new Date().toISOString();
    active.status.error = null;
    active.status.errorCode = null;
    this.cookieBlockedRequest = null;
    this.publish(active);
    await this.cleanupActive(active, true);

    // Sửa lỗi (2026-09-23): ghi credit KHÔNG được chặn báo "hoàn tất" — trước đây bước này chạy TRƯỚC
    // khi đặt phase='completed', nên nếu remux ffmpeg chạy lâu hơn dự kiến trên một video thật (file
    // lớn hơn, đĩa/diệt virus quét tệp mới ghi...), toàn bộ nút trên trang Tải nhanh (đều disabled khi
    // "running") sẽ bị khóa suốt thời gian đó — đúng như bị báo "app đơ, vòng xoay quay mãi". Giờ chạy
    // NGẦM sau khi đã báo hoàn tất: người dùng dùng được ứng dụng ngay, credit ghi thêm phía sau.
    if (active.request.embedCredit) {
      const creditPromise = this.embedCreditMetadata(active, active.status.outputPath)
        .then(() => this.publish(active))
        .catch((error: unknown) => {
          this.logger.warn(
            'quick-download',
            'QUICK_DOWNLOAD_CREDIT_METADATA_BACKGROUND_FAILED',
            error instanceof Error ? error.message : String(error),
            { jobId: active.status.taskId }
          );
        })
        .finally(() => {
          if (this.creditTask === creditPromise) this.creditTask = null;
        });
      this.creditTask = creditPromise;
    }
  }

  /**
   * "Chỉ video" chọn luồng `bv*`, nhưng nguồn chỉ có định dạng gộp (liên kết trực tiếp, nhiều mạng xã hội)
   * thì yt-dlp vẫn trả về tệp có cả âm thanh. Nếu tệp còn âm thanh thì cắt bỏ (copy, không mã hóa lại).
   */
  private async stripAudioTrack(active: ActiveQuickTask, outputPath: string): Promise<void> {
    const ffprobe = this.tools.get('ffprobe');
    const ffmpeg = this.tools.get('ffmpeg');
    if (!ffprobe.executablePath || !ffmpeg.executablePath) return;
    const signal = active.controller.signal;
    const common = { jobId: active.status.taskId, signal, priority: 'below_normal' as const };

    const probe = await this.processes.run({
      ...common,
      tool: 'ffprobe',
      executablePath: ffprobe.executablePath,
      args: ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', outputPath],
      timeoutMs: 60_000
    });
    // ffprobe lỗi thì để bước kiểm tra đầu ra báo lỗi thật; không có luồng âm thanh thì không cần làm gì.
    if (probe.code !== 0 || !probe.stdoutTail.trim()) return;

    active.status.phase = 'processing';
    active.status.message = 'Nguồn chỉ có luồng gộp hình và tiếng: đang loại bỏ âm thanh khỏi video.';
    this.publish(active);

    const extension = extname(outputPath);
    const stripped = join(dirname(outputPath), `${basename(outputPath, extension)}.noaudio${extension}`);
    try {
      const result = await this.processes.run({
        ...common,
        tool: 'ffmpeg',
        executablePath: ffmpeg.executablePath,
        args: ['-y', '-v', 'error', '-i', outputPath, '-map', '0:v', '-c', 'copy', '-an', stripped],
        timeoutMs: 30 * 60 * 1000
      });
      if (result.code !== 0 || !existsSync(stripped)) {
        throw new Error(result.stderrTail.trim() || `FFmpeg kết thúc với mã ${result.code}.`);
      }
      await renameWithRetry(stripped, outputPath, { jobId: active.status.taskId });
    } catch (error) {
      await rm(stripped, { force: true }).catch(() => undefined);
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      active.status.warnings.push('Không loại được âm thanh khỏi video; tệp được giữ nguyên gồm cả âm thanh.');
      this.logger.warn('quick-download', 'QUICK_DOWNLOAD_STRIP_AUDIO_FAILED', detail, {
        jobId: active.status.taskId
      });
    }
  }

  /**
   * Giai đoạn 6 mục 1 (2026-09-23): ghi nguồn gốc vào METADATA của chính tệp — không chèn chữ lên
   * hình, không mã hóa lại (chỉ remux -c copy để giữ tốc độ nhanh, đúng lựa chọn đã duyệt). Ghi vào
   * cả `artist` (tên kênh, nếu có — bỏ qua nếu không lấy được, không để trống/báo lỗi) lẫn `comment`
   * (khối đầy đủ: nguồn, URL, ngày tải, đoạn đã cắt nếu có) để công cụ nào cũng đọc được ít nhất một
   * trong hai. Lỗi remux chỉ là cảnh báo — giữ nguyên tệp gốc, không làm hỏng lượt tải.
   */
  private async embedCreditMetadata(active: ActiveQuickTask, outputPath: string): Promise<void> {
    const ffmpeg = this.tools.get('ffmpeg');
    if (!ffmpeg.executablePath) return;

    const uploader = active.uploaderName.trim();
    const downloadDate = new Date().toISOString().slice(0, 10);
    const commentLines = [
      ...(uploader ? [`Nguồn: ${uploader}`] : []),
      `URL: ${active.request.url}`,
      `Ngày tải: ${downloadDate}`,
      ...(active.status.mode === 'range' &&
      active.status.requestedStartSeconds !== null &&
      active.status.requestedEndSeconds !== null
        ? [
            `Đoạn đã cắt: ${formatQuickDownloadTime(active.status.requestedStartSeconds)}–${formatQuickDownloadTime(active.status.requestedEndSeconds)}`
          ]
        : [])
    ];
    const comment = commentLines.join('\n');

    // KHÔNG cập nhật active.status.message/publish ở đây nữa — bước này chạy NGẦM sau khi đã báo
    // "hoàn tất" (xem lời gọi ở nơi gọi hàm này); ghi đè message lúc này sẽ khiến trạng thái hiển thị
    // giật lùi từ "Đã tải xong" về một dòng "đang xử lý" gây hiểu lầm dù phase vẫn là 'completed'.
    const extension = extname(outputPath);
    const tempOutput = join(dirname(outputPath), `${basename(outputPath, extension)}.credit${extension}`);

    try {
      const result = await this.processes.run({
        jobId: active.status.taskId,
        signal: active.controller.signal,
        priority: 'below_normal',
        tool: 'ffmpeg',
        executablePath: ffmpeg.executablePath,
        args: [
          '-y',
          '-v',
          'error',
          '-i',
          outputPath,
          '-map',
          '0',
          '-c',
          'copy',
          ...(uploader ? ['-metadata', `artist=${uploader}`] : []),
          '-metadata',
          `comment=${comment}`,
          tempOutput
        ],
        // Remux -c copy chỉ đổi header container, không mã hóa lại — vài phút là đủ dư cho cả tệp rất
        // lớn. Chạy nền (không chặn "hoàn tất") nên không cần mốc 30 phút như các bước xử lý chính.
        timeoutMs: 5 * 60 * 1000
      });
      if (result.code !== 0 || !existsSync(tempOutput)) {
        throw new Error(result.stderrTail.trim() || `FFmpeg kết thúc với mã ${result.code}.`);
      }
      await renameWithRetry(tempOutput, outputPath, { jobId: active.status.taskId });
    } catch (error) {
      await rm(tempOutput, { force: true }).catch(() => undefined);
      if (active.controller.signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      active.status.warnings.push('Không ghi được thông tin nguồn gốc vào tệp; tệp được giữ nguyên.');
      this.logger.warn('quick-download', 'QUICK_DOWNLOAD_CREDIT_METADATA_FAILED', detail, {
        jobId: active.status.taskId
      });
    }
  }

  private skipRemovedTask(active: ActiveQuickTask): void {
    if (TERMINAL_PHASES.has(active.status.phase)) return;
    active.status.phase = 'skipped';
    active.status.progress = 100;
    active.status.error = null;
    active.status.errorCode = null;
    active.status.message =
      'Video này đã bị xóa khỏi YouTube nên Tubmedia đã bỏ qua, không coi đây là lỗi tải.';
    active.status.completedAt = new Date().toISOString();
    this.publish(active);
    this.logger.warn('quick-download', 'QUICK_DOWNLOAD_SOURCE_REMOVED', active.status.message, {
      jobId: active.status.taskId
    });
  }

  private failTask(active: ActiveQuickTask, message: string, errorCode: QuickDownloadErrorCode | null): void {
    if (TERMINAL_PHASES.has(active.status.phase)) return;
    active.status.phase = 'failed';
    active.status.error = message;
    active.status.errorCode = errorCode;
    active.status.message = message;
    active.status.completedAt = new Date().toISOString();
    this.publish(active);
    this.logger.error('quick-download', 'QUICK_DOWNLOAD_FAILED', message, {
      jobId: active.status.taskId,
      metadata: {
        outputPath: active.status.outputPath,
        recentLines: active.recentLines.slice(-10)
      }
    });
  }

  private publish(active: ActiveQuickTask): void {
    this.statuses.set(active.status.taskId, cloneStatus(active.status));
    this.pruneStatuses();
    // 2026-11-06: persist() đã ghi nhật ký QUICK_DOWNLOAD_STATE_WRITE_FAILED khi lỗi (persistTail) nhưng vẫn ném lại — ở đây
    // không ai chờ nên phải bắt, không thì thành unhandled rejection (kiểm đầy đủ trước phát hành 1.7.5 trượt vì việc này).
    void this.persist().catch(() => undefined);
  }

  private async cleanupActive(active: ActiveQuickTask, removeTemp: boolean): Promise<void> {
    if (removeTemp) {
      await rm(active.tempDirectory, {
        recursive: true,
        force: true
      }).catch(() => undefined);
    }

    if (this.activeTask === active) this.activeTask = null;
    // Lỗi ghi trạng thái đã được persist() ghi nhật ký; không để nó thành lỗi không ai bắt của lượt tải.
    await this.persist().catch(() => undefined);
  }

  private async persist(): Promise<void> {
    const snapshot: PersistedQuickDownloadState = {
      version: 1,
      statuses: [...this.statuses.values()].map(cloneStatus)
    };
    const pending = `${this.statePath}.${process.pid}.pending`;

    const writeOnce = async (): Promise<void> => {
      await mkdir(dirname(this.statePath), { recursive: true });
      await writeFile(pending, JSON.stringify(snapshot, null, 2), 'utf8');
      await rename(pending, this.statePath).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
        await rm(this.statePath, { force: true });
        await rename(pending, this.statePath);
      });
    };

    const operation = this.persistTail.then(async () => {
      try {
        await writeOnce();
      } catch (error) {
        // TUBMEDIA QUICK DOWNLOAD STATE RACE HOTFIX (2026-09-25): lỗi thật gặp khi phát hành v1.4.0 —
        // ENOENT trên CI (không lộ trên máy phát triển vì máy nhanh hơn nhiều). mkdir({recursive:true})
        // ở trên KHÔNG đủ nếu một thao tác KHÁC (ví dụ dọn dẹp thư mục tạm chạy đồng thời) xóa đúng thư
        // mục đó NGAY SAU khi mkdir() vừa tạo xong nhưng TRƯỚC khi writeFile() kịp chạy — một khoảng hở
        // TOCTOU thật, không phải "quên mkdir". Thử lại đúng MỘT lần (mkdir lại rồi ghi lại) trước khi
        // coi là lỗi thật; nếu lần thử lại cũng thất bại thì mới báo lỗi như cũ.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await writeOnce();
      }
    });

    this.persistTail = operation.catch((error: unknown) => {
      this.logger.warn(
        'quick-download',
        'QUICK_DOWNLOAD_STATE_WRITE_FAILED',
        `Không thể lưu trạng thái Tải nhanh: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    await operation;
  }

  private async assertWritableDirectory(directory: string): Promise<void> {
    const info = await stat(directory).catch(() => null);
    if (!info?.isDirectory()) throw new Error('Thư mục lưu video không tồn tại.');

    await access(directory, fsConstants.W_OK).catch(() => {
      throw new Error('Tubmedia không có quyền ghi vào thư mục đã chọn.');
    });
  }

  private async findOutputByToken(outputDirectory: string, token: string): Promise<string | null> {
    const entries = await readdir(outputDirectory, {
      withFileTypes: true
    }).catch(() => []);
    const matches: Array<{ path: string; modifiedAt: number }> = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.includes(token) || entry.name.endsWith('.part')) {
        continue;
      }

      const fullPath = join(outputDirectory, entry.name);
      const info = await stat(fullPath).catch(() => null);
      if (info && info.size > 0) {
        matches.push({ path: fullPath, modifiedAt: info.mtimeMs });
      }
    }

    matches.sort((left, right) => right.modifiedAt - left.modifiedAt);
    return matches[0]?.path ?? null;
  }

  private lastUsefulError(lines: string[]): string | null {
    const ignored = ['TUBMEDIA_PROGRESS|', '[download]', '[Merger]', '[ExtractAudio]'];

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (line && !ignored.some((prefix) => line.startsWith(prefix))) {
        return line.slice(0, 500);
      }
    }
    return null;
  }

  private pruneStatuses(): void {
    if (this.statuses.size <= 30) return;
    const removable = [...this.statuses.entries()]
      .filter(([, status]) => TERMINAL_PHASES.has(status.phase))
      .sort((left, right) => left[1].startedAt.localeCompare(right[1].startedAt));

    while (this.statuses.size > 20 && removable.length > 0) {
      const next = removable.shift();
      if (next) this.statuses.delete(next[0]);
    }
  }
}
