// Giai đoạn 6 mục 4 (2026-09-24): preset xuất theo nền tảng ở Ghép theo Timeline dùng lại đúng khái niệm
// tỉ lệ khung hình đã có ở "Cắt tệp có sẵn" (mục 3) — cùng 4 giá trị, cùng cơ chế nền mờ kiểu CapCut.
import type { LocalCutAspectRatio } from '../local-cut.js';
import type { GpuEncoderIssue } from '../utils/nvenc-diagnosis.js';

export type ProjectStatus = 'draft' | 'active' | 'paused' | 'completed' | 'archived' | 'error';
export type JobStatus =
  | 'pending'
  | 'analyzing'
  | 'ready'
  | 'downloading'
  | 'downloaded'
  | 'verifying'
  | 'normalizing'
  | 'processing'
  | 'merging'
  | 'paused'
  | 'retrying'
  | 'completed'
  | 'skipped'
  | 'cancelled'
  | 'failed'
  | 'interrupted';
export type JobType = 'analyze' | 'download' | 'clip' | 'normalize' | 'merge' | 'verify';
export type ProcessPriority = 'idle' | 'below_normal' | 'normal' | 'above_normal' | 'high';
export type VerificationLevel = 'fast' | 'standard' | 'deep';
export type AudioMode = 'keep' | 'mute' | 'default';
export type QualityAction =
  | 'COPY'
  | 'REMUX'
  | 'VIDEO_TRANSCODE_ONLY'
  | 'AUDIO_TRANSCODE_ONLY'
  | 'FULL_TRANSCODE'
  | 'HDR_TONEMAP'
  | 'ADD_SILENT_AUDIO';

