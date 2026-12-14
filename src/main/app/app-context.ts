import { app, safeStorage } from 'electron';
import { join, parse } from 'node:path';
import { AppDatabase } from '../database/database.js';
import { ProjectRepository } from '../database/repositories/project-repository.js';
import { SettingsRepository } from '../database/repositories/settings-repository.js';
import { ItemRepository } from '../database/repositories/item-repository.js';
import { QueueRepository } from '../database/repositories/queue-repository.js';
import { LogRepository } from '../database/repositories/log-repository.js';
import { MediaSourceRepository } from '../database/repositories/media-source-repository.js';
import { QuarantineRepository } from '../database/repositories/quarantine-repository.js';
import { Logger } from '../logging/logger.js';
import { PathService } from '../storage/path-service.js';
import { HardwareService } from '../settings/hardware-service.js';
import { SettingsService } from '../settings/settings-service.js';
import { ProjectService } from '../projects/project-service.js';
import { InputService } from '../input/input-service.js';
import { ProcessManager } from '../processes/process-manager.js';
import { ToolManager } from '../tools/tool-manager.js';
import { MediaAnalyzer } from '../media/media-analyzer.js';
import { FileVerifier } from '../media/file-verifier.js';
import { QuarantineService } from '../media/quarantine-service.js';
import { readDevelopmentEnvironment } from '../runtime/development-environment.js';
import { DownloadEngine } from '../downloader/download-engine.js';
import { GoogleDriveService } from '../downloader/google-drive-service.js';
import { ClipEngine } from '../clips/clip-engine.js';
import { NormalizeEngine } from '../normalize/normalize-engine.js';
import { TimelineService } from '../merge/timeline-service.js';
import { MergeEngine } from '../merge/merge-engine.js';
import { QueueManager } from '../queue/queue-manager.js';
import { SystemStatsService } from '../system/system-stats-service.js';
import { BackupService } from '../backups/backup-service.js';
import { ToolUpdateService } from '../updates/tool-update-service.js';
import { AppUpdateService } from '../updates/app-update-service.js';
import { WorkbenchService } from '../workbench/workbench-service.js';
import { SenderValidator } from '../security/sender-validator.js';
import { CookieService } from '../cookies/cookie-service.js';
import { cleanupTemporaryArtifacts } from '../files/temporary-cleanup.js';
import { setFileLockRetryLogger } from '../files/non-conflicting-path.js';
import { defaultYtDlpRuntimeTemp } from '../processes/ytdlp-runtime-temp.js';
import { buildCleanupProtection } from '../files/cleanup-protection.js';
import { QuickDownloadService } from '../download/quick-download-service.js';
import { PreviewFrameService } from '../download/preview-frame-service.js';
import { logMigrationReports } from '../database/migration-report.js';
import { CookieJarStore } from '../cookies/cookie-jar-store.js';
import { createDiskKindLookup } from '../settings/disk-kind-lookup.js';
import { AutoErrorReporter } from '../diagnostics/auto-error-report.js';
import { BridgeInboxService } from '../automation/bridge-inbox-service.js';
import { APP_BUILD_COMMIT } from '@shared/constants/build-info.js';

/** P2: chỉ có giá trị khi chạy e2e từ mã nguồn (xem development-environment.ts); bản đóng gói luôn undefined. */
const E2E_DRIVE_ROOT = readDevelopmentEnvironment(process.env, app.isPackaged).e2eDriveRoot;
const E2E_RATE_LIMIT_WAIT_MS = readDevelopmentEnvironment(process.env, app.isPackaged).e2eRateLimitWaitMs;
const E2E_GLOBAL_DOWNLOAD_CAP = readDevelopmentEnvironment(process.env, app.isPackaged).e2eGlobalDownloadCap;

