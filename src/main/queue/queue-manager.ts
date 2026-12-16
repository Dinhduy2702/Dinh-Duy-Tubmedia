import { malformedYouTubeVideoUrlMessage } from '@shared/utils/youtube-url-validation.js';
import { formatDiskShortfall } from '@shared/utils/disk-shortfall-format.js';
import {
  isDiskFullOutput,
  requiredActiveDiskGuardBytes,
  requiredFreeDiskBytesForDownload,
  requiredFreeDiskBytesForMerge
} from '@shared/utils/disk-space-policy.js';
import { type BrowserWindow } from 'electron';
import { cpus, freemem, totalmem } from 'node:os';
import { readdir, rm, stat, statfs } from 'node:fs/promises';
import { nearestExistingFolder } from '../files/disk-check-path.js';
import { removeEmptyDirectoryIfPossible } from '../files/non-conflicting-path.js';
import { basename, dirname, extname, join, parse, resolve } from 'node:path';
import type { AttentionNotice, JobType, LaneWaitState, MediaSource, Project, QueueJob, RateLimitWaitState, ResourceProfile } from '@shared/types/domain.js';
import { IPC } from '@shared/contracts/channels.js';
import { retryDelayMs } from '@shared/utils/retry.js';
import { hasConfiguredCookies, isCookieBlockingCode } from '@shared/utils/cookie-policy.js';
import { COOKIE_INCOGNITO_EXPORT_STEPS, COOKIE_ROTATED_TITLE } from '@shared/utils/cookie-guidance.js';
import {
  computeCookieFingerprint,
  cookieNoticeIdentityOf,
  cookiesChangedSinceBlock,
  type CookieFingerprint,
  type CookieResumeTrigger
} from '../cookies/cookie-fingerprint.js';
import type { CookieJarStore } from '../cookies/cookie-jar-store.js';
import {
  effectiveConcurrentDownloadLists,
  independentDownloadProjectCanStart,
  laneSlotAvailable,
  MAX_JOB_STARTS_PER_WINDOW,
  platformDownloadCap,
  queueExecutionLane,
  recentJobStarts,
  type QueueExecutionLane
} from '@shared/utils/queue-lane.js';
import {
  automaticGlobalDownloadCap,
  recommendedConcurrentFragments,
  recommendedConcurrentLists
} from '@shared/utils/hardware-recommendation.js';
import { splitRateLimitPerStream, type DownloadPacingContext } from '@shared/utils/download-pacing.js';
import {
  ADAPTIVE_MAX_LEVEL,
  AdaptiveDownloadController,
  adaptiveConnectionBudget,
  adaptiveFragments,
  adaptivePerListLimit,
  driveLetterOf,
  parseSpeedBytesPerSecond,
  type AdaptiveDecision,
  type AdaptiveReason
} from '@shared/utils/adaptive-download.js';
import { diskBusyThresholdForDrives, type DiskKind } from '@shared/utils/disk-load.js';
import { DiskBusyMonitor } from './disk-busy-monitor.js';
import type { QueueRepository } from '../database/repositories/queue-repository.js';
import type { ProjectRepository } from '../database/repositories/project-repository.js';
import type { ItemRepository } from '../database/repositories/item-repository.js';
import type { MediaSourceRepository } from '../database/repositories/media-source-repository.js';
import type { SettingsService } from '../settings/settings-service.js';
import type { DownloadEngine, DownloadProgress } from '../downloader/download-engine.js';
import type { ClipEngine } from '../clips/clip-engine.js';
import type { MergeEngine } from '../merge/merge-engine.js';
import type { ProcessManager } from '../processes/process-manager.js';
import { withMachineFfmpegThreads } from '../settings/resource-machine-threads.js';
import {
  computeMergeCpuCapPercent,
  effectiveMergeWorkflowCap,
  withConcurrentMergeBudget,
  withMachineMergeWorkers
} from '@shared/utils/machine-threads.js';
import { EncodeCpuMonitor } from './encode-cpu-monitor.js';
import type { Logger } from '../logging/logger.js';
import {
  SystemLoadGovernor,
  DEFAULT_LOAD_GOVERNOR_SUSTAINED_MS,
  defaultLowPercentFor
} from './system-load-governor.js';
import { InvalidInputError, ProcessCancelledError, ProcessingFailedError, type AppError } from '@shared/errors/app-errors.js';
import { computeBackgroundEncodeCpuCapPercent, editEncodeLimit } from '@shared/utils/capcut-encode.js';
import { buildCleanupProtection } from '../files/cleanup-protection.js';
import { mergeItemMatchKey } from '@shared/utils/merge-timeline-preview.js';
import { cleanupTemporaryArtifacts } from '../files/temporary-cleanup.js';
import { executePostMergeSourceCleanup } from '../files/post-merge-source-cleanup.js';
import { sanitizeNullableSeconds, sanitizeProgress } from '@shared/utils/progress-policy.js';
import { audioIssueLabel, audioIssueNote, isAudioIssue, type AudioIssue } from '@shared/utils/audio-presence.js';
import { initialJobStatus, resolveResumeStatus } from '@shared/utils/job-state-machine.js';
import {
  exhaustedDownloadFailureMessage,
  isCircuitEligibleDownloadFailure
} from '@shared/utils/download-failure.js';
import {
  LOW_MEMORY_WAITING_CODE,
  LOW_MEMORY_WAITING_TITLE,
  requiredFreeMemoryBytesForStart
} from '@shared/utils/resource-memory.js';
import { toneForErrorCode } from '@shared/utils/notice-tone.js';
import { detectPlatform, downloadLinkTag } from '@shared/utils/url.js';
import { failureReasonLabel } from '@shared/utils/failure-reason.js';
import {
  downloadWorkFolder,
  mergeCachesIdle,
  removeDownloadWorkFolder,
  removeMergeCaches,
  removeVideoDownloadTemp,
  sweepDownloadTemp,
  type DownloadTempProtection
} from '../files/download-temp-cleanup.js';
import { RATE_LIMIT_MAX_AUTO_ROUNDS, formatAutoResumeEta, rateLimitPlatformLabel } from '@shared/utils/rate-limit-backoff.js';
import { PlatformRateLimitGate } from './platform-rate-limit-gate.js';
import { formatAppFaultMessage } from '@shared/utils/user-action-message.js';
import type { AppFaultInput } from '../diagnostics/auto-error-report.js';

/** S3: số lượt ghép tự đưa video nguồn bị thiếu đi tải lại trước khi dừng hẳn và báo lỗi. */
const MAX_MISSING_SOURCE_REQUEUES = 2;
/** "Đã giữ bản cũ" bật tối đa một lần cho mỗi danh sách trong khoảng này (2026-10-27). */
const KEPT_OLD_VERSION_NOTICE_WINDOW_MS = 30 * 60_000;

/** P1: một video của quy trình ghép không có tiếng / im lặng từ nguồn. */
interface MergeAudioIssue {
  position: number;
  title: string;
  issue: AudioIssue;
}

interface ActiveJob {
  job: QueueJob;
  controller: AbortController;
  promise: Promise<void>;
  sourceLock: string | null;
  /** Hướng B 429: lúc bắt đầu lượt chạy này — video chạy từ trước lần dính 429 gần nhất không tính thêm lần. */
  startedAtMs: number;
}
/** Đề xuất A: khoảng giữa hai lần đo cho bộ tự tận dụng phần trống; tốc độ một video cũ hơn mức này coi như 0. */
const ADAPTIVE_SAMPLE_MS = 5_000;
const ADAPTIVE_SPEED_STALE_MS = 15_000;
const ADAPTIVE_REASON_TEXT: Record<AdaptiveReason, string> = {
  probe: 'mạng/ổ còn trống, thử tăng thêm',
  no_gain: 'tăng thêm mà tổng tốc độ không tăng — lùi lại',
  disk_busy: 'ổ đang lưu bận liên tục — lùi lại',
  throttled: 'nền tảng giới hạn/từ chối (429/403) — lùi lại',
  idle_reset: 'đã hết video tải — lượt sau bắt đầu lại từ mức cơ bản'
};
/** 2026-10-24: quét tệp tạm mồ côi định kỳ trong lúc app mở (ngoài lượt quét khi mở app). */
const TEMP_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1_000;
/** Trạng thái tác vụ đã kết thúc — không còn tiếp tục được bằng phần đã tải. */
const TERMINAL_JOB_STATUSES: ReadonlySet<QueueJob['status']> = new Set(['completed', 'skipped', 'cancelled', 'failed']);
/** Lag bước 3: khoảng tối thiểu giữa hai lần gửi CẢ danh sách tác vụ sang giao diện. */
const QUEUE_CHANGED_THROTTLE_MS = 300;
const TERMINAL_STATUSES = new Set(['completed', 'skipped', 'cancelled', 'failed']);
const PAUSABLE_STATUSES = new Set([
  'pending',
  'analyzing',
  'downloading',
  'verifying',
  'normalizing',
  'processing',
  'merging',
  'retrying',
  'interrupted'
]);
const RUNNING_STATUSES = new Set([
  'analyzing',
  'downloading',
  'verifying',
  'normalizing',
  'processing',
  'merging'
]);
// Đợt 1 mục 2 (2026-10-02) — khởi động không tự chạy tác vụ nào.
/** Pha "đang chạy": còn thấy lúc mở app nghĩa là app đã bị tắt ngang đúng lúc tác vụ chạy. */
const STARTUP_CRASHED_STATUSES = new Set<string>([...RUNNING_STATUSES, 'downloaded']);
/** Trạng thái mà bộ lập lịch sẽ tự chạy (hoặc tự chạy lại) nếu không được giữ lại lúc mở app. */
const STARTUP_RUNNABLE_STATUSES = new Set<string>(['pending', 'retrying', 'interrupted']);
const STARTUP_HELD_CODE = 'APP_INTERRUPTED';
const STARTUP_HELD_MESSAGE = 'Ứng dụng bị đóng giữa chừng; tác vụ đang chờ bạn chọn Tiếp tục.';
const MAX_STARTUP_INTERRUPTIONS = 3;