export interface Project {
  id: string;
  name: string;
  code: string | null;
  description: string;
  status: ProjectStatus;
  sourceFolder: string;
  tempFolder: string;
  outputFolder: string;
  quarantineFolder: string;
  finalFileName: string;
  qualityProfileId: string;
  resourceProfileId: string;
  exportTimelineTxt: boolean;
  /** Giai đoạn 6 mục 4: preset xuất theo nền tảng (chỉ đổi tỉ lệ khung hình, mặc định 'original'). */
  aspectRatio: LocalCutAspectRatio;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ProjectCreateInput {
  name: string;
  code?: string | null;
  description?: string;
  sourceFolder: string;
  tempFolder: string;
  outputFolder: string;
  finalFileName: string;
  qualityProfileId: string;
  resourceProfileId: string;
  exportTimelineTxt?: boolean;
  aspectRatio?: LocalCutAspectRatio;
}

export interface ParsedInputLine {
  id: string;
  lineNumber: number;
  originalText: string;
  url: string | null;
  normalizedUrl: string | null;
  platform: string | null;
  extractorKey: string | null;
  mediaId: string | null;
  timestampStartSeconds: number | null;
  timestampEndSeconds: number | null;
  note: string;
  audioMode: AudioMode;
  validity: 'valid' | 'warning' | 'invalid';
  warnings: string[];
  errors: string[];
}

export interface ProjectItem extends ParsedInputLine {
  projectId: string;
  position: number;
  sourceId: string | null;
  clipFile: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MediaInfo {
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  videoProfile: string | null;
  videoLevel: string | null;
  pixelFormat: string;
  bitDepth: number | null;
  timeBase: string | null;
  // TUBMEDIA CORE RESILIENCE R35
  videoExtradataHash?: string | null;
  audioExtradataHash?: string | null;
  videoStreamDuration?: number | null;
  audioStreamDuration?: number | null;
  nominalFps?: number | null;
  variableFrameRate?: boolean;
  sampleAspectRatio?: string | null;
  displayAspectRatio?: string | null;
  rotation?: number;
  displayFlip?: boolean;
  streamStartTime?: number | null;
  timestampCondition?: 'normal' | 'negative_start' | 'unknown';
  colorPrimaries: string | null;
  colorTransfer: string | null;
  colorSpace: string | null;
  colorRange?: string | null;
  hdr: boolean;
  hdrType?: 'hdr10' | 'hlg' | 'dolby_vision' | 'unknown' | null;
  masteringDisplayMetadata?: boolean;
  audioCodec: string | null;
  videoBitrate: number | null;
  audioBitrate: number | null;
  sampleRate: number | null;
  channels: number | null;
  channelLayout: string | null;
  formatName: string | null;
  fileSize: number;
}

export interface TimelineRow {
  index: number;
  start: number;
  end: number;
  duration: number;
  code: string;
  label: string;
  note: string;
  file: string;
}

export interface MediaSource {
  id: string;
  identity: string;
  originalUrl: string;
  normalizedUrl: string;
  platform: string;
  extractorKey: string;
  mediaId: string;
  title: string | null;
  uploader: string | null;
  sourceFile: string | null;
  downloadPolicy: string | null;
  verificationStatus: 'unknown' | 'valid' | 'invalid' | 'quarantined';
  mediaInfo: MediaInfo | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueueJob {
  id: string;
  projectId: string | null;
  type: JobType;
  status: JobStatus;
  priority: number;
  sourceId: string | null;
  itemId: string | null;
  input: Record<string, unknown>;
  progress: number;
  speed: string | null;
  etaSeconds: number | null;
  attempts: number;
  maxAttempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ResourceProfile {
  id: string;
  name: string;
  description: string;
  downloadWorkers: number;
  analyzeWorkers: number;
  normalizeWorkers: number;
  remuxWorkers: number;
  clipWorkers: number;
  ffmpegThreads: number;
  filterThreads: number;
  filterComplexThreads: number;
  processPriority: ProcessPriority;
  cpuSoftLimitPercent: number;
  memoryFreeMinimumBytes: number;
  diskFreeMinimumBytes: number;
  gpuJobs: number;
  builtIn: boolean;
}

export interface QualityProfile {
  id: string;
  name: string;
  description: string;
  mode: 'highest_source' | 'smart_merge' | 'compatible_1080p' | 'smooth_background' | 'maximum_cpu' | 'custom';
  maxWidth: number | null;
  maxHeight: number | null;
  allowUpscale: boolean;
  fpsMode: 'source' | '30' | '60' | 'custom';
  customFps: number | null;
  videoCodec: 'copy' | 'h264' | 'hevc';
  encoder: 'cpu_auto' | 'auto' | 'libx264' | 'h264_nvenc' | 'hevc_nvenc';
  crf: number;
  cq: number;
  bitrateMode?: 'quality' | 'source_average';
  preset: string;
  pixelFormat: string;
  hdrMode: 'keep' | 'tonemap_sdr' | 'auto' | 'forbid';
  audioMode: 'copy_if_compatible' | 'aac_256' | 'aac_320' | 'mute' | 'silent';
  sampleRate: number;
  forceStereo: boolean;
  builtIn: boolean;
}

// A1 (2026-09-25): tăng từ 4 lên 6 quy trình song song theo yêu cầu người dùng, đã xác nhận
// SystemLoadGovernor và maxGlobalMergeJobs (trần ghép ĐỒNG THỜI thật, vẫn giữ nguyên 1-4) không phụ
// thuộc số lane — chỉ tăng số dự án có thể CẤU HÌNH/xếp hàng song song.
export type DownloadLaneId =
  | 'download-1'
  | 'download-2'
  | 'download-3'
  | 'download-4'
  | 'download-5'
  | 'download-6';
export type MergeLaneId = 'merge-1' | 'merge-2' | 'merge-3' | 'merge-4' | 'merge-5' | 'merge-6';
export type DownloadCodecPreference = 'auto' | 'h264' | 'hevc' | 'vp9' | 'av1';
export type DownloadContainerPreference = 'auto' | 'mp4' | 'mkv';
export type DownloadCompatibilityMode =
  | 'source'
  | 'capcut_sdr_1080p'
  | 'capcut_sdr_2k';

export type AppFontSize = 'medium' | 'large' | 'xlarge';

export type PostMergeSourceCleanupMode = 'ask' | 'auto_trash' | 'keep';

export type SourceCleanupKeptReason =
  | 'shared_incomplete_project'
  | 'capcut_draft_reference'
  | 'locked_or_busy'
  | 'not_tubmedia_link_file'
  | 'protected_output_file';

export interface SourceCleanupKeptItem {
  path: string;
  name: string;
  bytes: number;
  reason: SourceCleanupKeptReason;
  reasonLabel: string;
}

export interface SourceCleanupPreview {
  projectId: string;
  eligible: boolean;
  canTrash: boolean;
  blockedReason: string | null;
  eligibleCount: number;
  eligibleBytes: number;
  recycleBinMaxBytes: number | null;
  keptItems: SourceCleanupKeptItem[];
}

export interface SourceCleanupResult {
  projectId: string;
  trashedCount: number;
  trashedBytes: number;
  keptItems: SourceCleanupKeptItem[];
  blockedReason: string | null;
}

export type MergeCpuLimitMode = 'auto' | '30' | '50' | '70' | 'unlimited';

export interface AppSettings {
  theme: 'system' | 'light' | 'dark';
  language: 'vi';
  fontSize: AppFontSize;
  reduceMotion: boolean;
  minimizeToTray: boolean;
  /** Mở app thì tự đưa tác vụ dở về hàng chờ (mặc định tắt: hỏi người dùng trước). */
  autoResumeInterruptedOnStartup: boolean;
  /** "Không nhắc lại cho danh sách này": { mã danh sách → thư mục tạm lúc tắt nhắc } (Đợt 2, 2026-10-02). */
  dismissedSharedTempWarnings: Record<string, string>;
  startWithWindows: boolean;
  closeBehavior: 'ask' | 'pause_and_exit' | 'cancel_and_exit' | 'tray';
  defaultSourceFolder: string;
  defaultTempFolder: string;
  defaultOutputFolder: string;
  defaultQualityProfileId: string;
  defaultResourceProfileId: string;
  verificationLevel: VerificationLevel;
  sourceCachePolicy: 'forever' | 'days' | 'project_complete' | 'manual';
  sourceCacheDays: number;
  /** 1.7.7 (V15): dọn video nguồn vào Thùng rác sau khi ghép xong thành phẩm và hậu kiểm đạt. Lưu ngoài khối 'app'. */
  postMergeSourceCleanupMode: PostMergeSourceCleanupMode;
  logRetentionDays: number;
  appUpdateChannel: 'stable' | 'beta';
  toolUpdateChannel: 'stable' | 'beta';
  autoCheckAppUpdates: boolean;
  autoCheckToolUpdates: boolean;
  toolManifestUrl: string;
  appFeedUrl: string;
  ytdlpPath: string;
  ffmpegPath: string;
  ffprobePath: string;
  aria2cPath: string;
  cookiesFilePath: string;
  cookiesBrowser: 'none' | 'chrome' | 'edge' | 'firefox';
  cookiesBrowserProfile: string;
  proxy: string;
  rateLimit: string;
  useAria2c: boolean;
  aria2Connections: number;
  /** Không còn được hàng đợi đọc (từ 1.3.0). Trần tổng video tải cùng lúc giờ tự dò theo máy: automaticGlobalDownloadCap. Giữ
   * khóa để bản cũ quay lui vẫn đọc được cài đặt. */
  maxGlobalDownloadWorkers: number;
  /** Chỉ dùng khi downloadFragmentsAuto = false. */
  downloadConcurrentFragments: number;
  /** 2026-10-24: true = số mảnh tải mỗi video tự dò theo máy (recommendedConcurrentFragments). Lưu ngoài khối 'app'. */
  downloadFragmentsAuto: boolean;
  /** Đề xuất A (2026-10-24): tự tận dụng phần trống (thêm video khi ít danh sách, thêm mảnh khi ít video), tự lùi theo tốc độ
   * thật / độ bận ổ / 429-403. Lưu ngoài khối 'app'. */
  downloadAdaptiveBoost: boolean;
  // A1 (2026-09-25): tăng từ 4 lên 6 — chỉ số DỰ ÁN CẤU HÌNH song song, KHÔNG phải số ghép chạy đồng
  // thời thật (đó vẫn là maxGlobalMergeJobs, cố tình giữ nguyên 1-4 theo khuyến nghị phần cứng).
  downloadLaneCount: 1 | 2 | 3 | 4 | 5 | 6;
  mergeLaneCount: 1 | 2 | 3 | 4 | 5 | 6;
  maxGlobalMergeJobs: 1 | 2 | 3 | 4;
  /** Giới hạn % CPU cứng ở tầng nhân Windows cho FFmpeg ghép/chuẩn hoá (lưu ngoài khối 'app' trong app_extra). */
  mergeCpuLimitMode?: MergeCpuLimitMode;
  /** Lag bước 1 (2026-10-12): số danh sách tải chạy "full" cùng lúc — 0 = tự động theo máy, 1–6 = đúng số đã chọn. Lưu
   * ngoài khối 'app' (EXTRA_SETTING_KEYS) để quay lui bản cũ không hỏng. */
  maxConcurrentDownloadLists: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  downloadCompatibilityMode: DownloadCompatibilityMode;
  /** ADAPTIVE_SETTINGS_HOTFIX8_CONTRACT: optional for backward-compatible saved settings. */
  downloadEditCopyMode?: 'off' | 'capcut_sdr_1080p' | 'capcut_sdr_2k';
  downloadMinHeight: number;
  downloadMaxHeight: number;
  downloadMinFps: number;
  downloadMaxFps: number;
  downloadCodecPreference: DownloadCodecPreference;
  downloadContainerPreference: DownloadContainerPreference;
  downloadMinVideoBitrateKbps: number;
  downloadVideoBitrateKbps: number;
  downloadMinAudioBitrateKbps: number;
  downloadAudioBitrateKbps: number;
  downloadAllowBelowMinimum: boolean;
  downloadVerifyEntireFile: boolean;
  progressRefreshMs: number;
  /** Giai đoạn 6 mục 7 (2026-09-24): mẫu đặt tên tệp cho Tải nhanh — {title}/{channel}/{date}/{id}. */
  quickDownloadFilenameTemplate: string;
}

export interface HardwareProfile {
  platform: string;
  release: string;
  architecture: string;
  hostname: string;
  physicalCpuCount: number;
  logicalCpuCount: number;
  cpuModel: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  gpuAdapters: Array<{ name: string; memoryBytes: number | null; driverVersion: string | null }>;
  disks: Array<{
    device: string;
    mount: string;
    type: 'ssd' | 'hdd' | 'unknown';
    totalBytes: number;
    freeBytes: number;
  }>;
  detectedAt: string;
}


// A1 (2026-09-25): tăng từ 4 lên 6 danh sách/quy trình song song — bảng đề xuất theo phần cứng cũng cần
// phủ tới 6 (xem thêm plan(5,...)/plan(6,...) mới ở hardware-recommendation.ts).
export interface DownloadConcurrencyPlan {
  listCount: 1 | 2 | 3 | 4 | 5 | 6;
  workersPerList: number;
  globalWorkers: number;
  fullVerificationWorkers: number;
  note: string;
}

export interface DownloadConcurrencyRecommendation {
  recommendedConcurrentLists: 1 | 2 | 3 | 4 | 5 | 6;
  recommendedPerListWorkers: number;
  recommendedSingleListWorkers: number;
  recommendedGlobalWorkers: number;
  maximumSafeGlobalWorkers: number;
  recommendedConcurrentFragments: number;
  recommendedAria2Connections: number;
  summary: string;
  warnings: string[];
  plans: DownloadConcurrencyPlan[];
}

export interface ToolUpdateCheck {
  name: 'yt-dlp' | 'ffmpeg' | 'ffprobe' | 'ffplay' | 'aria2c';
  currentVersion: string | null;
  latestVersion: string;
  available: boolean;
  source: string;
  publishedAt: string | null;
}

export interface ToolStatus {
  name: 'yt-dlp' | 'ffmpeg' | 'ffprobe' | 'ffplay' | 'aria2c';
  available: boolean;
  executablePath: string | null;
  version: string | null;
  source: 'bundled' | 'managed' | 'local' | 'path' | null;
  capabilities: string[];
  health: 'healthy' | 'warning' | 'broken';
  error: string | null;
  lastCheckedAt: string | null;
  /** #4 (2026-10-05): lý do NVENC không dùng được (chỉ ffmpeg); null/không có nếu NVENC dùng được hoặc không có. */
  gpuEncoderIssue?: GpuEncoderIssue | null;
}

export interface SystemStats {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  memoryPercent: number;
  disks: Array<{ mount: string; freeBytes: number; totalBytes: number; usedPercent: number }>;
  activeProcesses: number;
  activeJobs: number;
  downloadSpeedBytes: number;
  encodeFps: number;
  /** VẤN ĐỀ 2 mục 1 (2026-09-22): true khi bộ điều tiết CPU đang tạm hoãn tác vụ mới vì máy đang bận. */
  systemLoadThrottled: boolean;
  /** Hướng B 429: các nền tảng đang nghỉ / đã dừng / đang tăng dần lại vì HTTP 429 — huy hiệu "Đang chờ do giới hạn …". */
  rateLimitWaits: RateLimitWaitState[];
  /** Lag bước 1: danh sách tải / quy trình ghép đang chờ lượt và trần đang áp dụng. */
  laneWaits: LaneWaitState;
  quickDownloadActive?: boolean;
  quickDownloadPaused?: boolean;
  sampledAt: string;
}

export interface LaneWaitState {
  downloadLists: string[];
  mergeWorkflows: string[];
  downloadListCap: number;
  mergeWorkflowCap: number;
}

export interface RateLimitWaitState {
  platform: string;
  label: string;
  /** Epoch ms lúc tự tiếp tục; null khi đã dừng hẳn hoặc đang tăng dần lại. */
  resumeAt: number | null;
  stopped: boolean;
  strikes: number;
  /** Số video tối đa của nền tảng chạy cùng lúc trong lúc tăng dần lại sau khi tự tiếp tục; null = không giới hạn tạm. */
  rampLimit: number | null;
}


export type AppUpdateState =
  | 'idle'
  | 'disabled'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error';

export interface AppUpdateReleaseInfo {
  version: string;
  releaseDate: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
}

export interface AppUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

/** Việc đang chạy lúc người dùng bấm "khởi động lại để cài bản mới" — để hỏi lại trước khi dừng (2026-10-24). */
export interface AppUpdateActiveWork {
  /** Số tác vụ hàng đợi đang chạy (tải, cắt, ghép…). */
  queueJobs: number;
  /** Tải nhanh đang chạy. */
  quickDownload: boolean;
  /** Tiến trình công cụ khác còn chạy (yt-dlp, FFmpeg…) ngoài hai loại trên. */
  otherProcesses: number;
}

export interface AppUpdateStatus {
  state: AppUpdateState;
  currentVersion: string;
  channel: AppSettings['appUpdateChannel'];
  supported: boolean;
  checkedAt: string | null;
  message: string | null;
  info: AppUpdateReleaseInfo | null;
  progress: AppUpdateProgress | null;
  error: string | null;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  module: string;
  projectId?: string;
  jobId?: string;
  attemptId?: string;
  eventCode: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface QualityDecision {
  action: QualityAction;
  reasons: string[];
  target: {
    width: number;
    height: number;
    fps: number;
    videoCodec: string;
    pixelFormat: string;
    audioCodec: string | null;
    sampleRate: number | null;
    channels: number | null;
    hdr: boolean;
  };
}

export type WorkbenchSlot = DownloadLaneId | MergeLaneId;

export interface WorkbenchStorageSummary {
  slot: WorkbenchSlot;
  projectId: string | null;
  downloadedBytes: number;
  downloadedFileCount: number;
  temporaryBytes: number;
  temporaryFileCount: number;
  finalBytes: number;
  finalFileCount: number;
  totalBytes: number;
  scannedAt: string;
}

export interface DownloadLaneInput {
  slot: DownloadLaneId;
  name: string;
  linksText: string;
  outputFolder: string;
  tempFolder: string;
  resourceProfileId: string;
}

export interface DownloadLaneDraftInput extends DownloadLaneInput {
  downloadWorkers: number;
}

export interface DownloadMergeInput {
  slot: MergeLaneId;
  name: string;
  linksText: string;
  sourceFolder: string;
  tempFolder: string;
  outputFolder: string;
  finalFileName: string;
  qualityProfileId: string;
  resourceProfileId: string;
  exportTimelineTxt: boolean;
  /** TUBMEDIA TIMELINE ONLY CONTRACT HOTFIX12 */
  timelineOnly?: boolean;
  /** Giai đoạn 6 mục 4: preset xuất theo nền tảng (chỉ đổi tỉ lệ khung hình, mặc định 'original'). */
  aspectRatio?: LocalCutAspectRatio;
}

export interface WorkbenchSlotState {
  slot: WorkbenchSlot;
  project: Project | null;
  items: ProjectItem[];
  jobs: QueueJob[];
}

export interface WorkbenchState {
  downloadLanes: WorkbenchSlotState[];
  mergeLanes: WorkbenchSlotState[];
}

export type AttentionSeverity = 'info' | 'success' | 'warning' | 'error' | 'neutral';
/** Mục 5 (2026-10-02): một tệp trong khu cách ly của danh sách (<ổ>:\Tubmedia\quarantine\<tên (mã)>). */
export type QuarantineItemKind = 'outdated-source' | 'invalid-file';

export interface QuarantineItem {
  id: string;
  projectId: string | null;
  jobId: string | null;
  sourceId: string | null;
  kind: QuarantineItemKind;
  originalPath: string;
  quarantinePath: string;
  bytes: number;
  reason: string;
  createdAt: string;
  replacementPath: string | null;
  replacedAt: string | null;
  deletedAt: string | null;
}

export interface QuarantineOverviewItem extends QuarantineItem {
  projectName: string | null;
  /** false = tệp không còn trên ổ (ví dụ đã xóa bằng File Explorer). */
  exists: boolean;
}

export interface QuarantineDriveUsage {
  root: string;
  quarantineBytes: number;
  freeBytes: number | null;
  totalBytes: number | null;
}

export interface LegacyQuarantineFolder {
  path: string;
  files: number;
  bytes: number;
}

export interface QuarantineOverview {
  items: QuarantineOverviewItem[];
  totalBytes: number;
  drives: QuarantineDriveUsage[];
  warnings: string[];
  legacyFolders: LegacyQuarantineFolder[];
}

export interface QuarantineDeleteOutcome {
  id: string;
  ok: boolean;
  message?: string;
}

export interface AttentionNotice {
  id: string;
  severity: AttentionSeverity;
  title: string;
  message: string;
  projectId?: string;
  jobId?: string;
  code?: string;
  steps?: string[];
  sticky?: boolean;
  /** 2026-10-27: nguyên nhân NGẮN của lỗi tác vụ ("Video đã bị xoá khỏi YouTube") — thông báo gộp liệt kê theo lý do. */
  reason?: string;
}

export interface CookieConfigurationStatus {
  mode: 'none' | 'browser' | 'file' | 'pasted';
  label: string;
  browser: AppSettings['cookiesBrowser'];
  browserProfile: string;
  filePath: string;
  managed: boolean;
  /** Sau khi lưu cookies: số video bị chặn đã được chạy lại vì cookies THẬT SỰ đổi (0 nếu lưu lại cookies cũ). */
  resumedBlockedJobs?: number;
  /** 2026-10-27: kết quả kiểm cookie với YouTube ngay lúc thêm (dán / chọn tệp). Không có khi lấy từ trình duyệt. */
  check?: CookieCheckResult;
}

/** Kiểm cookie YouTube lúc thêm: còn dùng được không, của tài khoản nào, hạn ghi trong tệp. */
export interface CookieCheckResult {
  /** valid = YouTube nhận là đã đăng nhập; invalid = không dùng được; unknown = chưa kiểm được (mạng, 429…). */
  state: 'valid' | 'invalid' | 'unknown';
  reason: string | null;
  accountName: string | null;
  channelHandle: string | null;
  /** Hạn sớm nhất của cookie đăng nhập ghi trong tệp (ISO) — hạn THẬT có thể ngắn hơn nhiều. */
  fileExpiresAt: string | null;
  checkedAt: string;
}

/**
 * Một hồ sơ Chrome/Edge có thật trên máy, đọc từ `Local State` của trình duyệt — dùng để người dùng
 * chọn ĐÚNG tài khoản thay vì gõ tay tên thư mục kỹ thuật (Sự cố 2026-09-25: máy có nhiều hồ sơ thì
 * để trống sẽ lấy nhầm hồ sơ "dùng gần nhất trong Chrome", không phải hồ sơ người dùng nghĩ tới).
 */
export interface BrowserProfileOption {
  /** Tên thư mục kỹ thuật thật, dùng làm giá trị `cookiesBrowserProfile` (vd "Profile 1"). */
  id: string;
  /** Tên hiển thị thân thiện, ưu tiên tên hồ sơ + email tài khoản (vd "Duy — ten@gmail.com"). */
  label: string;
  /** Hồ sơ Chrome đang coi là "dùng gần nhất" — gợi ý mặc định hợp lý nếu người dùng chưa từng chọn. */
  isLastUsed: boolean;
}

/** Trạng thái kết nối Google Drive bằng Tài khoản dịch vụ (Service Account JSON) để tải tệp riêng tư. */
export interface GoogleDriveAuthStatus {
  configured: boolean;
  clientEmail: string;
  projectId: string;
  keyIdHint: string;
  encrypted: boolean;
  updatedAt: string | null;
}

export interface GoogleDriveConnectionCheck {
  ok: boolean;
  message: string;
  clientEmail: string;
}