export class AppContext {
  public readonly userData = app.getPath('userData');
  public readonly database = new AppDatabase(join(this.userData, 'database', 'studio.sqlite'));
  public readonly projectRepo = new ProjectRepository(this.database.db);
  public readonly settingsRepo = new SettingsRepository(this.database.db);
  public readonly itemRepo = new ItemRepository(this.database.db);
  public readonly queueRepo = new QueueRepository(this.database.db);
  public readonly logRepo = new LogRepository(this.database.db);
  public readonly sourceRepo = new MediaSourceRepository(this.database.db);
  public readonly logger = new Logger(this.logRepo, join(this.userData, 'logs'));
  /** 1.8.0: tự động lưu báo cáo JSON cho lỗi của chính ứng dụng (không mở hộp thoại). */
  public readonly autoErrorReports = new AutoErrorReporter(
    join(this.userData, 'diagnostics', 'auto-reports'),
    () => ({ appVersion: app.getVersion(), buildCommit: APP_BUILD_COMMIT })
  );
  public readonly paths = new PathService();
  public readonly hardware = new HardwareService();
  public readonly settings = new SettingsService(this.settingsRepo, this.hardware, this.logger);
  /** Một kho cookies dùng chung: bản sao tạm cho yt-dlp + trạng thái "app ghi lần cuối" (Đợt 1 mục 3). */
  public readonly cookieJar = new CookieJarStore(join(this.userData, 'security'));
  public readonly googleDrive = new GoogleDriveService(this.userData, {
    cipher: {
      available: () => {
        try {
          return safeStorage.isEncryptionAvailable();
        } catch {
          return false;
        }
      },
      encrypt: (plainText: string) => safeStorage.encryptString(plainText).toString('base64'),
      decrypt: (cipherText: string) => safeStorage.decryptString(Buffer.from(cipherText, 'base64'))
    }
  });
  public readonly cookies = new CookieService(this.userData, this.settings, this.cookieJar);
  public readonly projects = new ProjectService(this.projectRepo, this.paths);
  public readonly input = new InputService(this.itemRepo);
  public readonly processes = new ProcessManager(this.logger);
  public readonly tools = new ToolManager(
    this.processes,
    this.logger,
    () => this.settings.get(),
    process.resourcesPath,
    this.userData,
    app.getAppPath(),
    app.isPackaged
  );
  public readonly analyzer = new MediaAnalyzer(this.processes, this.tools);
  public readonly verifier = new FileVerifier(this.analyzer, this.processes, this.tools);
  public readonly quickDownload = new QuickDownloadService(
    this.processes,
    this.tools,
    this.verifier,
    this.logger,
    join(this.userData, 'quick-download'),
    this.settings
  );
  // Giai đoạn 3 (2026-09-23): dịch vụ riêng, không trạng thái — chỉ trích 1 khung hình rồi tự dọn dẹp,
  // không dùng chung máy trạng thái tạm dừng/khôi phục của QuickDownloadService (không cần thiết cho
  // một tác vụ "bắn một phát rồi xong").
  public readonly previewFrame = new PreviewFrameService(this.processes, this.tools, this.settings, this.logger);
  public readonly quarantineRepo = new QuarantineRepository(this.database.db);
  public readonly quarantine = new QuarantineService(this.logger, {
    items: this.quarantineRepo,
    projects: this.projectRepo,
    // P2: bài e2e đặt gốc ổ đĩa giả trong thư mục tạm của bài — không bao giờ tạo <ổ thật>\Tubmedia khi chạy kiểm thử.
    ...(E2E_DRIVE_ROOT ? { rootOf: () => E2E_DRIVE_ROOT } : {})
  });
  public readonly downloader = new DownloadEngine(
    this.processes,
    this.tools,
    this.sourceRepo,
    this.projectRepo,
    this.settings,
    this.analyzer,
    this.verifier,
    this.quarantine,
    this.logger
  );
  public readonly clips = new ClipEngine(this.tools, this.processes, this.verifier, this.quarantine, this.analyzer);
  public readonly normalizer = new NormalizeEngine(
    this.tools,
    this.processes,
    this.analyzer,
    this.verifier,
    this.quarantine,
    this.logger
  );
  public readonly timeline = new TimelineService(this.analyzer);
  public readonly merger = new MergeEngine(
    this.tools,
    this.processes,
    this.analyzer,
    this.verifier,
    this.normalizer,
    this.timeline,
    this.quarantine
  );
  public readonly queue = new QueueManager(
    this.queueRepo,
    this.projectRepo,
    this.itemRepo,
    this.sourceRepo,
    this.settings,
    this.downloader,
    this.clips,
    this.merger,
    this.processes,
    this.logger,
    () => this.tools.requiredReady()
  );
  public readonly backups = new BackupService(this.database, join(this.userData, 'backups'), this.logger);
  public readonly toolUpdates = new ToolUpdateService(
    this.tools,
    this.settings,
    join(this.userData, 'tools'),
    this.logger,
    this.processes
  );
  public readonly appUpdates: AppUpdateService;
  private readonly extraActiveWorkProbes = new Map<string, () => boolean>();
  public readonly workbench = new WorkbenchService(
    this.projectRepo,
    this.projects,
    this.input,
    this.queue,
    this.tools,
    this.settings,
    this.logger,
    this.sourceRepo
  );
  public readonly bridge = new BridgeInboxService({
    projectRepo: this.projectRepo,
    projects: this.projects,
    input: this.input,
    queue: this.queue,
    sources: this.sourceRepo,
    settings: this.settings,
    logger: this.logger,
    paths: this.paths
  });
  public readonly sender = new SenderValidator();
  public readonly systemStats = new SystemStatsService(
    this.queue,
    this.processes,
    () => {
      const s = this.settings.get();
      return [s.defaultSourceFolder, s.defaultTempFolder, s.defaultOutputFolder].map((x) => parse(x).root || x);
    },
    () => {
      const current = this.quickDownload.currentStatus();
      const paused = current?.phase === 'paused';
      return {
        active: this.quickDownload.isActive() && !paused,
        paused
      };
    }
  );
  public constructor(prepareForAppUpdate: () => Promise<void> = () => Promise.resolve()) {
    setFileLockRetryLogger((event) => {
      this.logger.warn(
        'files',
        'FILE_COMMIT_LOCK_RETRY',
        `Tệp ${event.fileName} đang bận (${event.errorCode}) khi ${event.operation} — thử lại lần ${event.retryAttempt}/${event.maxRetries} sau ${event.delayMs} ms.`,
        {
          ...(event.jobId ? { jobId: event.jobId } : {}),
          ...(event.projectId ? { projectId: event.projectId } : {}),
          metadata: {
            operation: event.operation,
            fileName: event.fileName,
            errorCode: event.errorCode,
            retryAttempt: event.retryAttempt,
            maxRetries: event.maxRetries,
            delayMs: event.delayMs,
            sourcePath: event.sourcePath,
            targetPath: event.targetPath
          }
        }
      );
    });
    this.tools.setRequiredRepairHandler(() => this.toolUpdates.repairRequired());
    this.tools.setSystemLoadProvider(() => ({
      cpuPercent: Math.round(this.systemStats.lastCpuPercent()),
      activeJobs: this.queue.activeCount()
    }));
    // Mọi nơi chạy yt-dlp có cookies đều mượn bản sao tạm từ CÙNG một kho (cookie-jar-store.ts).
    this.downloader.setCookieJar(this.cookieJar);
    this.quickDownload.setCookieJar(this.cookieJar);
    this.downloader.setGoogleDrive(this.googleDrive);
    this.quickDownload.setGoogleDrive(this.googleDrive);
    this.previewFrame.setCookieJar(this.cookieJar);
    this.queue.setCookieJar(this.cookieJar);
    // 2026-11-02 (chống lag): loại ổ thật (HDD/SSD) của máy đang chạy cho ngưỡng ổ bận.
    const diskKindOf = createDiskKindLookup(() => this.settings.detectHardware());
    this.queue.setDiskKindLookup(diskKindOf);
    this.quickDownload.setDiskKindLookup(diskKindOf);
    this.quickDownload.setSharedRateLimits({
      gate: () => this.queue.sharedRateLimitGate(),
      activeOfPlatform: (platform) => this.queue.countActiveDownloadsOfPlatform(platform)
    });
    // 1.8.0: không dò định dạng khi nền tảng đang bị 429/chặn bot; tự lưu báo cáo khi lỗi ứng dụng.
    this.downloader.setFormatProbeBlockedCheck((platform) =>
      this.queue.sharedRateLimitGate().isBlocked(platform, Date.now())
    );
    const reportAppFault = (input: Parameters<AutoErrorReporter['record']>[0]): void => {
      void this.autoErrorReports.record(input);
    };
    this.queue.setAppFaultReporter(reportAppFault);
    this.downloader.setAppFaultReporter(reportAppFault);
    if (E2E_RATE_LIMIT_WAIT_MS !== undefined) this.queue.setRateLimitWaitOverrideMs(E2E_RATE_LIMIT_WAIT_MS);
    if (E2E_GLOBAL_DOWNLOAD_CAP !== undefined) this.queue.setGlobalDownloadCapOverride(E2E_GLOBAL_DOWNLOAD_CAP);
    this.appUpdates = new AppUpdateService(
      this.settings,
      this.queue,
      this.backups,
      this.logger,
      prepareForAppUpdate,
      () => this.activeWorkSummary()
    );
  }