function startupInterruptionsOf(job: QueueJob): number {
  const value = job.input.startupInterruptions;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

const JOB_TYPE_TEXT: Record<JobType, string> = {
  analyze: 'phân tích',
  download: 'tải video',
  clip: 'cắt đoạn',
  normalize: 'chuẩn hóa',
  merge: 'ghép video',
  verify: 'kiểm tra tệp'
};

interface StoredProgressPhase {
  key: string;
  label: string;
  percent: number;
  state: 'waiting' | 'active' | 'completed';
}

const PHASE_ORDER = [
  'prepare',
  'analyze',
  'download',
  'process',
  'normalize',
  'remux',
  'merge',
  'verify',
  'finalize'
];

function phaseIdentity(status: QueueJob['status'], stage: string): { key: string; label: string } {
  const text = stage.toLocaleLowerCase('vi-VN');
  if (/remux/.test(text)) return { key: 'remux', label: 'Remux nhanh' };
  if (/chuẩn hóa/.test(text) || status === 'normalizing')
    return { key: 'normalize', label: 'Chuẩn hóa video' };
  if (/ghép|concat|stream copy/.test(text) || status === 'merging')
    return { key: 'merge', label: 'Ghép video' };
  if (/kiểm tra|xác minh|hợp lệ/.test(text) || status === 'verifying')
    return { key: 'verify', label: 'Kiểm tra tệp' };
  if (/timeline|ghi tệp cuối|hoàn tất/.test(text)) return { key: 'finalize', label: 'Hoàn tất thành phẩm' };
  if (/tải/.test(text) || status === 'downloading') return { key: 'download', label: 'Tải video' };
  if (/phân tích|đối chiếu/.test(text) || status === 'analyzing')
    return { key: 'analyze', label: 'Phân tích nguồn' };
  if (/xử lý|cắt/.test(text) || status === 'processing') return { key: 'process', label: 'Xử lý video' };
  return { key: 'prepare', label: 'Chuẩn bị' };
}

function progressPhases(
  current: QueueJob,
  status: QueueJob['status'],
  stage: string | undefined,
  percent: number
): StoredProgressPhase[] {
  const raw = Array.isArray(current.input.progressPhases) ? current.input.progressPhases : [];
  const previous = raw.filter((value): value is StoredProgressPhase => {
    if (!value || typeof value !== 'object') return false;
    const item = value as Partial<StoredProgressPhase>;
    return typeof item.key === 'string' && typeof item.label === 'string' && typeof item.percent === 'number';
  });
  const map = new Map(previous.map((phase) => [phase.key, { ...phase }]));

  if (status === 'completed' || status === 'skipped') {
    for (const phase of map.values()) {
      phase.percent = 100;
      phase.state = 'completed';
    }
    map.set('finalize', {
      key: 'finalize',
      label: status === 'skipped' ? stage || 'Đã dùng lại kết quả hợp lệ' : 'Đã hoàn tất',
      percent: 100,
      state: 'completed'
    });
  } else if (stage) {
    const identity = phaseIdentity(status, stage);
    const activeIndex = PHASE_ORDER.indexOf(identity.key);
    for (const phase of map.values()) {
      const index = PHASE_ORDER.indexOf(phase.key);
      if (index >= 0 && activeIndex >= 0 && index < activeIndex) {
        phase.percent = 100;
        phase.state = 'completed';
      } else if (phase.key !== identity.key && phase.state === 'active') {
        phase.state = 'waiting';
      }
    }
    const existing = map.get(identity.key);
    map.set(identity.key, {
      key: identity.key,
      label: identity.label,
      percent: Math.max(existing?.percent ?? 0, sanitizeProgress(percent)),
      state: percent >= 100 ? 'completed' : 'active'
    });
  }

  return [...map.values()].sort((a, b) => PHASE_ORDER.indexOf(a.key) - PHASE_ORDER.indexOf(b.key)).slice(-9);
}
/** 1.7.5: chỉ mở thêm bản mã hoá CapCut khi CPU toàn máy dưới mức này (người dùng còn chỗ làm việc). */
const ENCODE_START_CPU_MAX_PERCENT = 50;
/** V10b: trần an toàn số video chờ ghế mã hoá CapCut để tránh tải dồn tích tụ quá nhiều tệp tạm trên máy yếu. */
const MAX_ENCODE_WAITERS = 8;
/** 2026-11-05: ghi lý do chặn bắt đầu việc mới tối đa 1 dòng / khoảng này cho mỗi (loại chặn, loại việc) — nhịp tick 350 ms. */
const START_BLOCK_LOG_INTERVAL_MS = 30_000;
/**
 * 2026-11-05 (người dùng duyệt, bảo đảm sống): còn video chờ mà không video nào đang tải liên tục chừng này → cho 1 video bắt đầu
 * bất kể CPU (và lượt danh sách). 30 s: đủ dài để lượt chuyển bình thường (video xong → video sau bắt đầu ngay lượt tick kế) không
 * bao giờ chạm tới, đủ ngắn để không có khoảng nào quá 2 phút không tải. Không vượt giới hạn 429 / trần nền tảng / ổ đầy.
 */
const DOWNLOAD_LIVENESS_MS = 30_000;

export class QueueManager {
  private readonly active = new Map<string, ActiveJob>();
  private readonly sourceLocks = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private schedulerRunning = false;
  private tickRunning = false;
  /** Lag bước 2: mốc các lần bắt đầu tác vụ gần đây (xem MAX_JOB_STARTS_PER_WINDOW). */
  private jobStartTimes: number[] = [];
  /** Lag bước 3: lần gửi danh sách tác vụ đang chờ gộp (xem sendQueueChanged). */
  private queueChangedTimer: NodeJS.Timeout | null = null;
  private queueChangedPending = false;
  private paused = false;
  private previousCpu = cpus();
  // VẤN ĐỀ 2 mục 1 (2026-09-22): một bộ điều tiết theo hồ sơ tài nguyên (ngưỡng cao lấy từ
  // cpuSoftLimitPercent của chính hồ sơ đó — tôn trọng cấu hình người dùng đã có, không thêm ngưỡng mới).
  private readonly loadGovernors = new Map<string, SystemLoadGovernor>();
  private window: BrowserWindow | null = null;
  private readonly repeatedFailures = new Map<string, number[]>();
  private readonly cleanupInProgress = new Set<string>();
  private readonly blockingNoticeKeys = new Set<string>();
  /** Cookies (theo cấu hình người dùng) lúc đã hiện thông báo cookies; null = chưa hiện / người dùng vừa cho chạy lại. */
  private cookieNoticeIdentity: string | null = null;
  private readonly keptOldVersionCounts = new Map<string, number>();
  private readonly keptOldVersionNoticeAt = new Map<string, number>();
  /** Hướng B 429: nghỉ theo NỀN TẢNG trên toàn ứng dụng khi dính HTTP 429 (xem PlatformRateLimitGate). */
  private rateLimits = new PlatformRateLimitGate();
  private waitingLaneProjects: { downloadLists: string[]; mergeWorkflows: string[] } = { downloadLists: [], mergeWorkflows: [] };
  private autoListsCache: { at: number; value: number } | null = null;
  private globalDownloadCapCache: { at: number; value: number } | null = null;
  /** Đề xuất A: bộ tự tận dụng phần trống + đo độ bận ổ + tốc độ thật gần nhất của từng video đang tải. */
  private readonly adaptive = new AdaptiveDownloadController();
  private readonly diskBusy = new DiskBusyMonitor();
  private readonly downloadSpeeds = new Map<string, { bytesPerSecond: number; at: number }>();
  private adaptiveSampleAt = 0;
  private tempSweepTimer: NodeJS.Timeout | null = null;
  private globalDownloadCapOverride: number | null = null;
  /** 1.8.0: lưu báo cáo lỗi tự động khi tác vụ sập vì lỗi của ứng dụng (auto-error-report.ts). Chưa đặt → chỉ ghi nhật ký. */
  private appFaultReporter: ((input: AppFaultInput) => void) | null = null;

  public setAppFaultReporter(reporter: (input: AppFaultInput) => void): void {
    this.appFaultReporter = reporter;
  }
  /**
   * 1.7.5 (đo thật 2026-11-03): tác vụ tải đã sang bước mã hoá bản CapCut — KHÔNG còn giữ chỗ tải (trước đây giữ → mọi chỗ đang
   * mã hoá thì 0 lượt tải). Số bản mã hoá cùng lúc có trần theo CPU máy đang chạy (editEncodeLimit) và chỉ mở thêm khi CPU còn
   * rảnh (người dùng không đang dùng máy nặng).
   */
  private readonly encodingJobs = new Set<string>();
  private readonly encodeWaiters: string[] = [];
  private encodesRunning = 0;
  private editEncodeLimitOverride: number | null = null;
  private lastCpuPercent = 0;
  private readonly startBlockLoggedAt = new Map<string, number>();
  /** Sửa B: tác vụ đang GIỮ lượt mã hoá (ffmpeg mã hoá nền đang chạy) + đo CPU riêng của chúng. */
  private readonly encodeHolders = new Set<string>();
  /** #15: tác vụ từng giữ ghế encode nhưng đã tạm dừng (đã nhả encodesRunning để danh sách khác chạy tiếp). */
  private readonly pausedEncodeHolders = new Set<string>();
  private readonly encodeCpu = new EncodeCpuMonitor();
  private downloadStarvedSince: number | null = null;
  private lastBackgroundEncodeCpu = 0;
  private smoothedOtherCpuPercent = 20;
  private lastEncodeCapSyncAt = 0;
  private lastAppliedEncodeCapPercent: number | null = null;
  private lastMergeEncodeCpu = 0;
  private smoothedMergeOtherCpuPercent = 20;
  private lastMergeCapSyncAt = 0;
  private lastAppliedMergeCapPercent: number | null = null;
  private startupReadyResolve: (() => void) | null = null;
  private readonly startupReady = new Promise<void>((resolve) => {
    this.startupReadyResolve = resolve;
  });
  private startupPromptConsumed = false;
  private appOpenedJobIds: ReadonlySet<string> | null = null;
  private readonly claimedBeforeStartup = new Set<string>();
  private startupDone = false;
  private cookieJar: CookieJarStore | null = null;
  private readonly jobSettledListeners = new Set<() => void>();
  /** BUG #1 (1.8.2): mạch ngắt theo nền tảng khi cookies đã xác nhận hết hạn/xoay — tránh bắn tiếp hàng chục request hỏng. */
  private readonly expiredCookieCircuit = new Map<
    string,
    { identity: string; message: string; fingerprint: CookieFingerprint | null; rotated: boolean }
  >();
  /** BUG #3 (1.8.2): mốc thời gian các video tải thành công gần đây theo nền tảng (cửa sổ 30 phút) để tự giãn nhịp lô lớn. */
  private readonly recentPlatformCompletions = new Map<string, number[]>();

  public clearCookieCircuit(platform?: string): void {
    if (platform) this.expiredCookieCircuit.delete(platform);
    else this.expiredCookieCircuit.clear();
  }

  public onJobSettled(listener: () => void): () => void {
    this.jobSettledListeners.add(listener);
    return () => {
      this.jobSettledListeners.delete(listener);
    };
  }

  /** Trạng thái tệp cookies (số thế hệ lưu qua app, hash app ghi lần cuối) để biết cookies có THẬT SỰ đổi. */
  public setCookieJar(jar: CookieJarStore): void {
    this.cookieJar = jar;
  }

  /** 2026-11-02: loại ổ thật theo ký tự ổ (HDD/SSD) cho ngưỡng "ổ bận" của bộ tự tăng tốc; mặc định không rõ = mức cũ. */
  private diskKindOf: (letter: string) => DiskKind = () => 'unknown';
  public setDiskKindLookup(lookup: (letter: string) => DiskKind): void {
    this.diskKindOf = lookup;
  }
  // TUBMEDIA DISK SPACE AUTO RECOVERY R28
  private readonly diskRecoveryChecks = new Map<string, number>();
  private readonly diskRecoveryInProgress = new Set<string>();
  private lastActiveDiskCheckAt = 0;
  private lastLowMemoryNoticeAt = 0;
  private readonly progressUpdates = new Map<
    string,
    {
      at: number;
      status: QueueJob['status'];
      stage?: string;
    }
  >();
  public constructor(
    private readonly repo: QueueRepository,
    private readonly projects: ProjectRepository,
    private readonly items: ItemRepository,
    private readonly sources: MediaSourceRepository,
    private readonly settings: SettingsService,
    private readonly downloader: DownloadEngine,
    private readonly clips: ClipEngine,
    private readonly merger: MergeEngine,
    private readonly processes: ProcessManager,
    private readonly logger: Logger,
    private readonly canExecute: () => boolean = () => true
  ) {
    // Bộ tải giả trong bài kiểm khác không có hàm này → giữ cách chạy cũ.
    (this.downloader as Partial<Pick<DownloadEngine, 'setEncodeSlotProvider'>>).setEncodeSlotProvider?.(
      (job, threads, signal, onWaiting) => this.acquireEncodeSlot(job, threads, signal, onWaiting)
    );
  }

  /** Tác vụ tải đang giữ chỗ tải (đã sang bước mã hoá CapCut thì không). */
  private holdsDownloadSlot(job: QueueJob): boolean {
    return job.type === 'download' && !this.encodingJobs.has(job.id);
  }

  private isJobPaused(jobId: string): boolean {
    const status = this.repo.get(jobId)?.status;
    return status === 'paused' || status === 'interrupted';
  }

  private releaseEncodeSlotForPause(jobId: string): void {
    if (!this.encodeHolders.delete(jobId)) return;
    this.pausedEncodeHolders.add(jobId);
    this.encodesRunning = Math.max(0, this.encodesRunning - 1);
    this.updateBackgroundEncodeCpuCap(Date.now(), true);
  }

  private reclaimEncodeSlotForResume(jobId: string): void {
    if (!this.pausedEncodeHolders.delete(jobId)) return;
    this.encodeHolders.add(jobId);
    this.encodesRunning += 1;
    this.updateBackgroundEncodeCpuCap(Date.now(), true);
  }

  private activeEncodeWaitersCount(): number {
    let count = 0;
    for (const id of this.encodeWaiters) {
      if (!this.isJobPaused(id)) count += 1;
    }
    return count;
  }

  /** 1.7.5: xin lượt mã hoá bản CapCut — trả chỗ tải ngay, chờ theo thứ tự tới khi dưới trần và CPU còn rảnh. */
  private async acquireEncodeSlot(
    job: QueueJob,
    threadsPerEncode: number,
    signal: AbortSignal,
    onWaiting: () => void
  ): Promise<() => void> {
    this.encodingJobs.add(job.id);
    if (!this.encodeWaiters.includes(job.id)) {
      this.encodeWaiters.push(job.id);
    }
    this.scheduleTick(0);
    let notified = false;
    try {
      for (;;) {
        if (signal.aborted) throw new ProcessCancelledError();
        if (!this.isJobPaused(job.id)) {
          const limit = this.editEncodeLimitOverride ?? editEncodeLimit(cpus().length, threadsPerEncode);
          const cpuRoom = this.encodesRunning === 0 || this.lastCpuPercent < ENCODE_START_CPU_MAX_PERCENT;
          // #15: bỏ qua waiter đang paused để không làm kẹt danh sách khác đang chờ ghế encode.
          const head = this.encodeWaiters.find((id) => !this.isJobPaused(id));
          if (head === job.id && this.encodesRunning < limit && cpuRoom) break;
        }
        if (!notified) {
          notified = true;
          onWaiting();
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      const index = this.encodeWaiters.indexOf(job.id);
      if (index >= 0) this.encodeWaiters.splice(index, 1);
    }
    this.encodesRunning += 1;
    this.encodeHolders.add(job.id);
    this.updateBackgroundEncodeCpuCap(Date.now(), true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const wasActiveHolder = this.encodeHolders.delete(job.id);
      this.pausedEncodeHolders.delete(job.id);
      if (wasActiveHolder) {
        this.encodesRunning = Math.max(0, this.encodesRunning - 1);
      }
      if (this.encodesRunning === 0) {
        this.updateBackgroundEncodeCpuCap(Date.now(), true);
      }
    };
  }
  /**
   * Chụp danh sách tác vụ ĐÃ CÓ lúc mở app (AppContext.initialize — trước khi đăng ký IPC, nên giao diện chưa tạo được tác
   * vụ nào). Phát hiện 2026-10-09 (Đợt 5): start() chỉ chạy sau khi kết nối xong công cụ (vài giây, giao diện đã dùng
   * được); bước giữ tác vụ dở lúc khởi động từng giữ MỌI tác vụ đang chờ — kể cả tác vụ người dùng vừa tạo, vừa bấm Tiếp tục
   * hay Thử lại trong khoảng đó — ở APP_INTERRUPTED "Ứng dụng bị đóng giữa chừng". Giờ chỉ giữ tác vụ có trong ảnh chụp này
   * mà người dùng chưa đụng tới. Không gọi (test cũ dựng QueueManager trực tiếp) → giữ như trước: mọi tác vụ lúc start().
   */
  public markAppOpened(): void {
    this.appOpenedJobIds = new Set(this.repo.list().map((job) => job.id));
  }
  /** Người dùng bấm Tiếp tục/Thử lại tác vụ cũ trước khi hàng đợi khởi động xong: làm theo người dùng, không giữ lại. */
  private claimBeforeStartup(jobIds: Iterable<string>): void {
    if (this.startupDone || !this.appOpenedJobIds) return;
    for (const jobId of jobIds) this.claimedBeforeStartup.add(jobId);
  }
  private heldAtStartup(job: QueueJob): boolean {
    if (!this.appOpenedJobIds) return true;
    return this.appOpenedJobIds.has(job.id) && !this.claimedBeforeStartup.has(job.id);
  }
  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  /**
   * Khởi động hàng đợi khi mở app (Đợt 1 mục 2, 2026-10-02): KHÔNG tự chạy tác vụ nào.
   * Mọi tác vụ dở (đang chạy khi app bị tắt, đang chờ, đang chờ thử lại, interrupted) và mọi tác vụ mà các
   * bước khôi phục bên dưới vừa đưa về hàng chờ đều được giữ ở 'paused' với mã APP_INTERRUPTED; giao diện
   * hỏi "Tiếp tục / Để sau" (consumeStartupPrompt). Chỉ khi người dùng bật autoResumeInterruptedOnStartup
   * mới tự chạy lại như trước. Đường khởi động này cố ý KHÔNG gọi syncProjectStatus (nơi dọn thư mục tạm).
   */
  public async start(): Promise<void> {
    try {
      await this.prepareStartupQueue();
    } catch (error) {
      // Không để lỗi chuẩn bị làm chết cả hàng đợi: tác vụ người dùng tạo sau đó vẫn phải chạy được.
      this.logger.error(
        'queue',
        'STARTUP_QUEUE_PREPARE_FAILED',
        error instanceof Error ? (error.stack ?? error.message) : String(error)
      );
    } finally {
      this.markStartupReady();
    }
    if (this.schedulerRunning) return;
    this.schedulerRunning = true;
    this.scheduleTick(0);
    // 2026-10-24: sau khi trạng thái tác vụ lúc mở app đã ổn định (tác vụ dở được giữ "tạm dừng" → thư mục tải dở của chúng
    // được giữ để tải tiếp), quét tệp tạm mồ côi; lặp lại mỗi 6 giờ trong lúc app mở.
    void this.sweepOrphanTemporaryFiles();
    if (!this.tempSweepTimer) {
      this.tempSweepTimer = setInterval(() => void this.sweepOrphanTemporaryFiles(), TEMP_SWEEP_INTERVAL_MS);
      this.tempSweepTimer.unref?.();
    }
  }

  private async prepareStartupQueue(): Promise<void> {
    const autoResume = this.settings.get().autoResumeInterruptedOnStartup === true;
    // 1) Tác vụ còn ở pha "đang chạy" nghĩa là app đã bị tắt ngang (Task Manager, mất điện, treo) đúng lúc
    //    nó chạy. Lượt thử KHÔNG bị tính (chỉ tính khi thất bại), nhưng đếm số lần gián đoạn: quá
    //    MAX_STARTUP_INTERRUPTIONS thì giữ hẳn, kể cả khi người dùng bật tự tiếp tục — tránh một tác vụ
    //    làm sập app rồi chạy lại vô hạn mỗi lần mở.
    for (const job of this.repo.list()) {
      if (!STARTUP_CRASHED_STATUSES.has(job.status) || !this.heldAtStartup(job)) continue;
      const interruptions = startupInterruptionsOf(job) + 1;
      if (interruptions > MAX_STARTUP_INTERRUPTIONS) {
        this.repo.update(
          job.id,
          {
            status: 'paused',
            errorCode: 'INTERRUPTED_TOO_OFTEN',
            errorMessage:
              `Tác vụ này đã bị gián đoạn đột ngột ${interruptions} lần (ứng dụng bị tắt hoặc treo đúng lúc đang ` +
              'xử lý nó). Tubmedia giữ tạm dừng và không tự chạy lại để tránh lặp vô hạn; hãy xem Nhật ký rồi ' +
              'bấm Tiếp tục hoặc Thử lại nếu muốn chạy tiếp.',
            speed: null,
            etaSeconds: null
          },
          { startupInterruptions: interruptions, resumeStatus: null }
        );
        this.logger.warn(
          'queue',
          'JOB_INTERRUPTED_TOO_OFTEN',
          `Tác vụ bị gián đoạn đột ngột ${interruptions} lần nên được giữ tạm dừng, không tự chạy lại.`,
          { jobId: job.id, ...(job.projectId ? { projectId: job.projectId } : {}) }
        );
        continue;
      }
      this.repo.update(
        job.id,
        { status: 'interrupted', speed: null, etaSeconds: null },
        { startupInterruptions: interruptions, resumeStatus: null }
      );
    }

    // 2) Các bước khôi phục cũ (giữ nguyên) — chúng có thể đưa tác vụ về 'pending'; bước 3 giữ lại hết.
    const releasedCookieJobs = this.repo.releaseInheritedCookieBlocks();
    if (releasedCookieJobs > 0) {
      this.logger.info(
        'queue',
        'LEGACY_COOKIE_BLOCKS_RELEASED',
        `Đã gỡ trạng thái cookies bị sao chép nhầm khỏi ${releasedCookieJobs} video để hàng đợi tiếp tục kiểm tra từng link.`
      );
    }
    const recoveredSizeJobs = this.repo.recoverLegacySizeEstimateFailures();
    if (recoveredSizeJobs > 0) {
      this.logger.info(
        'queue',
        'LEGACY_SIZE_ESTIMATE_FAILURES_RECOVERED',
        `Đã tự đưa ${recoveredSizeJobs} video từng bị cách ly nhầm vì metadata dung lượng ước tính về hàng đợi để tải lại sạch.`
      );
    }
    if (hasConfiguredCookies(this.settings.get())) {
      // Chỉ những video mà cookies THẬT SỰ đã đổi kể từ lúc bị chặn mới được đưa về hàng chờ (mục 3).
      await this.resumeCookieBlockedJobs('startup');
    }

    // 3) Giữ lại mọi tác vụ có thể tự chạy (hoặc tự chạy lại khi bật cài đặt).
    const touchedProjects = new Set<string>();
    let held = 0;
    for (const job of this.repo.list()) {
      // Tác vụ tạo (hoặc được người dùng tiếp tục/thử lại) sau lúc mở app không phải "tác vụ dở của lần trước".
      if (!this.heldAtStartup(job)) continue;
      const startupHeld = job.status === 'paused' && job.errorCode === STARTUP_HELD_CODE;
      const diskBlocked = job.status === 'paused' && job.errorCode === 'DISK_FULL';
      if (!STARTUP_RUNNABLE_STATUSES.has(job.status) && !startupHeld && !diskBlocked) continue;
      if (autoResume) {
        if (job.status === 'pending' || diskBlocked) continue;
        this.repo.update(
          job.id,
          { status: 'pending', errorCode: null, errorMessage: null, speed: null, etaSeconds: null },
          { resumeStatus: null }
        );
        if (job.projectId) touchedProjects.add(job.projectId);
        continue;
      }
      this.repo.update(
        job.id,
        {
          status: 'paused',
          errorCode: STARTUP_HELD_CODE,
          errorMessage: STARTUP_HELD_MESSAGE,
          speed: null,
          etaSeconds: null
        },
        { resumeStatus: null, progressStage: 'Chờ bạn chọn Tiếp tục (ứng dụng đã đóng giữa chừng)' }
      );
      held += 1;
      if (job.projectId) touchedProjects.add(job.projectId);
    }
    // Đặt trạng thái danh sách TRỰC TIẾP — không qua syncProjectStatus (hàm đó có thể dọn thư mục tạm).
    for (const projectId of touchedProjects) this.projects.setStatus(projectId, autoResume ? 'active' : 'paused');
    // Giao diện đã nạp danh sách tác vụ (bootstrap) TRƯỚC bước này; phải báo ngay trạng thái đã giữ, nếu không
    // nó tiếp tục hiện "N công việc đang chạy" theo dữ liệu cũ dù không có gì chạy.
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC.events.queueChanged, this.repo.list());
    }
    if (held > 0) {
      this.logger.info(
        'queue',
        'STARTUP_JOBS_HELD',
        `Có ${held} tác vụ chưa xong khi ứng dụng đóng; đang chờ người dùng chọn Tiếp tục hoặc Để sau.`,
        { metadata: { jobs: held, projects: touchedProjects.size } }
      );
    }
  }

  private markStartupReady(): void {
    this.startupDone = true;
    this.claimedBeforeStartup.clear();
    this.startupReadyResolve?.();
    this.startupReadyResolve = null;
  }

  /**
   * Số tác vụ đang chờ quyết định "Tiếp tục / Để sau" sau khi mở app. Chỉ trả về số khác 0 ở LẦN GỌI ĐẦU
   * TIÊN mỗi lần mở app — cửa sổ tải lại không hỏi lần nữa (tác vụ vẫn tạm dừng, Tiếp tục thủ công như thường).
   */
  public async consumeStartupPrompt(): Promise<{ count: number }> {
    await this.startupReady;
    if (this.startupPromptConsumed) return { count: 0 };
    this.startupPromptConsumed = true;
    const count = this.repo
      .list()
      .filter((job) => job.status === 'paused' && job.errorCode === STARTUP_HELD_CODE).length;
    return { count };
  }

  /** Nút "Tiếp tục" của hộp thoại khởi động: chỉ chạy lại đúng các tác vụ APP_INTERRUPTED. */
  public resumeStartupHeld(): number {
    const projects = new Set<string>();
    let resumed = 0;
    for (const job of this.repo.list()) {
      if (job.status !== 'paused' || job.errorCode !== STARTUP_HELD_CODE) continue;
      const next = this.repo.update(
        job.id,
        { status: 'pending', errorCode: null, errorMessage: null, finishedAt: null, speed: null, etaSeconds: null },
        { resumeStatus: null, progressStage: 'Đang tiếp tục theo lựa chọn của bạn' }
      );
      this.emitProgress(next);
      resumed += 1;
      if (job.projectId) projects.add(job.projectId);
    }
    for (const projectId of projects) {
      this.clearBlockingNoticeKeys(projectId, true);
      this.projects.setStatus(projectId, 'active');
    }
    if (resumed > 0) {
      this.logger.info('queue', 'STARTUP_JOBS_RESUMED', `Người dùng chọn Tiếp tục ${resumed} tác vụ chưa xong.`, {
        metadata: { jobs: resumed }
      });
      this.emit();
    }
    return resumed;
  }
  public async stop(preserveForResume = true): Promise<void> {
    this.schedulerRunning = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.cancelQueueChangedSend();
    this.diskBusy.stop();
    this.encodeCpu.stop();
    this.encodesRunning = 0;
    this.encodeHolders.clear();
    this.updateBackgroundEncodeCpuCap(Date.now(), true);
    this.updateMergeCpuCap(Date.now(), true, 0);
    if (this.tempSweepTimer) clearInterval(this.tempSweepTimer);
    this.tempSweepTimer = null;
    for (const active of this.active.values()) {
      if (preserveForResume)
        this.repo.update(active.job.id, {
          status: 'interrupted',
          errorCode: 'APP_SHUTDOWN',
          errorMessage: 'Ứng dụng đã đóng an toàn; tác vụ sẽ tiếp tục ở lần mở sau.'
        });
      active.controller.abort();
    }
    await Promise.allSettled([...this.active.values()].map((x) => x.promise));
  }

  private scheduleTick(delayMs: number): void {
    if (!this.schedulerRunning || this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        if (!this.schedulerRunning) return;
        if (this.tickRunning) {
          this.scheduleTick(500);
          return;
        }
        this.tickRunning = true;
        void this.tick()
          .catch((error: unknown) => {
            this.logger.error(
              'queue',
              'QUEUE_SCHEDULER_TICK_FAILED',
              error instanceof Error ? error.message : String(error)
            );
          })
          .finally(() => {
            this.tickRunning = false;
            // Khi đang xử lý, phản hồi hàng đợi nhanh. Khi rảnh, giảm truy vấn SQLite,
            // CPU và số lần statfs để giao diện luôn ưu tiên thao tác của người dùng.
            this.scheduleTick(this.active.size > 0 ? 350 : 1_000);
          });
      },
      Math.max(0, delayMs)
    );
  }
  public list(projectId?: string): QueueJob[] {
    return this.repo.list(projectId);
  }
  public recoverToolBlocked(): number {
    if (!this.canExecute()) return 0;
    const recovered = this.repo.recoverToolBlocked();
    for (const projectId of recovered.projectIds) this.projects.setStatus(projectId, 'active');
    if (recovered.jobs > 0) {
      this.logger.info(
        'queue',
        'TOOL_BLOCKED_JOBS_RECOVERED',
        `Đã tự đưa ${recovered.jobs} tác vụ từng bị chặn do thiếu công cụ về hàng chờ sau khi công cụ sẵn sàng.`
      );
      this.emit();
    }
    return recovered.jobs;
  }
  private wakeScheduler(): void {
    if (!this.schedulerRunning || this.tickRunning) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.scheduleTick(0);
  }
  private emit(): void {
    this.sendQueueChanged();
    this.wakeScheduler();
    for (const listener of this.jobSettledListeners) {
      try {
        listener();
      } catch {
        // Bỏ qua lỗi từ trình nghe phụ để không làm gián đoạn hàng đợi chính.
      }
    }
  }
  /**
   * Lag bước 3: gửi CẢ danh sách tác vụ sang giao diện tối đa 1 lần mỗi QUEUE_CHANGED_THROTTLE_MS. Thay đổi đầu tiên sau lúc
   * yên được gửi ngay; các thay đổi trong 300 ms sau đó gộp vào đúng 1 lần gửi cuối, đọc dữ liệu MỚI NHẤT lúc gửi. Trước đây
   * 24 video bắt đầu / xong = 24 lần gửi sát nhau (250 tác vụ ≈450 KB mỗi lần), vòng lặp main khựng tới 837 ms. Tiến độ từng
   * tác vụ vẫn đi riêng qua emitProgress, không bị gộp.
   */
  private sendQueueChanged(): void {
    if (this.queueChangedTimer) {
      this.queueChangedPending = true;
      return;
    }
    if (!this.window || this.window.isDestroyed()) return;
    this.window.webContents.send(IPC.events.queueChanged, this.repo.list());
    this.queueChangedTimer = setTimeout(() => {
      this.queueChangedTimer = null;
      if (!this.queueChangedPending) return;
      this.queueChangedPending = false;
      try {
        this.sendQueueChanged();
      } catch (error) {
        this.logger.error('queue', 'QUEUE_CHANGED_SEND_FAILED', error instanceof Error ? error.message : String(error));
      }
    }, QUEUE_CHANGED_THROTTLE_MS);
  }
  private cancelQueueChangedSend(): void {
    if (this.queueChangedTimer) clearTimeout(this.queueChangedTimer);
    this.queueChangedTimer = null;
    this.queueChangedPending = false;
  }
  private emitProgress(job: QueueJob): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(IPC.events.jobProgress, job);
  }
  private projectUsesHdd(projectId: string | null | undefined): boolean {
    if (!projectId) return false;
    const project = this.projects.get(projectId);
    if (!project) return false;
    for (const folder of [project.tempFolder, project.outputFolder]) {
      const letter = driveLetterOf(folder);
      if (letter && this.diskKindOf(letter) === 'hdd') return true;
    }
    return false;
  }

  private anyMergeUsesHdd(): boolean {
    for (const entry of this.active.values()) {
      if (queueExecutionLane(entry.job) === 'merge-workflow' && this.projectUsesHdd(entry.job.projectId)) {
        return true;
      }
    }
    const s = this.settings.get();
    for (const folder of [s?.defaultTempFolder, s?.defaultOutputFolder]) {
      const letter = driveLetterOf(folder);
      if (letter && this.diskKindOf(letter) === 'hdd') return true;
    }
    return false;
  }

  private profileFor(job: QueueJob): ResourceProfile {
    const profiles = this.settings.profiles().resources;
    const project = job.projectId ? this.projects.get(job.projectId) : null;
    // 2026-11-05 (sửa A): luồng ffmpeg của hồ sơ có sẵn tự theo số luồng máy đang chạy.
    const withThreads = withMachineFfmpegThreads(
      profiles.find((x) => x.id === project?.resourceProfileId) ?? profiles[0]!,
      cpus().length
    );
    if (job.type === 'download') return withThreads;
    return withMachineMergeWorkers(withThreads, cpus().length, this.projectUsesHdd(job.projectId));
  }
  private limitFor(type: JobType, profile: ResourceProfile): number {
    if (type === 'download') return profile.downloadWorkers;
    if (type === 'clip') return profile.clipWorkers;
    if (type === 'normalize' || type === 'merge') return profile.normalizeWorkers;
    if (type === 'analyze' || type === 'verify') return profile.analyzeWorkers;
    return 1;
  }
  private dependencyIds(job: QueueJob): string[] {
    return Array.isArray(job.input.dependsOn) ? job.input.dependsOn.filter((x): x is string => typeof x === 'string') : [];
  }
  /** Trạng thái mọi phụ thuộc của các tác vụ chờ: lấy từ danh sách chưa xong, còn lại (đã xong / đã xóa) tra CSDL theo id. */
  private dependencyStatuses(pendingJobs: readonly QueueJob[], unfinished: readonly QueueJob[]): Map<string, QueueJob['status']> {
    const statuses = new Map(unfinished.map((job) => [job.id, job.status] as const));
    const missing = pendingJobs.flatMap((job) => this.dependencyIds(job)).filter((id) => !statuses.has(id));
    if (missing.length) for (const [id, status] of this.repo.statusesById(missing)) statuses.set(id, status);
    return statuses;
  }
  private dependencyState(job: QueueJob, statuses: ReadonlyMap<string, QueueJob['status']>): 'ready' | 'waiting' | 'failed' {
    const states = this.dependencyIds(job).map((id) => statuses.get(id));
    if (states.some((status) => status === undefined || status === 'failed' || status === 'cancelled'))
      return 'failed';
    return states.every((status) => status === 'completed' || status === 'skipped') ? 'ready' : 'waiting';
  }
  private cpuPercent(): number {
    const current = cpus();
    let idle = 0;
    let total = 0;
    const sum = (t: { user: number; nice: number; sys: number; idle: number; irq: number }): number =>
      t.user + t.nice + t.sys + t.idle + t.irq;
    current.forEach((cpu, index) => {
      const previous = this.previousCpu[index] ?? cpu;
      total += sum(cpu.times) - sum(previous.times);
      idle += cpu.times.idle - previous.times.idle;
    });
    this.previousCpu = current;
    return total > 0 ? (1 - idle / total) * 100 : 0;
  }
  // TUBMEDIA RACE SAFE RESUME R29
  private pauseResumeInput(job: QueueJob, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const live = this.repo.get(job.id);
    const resumeStatus =
      live && live.status !== 'paused' && live.status !== 'interrupted' ? live.status : job.status;
    return { ...extra, resumeStatus };
  }

  private async resumeActiveJobState(
    current: QueueJob,
    active: ActiveJob,
    preserveCookieMarker: boolean
  ): Promise<QueueJob | null> {
    await this.processes.resumeByJob(current.id);
    this.reclaimEncodeSlotForResume(current.id);
    const observed = this.repo.get(current.id);
    if (!observed || TERMINAL_STATUSES.has(observed.status)) return observed;
    const targetStatus = resolveResumeStatus(observed.status, current.input.resumeStatus, active.job.type);
    return this.repo.update(
      current.id,
      {
        status: targetStatus,
        errorCode: preserveCookieMarker ? current.errorCode : null,
        errorMessage: preserveCookieMarker ? current.errorMessage : null,
        finishedAt: null,
        speed: null,
        etaSeconds: null
      },
      { resumeStatus: null }
    );
  }

  private formatDiskBytes(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return '0 GB';
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  private diskFoldersForJob(job: QueueJob): string[] {
    if (!job.projectId) return [];
    const project = this.projects.get(job.projectId);
    if (!project) return [];

    // 2026-10-23: lượt tải ghi tệp tạm vào <thư mục tạm>\_dl\<mã danh sách> rồi mới dời sang thư mục video → kiểm cả hai ổ.
    const folders =
      job.type === 'download'
        ? [project.sourceFolder, project.tempFolder]
        : job.type === 'clip'
          ? [project.tempFolder]
          : job.type === 'merge' && job.input.timelineOnly !== true
            ? [project.tempFolder, project.outputFolder]
            : job.type === 'normalize'
              ? [project.outputFolder]
              : [];

    return [...new Set(folders.filter((folder) => folder.trim().length > 0))];
  }

  /**
   * Dung lượng trống của ổ chứa `folder`. Thư mục tạm của lượt tải chỉ được tạo lúc bắt đầu tải → đo qua thư mục cha gần nhất
   * đang có (cùng ổ); các thư mục khác giữ nguyên cách cũ (thư mục không còn → lỗi → tạm dừng để người dùng sửa).
   */
  private async freeBytesForDiskCheck(job: QueueJob, folder: string): Promise<number> {
    const project = job.type === 'download' && job.projectId ? this.projects.get(job.projectId) : undefined;
    const mayNotExistYet = Boolean(project && folder === project.tempFolder && folder !== project.sourceFolder);
    const fsInfo = await statfs(mayNotExistYet ? await nearestExistingFolder(folder) : folder);
    return Number(fsInfo.bavail) * Number(fsInfo.bsize);
  }

  private async knownBytesForJob(job: QueueJob): Promise<number> {
    if (job.type === 'download') {
      if (typeof job.input.estimatedBytes === 'number' && Number.isFinite(job.input.estimatedBytes)) {
        return Math.max(0, job.input.estimatedBytes);
      }
      const source = job.sourceId ? (this.sources?.get?.(job.sourceId) ?? null) : null;
      return Math.max(0, source?.mediaInfo?.fileSize ?? 0);
    }
    if (job.type === 'merge') {
      if (!job.projectId) return 0;
      const projectItems = (this.items?.list?.(job.projectId) ?? []).filter((item) => item.enabled);
      let total = 0;
      for (const item of projectItems) {
        const source = item.sourceId ? (this.sources?.get?.(item.sourceId) ?? null) : null;
        if (!item.clipFile && source?.mediaInfo?.fileSize && source.mediaInfo.fileSize > 0) {
          total += source.mediaInfo.fileSize;
          continue;
        }
        const candidatePath =
          item.clipFile ?? source?.sourceFile ?? (item.url === null ? item.originalText.trim() : '');
        if (!candidatePath) continue;
        const fileStat = await stat(candidatePath).catch(() => null);
        if (fileStat?.isFile()) total += fileStat.size;
      }
      return total;
    }
    const source = job.sourceId ? (this.sources?.get?.(job.sourceId) ?? null) : null;
    if (source?.mediaInfo?.fileSize && source.mediaInfo.fileSize > 0) {
      return source.mediaInfo.fileSize;
    }
    const candidatePath =
      typeof job.input.inputPath === 'string' ? job.input.inputPath : (source?.sourceFile ?? '');
    if (!candidatePath) return 0;
    const fileStat = await stat(candidatePath).catch(() => null);
    return fileStat?.isFile() ? fileStat.size : 0;
  }

  private async requiredDiskBytesForJob(job: QueueJob, profile: ResourceProfile): Promise<number> {
    const knownBytes = await this.knownBytesForJob(job);
    return job.type === 'download'
      ? requiredFreeDiskBytesForDownload(profile, knownBytes)
      : requiredFreeDiskBytesForMerge(profile, knownBytes);
  }

  private async diskSpaceStateForJobs(jobs: QueueJob[]): Promise<{
    ready: boolean;
    folder: string | null;
    freeBytes: number;
    requiredBytes: number;
  }> {
    const checks = new Map<string, { requiredBytes: number; job: QueueJob }>();
    for (const job of jobs) {
      if (!job.projectId) continue;
      const required = await this.requiredDiskBytesForJob(job, this.profileFor(job));
      for (const folder of this.diskFoldersForJob(job)) {
        checks.set(folder, { requiredBytes: Math.max(checks.get(folder)?.requiredBytes ?? 0, required), job });
      }
    }
    for (const [folder, { requiredBytes, job }] of checks) {
      try {
        const freeBytes = await this.freeBytesForDiskCheck(job, folder);
        if (freeBytes < requiredBytes) return { ready: false, folder, freeBytes, requiredBytes };
      } catch {
        return { ready: false, folder, freeBytes: 0, requiredBytes };
      }
    }
    return { ready: true, folder: null, freeBytes: 0, requiredBytes: 0 };
  }

  private async guardActiveDiskSpace(): Promise<boolean> {
    const now = Date.now();
    if (this.active.size === 0 || now - this.lastActiveDiskCheckAt < 5_000) return false;
    this.lastActiveDiskCheckAt = now;

    for (const active of this.active.values()) {
      const current = this.repo.get(active.job.id);
      if (!current || !PAUSABLE_STATUSES.has(current.status)) continue;
      const requiredBytes = requiredActiveDiskGuardBytes(current.type, this.profileFor(current));

      for (const folder of this.diskFoldersForJob(current)) {
        let freeBytes = 0;
        try {
          freeBytes = await this.freeBytesForDiskCheck(current, folder);
        } catch (error) {
          const message =
            `Không thể tiếp tục ghi vào ${folder}: ${error instanceof Error ? error.message : String(error)}. ` +
            'Tubmedia đã dừng an toàn tác vụ đang chạy để tránh mất dữ liệu.';
          this.repo.update(
            current.id,
            {
              status: 'paused',
              errorCode: 'PERMISSION_DENIED',
              errorMessage: message,
              speed: null,
              etaSeconds: null
            },
            this.pauseResumeInput(current)
          );
          const pausedProcesses = await this.processes.pauseByJob(current.id).catch(() => 0);
          if (pausedProcesses === 0) active.controller.abort();
          await this.pauseProjectForBlockingError(current, 'PERMISSION_DENIED', message);
          this.notifyBlockingError('PERMISSION_DENIED', message, current);
          this.logger.warn('queue', 'ACTIVE_WRITE_PATH_UNAVAILABLE', message, {
            jobId: current.id,
            ...(current.projectId ? { projectId: current.projectId } : {})
          });
          this.emit();
          return true;
        }

        if (freeBytes >= requiredBytes) continue;

        const shown = formatDiskShortfall(freeBytes, requiredBytes);
        const message =
          `Ổ đĩa chứa ${folder} chỉ còn ${shown.free}, thấp hơn mức an toàn ` +
          `${shown.required}. Tubmedia đã tạm dừng ngay tác vụ đang chạy để tránh đầy ổ; ` +
          'hãy dọn dung lượng rồi nhấn Tiếp tục.';
        this.repo.update(
          current.id,
          {
            status: 'paused',
            errorCode: 'DISK_FULL',
            errorMessage: message,
            speed: null,
            etaSeconds: null
          },
          this.pauseResumeInput(current)
        );
        const pausedProcesses = await this.processes.pauseByJob(current.id).catch(() => 0);
        if (pausedProcesses === 0) active.controller.abort();
        await this.pauseProjectForBlockingError(current, 'DISK_FULL', message);
        this.notifyBlockingError('DISK_FULL', message, current);
        this.logger.warn('queue', 'ACTIVE_DISK_GUARD_PAUSED', message, {
          jobId: current.id,
          ...(current.projectId ? { projectId: current.projectId } : {}),
          metadata: { folder, freeBytes, requiredBytes }
        });
        this.emit();
        return true;
      }
    }

    return false;
  }

  /**
   * Mục 5 B3 (2026-10-02): bản mới đã tải xong, bản cũ vẫn được GIỮ trong khu cách ly. Gộp theo danh sách để 45
   * video đổi chính sách trong một lượt chỉ hiện một thông báo (số đếm tăng dần), kể cả khi bản cũ được cách
   * ly ở lượt thử trước.
   */
  private notifyKeptOldVersions(job: QueueJob, kept: ReadonlyArray<{ path: string; bytes: number }>): void {
    const scope = job.projectId ?? job.id;
    const total = (this.keptOldVersionCounts.get(scope) ?? 0) + kept.length;
    this.keptOldVersionCounts.set(scope, total);
    const folder = dirname(kept[0]!.path);
    this.logger.info('queue', 'SOURCE_OLD_VERSION_KEPT', `Đã giữ ${kept.length} bản cũ trong khu cách ly (${folder}).`, {
      jobId: job.id,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      metadata: { kept: kept.map((item) => item.path), totalForList: total }
    });
    // 2026-10-27 (rà soát trước 1.7.3): trước đây gửi lại sau MỖI video → thông báo bật lại liên tục (cùng kiểu "không có
    // tiếng"). Giờ mỗi danh sách chỉ bật một lần trong KEPT_OLD_VERSION_NOTICE_WINDOW_MS; các video sau chỉ ghi nhật ký.
    const now = Date.now();
    const lastNoticeAt = this.keptOldVersionNoticeAt.get(scope);
    if (lastNoticeAt !== undefined && now - lastNoticeAt < KEPT_OLD_VERSION_NOTICE_WINDOW_MS) return;
    if (!this.window || this.window.isDestroyed()) return;
    this.keptOldVersionNoticeAt.set(scope, now);
    const notice: AttentionNotice = {
      id: `kept-old-version-${scope}`,
      severity: 'info',
      title: 'Đã giữ bản cũ',
      message: `Đã tải bản mới đạt chất lượng và giữ bản cũ trong khu cách ly (${folder}). Các video khác của danh sách cũng vậy sẽ không báo thêm. Tubmedia không tự xóa bản cũ; xem và xóa khi không cần nữa ở Dọn dẹp máy → Khu cách ly của danh sách.`,
      code: 'SOURCE_OLD_VERSION_KEPT',
      sticky: false,
      ...(job.projectId ? { projectId: job.projectId } : {})
    };
    this.window.webContents.send(IPC.events.attention, notice);
  }

  /**
   * P1 (2026-10-10): video tải xong nhưng không có tiếng / tiếng im lặng (do nguồn). 2026-10-27 (người dùng yêu cầu): KHÔNG
   * bật thông báo nữa — mỗi video lỗi tiếng bật thêm một thông báo, dồn dập. Chỉ ghi nhật ký; giao diện hiện huy hiệu
   * "Không có tiếng" / "Tiếng im lặng" trên từng video ở trang Hàng đợi (input.audioIssue).
   */
  private logAudioIssue(job: QueueJob, issue: AudioIssue): void {
    const source = job.sourceId ? this.sources.get(job.sourceId) : null;
    this.logger.info('queue', 'DOWNLOAD_AUDIO_ISSUE', `${source?.title ?? 'Video'}: ${audioIssueNote(issue)}`, {
      jobId: job.id,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      metadata: { audioIssue: issue }
    });
  }

  /**
   * P1: các video của quy trình ghép mà lượt tải gần nhất ghi là không có tiếng / im lặng, theo thứ tự trong danh sách.
   * Đoạn của các video này trong thành phẩm sẽ im lặng (ghép chèn im lặng cho nguồn không có luồng âm thanh).
   */
  private mergeAudioIssues(projectId: string, items: ReturnType<ItemRepository['list']>): MergeAudioIssue[] {
    const latest = new Map<string, QueueJob>();
    for (const job of this.repo.list(projectId)) {
      if (job.type !== 'download' || !job.sourceId || !['completed', 'skipped'].includes(job.status)) continue;
      const known = latest.get(job.sourceId);
      if (!known || job.updatedAt > known.updatedAt) latest.set(job.sourceId, job);
    }
    const issues: MergeAudioIssue[] = [];
    for (const item of items) {
      const issue = item.sourceId ? latest.get(item.sourceId)?.input.audioIssue : null;
      if (!isAudioIssue(issue)) continue;
      const source = item.sourceId ? this.sources.get(item.sourceId) : null;
      issues.push({ position: item.position, title: source?.title ?? `Video_${String(item.position).padStart(3, '0')}`, issue });
    }
    return issues;
  }

  private warnMergeAudioIssues(job: QueueJob, projectId: string, issues: readonly MergeAudioIssue[]): void {
    const listed = issues.map((entry) => `vị trí ${entry.position} "${entry.title}" (${audioIssueLabel(entry.issue).toLowerCase()})`).join(', ');
    const timelineOnly = job.input.timelineOnly === true;
    const message = timelineOnly
      ? `Danh sách tạo Timeline có ${issues.length} video nguồn không có tiếng: ${listed}. ` +
        'Tubmedia vẫn tính mốc Timeline bình thường; nếu sau này cần ghép video có tiếng, hãy thay link khác cho các video trên.'
      : `Thành phẩm sẽ có ${issues.length} đoạn không có tiếng vì nguồn không có tiếng: ${listed}. ` +
        'Tubmedia vẫn ghép bình thường và chèn im lặng ở các đoạn này; nếu cần tiếng, hãy thay link khác cho các video trên.';
    this.logger.warn('merge', 'MERGE_SOURCE_AUDIO_ISSUES', message, {
      jobId: job.id,
      projectId,
      metadata: { issues }
    });
    if (!this.window || this.window.isDestroyed()) return;
    const notice: AttentionNotice = {
      id: `merge-audio-issue-${projectId}`,
      severity: 'warning',
      title: 'Thành phẩm có đoạn không có tiếng',
      message,
      code: 'MERGE_SOURCE_AUDIO_ISSUES',
      sticky: false,
      projectId,
      jobId: job.id
    };
    this.window.webContents.send(IPC.events.attention, notice);
  }

  private notifyDiskSpaceRecovered(projectId: string, resumedJobs: number): void {
    if (!this.window || this.window.isDestroyed()) return;
    const notice: AttentionNotice = {
      id: `disk-space-recovered-${projectId}`,
      severity: 'success',
      title: 'Dung lượng ổ đĩa đã đủ',
      message: `Tubmedia đã kiểm tra lại và tự đưa ${resumedJobs} tác vụ về hàng đợi. Cảnh báo hết dung lượng trước đó đã được gỡ.`,
      code: 'DISK_SPACE_RECOVERED',
      sticky: false,
      projectId
    };
    this.window.webContents.send(IPC.events.attention, notice);
  }

  private async recoverDiskFullProjects(all: QueueJob[]): Promise<boolean> {
    const grouped = new Map<string, QueueJob[]>();
    for (const job of all) {
      if (!job.projectId || job.errorCode !== 'DISK_FULL') continue;
      if (job.status !== 'paused' && job.status !== 'interrupted') continue;
      const jobs = grouped.get(job.projectId) ?? [];
      jobs.push(job);
      grouped.set(job.projectId, jobs);
    }
    let changed = false;
    const now = Date.now();
    for (const [projectId, blockedJobs] of grouped) {
      if (this.diskRecoveryInProgress.has(projectId)) continue;
      const previous = this.diskRecoveryChecks.get(projectId) ?? 0;
      if (now - previous < 5_000) continue;
      this.diskRecoveryChecks.set(projectId, now);
      this.diskRecoveryInProgress.add(projectId);
      try {
        const disk = await this.diskSpaceStateForJobs(blockedJobs);
        if (!disk.ready) continue;
        let resumedJobs = 0;
        for (const job of this.repo.list(projectId)) {
          if (job.errorCode !== 'DISK_FULL') continue;
          if (job.status !== 'paused' && job.status !== 'interrupted') continue;
          const active = this.active.get(job.id);
          let resumed: QueueJob | null;
          if (active) {
            try {
              resumed = await this.resumeActiveJobState(job, active, false);
            } catch (error) {
              this.logger.warn(
                'queue',
                'DISK_SPACE_ACTIVE_RESUME_RETRY',
                `Dung lượng đã đủ nhưng tiến trình ${job.id} chưa thể tiếp tục ngay: ${error instanceof Error ? error.message : String(error)}`,
                { projectId, jobId: job.id }
              );
              continue;
            }
          } else {
            resumed = this.repo.update(
              job.id,
              {
                status: 'pending',
                errorCode: null,
                errorMessage: null,
                finishedAt: null,
                speed: null,
                etaSeconds: null
              },
              {
                progressStage: 'Dung lượng đã đủ — Tubmedia tự tiếp tục',
                resumeStatus: null
              }
            );
          }
          if (!resumed) continue;
          this.emitProgress(resumed);
          resumedJobs += 1;
        }
        if (resumedJobs > 0) {
          this.clearBlockingNoticeKeys(projectId);
          this.repeatedFailures.delete(projectId);
          this.projects.setStatus(projectId, 'active');
          this.logger.info(
            'queue',
            'DISK_SPACE_RECOVERED',
            `Ổ đĩa đã đủ dung lượng; ${resumedJobs} tác vụ được tự động tiếp tục.`,
            { projectId, metadata: { resumedJobs } }
          );
          this.notifyDiskSpaceRecovered(projectId, resumedJobs);
          changed = true;
        }
      } finally {
        this.diskRecoveryInProgress.delete(projectId);
      }
    }
    if (changed) this.emit();
    return changed;
  }

  // VẤN ĐỀ 2 mục 1 (2026-09-22): lấy (hoặc tạo mới) bộ điều tiết CPU riêng cho từng hồ sơ tài nguyên —
  // ngưỡng cao = cpuSoftLimitPercent của chính hồ sơ (tôn trọng giá trị người dùng đã đặt/đề xuất theo
  // máy), ngưỡng thấp thấp hơn một khoảng an toàn để tạo độ trễ (hysteresis), tránh nhấp nháy bật/tắt.
  // 2026-11-05 (sửa B): bộ điều tiết RIÊNG cho việc tải — nhận CPU đã trừ phần của các bản mã hoá nền do chính app chạy.
  private loadGovernorFor(profile: ResourceProfile, lane: 'download' | 'other' = 'other'): SystemLoadGovernor {
    const key = lane === 'download' ? `${profile.id}:download` : profile.id;
    const existing = this.loadGovernors.get(key);
    if (existing) return existing;
    const governor = new SystemLoadGovernor({
      highPercent: profile.cpuSoftLimitPercent,
      lowPercent: defaultLowPercentFor(profile.cpuSoftLimitPercent),
      sustainedMs: DEFAULT_LOAD_GOVERNOR_SUSTAINED_MS
    });
    this.loadGovernors.set(key, governor);
    return governor;
  }

  /** true nếu ĐANG giảm tải vì CPU hệ thống cao liên tục — dùng để hiện trạng thái trên giao diện. */
  public isSystemLoadThrottled(): boolean {
    return [...this.loadGovernors.values()].some((governor) => governor.isThrottled());
  }

  /** Lag bước 1: danh sách tải / quy trình ghép đang chờ lượt vì đã đủ số chạy cùng lúc (theo lượt tick gần nhất). */
  public waitingLanes(): LaneWaitState {
    return {
      downloadLists: [...this.waitingLaneProjects.downloadLists],
      mergeWorkflows: [...this.waitingLaneProjects.mergeWorkflows],
      downloadListCap: effectiveConcurrentDownloadLists(this.settings.get().maxConcurrentDownloadLists, this.autoConcurrentDownloadLists()),
      mergeWorkflowCap: effectiveMergeWorkflowCap(
        this.settings.get().maxGlobalMergeJobs,
        cpus().length,
        this.anyMergeUsesHdd()
      )
    };
  }

  /** Các danh sách / quy trình đang giữ lượt: bỏ qua tác vụ đã tạm dừng/hủy/lỗi/kết thúc (V10b). */
  private laneHolders(lane: QueueExecutionLane): Set<string> {
    const holders = new Set<string>();
    for (const entry of this.active.values()) {
      if (!entry.job.projectId || queueExecutionLane(entry.job) !== lane) continue;
      const live = this.repo.get(entry.job.id);
      if (!live || live.status === 'paused' || live.status === 'interrupted' || TERMINAL_STATUSES.has(live.status)) {
        continue;
      }
      holders.add(entry.job.projectId);
    }
    return holders;
  }

  /** Ô "Số danh sách tải chạy cùng lúc" để tự động: khuyến nghị phần cứng (đo lại mỗi phút vì RAM trống thay đổi). */
  private autoConcurrentDownloadLists(): number {
    const now = Date.now();
    if (!this.autoListsCache || now - this.autoListsCache.at > 60_000) {
      this.autoListsCache = { at: now, value: recommendedConcurrentLists(cpus().length, freemem()) };
    }
    return this.autoListsCache.value;
  }

  /** Chỉ bài e2e (TUBMEDIA_E2E_GLOBAL_DOWNLOAD_CAP): ghim trần tổng — bài kiểm việc khác không phụ thuộc cấu hình máy chạy. */
  public setGlobalDownloadCapOverride(cap: number): void {
    this.globalDownloadCapOverride = Math.max(1, Math.trunc(cap));
  }

  /** Trần tổng video tải cùng lúc toàn ứng dụng, tự dò theo máy (đo lại mỗi phút như số danh sách tự động). */
  private autoGlobalDownloadCap(): number {
    if (this.globalDownloadCapOverride !== null) return this.globalDownloadCapOverride;
    const now = Date.now();
    if (!this.globalDownloadCapCache || now - this.globalDownloadCapCache.at > 60_000) {
      this.globalDownloadCapCache = { at: now, value: automaticGlobalDownloadCap(cpus().length, freemem()) };
    }
    return this.globalDownloadCapCache.value;
  }

  /** Hướng B 429: các nền tảng đang nghỉ / đã dừng / đang tăng dần lại — cho huy hiệu "Đang chờ do giới hạn …". */
  public rateLimitWaits(): RateLimitWaitState[] {
    return this.rateLimits.snapshot(Date.now());
  }

  /** Chỉ bài e2e/integration (TUBMEDIA_E2E_RATE_LIMIT_WAIT_MS): rút ngắn thời gian nghỉ của mọi vòng. */
  public setRateLimitWaitOverrideMs(waitMs: number): void {
    this.rateLimits = new PlatformRateLimitGate(Math.random, waitMs);
  }

  /** Nền tảng của tác vụ tải (khóa của detectPlatform), hoặc null nếu không xác định được. */
  /** Hướng C 429: số video cùng nền tảng đang tải trên toàn ứng dụng (tính cả video này) và số lần nền tảng vừa dính 429. */
  private downloadPacingContext(job: QueueJob): DownloadPacingContext {
    const fragments = this.adaptiveFragmentsFor(job);
    const base = this.platformPacingContext(job);
    let activeDownloads = 0;
    for (const entry of this.active.values()) {
      if (this.holdsDownloadSlot(entry.job)) activeDownloads += 1;
    }
    if (!this.active.has(job.id)) activeDownloads += 1;
    const rateLimit = splitRateLimitPerStream(this.settings.get().rateLimit, activeDownloads);
    return {
      ...base,
      ...(fragments !== undefined ? { concurrentFragments: fragments } : {}),
      ...(rateLimit !== undefined ? { rateLimit } : {})
    };
  }

  /**
   * Đề xuất A: số mảnh cho video sắp tải khi bật tự tận dụng phần trống VÀ ô số mảnh để tự động (tự chọn tay → tôn trọng số
   * đã chọn, trả undefined để bộ tải dùng ô Cài đặt). Bậc 0 = đúng số gốc theo máy như trước.
   */
  private adaptiveFragmentsFor(job: QueueJob): number | undefined {
    const settings = this.settings.get();
    if (!settings.downloadAdaptiveBoost || settings.downloadFragmentsAuto === false) return undefined;
    const base = recommendedConcurrentFragments(cpus().length, totalmem());
    let downloads = 0;
    for (const entry of this.active.values()) if (this.holdsDownloadSlot(entry.job)) downloads += 1;
    if (!this.active.has(job.id)) downloads += 1;
    return adaptiveFragments(base, adaptiveConnectionBudget(this.autoGlobalDownloadCap(), base), downloads, this.adaptive.level);
  }

  /**
   * Đề xuất A: số video một danh sách được chạy cùng lúc — gốc là số luồng của hồ sơ (như trước); khi bật tự tận dụng phần
   * trống thì được tăng dần tới phần chia đều của trần tổng theo máy cho các danh sách đang có việc.
   */
  private downloadListLimit(profile: ResourceProfile, listsWithWork: number): number {
    if (!this.settings.get().downloadAdaptiveBoost) return profile.downloadWorkers;
    return adaptivePerListLimit(profile.downloadWorkers, this.autoGlobalDownloadCap(), listsWithWork, this.adaptive.level);
  }

  /**
   * Đề xuất A: mỗi ≥5 s ghi một lần đo (tổng tốc độ thật của các video đang tải + độ bận các ổ chúng đang ghi) cho bộ điều
   * khiển; bậc đổi thì ghi nhật ký để sau này tra được vì sao tăng/lùi.
   */
  private sampleAdaptive(now: number, demand: boolean): void {
    const downloads = [...this.active.values()].filter((entry) => this.holdsDownloadSlot(entry.job));
    const adaptiveOn = this.settings.get().downloadAdaptiveBoost;
    // Hết video tải hoặc đã tắt → dừng đo ổ ngay (không chờ tới lượt đo kế tiếp).
    if (!downloads.length || !adaptiveOn) this.diskBusy.stop();
    if (!adaptiveOn || now - this.adaptiveSampleAt < ADAPTIVE_SAMPLE_MS) return;
    this.adaptiveSampleAt = now;
    const letters = new Set<string>();
    let bytesPerSecond = 0;
    for (const entry of downloads) {
      const speed = this.downloadSpeeds.get(entry.job.id);
      if (speed && now - speed.at <= ADAPTIVE_SPEED_STALE_MS) bytesPerSecond += speed.bytesPerSecond;
      const project = entry.job.projectId ? this.projects.get(entry.job.projectId) : null;
      for (const folder of [project?.sourceFolder, project?.tempFolder]) {
        const letter = driveLetterOf(folder);
        if (letter) letters.add(letter);
      }
    }
    if (downloads.length && adaptiveOn) this.diskBusy.ensureRunning();
    const decision = this.adaptive.observe({
      at: now,
      bytesPerSecond,
      activeDownloads: downloads.length,
      demand,
      diskBusyPercent: this.diskBusy.busiestOf(letters, now),
      // 2026-11-02: ổ HDD nghẽn sớm hơn SSD — ngưỡng theo loại ổ thật của các ổ đang ghi.
      diskBusyThresholdPercent: diskBusyThresholdForDrives(letters, this.diskKindOf)
    });
    if (decision) this.logAdaptiveDecision(decision);
  }

  private logAdaptiveDecision(decision: AdaptiveDecision): void {
    this.logger.info(
      'queue',
      'ADAPTIVE_DOWNLOAD_LEVEL_CHANGED',
      `Tự tận dụng phần trống: bậc ${decision.previousLevel} → ${decision.level}/${ADAPTIVE_MAX_LEVEL} (${ADAPTIVE_REASON_TEXT[decision.reason]}).`,
      {
        metadata: {
          level: decision.level,
          previousLevel: decision.previousLevel,
          reason: decision.reason,
          mbitPerSecond: Math.round((decision.bytesPerSecond * 8) / 1e6),
          diskBusyPercent: decision.diskBusyPercent
        }
      }
    );
  }

  /** Đề xuất A: video bị nền tảng chặn (429) hoặc từ chối (403) → bộ tự tăng tốc lùi ngay, không tăng lại một lúc. */
  private noteAdaptiveThrottle(job: QueueJob, code: string, details: Record<string, unknown> | undefined): void {
    if (job.type !== 'download') return;
    const subtype = details?.failureSubtype;
    // 2026-10-27: chặn chống bot của YouTube ("not a bot") cũng là tín hiệu tải quá dồn — lùi ngay, kể cả lần đầu (chưa gắn cookie).
    if (code !== 'SOURCE_RATE_LIMITED' && subtype !== 'http_403' && subtype !== 'rate_limit' && subtype !== 'bot_check') return;
    const decision = this.adaptive.noteThrottled(Date.now());
    if (decision) this.logAdaptiveDecision(decision);
  }

  public sharedRateLimitGate(): PlatformRateLimitGate {
    return this.rateLimits;
  }

  public countActiveDownloadsOfPlatform(platform: string): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (this.holdsDownloadSlot(entry.job) && this.downloadPlatformOf(entry.job) === platform) {
        count += 1;
      }
    }
    return count;
  }

  private recordPlatformCompletion(platform: string, now: number): void {
    const windowMs = 30 * 60_000;
    const history = (this.recentPlatformCompletions.get(platform) ?? []).filter((ts) => now - ts <= windowMs);
    history.push(now);
    this.recentPlatformCompletions.set(platform, history);
  }

  private recentCompletionsOfPlatform(platform: string, now: number): number {
    const windowMs = 30 * 60_000;
    const existing = this.recentPlatformCompletions.get(platform);
    if (!existing || existing.length === 0) return 0;
    const fresh = existing.filter((ts) => now - ts <= windowMs);
    if (fresh.length !== existing.length) {
      if (fresh.length === 0) this.recentPlatformCompletions.delete(platform);
      else this.recentPlatformCompletions.set(platform, fresh);
    }
    return fresh.length;
  }

  private platformPacingContext(job: QueueJob): DownloadPacingContext {
    const platform = this.downloadPlatformOf(job);
    if (!platform) return { samePlatformActive: 1, rateLimitStrikes: 0 };
    let samePlatformActive = 0;
    for (const entry of this.active.values()) {
      if (this.holdsDownloadSlot(entry.job) && this.downloadPlatformOf(entry.job) === platform) samePlatformActive += 1;
    }
    if (!this.active.has(job.id)) samePlatformActive += 1;
    const now = Date.now();
    let samePlatformQueued = 0;
    for (const entry of this.repo.listUnfinished()) {
      if (
        entry.type === 'download' &&
        (entry.status === 'pending' || entry.status === 'downloading' || entry.status === 'retrying') &&
        this.downloadPlatformOf(entry) === platform
      ) {
        samePlatformQueued += 1;
      }
    }
    return {
      samePlatformActive: Math.max(1, samePlatformActive),
      rateLimitStrikes: this.rateLimits.strikesOf(platform),
      samePlatformQueued: Math.max(samePlatformActive, samePlatformQueued),
      recentPlatformCompletions: this.recentCompletionsOfPlatform(platform, now)
    };
  }
  private downloadPlatformOf(job: QueueJob): string | null {
    const url = typeof job.input.url === 'string' ? job.input.url : null;
    if (url) {
      try {
        return detectPlatform(url).platform;
      } catch {
        // URL hỏng — thử nguồn đã lưu.
      }
    }
    const source = job.sourceId ? this.sources.get(job.sourceId) : null;
    return source?.platform ?? null;
  }

  /**
   * Hướng B 429: video dính HTTP 429. Lần đầu (hoặc lần đầu sau khi tự tiếp tục) thì cả ứng dụng nghỉ với nền tảng đó và
   * video quay lại chờ; video đang tải dở từ trước cũng dính thì chỉ quay lại chờ. Sau 3 vòng tự tiếp tục vẫn dính thì dừng
   * hẳn như trước: tạm dừng danh sách, thông báo đứng cố định, chờ người dùng xác minh rồi bấm Tiếp tục.
   * @returns true nếu đã xử lý xong (video quay lại chờ); false nếu phải dừng hẳn (người gọi tạm dừng như mã chặn khác).
   */
  private handleSourceRateLimited(
    job: QueueJob,
    message: string,
    details?: Record<string, unknown>
  ): { handled: true } | { handled: false; message: string } {
    const platform = this.downloadPlatformOf(job);
    if (!platform) return { handled: false, message };
    const label = rateLimitPlatformLabel(platform);
    // 2026-10-27: chặn chống bot ("Sign in to confirm you’re not a bot") đi chung cổng chờ với HTTP 429 nhưng nói đúng
    // nguyên nhân — và nói rõ cookies vẫn tốt, để người dùng không xuất cookie mới vô ích.
    const botCheck = details?.rateLimitReason === 'bot_check';
    const reason = botCheck
      ? 'đang tạm chặn vì nghi tải tự động (yêu cầu xác minh "không phải bot")'
      : 'đang giới hạn số yêu cầu (HTTP 429)';
    const reasonStill = botCheck ? 'vẫn tạm chặn vì nghi tải tự động' : 'vẫn giới hạn số yêu cầu (HTTP 429)';
    const cookieNote = botCheck
      ? ' Đây là giới hạn theo lượng tải từ máy bạn, không phải cookies hỏng — không cần xuất cookies mới.'
      : '';
    const now = Date.now();
    const outcome = this.rateLimits.recordHit(platform, this.active.get(job.id)?.startedAtMs ?? now, now);
    if (outcome.kind === 'stopped') {
      const stoppedMessage =
        `${label} ${reasonStill} dù Tubmedia đã tự nghỉ và thử lại ${RATE_LIMIT_MAX_AUTO_ROUNDS} lần. ` +
        `Tubmedia đã dừng hẳn để không gửi thêm yêu cầu. Hãy mở video trong trình duyệt bình thường, hoàn tất xác minh nếu ` +
        `${label} yêu cầu, rồi nhấn Tiếp tục ở danh sách.`;
      this.logger.warn('queue', 'RATE_LIMIT_STOPPED', stoppedMessage, {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { platform, strikes: outcome.strikes }
      });
      this.pausePendingJobsForStoppedPlatform(platform, job.id, stoppedMessage);
      return { handled: false, message: stoppedMessage };
    }
    const waitingStage = `Đang chờ do giới hạn ${label}`;
    const resumeAt = outcome.kind === 'cooldown' ? outcome.resumeAt : (this.rateLimits.snapshot(now).find((x) => x.platform === platform)?.resumeAt ?? now);
    const resumeClock = new Date(resumeAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    const waitingMessage =
      `${label} ${reason}. Tubmedia tạm ngừng bắt đầu video mới của ${label} ở mọi danh sách ` +
      `(video đang tải dở vẫn chạy tiếp) và sẽ tự tiếp tục lúc ${resumeClock} (${formatAutoResumeEta(resumeAt, now)}), ` +
      `lúc đầu từng video một rồi tăng dần. Không cần bấm thử lại.${cookieNote}`;
    const current = this.repo.get(job.id);
    if (current && RUNNING_STATUSES.has(current.status)) this.repo.update(job.id, { status: 'retrying' });
    this.emitProgress(
      this.repo.update(
        job.id,
        { status: 'pending', errorCode: 'SOURCE_RATE_LIMITED', errorMessage: waitingMessage, speed: null, etaSeconds: null, finishedAt: null },
        { progressStage: waitingStage, resumeStatus: null }
      )
    );
    if (outcome.kind === 'cooldown') {
      this.logger.warn('queue', 'RATE_LIMIT_COOLDOWN_STARTED', waitingMessage, {
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        metadata: { platform, strikes: outcome.strikes, waitMs: outcome.resumeAt - now, reason: botCheck ? 'bot_check' : 'http_429' }
      });
      this.notifyPlatformRateLimit(platform, label, waitingMessage);
    }
    return { handled: true };
  }

  /** Một thông báo cho mỗi nền tảng (không theo danh sách); tự tắt vì Tubmedia tự tiếp tục được. */
  private notifyPlatformRateLimit(platform: string, label: string, message: string): void {
    if (!this.window || this.window.isDestroyed()) return;
    const notice: AttentionNotice = {
      id: `rate-limit-${platform}`,
      severity: 'warning',
      title: `${label} đang giới hạn yêu cầu — Tubmedia tự chờ rồi tiếp tục`,
      message,
      code: 'SOURCE_RATE_LIMITED',
      steps: [
        'Không cần làm gì — Tubmedia tự tiếp tục khi hết giờ chờ (đếm ngược ở thanh trên cùng).',
        'Không nhấn thử lại liên tục; thử lại sớm chỉ kéo dài thời gian bị giới hạn.'
      ],
      sticky: false
    };
    this.window.webContents.send(IPC.events.attention, notice);
  }

  /**
   * 2026-11-05 (người dùng duyệt, sửa B): % CPU toàn máy của các ffmpeg mã hoá nền đang giữ lượt mã hoá (ưu tiên thấp, do chính
   * app chạy). Không có bản mã hoá → dừng đo, 0.
   */
  private updateBackgroundEncodeCpuCap(now: number, force = false): void {
    const setCap = (this.processes as Partial<Pick<ProcessManager, 'setBackgroundEncodeCpuCap'>>)
      .setBackgroundEncodeCpuCap;
    if (!setCap) return;
    const logicalCpus = Math.max(1, cpus().length);
    if (this.encodesRunning <= 0) {
      if (this.lastAppliedEncodeCapPercent !== null) {
        this.lastAppliedEncodeCapPercent = null;
        this.lastEncodeCapSyncAt = now;
        setCap.call(this.processes, null, logicalCpus);
      }
      return;
    }
    if (!force && this.lastAppliedEncodeCapPercent !== null && now - this.lastEncodeCapSyncAt < 2_000) {
      return;
    }
    const nextCap = computeBackgroundEncodeCpuCapPercent(logicalCpus, this.smoothedOtherCpuPercent);
    if (!force && this.lastAppliedEncodeCapPercent !== null && Math.abs(nextCap - this.lastAppliedEncodeCapPercent) < 2) {
      return;
    }
    this.lastAppliedEncodeCapPercent = nextCap;
    this.lastEncodeCapSyncAt = now;
    setCap.call(this.processes, nextCap, logicalCpus);
  }

  private activeMergeEncodeJobIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.active.values()) {
      if (entry.job.type === 'merge' || entry.job.type === 'clip' || entry.job.type === 'normalize') {
        ids.add(entry.job.id);
      }
    }
    return ids;
  }

  private updateMergeCpuCap(now: number, force = false, explicitActiveCount?: number): void {
    const setCap = (this.processes as Partial<Pick<ProcessManager, 'setMergeCpuCap'>>).setMergeCpuCap;
    if (!setCap) return;
    const logicalCpus = Math.max(1, cpus().length);
    const activeCount = explicitActiveCount ?? this.activeMergeEncodeJobIds().size;
    if (activeCount <= 0) {
      if (this.lastAppliedMergeCapPercent !== null) {
        this.lastAppliedMergeCapPercent = null;
        this.lastMergeCapSyncAt = now;
        setCap.call(this.processes, null, logicalCpus);
      }
      return;
    }
    if (!force && this.lastAppliedMergeCapPercent !== null && now - this.lastMergeCapSyncAt < 2_000) {
      return;
    }
    const mode = this.settings.get().mergeCpuLimitMode ?? 'auto';
    const nextCap = computeMergeCpuCapPercent(logicalCpus, this.smoothedMergeOtherCpuPercent, mode);
    if (nextCap === null) {
      if (this.lastAppliedMergeCapPercent !== null) {
        this.lastAppliedMergeCapPercent = null;
        this.lastMergeCapSyncAt = now;
        setCap.call(this.processes, null, logicalCpus);
      }
      return;
    }
    if (!force && this.lastAppliedMergeCapPercent !== null && Math.abs(nextCap - this.lastAppliedMergeCapPercent) < 2) {
      return;
    }
    this.lastAppliedMergeCapPercent = nextCap;
    this.lastMergeCapSyncAt = now;
    setCap.call(this.processes, nextCap, logicalCpus);
  }

  private backgroundEncodeCpuPercent(): number {
    if (!this.encodeHolders.size) return 0;
    this.encodeCpu.ensureRunning();
    const lowPids = (this.processes as Partial<Pick<ProcessManager, 'lowPriorityPids'>>).lowPriorityPids;
    const pids = lowPids?.call(this.processes, this.encodeHolders, 'ffmpeg') ?? [];
    return pids.length ? this.encodeCpu.machinePercentOf(pids, Math.max(1, cpus().length)) : 0;
  }

  private mergeEncodeCpuPercent(mergeJobIds: ReadonlySet<string> = this.activeMergeEncodeJobIds()): number {
    if (!mergeJobIds.size) return 0;
    this.encodeCpu.ensureRunning();
    const lowPids = (this.processes as Partial<Pick<ProcessManager, 'lowPriorityPids'>>).lowPriorityPids;
    const pids = lowPids?.call(this.processes, mergeJobIds, 'ffmpeg') ?? [];
    return pids.length ? this.encodeCpu.machinePercentOf(pids, Math.max(1, cpus().length)) : 0;
  }

  /**
   * 2026-11-05 (đo giả lập máy 4 luồng: không video nào tải suốt 18 phút, nhật ký không ghi vì sao): ghi lý do mỗi lần chặn
   * bắt đầu việc mới — loại chặn, ngưỡng, giá trị đọc được — để xác minh bằng nhật ký, không đoán.
   */
  private logStartBlocked(job: QueueJob, gate: string, metadata: Record<string, unknown>): void {
    const key = `${gate}:${job.type}`;
    const now = Date.now();
    const last = this.startBlockLoggedAt.get(key);
    if (last !== undefined && now - last < START_BLOCK_LOG_INTERVAL_MS) return;
    this.startBlockLoggedAt.set(key, now);
    this.logger.info('queue', 'QUEUE_START_BLOCKED', `Chưa bắt đầu tác vụ ${job.type} mới — chặn bởi ${gate}.`, {
      jobId: job.id,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      metadata: { gate, ...metadata }
    });
  }

  private notifyLowMemoryWaiting(freeBytes: number, requiredBytes: number): void {
    const now = Date.now();
    if (this.lastLowMemoryNoticeAt > 0 && now - this.lastLowMemoryNoticeAt < 60_000) return;
    if (!this.window || this.window.isDestroyed()) return;
    this.lastLowMemoryNoticeAt = now;
    const freeMb = Math.max(0, Math.round(freeBytes / (1024 ** 2)));
    const requiredMb = Math.max(1, Math.ceil(requiredBytes / (1024 ** 2)));
    const notice: AttentionNotice = {
      id: 'low-memory-waiting',
      severity: 'warning',
      title: LOW_MEMORY_WAITING_TITLE,
      message:
        `${LOW_MEMORY_WAITING_TITLE} (hiện còn khoảng ${freeMb} MB trống, cần tối thiểu ${requiredMb} MB). ` +
        'Ứng dụng sẽ tự chạy tiếp ngay khi hệ thống có thêm RAM trống.',
      code: LOW_MEMORY_WAITING_CODE,
      steps: [
        'Tạm đóng bớt các thẻ trình duyệt hoặc ứng dụng nặng chưa dùng tới để giải phóng RAM.',
        'Không cần bấm lại — Tubmedia tự tiếp tục ngay khi RAM trống vượt mức an toàn.'
      ],
      sticky: false
    };
    this.window.webContents.send(IPC.events.attention, notice);
  }

  private async resourcesAllow(
    job: QueueJob,
    profile: ResourceProfile,
    cpuPercent: number,
    /** Bảo đảm sống (DOWNLOAD_LIVENESS_MS): bỏ qua bộ điều tiết CPU cho đúng 1 video tải. */
    bypassCpu = false
  ): Promise<boolean> {
    const activeCount = this.active.size;
    const memoryReserve = requiredFreeMemoryBytesForStart(
      profile.memoryFreeMinimumBytes,
      totalmem(),
      activeCount
    );
    const freeMemory = freemem();
    if (freeMemory < memoryReserve) {
      this.logStartBlocked(job, 'memory', {
        freeBytes: freeMemory,
        reserveBytes: memoryReserve,
        activeJobs: activeCount
      });
      if (activeCount === 0) {
        this.notifyLowMemoryWaiting(freeMemory, memoryReserve);
      }
      return false;
    }
    if (this.lastLowMemoryNoticeAt > 0) {
      this.lastLowMemoryNoticeAt = 0;
    }
    // VẤN ĐỀ 2 mục 1 (2026-09-22): thay kiểm tra tức thời (cpuPercent > cpuSoftLimitPercent, dễ nhấp
    // nháy bật/tắt khi CPU dao động quanh ngưỡng) bằng bộ điều tiết có độ trễ hai chiều, dùng ĐÚNG ngưỡng
    // cpuSoftLimitPercent của hồ sơ làm ngưỡng cao (không đổi hành vi với cấu hình người dùng đã đặt).
    // Áp dụng cho cả tải lẫn ghép (download cũng dùng ffmpeg để hậu xử lý/tạo bản edit, không chỉ mạng)
    // — CHỈ chặn tác vụ MỚI bắt đầu, không đụng tác vụ đang chạy. Luôn cho phép ÍT NHẤT một tác vụ toàn
    // ứng dụng đang chạy (this.active.size === 0) để tránh "đói" hoàn toàn khi máy có vẻ bận nhưng thực
    // ra Tubmedia chưa làm gì cả.
    const cpuTypeGated = ['download', 'clip', 'normalize', 'merge'].includes(job.type);
    if (cpuTypeGated && this.active.size > 0) {
      const throttled = this.loadGovernorFor(profile, job.type === 'download' ? 'download' : 'other').sample(cpuPercent, Date.now());
      if (throttled && !bypassCpu) {
        this.logStartBlocked(job, 'cpu-governor', {
          cpuPercent: Math.round(cpuPercent),
          highPercent: profile.cpuSoftLimitPercent,
          lowPercent: defaultLowPercentFor(profile.cpuSoftLimitPercent),
          sustainedMs: DEFAULT_LOAD_GOVERNOR_SUSTAINED_MS,
          activeJobs: this.active.size,
          encodesRunning: this.encodesRunning,
          ...(job.type === 'download' ? { backgroundEncodeCpuPercent: Math.round(this.lastBackgroundEncodeCpu) } : {})
        });
        return false;
      }
    }
    if (job.projectId) {
      const requiredDiskBytes = await this.requiredDiskBytesForJob(job, profile);
      for (const targetFolder of this.diskFoldersForJob(job)) {
        try {
          const free = await this.freeBytesForDiskCheck(job, targetFolder);
          if (free < requiredDiskBytes) {
            const shown = formatDiskShortfall(free, requiredDiskBytes);
            const message =
              `Ổ đĩa chứa ${targetFolder} không đủ dung lượng trống để bắt đầu tác vụ ` +
              `(chỉ còn ${shown.free}, cần tối thiểu ${shown.required}). ` +
              `Danh sách đã được tạm dừng để tránh tạo hàng loạt lỗi.`;
            this.repo.update(
              job.id,
              {
                status: 'paused',
                errorCode: 'DISK_FULL',
                errorMessage: message,
                finishedAt: null
              },
              this.pauseResumeInput(job)
            );
            await this.pauseProjectForBlockingError(job, 'DISK_FULL', message);
            this.notifyBlockingError('DISK_FULL', message, job);
            this.logger.warn('queue', 'DISK_FULL', message, { projectId: job.projectId, jobId: job.id });
            return false;
          }
        } catch (error) {
          const message =
            `Không thể kiểm tra thư mục ${targetFolder}: ${error instanceof Error ? error.message : String(error)}. ` +
            'Danh sách đã được tạm dừng để bạn sửa đường dẫn hoặc quyền truy cập.';
          this.repo.update(
            job.id,
            {
              status: 'paused',
              errorCode: 'PERMISSION_DENIED',
              errorMessage: message,
              finishedAt: null
            },
            this.pauseResumeInput(job)
          );
          await this.pauseProjectForBlockingError(job, 'PERMISSION_DENIED', message);
          this.notifyBlockingError('PERMISSION_DENIED', message, job);
          this.logger.warn('queue', 'PERMISSION_DENIED', message, {
            projectId: job.projectId,
            jobId: job.id
          });
          return false;
        }
      }
    }
    return true;
  }
  private async tick(): Promise<void> {
    if (this.paused || !this.canExecute()) return;
    if (await this.guardActiveDiskSpace()) return;
    // Lag bước 3: chỉ đọc tác vụ chưa xong — tác vụ đã xong chỉ cần tra trạng thái khi là phụ thuộc (dependencyStatuses).
    let all = this.repo.listUnfinished();
    if (await this.recoverDiskFullProjects(all)) all = this.repo.listUnfinished();
    const cpuPercent = this.cpuPercent();
    this.lastCpuPercent = cpuPercent;
    // Sửa B: việc tải chỉ xét phần CPU KHÔNG phải của bản mã hoá nền (vẫn chặn nếu phần còn lại cao).
    const mergeJobIds = this.activeMergeEncodeJobIds();
    if (!this.encodeHolders.size && !mergeJobIds.size) {
      this.encodeCpu.stop();
    }
    this.lastBackgroundEncodeCpu = Math.min(cpuPercent, Math.max(0, this.backgroundEncodeCpuPercent()));
    this.lastMergeEncodeCpu = Math.min(cpuPercent, Math.max(0, this.mergeEncodeCpuPercent(mergeJobIds)));
    const downloadCpuPercent = cpuPercent - this.lastBackgroundEncodeCpu;
    const estimatedEncodeCpu =
      this.encodesRunning > 0 && this.lastBackgroundEncodeCpu === 0 && this.lastAppliedEncodeCapPercent !== null
        ? Math.min(cpuPercent, this.lastAppliedEncodeCapPercent)
        : this.lastBackgroundEncodeCpu;
    const activeMergeCount = mergeJobIds.size;
    const estimatedMergeCpu =
      activeMergeCount > 0 && this.lastMergeEncodeCpu === 0 && this.lastAppliedMergeCapPercent !== null
        ? Math.min(cpuPercent, this.lastAppliedMergeCapPercent)
        : this.lastMergeEncodeCpu;
    const rawOtherCpu = Math.max(0, cpuPercent - estimatedEncodeCpu);
    this.smoothedOtherCpuPercent = this.smoothedOtherCpuPercent * 0.65 + rawOtherCpu * 0.35;
    const rawMergeOtherCpu = Math.max(0, cpuPercent - estimatedEncodeCpu - estimatedMergeCpu);
    this.smoothedMergeOtherCpuPercent = this.smoothedMergeOtherCpuPercent * 0.65 + rawMergeOtherCpu * 0.35;
    const capNow = Date.now();
    this.updateBackgroundEncodeCpuCap(capNow);
    this.updateMergeCpuCap(capNow, false, activeMergeCount);
    // VẤN ĐỀ 2 mục 1 (2026-09-22): lấy mẫu bộ điều tiết CHO MỌI HỒ SƠ đang có tác vụ hoạt động, MỖI LƯỢT
    // tick — không chỉ khi có tác vụ đang CHỜ được xét (resourcesAllow). Nếu chỉ lấy mẫu lúc xét tác vụ
    // chờ, một hàng đợi có tác vụ chờ luôn bị chặn bởi giới hạn SỐ WORKER (không phải CPU) sẽ không bao
    // giờ chạm tới bộ điều tiết, khiến đồng hồ "đủ lâu" (sustainedMs) không bao giờ tích lũy được dù CPU
    // đã cao liên tục thật sự — nhịp tick đều đặn (350ms khi có việc đang chạy) mới là nguồn đếm giờ THẬT
    // đáng tin cậy, không phụ thuộc độ sâu hàng đợi.
    const nowForSampling = Date.now();
    const sampledProfileIds = new Set<string>();
    for (const activeJob of this.active.values()) {
      if (!['download', 'clip', 'normalize', 'merge'].includes(activeJob.job.type)) continue;
      const activeProfile = this.profileFor(activeJob.job);
      const lane = activeJob.job.type === 'download' ? 'download' : 'other';
      if (sampledProfileIds.has(`${activeProfile.id}:${lane}`)) continue;
      sampledProfileIds.add(`${activeProfile.id}:${lane}`);
      this.loadGovernorFor(activeProfile, lane).sample(lane === 'download' ? downloadCpuPercent : cpuPercent, nowForSampling);
    }
    const pending: QueueJob[] = [];
    let stateChanged = false;
    const pendingJobs = all.filter((x) => x.status === 'pending');
    const statuses = this.dependencyStatuses(pendingJobs, all);
    for (const job of pendingJobs) {
      const dependency = this.dependencyState(job, statuses);
      if (dependency === 'failed') {
        const depIds = this.dependencyIds(job);
        const jobById = new Map(all.map((entry) => [entry.id, entry] as const));
        const failedDeps = depIds
          .map((id, idx) => ({ id, idx, status: statuses.get(id), dep: jobById.get(id) ?? this.repo.get(id) }))
          .filter((entry) => entry.status === undefined || entry.status === 'failed' || entry.status === 'cancelled');
        const first = failedDeps[0];
        const detail =
          first?.dep?.errorMessage
            ? ` (mục #${first.idx + 1}: ${first.dep.errorMessage.slice(0, 180)})`
            : first?.status === 'cancelled'
              ? ` (mục #${first.idx + 1} đã bị hủy)`
              : first
                ? ` (mục #${first.idx + 1} không tồn tại hoặc thất bại)`
                : '';
        this.repo.update(job.id, {
          status: 'failed',
          errorCode: 'DEPENDENCY_FAILED',
          errorMessage: `Một tác vụ phụ thuộc đã thất bại, bị hủy hoặc không tồn tại${detail}.`,
          finishedAt: new Date().toISOString()
        });
        stateChanged = true;
        continue;
      }
      if (dependency === 'ready') pending.push(job);
    }
    const grouped = new Map<string, QueueJob[]>();
    for (const job of pending) {
      const key = job.projectId ?? '__global__';
      const list = grouped.get(key) ?? [];
      list.push(job);
      grouped.set(key, list);
    }
    const fairPending: QueueJob[] = [];
    while ([...grouped.values()].some((jobs) => jobs.length > 0)) {
      for (const jobs of grouped.values()) {
        const next = jobs.shift();
        if (next) fairPending.push(next);
      }
    }
    // Đề xuất A: số danh sách / quy trình đang có việc tải (đang chạy hoặc còn video chờ) — trần tổng chia đều cho chúng.
    const downloadProjects = new Set<string>();
    for (const entry of this.active.values()) {
      if (entry.job.type === 'download') downloadProjects.add(entry.job.projectId ?? '__global__');
    }
    const pendingDownloads = fairPending.filter((job) => job.type === 'download');
    for (const job of pendingDownloads) downloadProjects.add(job.projectId ?? '__global__');
    const listsWithWork = Math.max(1, downloadProjects.size);
    const waitingDownloadLists: string[] = [];
    const waitingMergeWorkflows: string[] = [];
    const downloadListCap = effectiveConcurrentDownloadLists(
      this.settings.get().maxConcurrentDownloadLists,
      this.autoConcurrentDownloadLists()
    );
    const mergeWorkflowCap = effectiveMergeWorkflowCap(
      this.settings.get().maxGlobalMergeJobs,
      cpus().length,
      this.anyMergeUsesHdd()
    );
    this.jobStartTimes = recentJobStarts(this.jobStartTimes, Date.now());
    let startsLeft = MAX_JOB_STARTS_PER_WINDOW - this.jobStartTimes.length;
    // Bảo đảm sống (người dùng duyệt 2026-11-05): còn video chờ mà không video nào giữ chỗ tải liên tục DOWNLOAD_LIVENESS_MS →
    // lượt này cho đúng 1 video bắt đầu, bỏ qua bộ điều tiết CPU và lượt danh sách (danh sách khác chỉ còn mã hoá vẫn giữ lượt).
    const tickNow = Date.now();
    const downloadWaiting = pendingDownloads.some((job) => !this.active.has(job.id));
    const downloadSlotHeld = [...this.active.values()].some((entry) => this.holdsDownloadSlot(entry.job));
    if (!downloadWaiting || downloadSlotHeld) this.downloadStarvedSince = null;
    else this.downloadStarvedSince ??= tickNow;
    let livenessStart = this.downloadStarvedSince !== null && tickNow - this.downloadStarvedSince >= DOWNLOAD_LIVENESS_MS;
    for (const job of fairPending) {
      if (!this.schedulerRunning) break;
      if (this.active.has(job.id)) continue;
      // Lag bước 1: tối đa N danh sách tải / maxGlobalMergeJobs quy trình ghép chạy "full" cùng lúc; cái khác chờ lượt.
      const executionLane = queueExecutionLane(job);
      if (job.projectId && (executionLane === 'download-list' || executionLane === 'merge-workflow')) {
        const cap = executionLane === 'download-list' ? downloadListCap : mergeWorkflowCap;
        const holders = this.laneHolders(executionLane);
        const livenessBypass = livenessStart && job.type === 'download';
        if (!livenessBypass && !laneSlotAvailable(job.projectId, holders, cap)) {
          this.logStartBlocked(job, `${executionLane}-lane`, {
            cap,
            holders: holders.size,
            activeDownloadSlots: [...this.active.values()].filter((entry) => this.holdsDownloadSlot(entry.job)).length,
            encodesRunning: this.encodesRunning
          });
          const waiting = executionLane === 'download-list' ? waitingDownloadLists : waitingMergeWorkflows;
          if (!waiting.includes(job.projectId)) waiting.push(job.projectId);
          continue;
        }
      }
      // Lag bước 2: hết suất bắt đầu của cửa sổ 350 ms này thì để lượt sau (vẫn xét làn ở trên để báo đúng danh sách chờ lượt).
      if (startsLeft <= 0) continue;
      const profile = this.profileFor(job);
      // 1.7.5: tác vụ tải đang mã hoá CapCut không còn tính vào chỗ tải.
      const sameSlot = (x: QueueJob): boolean => (job.type === 'download' ? this.holdsDownloadSlot(x) : x.type === job.type);
      const activeOfType = [...this.active.values()].filter((x) => sameSlot(x.job)).length;
      const activeOfProjectType = [...this.active.values()].filter(
        (x) => sameSlot(x.job) && x.job.projectId === job.projectId
      ).length;
      if (job.type === 'download') {
        // V10b: trần an toàn hàng chờ mã hoá CapCut — tránh tải dồn quá nhiều khi máy mã hoá chậm.
        const pendingEncodes = this.activeEncodeWaitersCount();
        if (pendingEncodes >= MAX_ENCODE_WAITERS) {
          this.logStartBlocked(job, 'encode-backlog', { waiters: pendingEncodes, cap: MAX_ENCODE_WAITERS });
          continue;
        }
        // 2026-10-24: trần tổng theo máy (2 × số danh sách tự động: máy yếu 2 … rất mạnh 12) — thay ô "Tổng video tải đồng
        // thời toàn ứng dụng" đã lưu nhưng hàng đợi không đọc.
        if (activeOfType >= this.autoGlobalDownloadCap()) continue;
        const platform = this.downloadPlatformOf(job);
        const activeOfPlatform = (): number =>
          [...this.active.values()].filter(
            (entry) => this.holdsDownloadSlot(entry.job) && this.downloadPlatformOf(entry.job) === platform
          ).length;
        // BUG #1 (1.8.2): nếu mạch COOKIES_EXPIRED đang mở cho nền tảng này → ngắt mạch ngay, không bắn thêm request bằng cookie hỏng.
        if (platform && this.expiredCookieCircuit.has(platform)) {
          const circuit = this.expiredCookieCircuit.get(platform)!;
          const paused = this.repo.update(
            job.id,
            {
              status: 'paused',
              errorCode: 'COOKIES_EXPIRED',
              errorMessage: circuit.message,
              finishedAt: null,
              speed: null,
              etaSeconds: null
            },
            this.pauseResumeInput(job, {
              cookieFailureConfirmed: true,
              cookieRetryRequested: true,
              cookieBlockedFingerprint: circuit.fingerprint
            })
          );
          this.emitProgress(paused);
          stateChanged = true;
          continue;
        }
        // Hướng A 429: trần riêng theo nền tảng trên toàn ứng dụng (YouTube 6), cả làn ghép.
        const platformCap = platformDownloadCap(platform);
        if (platformCap !== null && activeOfPlatform() >= platformCap) continue;
        // Hướng B 429: nền tảng đang nghỉ (hoặc đang tăng dần lại) thì không bắt đầu video mới của nó ở BẤT KỲ danh sách nào.
        if (this.rateLimits.hasAny()) {
          if (platform) {
            if (this.rateLimits.isStopped(platform)) {
              // BUG #2A (1.8.2): nền tảng đã dừng hẳn vì hết vòng chờ 429 → chuyển job pending sang paused thay vì để kẹt pending vĩnh viễn.
              const stoppedMsg =
                `${rateLimitPlatformLabel(platform)} vẫn đang giới hạn yêu cầu sau khi Tubmedia đã tự thử lại nhiều vòng. ` +
                'Tác vụ được tạm dừng an toàn để không gửi thêm yêu cầu; hãy xác minh trên trình duyệt rồi nhấn Tiếp tục.';
              const paused = this.repo.update(
                job.id,
                {
                  status: 'paused',
                  errorCode: 'SOURCE_RATE_LIMITED',
                  errorMessage: stoppedMsg,
                  finishedAt: null,
                  speed: null,
                  etaSeconds: null
                },
                this.pauseResumeInput(job)
              );
              this.emitProgress(paused);
              stateChanged = true;
              continue;
            }
            const allowed = this.rateLimits.canStart(platform, activeOfPlatform(), Date.now());
            for (const resumed of this.rateLimits.takeResumed()) {
              this.logger.info(
                'queue',
                'RATE_LIMIT_COOLDOWN_ENDED',
                `Hết giờ chờ giới hạn ${rateLimitPlatformLabel(resumed)} — tự tiếp tục, lúc đầu từng video một rồi tăng dần.`,
                { metadata: { platform: resumed } }
              );
            }
            if (!allowed) continue;
          }
        }
        // Mỗi danh sách / quy trình đang giữ lượt chạy đủ downloadWorkers của hồ sơ (không chia nhỏ luồng).
        // Đề xuất A: khi bật tự tận dụng phần trống, số luồng này tăng dần theo bậc (tối đa phần chia đều của trần tổng).
        const listLimit = this.downloadListLimit(profile, listsWithWork);
        if (!independentDownloadProjectCanStart(activeOfProjectType, { downloadWorkers: listLimit })) continue;
      } else if (job.type === 'merge') {
        const globalMergeLimit = effectiveMergeWorkflowCap(
          this.settings.get().maxGlobalMergeJobs,
          cpus().length,
          this.projectUsesHdd(job.projectId) || this.anyMergeUsesHdd()
        );
        if (activeOfProjectType >= 1 || activeOfType >= globalMergeLimit) continue;
      } else if (activeOfType >= this.limitFor(job.type, profile)) continue;
      if (job.sourceId && this.sourceLocks.has(job.sourceId)) continue;
      const liveness = livenessStart && job.type === 'download';
      if (!(await this.resourcesAllow(job, profile, job.type === 'download' ? downloadCpuPercent : cpuPercent, liveness))) {
        if (this.repo.get(job.id)?.status !== 'pending') stateChanged = true;
        continue;
      }
      if (liveness) {
        livenessStart = false;
        this.downloadStarvedSince = null;
        this.logger.info(
          'queue',
          'QUEUE_DOWNLOAD_LIVENESS_START',
          `Đã ${DOWNLOAD_LIVENESS_MS / 1000} s không video nào tải dù còn video chờ — cho 1 video bắt đầu bất kể CPU.`,
          { jobId: job.id, ...(job.projectId ? { projectId: job.projectId } : {}), metadata: { cpuPercent: Math.round(cpuPercent) } }
        );
      }
      this.runJob(job, profile); // intentionally detached; state is retained in active map
      this.jobStartTimes.push(Date.now());
      startsLeft -= 1;
    }
    this.waitingLaneProjects = { downloadLists: waitingDownloadLists, mergeWorkflows: waitingMergeWorkflows };
    // Còn video chờ chưa được bắt đầu → tăng bậc mới có ích.
    this.sampleAdaptive(Date.now(), pendingDownloads.some((job) => !this.active.has(job.id)));
    if (stateChanged) this.emit();
  }
  private runJob(job: QueueJob, profile: ResourceProfile): void {
    const controller = new AbortController();
    const sourceLock = job.sourceId;
    if (sourceLock) this.sourceLocks.add(sourceLock);
    const promise = this.execute(job, profile, controller.signal)
      .catch((error: unknown) => this.handleExecutorCrash(job, error))
      .finally(() => {
        this.active.delete(job.id);
        this.encodingJobs.delete(job.id);
        this.pausedEncodeHolders.delete(job.id);
        this.progressUpdates.delete(job.id);
        this.downloadSpeeds.delete(job.id);
        void (this.processes as Partial<Pick<ProcessManager, 'killByJob'>>).killByJob?.(job.id)?.catch(() => undefined);
        // 2026-10-24: video tải xong / lỗi hẳn / bị huỷ → xoá tệp tạm của riêng video đó (tạm dừng / chờ thử lại thì giữ).
        if (job.type === 'download') void this.cleanupVideoDownloadTemp(job.id);
        if (sourceLock) this.sourceLocks.delete(sourceLock);
        try {
          if (job.projectId) this.syncProjectStatus(job.projectId);
          this.emit();
        } catch (error) {
          this.logger.error(
            'queue',
            'JOB_FINALIZE_FAILED',
            error instanceof Error ? error.message : String(error),
            { jobId: job.id, ...(job.projectId ? { projectId: job.projectId } : {}) }
          );
        }
      });
    this.active.set(job.id, { job, controller, promise, sourceLock, startedAtMs: Date.now() });
  }

  /**
   * execute() đã tự phân loại mọi lỗi nghiệp vụ. Đây là lưới an toàn cho lỗi hạ tầng
   * (SQLite lỗi, tác vụ bị xóa giữa chừng...). Nếu không bắt ở đây, promise bị từ chối
   * không ai lắng nghe sẽ trở thành unhandled rejection trong main process, và tác vụ
   * có thể kẹt vĩnh viễn ở trạng thái đang chạy dù không còn worker nào xử lý.
   */
  private handleExecutorCrash(job: QueueJob, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error('queue', 'JOB_EXECUTOR_CRASHED', message, {
      jobId: job.id,
      ...(job.projectId ? { projectId: job.projectId } : {})
    });
    // 1.8.0: lỗi của ứng dụng — tự lưu báo cáo (không hộp thoại) để sửa; người dùng thấy "Lỗi của ứng dụng", không bị đổ lỗi.
    try {
      this.appFaultReporter?.({
        source: 'queue-executor',
        error,
        jobId: job.id,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        context: { jobType: job.type, status: job.status, attempts: job.attempts }
      });
    } catch {
      // Lưu báo cáo không được làm hỏng lưới an toàn.
    }
    try {
      const current = this.repo.get(job.id);
      if (
        current &&
        !TERMINAL_STATUSES.has(current.status) &&
        current.status !== 'paused' &&
        current.status !== 'interrupted'
      ) {
        this.emitProgress(
          this.repo.update(
            job.id,
            {
              status: 'failed',
              attempts: job.attempts + 1,
              errorCode: 'UNHANDLED_ERROR',
              errorMessage: formatAppFaultMessage({ technical: message }),
              finishedAt: new Date().toISOString()
            },
            { recoverableExternalFailure: false }
          )
        );
      }
    } catch {
      // Tác vụ đã bị xóa hoặc DB không ghi được; đã có nhật ký ở trên.
    }
  }

  /**
   * Chờ rồi đưa tác vụ đang 'retrying' về 'pending'. Khác với setTimeout thuần:
   * - thời gian chờ bị ngắt ngay khi tác vụ bị hủy hoặc ứng dụng đóng (trước đây
   *   việc đóng ứng dụng/xóa tác vụ có thể phải chờ tới ~75 giây);
   * - nếu người dùng đã tạm dừng tác vụ trong lúc chờ thì giữ nguyên trạng thái tạm
   *   dừng thay vì tự ý chạy lại;
   * - nếu bị hủy trong lúc chờ thì đánh dấu 'cancelled' thay vì để 'retrying' vĩnh viễn.
   */
  private async requeueAfterDelay(
    jobId: string,
    signal: AbortSignal,
    delayMs: number,
    patch: { errorCode?: string | null; errorMessage?: string | null },
    inputPatch: Record<string, unknown>
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const current = this.repo.get(jobId);
    if (!current) return;
    if (signal.aborted) {
      // Đóng ứng dụng kiểu "giữ lại" đã đặt 'interrupted' từ trước; chỉ xử lý khi còn 'retrying'.
      if (current.status === 'retrying') {
        this.emitProgress(
          this.repo.update(jobId, {
            status: 'cancelled',
            errorCode: 'PROCESS_CANCELLED',
            errorMessage: 'Tác vụ đã bị hủy.',
            finishedAt: new Date().toISOString()
          })
        );
      }
      return;
    }
    // Nếu người dùng bấm Tiếp tục ngay trong lúc chờ, resumeActiveJobState có thể đã đặt
    // một trạng thái "đang chạy" dù chưa có tiến trình nào. Đưa về 'retrying' để hợp lệ hóa.
    if (RUNNING_STATUSES.has(current.status)) {
      this.repo.update(jobId, { status: 'retrying' });
    } else if (current.status !== 'retrying') {
      return;
    }
    this.repo.update(jobId, { status: 'pending', ...patch }, inputPatch);
  }

  private syncProjectStatus(projectId: string): void {
    const jobs = this.repo.list(projectId);
    if (!jobs.length) return;
    if (
      jobs.some((job) =>
        [
          'analyzing',
          'downloading',
          'verifying',
          'normalizing',
          'processing',
          'merging',
          'retrying',
          'pending'
        ].includes(job.status)
      )
    ) {
      this.projects.setStatus(projectId, 'active');
      return;
    }
    if (jobs.some((job) => job.status === 'paused' || job.status === 'interrupted')) {
      this.projects.setStatus(projectId, 'paused');
      return;
    }
    if (jobs.some((job) => job.status === 'failed')) {
      this.projects.setStatus(projectId, 'error');
      void this.cleanupProjectTemporaryArtifacts(projectId, true);
      return;
    }
    if (jobs.every((job) => ['completed', 'skipped', 'cancelled'].includes(job.status))) {
      const cancelled = jobs.some((job) => job.status === 'cancelled');
      this.projects.setStatus(projectId, cancelled ? 'paused' : 'completed');
      void this.cleanupProjectTemporaryArtifacts(projectId, cancelled);
    }
  }

  private async cleanupProjectTemporaryArtifacts(
    projectId: string,
    preserveTrackedClips = false
  ): Promise<void> {
    if (this.cleanupInProgress.has(projectId)) return;
    this.cleanupInProgress.add(projectId);
    try {
      // 1.7.6 việc D: đọc dự án TRONG try — người gọi không chờ (`void`), CSDL vừa đóng lúc tắt app thì lỗi ở đây trước đây
      // thành unhandled rejection.
      const project = this.projects.get(projectId);
      if (!project) return;
      const items = this.items.list(projectId);
      const trackedClips = items
        .map((item) => item.clipFile)
        .filter((path): path is string => typeof path === 'string' && path.length > 0);
      // Không bao giờ đụng thư mục người dùng đã chọn hay tệp thành phẩm/nguồn (Đợt 2, 2026-10-02).
      const protection = buildCleanupProtection({
        projects: this.projects.list(true),
        settings: this.settings.get(),
        jobs: this.repo.list(),
        sourceFiles: this.sources.listSourceFiles()
      });
      const reports = await Promise.all([
        cleanupTemporaryArtifacts(project.tempFolder, trackedClips, preserveTrackedClips, protection),
        // Mục 5 (2026-10-02): thư mục cách ly cũ không còn bị dọn — người dùng tự xử lý.
        cleanupTemporaryArtifacts(join(project.outputFolder, '_normalized'), [], false, protection)
      ]);
      const report = reports.reduce(
        (total, current) => ({
          removedFiles: total.removedFiles + current.removedFiles,
          removedDirectories: total.removedDirectories + current.removedDirectories,
          skippedUnsafePaths: total.skippedUnsafePaths + current.skippedUnsafePaths
        }),
        { removedFiles: 0, removedDirectories: 0, skippedUnsafePaths: 0 }
      );
      // 2026-10-24: tệp tạm của lượt tải (thư mục _dl của danh sách) và bản đệm của quy trình ghép.
      const extra = await this.cleanupProjectDownloadTemp(project, protection);
      report.removedFiles += extra.files;
      report.removedDirectories += extra.folders;
      if (!preserveTrackedClips) {
        for (const item of items) {
          if (item.clipFile) this.items.setClipFile(item.id, null);
        }
        if (this.settings.get()?.postMergeSourceCleanupMode === 'auto_trash') {
          const projectJobs = this.repo.list(projectId);
          const mergeDone = projectJobs
            .filter((j) => j.type === 'merge')
            .at(-1);
          if (
            mergeDone &&
            (mergeDone.status === 'completed' || mergeDone.status === 'skipped') &&
            mergeDone.input.timelineOnly !== true
          ) {
            const autoResult = await executePostMergeSourceCleanup(projectId, {
              projects: this.projects,
              items: this.items,
              sources: this.sources,
              queue: this.repo,
              settings: () => this.settings.get()
            });
            if (autoResult.trashedCount > 0) {
              this.logger.info(
                'cleanup',
                'POST_MERGE_AUTO_TRASHED',
                `Tự động chuyển ${autoResult.trashedCount} video nguồn của danh sách "${project.name}" vào Thùng rác (giữ lại ${autoResult.keptItems.length} tệp).`,
                {
                  projectId,
                  metadata: {
                    trashedCount: autoResult.trashedCount,
                    trashedBytes: autoResult.trashedBytes,
                    keptCount: autoResult.keptItems.length
                  }
                }
              );
            } else if (autoResult.blockedReason && autoResult.blockedReason.includes('Thùng rác')) {
              this.logger.warn('cleanup', 'POST_MERGE_AUTO_TRASH_BLOCKED', autoResult.blockedReason, { projectId });
              if (this.window && !this.window.isDestroyed()) {
                const notice: AttentionNotice = {
                  id: `post-merge-trash-${projectId}`,
                  severity: 'warning',
                  title: 'Chưa thể tự dọn video nguồn vào Thùng rác',
                  message: autoResult.blockedReason,
                  projectId,
                  sticky: false
                };
                this.window.webContents.send(IPC.events.attention, notice);
              }
            }
          }
        }
      }
      this.logger.info(
        'cleanup',
        'TEMPORARY_ARTIFACTS_CLEANED',
        preserveTrackedClips
          ? `Đã dọn ${report.removedFiles} tệp và ${report.removedDirectories} thư mục lỗi/tạm; các đoạn cắt hợp lệ được giữ để người dùng thử lại nhanh.`
          : `Đã tự dọn ${report.removedFiles} tệp và ${report.removedDirectories} thư mục tạm sau khi quy trình dừng hoặc hoàn tất.`,
        {
          projectId,
          metadata: { ...report }
        }
      );
    } catch (error) {
      this.logger.warn(
        'cleanup',
        'TEMPORARY_ARTIFACTS_CLEANUP_WARNING',
        `Không thể dọn hết tệp tạm; thành phẩm vẫn an toàn. ${error instanceof Error ? error.message : String(error)}`,
        { projectId }
      );
    } finally {
      this.cleanupInProgress.delete(projectId);
    }
  }

  /** Danh sách còn tác vụ chưa kết thúc (chờ, đang chạy, thử lại, tạm dừng, gián đoạn) — phần đã tải còn cần để tải tiếp. */
  private projectHasOpenJobs(projectId: string): boolean {
    return this.repo.list(projectId).some((job) => !TERMINAL_JOB_STATUSES.has(job.status));
  }

  /**
   * 1.7.6 V3: tác vụ tải còn cần giữ tệp tạm .part trong _dl — hoặc chưa kết thúc, hoặc vừa lỗi do lỗi thử lại được
   * (recoverableExternalFailure === true, đúng cùng điều kiện với thông báo queue-manager.ts:2366 hứa giữ .part).
   */
  private jobKeepsDownloadTemp(job: QueueJob): boolean {
    if (!TERMINAL_JOB_STATUSES.has(job.status)) return true;
    return job.type === 'download' && job.status === 'failed' && job.input.recoverableExternalFailure === true;
  }

  private projectHasResumableDownloadTemp(projectId: string): boolean {
    return this.repo.list(projectId).some((job) => this.jobKeepsDownloadTemp(job));
  }

  private downloadTempProtection(): DownloadTempProtection {
    return buildCleanupProtection({
      projects: this.projects.list(true),
      settings: this.settings.get(),
      jobs: this.repo.list(),
      sourceFiles: this.sources.listSourceFiles()
    });
  }

  private async removeJobDownloadTempFiles(job: QueueJob): Promise<number> {
    if (job.type !== 'download' || !job.projectId) return 0;
    let project: Project | null;
    let source: MediaSource | null;
    try {
      project = this.projects.get(job.projectId);
      source = job.sourceId ? this.sources.get(job.sourceId) : null;
    } catch {
      return 0;
    }
    if (!project?.tempFolder || !source) return 0;
    let linkTag: string;
    try {
      linkTag = downloadLinkTag(source.normalizedUrl || source.originalUrl);
    } catch {
      return 0;
    }
    const settings = this.settings.get();
    const protection: DownloadTempProtection = {
      protectedFolders: [
        settings.defaultSourceFolder,
        settings.defaultTempFolder,
        settings.defaultOutputFolder,
        ...this.projects.list(true).flatMap((item) => [item.sourceFolder, item.tempFolder, item.outputFolder])
      ].filter((folder): folder is string => typeof folder === 'string' && folder.trim().length > 0),
      protectedFiles: []
    };
    return removeVideoDownloadTemp(downloadWorkFolder(project.tempFolder, project.id), linkTag, protection);
  }

  private async cleanupClearedProjectDownloadTemp(projectId: string): Promise<void> {
    if (this.projectHasResumableDownloadTemp(projectId)) return;
    let project: Project | null;
    try {
      project = this.projects.get(projectId);
    } catch {
      return;
    }
    if (!project?.tempFolder) return;
    await removeDownloadWorkFolder(
      downloadWorkFolder(project.tempFolder, project.id),
      this.downloadTempProtection()
    ).catch(() => 0);
  }

  /**
   * 2026-10-24 / 1.7.6 V3: một video tải xong, bị huỷ, hoặc lỗi KHÔNG thử lại được → xoá tệp tạm (.part, mảnh, luồng riêng…)
   * của riêng video đó trong thư mục _dl của danh sách. Đang chờ thử lại / tạm dừng / gián đoạn HOẶC lỗi do lỗi thử lại được
   * (recoverableExternalFailure) thì GIỮ để bấm Thử lại tải tiếp từ .part (quá 14 ngày không đụng tới mới tự dọn).
   */
  private async cleanupVideoDownloadTemp(jobId: string): Promise<void> {
    let job: QueueJob | null;
    try {
      job = this.repo.get(jobId);
      if (!job || job.type !== 'download' || !job.projectId || this.jobKeepsDownloadTemp(job)) return;
    } catch {
      // Chạy nền sau khi tác vụ kết thúc: CSDL có thể vừa đóng (tắt app). Dọn tệp tạm chỉ là việc phụ — lần quét sau sẽ dọn.
      return;
    }
    try {
      const removed = await this.removeJobDownloadTempFiles(job);
      if (removed > 0) {
        this.logger.info(
          'cleanup',
          'DOWNLOAD_TEMP_CLEANED',
          `Đã xoá ${removed} tệp tạm của video ${job.status === 'completed' || job.status === 'skipped' ? 'đã tải xong' : job.status === 'failed' ? 'tải lỗi' : 'đã huỷ'}.`,
          { jobId: job.id, projectId: job.projectId, metadata: { removed, status: job.status } }
        );
      }
    } catch (error) {
      this.logger.warn('cleanup', 'DOWNLOAD_TEMP_CLEANUP_WARNING', error instanceof Error ? error.message : String(error), {
        jobId: job.id,
        projectId: job.projectId
      });
    }
  }

  /**
   * Danh sách không còn tác vụ nào cần giữ .part → xoá cả thư mục _dl\<mã danh sách>. Bản đệm ghép (_normalized-cache,
   * _remux-cache) nằm chung thư mục tạm có thể dùng chung với danh sách khác → chỉ xoá khi MỌI danh sách dùng thư mục tạm này
   * đều đã kết thúc và không có quy trình lỗi nào đang chờ thử lại (lỗi thì giữ để ghép lại nhanh; lượt quét định kỳ dọn sau).
   */
  private async cleanupProjectDownloadTemp(
    project: { id: string; tempFolder: string },
    protection: DownloadTempProtection
  ): Promise<{ files: number; folders: number }> {
    if (this.projectHasOpenJobs(project.id)) return { files: 0, folders: 0 };
    const files = this.projectHasResumableDownloadTemp(project.id)
      ? 0
      : await removeDownloadWorkFolder(downloadWorkFolder(project.tempFolder, project.id), protection);
    let folders = files > 0 ? 1 : 0;
    const sameTemp = this.projects
      .list(true)
      .filter((item) => item.tempFolder && item.tempFolder.toLowerCase() === project.tempFolder.toLowerCase());
    const cachesStillUseful = sameTemp.some((item) =>
      this.repo
        .list(item.id)
        .some((job) => !TERMINAL_JOB_STATUSES.has(job.status) || job.status === 'failed' || job.status === 'cancelled')
    );
    if (!cachesStillUseful) folders += await removeMergeCaches(project.tempFolder, protection);
    return { files, folders };
  }

  /**
   * 2026-10-24 / 1.7.6 V14: quét tệp tạm mồ côi khi mở app và mỗi 6 giờ — tệp còn sót khi app bị tắt đột ngột, mất điện,
   * hoặc của danh sách đã xoá. Giữ thư mục của danh sách còn tiếp tục được (trừ khi bị bỏ quên quá 14 ngày). Bản đệm ghép
   * của thư mục tạm không còn danh sách nào mở thì dọn luôn; còn quy trình lỗi hoặc vừa huỷ chờ ghép lại thì giữ tối đa 14 ngày.
   */
  public async sweepOrphanTemporaryFiles(now = Date.now()): Promise<void> {
    try {
      const projects = this.projects.list(true);
      const protection = this.downloadTempProtection();
      const openByWorkName = new Map<string, boolean>();
      const openByTemp = new Map<string, { open: boolean; keepMergeCache: boolean; tempFolder: string }>();
      for (const project of projects) {
        const jobs = this.repo.list(project.id);
        const open = jobs.some((job) => !TERMINAL_JOB_STATUSES.has(job.status));
        const resumableDownload = jobs.some((job) => this.jobKeepsDownloadTemp(job));
        const keepMergeCache = jobs.some((job) => job.status === 'failed' || job.status === 'cancelled');
        const workName = project.id.slice(0, 8).toLowerCase();
        openByWorkName.set(workName, (openByWorkName.get(workName) ?? false) || resumableDownload);
        if (!project.tempFolder?.trim()) continue;
        const key = project.tempFolder.toLowerCase();
        const current = openByTemp.get(key) ?? { open: false, keepMergeCache: false, tempFolder: project.tempFolder };
        openByTemp.set(key, {
          open: current.open || open,
          keepMergeCache: current.keepMergeCache || keepMergeCache,
          tempFolder: current.tempFolder
        });
      }
      const settings = this.settings.get();
      const tempFolders = [...openByTemp.values()].map((item) => item.tempFolder);
      if (settings.defaultTempFolder?.trim()) tempFolders.push(settings.defaultTempFolder);
      const report = await sweepDownloadTemp({ tempFolders, resumableByWorkName: openByWorkName, protection, now });
      let caches = 0;
      for (const item of openByTemp.values()) {
        if (item.open) continue;
        if (item.keepMergeCache && !(await mergeCachesIdle(item.tempFolder, now))) continue;
        caches += await removeMergeCaches(item.tempFolder, protection);
      }
      if (report.removedFolders + report.removedFiles + caches > 0) {
        this.logger.info(
          'cleanup',
          'ORPHAN_TEMP_SWEPT',
          `Đã tự dọn tệp tạm còn sót: ${report.removedFiles} tệp trong ${report.removedFolders} thư mục tải dở, ${caches} thư mục bản đệm ghép.`,
          { metadata: { ...report, mergeCaches: caches } }
        );
      }
    } catch (error) {
      this.logger.warn('cleanup', 'ORPHAN_TEMP_SWEEP_WARNING', error instanceof Error ? error.message : String(error));
    }
  }

  private updateProgress(
    jobId: string,
    progress: number,
    speed: string | null = null,
    etaSeconds: number | null = null,
    status?: QueueJob['status'],
    force = false,
    details?: Record<string, unknown>
  ): void {
    const current = this.repo.get(jobId);
    if (!current) return;
    // #15: chặn tick progress đến trễ ghi đè trạng thái paused/interrupted hoặc terminal.
    if (current.status === 'paused' || current.status === 'interrupted' || TERMINAL_STATUSES.has(current.status)) {
      return;
    }
    const safeProgress = sanitizeProgress(progress, current.progress);
    const safeEtaSeconds = sanitizeNullableSeconds(etaSeconds, current.etaSeconds);
    const nextStatus = status ?? current.status;
    const previous = this.progressUpdates.get(jobId);
    const now = Date.now();
    const refreshMs = Math.max(120, Math.min(2_000, this.settings.get().progressRefreshMs));
    const stage = typeof details?.progressStage === 'string' ? details.progressStage : undefined;
    if (
      !force &&
      safeProgress < 100 &&
      previous?.status === nextStatus &&
      previous.stage === stage &&
      now - previous.at < refreshMs
    ) {
      return;
    }
    this.progressUpdates.set(jobId, {
      at: now,
      status: nextStatus,
      ...(stage ? { stage } : {})
    });
    const inputDetails = {
      ...(details ?? {}),
      progressPhases: progressPhases(current, nextStatus, stage, safeProgress)
    };
    const next = this.repo.update(
      jobId,
      {
        progress: safeProgress,
        speed,
        etaSeconds: safeEtaSeconds,
        ...(status ? { status } : {})
      },
      inputDetails
    );
    this.emitProgress(next);
  }

  private updateDownloadProgress(jobId: string, progress: DownloadProgress): void {
    // Đề xuất A: tốc độ thật từng video (trước bước lọc bớt cập nhật giao diện) cho bộ tự tận dụng phần trống.
    if (progress.stage === undefined || progress.stage === 'downloading') {
      this.downloadSpeeds.set(jobId, { bytesPerSecond: parseSpeedBytesPerSecond(progress.speed), at: Date.now() });
    }
    const current = this.repo.get(jobId);
    const displayNameChanged = Boolean(
      progress.displayName && current?.input.displayName !== progress.displayName
    );
    if (displayNameChanged && progress.displayName) {
      this.repo.updateInput(jobId, { displayName: progress.displayName });
    }
    const status =
      progress.stage === 'analyzing'
        ? 'analyzing'
        : progress.stage === 'verifying'
          ? 'verifying'
          : progress.stage === 'processing'
            ? 'processing'
            : 'downloading';
    this.updateProgress(
      jobId,
      progress.percent,
      progress.speed,
      progress.etaSeconds,
      status,
      displayNameChanged,
      {
        progressStage:
          progress.stageLabel ??
          (progress.stage === 'analyzing'
            ? 'Đang phân tích nguồn'
            : progress.stage === 'downloading'
              ? 'Đang tải video'
              : progress.stage === 'verifying'
                ? 'Đang kiểm tra tệp'
                : progress.stage === 'processing'
                  ? 'Đang xử lý video'
                  : ''),
        ...(progress.elapsedSeconds !== undefined ? { progressElapsedSeconds: progress.elapsedSeconds } : {})
      }
    );
  }
  private driveKeyOf(folder: string | null | undefined): string | null {
    if (!folder?.trim()) return null;
    const letter = driveLetterOf(folder);
    if (letter) return letter.toUpperCase();
    const root = parse(resolve(folder)).root.trim().toLowerCase();
    return root || null;
  }

  private projectDriveKeys(projectId: string): Set<string> {
    const project = this.projects.get(projectId);
    const drives = new Set<string>();
    if (!project) return drives;
    for (const folder of [project.sourceFolder, project.tempFolder, project.outputFolder]) {
      const key = this.driveKeyOf(folder);
      if (key) drives.add(key);
    }
    return drives;
  }

  private async pauseProjectForBlockingError(job: QueueJob, code: string, message: string): Promise<void> {
    if (!job.projectId) return;

    const targetProjectIds = new Set<string>([job.projectId]);
    // V11: khi phát hiện DISK_FULL trên một ổ đĩa, dừng toàn bộ các dự án khác đang ghi vào cùng ổ đĩa đó.
    if (code === 'DISK_FULL') {
      const affectedDrives = new Set<string>();
      for (const folder of this.diskFoldersForJob(job)) {
        const key = this.driveKeyOf(folder);
        if (key) affectedDrives.add(key);
      }
      if (affectedDrives.size === 0) {
        for (const key of this.projectDriveKeys(job.projectId)) affectedDrives.add(key);
      }
      if (affectedDrives.size > 0) {
        const candidateProjects = new Set<string>();
        for (const active of this.active.values()) {
          if (active.job.projectId) candidateProjects.add(active.job.projectId);
        }
        for (const unfinished of this.repo.listUnfinished()) {
          if (unfinished.projectId) candidateProjects.add(unfinished.projectId);
        }
        for (const candidateId of candidateProjects) {
          if (targetProjectIds.has(candidateId)) continue;
          const candidateDrives = this.projectDriveKeys(candidateId);
          for (const drive of candidateDrives) {
            if (affectedDrives.has(drive)) {
              targetProjectIds.add(candidateId);
              break;
            }
          }
        }
      }
    }

    for (const active of this.active.values()) {
      if (active.job.id === job.id || !active.job.projectId || !targetProjectIds.has(active.job.projectId)) continue;
      try {
        await this.processes.pauseByJob(active.job.id);
        const current = this.repo.get(active.job.id);
        if (current && !TERMINAL_STATUSES.has(current.status)) {
          this.repo.update(
            active.job.id,
            {
              status: 'paused',
              errorCode: code,
              errorMessage: message,
              speed: null,
              etaSeconds: null
            },
            this.pauseResumeInput(current)
          );
          this.releaseEncodeSlotForPause(active.job.id);
        }
      } catch (error) {
        const current = this.repo.get(active.job.id);
        if (current && !TERMINAL_STATUSES.has(current.status)) {
          // Với lỗi chặn như hết dung lượng/quyền ghi, tiếp tục ghi file nguy hiểm
          // hơn hủy tác vụ. Abort để executor kết thúc và reconcile cancelled.
          active.controller.abort();
          this.logger.error(
            'queue',
            'BACKGROUND_PAUSE_FAILED_ABORTED',
            `Không thể xác nhận tạm dừng nên Tubmedia đã hủy tác vụ để bảo vệ dữ liệu: ${error instanceof Error ? error.message : String(error)}`,
            {
              jobId: active.job.id,
              ...(active.job.projectId ? { projectId: active.job.projectId } : {})
            }
          );
        }
      }
    }

    for (const projectId of targetProjectIds) {
      for (const queued of this.repo.list(projectId)) {
        if (queued.id === job.id) continue;
        if (queued.status === 'pending' || queued.status === 'retrying') {
          this.repo.update(
            queued.id,
            {
              status: 'paused',
              errorCode: code,
              errorMessage: message,
              speed: null,
              etaSeconds: null
            },
            this.pauseResumeInput(queued)
          );
        }
      }
      this.projects.setStatus(projectId, 'paused');
    }
  }

  /**
   * BUG #1 (1.8.2): Ngay khi job đầu tiên xác nhận COOKIES_EXPIRED cho một nền tảng, ngắt mạch ngay
   * toàn bộ các job tải đang chờ cùng nền tảng sang paused để không bắn hàng chục request bằng cookie hỏng.
   */
  private tripCookieExpiredCircuit(
    triggerJob: QueueJob,
    platform: string,
    message: string,
    fingerprint: CookieFingerprint | null
  ): number {
    let pausedCount = 0;
    const touchedProjects = new Set<string>();
    for (const candidate of this.repo.listUnfinished()) {
      if (candidate.id === triggerJob.id || candidate.type !== 'download') continue;
      if (candidate.status !== 'pending' && candidate.status !== 'retrying') continue;
      if (this.active.has(candidate.id)) continue;
      if (this.downloadPlatformOf(candidate) !== platform) continue;
      const paused = this.repo.update(
        candidate.id,
        {
          status: 'paused',
          errorCode: 'COOKIES_EXPIRED',
          errorMessage: message,
          finishedAt: null,
          speed: null,
          etaSeconds: null
        },
        this.pauseResumeInput(candidate, {
          cookieFailureConfirmed: true,
          cookieRetryRequested: true,
          cookieBlockedFingerprint: fingerprint
        })
      );
      this.emitProgress(paused);
      pausedCount += 1;
      if (candidate.projectId) touchedProjects.add(candidate.projectId);
    }
    for (const projectId of touchedProjects) {
      this.syncProjectStatus(projectId);
    }
    if (pausedCount > 0) {
      this.logger.warn(
        'queue',
        'COOKIE_CIRCUIT_TRIPPED',
        `Đã ngắt mạch tạm dừng ngay ${pausedCount} video ${rateLimitPlatformLabel(platform)} đang chờ để tránh gửi thêm yêu cầu bằng cookies đã hết hạn.`,
        {
          jobId: triggerJob.id,
          ...(triggerJob.projectId ? { projectId: triggerJob.projectId } : {}),
          metadata: { platform, pausedPendingJobs: pausedCount }
        }
      );
    }
    return pausedCount;
  }

  /**
   * BUG #2A (1.8.2): Khi nền tảng hết số vòng tự thử SOURCE_RATE_LIMITED (stopped),
   * tạm dừng mọi job tải đang pending của nền tảng đó ở các dự án khác thay vì để kẹt pending vĩnh viễn.
   */
  private pausePendingJobsForStoppedPlatform(platform: string, triggerJobId: string, message: string): void {
    const touchedProjects = new Set<string>();
    for (const candidate of this.repo.listUnfinished()) {
      if (candidate.id === triggerJobId || candidate.type !== 'download') continue;
      if (candidate.status !== 'pending' && candidate.status !== 'retrying') continue;
      if (this.active.has(candidate.id)) continue;
      if (this.downloadPlatformOf(candidate) !== platform) continue;
      const paused = this.repo.update(
        candidate.id,
        {
          status: 'paused',
          errorCode: 'SOURCE_RATE_LIMITED',
          errorMessage: message,
          finishedAt: null,
          speed: null,
          etaSeconds: null
        },
        this.pauseResumeInput(candidate)
      );
      this.emitProgress(paused);
      if (candidate.projectId) touchedProjects.add(candidate.projectId);
    }
    for (const projectId of touchedProjects) {
      this.syncProjectStatus(projectId);
    }
  }

  private async openCircuitAfterRepeatedFailure(job: QueueJob, message: string): Promise<boolean> {
    if (!job.projectId) return false;
    const now = Date.now();
    const windowMs = 2 * 60 * 1000;
    const recent = (this.repeatedFailures.get(job.projectId) ?? []).filter(
      (timestamp) => now - timestamp <= windowMs
    );
    recent.push(now);
    this.repeatedFailures.set(job.projectId, recent);
    if (recent.length < 3) return false;

    const circuitMessage =
      `Ba video liên tiếp không thể tải do mạng hoặc máy chủ phân phối sau khi đã tự thử lại. Danh sách được tạm dừng để tránh tạo hàng loạt lỗi. ` +
      `Kiểm tra mạng, máy chủ trung gian, cookies hoặc trạng thái nền tảng rồi nhấn Tiếp tục. Lỗi gần nhất: ${message}`;
    await this.pauseProjectForBlockingError(job, 'NETWORK_CIRCUIT_OPEN', circuitMessage);
    this.notifyBlockingError('NETWORK_CIRCUIT_OPEN', circuitMessage, job);
    this.logger.warn('queue', 'NETWORK_CIRCUIT_OPEN', circuitMessage, {
      projectId: job.projectId,
      jobId: job.id,
      metadata: { failuresInWindow: recent.length, windowMs }
    });
    return true;
  }

  /**
   * `includeCookies`: chỉ khi NGƯỜI DÙNG chủ động cho chạy lại (Tiếp tục / Thử lại / lưu cookies) — thông báo cookies là MỘT cho
   * cả app (2026-11-05), không xoá khi app tự chạy lại hay khi bắt đầu danh sách mới.
   */
  private clearBlockingNoticeKeys(projectId?: string | null, includeCookies = false): void {
    if (includeCookies) this.cookieNoticeIdentity = null;
    if (!projectId) return;
    for (const key of this.blockingNoticeKeys) {
      if (key.startsWith(`${projectId}:`)) this.blockingNoticeKeys.delete(key);
    }
  }

  private notifyBlockingError(
    code: string,
    message: string,
    job?: QueueJob,
    cookies?: CookieFingerprint | null,
    cookiesRotated = false
  ): void {
    // 2026-11-05 (người dùng báo "cứ có link nào cần cookies nó lại spam thông báo"): trước đây chặn trùng theo (danh sách, mã)
    // — 3 mã cookie × mỗi danh sách, mỗi lần đều kéo cửa sổ lên. Giờ: MỘT thông báo cookies cho cả app, chỉ báo lại khi cookies
    // người dùng cấu hình đổi (lưu mới / đổi trình duyệt — không tính yt-dlp tự ghi lại tệp) hoặc người dùng chủ động chạy lại.
    if (isCookieBlockingCode(code)) {
      const identity = cookieNoticeIdentityOf(cookies ?? null);
      if (this.cookieNoticeIdentity === identity) return;
      this.cookieNoticeIdentity = identity;
    } else {
      const scope = job?.projectId ?? job?.id ?? 'global';
      const noticeKey = `${scope}:${code}`;
      if (this.blockingNoticeKeys.has(noticeKey)) return;
      this.blockingNoticeKeys.add(noticeKey);
    }
    const scope = job?.projectId ?? job?.id ?? 'global';
    // 1.7.6 việc B: yt-dlp nói rõ cookie bị trình duyệt xoay → nói đúng lý do + cách xuất từ cửa sổ ẩn danh.
    const rotated = code === 'COOKIES_EXPIRED' && cookiesRotated;
    const title = rotated
      ? COOKIE_ROTATED_TITLE
      : code === 'COOKIES_EXPIRED'
        ? 'Cookies đã hết hạn hoặc không còn hợp lệ'
        : code === 'AUTHENTICATION_REQUIRED' || code === 'BROWSER_COOKIE_DATABASE_LOCKED'
          ? 'Cần xác thực để tiếp tục tải'
          : code === 'DISK_FULL'
            ? 'Ổ đĩa không đủ dung lượng'
            : code === 'PERMISSION_DENIED'
              ? 'Không truy cập được thư mục'
              : code === 'SOURCE_RATE_LIMITED'
                ? 'Nguồn đang giới hạn yêu cầu'
                : code === 'NETWORK_CIRCUIT_OPEN'
                  ? 'Danh sách đã tạm dừng vì mạng không ổn định'
                  : 'Công cụ tải video chưa sẵn sàng';
    const steps = rotated
      ? [...COOKIE_INCOGNITO_EXPORT_STEPS]
      : code === 'COOKIES_EXPIRED'
        ? [
            'Đăng nhập lại vào tài khoản có quyền xem video.',
            'Xuất hoặc dán cookies mới trong đúng danh sách.',
            'Sau khi lưu, ứng dụng tự tiếp tục các video đang bị chặn.'
          ]
        : code === 'AUTHENTICATION_REQUIRED' || code === 'BROWSER_COOKIE_DATABASE_LOCKED'
          ? [
              'Mở mục Cookies trong chính danh sách này.',
              'Chọn trình duyệt, dán cookies hoặc chọn tệp cookies.txt.',
              'Sau khi lưu, video bị chặn sẽ tự quay lại hàng đợi.'
            ]
          : code === 'DISK_FULL'
            ? ['Giải phóng dung lượng hoặc đổi thư mục lưu.', 'Nhấn Tiếp tục sau khi đã sửa.']
            : code === 'PERMISSION_DENIED'
              ? ['Chọn thư mục khác có quyền ghi.', 'Không chạy ứng dụng bằng thư mục bị Windows bảo vệ.']
              : code === 'SOURCE_RATE_LIMITED'
                ? [
                    'Không nhấn thử lại liên tục; hãy chờ để nền tảng gỡ giới hạn.',
                    'Mở video trong trình duyệt bình thường và hoàn tất xác minh nếu được yêu cầu.',
                    'Nếu phiên đăng nhập thay đổi, cập nhật cookies trong chính danh sách rồi nhấn Tiếp tục.'
                  ]
                : code === 'NETWORK_CIRCUIT_OPEN'
                  ? [
                      'Kiểm tra mạng, máy chủ trung gian hoặc cookies.',
                      'Nhấn Tiếp tục để thử lại đúng danh sách.'
                    ]
                  : ['Mở mục Công cụ.', 'Chọn Kiểm tra lại hoặc Sửa chữa tất cả.'];
    const notice: AttentionNotice = {
      id: `blocking-${scope}-${code}`,
      // Mức lấy từ bảng mức theo mã lỗi (notice-tone.ts): hết dung lượng và không có quyền ghi là LỖI
      // (không tự tắt), giới hạn tốc độ / mạng không ổn định / cần đăng nhập là CẢNH BÁO cần hành động.
      severity: toneForErrorCode(code),
      title,
      message,
      code,
      steps,
      sticky: true,
      ...(job?.projectId ? { projectId: job.projectId } : {}),
      ...(job && code !== 'NETWORK_CIRCUIT_OPEN' ? { jobId: job.id } : {})
    };
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC.events.attention, notice);
      if (!this.window.isVisible()) this.window.show();
      if (this.window.isMinimized()) this.window.restore();
      this.window.flashFrame(true);
      this.window.focus();
    }
  }
  private notifyJobFailure(
    code: string,
    message: string,
    job: QueueJob,
    recoverableExternalFailure = false,
    details?: Record<string, unknown>
  ): void {
    if (!this.window || this.window.isDestroyed()) return;
    const scope = job.projectId ?? job.id;
    // 2026-10-27: nêu nguyên nhân ngay trong thông báo (có tên nền tảng gốc), không bắt mở Nhật ký.
    const platform = job.type === 'download' ? this.downloadPlatformOf(job) : null;
    const reason = failureReasonLabel({
      code,
      subtype: typeof details?.failureSubtype === 'string' ? details.failureSubtype : null,
      technicalSummary: typeof details?.technicalSummary === 'string' ? details.technicalSummary : null,
      platformLabel: platform ? rateLimitPlatformLabel(platform) : null,
      jobType: job.type,
      message
    });
    const notice: AttentionNotice = {
      reason,
      id: `job-failure-${scope}-${code}`,
      severity: recoverableExternalFailure ? 'warning' : 'error',
      title:
        recoverableExternalFailure && job.type === 'download'
          ? 'Video chưa tải được sau nhiều lần thử'
          : job.type === 'merge'
            ? 'Ghép video gặp sự cố'
            : job.type === 'download'
              ? 'Không thể tải video'
              : `Tác vụ ${JOB_TYPE_TEXT[job.type]} gặp sự cố`,
      message,
      code,
      steps: recoverableExternalFailure
        ? [
            'Không xóa tệp .part; Tubmedia sẽ dùng lại phần đã tải khi thử lại.',
            'Chờ mạng hoặc máy chủ nguồn ổn định rồi chọn Thử lại đúng video.',
            'Nếu nhiều video cùng lỗi, kiểm tra cookies/proxy rồi nhấn Tiếp tục cho danh sách.'
          ]
        : [
            'Xem đúng dòng tác vụ trong trang Tiến trình.',
            'Mở nhật ký riêng để xem chi tiết nếu lỗi lặp lại.',
            'Sửa nguyên nhân rồi chọn Thử lại đúng tác vụ.'
          ],
      sticky: false,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      jobId: job.id
    };
    this.window.webContents.send(IPC.events.attention, notice);
  }
  private async execute(job: QueueJob, profile: ResourceProfile, signal: AbortSignal): Promise<void> {
    // Đợt 1 mục 1 (2026-10-02): attempts chỉ đếm số lượt đã THẤT BẠI (tăng ở nhánh retrying/failed bên
    // dưới và ở handleExecutorCrash) — không tăng lúc bắt đầu. Nhờ vậy lượt chạy lại chỉ để gắn cookies,
    // lượt bị tạm dừng do đầy ổ/quyền ghi và lượt bị app tắt ngang không ăn mất lượt thử nào.
    // Số lượt đang chạy = attempts + 1 (dùng cho nhật ký và giao diện).
    const started = this.repo.update(job.id, {
      status: initialJobStatus(job.type),
      startedAt: new Date().toISOString(),
      errorCode: null,
      errorMessage: null
    });
    this.emitProgress(started);
    this.logger.info('queue', 'JOB_STARTED', `Bắt đầu tác vụ ${JOB_TYPE_TEXT[job.type]}.`, {
      jobId: job.id,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      metadata: { attempt: job.attempts + 1, maxAttempts: job.maxAttempts }
    });
    let completionStatus: QueueJob['status'] = 'completed';
    try {
      switch (job.type) {
        case 'download': {
          /* TUBMEDIA_R34_QUEUE_YOUTUBE_VALIDATION */
          const malformedYouTubeMessage = malformedYouTubeVideoUrlMessage(job.input.url);
          if (malformedYouTubeMessage) {
            throw new InvalidInputError(malformedYouTubeMessage);
          }
          const result = await this.downloader.run(
            job,
            profile,
            signal,
            (progress) => this.updateDownloadProgress(job.id, progress),
            this.downloadPacingContext(job)
          );
          completionStatus = result.skipped ? 'skipped' : 'completed';
          if (result.keptOldVersions?.length) this.notifyKeptOldVersions(job, result.keptOldVersions);
          if (result.audioIssue) this.logAudioIssue(job, result.audioIssue);
          const source = job.sourceId ? this.sources.get(job.sourceId) : null;
          this.repo.updateInput(job.id, {
            outputPath: result.outputPath,
            displayName: source?.title ?? job.input.displayName ?? job.input.url ?? 'Video đã tải',
            resultMessage: result.resultMessage,
            reusedExistingFile: result.skipped,
            audioIssue: result.audioIssue ?? null,
            audioMaxVolumeDb: result.audioMaxVolumeDb ?? null,
            qualityWarning: result.qualityWarning ?? null,
            cookieFailureConfirmed: false,
            cookieRetryRequested: false,
            resumeStatus: null,
            recoverableExternalFailure: false
          });
          if (this.rateLimits.hasAny()) {
            const platform = this.downloadPlatformOf(job);
            if (platform) this.rateLimits.recordSuccess(platform);
          }
          if (!result.skipped) {
            const platform = this.downloadPlatformOf(job);
            if (platform) this.recordPlatformCompletion(platform, Date.now());
          }
          break;
        }
        case 'clip':
          await this.runClip(job, profile, signal);
          break;
        case 'merge': {
          const outcome = await this.runMerge(job, profile, signal);
          // S3: đã đưa video nguồn bị thiếu đi tải lại — tác vụ ghép đang chờ lại, không hoàn tất.
          if (outcome === 'requeued') return;
          completionStatus = outcome ? 'skipped' : 'completed';
          break;
        }
        case 'analyze':
        case 'normalize':
        case 'verify':
          throw new ProcessingFailedError(
            `Loại tác vụ ${job.type} chưa có executor độc lập và không được phép hoàn tất giả.`
          );
      }
      const beforeDone = this.repo.get(job.id) ?? job;
      /* TUBMEDIA STABLE COMPLETION CONTRACT HOTFIX12R7 */
      const finalStage = completionStatus === 'skipped' ? 'Đã tải trước đó' : 'Đã hoàn tất';
      const synchronizedFinalStage =
        job.type === 'merge' && job.input.timelineOnly === true
          ? 'Timeline đã sẵn sàng'
          : job.type === 'merge' && beforeDone.input.mergeRecoveryMode === 'verified-final'
            ? 'Thành phẩm cũ hợp lệ · đã bỏ qua ghép'
            : job.type === 'merge' && beforeDone.input.mergeRecoveryMode === 'verified-checkpoint'
              ? 'Đã tiếp tục từ checkpoint hợp lệ'
              : finalStage;
      this.repo.updateInput(job.id, {
        progressStage: synchronizedFinalStage,
        progressPhases: progressPhases(beforeDone, completionStatus, synchronizedFinalStage, 100),
        progressElapsedSeconds:
          typeof beforeDone.input.progressElapsedSeconds === 'number'
            ? beforeDone.input.progressElapsedSeconds
            : undefined
      });
      const done = this.repo.update(job.id, {
        status: completionStatus,
        progress: 100,
        finishedAt: new Date().toISOString(),
        speed: null,
        etaSeconds: 0
      });
      if (job.type === 'download' && job.projectId) {
        this.repeatedFailures.delete(job.projectId);
      }
      this.emitProgress(done);
      this.logger.info(
        'queue',
        job.type === 'merge' && beforeDone.input.mergeRecoveryMode === 'verified-final'
          ? 'MERGE_REUSED_VERIFIED_OUTPUT'
          : job.type === 'merge' && beforeDone.input.mergeRecoveryMode === 'verified-checkpoint'
            ? 'MERGE_RESUMED_VERIFIED_CHECKPOINT'
            : completionStatus === 'skipped'
              ? 'JOB_SKIPPED_EXISTING'
              : 'JOB_COMPLETED',
        completionStatus === 'skipped'
          ? job.type === 'merge'
            ? synchronizedFinalStage
            : 'Video đã tải trước đó, đã kiểm tra hợp lệ và bỏ qua tải lại.'
          : `Hoàn tất tác vụ ${JOB_TYPE_TEXT[job.type]}.`,
        {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {})
        }
      );
    } catch (error) {
      if (signal.aborted) {
        const current = this.repo.get(job.id);
        if (current?.status === 'interrupted' || current?.status === 'paused') {
          this.emitProgress(current);
          return;
        }
        const cancelled = this.repo.update(job.id, {
          status: 'cancelled',
          errorCode: 'PROCESS_CANCELLED',
          errorMessage: 'Tác vụ đã bị hủy.',
          finishedAt: new Date().toISOString()
        });
        this.emitProgress(cancelled);
        return;
      }
      const appError = error as Partial<AppError>;
      const errnoCode = (error as NodeJS.ErrnoException | undefined)?.code;
      let message = error instanceof Error ? error.message : String(error);
      const code =
        appError.code ??
        (errnoCode === 'ENOSPC' || isDiskFullOutput(message) ? 'DISK_FULL' : 'UNHANDLED_ERROR');
      this.noteAdaptiveThrottle(job, code, appError.details);
      if (code === 'RETRY_WITH_CONFIGURED_COOKIES') {
        const retrying = this.repo.update(job.id, {
          status: 'retrying',
          errorCode: code,
          errorMessage: message,
          speed: null,
          etaSeconds: null
        });
        this.emitProgress(retrying);
        this.logger.info(
          'queue',
          'COOKIE_RETRY_SCHEDULED',
          'Video yêu cầu xác thực; sẽ thử lại kín đáo bằng cookies đã cấu hình.',
          {
            jobId: job.id,
            ...(job.projectId ? { projectId: job.projectId } : {})
          }
        );
        await this.requeueAfterDelay(
          job.id,
          signal,
          350,
          { errorCode: null, errorMessage: null },
          {
            resumeStatus: null,
            cookieFailureConfirmed: true,
            cookieRetryRequested: true,
            progressStage: 'Đang thử lại bằng cookies đã cấu hình'
          }
        );
        return;
      }
      if (
        code === 'AUTHENTICATION_REQUIRED' ||
        code === 'COOKIES_EXPIRED' ||
        code === 'BROWSER_COOKIE_DATABASE_LOCKED' ||
        code === 'TOOL_NOT_FOUND' ||
        code === 'TOOL_HEALTH_CHECK_FAILED' ||
        code === 'DISK_FULL' ||
        code === 'PERMISSION_DENIED' ||
        code === 'SOURCE_RATE_LIMITED'
      ) {
        if (job.type === 'download' && job.projectId) {
          this.repeatedFailures.delete(job.projectId);
        }
        if (code === 'SOURCE_RATE_LIMITED' && job.type === 'download') {
          const rateLimited = this.handleSourceRateLimited(job, message, appError.details);
          if (rateLimited.handled) return;
          message = rateLimited.message;
        }
        const cookieBlocking = isCookieBlockingCode(code);
        // Ghi lại cookies lúc bị chặn: chỉ khi cookies THẬT SỰ đổi so với lúc này mới tự chạy lại (mục 3).
        const cookieFingerprint = cookieBlocking ? await computeCookieFingerprint(this.settings.get(), this.cookieJar) : null;
        const pausedMessage =
          cookieFingerprint?.mode === 'browser' &&
          appError.details?.failureSubtype !== 'browser_cookie_dpapi' &&
          appError.details?.failureSubtype !== 'browser_cookie_not_found'
            ? `${message} Hãy đăng nhập lại tài khoản trên trình duyệt ${cookieFingerprint.browser}, rồi bấm Tiếp tục ở ` +
              'danh sách — Tubmedia không tự chạy lại vì không biết khi nào cookies của trình duyệt được làm mới.'
            : message;
        const paused = this.repo.update(
          job.id,
          {
            status: 'paused',
            attempts: job.attempts,
            errorCode: code,
            errorMessage: pausedMessage,
            finishedAt: null,
            speed: null,
            etaSeconds: null
          },
          this.pauseResumeInput(
            job,
            cookieBlocking
              ? {
                  cookieFailureConfirmed: true,
                  cookieRetryRequested: true,
                  cookieBlockedFingerprint: cookieFingerprint
                }
              : {}
          )
        );
        if (!cookieBlocking) {
          await this.pauseProjectForBlockingError(job, code, message);
        } else if (code === 'COOKIES_EXPIRED' && job.type === 'download') {
          const platform = this.downloadPlatformOf(job);
          if (platform) {
            this.expiredCookieCircuit.set(platform, {
              identity: cookieNoticeIdentityOf(cookieFingerprint),
              message: pausedMessage,
              fingerprint: cookieFingerprint,
              rotated: appError.details?.failureSubtype === 'cookies_invalid'
            });
            this.tripCookieExpiredCircuit(job, platform, pausedMessage, cookieFingerprint);
          }
        }
        this.emitProgress(paused);
        this.notifyBlockingError(
          code,
          pausedMessage,
          job,
          cookieFingerprint,
          appError.details?.failureSubtype === 'cookies_invalid'
        );
        this.logger.warn('queue', code, pausedMessage, {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {})
        });
        return;
      }
      if (code === 'SOURCE_REMOVED') {
        if (job.type === 'download' && job.projectId) {
          this.repeatedFailures.delete(job.projectId);
        }
        this.repo.updateInput(job.id, {
          progressStage: 'Video đã bị xóa khỏi YouTube',
          resultMessage: message,
          sourceRemoved: true,
          resumeStatus: null
        });
        const skipped = this.repo.update(job.id, {
          status: 'skipped',
          progress: 100,
          errorCode: null,
          errorMessage: null,
          finishedAt: new Date().toISOString(),
          speed: null,
          etaSeconds: 0
        });
        this.emitProgress(skipped);
        this.logger.warn('queue', 'JOB_SKIPPED_SOURCE_REMOVED', message, {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: {
            sourceRemoved: true,
            originalErrorCode: code
          }
        });

        if (job.projectId) {
          const projectJobs = this.repo.list(job.projectId);
          const projectJobById = new Map(projectJobs.map((entry) => [entry.id, entry] as const));
          const blocked = new Set<string>([job.id]);
          const isRemovedDependency = (depId: string): boolean => {
            if (blocked.has(depId)) return true;
            const dep = projectJobById.get(depId);
            return Boolean(
              dep &&
                dep.status === 'skipped' &&
                (dep.input.sourceRemoved === true || dep.input.sourceRemovedDependency === true)
            );
          };
          let discovered = true;

          while (discovered) {
            discovered = false;
            for (const dependent of projectJobs) {
              if (blocked.has(dependent.id)) continue;
              if (['completed', 'skipped', 'cancelled', 'failed'].includes(dependent.status)) continue;

              const dependsOn = Array.isArray(dependent.input.dependsOn)
                ? dependent.input.dependsOn.filter((value): value is string => typeof value === 'string')
                : [];

              if (!dependsOn.some((id) => blocked.has(id))) continue;

              // #12: Với tác vụ ghép, chỉ bỏ qua nếu TẤT CẢ video nguồn đều đã bị xóa;
              // nếu còn ít nhất 1 video hợp lệ thì giữ nguyên tác vụ ghép để ghép các mục còn lại.
              if (dependent.type === 'merge' && !dependsOn.every((id) => isRemovedDependency(id))) {
                continue;
              }

              this.repo.updateInput(dependent.id, {
                progressStage:
                  dependent.type === 'merge'
                    ? 'Bỏ qua ghép vì tất cả video nguồn đã bị xóa'
                    : 'Bỏ qua vì video nguồn đã bị xóa',
                resultMessage:
                  dependent.type === 'merge'
                    ? 'Không còn video nguồn hợp lệ nào để ghép vì các video nguồn đã bị xóa khỏi YouTube.'
                    : 'Không thể tiếp tục xử lý tác vụ này vì một video nguồn đã bị xóa khỏi YouTube.',
                sourceRemovedDependency: true,
                resumeStatus: null
              });
              const dependentSkipped = this.repo.update(dependent.id, {
                status: 'skipped',
                progress: 100,
                errorCode: null,
                errorMessage: null,
                finishedAt: new Date().toISOString(),
                speed: null,
                etaSeconds: 0
              });
              blocked.add(dependent.id);
              discovered = true;
              this.emitProgress(dependentSkipped);
              this.logger.warn(
                'queue',
                'JOB_SKIPPED_SOURCE_REMOVED_DEPENDENCY',
                dependent.type === 'merge'
                  ? 'Bỏ qua tác vụ ghép vì tất cả video nguồn đã bị xóa khỏi YouTube.'
                  : 'Bỏ qua tác vụ phụ thuộc vì video nguồn đã bị xóa khỏi YouTube.',
                {
                  jobId: dependent.id,
                  projectId: job.projectId,
                  metadata: { removedSourceJobId: job.id }
                }
              );
            }
          }
        }

        return;
      }

      const retryable = appError.retryable === true && job.attempts + 1 < job.maxAttempts;
      if (retryable) {
        const retrying = this.repo.update(job.id, {
          status: 'retrying',
          attempts: job.attempts + 1,
          errorCode: appError.code ?? 'RETRYABLE_ERROR',
          errorMessage: message
        });
        this.emitProgress(retrying);
        this.logger.info('queue', 'JOB_RETRY_SCHEDULED', `Tác vụ sẽ thử lại: ${message}`, {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: { nextAttempt: job.attempts + 2, maxAttempts: job.maxAttempts }
        });
        await this.requeueAfterDelay(job.id, signal, retryDelayMs(job.attempts + 1), {}, { resumeStatus: null });
      } else {
        const circuitEligible = isCircuitEligibleDownloadFailure(job.type, appError);
        const finalMessage = circuitEligible
          ? exhaustedDownloadFailureMessage(message, appError.details, job.attempts + 1)
          : message;
        const failed = this.repo.update(
          job.id,
          {
            status: 'failed',
            attempts: job.attempts + 1,
            errorCode: code,
            errorMessage: finalMessage,
            finishedAt: new Date().toISOString()
          },
          { recoverableExternalFailure: circuitEligible }
        );
        this.emitProgress(failed);
        this.logger.error('queue', 'JOB_FAILED', failed.errorMessage ?? 'Tác vụ thất bại.', {
          jobId: job.id,
          ...(job.projectId ? { projectId: job.projectId } : {}),
          metadata: {
            errorCode: code,
            errorName: error instanceof Error ? error.name : typeof error,
            details: appError.details ?? null,
            jobType: job.type,
            attempt: job.attempts + 1,
            maxAttempts: job.maxAttempts,
            input: job.input
          }
        });
        if (circuitEligible) {
          const circuitOpened = await this.openCircuitAfterRepeatedFailure(job, finalMessage);
          if (!circuitOpened) this.notifyJobFailure(code, finalMessage, job, true, appError.details);
        } else {
          if (job.type === 'download' && job.projectId) {
            this.repeatedFailures.delete(job.projectId);
          }
          this.notifyJobFailure(code, finalMessage, job, false, appError.details);
        }
      }
    } finally {
      // Lượt này kết thúc khi app vẫn sống (xong, lỗi, tạm dừng, hủy) → không phải tác vụ làm sập app:
      // đếm lại số lần gián đoạn đột ngột liên tiếp từ 0.
      if (startupInterruptionsOf(job) > 0 && this.repo.get(job.id)) {
        this.repo.updateInput(job.id, { startupInterruptions: 0 });
      }
    }
  }
  private async runClip(job: QueueJob, profile: ResourceProfile, signal: AbortSignal): Promise<void> {
    if (!job.itemId || !job.sourceId || !job.projectId) throw new Error('Tác vụ cắt đoạn thiếu dữ liệu.');
    const item = this.items.get(job.itemId);
    const source = this.sources.get(job.sourceId);
    const project = this.projects.get(job.projectId);
    if (!item || !source?.sourceFile || !project)
      throw new Error('Không tìm thấy mục video, nguồn hoặc dự án cho tác vụ cắt đoạn.');
    const path = await this.clips.create(
      job,
      item,
      source.sourceFile,
      project.tempFolder,
      profile,
      signal,
      (p) => this.updateProgress(job.id, p)
    );
    this.items.setClipFile(item.id, path);
  }
  /**
   * S3 (2026-10-10, lỗi ghép "Duy_12_10_2026"): trước khi ghép, mọi tệp nguồn (và tệp đã cắt) phải còn trên đĩa. Thiếu
   * tệp — vd. một danh sách khác từng dời tệp nguồn đi giữa chừng — thì tạo lại tác vụ tải (và cắt) cho đúng video đó rồi
   * cho tác vụ ghép quay về chờ, thay vì báo "ENOENT ... stat" thô và mất lượt ghép duy nhất. Tối đa
   * MAX_MISSING_SOURCE_REQUEUES lượt; quá thì dừng với lỗi tiếng Việt nêu đúng tên tệp và vị trí video.
   */
  private async requeueMissingMergeSources(
    job: QueueJob,
    projectId: string,
    items: ReturnType<ItemRepository['list']>,
    timelineOnly: boolean
  ): Promise<boolean> {
    const exists = (path: string | null | undefined): Promise<boolean> =>
      path ? stat(path).then((file) => file.isFile(), () => false) : Promise.resolve(false);
    const missing: Array<{ item: (typeof items)[number]; file: string | null; sourceMissing: boolean; needsClip: boolean }> = [];
    for (const item of items) {
      if (!item.sourceId) continue;
      const source = this.sources.get(item.sourceId);
      const needsClip =
        !timelineOnly &&
        (item.timestampStartSeconds !== null || item.timestampEndSeconds !== null || item.audioMode === 'mute');
      const sourceMissing = !(await exists(source?.sourceFile));
      if (sourceMissing || (needsClip && !(await exists(item.clipFile)))) {
        missing.push({ item, file: sourceMissing ? (source?.sourceFile ?? null) : item.clipFile, sourceMissing, needsClip });
      }
    }
    if (missing.length === 0) return false;
    const describe = (entry: (typeof missing)[number]): string =>
      `${entry.file ? `"${basename(entry.file)}"` : 'tệp nguồn'} (video vị trí ${entry.item.position})`;
    const requeues = typeof job.input.missingSourceRequeues === 'number' ? job.input.missingSourceRequeues : 0;
    if (requeues >= MAX_MISSING_SOURCE_REQUEUES) {
      const more = missing.length > 1 ? ` và ${missing.length - 1} video khác` : '';
      throw new ProcessingFailedError(
        `Không tìm thấy ${describe(missing[0]!)}${more} dù Tubmedia đã tự tải lại ${requeues} lần — tệp có thể đang bị ` +
          'chương trình khác dời hoặc xóa. Hãy kiểm tra thư mục nguồn rồi chọn Thử lại.'
      );
    }
    const downloadBySource = new Map<string, QueueJob>();
    const dependencies: string[] = [];
    for (const entry of missing) {
      const sourceId = entry.item.sourceId!;
      let download = downloadBySource.get(sourceId);
      if (entry.sourceMissing && !download) {
        const source = this.sources.get(sourceId);
        download = this.repo.create({
          projectId,
          type: 'download',
          sourceId,
          input: {
            url: entry.item.normalizedUrl,
            displayName: source?.title ?? entry.item.normalizedUrl ?? entry.item.originalText,
            workflow: 'download-merge'
          },
          priority: 100,
          maxAttempts: 3
        });
        downloadBySource.set(sourceId, download);
      }
      if (entry.needsClip) {
        const clip = this.repo.create({
          projectId,
          type: 'clip',
          sourceId,
          itemId: entry.item.id,
          input: { dependsOn: download ? [download.id] : [] },
          priority: 50,
          maxAttempts: 2
        });
        dependencies.push(clip.id);
      } else if (download) dependencies.push(download.id);
    }
    const stage = 'Chờ tải lại video nguồn bị thiếu';
    this.repo.updateInput(job.id, {
      dependsOn: [...new Set(dependencies)],
      missingSourceRequeues: requeues + 1,
      progressStage: stage,
      progressPhases: undefined
    });
    // merging → pending không phải bước hợp lệ của máy trạng thái; đi qua retrying như các lượt đưa lại hàng đợi khác.
    this.repo.update(job.id, { status: 'retrying', progress: 0, speed: null, etaSeconds: null });
    this.emitProgress(this.repo.update(job.id, { status: 'pending', startedAt: null }));
    this.logger.warn(
      'merge',
      'MERGE_SOURCE_MISSING_REQUEUED',
      `Chưa ghép được vì thiếu ${missing.map(describe).join(', ')} — Tubmedia tự tải lại video đó rồi ghép tiếp.`,
      {
        jobId: job.id,
        projectId,
        metadata: {
          missing: missing.map((entry) => ({ position: entry.item.position, path: entry.file })),
          requeue: requeues + 1,
          newJobs: dependencies
        }
      }
    );
    this.emit();
    return true;
  }
  private removedSourceIdsForProject(projectId: string): Set<string> {
    const latest = new Map<string, QueueJob>();
    for (const entry of this.repo.list(projectId)) {
      if (entry.type !== 'download' || !entry.sourceId) continue;
      const known = latest.get(entry.sourceId);
      if (!known || entry.updatedAt > known.updatedAt) latest.set(entry.sourceId, entry);
    }
    const removed = new Set<string>();
    for (const [sourceId, entry] of latest) {
      if (entry.status === 'skipped' && entry.input.sourceRemoved === true) removed.add(sourceId);
    }
    return removed;
  }

  private async runMerge(
    job: QueueJob,
    baseProfile: ResourceProfile,
    signal: AbortSignal
  ): Promise<boolean | 'requeued'> {
    if (!job.projectId) throw new Error('Tác vụ ghép thiếu thông tin dự án.');
    const project = this.projects.get(job.projectId);
    if (!project) throw new Error('Dự án không tồn tại.');
    const enabledItems = this.items.list(project.id).filter((x) => x.enabled && x.validity !== 'invalid');
    const removedSourceIds = this.removedSourceIdsForProject(project.id);
    const removedItems = enabledItems.filter((item) => item.sourceId !== null && removedSourceIds.has(item.sourceId));
    const allItems = enabledItems.filter((item) => item.sourceId === null || !removedSourceIds.has(item.sourceId));
    if (allItems.length === 0) {
      throw new ProcessingFailedError(
        'Không còn video hợp lệ nào để ghép vì các video nguồn đã bị xóa khỏi YouTube.'
      );
    }
    const removedWarning =
      removedItems.length > 0
        ? `Đã bỏ qua ${removedItems.length} video nguồn đã bị xóa khỏi YouTube (${removedItems
            .map((item) => {
              const source = item.sourceId ? this.sources.get(item.sourceId) : null;
              return `vị trí ${item.position} "${source?.title ?? `Video_${String(item.position).padStart(3, '0')}`}"`;
            })
            .join(', ')}) và vẫn ghép ${allItems.length} video hợp lệ còn lại.`
        : null;
    if (removedWarning) {
      this.logger.warn('merge', 'MERGE_SKIPPED_REMOVED_SOURCES', removedWarning, {
        jobId: job.id,
        projectId: project.id,
        metadata: { removedPositions: removedItems.map((item) => item.position), remainingCount: allItems.length }
      });
    }
    const timelineOnly = job.input.timelineOnly === true;
    if (await this.requeueMissingMergeSources(job, project.id, allItems, timelineOnly)) return 'requeued';
    const audioIssues = this.mergeAudioIssues(project.id, allItems);
    this.repo.updateInput(job.id, { mergeAudioIssues: audioIssues });
    if (audioIssues.length > 0) this.warnMergeAudioIssues(job, project.id, audioIssues);
    const inputs = allItems.map((item) => {
      const source = item.sourceId ? this.sources.get(item.sourceId) : null;
      const path = timelineOnly ? source?.sourceFile : (item.clipFile ?? source?.sourceFile);
      if (!path) throw new Error(`Video vị trí ${item.position} chưa sẵn sàng.`);
      return {
        path,
        label: source?.title ?? `Video_${String(item.position).padStart(3, '0')}`,
        note: item.note,
        sourcePath: source?.sourceFile ?? path,
        sourceStartSeconds: item.timestampStartSeconds,
        sourceEndSeconds: item.timestampEndSeconds,
        sourceAudioMode: item.audioMode,
        recoveryIdentity: JSON.stringify([
          item.normalizedUrl,
          item.timestampStartSeconds,
          item.timestampEndSeconds,
          item.audioMode
        ])
      };
    });
    /* TUBMEDIA TIMELINE ONLY QUEUE HOTFIX12 */
    /* TUBMEDIA LEGAL TIMELINE QUEUE STATE HOTFIX12R8 */
    if (timelineOnly) {
      const timeline = await this.merger.createTimelineOnly(
        job,
        inputs,
        baseProfile,
        signal,
        (progress) =>
          this.updateProgress(job.id, progress.percent, progress.speed, progress.etaSeconds, 'merging', false, {
            progressStage: progress.stage,
            progressElapsedSeconds: progress.elapsedSeconds,
            progressProcessedSeconds: progress.processedSeconds,
            progressTotalSeconds: progress.totalSeconds,
            progressCurrentItem: progress.currentItem,
            progressItemCount: progress.itemCount
          }),
        { outputFolder: project.outputFolder, finalFileName: project.finalFileName }
      );
      this.repo.updateInput(job.id, {
        timelineOnly: true,
        productName: project.finalFileName,
        outputPath: null,
        timelineTxt: timeline.txt,
        exportTimelineTxt: Boolean(timeline.txt),
        resultMessage:
          (timeline.txt
            ? `Đã tạo và tự lưu Timeline tại ${timeline.txt}. Không có video thành phẩm nào được tạo.`
            : 'Timeline đã sẵn sàng. Không có video thành phẩm nào được tạo.') +
          (removedWarning ? ` Lưu ý: ${removedWarning}` : ''),
        ...(removedWarning ? { mergeWarnings: [removedWarning] } : {}),
        timelineItemCount: timeline.itemCount,
        totalDuration: timeline.totalDuration,
        timelineRows: timeline.rows
      });
      this.logger.info(
        'merge',
        'TIMELINE_ONLY_READY',
        'Đã tính và tự lưu xong timeline từ video nguồn; không chạy ghép và không tạo MP4.',
        {
          jobId: job.id,
          projectId: project.id,
          metadata: {
            itemCount: timeline.itemCount,
            totalDuration: timeline.totalDuration,
            timelineTxt: timeline.txt
          }
        }
      );
      this.projects.setStatus(project.id, 'completed');
      return false;
    }
    const quality =
      this.settings.profiles().qualities.find((x) => x.id === project.qualityProfileId) ??
      this.settings.profiles().qualities[0]!;
    let previousStage = '';
    let previousBucket = -1;
    const exportTimelineTxt = project.exportTimelineTxt;
    const trustedOutputPath =
      typeof job.input.trustedOutputPath === 'string' ? job.input.trustedOutputPath : null;
    const legacyPendingPaths = Array.isArray(job.input.legacyPendingPaths)
      ? job.input.legacyPendingPaths.filter((value): value is string => typeof value === 'string')
      : [];
    const activeMerges = Math.max(
      1,
      [...this.active.values()].filter((entry) => entry.job.type === 'merge').length
    );
    const mergeCpuMode = this.settings.get().mergeCpuLimitMode ?? 'auto';
    const profile = withConcurrentMergeBudget(baseProfile, cpus().length, activeMerges, mergeCpuMode);
    this.updateMergeCpuCap(Date.now(), true, Math.max(activeMerges, this.activeMergeEncodeJobIds().size));
    const result = await this.merger.merge(
      job,
      inputs,
      project.outputFolder,
      project.tempFolder,
      project.finalFileName,
      quality,
      profile,
      signal,
      exportTimelineTxt,
      (progress) => {
        this.updateProgress(job.id, progress.percent, progress.speed, progress.etaSeconds, 'merging', false, {
          progressStage: progress.stage,
          progressElapsedSeconds: progress.elapsedSeconds,
          progressProcessedSeconds: progress.processedSeconds,
          progressTotalSeconds: progress.totalSeconds,
          progressCurrentItem: progress.currentItem,
          progressItemCount: progress.itemCount
        });
        const bucket = Math.floor(progress.percent / 10);
        if (progress.stage !== previousStage || bucket !== previousBucket) {
          previousStage = progress.stage;
          previousBucket = bucket;
          this.logger.debug('merge', 'MERGE_PROGRESS', progress.stage, {
            jobId: job.id,
            projectId: project.id,
            metadata: {
              progress: progress.percent,
              speed: progress.speed,
              etaSeconds: progress.etaSeconds,
              elapsedSeconds: progress.elapsedSeconds
            }
          });
        }
      },
      { trustedOutputPath, legacyPendingPaths }
    );
    // Giai đoạn 6 mục 4 (2026-09-24) — Preset xuất theo nền tảng: bước RIÊNG, chạy SAU khi merge() đã
    // commit xong thành phẩm gốc như cũ (không đụng tới merge()/checkpoint/recovery). Tệp gốc vẫn còn
    // nguyên trên đĩa; thành phẩm đã đổi tỉ lệ là tệp MỚI và trở thành outputPath chính của tác vụ vì đó
    // mới là thứ người dùng đã chọn xuất ra.
    let finalVideoPath = result.video;
    if (project.aspectRatio !== 'original') {
      finalVideoPath = await this.merger.applyAspectRatio(
        job.id,
        result.video,
        project.aspectRatio,
        dirname(result.video),
        project.finalFileName,
        profile,
        signal,
        (progress) => {
          this.updateProgress(job.id, progress.percent, progress.speed, progress.etaSeconds, 'merging', false, {
            progressStage: 'Đang đổi tỉ lệ khung hình (nền mờ kiểu CapCut)',
            progressProcessedSeconds: progress.processedSeconds,
            progressTotalSeconds: progress.totalSeconds
          });
        }
      );
    }
    this.repo.updateInput(job.id, {
      productName: project.finalFileName,
      outputPath: finalVideoPath,
      mergeRecoveryMode: result.recoveryMode,
      reusedExistingOutput: result.reusedExisting,
      resultMessage:
        (result.recoveryMode === 'verified-final'
          ? 'Thành phẩm hiện có đã được hậu kiểm đầy đủ và dùng lại; không ghép thêm video.'
          : result.recoveryMode === 'verified-checkpoint'
            ? 'Checkpoint hoàn chỉnh đã được xác minh; quy trình tiếp tục từ bước xuất cuối.'
            : 'Đã ghép mới và hậu kiểm thành phẩm đầy đủ.') +
        (audioIssues.length > 0
          ? ` Lưu ý: ${audioIssues.map((entry) => `đoạn video vị trí ${entry.position} ("${entry.title}") ${entry.issue === 'missing' ? 'không có tiếng' : 'im lặng'}`).join('; ')} — do nguồn không có tiếng.`
          : '') +
        (removedWarning ? ` Lưu ý: ${removedWarning}` : ''),
      timelineTxt: result.timeline.txt,
      exportTimelineTxt,
      mergeWarnings: removedWarning ? [...result.warnings, removedWarning] : result.warnings,
      mergeVisualBoundaryTransitions: result.visualBoundaryTransitions,
      timelineItemCount: result.timeline.itemCount,
      totalDuration: result.timeline.totalDuration,
      timelineRows: result.timeline.rows
    });
    /* TUBMEDIA VISUAL BOUNDARY UX HOTFIX11 */
    for (const warning of result.warnings) {
      this.logger.warn('merge', 'MERGE_COMPLETED_WITH_WARNING', warning, {
        jobId: job.id,
        projectId: project.id,
        metadata: { visualBoundaryTransitions: result.visualBoundaryTransitions }
      });
    }
    if (result.recoveryMode === 'verified-final') {
      this.logger.info(
        'merge',
        'MERGE_REUSED_VERIFIED_OUTPUT',
        'Thành phẩm hiện có đã vượt qua hậu kiểm đầy đủ; Tubmedia bỏ qua ghép lại.',
        { jobId: job.id, projectId: project.id, metadata: { outputPath: result.video } }
      );
    } else if (result.recoveryMode === 'verified-checkpoint') {
      this.logger.info(
        'merge',
        'MERGE_RESUMED_VERIFIED_CHECKPOINT',
        'Checkpoint ghép hoàn chỉnh đã được xác minh; Tubmedia tiếp tục từ bước xuất cuối.',
        { jobId: job.id, projectId: project.id, metadata: { outputPath: result.video } }
      );
    }
    this.projects.setStatus(project.id, 'completed');
    return result.recoveryMode === 'verified-final';
  }
  public enqueueDownloads(
    projectId: string,
    options: { jobInputDefaults?: Record<string, unknown> } = {}
  ): QueueJob[] {
    const project = this.projects.get(projectId);
    if (!project) throw new Error('Danh sách tải không tồn tại.');
    const items = this.items
      .list(projectId)
      .filter((x) => x.enabled && x.validity !== 'invalid' && x.sourceId);
    if (!items.length) throw new Error('Danh sách chưa có liên kết hợp lệ.');
    this.projects.setStatus(projectId, 'active');
    const downloadBySource = new Map<string, QueueJob>();
    for (const item of items) {
      if (!item.sourceId || downloadBySource.has(item.sourceId)) continue;
      const source = this.sources.get(item.sourceId);
      downloadBySource.set(
        item.sourceId,
        this.repo.create({
          projectId,
          type: 'download',
          sourceId: item.sourceId,
          input: {
            ...(options.jobInputDefaults ?? {}),
            url: item.normalizedUrl,
            displayName: source?.title ?? item.normalizedUrl ?? item.originalText,
            workflow: 'download-only'
          },
          priority: 100,
          maxAttempts: 3
        })
      );
    }
    this.emit();
    this.logger.info(
      'queue',
      'DOWNLOAD_QUEUE_CREATED',
      `Đã tạo ${downloadBySource.size} tác vụ tải cho danh sách.`,
      { projectId }
    );
    return this.repo.list(projectId);
  }
  public enqueueProject(
    projectId: string,
    options: {
      timelineOnly?: boolean;
      requestSignature?: string;
      trustedOutputPath?: string | null;
      legacyPendingPaths?: string[];
    } = {}
  ): QueueJob[] {
    /* TUBMEDIA VERIFIED MERGE RECOVERY HOTFIX12 */
    /* TUBMEDIA TIMELINE ONLY QUEUE HOTFIX12 */
    const timelineOnly = options.timelineOnly === true;
    const project = this.projects.get(projectId);
    if (!project) throw new Error('Dự án không tồn tại.');
    const items = this.items
      .list(projectId)
      .filter((x) => x.enabled && x.validity !== 'invalid' && x.sourceId);
    if (!items.length) throw new Error('Dự án chưa có liên kết hợp lệ.');
    this.projects.setStatus(projectId, 'active');
    const downloadBySource = new Map<string, QueueJob>();
    for (const item of items) {
      if (!item.sourceId || downloadBySource.has(item.sourceId)) continue;
      const source = this.sources.get(item.sourceId);
      downloadBySource.set(
        item.sourceId,
        this.repo.create({
          projectId,
          type: 'download',
          sourceId: item.sourceId,
          input: {
            url: item.normalizedUrl,
            displayName: source?.title ?? item.normalizedUrl ?? item.originalText,
            workflow: 'download-merge'
          },
          priority: 100,
          maxAttempts: 3
        })
      );
    }
    const dependencies: string[] = [];
    for (const item of items) {
      const download = downloadBySource.get(item.sourceId!)!;
      if (
        !timelineOnly &&
        (item.timestampStartSeconds !== null ||
          item.timestampEndSeconds !== null ||
          item.audioMode === 'mute')
      ) {
        const clip = this.repo.create({
          projectId,
          type: 'clip',
          sourceId: item.sourceId,
          itemId: item.id,
          input: { dependsOn: [download.id] },
          priority: 50,
          maxAttempts: 2
        });
        dependencies.push(clip.id);
      } else dependencies.push(download.id);
    }
    this.repo.create({
      projectId,
      type: 'merge',
      input: {
        dependsOn: [...new Set(dependencies)],
        productName: project.finalFileName,
        outputFolder: project.outputFolder,
        exportTimelineTxt: project.exportTimelineTxt,
        timelineOnly,
        mergedItemKeys: items.map(mergeItemMatchKey),
        mergeRequestSignature: options.requestSignature ?? null,
        trustedOutputPath: options.trustedOutputPath ?? null,
        legacyPendingPaths: options.legacyPendingPaths ?? [],
        progressStage: timelineOnly ? 'Chờ video nguồn để tạo timeline' : 'Chờ video nguồn',
        progressElapsedSeconds: 0,
        progressProcessedSeconds: 0,
        progressTotalSeconds: 0,
        progressCurrentItem: 0,
        progressItemCount: items.length
      },
      priority: 10,
      maxAttempts: 1
    });
    this.emit();
    return this.repo.list(projectId);
  }
  public prepareProject(projectId: string): void {
    this.clearBlockingNoticeKeys(projectId);
    this.repeatedFailures.delete(projectId);
    this.cleanupInProgress.delete(projectId);
    if ([...this.active.values()].some((entry) => entry.job.projectId === projectId)) {
      throw new Error('Danh sách này đang chạy. Hãy tạm dừng hoặc hủy trước khi nhập lại.');
    }
    this.repo.clearProject(projectId);
    this.emit();
  }
  public async pauseProject(projectId: string): Promise<void> {
    /* TUBMEDIA_V132_PAUSE_PROJECT_RACE_SAFE */
    /* TUBMEDIA_V132_PAUSE_PROJECT_TERMINAL_RACE_HOTFIX */
    let pausedJobs = 0;

    for (const snapshot of this.repo.list(projectId)) {
      const current = this.repo.get(snapshot.id);

      if (!current || !PAUSABLE_STATUSES.has(current.status)) {
        continue;
      }

      try {
        await this.pause(current.id, false);

        if (this.repo.get(current.id)?.status === 'paused') {
          pausedJobs += 1;
        }
      } catch (error) {
        const latest = this.repo.get(current.id);

        if (
          error instanceof InvalidInputError &&
          (!latest || TERMINAL_STATUSES.has(latest.status) || !PAUSABLE_STATUSES.has(latest.status))
        ) {
          continue;
        }

        throw error;
      }
    }

    if (pausedJobs > 0) {
      this.projects.setStatus(projectId, 'paused');
      this.logger.info('queue', 'PROJECT_PAUSED', `Đã tạm dừng ${pausedJobs} tác vụ trong danh sách.`, {
        projectId
      });
    } else {
      this.syncProjectStatus(projectId);
      this.logger.info(
        'queue',
        'PROJECT_PAUSE_NOOP',
        'Danh sách không còn tác vụ có thể tạm dừng; tác vụ đã hoàn tất/bỏ qua được giữ nguyên.',
        { projectId }
      );
    }

    this.emit();
  }
  public async resumeProject(projectId: string): Promise<void> {
    const projectJobs = this.repo.list(projectId);
    const diskBlocked = projectJobs.filter(
      (job) => job.errorCode === 'DISK_FULL' && (job.status === 'paused' || job.status === 'interrupted')
    );
    if (diskBlocked.length > 0) {
      const disk = await this.diskSpaceStateForJobs(diskBlocked);
      if (!disk.ready) {
        const folder = disk.folder ?? 'thư mục lưu';
        throw new InvalidInputError(
          `Ổ đĩa chứa ${folder} vẫn chưa đủ dung lượng. Hiện còn ${this.formatDiskBytes(disk.freeBytes)}, cần tối thiểu ${this.formatDiskBytes(disk.requiredBytes)}.`
        );
      }
    }
    this.clearBlockingNoticeKeys(projectId, true);
    this.repeatedFailures.delete(projectId);
    // BUG #1: người dùng chủ động Tiếp tục danh sách → đóng lại mạch COOKIES_EXPIRED cho các nền tảng trong danh sách.
    for (const job of projectJobs) {
      if (job.type !== 'download') continue;
      const platform = this.downloadPlatformOf(job);
      if (platform && isCookieBlockingCode(job.errorCode)) this.expiredCookieCircuit.delete(platform);
    }
    // Hướng B 429: người dùng đã xác minh và bấm Tiếp tục sau khi Tubmedia dừng hẳn → bỏ trạng thái dừng của nền tảng.
    for (const job of projectJobs) {
      if (job.type !== 'download' || job.errorCode !== 'SOURCE_RATE_LIMITED') continue;
      const platform = this.downloadPlatformOf(job);
      if (platform && this.rateLimits.isStopped(platform)) this.rateLimits.clear(platform);
    }
    for (const job of projectJobs) {
      if (job.status === 'paused' || job.status === 'interrupted') await this.resume(job.id, false);
    }
    this.projects.setStatus(projectId, 'active');
    this.logger.info('queue', 'PROJECT_RESUMED', 'Đã tiếp tục toàn bộ danh sách.', { projectId });
    this.emit();
  }
  public cancelProject(projectId: string): void {
    this.projects.setStatus(projectId, 'paused');
    this.logger.warn('queue', 'PROJECT_CANCELLED', 'Đã yêu cầu hủy toàn bộ tác vụ trong danh sách.', {
      projectId
    });
    for (const job of this.repo.list(projectId)) {
      if (!['completed', 'cancelled', 'failed', 'skipped'].includes(job.status)) this.cancel(job.id, false);
    }
    this.emit();
  }
  public clearProjectHistory(projectId: string): number {
    if ([...this.active.values()].some((entry) => entry.job.projectId === projectId)) {
      throw new Error('Danh sách vẫn đang chạy. Hãy tạm dừng hoặc hủy trước khi dọn tiến trình.');
    }
    const removed = this.repo.clearProject(projectId);
    this.repeatedFailures.delete(projectId);
    this.projects.setStatus(projectId, 'draft');
    void this.cleanupClearedProjectDownloadTemp(projectId);
    this.emit();
    return removed;
  }
  public async pauseAll(): Promise<void> {
    /* TUBMEDIA_V132_PAUSE_ALL_TERMINAL_RACE_HOTFIX */
    this.paused = true;
    const projectIds = new Set<string>();

    for (const snapshot of this.repo.list()) {
      const current = this.repo.get(snapshot.id);

      if (!current || !PAUSABLE_STATUSES.has(current.status)) {
        continue;
      }

      try {
        await this.pause(current.id, false);
        const latest = this.repo.get(current.id);

        if (latest?.status === 'paused' && current.projectId) {
          projectIds.add(current.projectId);
        }
      } catch (error) {
        const latest = this.repo.get(current.id);

        if (
          error instanceof InvalidInputError &&
          (!latest || TERMINAL_STATUSES.has(latest.status) || !PAUSABLE_STATUSES.has(latest.status))
        ) {
          continue;
        }

        throw error;
      }
    }

    for (const projectId of projectIds) {
      this.projects.setStatus(projectId, 'paused');
    }

    this.logger.info(
      'queue',
      'ALL_WORKFLOWS_PAUSED',
      'Đã tạm dừng các tác vụ còn có thể tạm dừng; tác vụ terminal được giữ nguyên.'
    );

    this.emit();
  }

  public async resumeAll(): Promise<void> {
    const projectIds = new Set<string>();
    let firstError: Error | null = null;
    for (const job of this.repo.list()) {
      if (!['paused', 'interrupted'].includes(job.status)) continue;
      // Một tác vụ lỗi khi tiếp tục (đã bị xóa/đổi trạng thái, PowerShell resume thất bại...)
      // không được chặn các tác vụ còn lại, và nhất là không được để cờ paused kẹt ở true.
      try {
        await this.resume(job.id, false);
        if (job.projectId) projectIds.add(job.projectId);
      } catch (error) {
        if (error instanceof InvalidInputError) {
          this.logger.warn('queue', 'RESUME_ALL_JOB_SKIPPED', error.message, { jobId: job.id });
        } else {
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    this.paused = false;
    for (const projectId of projectIds) this.projects.setStatus(projectId, 'active');
    this.logger.info('queue', 'ALL_WORKFLOWS_RESUMED', 'Đã tiếp tục tất cả danh sách tải và quy trình ghép.');
    this.emit();
    if (firstError) throw firstError;
  }
  public async pause(jobId: string, emitChange = true): Promise<void> {
    /* TUBMEDIA_V132_PAUSE_TERMINAL_NOOP_HOTFIX */
    const before = this.repo.get(jobId);

    if (!before) {
      throw new InvalidInputError('Tác vụ không tồn tại.');
    }

    if (TERMINAL_STATUSES.has(before.status)) {
      if (emitChange) this.emit();
      return;
    }

    if (!PAUSABLE_STATUSES.has(before.status)) {
      throw new InvalidInputError(`Không thể tạm dừng tác vụ ở trạng thái ${before.status}.`);
    }

    const active = this.active.get(jobId);
    if (active) {
      await this.processes.pauseByJob(jobId);
    }

    const current = this.repo.get(jobId);

    if (!current || !PAUSABLE_STATUSES.has(current.status)) {
      if (emitChange) this.emit();
      return;
    }

    this.repo.update(
      jobId,
      { status: 'paused', speed: null, etaSeconds: null },
      this.pauseResumeInput(before)
    );
    this.releaseEncodeSlotForPause(jobId);

    if (emitChange) this.emit();
  }
  public async resume(jobId: string, emitChange = true): Promise<void> {
    this.claimBeforeStartup([jobId]);
    const active = this.active.get(jobId);
    const current = this.repo.get(jobId);
    if (!current) throw new InvalidInputError('Tác vụ không tồn tại.');
    if (!['paused', 'interrupted'].includes(current.status)) {
      throw new InvalidInputError(`Không thể tiếp tục tác vụ ở trạng thái ${current.status}.`);
    }
    // #14: kiểm tra ổ đĩa nếu tác vụ từng dừng vì DISK_FULL trước khi cho chạy lại.
    if (current.errorCode === 'DISK_FULL') {
      const disk = await this.diskSpaceStateForJobs([current]);
      if (!disk.ready) {
        const folder = disk.folder ?? 'thư mục lưu';
        throw new InvalidInputError(
          `Ổ đĩa chứa ${folder} vẫn chưa đủ dung lượng. Hiện còn ${this.formatDiskBytes(disk.freeBytes)}, cần tối thiểu ${this.formatDiskBytes(disk.requiredBytes)}.`
        );
      }
    }
    // #14: mở khóa giới hạn nền tảng (rateLimits) và mạch COOKIES_EXPIRED khi người dùng chủ động Tiếp tục.
    if (current.type === 'download') {
      const platform = this.downloadPlatformOf(current);
      if (platform) {
        if (this.rateLimits.hasAny()) this.rateLimits.clear(platform);
        if (isCookieBlockingCode(current.errorCode)) this.expiredCookieCircuit.delete(platform);
      }
    }
    this.clearBlockingNoticeKeys(current.projectId, true);
    if (current.projectId) this.repeatedFailures.delete(current.projectId);
    const preserveCookieMarker = isCookieBlockingCode(current.errorCode);
    if (active) {
      await this.resumeActiveJobState(current, active, preserveCookieMarker);
    } else {
      this.repo.update(
        jobId,
        {
          status: 'pending',
          errorCode: preserveCookieMarker ? current.errorCode : null,
          errorMessage: preserveCookieMarker ? current.errorMessage : null
        },
        { resumeStatus: null }
      );
    }
    if (emitChange) {
      if (current.projectId) this.projects.setStatus(current.projectId, 'active');
      this.emit();
    }
  }
  public cancel(jobId: string, emitChange = true): void {
    const current = this.repo.get(jobId);
    if (!current) throw new InvalidInputError('Tác vụ không tồn tại.');
    if (TERMINAL_STATUSES.has(current.status)) return;
    const active = this.active.get(jobId);
    if (active) active.controller.abort();
    else this.repo.update(jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    if (emitChange) this.emit();
  }
  /**
   * Đưa video bị chặn vì cookies về hàng chờ — CHỈ những video mà cookies hiện tại thật sự khác cookies lúc
   * bị chặn (so SHA-256 nội dung tệp; xem cookie-fingerprint.ts). Lưu lại đúng tệp cũ không tính là mới,
   * nên không còn vòng lặp "hết hạn → tự chạy lại → hết hạn" mỗi lần mở app (Đợt 1 mục 3, 2026-10-02).
   */
  public async resumeCookieBlockedJobs(trigger: CookieResumeTrigger): Promise<number> {
    const blocked = this.repo
      .list()
      .filter((job) => isCookieBlockingCode(job.errorCode) && ['paused', 'failed', 'interrupted'].includes(job.status));
    if (blocked.length === 0) return 0;
    const current = await computeCookieFingerprint(this.settings.get(), this.cookieJar);
    const resumedProjects = new Set<string>();
    let resumed = 0;
    for (const job of blocked) {
      if (!cookiesChangedSinceBlock(job.input.cookieBlockedFingerprint, current, job.updatedAt, trigger)) continue;
      const live = this.repo.get(job.id);
      if (!live || !isCookieBlockingCode(live.errorCode)) continue;
      const resumedJob = this.repo.update(
        job.id,
        {
          status: 'pending',
          errorCode: null,
          errorMessage: null,
          finishedAt: null,
          speed: null,
          etaSeconds: null
        },
        {
          cookieFailureConfirmed: true,
          cookieRetryRequested: true,
          resumeStatus: null,
          progressStage:
            trigger === 'cookies-saved'
              ? 'Cookies mới đã được lưu — đang tự tiếp tục'
              : 'Cookies đã thay đổi kể từ lúc bị chặn'
        }
      );
      this.emitProgress(resumedJob);
      resumed += 1;
      if (job.projectId) resumedProjects.add(job.projectId);
    }
    for (const projectId of resumedProjects) {
      this.clearBlockingNoticeKeys(projectId, true);
      this.repeatedFailures.delete(projectId);
      // Lúc mở app, bước giữ tác vụ trong start() tự đặt trạng thái danh sách.
      if (trigger === 'cookies-saved') this.projects.setStatus(projectId, 'active');
    }
    if (resumed > 0) {
      this.expiredCookieCircuit.clear();
      if (trigger === 'cookies-saved') {
        this.logger.info(
          'cookies',
          'COOKIE_BLOCKS_AUTO_RESUMED',
          `Cookies mới đã được lưu; ${resumed} video bị chặn được tự động đưa lại vào hàng đợi mà không cần dừng danh sách.`,
          { metadata: { resumedJobs: resumed, projects: resumedProjects.size } }
        );
      } else {
        this.logger.info(
          'cookies',
          'COOKIE_BLOCKS_CHANGED_SINCE_BLOCK',
          `Cookies đã thay đổi kể từ lúc bị chặn; ${resumed} video đủ điều kiện chạy lại.`,
          { metadata: { eligibleJobs: resumed, projects: resumedProjects.size } }
        );
      }
      this.emit();
    } else if (trigger === 'cookies-saved') {
      this.logger.info(
        'cookies',
        'COOKIE_BLOCKS_UNCHANGED',
        `Cookies vừa lưu giống cookies lúc ${blocked.length} video bị chặn nên chưa tự chạy lại; hãy xuất cookies mới sau khi đăng nhập lại.`,
        { metadata: { blockedJobs: blocked.length } }
      );
    }
    return resumed;
  }

  public retry(jobId: string): void {
    this.claimBeforeStartup([jobId]);
    const current = this.repo.get(jobId);
    if (!current) throw new InvalidInputError('Tác vụ không tồn tại.');
    if (!['failed', 'interrupted'].includes(current.status)) {
      throw new InvalidInputError(
        `Chỉ có thể thử lại tác vụ failed/interrupted, hiện tại là ${current.status}.`
      );
    }
    // "Thử lại" là bắt đầu lại sạch: có lại đủ số lượt và bộ đếm gián đoạn đột ngột về 0.
    this.repo.update(
      jobId,
      {
        status: 'pending',
        progress: 0,
        attempts: 0,
        errorCode: null,
        errorMessage: null,
        finishedAt: null
      },
      { startupInterruptions: 0, recoverableExternalFailure: false }
    );
    // #14: tự khôi phục các tác vụ con đang ở DEPENDENCY_FAILED, xóa repeatedFailures và đặt dự án về active.
    if (current.projectId) {
      this.clearBlockingNoticeKeys(current.projectId, true);
      this.repeatedFailures.delete(current.projectId);
      const projectJobs = this.repo.list(current.projectId);
      const recovered = new Set<string>([jobId]);
      let discovered = true;
      while (discovered) {
        discovered = false;
        for (const dependent of projectJobs) {
          if (recovered.has(dependent.id)) continue;
          if (dependent.status !== 'failed' || dependent.errorCode !== 'DEPENDENCY_FAILED') continue;
          const dependsOn = this.dependencyIds(dependent);
          if (!dependsOn.some((id) => recovered.has(id))) continue;
          this.claimBeforeStartup([dependent.id]);
          this.repo.update(
            dependent.id,
            {
              status: 'pending',
              progress: 0,
              attempts: 0,
              errorCode: null,
              errorMessage: null,
              finishedAt: null
            },
            { startupInterruptions: 0, recoverableExternalFailure: false }
          );
          recovered.add(dependent.id);
          discovered = true;
        }
      }
      this.projects.setStatus(current.projectId, 'active');
    }
    this.emit();
  }
  public retryFailed(projectId?: string): number {
    this.claimBeforeStartup(
      this.repo.list(projectId).filter((job) => job.status === 'failed').map((job) => job.id)
    );
    this.clearBlockingNoticeKeys(projectId, true);
    const count = this.repo.retryFailed(projectId);
    this.emit();
    return count;
  }
  public async remove(
    jobId: string,
    deleteOutput = false
  ): Promise<{
    removed: boolean;
    outputDeleted: boolean;
    outputMissing: boolean;
    outputPath: string | null;
  }> {
    const job = this.repo.get(jobId);
    if (!job) {
      return { removed: false, outputDeleted: false, outputMissing: false, outputPath: null };
    }

    if (!TERMINAL_STATUSES.has(job.status)) {
      this.cancel(jobId, false);
      const deadline = Date.now() + 10_000;
      while (this.active.has(jobId) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (this.active.has(jobId)) {
        throw new Error('Tiến trình chưa dừng hoàn toàn. Hãy chờ vài giây rồi xóa lại.');
      }
    }

    const current = this.repo.get(jobId) ?? job;
    const rawOutputPath =
      typeof current.input.outputPath === 'string' && current.input.outputPath.trim()
        ? current.input.outputPath.trim()
        : null;
    const timelineOnlyTxtPath =
      current.type === 'merge' &&
      current.input.timelineOnly === true &&
      typeof current.input.timelineTxt === 'string' &&
      current.input.timelineTxt.trim()
        ? current.input.timelineTxt.trim()
        : null;
    const outputPath = rawOutputPath ?? timelineOnlyTxtPath;
    let outputDeleted = false;
    let outputMissing = false;

    if (deleteOutput) {
      if (!outputPath) {
        outputMissing = true;
      } else {
        try {
          const outputInfo = await stat(outputPath);
          if (!outputInfo.isFile()) {
            throw new Error(
              'Đường dẫn đầu ra không phải là một tệp. Tubmedia đã dừng để tránh xóa nhầm thư mục.'
            );
          }
          await rm(outputPath, { force: true });
          outputDeleted = true;
          if (current.type === 'merge') {
            await this.cleanupDeletedMergeProductFolder(current, outputPath);
          }
          this.logger.info(
            'queue',
            'QUEUE_OUTPUT_DELETED_BY_USER',
            'Đã xóa tệp đầu ra theo xác nhận của người dùng.',
            {
              ...(current.projectId ? { projectId: current.projectId } : {}),
              jobId,
              metadata: { outputPath }
            }
          );
        } catch (error) {
          const rawCode =
            error && typeof error === 'object' && 'code' in error
              ? (error as { code?: unknown }).code
              : undefined;
          let code = '';
          if (typeof rawCode === 'string') {
            code = rawCode;
          } else if (typeof rawCode === 'number') {
            code = String(rawCode);
          }
          if (code === 'ENOENT') {
            outputMissing = true;
          } else {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Không thể xóa tệp đầu ra. ${message}`);
          }
        }
      }
    }

    if (!TERMINAL_STATUSES.has(current.status)) {
      this.repo.update(jobId, {
        status: 'cancelled',
        speed: null,
        etaSeconds: null,
        errorCode: 'REMOVED_BY_USER',
        errorMessage: 'Tác vụ đã được người dùng xóa khỏi hàng đợi.',
        finishedAt: new Date().toISOString()
      });
    }
    this.repo.remove(jobId);
    this.progressUpdates.delete(jobId);
    if (current.type === 'download') {
      await this.removeJobDownloadTempFiles(current).catch(() => 0);
      if (current.projectId) await this.cleanupClearedProjectDownloadTemp(current.projectId);
    }
    if (current.projectId) {
      if (this.repo.list(current.projectId).length === 0) {
        this.projects.setStatus(current.projectId, 'draft');
      } else {
        this.syncProjectStatus(current.projectId);
      }
    }
    this.emit();
    return { removed: true, outputDeleted, outputMissing, outputPath };
  }

  private async cleanupDeletedMergeProductFolder(job: QueueJob, outputPath: string): Promise<void> {
    const timelinePath = typeof job.input.timelineTxt === 'string' ? job.input.timelineTxt.trim() : '';
    if (timelinePath) {
      try {
        const timelineInfo = await stat(timelinePath);
        if (timelineInfo.isFile()) {
          await rm(timelinePath, { force: true });
        }
      } catch {
        // Bỏ qua nếu tệp Timeline đã không còn trên ổ đĩa.
      }
    }

    const resolvedOutput = resolve(outputPath);
    const parentFolder = dirname(resolvedOutput);
    const fileName = basename(resolvedOutput);
    const productStem = /\.timeline\.txt$/i.test(fileName)
      ? fileName.replace(/\.timeline\.txt$/i, '')
      : basename(resolvedOutput, extname(resolvedOutput));
    const parentName = basename(parentFolder);
    if (!productStem || parentName !== productStem) return;

    const projectOutputFolder = job.projectId ? this.projects.get(job.projectId)?.outputFolder : undefined;
    const jobOutputFolder =
      typeof job.input.outputFolder === 'string' && job.input.outputFolder.trim()
        ? job.input.outputFolder.trim()
        : undefined;
    const listOutputFolder = projectOutputFolder ?? jobOutputFolder;
    if (!listOutputFolder) return;

    const norm = (value: string): string => resolve(value).toLowerCase();
    if (norm(parentFolder) === norm(listOutputFolder)) return;
    if (norm(dirname(parentFolder)) !== norm(listOutputFolder)) return;

    const appSettings = this.settings.get();
    const configuredFolders = [
      appSettings.defaultSourceFolder,
      appSettings.defaultTempFolder,
      appSettings.defaultOutputFolder,
      ...this.projects
        .list()
        .flatMap((project) => [project.sourceFolder, project.tempFolder, project.outputFolder])
    ]
      .filter((folder): folder is string => typeof folder === 'string' && folder.trim().length > 0)
      .map(norm);
    if (configuredFolders.includes(norm(parentFolder))) return;

    const entries = await readdir(parentFolder).catch(() => ['__keep__']);
    if (entries.length === 0) {
      await removeEmptyDirectoryIfPossible(parentFolder);
    }
  }

  public clearFinished(projectId?: string): number {
    if (projectId) {
      const unfinished = this.repo
        .list(projectId)
        .some((entry) => !['completed', 'skipped', 'cancelled', 'failed'].includes(entry.status));
      if (unfinished) return 0;
      const count = this.repo.clearFinished(projectId);
      void this.cleanupClearedProjectDownloadTemp(projectId);
      this.emit();
      return count;
    }
    const all = this.repo.list();
    const projectIds = [
      ...new Set(
        all.map((entry) => entry.projectId).filter((value): value is string => typeof value === 'string')
      )
    ];
    let count = 0;
    for (const id of projectIds) {
      const projectJobs = all.filter((entry) => entry.projectId === id);
      if (
        projectJobs.every((entry) => ['completed', 'skipped', 'cancelled', 'failed'].includes(entry.status))
      ) {
        count += this.repo.clearFinished(id);
        void this.cleanupClearedProjectDownloadTemp(id);
      }
    }
    this.emit();
    return count;
  }
  public async removeProject(projectId: string): Promise<number> {
    const project = this.projects.get(projectId);
    this.cancelProject(projectId);
    const deadline = Date.now() + 10_000;
    while (
      [...this.active.values()].some((entry) => entry.job.projectId === projectId) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if ([...this.active.values()].some((entry) => entry.job.projectId === projectId)) {
      throw new Error('Một tiến trình nền chưa dừng hoàn toàn. Hãy chờ vài giây rồi xóa lại.');
    }
    const removed = this.repo.clearProject(projectId);
    this.repeatedFailures.delete(projectId);
    if (project?.tempFolder) {
      await removeDownloadWorkFolder(
        downloadWorkFolder(project.tempFolder, project.id),
        this.downloadTempProtection()
      ).catch(() => 0);
    }
    this.emit();
    return removed;
  }
  public async cancelAllAndWait(timeoutMs = 15_000): Promise<number> {
    const wasPaused = this.paused;
    this.paused = true;
    const targets = this.repo.list().filter((job) => !TERMINAL_STATUSES.has(job.status));
    for (const job of targets) this.cancel(job.id, false);
    this.emit();

    const deadline = Date.now() + timeoutMs;
    while (this.active.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (this.active.size > 0) {
      // Không để hàng đợi bị "đóng băng" vĩnh viễn chỉ vì lần hủy này hết thời gian chờ.
      this.paused = wasPaused;
      throw new Error('Một số tiến trình nền chưa dừng hoàn toàn. Hãy chờ vài giây rồi thử xóa lại.');
    }

    for (const job of this.repo.list()) {
      if (!TERMINAL_STATUSES.has(job.status)) {
        this.repo.update(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
      }
    }
    this.paused = false;
    this.emit();
    return targets.length;
  }

  public clearAllHistory(): number {
    const removed = this.repo.clearAll();
    this.repeatedFailures.clear();
    this.paused = false;
    this.emit();
    return removed;
  }

  /**
   * V12: cập nhật nóng khi người dùng đổi Cài đặt hoặc hồ sơ tài nguyên —
   * xóa cache giới hạn luồng, bộ điều tiết CPU, đồng hồ chờ kiểm tra ổ đĩa và đánh thức scheduler ngay.
   */
  public handleSettingsUpdated(): void {
    this.autoListsCache = null;
    this.globalDownloadCapCache = null;
    this.loadGovernors.clear();
    this.updateMergeCpuCap(Date.now(), true);
    this.diskRecoveryChecks.clear();
    if (!this.settings.get().downloadAdaptiveBoost) {
      this.diskBusy.stop();
    }
    this.emit();
  }

  public refreshState(): void {
    this.emit();
  }
  public cancelAllActive(): void {
    for (const active of this.active.values()) this.cancel(active.job.id, false);
    this.emit();
  }
  public activeCount(): number {
    return this.active.size;
  }
}
