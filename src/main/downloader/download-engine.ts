/* TUBMEDIA_V132_DOWNLOAD_STALL_RECOVERY_R11 */
import { copyFile, link, readdir, rm, stat } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { PROGRESS_MARKER } from '@shared/constants/app.js';
import { effectiveConcurrentFragments } from '@shared/utils/hardware-recommendation.js';
import {
  AuthenticationRequiredError,
  BrowserCookieLockedError,
  CookiesExpiredError,
  RetryWithConfiguredCookiesError,
  DiskFullError,
  DownloadFailedError,
  SourceRateLimitedError,
  ToolNotFoundError,
  SourceRemovedError
} from '@shared/errors/app-errors.js';
import type { AppSettings, MediaInfo, ProcessPriority, QueueJob, ResourceProfile, VerificationLevel } from '@shared/types/domain.js';
import { audioIssueFor, audioIssueNote, audioNeedsAacForMp4, formatPromisesAudio, type AudioIssue } from '@shared/utils/audio-presence.js';
import {
  downloadPolicyForWorkflow,
  effectiveDownloadBounds,
  formatSelectorForWorkflow,
  formatSortForWorkflow,
  isCapCutDownloadMode,
  mergeOutputFormat,
  planCapCutCompatibility,
  settingsForDownloadWorkflow,
  type DownloadWorkflow,
  validateDownloadedQuality,
  validateSelectedDownloadSize
} from '@shared/utils/download-quality.js';
import {
  buildFfmpegStallMessage,
  FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
  FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
  FfmpegProgressTracker,
  isFfmpegFaststartSecondPassLine,
  parseFfmpegOutTimeSeconds
} from '@shared/utils/ffmpeg-progress.js';
import { sanitizeFilename } from '@shared/utils/filename.js';
import type { GoogleDriveDownloadOutcome, GoogleDriveService } from './google-drive-service.js';
import {
  browserCookieNotFoundMessage,
  classifyYtDlpFailure,
  pathTooLongLength,
  sanitizeYtDlpDiagnostic,
  unsupportedSourceUrlMessage,
  ytDlpFailureLogMessage,
  retryableDownloadFailureMessage,
  finalDownloadFailureMessage
} from '@shared/utils/download-failure.js';
import { rateLimitPlatformLabel } from '@shared/utils/rate-limit-backoff.js';
import { browserCookieDpapiMessage } from '@shared/utils/cookie-guidance.js';
import { hasConfiguredCookies, shouldAttachConfiguredCookies } from '@shared/utils/cookie-policy.js';
import { cleanExternalText } from '@shared/utils/text-encoding.js';
import { downloadLinkTag } from '@shared/utils/url.js';
import type { MediaSourceRepository } from '../database/repositories/media-source-repository.js';
import type { ProjectRepository } from '../database/repositories/project-repository.js';
import type { Logger } from '../logging/logger.js';
import { ensureDirectory } from '../files/ensure-directory.js';
import { commitFileWithoutOverwrite, nonConflictingPath, renameWithRetry } from '../files/non-conflicting-path.js';
import { capCutFilterChain, isCapCutOneFileMode } from '@shared/utils/capcut-encode.js';
import { ensureTubmediaOwnedDirectory, isReservedTubmediaDirectory } from '../files/file-ownership.js';
import type { FileVerifier } from '../media/file-verifier.js';
import type { MediaAnalyzer } from '../media/media-analyzer.js';
import type { QuarantineService } from '../media/quarantine-service.js';
import type { ProcessManager } from '../processes/process-manager.js';
import { runFfmpegWithFastAacRescue } from '../processes/ffmpeg-aac-rescue.js';
import type { SettingsService } from '../settings/settings-service.js';
import type { ToolManager } from '../tools/tool-manager.js';
import { parseYtDlpProgress, YTDLP_PROGRESS_FLAGS, YTDLP_UTF8_FLAGS } from './ytdlp-progress.js';
import { buildSafeYtDlpArguments } from './ytdlp-arguments.js';
import { ytDlpJsRuntimeArguments } from './ytdlp-js-runtime.js';
import { FormatProbeGuard, probeAvailableFormats, type FormatProbeResult } from './format-probe.js';
import { diagnoseFormatUnavailable, type FormatUnavailableDiagnosis } from '@shared/utils/format-availability.js';
import { formatAppFaultMessage } from '@shared/utils/user-action-message.js';
import type { AppFaultInput } from '../diagnostics/auto-error-report.js';
// Rà soát toàn diện (2026-09-24) — mục 2.2: logic dựng tham số cookie gộp về dùng chung với các luồng
// yt-dlp khác (quick-download-command.ts, preview-frame-command.ts) — không đổi hành vi, chỉ tổ chức
// lại code.
import { buildCookieArguments } from './ytdlp-cookie-arguments.js';
import { withLeasedCookieFile, type CookieJarStore, type CookieRunOutcome } from '../cookies/cookie-jar-store.js';
import { acceptPathInside } from '../files/path-containment.js';
import { downloadPacingArgs, type DownloadPacingContext } from '@shared/utils/download-pacing.js';
import { detectVideoStreamShortfall } from '@shared/utils/video-stream-shortfall.js';
import { createYtDlpNoteCollector } from '@shared/utils/ytdlp-notes.js';
import { planDownloadName, UNTITLED_DOWNLOAD_NAME } from '@shared/utils/download-path-budget.js';
import { applyBridgeJobSettings } from '@shared/bridge/bridge-contract.js';

export interface DownloadProgress {
  percent: number;
  speed: string | null;
  etaSeconds: number | null;
  stage?: 'analyzing' | 'downloading' | 'processing' | 'verifying';
  stageLabel?: string;
  elapsedSeconds?: number;
  displayName?: string;
}

export interface DownloadResult {
  outputPath: string;
  skipped: boolean;
  resultMessage: string;
  /** Mục 5: bản cũ vừa được bản mới thay — vẫn nằm trong khu cách ly, hàng đợi báo "Đã giữ bản cũ". */
  keptOldVersions?: Array<{ path: string; bytes: number }>;
  /** P1: tệp không có luồng tiếng ('missing') hoặc tiếng im lặng hoàn toàn ('silent') — do nguồn, không phải lỗi tải. */
  audioIssue?: AudioIssue;
  /** P1: đỉnh âm lượng đo được (dB) khi tiếng im lặng. */
  audioMaxVolumeDb?: number;
  /** 1.8.0: cảnh báo chất lượng (vd. CapCut + bật "Cho phép thấp hơn" nên tải bản dưới 1080p). */
  qualityWarning?: string;
}