  public registerActiveWorkProbe(name: string, probe: () => boolean): void {
    this.extraActiveWorkProbes.set(name, probe);
  }

  public activeWorkSummary(): { queueJobs: number; quickDownload: boolean; otherProcesses: number } {
    // Tiến trình công cụ của hàng đợi và Tải nhanh đã nằm trong hai mục đầu; gom thêm các dịch vụ nền khác.
    const queueJobs = this.queue.activeCount();
    const quickDownload = this.quickDownload.isActive();
    let extraActive = this.toolUpdates.isActive() ? 1 : 0;
    for (const probe of this.extraActiveWorkProbes.values()) {
      if (probe()) extraActive += 1;
    }
    const rawProcesses = queueJobs === 0 && !quickDownload ? this.processes.count() : 0;
    return { queueJobs, quickDownload, otherProcesses: Math.max(extraActive, rawProcesses) };
  }

  public activeWorkCount(): number {
    const summary = this.activeWorkSummary();
    return summary.queueJobs + (summary.quickDownload ? 1 : 0) + summary.otherProcesses;
  }
  public initialize(): void {
    // Trước mọi bước khác và trước khi đăng ký IPC: tác vụ có lúc mở app (chỉ những tác vụ này mới bị giữ "dở dang").
    this.queue.markAppOpened();
    this.settings.initialize();
    logMigrationReports(this.database.migrationReports, this.logger);
    // Bản sao cookies tạm còn sót khi app bị tắt ngang giữa lượt yt-dlp: xóa (chứa cookies — không để lại).
    void this.cookieJar.cleanupStaleRuns();
    const recoveredMergeTransitions = this.queueRepo.recoverLegacyVerifiedMergeTransitionFailures();
    for (const projectId of recoveredMergeTransitions.projectIds) {
      const jobs = this.queueRepo.list(projectId);
      if (jobs.length > 0 && jobs.every((job) => ['completed', 'skipped'].includes(job.status))) {
        this.projectRepo.setStatus(projectId, 'completed');
      }
    }
    if (recoveredMergeTransitions.jobs > 0) {
      this.logger.info(
        'queue',
        'LEGACY_VERIFIED_MERGE_TRANSITION_RECONCILED',
        `Đã tự hòa giải ${recoveredMergeTransitions.jobs} tác vụ ghép cũ: thành phẩm đã được hậu kiểm hợp lệ nên không còn hiển thị như lỗi mới khi mở ứng dụng.`,
        { metadata: { projectIds: recoveredMergeTransitions.projectIds } }
      );
    }
    void this.quickDownload.recover().catch((error: unknown) => {
      this.logger.warn(
        'quick-download',
        'QUICK_DOWNLOAD_RECOVERY_WARNING',
        `Không thể khôi phục trạng thái Tải nhanh: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    // Thư mục tạm riêng của yt-dlp sót lại khi phiên trước bị tắt đột ngột (xem ytdlp-runtime-temp.ts).
    void defaultYtDlpRuntimeTemp
      .sweepUnused()
      .then((removed) => {
        if (removed > 0) {
          this.logger.info('cleanup', 'YTDLP_RUNTIME_TEMP_CLEANED', `Đã dọn ${removed} thư mục tạm yt-dlp còn sót từ phiên trước.`);
        }
      })
      .catch(() => undefined);
    const logRetentionDays = this.settings.get().logRetentionDays;
    this.logRepo.prune(logRetentionDays);
    this.logger.pruneFiles(logRetentionDays);
    const legacyFolders = this.projectRepo
      .list()
      // Mục 5 (2026-10-02): thư mục cách ly cũ không bị dọn nữa; nếu còn tệp thì chỉ báo (kèm "Mở thư mục").
      .map((project) => join(project.outputFolder, '_normalized'));
    const protection = buildCleanupProtection({
      projects: this.projectRepo.list(true),
      settings: this.settings.get(),
      jobs: this.queueRepo.list(),
      sourceFiles: this.sourceRepo.listSourceFiles()
    });
    void Promise.all(legacyFolders.map((folder) => cleanupTemporaryArtifacts(folder, [], false, protection)))
      .then((reports) => {
        const removedFiles = reports.reduce((sum, report) => sum + report.removedFiles, 0);
        const removedDirectories = reports.reduce((sum, report) => sum + report.removedDirectories, 0);
        if (removedFiles + removedDirectories > 0) {
          this.logger.info(
            'cleanup',
            'LEGACY_OUTPUT_TEMP_CLEANED',
            `Đã tự dọn ${removedFiles} tệp và ${removedDirectories} thư mục tạm còn sót trong thư mục thành phẩm từ phiên bản cũ.`
          );
        }
      })
      .catch((error: unknown) => {
        this.logger.warn(
          'cleanup',
          'LEGACY_OUTPUT_TEMP_CLEANUP_WARNING',
          `Không thể dọn hết thư mục tạm cũ khi khởi động: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    const repairedSources = this.sourceRepo.clearCorruptedMetadata();
    const repairedJobs = this.queueRepo.repairCorruptedDisplayNames();
    if (repairedSources + repairedJobs > 0) {
      this.logger.info(
        'database',
        'CORRUPTED_TEXT_REPAIRED',
        `Đã dọn ${repairedSources} metadata nguồn và ${repairedJobs} tên tiến trình bị lỗi bảng mã từ phiên bản cũ.`
      );
    }
  }
}
