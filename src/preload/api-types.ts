import type {
  AppSettings,
  AppUpdateActiveWork,
  AppUpdateStatus,
  AttentionNotice,
  BrowserProfileOption,
  CookieConfigurationStatus,
  GoogleDriveAuthStatus,
  GoogleDriveConnectionCheck,
  DownloadLaneDraftInput,
  DownloadLaneInput,
  DownloadMergeInput,
  HardwareProfile,
  LogEntry,
  MediaInfo,
  ParsedInputLine,
  Project,
  ProjectCreateInput,
  ProjectItem,
  QualityProfile,
  QuarantineDeleteOutcome,
  QuarantineOverview,
  QueueJob,
  ResourceProfile,
  SourceCleanupPreview,
  SourceCleanupResult,
  SystemStats,
  ToolStatus,
  ToolUpdateCheck,
  WorkbenchSlot,
  WorkbenchStorageSummary,
  WorkbenchSlotState,
  WorkbenchState
} from '@shared/types/domain.js';

import type {
  QuarantineEntry,
  QuarantineRestoreOutcome,
  SystemCleanupRequest,
  SystemCleanupStatus
} from '@shared/system-cleanup.js';
import type { QuickDownloadRequest, QuickDownloadStatus } from '@shared/quick-download.js';
import type { ErrorReportStatus } from '@shared/types/error-report.js';
import type { VideoLinkFilterRequest, VideoLinkFilterResult } from '@shared/video-link-filter.js';
import type { CutSuggestion, LocalCutAspectRatio, LocalCutRequest, LocalCutStatus } from '@shared/local-cut.js';
export interface DesktopApi {
  workbench: {
    state(): Promise<WorkbenchState>;
    startDownload(input: DownloadLaneInput): Promise<WorkbenchSlotState>;
    startMerge(input: DownloadMergeInput): Promise<WorkbenchSlotState>;
    saveDownloadDraft(input: DownloadLaneDraftInput): Promise<WorkbenchSlotState>;
    saveMergeDraft(input: DownloadMergeInput): Promise<WorkbenchSlotState>;
    storage(slot: WorkbenchSlot): Promise<WorkbenchStorageSummary>;
    pause(slot: WorkbenchSlot): Promise<WorkbenchSlotState>;
    resume(slot: WorkbenchSlot): Promise<WorkbenchSlotState>;
    cancel(slot: WorkbenchSlot): Promise<WorkbenchSlotState>;
    clearProgress(slot: WorkbenchSlot): Promise<WorkbenchSlotState>;
    clearLogs(slot: WorkbenchSlot): Promise<WorkbenchSlotState>;
    remove(slot: WorkbenchSlot): Promise<WorkbenchSlotState>;
    removeAll(): Promise<{ projectsRemoved: number; jobsRemoved: number }>;
    previewSourceCleanup(projectId: string): Promise<SourceCleanupPreview>;
    runSourceCleanup(projectId: string): Promise<SourceCleanupResult>;
  };
  app: {
    bootstrap(): Promise<{
      settings: AppSettings;
      profiles: { resources: ResourceProfile[]; qualities: QualityProfile[] };
      projects: Project[];
      jobs: QueueJob[];
      tools: ToolStatus[];
      hardware: HardwareProfile;
    }>;
    systemStats(): Promise<SystemStats>;
    showPath(path: string): Promise<string>;
    readClipboard(): Promise<string>;
    writeClipboard(text: string): Promise<boolean>;
  };
  projects: {
    list(): Promise<Project[]>;
    get(id: string): Promise<Project | null>;
    create(input: ProjectCreateInput): Promise<Project>;
    update(input: { id: string } & Partial<ProjectCreateInput>): Promise<Project>;
    archive(id: string): Promise<void>;
    restore(id: string): Promise<void>;
    remove(id: string): Promise<void>;
    duplicate(id: string): Promise<Project>;
  };
  input: {
    parse(text: string): Promise<ParsedInputLine[]>;
    importText(projectId: string, text: string, mode: 'append' | 'replace'): Promise<ProjectItem[]>;
    listItems(projectId: string): Promise<ProjectItem[]>;
    reorder(projectId: string, itemIds: string[]): Promise<ProjectItem[]>;
    removeItems(ids: string[]): Promise<void>;
  };
  cookies: {
    status(): Promise<CookieConfigurationStatus>;
    saveText(text: string): Promise<CookieConfigurationStatus>;
    useBrowser(browser: 'chrome' | 'edge' | 'firefox', profile?: string): Promise<CookieConfigurationStatus>;
    useFile(path: string): Promise<CookieConfigurationStatus>;
    clear(): Promise<CookieConfigurationStatus>;
    listBrowserProfiles(browser: AppSettings['cookiesBrowser']): Promise<BrowserProfileOption[]>;
  };
  googleDrive: {
    status(): Promise<GoogleDriveAuthStatus>;
    saveFile(path: string): Promise<GoogleDriveAuthStatus>;
    saveText(text: string): Promise<GoogleDriveAuthStatus>;
    test(): Promise<GoogleDriveConnectionCheck>;
    clear(): Promise<GoogleDriveAuthStatus>;
  };
  dialogs: {
    chooseFolder(
      defaultPath?: string
    ): Promise<{
      path: string;
      writable: boolean;
      freeBytes: number;
      totalBytes: number;
      warnings: string[];
    } | null>;
    chooseTextFile(): Promise<{ path: string; text: string } | null>;
    chooseCookiesFile(): Promise<string | null>;
    chooseJsonFile(): Promise<string | null>;
    chooseBackupFile(): Promise<string | null>;
    saveTextFile(input: {
      defaultName: string;
      content: string;
      defaultFolder?: string;
    }): Promise<string | null>;
  };
  settings: {
    get(): Promise<AppSettings>;
    update(patch: Partial<AppSettings>): Promise<AppSettings>;
    hardware(): Promise<HardwareProfile>;
    profiles(): Promise<{ resources: ResourceProfile[]; qualities: QualityProfile[] }>;
    saveResourceProfile(profile: ResourceProfile): Promise<ResourceProfile>;
    saveQualityProfile(profile: QualityProfile): Promise<QualityProfile>;
    recommend(): Promise<ResourceProfile>;
  };
  queue: {
    list(): Promise<QueueJob[]>;
    enqueueProject(projectId: string): Promise<QueueJob[]>;
    pauseAll(): Promise<void>;
    resumeAll(): Promise<void>;
    pause(jobId: string): Promise<void>;
    resume(jobId: string): Promise<void>;
    cancel(jobId: string): Promise<void>;
    retry(jobId: string): Promise<void>;
    retryFailed(projectId?: string): Promise<number>;
    /** Số tác vụ chưa xong cần hỏi "Tiếp tục / Để sau" sau khi mở app (chỉ khác 0 ở lần gọi đầu). */
    startupPrompt(): Promise<{ count: number }>;
    /** Chạy lại đúng các tác vụ đang chờ vì app đã đóng giữa chừng (APP_INTERRUPTED). */
    resumeStartupHeld(): Promise<number>;
    remove(
      jobId: string,
      deleteOutput?: boolean
    ): Promise<{
      removed: boolean;
      outputDeleted: boolean;
      outputMissing: boolean;
      outputPath: string | null;
    }>;
    clearFinished(projectId?: string): Promise<number>;
  };
  tools: {
    list(): Promise<ToolStatus[]>;
    healthCheck(): Promise<ToolStatus[]>;
    checkUpdates(): Promise<ToolUpdateCheck[]>;
    update(name: ToolStatus['name']): Promise<void>;
    updateAll(): Promise<ToolStatus[]>;
    repairAll(): Promise<ToolStatus[]>;
    rollback(name: ToolStatus['name']): Promise<void>;
    openFolder(): Promise<string>;
    /** #4: mở trang tải driver chính thức của NVIDIA (địa chỉ cố định ở main, giao diện không truyền URL). */
    openNvidiaDriverPage(): Promise<void>;
  };
  media: {
    // Giai đoạn 6 mục 6 (2026-09-24) — "Xem thông tin tệp": handler đã có sẵn từ trước, chỉ gắn kiểu
    // đúng (MediaInfo, thay cho unknown) để dùng được từ giao diện.
    analyze(path: string): Promise<MediaInfo>;
    verifyFile(path: string, level: 'fast' | 'standard' | 'deep'): Promise<unknown>;
    mergeProject(projectId: string): Promise<QueueJob[]>;
  };
  logs: {
    list(query?: {
      projectId?: string;
      jobId?: string;
      level?: LogEntry['level'];
      module?: string;
      modules?: string[];
      limit?: number;
    }): Promise<LogEntry[]>;
    exportDiagnostics(): Promise<string | null>;
    openFolder(): Promise<string>;
    clear(projectId?: string): Promise<{ removed: number }>;
  };
  errorReport: {
    /** Hỏi nơi lưu .zip rồi chạy nền; null nếu người dùng đóng hộp thoại. */
    start(jobId: string): Promise<ErrorReportStatus | null>;
    status(runId: string): Promise<ErrorReportStatus | null>;
    cancel(runId: string): Promise<ErrorReportStatus | null>;
    /** Mở thư mục chứa tệp .zip vừa xuất (chỉ tệp của lượt đã xong). */
    reveal(runId: string): Promise<void>;
    /** 1.8.0: mở thư mục báo cáo lỗi tự động (userData/diagnostics/auto-reports). */
    openAutoFolder(): Promise<string>;
    /** 1.8.0: ghi nhận lỗi giao diện sập từ ErrorBoundary vào thư mục báo cáo tự động. */
    reportRenderer(input: {
      name?: string;
      message: string;
      stack?: string;
      componentStack?: string;
      supportCode?: string;
    }): Promise<void>;
  };
  backups: {
    create(projectId?: string, includeMedia?: boolean): Promise<string>;
    preview(path: string): Promise<unknown>;
    restore(path: string, mode: 'merge' | 'replace'): Promise<{ projects: number }>;
  };
  systemCleanup: {
    start(input: SystemCleanupRequest): Promise<SystemCleanupStatus>;
    status(runId: string): Promise<SystemCleanupStatus | null>;
    cancel(runId: string): Promise<SystemCleanupStatus | null>;
    openStorageSettings(): Promise<void>;
    quarantineList(): Promise<QuarantineEntry[]>;
    quarantineRestore(ids: string[]): Promise<QuarantineRestoreOutcome[]>;
    /** Mục còn hiệu lực sẽ bị xóa vĩnh viễn trong 2 ngày tới. */
    quarantineExpiring(): Promise<QuarantineEntry[]>;
  };
  quarantine: {
    overview(): Promise<QuarantineOverview>;
    deleteItems(ids: string[]): Promise<QuarantineDeleteOutcome[]>;
  };
  quickDownload: {
    defaults(): Promise<{ outputDirectory: string }>;
    current(): Promise<QuickDownloadStatus | null>;
    recentCompleted(): Promise<QuickDownloadStatus[]>;
    chooseDirectory(currentDirectory?: string): Promise<string | null>;
    start(input: QuickDownloadRequest): Promise<QuickDownloadStatus>;
    status(taskId: string): Promise<QuickDownloadStatus | null>;
    pause(taskId: string): Promise<QuickDownloadStatus | null>;
    resume(taskId: string): Promise<QuickDownloadStatus | null>;
    cancel(taskId: string): Promise<QuickDownloadStatus | null>;
    revealOutput(taskId: string): Promise<boolean>;
    previewFrame(input: { url: string; timestampSeconds: number }): Promise<{ dataUrl: string }>;
  };
  videoFilter: {
    chooseLinksFile(): Promise<{ path: string; text: string } | null>;
    run(input: VideoLinkFilterRequest): Promise<VideoLinkFilterResult>;
    saveReport(input: {
      defaultName: string;
      content: string;
      defaultFolder?: string;
    }): Promise<string | null>;
  };
  localCut: {
    chooseFile(): Promise<string | null>;
    previewFrame(input: {
      filePath: string;
      timestampSeconds: number;
      aspectRatio?: LocalCutAspectRatio;
    }): Promise<{ dataUrl: string }>;
    suggestCutPoints(filePath: string): Promise<CutSuggestion[]>;
    start(input: LocalCutRequest): Promise<LocalCutStatus>;
    status(taskId: string): Promise<LocalCutStatus | null>;
    cancel(taskId: string): Promise<LocalCutStatus | null>;
    revealOutput(taskId: string): Promise<boolean>;
  };
  updates: {
    status(): Promise<AppUpdateStatus>;
    check(): Promise<AppUpdateStatus>;
    download(): Promise<AppUpdateStatus>;
    /** allowActiveWork: chỉ khi người dùng đã xác nhận khởi động lại dù đang có việc chạy. */
    install(options?: { allowActiveWork?: boolean }): Promise<void>;
    activeWork(): Promise<AppUpdateActiveWork>;
    /** Dò ngầm nếu lần dò gần nhất đã cũ (mở trang Cập nhật); true = đã bắt đầu dò. */
    refreshIfStale(): Promise<boolean>;
  };
  events: {
    onQueueChanged(listener: (jobs: QueueJob[]) => void): () => void;
    onJobProgress(listener: (job: QueueJob) => void): () => void;
    onLog(listener: (entry: LogEntry) => void): () => void;
    onSystemStats(listener: (stats: SystemStats) => void): () => void;
    onUpdateStatus(listener: (status: AppUpdateStatus) => void): () => void;
    onAttention(listener: (notice: AttentionNotice) => void): () => void;
    onToolsChanged(listener: (tools: ToolStatus[]) => void): () => void;
  };
}