export function isFinalDownloadForMediaId(fileName: string, mediaId: string): boolean {
  if (!/^[A-Za-z0-9_.-]{3,200}$/.test(mediaId)) return false;
  const escaped = mediaId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 2026-11-02: tên tệp hiện nay là "<tiêu đề> [mã video] [LINK_…].mp4" — nhận cả mã liên kết đứng sau mã video (trước đây
  // chỉ nhận "[mã video].mp4" nên cách dò dự phòng này không bao giờ khớp).
  // 1.7.5: nhận cả bản CapCut "….capcut-edit-<thời điểm>.mp4" — sau khi dọn bản gốc trùng chỉ còn bản này, dán lại link không
  // được tải lại. Bản gốc còn thì vẫn được chọn trước (điểm xếp hạng trong findExisting…).
  return new RegExp(`\\[${escaped}\\](?: \\[LINK_[A-F0-9]{12}\\])?(?:\\.capcut-edit-\\d+)?\\.(?:mp4|mkv|webm|mov|m4v)$`, 'i').test(
    fileName
  );
}

export function isFinalDownloadForLinkTag(fileName: string, linkTag: string): boolean {
  if (!/^LINK_[A-F0-9]{12}$/.test(linkTag)) return false;
  const escaped = linkTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\[${escaped}\\](?:\\.capcut-edit-\\d+)?\\.(?:mp4|mkv|webm|mov|m4v)$`, 'i').test(fileName);
}

/** Bản dựng CapCut Tubmedia tạo cạnh video gốc: "<tên gốc>.capcut-edit-<thời điểm>.mp4". */
export function isCapCutEditCopy(path: string): boolean {
  return /\.capcut-edit-\d+\.mp4$/i.test(path);
}

/**
 * 2026-11-02: Tải danh sách ghi nhớ video GỐC thay vì bản dựng CapCut vừa tạo từ nó. Quy trình ghép giữ như cũ (đầu vào ghép
 * đọc qua chính bản ghi này — đổi sẽ đổi thành phẩm ghép).
 */
function recordsMasterNotEditCopy(workflow: DownloadWorkflow, master: string, prepared: string): boolean {
  return workflow === 'download-only' && prepared !== master && isCapCutEditCopy(prepared) && !isCapCutEditCopy(master);
}

/**
 * 2026-11-02 (chống lag): mã hoá bản dựng CapCut là việc nền nặng — chạy dưới mức thường để máy luôn ưu tiên việc người dùng
 * đang làm; hồ sơ đã đặt thấp hơn (idle) thì giữ.
 */
export function backgroundEncodePriority(priority: ProcessPriority): ProcessPriority {
  return priority === 'idle' ? 'idle' : 'below_normal';
}

/** 1.7.5: hàng đợi cấp lượt mã hoá CapCut — trả chỗ tải ngay, chờ tới khi dưới trần theo CPU; trả về hàm nhả lượt. */
export type EncodeSlotProvider = (
  job: QueueJob,
  threadsPerEncode: number,
  signal: AbortSignal,
  onWaiting: () => void
) => Promise<() => void>;

/** Tệp mã hoá dở bị bỏ lại quá lâu (app tắt/khởi động lại giữa chừng) — đang mã hoá thì tệp luôn được ghi tiếp. */
const STALE_PENDING_EDIT_MS = 10 * 60 * 1000;

export class DownloadEngine {
  private readonly cookieRequiredJobs = new Set<string>();
  /** S2: tác vụ đã gặp tệp có sẵn đang được danh sách khác dùng — lượt tải lại phải ghi ra tệp mới tên khác. */
  private readonly sharedFileKeptJobs = new Set<string>();
  /** Số lần yt-dlp báo đường dẫn quá dài cho từng tác vụ — lượt thử lại đặt tên ngắn hơn (xem planDownloadName). */
  private readonly pathTooLongStrikes = new Map<string, number>();
  /** Tác vụ đang chạy lại sau khi tìm lại được video trong thư mục (tệp đã ghi nhớ bị mất) — chặn lặp vô hạn. */
  private readonly rediscoveringJobs = new Set<string>();
  private cookieJar: CookieJarStore | null = null;
  private googleDrive: GoogleDriveService | null = null;

  /** yt-dlp nhận bản sao tạm của tệp cookies cho mỗi lượt (xem cookie-jar-store.ts). */
  private encodeSlotProvider: EncodeSlotProvider | null = null;
  /** 1.8.0 việc C: bộ nhớ đệm theo video + giới hạn 3 lượt dò định dạng/phút/nền tảng + bỏ qua khi nền tảng bị 429. */
  private readonly formatProbeGuard = new FormatProbeGuard();
  /** 1.8.0: tự lưu báo cáo khi yt-dlp trả về lỗi chưa phân loại được (unknown). */
  private appFaultReporter: ((input: AppFaultInput) => void) | null = null;

  /** Chưa đặt (bài kiểm, công cụ khác) → mã hoá ngay như trước. */
  public setEncodeSlotProvider(provider: EncodeSlotProvider): void {
    this.encodeSlotProvider = provider;
  }

  public setFormatProbeBlockedCheck(check: (platform: string) => boolean): void {
    this.formatProbeGuard.setPlatformBlockedCheck(check);
  }

  public setAppFaultReporter(reporter: (input: AppFaultInput) => void): void {
    this.appFaultReporter = reporter;
  }

  /**
   * 1.7.5: xoá tệp mã hoá dở "<tên>.capcut-edit-<thời điểm>.pending.mp4" cạnh video mà lần trước bỏ lại (app tắt hoặc khởi
   * động lại giữa lúc mã hoá — đo thật 2026-11-03: 15 tệp, 10,4 GB). Chỉ xoá tệp không được ghi trong 10 phút gần đây.
   */
  private async removeStalePendingEditCopies(input: string, job: QueueJob): Promise<void> {
    const folder = dirname(input);
    const extension = extname(input);
    const prefix = `${basename(input, extension)}.capcut-edit-`;
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !/\.capcut-edit-\d+\.pending\.mp4$/i.test(entry.name)) continue;
      const path = join(folder, entry.name);
      const modified = await stat(path).then((value) => value.mtimeMs).catch(() => Date.now());
      if (Date.now() - modified < STALE_PENDING_EDIT_MS) continue;
      await rm(path, { force: true }).catch(() => undefined);
      this.logger.info('cleanup', 'CAPCUT_STALE_PENDING_REMOVED', `Đã xoá tệp mã hoá dở bị bỏ lại: ${entry.name}.`, {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { path }
      });
    }
  }

  public setCookieJar(jar: CookieJarStore): void {
    this.cookieJar = jar;
  }

  public setGoogleDrive(service: GoogleDriveService): void {
    this.googleDrive = service;
  }

  private async movePartFileToDestination(
    partPath: string,
    destinationPath: string,
    job: QueueJob
  ): Promise<void> {
    try {
      await renameWithRetry(partPath, destinationPath, {
        jobId: job.id,
        projectId: job.projectId
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    }
    await copyFile(partPath, destinationPath);
    const [srcStat, dstStat] = await Promise.all([stat(partPath), stat(destinationPath)]);
    if (srcStat.size !== dstStat.size) {
      await rm(destinationPath, { force: true }).catch(() => undefined);
      throw new Error(`Dung lượng tệp sau khi chuyển sang thư mục tải không khớp (${dstStat.size}/${srcStat.size} byte).`);
    }
    await rm(partPath, { force: true }).catch(() => undefined);
  }

  public constructor(
    private readonly processes: ProcessManager,
    private readonly tools: ToolManager,
    private readonly sources: MediaSourceRepository,
    private readonly projects: ProjectRepository,
    private readonly settings: SettingsService,
    private readonly analyzer: MediaAnalyzer,
    private readonly verifier: FileVerifier,
    private readonly quarantine: QuarantineService,
    private readonly logger: Logger
  ) {}

  private async verifyFinal(
    job: QueueJob,
    path: string,
    level: VerificationLevel,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
    quarantineOnFailure = true,
    expectedDuration?: number
  ): Promise<void> {
    onProgress({
      percent: 0,
      speed: null,
      etaSeconds: null,
      stage: 'verifying'
    });
    this.logger.info(
      'download',
      'FINAL_VERIFICATION_STARTED',
      level === 'deep'
        ? 'Đang giải mã và kiểm tra toàn bộ video từ đầu đến cuối.'
        : `Đang kiểm tra tệp ở mức ${level}.`,
      {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { path, level }
      }
    );

    const checked = await this.verifier.verify(path, level, expectedDuration, {
      jobId: job.id,
      projectId: job.projectId,
      signal,
      onProgress: (percent) => {
        onProgress({
          percent,
          speed: null,
          etaSeconds: null,
          stage: 'verifying'
        });
      }
    });
    if (!checked.ok) {
      const project = job.projectId ? this.projects.get(job.projectId) : null;
      if (project && quarantineOnFailure) {
        const quarantined = await this.quarantine.move(
          path,
          checked.reasons.join('; '),
          { jobId: job.id, projectId: project.id }
        );
        throw new DownloadFailedError(
          `Tệp tải xong không hợp lệ và đã chuyển vào khu cách ly: ${quarantined}. ${checked.reasons.join(' ')}`,
          false,
          { failureSubtype: 'file_invalid' }
        );
      }
      throw new DownloadFailedError(`Tệp tải xong không hợp lệ: ${checked.reasons.join('; ')}`, false, { failureSubtype: 'file_invalid' });
    }

    // P4 (2026-10-21): thời lượng tệp lấy theo luồng dài nhất nên luồng hình bị mất mảnh vẫn "khớp" — so riêng luồng hình.
    const streams = await this.analyzer.analyze(path, job.id);
    const shortfall = detectVideoStreamShortfall({
      videoStreamDuration: streams.videoStreamDuration,
      audioStreamDuration: streams.audioStreamDuration,
      expectedDuration
    });
    if (shortfall) {
      const reason =
        `Luồng hình chỉ dài ${shortfall.videoSeconds.toFixed(1)} s, thiếu ${shortfall.missingSeconds.toFixed(1)} s so với ` +
        (shortfall.reference === 'audio'
          ? `luồng tiếng (${shortfall.referenceSeconds.toFixed(1)} s)`
          : `thời lượng nền tảng công bố (${shortfall.referenceSeconds.toFixed(1)} s)`) +
        ' — một phần hình bị mất trong lúc tải.';
      this.logger.warn('download', 'DOWNLOAD_VIDEO_STREAM_SHORT', reason, {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { path, ...shortfall, ...(expectedDuration !== undefined ? { expectedDuration } : {}) }
      });
      const details = { reason: 'VIDEO_STREAM_SHORT', failureSubtype: 'video_short', ...shortfall };
      const project = job.projectId ? this.projects.get(job.projectId) : null;
      if (project && quarantineOnFailure) {
        const quarantined = await this.quarantine.move(path, reason, { jobId: job.id, projectId: project.id });
        throw new DownloadFailedError(
          `Tệp tải về bị hụt hình: ${reason} Tubmedia đã chuyển tệp lỗi vào khu cách ly (${quarantined}) và sẽ tự tải lại.`,
          true,
          details
        );
      }
      throw new DownloadFailedError(`Tệp tải về bị hụt hình: ${reason}`, true, details);
    }

    this.logger.info(
      'download',
      'FINAL_VERIFICATION_COMPLETED',
      `Kiểm tra ${level} hoàn tất; tệp có thể đọc xuyên suốt.`,
      {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { path, level, duration: checked.duration }
      }
    );
  }

  /** P1 (2026-10-10): đo tiếng tệp vừa tải/dùng lại; nguồn không có tiếng hoặc im lặng thì ghi cảnh báo rõ ràng. */
  private async assessAudio(
    job: QueueJob,
    projectId: string,
    path: string,
    info: MediaInfo,
    signal: AbortSignal
  ): Promise<Pick<DownloadResult, 'audioIssue' | 'audioMaxVolumeDb'>> {
    const hasAudioStream = Boolean(info.audioCodec);
    const level = hasAudioStream ? await this.verifier.measureAudio(path, { jobId: job.id, projectId, signal }) : null;
    const issue = audioIssueFor({ hasAudioStream, maxVolumeDb: level?.maxVolumeDb ?? null });
    if (!issue) return {};
    this.logger.warn(
      'download',
      issue === 'missing' ? 'DOWNLOAD_AUDIO_MISSING' : 'DOWNLOAD_AUDIO_SILENT',
      `${basename(path)}: ${audioIssueNote(issue)}`,
      {
        jobId: job.id,
        projectId,
        metadata: { path, audioCodec: info.audioCodec, maxVolumeDb: level?.maxVolumeDb ?? null, meanVolumeDb: level?.meanVolumeDb ?? null }
      }
    );
    const maxVolumeDb = level?.maxVolumeDb;
    return {
      audioIssue: issue,
      ...(typeof maxVolumeDb === 'number' && Number.isFinite(maxVolumeDb) ? { audioMaxVolumeDb: maxVolumeDb } : {})
    };
  }

  private async remuxToPreferredContainer(
    job: QueueJob,
    input: string,
    appSettings: AppSettings,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
    allowAudioConversion = false
  ): Promise<string> {
    if (appSettings.downloadContainerPreference === 'mkv') return input;
    const alreadyMp4 = extname(input).toLowerCase() === '.mp4';
    // P3 (2026-10-10): Tải danh sách — tiếng Opus/Vorbis/FLAC… nằm trong MP4 thì nhiều phần mềm dựng và trình phát Windows
    // "không có tiếng". Chuyển riêng phần tiếng sang AAC, hình giữ nguyên (-c:v copy). Nguồn của quy trình ghép giữ nguyên vì
    // bước ghép tự chuẩn hóa tiếng.
    const audioCodec =
      !allowAudioConversion || job.input.workflow === 'download-merge'
        ? null
        : (await this.analyzer.analyze(input, job.id)).audioCodec;
    const convertAudio = audioNeedsAacForMp4(audioCodec);
    if (alreadyMp4 && !convertAudio) return input;

    const ffmpeg = this.tools.get('ffmpeg');
    if (!ffmpeg.available || !ffmpeg.executablePath) {
      if (appSettings.downloadContainerPreference === 'mp4' && !alreadyMp4) {
        throw new ToolNotFoundError('ffmpeg');
      }
      return input;
    }

    onProgress({
      percent: 0,
      speed: null,
      etaSeconds: null,
      stage: 'processing'
    });
    const desiredOutput = input.slice(0, -extname(input).length) + '.mp4';
    // Tệp đã là MP4 thì ghi đè đúng tệp đó (tệp vừa tải, chưa danh sách nào dùng) qua tệp tạm bên cạnh.
    const output = alreadyMp4 ? input : await nonConflictingPath(desiredOutput);
    const shortTag = job.id.slice(0, 5);
    const pending = output.replace(/\.mp4$/i, `.${shortTag}.pending.mp4`);
    const remuxStepLabel = convertAudio ? 'chuyển đổi âm thanh sang AAC' : 'đóng gói sang MP4';
    const result = await runFfmpegWithFastAacRescue(
      this.processes,
      {
        jobId: job.id,
        projectId: job.projectId,
        tool: 'ffmpeg',
        executablePath: ffmpeg.executablePath,
        args: [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-i',
          input,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c:v',
          'copy',
          ...(convertAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy']),
          '-movflags',
          '+faststart',
          '-progress',
          'pipe:1',
          '-nostats',
          pending
        ],
        priority: resource.processPriority,
        signal,
        timeoutMs: 6 * 60 * 60 * 1000,
        stallTimeoutMs: FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
        finalizeStallTimeoutMs: FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
        progressValueOfStdoutLine: parseFfmpegOutTimeSeconds,
        isFinalizeStderrLine: isFfmpegFaststartSecondPassLine,
        describeStall: ({ lastProgressValue }) => ({
          message: buildFfmpegStallMessage({
            stepLabel: remuxStepLabel,
            videoLabel: basename(input),
            lastProgressSeconds: lastProgressValue
          }),
          details: { step: 'download-remux', sourcePath: input, convertAudio, lastProgressSeconds: lastProgressValue }
        })
      },
      {
        pendingPath: pending,
        logModule: 'download',
        stepLabel: remuxStepLabel,
        videoLabel: basename(input)
      }
    );
    if (result.code !== 0) {
      await rm(pending, { force: true });
      if (alreadyMp4) {
        this.logger.warn(
          'download',
          'DOWNLOAD_AUDIO_CONVERT_FAILED',
          `Không chuyển được tiếng ${audioCodec ?? ''} sang AAC; giữ nguyên tệp đã tải.`,
          { jobId: job.id, ...(job.projectId ? { projectId: job.projectId } : {}), metadata: { input, stderr: result.stderrTail } }
        );
        return input;
      }
      if (appSettings.downloadContainerPreference === 'mp4') {
        throw new DownloadFailedError(
          `Không thể đóng gói lại tệp sang MP4: ${result.stderrTail || 'FFmpeg thất bại.'}`,
          false,
          { failureSubtype: 'remux_failed' }
        );
      }
      this.logger.warn(
        'download',
        'REMUX_SKIPPED',
        'Codec nguồn không tương thích MP4; giữ container gốc để tránh encode lại và giảm chất lượng.',
        {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: { input }
        }
      );
      return input;
    }

    let checked: Awaited<ReturnType<FileVerifier['verify']>>;
    try {
      checked = await this.verifier.verify(pending, 'fast', undefined, {
        jobId: job.id,
        projectId: job.projectId,
        signal
      });
    } catch (error) {
      await rm(pending, { force: true }).catch(() => undefined);
      throw error;
    }
    if (!checked.ok) {
      await rm(pending, { force: true });
      if (appSettings.downloadContainerPreference === 'mp4' && !alreadyMp4) {
        throw new DownloadFailedError(
          `Tệp MP4 sau khi đóng gói lại không hợp lệ: ${checked.reasons.join('; ')}`,
          false,
          { failureSubtype: 'remux_failed' }
        );
      }
      return input;
    }

    const commitContext = { jobId: job.id, projectId: job.projectId };
    let committedOutput: string;
    if (alreadyMp4) {
      // Thay tệp gốc bằng bản đã chuyển tiếng: giữ bản gốc tới khi bản mới đã vào đúng chỗ.
      const original = input.replace(/\.mp4$/i, `.${shortTag}.orig.mp4`);
      await renameWithRetry(input, original, commitContext);
      try {
        await renameWithRetry(pending, input, commitContext);
      } catch (error) {
        await renameWithRetry(original, input, commitContext);
        throw error;
      }
      await rm(original, { force: true });
      committedOutput = input;
    } else {
      committedOutput = await commitFileWithoutOverwrite(pending, output, commitContext);
      await rm(input, { force: true });
    }
    if (convertAudio) {
      this.logger.info(
        'download',
        'DOWNLOAD_AUDIO_CONVERTED_AAC',
        `Tiếng ${audioCodec} trong MP4 nhiều phần mềm không phát được — đã chuyển riêng phần tiếng sang AAC 192 kbps, hình giữ nguyên: ${basename(committedOutput)}.`,
        {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: { input, output: committedOutput, audioCodec }
        }
      );
    }
    return committedOutput;
  }

  /**
   * 2026-11-02: bản dựng CapCut đã có sẵn cạnh video gốc ("<gốc>.capcut-edit-<thời điểm>.mp4") còn dùng được cho cài đặt
   * hiện tại → trả đường dẫn (mới nhất trước). Dùng được = đọc được, đúng thời lượng gốc, H.264 yuv420p SDR, ≤ 60 FPS và đúng
   * kích thước bước thu nhỏ sẽ tạo ra (đổi 1080p ↔ 2K thì bản cũ không khớp → tạo mới).
   */
  private async reusableEditCopy(job: QueueJob, master: string, info: MediaInfo, maxHeight: number): Promise<string | null> {
    const folder = dirname(master);
    const extension = extname(master);
    const prefix = `${basename(master, extension)}.capcut-edit-`;
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const candidates = entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && isCapCutEditCopy(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
    const maxWidth = maxHeight === 1440 ? 2560 : 1920;
    const scale = info.height > maxHeight + 2 ? Math.min(1, maxWidth / info.width, maxHeight / info.height) : 1;
    const expectedHeight = Math.round(info.height * scale);
    for (const name of candidates) {
      const candidate = join(folder, name);
      const checked = await this.verifier.verify(candidate, 'fast', undefined, { jobId: job.id, projectId: job.projectId });
      if (!checked.ok) continue;
      const edit = await this.analyzer.analyze(candidate, job.id).catch(() => null);
      if (!edit) continue;
      const durationOk = Math.abs(edit.duration - info.duration) <= Math.max(1, info.duration * 0.005);
      const formatOk =
        edit.videoCodec.toLowerCase() === 'h264' && edit.pixelFormat.toLowerCase() === 'yuv420p' && !edit.hdr && edit.fps <= 60.5;
      if (!durationOk || !formatOk || Math.abs(edit.height - expectedHeight) > 4) continue;
      this.logger.info(
        'download',
        'CAPCUT_EDIT_COPY_REUSED',
        `Dùng lại bản dựng CapCut đã có: ${name} (không mã hoá lại).`,
        { jobId: job.id, ...(job.projectId ? { projectId: job.projectId } : {}), metadata: { master, editCopy: candidate } }
      );
      return candidate;
    }
    return null;
  }

  /**
   * 1.8.0 việc C: một lượt đọc danh sách định dạng (cùng cookie/proxy/bộ chạy JS, có timeout) sau lỗi "Requested format
   * is not available" → chẩn đoán 1 trong 3 nguyên nhân. Không bao giờ ném lỗi: đọc thất bại thì vẫn có câu trường hợp 3.
   */
  private async diagnoseUnavailableFormat(input: {
    jobId: string;
    projectId: string;
    url: string;
    mediaId?: string | null;
    ytdlp: ReturnType<ToolManager['get']>;
    appSettings: AppSettings;
    platform: string | null;
    attachConfiguredCookies: boolean;
    downloadText: string;
    signal: AbortSignal;
  }): Promise<FormatUnavailableDiagnosis> {
    const jsRuntimeArgs = ytDlpJsRuntimeArguments(input.ytdlp);
    const videoKey = `${(input.platform || 'generic').toLowerCase()}:${input.mediaId || input.url}:${input.attachConfiguredCookies ? '1' : '0'}`;
    const outcome = await this.formatProbeGuard.probe({
      videoKey,
      platform: input.platform,
      projectId: input.projectId,
      runProbe: async () => {
        const extraArgs = [
          ...(input.attachConfiguredCookies ? buildCookieArguments(input.appSettings) : []),
          ...(input.appSettings.proxy ? ['--proxy', input.appSettings.proxy] : []),
          ...jsRuntimeArgs
        ];
        const cookieLease =
          input.attachConfiguredCookies && this.cookieJar ? await this.cookieJar.lease(input.appSettings).catch(() => null) : null;
        let probe: FormatProbeResult = { summary: null, text: '', exitCode: null };
        try {
          probe = await probeAvailableFormats(this.processes, {
            jobId: input.jobId,
            projectId: input.projectId,
            executablePath: input.ytdlp.executablePath ?? 'yt-dlp',
            url: input.url,
            extraArgs: cookieLease ? withLeasedCookieFile(extraArgs, cookieLease) : extraArgs,
            signal: input.signal
          });
        } finally {
          await cookieLease?.release(probe.exitCode === 0 ? 'success' : 'unclassified-failure').catch(() => undefined);
        }
        return probe;
      }
    });
    if (outcome.kind === 'rate-limited' && outcome.lastProjectDiagnosis) {
      return {
        ...outcome.lastProjectDiagnosis,
        details: {
          ...outcome.lastProjectDiagnosis.details,
          formatProbeSkipped: 'rate-limited',
          formatProbeReusedProjectDiagnosis: true
        }
      };
    }
    const probe: FormatProbeResult =
      outcome.kind === 'probed' ? outcome.result : { summary: null, text: '', exitCode: null };
    const diagnosis = diagnoseFormatUnavailable({
      summary: probe.summary,
      settings: input.appSettings,
      platform: input.platform,
      platformLabel: input.platform ? rateLimitPlatformLabel(input.platform) : null,
      ytdlpVersion: input.ytdlp.version,
      jsRuntime: jsRuntimeArgs.length > 0,
      diagnosticText: `${input.downloadText}\n${probe.text}`
    });
    if (outcome.kind === 'probed') {
      this.formatProbeGuard.rememberProjectDiagnosis(input.projectId, diagnosis);
    }
    return {
      ...diagnosis,
      details: {
        ...diagnosis.details,
        formatProbeExitCode: probe.exitCode,
        formatProbeNotes: sanitizeYtDlpDiagnostic(probe.text),
        ...(outcome.kind === 'probed' ? { formatProbeCached: outcome.cached } : { formatProbeSkipped: outcome.kind })
      }
    };
  }

  private async makeCapCutCompatible(
    job: QueueJob,
    input: string,
    appSettings: AppSettings,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
    forceFaststart: boolean,
    freshDownload = false
  ): Promise<string> {
    // HDR_CAPCUT_HOTFIX7_MASTER_PRESERVED
    const info = await this.analyzer.analyze(input, job.id);
    // ADAPTIVE_SETTINGS_HOTFIX8_EDIT_PLAN: source policy stays highest-quality; edit policy is independent.
    const requestedEditMode = appSettings.downloadEditCopyMode ?? 'off';
    const editSettings =
      requestedEditMode === 'off'
        ? appSettings
        : { ...appSettings, downloadCompatibilityMode: requestedEditMode };
    const plan = planCapCutCompatibility(editSettings, info);
    if (!plan.active || !plan.maxHeight) return input;
    if (!forceFaststart && isCapCutEditCopy(input)) return input;
    // 1.7.5 (người dùng chọn 2026-11-03): "CapCut trực tiếp" = MỘT tệp. Tệp tải về đã đạt (H.264, yuv420p, SDR, trong khung,
    // ≤ 60 FPS) thì không mã hoá lại hình — chỉ đóng gói MP4 / đổi tiếng sang AAC khi cần (nhẹ, hình giữ nguyên).
    const oneFile = isCapCutOneFileMode(appSettings);
    if (oneFile && !plan.needsVideoTranscode) {
      return this.remuxToPreferredContainer(
        job,
        input,
        { ...appSettings, downloadContainerPreference: 'mp4' },
        resource,
        signal,
        onProgress,
        freshDownload
      );
    }
    // 2026-11-02: dán lại link đã tải → trước đây mã hoá lại bản CapCut từ đầu (vài phút, thêm một tệp ~1 GB mỗi lần) dù bản
    // cũ còn nguyên. Tệp vừa tải mới (forceFaststart) không dùng lại — bản CapCut cạnh nó có thể làm từ bản gốc cũ.
    if (!forceFaststart) {
      const reusable = await this.reusableEditCopy(job, input, info, plan.maxHeight);
      if (reusable) return reusable;
    }

    const ffmpeg = this.tools.get('ffmpeg');
    if (!ffmpeg.available || !ffmpeg.executablePath) {
      throw new ToolNotFoundError('ffmpeg');
    }
    const capabilities = new Set(ffmpeg.capabilities);
    if (!capabilities.has('aac')) {
      throw new DownloadFailedError('FFmpeg hiện tại thiếu bộ mã hóa AAC nên chưa thể tạo bản dựng CapCut.', false, { failureSubtype: 'encoder_missing' });
    }
    if (plan.requiresHdrToneMap && (!capabilities.has('zscale') || !capabilities.has('tonemap'))) {
      throw new DownloadFailedError(
        'Video master là HDR nhưng FFmpeg thiếu zscale hoặc tonemap. Bản master vẫn được giữ nguyên; hãy vào Trung tâm công cụ và chọn Sửa chữa tất cả rồi thử tạo lại bản edit.',
        false,
        { failureSubtype: 'encoder_missing' }
      );
    }
    if (plan.requiresColorConversion && !capabilities.has('zscale')) {
      throw new DownloadFailedError(
        'Video cần chuyển màu BT.709 nhưng FFmpeg thiếu zscale. Bản master vẫn được giữ nguyên.',
        false,
        { failureSubtype: 'encoder_missing' }
      );
    }

    const encoderCandidates = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'].filter((encoder) =>
      capabilities.has(encoder)
    );
    if (encoderCandidates.length === 0) {
      throw new DownloadFailedError(
        'FFmpeg không có bộ mã hóa H.264 phù hợp. Bản master vẫn được giữ nguyên; hãy sửa chữa bộ công cụ FFmpeg.',
        false,
        { failureSubtype: 'encoder_missing' }
      );
    }

    const extension = extname(input);
    const stem = extension ? input.slice(0, -extension.length) : input;
    const output = `${stem}.capcut-edit-${Date.now()}.mp4`;
    const pending =
      output.length + '.pending'.length > 259
        ? `${stem}.capcut-edit-${Date.now().toString().slice(-4)}.pending.mp4`
        : output.replace(/\.mp4$/i, '.pending.mp4');
    await rm(pending, { force: true });
    await this.removeStalePendingEditCopies(input, job);

    // 1.7.5: HDR cần thu nhỏ thì thu nhỏ trước khi chuyển màu (nhanh ~3 lần, SSIM 0,993); SDR giữ chuỗi cũ.
    const filters = capCutFilterChain(plan, info);

    const stageLabel = oneFile
      ? 'Đang chuyển video sang chuẩn CapCut (H.264, SDR) — vẫn chỉ giữ một tệp'
      : plan.requiresHdrToneMap
      ? 'Đang giữ bản master HDR và tạo bản edit SDR BT.709 mượt cho CapCut'
      : 'Đang giữ bản master và tạo bản edit H.264 CFR mượt cho CapCut';
    onProgress({
      percent: 0,
      speed: null,
      etaSeconds: null,
      stage: 'processing',
      stageLabel,
      elapsedSeconds: 0
    });
    this.logger.info(
      'download',
      'CAPCUT_EDIT_COPY_STARTED',
      `${stageLabel}. Video tải gốc không bị thay thế hoặc xóa.`,
      {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: {
          master: input,
          output,
          mode: plan.mode,
          reasons: plan.reasons,
          hdrToneMap: plan.requiresHdrToneMap,
          encoderCandidates
        }
      }
    );

    let completed = false;
    let usedEncoder = '';
    let lastError = '';
    // 1.7.5: xin lượt mã hoá từ hàng đợi — trả chỗ tải cho video khác, trần số bản theo CPU máy đang chạy (queue-manager).
    const release = this.encodeSlotProvider
      ? await this.encodeSlotProvider(job, resource.ffmpegThreads, signal, () =>
          onProgress({
            percent: 0,
            speed: null,
            etaSeconds: null,
            stage: 'processing',
            stageLabel: `${stageLabel} — đang chờ lượt (máy chỉ mã hoá vài video cùng lúc để không bị lag)`,
            elapsedSeconds: 0
          })
        )
      : () => undefined;
    try {
    for (const encoder of encoderCandidates) {
      await rm(pending, { force: true });
      const args = [
        '-hide_banner',
        '-y',
        // 1.7.5: giới hạn luồng GIẢI MÃ (trước đây tự dùng mọi nhân — AV1 4K ăn 12+ nhân); đo thật: tốc độ như cũ.
        '-threads',
        String(resource.ffmpegThreads),
        '-i',
        input,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-vf',
        filters.join(','),
        '-c:v',
        encoder
      ];
      if (encoder === 'h264_nvenc') {
        args.push('-preset', 'p5', '-cq', '17', '-b:v', '0');
      } else if (encoder === 'h264_qsv') {
        args.push('-preset', 'medium', '-global_quality', '17');
      } else if (encoder === 'h264_amf') {
        args.push('-quality', 'quality', '-qp_i', '17', '-qp_p', '19');
      } else {
        args.push('-preset', 'veryfast', '-crf', '17');
      }
      args.push(
        '-profile:v',
        'high',
        '-pix_fmt',
        'yuv420p',
        '-tag:v',
        'avc1',
        '-fps_mode',
        'cfr',
        '-force_key_frames',
        'expr:gte(t,n_forced*1)',
        '-threads',
        String(resource.ffmpegThreads),
        '-filter_threads',
        String(resource.filterThreads),
        '-filter_complex_threads',
        String(resource.filterComplexThreads)
      );
      if (!info.audioCodec) {
        args.push('-an');
      } else {
        args.push('-c:a', 'aac', '-b:a', '256k', '-ar', '48000');
        if ((info.channels ?? 2) > 2) args.push('-ac', '2');
      }
      args.push(
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-movflags',
        '+faststart',
        '-max_muxing_queue_size',
        '2048',
        '-progress',
        'pipe:1',
        '-nostats',
        pending
      );

      let tracker = new FfmpegProgressTracker(info.duration);
      const result = await runFfmpegWithFastAacRescue(
        this.processes,
        {
          jobId: job.id,
          projectId: job.projectId,
          tool: 'ffmpeg',
          executablePath: ffmpeg.executablePath,
          args,
          priority: backgroundEncodePriority(resource.processPriority),
          cpuCapGroup: 'background-encode',
          signal,
          timeoutMs: 48 * 60 * 60 * 1000,
          stallTimeoutMs: FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
          finalizeStallTimeoutMs: FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
          progressValueOfStdoutLine: parseFfmpegOutTimeSeconds,
          isFinalizeStderrLine: isFfmpegFaststartSecondPassLine,
          describeStall: ({ lastProgressValue }) => ({
            message: buildFfmpegStallMessage({
              stepLabel: 'tạo bản dựng CapCut',
              videoLabel: basename(input),
              lastProgressSeconds: lastProgressValue,
              advice:
                'Đã dừng bước tạo bản dựng CapCut bị kẹt; bản gốc chất lượng cao vừa tải vẫn an toàn.'
            }),
            details: { step: 'capcut-copy', sourcePath: input, encoder, lastProgressSeconds: lastProgressValue }
          }),
          onStdoutLine: (line) => {
            const snapshot = tracker.update(line);
            if (!snapshot) return;
            onProgress({
              percent: snapshot.percent,
              speed: snapshot.speed,
              etaSeconds: snapshot.etaSeconds,
              stage: 'processing',
              stageLabel,
              elapsedSeconds: snapshot.elapsedSeconds
            });
          }
        },
        {
          pendingPath: pending,
          logModule: 'download',
          stepLabel: 'tạo bản dựng CapCut',
          videoLabel: basename(input),
          exhaustedAdvice:
            'Tubmedia đã tự thử cứu 1 lần bằng bộ mã hoá tiếng nhanh nhưng bước tạo bản dựng CapCut vẫn kẹt; bản gốc chất lượng cao vừa tải vẫn an toàn, hãy kiểm tra hoặc thay video nguồn khác.',
          onBeforeRetry: () => {
            tracker = new FfmpegProgressTracker(info.duration);
          }
        }
      );
      if (result.code === 0) {
        completed = true;
        usedEncoder = encoder;
        break;
      }
      lastError = result.stderrTail || `FFmpeg encoder ${encoder} thất bại.`;
      this.logger.warn(
        'download',
        'CAPCUT_ENCODER_ATTEMPT_FAILED',
        `Bộ mã hóa ${encoder} không khởi động được; Tubmedia sẽ tự thử bộ mã hóa tiếp theo.`,
        {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: { encoder, master: input }
        }
      );
    }
    } catch (error) {
      await rm(pending, { force: true });
      throw error;
    } finally {
      release();
    }
    if (!completed) {
      await rm(pending, { force: true });
      throw new DownloadFailedError(
        `Không thể tạo bản edit CapCut sau khi đã thử GPU và CPU. Bản master vẫn an toàn: ${lastError || 'FFmpeg thất bại.'}`,
        false,
        { failureSubtype: 'edit_copy_failed' }
      );
    }

    let checked: Awaited<ReturnType<FileVerifier['verify']>>;
    try {
      checked = await this.verifier.verify(pending, 'fast', undefined, {
        jobId: job.id,
        projectId: job.projectId,
        signal
      });
    } catch (error) {
      await rm(pending, { force: true }).catch(() => undefined);
      throw error;
    }
    if (!checked.ok) {
      await rm(pending, { force: true });
      throw new DownloadFailedError(
        `Bản edit CapCut không hợp lệ; video master vẫn được giữ nguyên: ${checked.reasons.join('; ')}`,
        false,
        { failureSubtype: 'edit_copy_failed' }
      );
    }

    // 1.7.5: một tệp — bản đạt chuẩn THAY tệp gốc (cùng tên, đuôi .mp4). Tệp gốc đang là nguồn của danh sách khác thì giữ
    // (không làm hỏng danh sách đó) và để bản CapCut cạnh nó như chế độ 2 tệp.
    const commitContext = { jobId: job.id, projectId: job.projectId };
    const sharedWithOtherList = job.sourceId ? this.sources.othersUsingFile(input, job.sourceId).length > 0 : false;
    if (oneFile && !sharedWithOtherList) {
      const target = `${stem}.mp4`;
      let committed: string;
      if (resolve(target) === resolve(input)) {
        const original = `${stem}.${job.id.slice(0, 5)}.orig${extension}`;
        await renameWithRetry(input, original, commitContext);
        try {
          await renameWithRetry(pending, input, commitContext);
        } catch (error) {
          await renameWithRetry(original, input, commitContext);
          throw error;
        }
        await rm(original, { force: true });
        committed = input;
      } else {
        committed = await commitFileWithoutOverwrite(pending, target, commitContext);
        await rm(input, { force: true });
      }
      this.logger.info(
        'download',
        'CAPCUT_ONE_FILE_REPLACED',
        `Đã chuyển ${basename(input)} sang chuẩn CapCut bằng ${usedEncoder} và chỉ giữ một tệp: ${basename(committed)}.`,
        {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: { input, output: committed, encoder: usedEncoder, mode: plan.mode, reasons: plan.reasons }
        }
      );
      return committed;
    }

    await renameWithRetry(pending, output, commitContext);
    this.logger.info(
      'download',
      'CAPCUT_EDIT_COPY_COMPLETED',
      `Đã giữ nguyên video master ${basename(input)} và tạo bản edit mượt ${basename(output)} bằng ${usedEncoder}.`,
      {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { master: input, output, encoder: usedEncoder, mode: plan.mode }
      }
    );
    return output;
  }

  private async prepareDownloadedFile(
    job: QueueJob,
    input: string,
    appSettings: AppSettings,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
    forceFaststart = false,
    /** P3: chỉ tệp VỪA tải mới được chuyển tiếng sang AAC tại chỗ — tệp có sẵn có thể đang là nguồn của danh sách khác. */
    freshDownload = false
  ): Promise<string> {
    // ADAPTIVE_SETTINGS_HOTFIX8_PREPARE
    if (
      isCapCutDownloadMode(appSettings.downloadCompatibilityMode) ||
      (appSettings.downloadEditCopyMode ?? 'off') !== 'off'
    ) {
      return this.makeCapCutCompatible(job, input, appSettings, resource, signal, onProgress, forceFaststart, freshDownload);
    }
    return this.remuxToPreferredContainer(job, input, appSettings, resource, signal, onProgress, freshDownload);
  }

  private async materializeForProject(sourcePath: string, projectFolder: string, job: QueueJob): Promise<string> {
    if (resolve(dirname(sourcePath)) === resolve(projectFolder)) return sourcePath;

    await ensureDirectory(projectFolder);
    const materialized = join(projectFolder, basename(sourcePath));
    const existing = await this.verifier.verify(materialized, 'fast').catch(() => ({ ok: false }));
    if (!existing.ok) {
      // S2: không xóa tệp cùng tên mà danh sách khác đang dùng để thay bằng bản sao.
      if (job.sourceId && this.sources.othersUsingFile(materialized, job.sourceId).length > 0) {
        throw new DownloadFailedError(
          `Không tạo được bản video trong thư mục danh sách vì tệp cùng tên ${basename(materialized)} đang là nguồn của danh sách khác.`,
          false,
          { failureSubtype: 'name_conflict' }
        );
      }
      await rm(materialized, { force: true });
      try {
        await link(sourcePath, materialized);
      } catch {
        await copyFile(sourcePath, materialized);
      }
      const copiedCheck = await this.verifier.verify(materialized, 'fast');
      if (!copiedCheck.ok) {
        await rm(materialized, { force: true });
        throw new DownloadFailedError(
          `Không thể tạo bản video hợp lệ trong thư mục danh sách: ${copiedCheck.reasons.join('; ')}`,
          false,
          { failureSubtype: 'file_invalid' }
        );
      }
    }
    return materialized;
  }

  private async findExistingByLinkTag(
    folder: string,
    linkTag: string,
    job: QueueJob,
    workflow: DownloadWorkflow
  ): Promise<string | null> {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      return null;
    }
    const candidates = entries
      .filter((entry) => {
        if (!entry.isFile() || !isFinalDownloadForLinkTag(entry.name, linkTag)) return false;
        const isMergeSource = entry.name.includes('[Nguon-chat-luong-cao]');
        return workflow === 'download-merge' ? isMergeSource : !isMergeSource;
      })
      .map((entry) => join(folder, entry.name))
      .sort((left, right) => {
        const score = (path: string): number =>
          isCapCutEditCopy(path) ? 0 : path.toLowerCase().endsWith('.mp4') ? 3 : path.toLowerCase().endsWith('.mkv') ? 2 : 1;
        return score(right) - score(left);
      });

    for (const candidate of candidates) {
      const checked = await this.verifier.verify(candidate, 'fast', undefined, {
        jobId: job.id,
        projectId: job.projectId
      });
      if (checked.ok) return candidate;
      const project = job.projectId ? this.projects.get(job.projectId) : null;
      if (project && !this.keptBecauseShared(candidate, job, project.id)) {
        await this.quarantine
          .move(
            candidate,
            `Tệp có sẵn theo link ${linkTag} chưa tải đủ hoặc bị hỏng: ${checked.reasons.join('; ')}`,
            { jobId: job.id, projectId: project.id }
          )
          .catch(() => undefined);
      }
    }
    return null;
  }

  private async findExistingByMediaId(
    folder: string,
    mediaId: string,
    job: QueueJob,
    workflow: DownloadWorkflow
  ): Promise<string | null> {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      return null;
    }
    const candidates = entries
      .filter((entry) => {
        if (!entry.isFile() || !isFinalDownloadForMediaId(entry.name, mediaId)) return false;
        const isMergeSource = entry.name.includes('[Nguon-chat-luong-cao]');
        return workflow === 'download-merge' ? isMergeSource : !isMergeSource;
      })
      .map((entry) => join(folder, entry.name))
      .sort((left, right) => {
        const score = (path: string): number =>
          isCapCutEditCopy(path) ? 0 : path.toLowerCase().endsWith('.mp4') ? 3 : path.toLowerCase().endsWith('.mkv') ? 2 : 1;
        return score(right) - score(left);
      });

    for (const candidate of candidates) {
      const checked = await this.verifier.verify(candidate, 'fast', undefined, {
        jobId: job.id,
        projectId: job.projectId
      });
      if (checked.ok) return candidate;
      const project = job.projectId ? this.projects.get(job.projectId) : null;
      if (project && !this.keptBecauseShared(candidate, job, project.id)) {
        await this.quarantine
          .move(
            candidate,
            `Tệp có sẵn theo ID ${mediaId} chưa tải đủ hoặc bị hỏng: ${checked.reasons.join('; ')}`,
            { jobId: job.id, projectId: project.id }
          )
          .catch(() => undefined);
      }
    }
    return null;
  }

  /**
   * S2 (2026-10-10): tệp có sẵn mà bản ghi nguồn của danh sách KHÁC đang trỏ tới thì không bao giờ bị dời/xóa — ghép của danh
   * sách đó đọc tệp qua chính bản ghi ấy (lỗi "Duy_12_10_2026" ENOENT). Đánh dấu để lượt tải lại ghi ra tệp mới tên khác.
   */
  private keptBecauseShared(path: string, job: QueueJob, projectId: string): boolean {
    if (!job.sourceId) return false;
    const others = this.sources.othersUsingFile(path, job.sourceId);
    if (others.length === 0) return false;
    this.sharedFileKeptJobs.add(job.id);
    this.logger.info(
      'download',
      'SOURCE_FILE_SHARED_KEPT',
      `Tệp ${basename(path)} đang là nguồn của danh sách khác nên được giữ nguyên chỗ; danh sách này sẽ tải ra tệp riêng nếu cần tải lại.`,
      { jobId: job.id, projectId, metadata: { path, usedBySources: others.map((source) => source.id) } }
    );
    return true;
  }

  /** Mục 5: giữ bản cũ trong khu cách ly trong lúc tải bản mới; không chuyển được thì để nguyên và ghi nhật ký. */
  private async keepOutdatedSource(
    path: string,
    reason: string,
    job: QueueJob,
    projectId: string,
    sourceId: string
  ): Promise<void> {
    if (this.keptBecauseShared(path, job, projectId)) return;
    await this.quarantine
      .move(path, reason, { jobId: job.id, projectId, sourceId, kind: 'outdated-source' })
      .catch((error: unknown) => {
        this.logger.warn(
          'quarantine',
          'QUARANTINE_MOVE_FAILED',
          `Không chuyển được bản cũ vào khu cách ly nên bản cũ vẫn ở chỗ cũ: ${error instanceof Error ? error.message : String(error)}`,
          { jobId: job.id, projectId, metadata: { path } }
        );
      });
  }

  /**
   * Tìm video đã tải sẵn trong thư mục của danh sách (theo mã link, rồi theo mã video) và ghi nhận làm nguồn theo chính sách
   * hiện tại. Trả bản ghi nguồn mới, hoặc null nếu không thấy.
   */
  private async discoverExistingDownload(
    source: NonNullable<ReturnType<MediaSourceRepository['get']>>,
    project: NonNullable<ReturnType<ProjectRepository['get']>>,
    job: QueueJob,
    workflow: DownloadWorkflow,
    linkTag: string,
    downloadPolicy: string
  ): Promise<NonNullable<ReturnType<MediaSourceRepository['get']>> | null> {
    const discoveredByLink = await this.findExistingByLinkTag(project.sourceFolder, linkTag, job, workflow);
    const discovered =
      discoveredByLink ?? (await this.findExistingByMediaId(project.sourceFolder, source.mediaId, job, workflow));
    if (!discovered) return null;
    const discoveredInfo = await this.analyzer.analyze(discovered, job.id);
    // S1 (2026-10-10): ghi nhận theo ĐÚNG chính sách hiện tại để đi tiếp vào nhánh dùng lại bên dưới (kiểm tra đầy đủ
    // + kiểm tra chất lượng). Trước đây ghi chính sách null → nhánh "bản cũ" lập tức dời tệp vào khu cách ly và tải lại
    // (102/102 lần trong nhật ký thật), kể cả khi tệp đang là nguồn của danh sách khác cùng thư mục → ghép báo ENOENT.
    this.sources.setFile(source.id, discovered, discoveredInfo, 'valid', downloadPolicy);
    this.logger.info(
      'download',
      'EXISTING_DOWNLOAD_DISCOVERED',
      `Đã nhận diện tệp có sẵn theo ${discoveredByLink ? `link ${linkTag}` : 'ID nguồn'} và sẽ kiểm tra để bỏ qua tải lại: ${basename(discovered)}.`,
      {
        jobId: job.id,
        projectId: project.id,
        metadata: {
          path: discovered,
          mediaId: source.mediaId,
          linkTag,
          matchedBy: discoveredByLink ? 'link' : 'media-id'
        }
      }
    );
    return this.sources.get(source.id) ?? null;
  }

  public async run(
    job: QueueJob,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
    pacing?: DownloadPacingContext
  ): Promise<DownloadResult> {
    if (!job.sourceId || !job.projectId) {
      throw new DownloadFailedError('Tác vụ tải thiếu dữ liệu nguồn hoặc dự án.', false, { failureSubtype: 'source_missing' });
    }
    this.sharedFileKeptJobs.delete(job.id);
    if (job.attempts === 0) this.pathTooLongStrikes.delete(job.id);
    let source = this.sources.get(job.sourceId);
    const project = this.projects.get(job.projectId);
    if (!source || !project) {
      throw new DownloadFailedError('Không tìm thấy nguồn video hoặc dự án.', false, { failureSubtype: 'source_missing' });
    }

    const storedSettings = this.settings.get();
    const workflow: DownloadWorkflow =
      job.input.workflow === 'download-merge' ? 'download-merge' : 'download-only';
    const linkTag = downloadLinkTag(source.normalizedUrl || source.originalUrl);
    const appSettings = applyBridgeJobSettings(
      settingsForDownloadWorkflow(storedSettings, workflow),
      workflow,
      job.input
    );
    const downloadPolicy = downloadPolicyForWorkflow(appSettings, workflow, source.platform);
    const verificationLevel: VerificationLevel = appSettings.downloadVerifyEntireFile
      ? 'deep'
      : appSettings.verificationLevel;

    if (!source.sourceFile) {
      source = (await this.discoverExistingDownload(source, project, job, workflow, linkTag, downloadPolicy)) ?? source;
    }
    /** 2026-11-02: tệp đã ghi nhớ không còn trên ổ — phải tìm lại trong thư mục trước khi tải lại. */
    let rememberedFileMissing = false;

    const cachePolicyMatches = source.downloadPolicy === downloadPolicy;
    if (source.sourceFile && !cachePolicyMatches) {
      const cachedPath = source.sourceFile;
      const cachedFileExists = await stat(cachedPath)
        .then((entry) => entry.isFile())
        .catch(() => false);

      if (!cachedFileExists) {
        this.logger.info(
          'download',
          'SOURCE_CACHE_MISSING',
          'Tệp cache của chính sách cũ không còn trên ổ đĩa. Tubmedia đã xóa tham chiếu cũ; sẽ tìm lại video trong thư mục của danh sách trước khi tải lại theo chính sách hiện tại.',
          {
            jobId: job.id,
            projectId: project.id,
            metadata: {
              path: cachedPath,
              previousPolicy: source.downloadPolicy,
              requiredPolicy: downloadPolicy,
              recovery: 'clear-cache-and-redownload'
            }
          }
        );
        this.sources.clearFileCache(source.id);
        rememberedFileMissing = true;
      } else {
        this.logger.info(
          'download',
          'SOURCE_CACHE_POLICY_UPGRADE',
          workflow === 'download-merge'
            ? 'Video nguồn cũ chưa được xác nhận theo chính sách đa nền tảng mới. Tubmedia sẽ giữ tạm bản cũ và tải lại nguồn sạch.'
            : 'Tệp tải cũ không khớp chính sách chọn định dạng hiện tại. Tubmedia sẽ giữ tạm bản cũ và tải lại để tránh dùng nhầm bản chất lượng thấp.',
          {
            jobId: job.id,
            projectId: project.id,
            metadata: {
              path: cachedPath,
              previousPolicy: source.downloadPolicy,
              requiredPolicy: downloadPolicy
            }
          }
        );
        const existingCheck = await this.verifier.verify(cachedPath, 'fast').catch(() => ({ ok: false }));
        if (existingCheck.ok) {
          await this.keepOutdatedSource(
            cachedPath,
            workflow === 'download-merge'
              ? 'Nguồn từ bản cũ chưa có chính sách đa nền tảng mới; giữ lại bản cũ trong khu cách ly và tải lại nguồn đầy đủ.'
              : 'Tệp cũ không khớp chính sách chất lượng hiện tại; giữ lại bản cũ trong khu cách ly và tải bản mới.',
            job,
            project.id,
            source.id
          );
        }
        this.sources.clearFileCache(source.id);
      }
      source = this.sources.get(source.id) ?? source;
    }

    if (source.sourceFile && cachePolicyMatches) {
      const cachedPath = source.sourceFile;
      try {
        await this.verifyFinal(job, cachedPath, verificationLevel, signal, onProgress, false);
        const cachedInfo = await this.analyzer.analyze(cachedPath, job.id);
        const cachedQuality = validateDownloadedQuality(appSettings, cachedInfo, {
          enforceCompatibility: false,
          allowCapCutPreparation: true,
          platform: source.platform,
          extractorKey: source.extractorKey
        });
        if (cachedQuality.ok) {
          for (const warning of cachedQuality.warnings) {
            const acceptedMinimumFallback =
              appSettings.downloadAllowBelowMinimum && warning.startsWith('Nguồn không đạt mức tối thiểu:');
            const metadata = {
              path: cachedPath,
              width: cachedInfo.width,
              height: cachedInfo.height,
              requestedMinHeight: appSettings.downloadMinHeight,
              fallbackAccepted: acceptedMinimumFallback
            };
            if (acceptedMinimumFallback) {
              this.logger.info(
                'download',
                'SOURCE_CACHE_QUALITY_FALLBACK',
                `Tệp đã tải trước đó đạt ${cachedInfo.height}p, thấp hơn mức mong muốn ${appSettings.downloadMinHeight}p nhưng vẫn được dùng vì danh sách cho phép fallback.`,
                { jobId: job.id, projectId: project.id, metadata }
              );
            } else {
              this.logger.warn('download', 'SOURCE_CACHE_QUALITY_WARNING', warning, {
                jobId: job.id,
                projectId: project.id,
                metadata
              });
            }
          }

          let readyPath = await this.materializeForProject(cachedPath, project.sourceFolder, job);
          const beforeRemux = readyPath;
          readyPath = await this.prepareDownloadedFile(
            job,
            readyPath,
            appSettings,
            resource,
            signal,
            onProgress
          );
          if (readyPath !== beforeRemux || isCapCutDownloadMode(appSettings.downloadCompatibilityMode)) {
            await this.verifyFinal(job, readyPath, verificationLevel, signal, onProgress);
          }
          const finalInfo = await this.analyzer.analyze(readyPath, job.id);
          const finalQuality = validateDownloadedQuality(appSettings, finalInfo, {
            platform: source.platform,
            extractorKey: source.extractorKey
          });
          if (!finalQuality.ok) {
            throw new DownloadFailedError(finalQuality.blockingReasons.join('; '), false, { failureSubtype: 'quality_unmet' });
          }

          if (beforeRemux === cachedPath) {
            // 2026-11-02: Tải danh sách nhớ video GỐC, không nhớ bản dựng CapCut (người dùng hay xoá/chuyển bản CapCut đi).
            const rememberMaster = recordsMasterNotEditCopy(workflow, beforeRemux, readyPath);
            this.sources.setFile(
              source.id,
              rememberMaster ? beforeRemux : readyPath,
              rememberMaster ? cachedInfo : finalInfo,
              'valid',
              downloadPolicy
            );
          }
          this.logger.info(
            'download',
            'SOURCE_CACHE_HIT',
            'Dùng lại nguồn đã kiểm tra toàn vẹn và bảo đảm tệp nằm trong thư mục của danh sách.',
            {
              jobId: job.id,
              projectId: project.id,
              metadata: {
                path: readyPath,
                verificationLevel,
                width: finalInfo.width,
                height: finalInfo.height,
                fps: finalInfo.fps,
                videoCodec: finalInfo.videoCodec,
                audioCodec: finalInfo.audioCodec
              }
            }
          );
          const cachedAudio = await this.assessAudio(job, project.id, readyPath, finalInfo, signal);
          const cachedNativeNote = finalQuality.warnings.find((w) => w.includes('không cho chọn chất lượng'));
          return {
            outputPath: readyPath,
            skipped: true,
            resultMessage:
              `Đã tải trước đó – đã kiểm tra hợp lệ và bỏ qua tải lại: ${readyPath}` +
              (cachedNativeNote ? ` Lưu ý: ${cachedNativeNote}` : '') +
              (cachedAudio.audioIssue ? ` Lưu ý: ${audioIssueNote(cachedAudio.audioIssue)}` : ''),
            ...cachedAudio
          };
        }

        this.logger.info(
          'download',
          'SOURCE_CACHE_QUALITY_MISS',
          `Bộ nhớ đệm nguồn không còn phù hợp cấu hình chất lượng hiện tại: ${cachedQuality.blockingReasons.join('; ')}`,
          {
            jobId: job.id,
            projectId: project.id,
            metadata: {
              path: cachedPath,
              recovery: 'preserve-old-file-and-redownload'
            }
          }
        );
        await this.keepOutdatedSource(
          cachedPath,
          `Tệp cache không còn đạt cấu hình chất lượng hiện tại: ${cachedQuality.blockingReasons.join('; ')}`,
          job,
          project.id,
          source.id
        );
        this.sources.clearFileCache(source.id);
        source = this.sources.get(source.id) ?? source;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (signal.aborted) throw error;
        const cachedFileExists = await stat(cachedPath)
          .then((entry) => entry.isFile())
          .catch(() => false);

        if (!cachedFileExists) {
          this.logger.info(
            'download',
            'SOURCE_CACHE_MISSING',
            'Tệp tải trước đó không còn trên ổ đĩa. Tubmedia đã xóa tham chiếu cũ; sẽ tìm lại video trong thư mục của danh sách trước khi tải lại.',
            {
              jobId: job.id,
              projectId: project.id,
              metadata: { path: cachedPath, recovery: 'clear-cache-and-redownload' }
            }
          );
          rememberedFileMissing = true;
        } else {
          this.logger.warn(
            'download',
            'SOURCE_CACHE_CORRUPT',
            `Tệp cache vẫn tồn tại nhưng không vượt qua kiểm tra; ứng dụng sẽ cách ly tệp và tải lại sạch. ${message}`,
            {
              jobId: job.id,
              projectId: project.id,
              metadata: { path: cachedPath, recovery: 'quarantine-and-redownload' }
            }
          );
          if (!this.keptBecauseShared(cachedPath, job, project.id)) {
            // P4: tệp hụt hình vẫn qua kiểm tra nhanh (đọc được, thời lượng khớp) → phải cách ly theo chính lỗi vừa gặp, nếu
            // không lượt tải lại sẽ thấy tệp cùng mã liên kết trong thư mục rồi dùng lại nó.
            const videoStreamShort =
              error instanceof DownloadFailedError && error.details?.reason === 'VIDEO_STREAM_SHORT';
            const fastCheck = videoStreamShort ? null : await this.verifier.verify(cachedPath, 'fast');
            if (videoStreamShort || !fastCheck?.ok) {
              await this.quarantine
                .move(cachedPath, videoStreamShort ? message : (fastCheck?.reasons ?? []).join('; '), {
                  jobId: job.id,
                  projectId: project.id
                })
                .catch(() => undefined);
            }
          }
        }
        this.sources.clearFileCache(source.id);
        source = this.sources.get(source.id) ?? source;
      }
      if (source.sourceFile) {
        this.sources.invalidate(source.id);
        source = this.sources.get(source.id) ?? source;
      }
    }

    // 2026-11-02 (người dùng báo: dán lại link sau một ngày thì app tải lại dù video vẫn trong thư mục): tệp đã ghi nhớ mất
    // (thường là bản dựng CapCut bị xoá/chuyển đi, còn video gốc vẫn nằm đó) → tìm lại theo mã link / mã video trước; thấy thì
    // chạy lại từ đầu để đi nhánh dùng lại (kiểm tra đầy đủ + chất lượng). Chỉ một lần cho mỗi lượt để không lặp.
    if (rememberedFileMissing && !source.sourceFile && !this.rediscoveringJobs.has(job.id)) {
      const rediscovered = await this.discoverExistingDownload(source, project, job, workflow, linkTag, downloadPolicy);
      if (rediscovered) {
        this.rediscoveringJobs.add(job.id);
        try {
          return await this.run(job, resource, signal, onProgress, pacing);
        } finally {
          this.rediscoveringJobs.delete(job.id);
        }
      }
    }

    const ytdlp = this.tools.get('yt-dlp');
    if (!ytdlp.available || !ytdlp.executablePath) {
      throw new ToolNotFoundError('yt-dlp', ytdlp.error ?? undefined);
    }

    await ensureDirectory(project.sourceFolder);
    await ensureDirectory(project.tempFolder);
    if (isReservedTubmediaDirectory(project.tempFolder)) {
      await ensureTubmediaOwnedDirectory(project.tempFolder, 'download-temp');
    }
    onProgress({
      percent: 0,
      speed: null,
      etaSeconds: null,
      stage: 'analyzing',
      displayName: cleanExternalText(source.title) ?? source.originalUrl
    });
    // S2: tệp cùng tên đang là nguồn của danh sách khác → ghi ra tệp riêng của danh sách này (mã liên kết vẫn đứng cuối để
    // lần sau vẫn nhận ra), không bao giờ ghi đè hay dời tệp đang được dùng.
    const ownCopyTag = this.sharedFileKeptJobs.delete(job.id) ? ` [ban-rieng-${project.id.slice(0, 8)}]` : '';
    // 2026-10-23: tệp tạm của yt-dlp (.part, mảnh HLS, tệp ghép) nằm trong thư mục tạm riêng của danh sách (tên ngắn "_dl"
    // vì mỗi ký tự thư mục bớt đi một ký tự tên video); tệp cuối được
    // yt-dlp dời sang thư mục nguồn. Trước đây -o là đường dẫn tuyệt đối nên yt-dlp bỏ qua --paths temp ("--paths is
    // ignored since an absolute path is given") và mọi tệp tạm nằm ngay cạnh video.
    const workFolder = join(project.tempFolder, '_dl', project.id.slice(0, 8));
    const qualityTag = workflow === 'download-merge' ? ' [Nguon-chat-luong-cao]' : '';
    const nameTail = `${ownCopyTag} [${linkTag}]`;
    const defaultTitleBytes = workflow === 'download-merge' ? 145 : 165;
    const namePlan = planDownloadName({
      homeFolder: project.sourceFolder,
      workFolder,
      fixedLength: qualityTag.length + ' ['.length + ']'.length + nameTail.length,
      mediaIdLength: source.mediaId?.length,
      maxTitleBytes: defaultTitleBytes,
      pathStrikes: this.pathTooLongStrikes.get(job.id)
    });
    if (namePlan.kind === 'folder-too-long') {
      throw new DownloadFailedError(
        `Thư mục lưu video quá dài (${namePlan.folderLength} ký tự): ${namePlan.folder}. Windows chỉ cho đường dẫn tệp tối đa ` +
          `260 ký tự nên không còn chỗ cho tên video. Hãy chọn thư mục ngắn hơn (tối đa khoảng ${namePlan.maxFolderLength} ký tự, ` +
          'gần gốc ổ đĩa) cho danh sách này rồi bấm Thử lại.',
        false,
        {
          reason: 'DOWNLOAD_FOLDER_TOO_LONG',
          failureSubtype: 'path_too_long',
          folder: namePlan.folder,
          folderLength: namePlan.folderLength,
          maxFolderLength: namePlan.maxFolderLength
        }
      );
    }
    await ensureDirectory(workFolder);
    // Tên giữ mã video + mã liên kết ở cuối (findExistingByLinkTag/ByMediaId vẫn nhận ra tệp); chỉ tiêu đề bị cắt ngắn.
    const titlePart = namePlan.kind === 'title' ? `%(title).${namePlan.titleBytes}B` : UNTITLED_DOWNLOAD_NAME;
    const outputTemplate = `${titlePart}${qualityTag} [%(id)s]${nameTail}.%(ext)s`;
    if (namePlan.kind === 'untitled' || namePlan.titleBytes < defaultTitleBytes) {
      this.logger.info('download', 'DOWNLOAD_NAME_SHORTENED', 'Rút ngắn tên tệp để đường dẫn không vượt giới hạn 260 ký tự của Windows.', {
        jobId: job.id,
        projectId: project.id,
        metadata: {
          titleBytes: namePlan.kind === 'title' ? namePlan.titleBytes : 0,
          pathStrikes: this.pathTooLongStrikes.get(job.id) ?? 0,
          sourceFolder: project.sourceFolder,
          workFolder
        }
      });
    }
    const args = [
      '--no-playlist',
      ...(job.attempts > 0 ? ['--no-cache-dir'] : []),
      ...YTDLP_PROGRESS_FLAGS,
      ...YTDLP_UTF8_FLAGS,
      '--windows-filenames',
      '--trim-filenames',
      '230',
      '--continue',
      '--part',
      '--no-overwrites',
      '--no-keep-fragments',
      '--socket-timeout',
      '30',
      '--retries',
      '10',
      '--fragment-retries',
      '20',
      '--extractor-retries',
      '5',
      '--file-access-retries',
      '5',
      '--retry-sleep',
      'http:exp=1:20',
      '--retry-sleep',
      'fragment:exp=1:20',
      '--retry-sleep',
      'extractor:exp=1:10',
      '--retry-sleep',
      'file_access:exp=1:10',
      '--abort-on-unavailable-fragments',
      '--concurrent-fragments',
      // Tự động → số mảnh theo cấu hình máy đang chạy (không theo máy dev), hoặc số hàng đợi đã tính khi tự tận dụng phần trống
      // (đề xuất A); lượt thử lại luôn 1 mảnh cho chắc.
      String(
        job.attempts > 0
          ? 1
          : pacing?.concurrentFragments !== undefined
            ? Math.max(1, Math.min(8, Math.trunc(pacing.concurrentFragments)))
            : effectiveConcurrentFragments(appSettings, cpus().length, totalmem())
      ),
      '--http-chunk-size',
      '10M',
      '--no-mtime',
      '--merge-output-format',
      mergeOutputFormat(appSettings, workflow),
      '--paths',
      `home:${project.sourceFolder}`,
      '--paths',
      `temp:${workFolder}`,
      '-o',
      outputTemplate,
      '--progress-template',
      `download:${PROGRESS_MARKER}|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes_estimate)s`,
      '--print',
      'before_dl:__VDMSP_TITLE__:%(title)s',
      '--print',
      'before_dl:__VDMSP_UPLOADER__:%(uploader)s',
      '--print',
      'before_dl:__VDMSP_ID__:%(id)s',
      '--print',
      'after_move:__VDMSP_FILE__:%(filepath)s',
      '--print',
      'after_move:__VDMSP_TITLE__:%(title)s',
      '--print',
      'after_move:__VDMSP_UPLOADER__:%(uploader)s',
      '--print',
      'after_move:__VDMSP_ID__:%(id)s',
      '--print',
      'after_move:__VDMSP_FORMAT__:%(format_id)s|%(height)s|%(fps)s|%(tbr)s|%(filesize)s|%(filesize_approx)s|%(vcodec)s|%(acodec)s|%(requested_formats.0.filesize)s|%(requested_formats.0.filesize_approx)s|%(requested_formats.1.filesize)s|%(requested_formats.1.filesize_approx)s|%(duration)s'
    ];
    const requestedFormat = formatSelectorForWorkflow(appSettings, workflow, source.platform, source.extractorKey);
    if (requestedFormat) {
      args.splice(args.indexOf('--merge-output-format'), 0, '-f', requestedFormat);
    } else if (source.platform === 'google-drive') {
      this.logger.info(
        'download',
        'GOOGLE_DRIVE_NATIVE_DOWNLOAD_MODE',
        'Google Drive: không ép định dạng; yt-dlp tải tệp mặc định/nguyên bản theo đúng cơ chế của liên kết để hỗ trợ cả link chia sẻ và link tải trực tiếp.',
        {
          jobId: job.id,
          projectId: project.id,
          metadata: { url: source.originalUrl, workflow }
        }
      );
    }
    const forcedFormatSort = formatSortForWorkflow(appSettings, workflow, source.platform, source.extractorKey);
    if (forcedFormatSort) {
      args.push('--format-sort-force', '--format-sort', forcedFormatSort);
    }

    const attachConfiguredCookies = shouldAttachConfiguredCookies(
      job,
      appSettings,
      this.cookieRequiredJobs.has(job.id)
    );
    if (attachConfiguredCookies) {
      args.push(...buildCookieArguments(appSettings));
    }
    if (attachConfiguredCookies) {
      this.logger.info(
        'download',
        'COOKIES_ATTACHED_ON_DEMAND',
        'Video đã yêu cầu xác thực; cookies cấu hình mới được gắn vào lần thử này.',
        {
          jobId: job.id,
          projectId: project.id,
          metadata: {
            mode: appSettings.cookiesFilePath ? 'file' : appSettings.cookiesBrowser
          }
        }
      );
    }
    if (appSettings.proxy) args.push('--proxy', appSettings.proxy);
    args.push(...ytDlpJsRuntimeArguments(ytdlp));
    const effectiveRateLimit = pacing?.rateLimit ?? appSettings.rateLimit;
    if (effectiveRateLimit) args.push('--limit-rate', effectiveRateLimit);
    // Hướng C 429: nhiều video cùng nền tảng / nền tảng vừa dính 429 → yt-dlp nghỉ giữa các yêu cầu và trước mỗi lần tải.
    // Link tệp trực tiếp giữ nguyên như cũ.
    const pacingArgs = downloadPacingArgs(source.platform, pacing);
    if (pacingArgs.length) {
      args.push(...pacingArgs);
      this.logger.info('download', 'DOWNLOAD_PACING_APPLIED', 'Giãn nhịp tải với nền tảng để tránh bị giới hạn (HTTP 429).', {
        jobId: job.id,
        projectId: project.id,
        metadata: { platform: source.platform, ...pacing, args: pacingArgs.join(' ') }
      });
    }

    const aria = this.tools.get('aria2c');
    if (source.platform === 'google-drive' && appSettings.useAria2c) {
      this.logger.info(
        'download',
        'GOOGLE_DRIVE_INTERNAL_DOWNLOADER',
        'Google Drive dùng bộ tải nội bộ của yt-dlp như code tham chiếu; tạm bỏ aria2c để tránh lỗi link xác nhận/chữ ký và giữ tốc độ ổn định.',
        {
          jobId: job.id,
          projectId: project.id
        }
      );
    }
    // Ghi chú (2026-10-13, đo bằng yt-dlp 2026.08.19 + aria2c 1.37.0 thật, http và https): yt-dlp KHÔNG nhận khóa giao thức
    // "https" nên cả cụm `http,https:<aria2c>` bị bỏ qua — app thực tế tải bằng bộ tải nội bộ của yt-dlp, aria2c không chạy.
    // Người dùng chọn giữ đúng thực tế này (ít kết nối, đỡ dính 429); ô cài đặt aria2c đã được ghi rõ là hiện không dùng.
    if (
      appSettings.useAria2c &&
      source.platform !== 'google-drive' &&
      job.attempts === 0 &&
      aria.available &&
      aria.executablePath
    ) {
      args.push(
        '--downloader',
        `http,https:${aria.executablePath}`,
        '--downloader-args',
        `aria2c:-x ${appSettings.aria2Connections} -s ${appSettings.aria2Connections} -k 8M --file-allocation=none --summary-interval=0 --console-log-level=warn --retry-wait=3 --max-tries=10 --continue=true --allow-overwrite=true`
      );
    }

    let finalPath = '';
    let title: string | null = null;
    let uploader: string | null = null;
    let resolvedId: string | null = null;
    let selectedFormatId = '';
    let selectedExpectedBytes: number | null = null;
    let selectedExpectedBytesKind: 'exact' | 'approximate' | 'bitrate-estimate' | null = null;
    let selectedDurationSeconds: number | null = null;
    let selectedHeight: number | null = null;
    let selectedFps: number | null = null;
    let selectedBitrateKbps: number | null = null;
    let selectedVideoCodec: string | null = null;
    let selectedAudioCodec: string | null = null;
    let googleDriveApiSucceeded = false;
    let googleDriveApiFallback: Extract<GoogleDriveDownloadOutcome, { kind: 'fallback' }> | null = null;
    let latestProgress: DownloadProgress = {
      percent: 0,
      speed: null,
      etaSeconds: null,
      stage: 'analyzing',
      displayName: cleanExternalText(source.title) ?? source.originalUrl
    };

    // Tầng 1 Google Drive: ưu tiên tải trực tiếp qua Google Drive API v3 bằng khóa Tài khoản dịch vụ đã nạp
    // (ổn định, tải được cả tệp riêng tư chia sẻ cho email dịch vụ, hỗ trợ Range resume). Nếu tệp chưa chia sẻ
    // cho email dịch vụ hoặc API báo lỗi -> rơi êm về yt-dlp công khai / dự phòng Cookies bên dưới.
    if (source.platform === 'google-drive' && source.mediaId && this.googleDrive?.isConfigured()) {
      const drivePartPath = join(workFolder, `gdrive-${source.mediaId}.part`);
      try {
        const driveOutcome = await this.googleDrive.downloadFile({
          fileId: source.mediaId,
          partPath: drivePartPath,
          signal,
          onProgress: (progress) => {
            latestProgress = {
              percent: progress.percent,
              speed: progress.speed,
              etaSeconds: progress.etaSeconds,
              stage: 'downloading',
              displayName: progress.displayName
            };
            onProgress(latestProgress);
          }
        });
        if (driveOutcome.kind === 'downloaded') {
          const rawExt = extname(driveOutcome.fileName).toLowerCase();
          const safeExt = /\.(?:mp4|mkv|webm|mov|m4v)$/.test(rawExt) ? rawExt : '.mp4';
          const rawStem = cleanExternalText(basename(driveOutcome.fileName, rawExt)) ?? UNTITLED_DOWNLOAD_NAME;
          const sanitizedStem = sanitizeFilename(rawStem, UNTITLED_DOWNLOAD_NAME);
          const trimmedStem =
            namePlan.kind === 'title'
              ? Buffer.from(sanitizedStem, 'utf8').subarray(0, namePlan.titleBytes).toString('utf8').trim() || UNTITLED_DOWNLOAD_NAME
              : UNTITLED_DOWNLOAD_NAME;
          const desiredFileName = `${trimmedStem}${qualityTag} [${source.mediaId}]${nameTail}${safeExt}`;
          const targetPath = await nonConflictingPath(join(project.sourceFolder, desiredFileName));
          await this.movePartFileToDestination(driveOutcome.partPath, targetPath, job);
          finalPath = targetPath;
          title = rawStem;
          resolvedId = source.mediaId;
          selectedFormatId = 'google-drive-api';
          selectedExpectedBytes = driveOutcome.totalBytes;
          selectedExpectedBytesKind = 'exact';
          googleDriveApiSucceeded = true;
          this.logger.info(
            'download',
            'GOOGLE_DRIVE_API_DOWNLOADED',
            `Đã tải tệp trực tiếp qua Google Drive API: ${basename(targetPath)}`,
            {
              jobId: job.id,
              projectId: project.id,
              metadata: { path: targetPath, fileId: source.mediaId, totalBytes: driveOutcome.totalBytes }
            }
          );
        } else {
          googleDriveApiFallback = driveOutcome;
          this.logger.info(
            'download',
            'GOOGLE_DRIVE_API_FALLBACK',
            `Google Drive API không lấy được tệp (${driveOutcome.reason}); chuyển sang tải bằng yt-dlp.`,
            {
              jobId: job.id,
              projectId: project.id,
              metadata: { fileId: source.mediaId, httpStatus: driveOutcome.httpStatus, clientEmail: driveOutcome.clientEmail }
            }
          );
        }
      } catch (error) {
        if (signal.aborted) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        googleDriveApiFallback = {
          kind: 'fallback',
          httpStatus: null,
          reason: msg,
          clientEmail: this.googleDrive.status().clientEmail
        };
        this.logger.warn(
          'download',
          'GOOGLE_DRIVE_API_ERROR_FALLBACK',
          `Lỗi khi tải qua Google Drive API (${msg}); chuyển sang yt-dlp dự phòng.`,
          { jobId: job.id, projectId: project.id, metadata: { fileId: source.mediaId } }
        );
      }
    }
    const ytdlpNotes = createYtDlpNoteCollector();
    const parseLine = (line: string): void => {
      ytdlpNotes.push(line);
      const parsedProgress = parseYtDlpProgress(line);
      if (parsedProgress) {
        latestProgress = {
          ...parsedProgress,
          stage: 'downloading',
          ...(title ? { displayName: title } : {})
        };
        onProgress(latestProgress);
      } else if (line.startsWith('__VDMSP_FILE__:')) {
        // Đường dẫn do yt-dlp báo về chỉ được tin khi nằm hẳn trong thư mục nguồn của danh sách;
        // dòng giả (vd. từ tiêu đề video) trỏ ra ngoài bị từ chối và rơi về bước tìm tệp theo mã liên kết.
        const reportedPath = line.slice('__VDMSP_FILE__:'.length).trim();
        const acceptedPath = acceptPathInside(project.sourceFolder, reportedPath);
        if (acceptedPath) {
          finalPath = acceptedPath;
        } else {
          this.logger.warn(
            'download',
            'YTDLP_OUTPUT_PATH_REJECTED',
            'Bỏ qua đường dẫn tệp do yt-dlp báo về vì nằm ngoài thư mục nguồn của danh sách.',
            { jobId: job.id, projectId: project.id, metadata: { reportedPath } }
          );
        }
      } else if (line.startsWith('__VDMSP_TITLE__:')) {
        title = cleanExternalText(line.slice('__VDMSP_TITLE__:'.length));
        if (title) {
          this.sources.setMetadata(source.id, { title });
          latestProgress = { ...latestProgress, displayName: title };
          onProgress(latestProgress);
        }
      } else if (line.startsWith('__VDMSP_UPLOADER__:')) {
        uploader = cleanExternalText(line.slice('__VDMSP_UPLOADER__:'.length));
        if (uploader) this.sources.setMetadata(source.id, { uploader });
      } else if (line.startsWith('__VDMSP_ID__:')) {
        resolvedId = cleanExternalText(line.slice('__VDMSP_ID__:'.length));
      } else if (line.startsWith('__VDMSP_FORMAT__:')) {
        const [
          formatId = '',
          heightText = '',
          fpsText = '',
          bitrateText = '',
          exactSizeText = '',
          approximateSizeText = '',
          videoCodec = '',
          audioCodec = '',
          firstExactSizeText = '',
          firstApproximateSizeText = '',
          secondExactSizeText = '',
          secondApproximateSizeText = '',
          durationText = ''
        ] = line.slice('__VDMSP_FORMAT__:'.length).split('|');
        const finiteNumber = (value: string): number | null => {
          const parsed = Number(value);
          return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        };
        selectedFormatId = cleanExternalText(formatId) ?? '';
        selectedHeight = finiteNumber(heightText);
        selectedFps = finiteNumber(fpsText);
        selectedBitrateKbps = finiteNumber(bitrateText);
        const firstExactBytes = finiteNumber(firstExactSizeText);
        const firstApproximateBytes = finiteNumber(firstApproximateSizeText);
        const secondExactBytes = finiteNumber(secondExactSizeText);
        const secondApproximateBytes = finiteNumber(secondApproximateSizeText);
        const componentBytes = [
          firstExactBytes ?? firstApproximateBytes,
          secondExactBytes ?? secondApproximateBytes
        ]
          .filter((value): value is number => value !== null)
          .reduce((sum, value) => sum + value, 0);
        const exactTopLevelBytes = finiteNumber(exactSizeText);
        const approximateTopLevelBytes = finiteNumber(approximateSizeText);
        selectedDurationSeconds = finiteNumber(durationText);
        const bitrateEstimatedBytes =
          selectedBitrateKbps && selectedDurationSeconds
            ? Math.round((selectedBitrateKbps * 1000 * selectedDurationSeconds) / 8)
            : null;

        if (componentBytes > 0) {
          selectedExpectedBytes = componentBytes;
          selectedExpectedBytesKind =
            (firstExactBytes !== null || firstApproximateBytes === null) &&
            (secondExactBytes !== null || secondApproximateBytes === null)
              ? 'exact'
              : 'approximate';
        } else if (exactTopLevelBytes !== null) {
          selectedExpectedBytes = exactTopLevelBytes;
          selectedExpectedBytesKind = 'exact';
        } else if (approximateTopLevelBytes !== null) {
          selectedExpectedBytes = approximateTopLevelBytes;
          selectedExpectedBytesKind = 'approximate';
        } else {
          selectedExpectedBytes = bitrateEstimatedBytes;
          selectedExpectedBytesKind = bitrateEstimatedBytes ? 'bitrate-estimate' : null;
        }
        selectedVideoCodec = cleanExternalText(videoCodec);
        selectedAudioCodec = cleanExternalText(audioCodec);
      }
    };

    // yt-dlp ghi ngược tệp --cookies sau mỗi lần chạy: trao cho lượt này một BẢN SAO riêng, rồi chỉ ghi ngược
    // vào tệp gốc khi lượt này không lỗi cookies (cookie-jar-store.ts).
    let result: Awaited<ReturnType<ProcessManager['run']>> = {
      code: 0,
      stdoutTail: '',
      stderrTail: '',
      durationMs: 0
    };
    if (!googleDriveApiSucceeded) {
      const cookieLease =
        attachConfiguredCookies && this.cookieJar ? await this.cookieJar.lease(appSettings) : null;
      if (cookieLease) args.splice(0, args.length, ...withLeasedCookieFile(args, cookieLease));
      let cookieOutcome: CookieRunOutcome = 'aborted';
      try {
        const ytdlpExecutablePath = ytdlp.executablePath;
        const runYtDlp = (args: string[]) =>
          this.processes.run({
            jobId: job.id,
            projectId: project.id,
            tool: 'yt-dlp',
            executablePath: ytdlpExecutablePath,
            // --ignore-config đứng đầu, URL đứng cuối sau "--": URL không bao giờ bị hiểu là tùy chọn.
            args: buildSafeYtDlpArguments(args, source.originalUrl),
            priority: resource.processPriority,
            timeoutMs: 48 * 60 * 60 * 1000,
            signal,
            onStdoutLine: parseLine,
            onStderrLine: parseLine
          });
        result = await runYtDlp(args);
        // 2026-10-27: chặn chống bot ("not a bot") KHÔNG phải lỗi cookie → vẫn ghi ngược cookie YouTube vừa xoay vòng trong lượt
        // này. Trước đây bỏ bản xoay vòng đi, lượt sau dùng bản cũ — dễ khiến YouTube thu hồi phiên thật.
        const runFailure =
          result.code === 0
            ? null
            : classifyYtDlpFailure(`${result.stderrTail}\n${result.stdoutTail}`, {
                platform: source.platform,
                progressPercent: latestProgress.percent
              });
        // BUG #3: Khi video YouTube công khai (chưa gắn cookie) gặp bot_check ở client mặc định,
        // thử 1 lượt fallback không cookie bằng tổ hợp client hợp pháp + deno sạch trước khi đụng cookie (có thể đã hỏng).
        if (
          result.code !== 0 &&
          !signal.aborted &&
          !attachConfiguredCookies &&
          source.platform === 'youtube' &&
          runFailure?.subtype === 'bot_check'
        ) {
          this.logger.info(
            'download',
            'YOUTUBE_PUBLIC_CLIENT_FALLBACK',
            'YouTube tạm chặn ở client mặc định; thử thêm 1 lượt không cookie bằng player_client dự phòng hợp pháp + deno trước khi dùng cookies.',
            { jobId: job.id, projectId: project.id }
          );
          const fallbackResult = await runYtDlp([...args, '--extractor-args', 'youtube:player_client=tv,android_vr,mweb']);
          if (fallbackResult.code === 0 && finalPath) {
            result = fallbackResult;
          }
        }
        const effectiveFailure =
          result.code === 0
            ? null
            : classifyYtDlpFailure(`${result.stderrTail}\n${result.stdoutTail}`, {
                platform: source.platform,
                progressPercent: latestProgress.percent
              });
        cookieOutcome = signal.aborted
          ? 'aborted'
          : result.code === 0
            ? 'success'
            : effectiveFailure?.category === 'authentication' && effectiveFailure.subtype !== 'bot_check'
              ? 'cookie-failure'
              : 'other-failure';
      } finally {
        await cookieLease?.release(cookieOutcome);
      }
    }
    if (result.code === 0 && finalPath) {
      // P4: lưu lời nhắn của yt-dlp cả khi tải thành công (trước đây chỉ khi lỗi) — mảnh bị thử lại/bỏ qua mà yt-dlp vẫn báo
      // mã 0 là dấu vết duy nhất của một tệp hụt hình. Có cảnh báo → mức warn; chỉ có dòng tổng số mảnh → info.
      const notes = ytdlpNotes.lines();
      if (notes.length) {
        const log = ytdlpNotes.hasProblems() ? this.logger.warn.bind(this.logger) : this.logger.info.bind(this.logger);
        log(
          'download',
          'YTDLP_OUTPUT_NOTES',
          ytdlpNotes.hasProblems()
            ? 'yt-dlp tải xong nhưng có cảnh báo hoặc phải thử lại một phần dữ liệu; Tubmedia vẫn kiểm tra tệp như thường.'
            : 'Lời nhắn của yt-dlp trong lượt tải.',
          { jobId: job.id, projectId: project.id, metadata: { notes, selectedFormatId } }
        );
      }
    }
    if (result.code !== 0 || !finalPath) {
      const text = `${result.stderrTail}\n${result.stdoutTail}`;
      const failure = classifyYtDlpFailure(text, {
        platform: source.platform,
        progressPercent: latestProgress.percent
      });
      const technicalSummary = sanitizeYtDlpDiagnostic(text);
      const failureDetails = {
        exitCode: result.code,
        failureCategory: failure.category,
        failureSubtype: failure.subtype,
        httpStatus: failure.httpStatus,
        progressPercent: latestProgress.percent,
        technicalSummary,
        clientPolicy: 'yt-dlp-dynamic-default-no-manual-web-safari',
        recoveryMode:
          job.attempts > 0
            ? 'fresh-extractor-data-single-fragment-internal-downloader'
            : 'initial-adaptive-download',
        recovery: result.code !== 0 ? 'verify-existing-final-before-retry' : 'locate-final-file-before-retry'
      };

      let recoveredPath: string | null = null;
      if (finalPath) {
        const existsOnDisk = await stat(finalPath)
          .then((entry) => entry.isFile())
          .catch(() => false);
        if (existsOnDisk) {
          const directCheck = await this.verifier
            .verify(finalPath, 'fast', undefined, {
              jobId: job.id,
              projectId: project.id,
              signal
            })
            .catch(() => ({ ok: false }));
          if (directCheck.ok) recoveredPath = finalPath;
        }
      }

      if (!recoveredPath) {
        const recoveredByLink = await this.findExistingByLinkTag(
          project.sourceFolder,
          linkTag,
          job,
          workflow
        );
        recoveredPath =
          recoveredByLink ??
          (await this.findExistingByMediaId(
            project.sourceFolder,
            resolvedId ?? source.mediaId,
            job,
            workflow
          ));
      }

      if (recoveredPath) {
        finalPath = recoveredPath;
        this.logger.warn(
          'download',
          'YTDLP_EXIT_RECOVERED_VALID_FILE',
          'yt-dlp kết thúc không sạch nhưng Tubmedia đã tìm thấy tệp final hợp lệ. Tệp vẫn phải vượt qua toàn bộ kiểm tra sâu/chất lượng trước khi được coi là hoàn tất.',
          {
            jobId: job.id,
            projectId: project.id,
            metadata: {
              ...failureDetails,
              recoveredPath,
              recovery: 'verified-final-file'
            }
          }
        );
      } else {
        const lower = text.toLowerCase();
        const requestedFormatUnavailable =
          lower.includes('requested format is not available') ||
          lower.includes('requested format is not available, use --list-formats');
        if (requestedFormatUnavailable || failure.subtype === 'format_unavailable') {
          // 1.8.0 việc C: đọc danh sách định dạng thật một lần rồi nói đúng nguyên nhân + các bước tự xử lý.
          const diagnosis = await this.diagnoseUnavailableFormat({
            jobId: job.id,
            projectId: project.id,
            url: source.originalUrl,
            mediaId: resolvedId ?? source.mediaId,
            ytdlp,
            appSettings,
            platform: source.platform ?? null,
            attachConfiguredCookies,
            downloadText: text,
            signal
          });
          const details = { ...failureDetails, ...diagnosis.details };
          this.logger.error('download', 'YTDLP_DOWNLOAD_FAILED', ytDlpFailureLogMessage('format_unavailable', text), {
            jobId: job.id,
            projectId: project.id,
            metadata: details
          });
          throw new DownloadFailedError(diagnosis.message, false, details);
        }

        const browserCookieDatabaseLocked =
          attachConfiguredCookies &&
          (lower.includes('could not copy chrome cookie database') ||
            lower.includes('could not copy edge cookie database') ||
            lower.includes('cookie database is locked') ||
            (lower.includes('could not copy') && lower.includes('cookie database')) ||
            (lower.includes('permission denied') && appSettings.cookiesBrowser !== 'none'));
        if (browserCookieDatabaseLocked) {
          throw new BrowserCookieLockedError(
            appSettings.cookiesBrowser === 'none' ? 'trình duyệt Chromium' : appSettings.cookiesBrowser,
            appSettings.cookiesBrowserProfile
          );
        }

        if (failure.subtype === 'removed') {
          throw new SourceRemovedError(failureDetails);
        }

        if (failure.category === 'authentication') {
          // 2026-10-27: ghi nguyên văn câu của nền tảng (đã che bí mật) — trước đây lỗi xác thực không để lại câu gốc nào trong
          // nhật ký, nên không phân biệt được "cookie hỏng thật" với "YouTube chặn tạm".
          this.logger.warn('download', 'YTDLP_AUTHENTICATION_FAILURE', ytDlpFailureLogMessage(failure.subtype), {
            jobId: job.id,
            projectId: project.id,
            metadata: { ...failureDetails, cookiesAttached: attachConfiguredCookies }
          });
          this.cookieRequiredJobs.add(job.id);
          if (failure.subtype === 'browser_cookie_dpapi') {
            const browser = appSettings.cookiesBrowser === 'none' ? 'trình duyệt Chromium' : appSettings.cookiesBrowser;
            throw new BrowserCookieLockedError(
              browser,
              appSettings.cookiesBrowserProfile,
              browserCookieDpapiMessage(appSettings.cookiesBrowser),
              failureDetails
            );
          }
          if (failure.subtype === 'browser_cookie_not_found') {
            const browser = appSettings.cookiesBrowser === 'none' ? 'trình duyệt' : appSettings.cookiesBrowser;
            throw new BrowserCookieLockedError(
              browser,
              appSettings.cookiesBrowserProfile,
              browserCookieNotFoundMessage(appSettings.cookiesBrowser, appSettings.cookiesBrowserProfile),
              failureDetails
            );
          }
          if (!attachConfiguredCookies && hasConfiguredCookies(appSettings)) {
            throw new RetryWithConfiguredCookiesError(failureDetails);
          }
          // 2026-10-27 (điều tra "cookie hỏng sau vài phút"): đã gắn cookie mà YouTube vẫn đòi xác minh "không phải bot" là
          // YouTube chặn tạm theo lượng yêu cầu (nhật ký 27/10: video KHÔNG gắn cookie cũng dính, vài phút sau tự hết) — cookie
          // vẫn tốt. Cho vào cổng chờ giới hạn nền tảng như HTTP 429 (cả app nghỉ với YouTube, đếm ngược, tự tiếp tục) thay
          // vì báo "cookie hết hạn" rồi dồn dập thử hết video còn lại. Chưa cấu hình cookie cũng chờ như vậy.
          if (failure.subtype === 'bot_check') {
            throw new SourceRateLimitedError({ ...failureDetails, rateLimitReason: 'bot_check' });
          }
          if (attachConfiguredCookies) {
            throw new CookiesExpiredError(failureDetails);
          }
          throw new AuthenticationRequiredError(
            'Video đang tải vừa yêu cầu đăng nhập hoặc cookies hợp lệ. Chỉ video này được tạm dừng; các video phía sau và các danh sách khác vẫn tiếp tục. ' +
              'Mở khung Cookies của chính danh sách này và chọn một trong ba cách: trình duyệt, dán trực tiếp hoặc chọn tệp cookies. Sau khi lưu, video này sẽ tự tiếp tục.',
            failureDetails
          );
        }

        this.logger.error(
          'download',
          'YTDLP_DOWNLOAD_FAILED',
          ytDlpFailureLogMessage(failure.subtype, text),
          {
            jobId: job.id,
            projectId: project.id,
            metadata: failureDetails
          }
        );

        if (failure.category === 'disk') {
          throw new DiskFullError(project.sourceFolder);
        }
        if (failure.category === 'tool') {
          throw new ToolNotFoundError('yt-dlp hoặc công cụ tải phụ trợ');
        }
        if (failure.category === 'rate_limit') {
          throw new SourceRateLimitedError(failureDetails);
        }
        if (failure.subtype === 'path_too_long') {
          // Lượt thử lại của tác vụ này sẽ đặt tên ngắn hơn (tiêu đề một nửa, rồi bỏ tiêu đề).
          this.pathTooLongStrikes.set(job.id, (this.pathTooLongStrikes.get(job.id) ?? 0) + 1);
          const pathLength = pathTooLongLength(text);
          throw new DownloadFailedError(
            `Không lưu được video vì đường dẫn tệp quá dài${pathLength ? ` (${pathLength} ký tự)` : ''} — Windows chỉ cho tối đa ` +
              '260 ký tự. Tubmedia sẽ tự rút ngắn tên tệp và thử lại.',
            true,
            { ...failureDetails, pathLength }
          );
        }
        if (failure.retryable) {
          throw new DownloadFailedError(retryableDownloadFailureMessage(failure.subtype), true, failureDetails);
        }

        if (failure.subtype === 'unsupported_url') {
          throw new DownloadFailedError(unsupportedSourceUrlMessage(), false, failureDetails);
        }

        if (failure.subtype === 'google_drive_access_denied') {
          // Tầng 2 dự phòng Cookies cho Google Drive: nếu chưa gắn cookies và máy đã cấu hình cookies → thử lại 1 lần kèm cookies.
          // Nếu đã gắn cookies rồi mà vẫn bị 403/401 → dừng riêng video này (KHÔNG đánh CookiesExpiredError làm hỏng hàng đợi YouTube).
          if (!attachConfiguredCookies && hasConfiguredCookies(appSettings)) {
            this.cookieRequiredJobs.add(job.id);
            this.logger.info(
              'download',
              'GOOGLE_DRIVE_COOKIE_RETRY',
              'Google Drive từ chối tải ẩn danh (HTTP 403/401); thử lại 1 lần kèm cookies đã cấu hình.',
              { jobId: job.id, projectId: project.id }
            );
            throw new RetryWithConfiguredCookiesError(failureDetails);
          }
          const serviceEmail = googleDriveApiFallback?.clientEmail;
          const driveMessage = serviceEmail
            ? `Tệp Google Drive này chưa mở chia sẻ công khai và email dịch vụ ${serviceEmail} chưa được cấp quyền xem (HTTP 403). ` +
              `Hãy chia sẻ tệp/thư mục trên Google Drive cho ${serviceEmail} (quyền Người xem) hoặc đổi sang "Bất kỳ ai có đường liên kết", rồi bấm Thử lại.`
            : finalDownloadFailureMessage('google_drive_access_denied', 'Google Drive', text);
          throw new DownloadFailedError(driveMessage, false, failureDetails);
        }

        // 2026-10-27: nêu nguyên nhân cụ thể + tên nền tảng (định dạng không khớp chất lượng, đang phát trực tiếp, 404/410…).
        // 1.8.0: lỗi yt-dlp chưa phân loại được (unknown) → tự lưu báo cáo lỗi ứng dụng, không đổ cho người dùng.
        if (failure.subtype === 'unknown') {
          try {
            this.appFaultReporter?.({
              source: 'download-unclassified',
              error: new Error(technicalSummary || 'yt-dlp unknown failure'),
              jobId: job.id,
              projectId: project.id,
              context: { platform: source.platform ?? null, exitCode: result.code, failureDetails }
            });
          } catch {
            // Lưu báo cáo không được làm hỏng luồng báo lỗi.
          }
          throw new DownloadFailedError(
            formatAppFaultMessage({
              summary:
                'Không tải được video này do công cụ tải gặp lỗi không xác định — không phải do bạn thao tác sai. Báo cáo lỗi đã được lưu tự động để sửa.',
              technical: technicalSummary
            }),
            false,
            failureDetails
          );
        }
        throw new DownloadFailedError(
          finalDownloadFailureMessage(
            failure.subtype,
            source.platform ? rateLimitPlatformLabel(source.platform) : null,
            text
          ),
          false,
          failureDetails
        );
      }
    }
    const initialCheck = await this.verifier.verify(finalPath, 'fast', undefined, {
      jobId: job.id,
      projectId: project.id,
      signal
    });
    if (!initialCheck.ok) {
      const quarantined = await this.quarantine.move(
        finalPath,
        initialCheck.reasons.join('; '),
        { jobId: job.id, projectId: project.id }
      );
      throw new DownloadFailedError(`Tệp tải xong không hợp lệ và đã chuyển vào khu cách ly: ${quarantined}`, false, { failureSubtype: 'file_invalid' });
    }

    const downloadedPath = finalPath;
    finalPath = await this.prepareDownloadedFile(
      job,
      finalPath,
      appSettings,
      resource,
      signal,
      onProgress,
      true,
      true
    );
    await this.verifyFinal(
      job,
      finalPath,
      verificationLevel,
      signal,
      onProgress,
      true,
      selectedDurationSeconds ?? undefined
    );

    const info = await this.analyzer.analyze(finalPath, job.id);
    // P2 (2026-10-10): định dạng đã chọn CÓ luồng tiếng mà tệp nhận được lại không có → mất tiếng thật trong lúc tải/ghép luồng
    // (không phải do nguồn — nguồn chỉ có hình thì acodec là "none"). Coi là tải lỗi thử lại được; cách ly tệp lỗi để lượt
    // tải lại không tìm thấy rồi dùng lại nhầm nó theo mã liên kết.
    if (formatPromisesAudio(selectedAudioCodec) && !info.audioCodec) {
      const reason = `Định dạng ${selectedFormatId || 'đã chọn'} có luồng âm thanh (${selectedAudioCodec}) nhưng tệp tải về không có luồng âm thanh.`;
      this.logger.warn('download', 'DOWNLOAD_AUDIO_STREAM_LOST', reason, {
        jobId: job.id,
        projectId: project.id,
        metadata: { path: finalPath, selectedFormatId, selectedAudioCodec }
      });
      const quarantined = await this.quarantine.move(finalPath, reason, { jobId: job.id, projectId: project.id });
      throw new DownloadFailedError(
        `Tệp tải về bị mất luồng âm thanh: ${reason} Tubmedia đã chuyển tệp lỗi vào khu cách ly (${quarantined}) và sẽ tự tải lại.`,
        true,
        { reason: 'AUDIO_STREAM_LOST', failureSubtype: 'audio_lost', selectedFormatId, selectedAudioCodec }
      );
    }
    const selectedSize = validateSelectedDownloadSize(
      info.fileSize,
      isCapCutDownloadMode(appSettings.downloadCompatibilityMode) ||
        (appSettings.downloadEditCopyMode ?? 'off') !== 'off'
        ? null
        : selectedExpectedBytes
    );
    if (!selectedSize.ok) {
      const quarantined = await this.quarantine.move(
        finalPath,
        selectedSize.message ?? 'Dung lượng tệp thực tế không hợp lệ.',
        { jobId: job.id, projectId: project.id }
      );
      throw new DownloadFailedError(
        `Tệp tải về không hợp lệ và đã chuyển vào khu cách ly: ${quarantined}. ${selectedSize.message ?? ''}`,
        false,
        { failureSubtype: 'file_invalid' }
      );
    }
    if (selectedSize.suspicious) {
      this.logger.info(
        'download',
        'DOWNLOAD_SIZE_ESTIMATE_MISMATCH',
        `${selectedSize.message ?? 'Dung lượng khác metadata ước tính.'} Tệp đã vượt qua kiểm tra thời lượng và giải mã nên được giữ lại; ứng dụng không cách ly chỉ vì metadata kích thước của nền tảng không chính xác.`,
        {
          jobId: job.id,
          projectId: project.id,
          metadata: {
            path: finalPath,
            expectedBytes: selectedExpectedBytes,
            expectedBytesKind: selectedExpectedBytesKind,
            actualBytes: info.fileSize,
            ratio: selectedSize.ratio,
            verifiedDuration: info.duration,
            expectedDuration: selectedDurationSeconds
          }
        }
      );
    }
    if (selectedFormatId) {
      this.logger.info(
        'download',
        'DOWNLOAD_FORMAT_CONFIRMED',
        `Đã xác nhận format ${selectedFormatId}: ${selectedHeight ?? info.height}p, ${selectedFps ?? info.fps} FPS, ${(info.fileSize / 1024 ** 2).toFixed(1)} MB.`,
        {
          jobId: job.id,
          projectId: project.id,
          metadata: {
            selectedFormatId,
            selectedExpectedBytes,
            selectedExpectedBytesKind,
            selectedDurationSeconds,
            actualBytes: info.fileSize,
            selectedSizeRatio: selectedSize.ratio,
            selectedHeight,
            selectedFps,
            selectedBitrateKbps,
            selectedVideoCodec,
            selectedAudioCodec
          }
        }
      );
    }
    const quality = validateDownloadedQuality(appSettings, info, {
      platform: source.platform,
      extractorKey: source.extractorKey
    });
    if (!quality.ok) {
      const quarantined = await this.quarantine.move(
        finalPath,
        quality.blockingReasons.join('; '),
        { jobId: job.id, projectId: project.id }
      );
      throw new DownloadFailedError(
        `Tệp không đạt giới hạn chất lượng và đã chuyển vào khu cách ly: ${quarantined}. ${quality.blockingReasons.join(' ')}`,
        false,
        { failureSubtype: 'quality_unmet' }
      );
    }
    for (const warning of quality.warnings) {
      const acceptedMinimumFallback =
        effectiveDownloadBounds(appSettings).allowBelowMinimum && warning.startsWith('Nguồn không đạt mức tối thiểu:');
      const requestedMinHeight = effectiveDownloadBounds(appSettings).minHeight;
      const metadata = {
        path: finalPath,
        width: info.width,
        height: info.height,
        fps: info.fps,
        codec: info.videoCodec,
        audioBitrate: info.audioBitrate,
        selectedFormatId,
        selectedHeight,
        requestedMinHeight,
        fallbackAccepted: acceptedMinimumFallback
      };

      if (acceptedMinimumFallback) {
        this.logger.info(
          'download',
          'DOWNLOAD_QUALITY_FALLBACK',
          `Định dạng tốt nhất phù hợp chính sách chỉ đạt ${info.height}p, thấp hơn mức mong muốn ${requestedMinHeight}p. Tệp vẫn được giữ vì danh sách cho phép dùng chất lượng thấp hơn khi nguồn không đáp ứng.`,
          { jobId: job.id, projectId: project.id, metadata }
        );
      } else {
        this.logger.warn('download', 'DOWNLOAD_QUALITY_WARNING', warning, {
          jobId: job.id,
          projectId: project.id,
          metadata
        });
      }
    }

    // Mục 5 (2026-10-02): bản cũ KHÔNG bị xóa nữa — được giữ trong khu cách ly cho tới khi người dùng xử lý.
    // Tra theo CSDL nên vẫn đúng khi bản cũ được cách ly ở lượt trước (ví dụ lượt đầu lỗi cookies).
    const keptOldVersions = await this.quarantine.settleReplacement({
      jobId: job.id,
      projectId: project.id,
      sourceId: source.id,
      replacementPath: finalPath
    });

    this.cookieRequiredJobs.delete(job.id);
    // 2026-11-02: Tải danh sách nhớ video GỐC (bản dựng CapCut vẫn là kết quả trả cho người dùng). Trước đây nhớ bản CapCut:
    // người dùng xoá/chuyển bản CapCut đi rồi dán lại link → "tệp đã nhớ không còn" → tải lại dù video gốc vẫn trong thư mục.
    const rememberMaster =
      recordsMasterNotEditCopy(workflow, downloadedPath, finalPath) &&
      (await stat(downloadedPath).then((entry) => entry.isFile()).catch(() => false));
    this.sources.setFile(
      source.id,
      rememberMaster ? downloadedPath : finalPath,
      rememberMaster ? await this.analyzer.analyze(downloadedPath, job.id) : info,
      'valid',
      downloadPolicy
    );
    this.sources.setMetadata(source.id, { title, uploader });
    if (resolvedId) this.sources.promoteIdentity(source.id, resolvedId);
    this.logger.info(
      'download',
      'DOWNLOAD_COMPLETED',
      `Đã tải và kiểm tra ${basename(finalPath)} (${info.width}x${info.height}, ${info.fps.toFixed(2)} FPS, ${info.videoCodec}).`,
      {
        jobId: job.id,
        projectId: project.id,
        metadata: {
          path: finalPath,
          bytes: info.fileSize,
          duration: info.duration,
          width: info.width,
          height: info.height,
          fps: info.fps,
          videoCodec: info.videoCodec,
          videoBitrate: info.videoBitrate,
          audioCodec: info.audioCodec,
          audioBitrate: info.audioBitrate,
          selectedFormatId,
          selectedExpectedBytes,
          selectedExpectedBytesKind,
          selectedDurationSeconds,
          selectedHeight,
          selectedFps,
          selectedBitrateKbps,
          selectedVideoCodec,
          selectedAudioCodec,
          selectedSizeRatio: selectedSize.ratio,
          downloadPolicy,
          linkTag,
          platform: source.platform,
          verificationLevel
        }
      }
    );
    const editCopyEnabled = (appSettings.downloadEditCopyMode ?? 'off') !== 'off';
    const capCutReady =
      isCapCutDownloadMode(appSettings.downloadCompatibilityMode) || editCopyEnabled;
    const bounds = effectiveDownloadBounds(appSettings);
    const acceptedMinimumFallback =
      bounds.allowBelowMinimum && bounds.minHeight > 0 && info.height > 0 && info.height < bounds.minHeight;
    const qualityWarning = acceptedMinimumFallback
      ? capCutReady
        ? `CapCut: tải bản ${info.height}p (thấp hơn ${bounds.minHeight}p vì bật "Cho phép thấp hơn")`
        : `Tải bản ${info.height}p (thấp hơn mức tối thiểu ${bounds.minHeight}p)`
      : undefined;
    const audio = await this.assessAudio(job, project.id, finalPath, info, signal);
    const nativeUpperNote = quality.warnings.find((w) => w.includes('không cho chọn chất lượng'));
    const baseResultMessage =
      capCutReady && acceptedMinimumFallback
        ? `Đã tải bản ${info.height}p (thấp hơn ${bounds.minHeight}p vì bật "Cho phép thấp hơn") và chuyển sang chuẩn CapCut: ${finalPath}`
        : editCopyEnabled
          ? `Đã giữ nguyên video master chất lượng cao và tạo riêng bản edit mượt cho CapCut: ${finalPath}`
          : capCutReady
            ? `Đã tải và chuẩn hóa trực tiếp sang chuẩn CapCut: ${finalPath}`
            : workflow === 'download-merge'
            ? `Đã tải nguồn tốt nhất mà ${source.platform || 'nền tảng'} cung cấp để ghép, chưa mã hóa giảm chất lượng: ${finalPath}`
            : acceptedMinimumFallback
              ? `Đã tải thành công ${info.height}p — thấp hơn mức mong muốn ${bounds.minHeight}p nhưng là fallback được danh sách cho phép: ${finalPath}`
              : `Đã tải và kiểm tra hoàn tất: ${finalPath}`;
    const resultMessage = nativeUpperNote ? `${baseResultMessage} Lưu ý: ${nativeUpperNote}` : baseResultMessage;
    return {
      outputPath: finalPath,
      skipped: false,
      resultMessage: audio.audioIssue ? `${resultMessage} Lưu ý: ${audioIssueNote(audio.audioIssue)}` : resultMessage,
      ...audio,
      ...(qualityWarning ? { qualityWarning } : {}),
      ...(keptOldVersions.length
        ? { keptOldVersions: keptOldVersions.map((item) => ({ path: item.quarantinePath, bytes: item.bytes })) }
        : {})
    };
  }
}
