import { app, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { NVIDIA_DRIVER_DOWNLOAD_URL } from '@shared/utils/nvenc-diagnosis.js';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IPC } from '@shared/contracts/channels.js';
import { APP_BUILD_COMMIT } from '@shared/constants/build-info.js';
import { runWithWireErrors } from './wire-error.js';
import {
  backupCreateSchema,
  browserCookieSchema,
  listBrowserProfilesSchema,
  clearLogsSchema,
  clearWorkbenchSchema,
  chooseFolderSchema,
  clipboardTextSchema,
  cookieTextSchema,
  googleDriveJsonTextSchema,
  downloadLaneSchema,
  downloadMergeSchema,
  downloadLaneDraftSchema,
  downloadMergeDraftSchema,
  backupRestoreSchema,
  idSchema,
  idsSchema,
  importInputSchema,
  jobIdSchema,
  logQuerySchema,
  parseInputSchema,
  projectCreateSchema,
  projectIdSchema,
  projectUpdateSchema,
  qualityProfileSchema,
  queueRemoveSchema,
  reorderSchema,
  resourceProfileSchema,
  settingsPatchSchema,
  saveTextFileSchema,
  showPathSchema,
  toolNameSchema,
  verifyFileSchema,
  workbenchSlotSchema,
  systemCleanupRequestSchema,
  systemCleanupRunSchema,
  systemCleanupQuarantineRestoreSchema,
  errorReportRunSchema,
  rendererErrorReportSchema,
  quarantineDeleteSchema,
  videoLinkFilterRequestSchema,
  quickDownloadRequestSchema,
  quickDownloadTaskSchema,
  previewFrameRequestSchema,
  localCutPreviewFrameRequestSchema,
  localCutRequestSchema,
  localCutSuggestRequestSchema,
  localCutTaskSchema,
  updateInstallSchema
} from '@shared/schemas/ipc.js';
import { UPDATE_PAGE_REFRESH_AFTER_MS } from '../updates/app-update-service.js';
import type { AppSettings, CookieConfigurationStatus } from '@shared/types/domain.js';
import { InvalidInputError } from '@shared/errors/app-errors.js';
import type { ZodType } from 'zod';
import { exportSanitizedLogTree } from '../logging/diagnostic-exporter.js';
import { redactSecrets } from '@shared/utils/secret-redaction.js';
import type { AppContext } from '../app/app-context.js';
import { openPathBlockReason } from '../security/open-path-policy.js';
import { openLocalPathOrThrow } from './open-local-path.js';
import { saveTextTypeFor, withRequiredExtension } from '../files/save-text-file-policy.js';

import { SystemCleanupService } from '../system/system-cleanup-service.js';
import { QuarantineStore } from '../system/cleanup-quarantine.js';
import { formatBytes } from '../media/quarantine-service.js';
import { CLEANUP_QUARANTINE_REMIND_MS } from '@shared/utils/quarantine-policy.js';
import { resolveCleanupEnvironmentPaths, type CleanupEnvironmentPaths } from '../system/cleanup-scanner.js';
import { VideoLinkFilterService } from '../media/video-link-filter-service.js';
import { LocalCutService } from '../media/local-cut-service.js';
import { ErrorReportService, errorReportFileName } from '../diagnostics/error-report.js';
type MaybePromise<T> = T | Promise<T>;

/**
 * CHỈ dùng để kiểm thử end-to-end thật (script/e2e riêng, không phải Playwright test:e2e chính) mà
 * KHÔNG đụng %TEMP%/%LOCALAPPDATA%/%APPDATA% thật của máy đang chạy — trỏ môi trường quét sang một
 * sandbox giả hoàn toàn. Biến này không tồn tại và không có tác dụng gì trong bản phát hành thật.
 */
function resolveCleanupEnvironmentOverride(): (() => CleanupEnvironmentPaths) | null {
  const raw = process.env.TUBMEDIA_E2E_CLEANUP_ENV_JSON;
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<CleanupEnvironmentPaths>;
    if (
      typeof parsed.tempDir !== 'string' ||
      typeof parsed.localAppData !== 'string' ||
      typeof parsed.roamingAppData !== 'string'
    ) {
      return null;
    }
    const fixed: CleanupEnvironmentPaths = {
      tempDir: parsed.tempDir,
      localAppData: parsed.localAppData,
      roamingAppData: parsed.roamingAppData
    };
    return () => fixed;
  } catch {
    return null;
  }
}

export function registerIpc(ctx: AppContext): void {
  // TUBMEDIA_FEATURE_SERVICES
  const cleanupQuarantine = new QuarantineStore(join(ctx.userData, 'cleanup-quarantine'), undefined, {
    // Mục 5 ý 5 (2026-10-02): mỗi lần xóa vĩnh viễn đều ghi nhật ký tên tệp + dung lượng.
    onPurged: (item) =>
      ctx.logger.info(
        'cleanup-quarantine',
        'CLEANUP_QUARANTINE_PURGED',
        `Đã xóa vĩnh viễn ${item.name} (${formatBytes(item.bytes)}) khỏi khu cách ly của Dọn dẹp máy sau thời hạn hoàn tác.`,
        { metadata: { name: item.name, bytes: item.bytes, originalPath: item.originalPath } }
      )
  });
  void cleanupQuarantine.purgeExpired().catch((error: unknown) => {
    ctx.logger.warn(
      'cleanup-quarantine',
      'PURGE_EXPIRED_FAILED',
      'Không dọn được khu cách ly quá hạn lúc khởi động.',
      { metadata: { error: error instanceof Error ? error.message : String(error) } }
    );
  });

  const systemCleanup = new SystemCleanupService(
    () => {
      const settings = ctx.settings.get();
      const projects = ctx.projects.list(true);
      const quick = ctx.quickDownload.cleanupRoots();
      const trackedTempFiles = projects.flatMap((project) =>
        ctx.itemRepo
          .list(project.id)
          .map((item) => item.clipFile)
          .filter((path): path is string => typeof path === 'string' && path.length > 0)
      );
      return {
        sourceFolders: [settings.defaultSourceFolder, ...projects.map((project) => project.sourceFolder)],
        tempFolders: [settings.defaultTempFolder, ...projects.map((project) => project.tempFolder)],
        trackedTempFiles,
        quickOutputFolders: quick.outputDirectories,
        quickTempRoots: [quick.tempRoot]
      };
    },
    resolveCleanupEnvironmentOverride() ?? resolveCleanupEnvironmentPaths,
    cleanupQuarantine
  );
  const videoLinkFilter = new VideoLinkFilterService(ctx.tools, ctx.logger, () => ctx.settings.get().proxy);
  const localCut = new LocalCutService(
    ctx.processes,
    ctx.tools,
    ctx.verifier,
    ctx.logger,
    async (filePath) => (await ctx.analyzer.analyze(filePath, 'local-cut-duration')).duration,
    async (filePath) => ctx.analyzer.analyze(filePath, 'local-cut-info')
  );
  const errorReports = new ErrorReportService({
    getJob: (id) => ctx.queue.list().find((job) => job.id === id) ?? null,
    getProject: (id) => ctx.projects.get(id),
    listItems: (projectId) => ctx.itemRepo.list(projectId),
    getSource: (id) => ctx.sourceRepo.get(id),
    listLogs: (query) => ctx.logRepo.list(query),
    listTools: () => ctx.tools.list(),
    analyzer: ctx.analyzer,
    verifier: ctx.verifier,
    appInfo: () => ({ appVersion: app.getVersion(), buildCommit: APP_BUILD_COMMIT }),
    hardware: () => ctx.settings.detectHardware(),
    listAutoReports: (jobId) => ctx.autoErrorReports.listForJob(jobId)
  });

  // Gom các dịch vụ nền ngoài QueueManager/QuickDownload vào hàm đếm việc bận dùng chung (#8).
  ctx.registerActiveWorkProbe('localCut', () => localCut.isActive());
  ctx.registerActiveWorkProbe('videoLinkFilter', () => videoLinkFilter.isActive());
  ctx.registerActiveWorkProbe('systemCleanup', () => systemCleanup.isActive());
  ctx.registerActiveWorkProbe('errorReports', () => errorReports.isActive());

  const recordIpcFault = (channel: string) => (error: Error): void => {
    void ctx.autoErrorReports.record({ source: 'ipc', error, context: { channel } });
  };

  const handle = <Input, Output>(
    channel: string,
    schema: ZodType<Input>,
    handler: (value: Input) => MaybePromise<Output>
  ): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, raw: unknown) => {
      ctx.sender.assert(event);
      return runWithWireErrors(() => handler(schema.parse(raw)), recordIpcFault(channel));
    });
  };

  const noArgs = <Output>(channel: string, handler: () => MaybePromise<Output>): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent) => {
      ctx.sender.assert(event);
      return runWithWireErrors(() => handler(), recordIpcFault(channel));
    });
  };

  const configureCookies = async (
    action: () => MaybePromise<CookieConfigurationStatus>
  ): Promise<CookieConfigurationStatus> => {
    const result = await action();
    // Chỉ chạy lại video bị chặn khi cookies vừa lưu THẬT SỰ khác lúc bị chặn; báo số đó cho giao diện để
    // không hiện "đã tự tiếp tục" khi người dùng lưu lại đúng cookies cũ.
    const resumedBlockedJobs = await ctx.queue.resumeCookieBlockedJobs('cookies-saved');
    await ctx.quickDownload.retryCookieBlocked();
    return { ...result, resumedBlockedJobs };
  };

  noArgs(IPC.app.getBootstrap, () => {
    return {
      settings: ctx.settings.get(),
      profiles: ctx.settings.profiles(),
      projects: ctx.projects.list(),
      jobs: ctx.queue.list(),
      tools: ctx.tools.list(),
      hardware: ctx.settings.quickHardware()
    };
  });
  noArgs(IPC.app.getSystemStats, () => ctx.systemStats.sample());
  handle(IPC.app.showPath, showPathSchema, ({ path }) => {
    const blocked = openPathBlockReason(path);
    if (blocked) throw new InvalidInputError(blocked);
    return openLocalPathOrThrow(path, (target) => shell.openPath(target));
  });
  noArgs(IPC.app.readClipboard, () => clipboard.readText());
  handle(IPC.app.writeClipboard, clipboardTextSchema, ({ text }) => {
    clipboard.writeText(text);
    return true;
  });

  noArgs(IPC.workbench.state, () => ctx.workbench.state());
  handle(IPC.workbench.startDownload, downloadLaneSchema, (value) => ctx.workbench.startDownload(value));
  handle(IPC.workbench.startMerge, downloadMergeSchema, (value) => ctx.workbench.startMerge(value));
  handle(IPC.workbench.saveDownloadDraft, downloadLaneDraftSchema, (value) =>
    ctx.workbench.saveDownloadDraft(value)
  );
  handle(IPC.workbench.saveMergeDraft, downloadMergeDraftSchema, (value) =>
    ctx.workbench.saveMergeDraft(value)
  );
  handle(IPC.workbench.storage, workbenchSlotSchema, ({ slot }) => ctx.workbench.storage(slot));
  handle(IPC.workbench.pause, workbenchSlotSchema, ({ slot }) => ctx.workbench.pause(slot));
  handle(IPC.workbench.resume, workbenchSlotSchema, ({ slot }) => ctx.workbench.resume(slot));
  handle(IPC.workbench.cancel, workbenchSlotSchema, ({ slot }) => ctx.workbench.cancel(slot));
  handle(IPC.workbench.clearProgress, clearWorkbenchSchema, ({ slot }) => ctx.workbench.clearProgress(slot));
  handle(IPC.workbench.clearLogs, clearWorkbenchSchema, ({ slot }) => ctx.workbench.clearLogs(slot));
  handle(IPC.workbench.remove, workbenchSlotSchema, ({ slot }) => ctx.workbench.remove(slot));
  noArgs(IPC.workbench.removeAll, () => ctx.workbench.removeAll());
  handle(IPC.workbench.previewSourceCleanup, projectIdSchema, ({ projectId }) =>
    ctx.workbench.previewSourceCleanup(projectId, resolveCleanupEnvironmentOverride() ?? undefined)
  );
  handle(IPC.workbench.runSourceCleanup, projectIdSchema, ({ projectId }) =>
    ctx.workbench.runSourceCleanup(projectId, resolveCleanupEnvironmentOverride() ?? undefined)
  );

  noArgs(IPC.projects.list, () => ctx.projects.list());
  handle(IPC.projects.get, idSchema, (id) => ctx.projects.get(id));
  handle(IPC.projects.create, projectCreateSchema, (input) =>
    ctx.projects.create({
      name: input.name,
      sourceFolder: input.sourceFolder,
      tempFolder: input.tempFolder,
      outputFolder: input.outputFolder,
      finalFileName: input.finalFileName,
      qualityProfileId: input.qualityProfileId,
      resourceProfileId: input.resourceProfileId,
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.exportTimelineTxt !== undefined ? { exportTimelineTxt: input.exportTimelineTxt } : {})
    })
  );
  handle(IPC.projects.update, projectUpdateSchema, ({ id, ...input }) => {
    const patch = {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.sourceFolder !== undefined ? { sourceFolder: input.sourceFolder } : {}),
      ...(input.tempFolder !== undefined ? { tempFolder: input.tempFolder } : {}),
      ...(input.outputFolder !== undefined ? { outputFolder: input.outputFolder } : {}),
      ...(input.finalFileName !== undefined ? { finalFileName: input.finalFileName } : {}),
      ...(input.qualityProfileId !== undefined ? { qualityProfileId: input.qualityProfileId } : {}),
      ...(input.resourceProfileId !== undefined ? { resourceProfileId: input.resourceProfileId } : {}),
      ...(input.exportTimelineTxt !== undefined ? { exportTimelineTxt: input.exportTimelineTxt } : {})
    };
    return ctx.projects.update(id, patch);
  });
  handle(IPC.projects.archive, idSchema, (id) => ctx.projects.archive(id));
  handle(IPC.projects.restore, idSchema, (id) => ctx.projects.restore(id));
  handle(IPC.projects.remove, idSchema, (id) => ctx.projects.remove(id));
  handle(IPC.projects.duplicate, idSchema, (id) => ctx.projects.duplicate(id));

  handle(IPC.input.parse, parseInputSchema, ({ text }) => ctx.input.parse(text));
  handle(IPC.input.importText, importInputSchema, ({ projectId, text, mode }) =>
    ctx.input.import(projectId, text, mode)
  );
  handle(IPC.input.listItems, projectIdSchema, ({ projectId }) => ctx.input.list(projectId));
  handle(IPC.input.reorder, reorderSchema, ({ projectId, itemIds }) => ctx.input.reorder(projectId, itemIds));
  handle(IPC.input.removeItems, idsSchema, ({ ids }) => ctx.input.remove(ids));

  noArgs(IPC.cookies.status, () => ctx.cookies.status());
  handle(IPC.cookies.saveText, cookieTextSchema, ({ text }) =>
    configureCookies(() => ctx.cookies.saveText(text))
  );
  handle(IPC.cookies.useBrowser, browserCookieSchema, ({ browser, profile }) =>
    configureCookies(() => ctx.cookies.useBrowser(browser, profile))
  );
  handle(IPC.cookies.useFile, showPathSchema, ({ path }) =>
    configureCookies(() => ctx.cookies.useFile(path))
  );
  noArgs(IPC.cookies.clear, () => ctx.cookies.clear());
  handle(IPC.cookies.listBrowserProfiles, listBrowserProfilesSchema, ({ browser }) =>
    ctx.cookies.listBrowserProfiles(browser)
  );

  noArgs(IPC.googleDrive.status, () => ctx.googleDrive.status());
  handle(IPC.googleDrive.saveFile, showPathSchema, ({ path }) => ctx.googleDrive.saveJsonFile(path));
  handle(IPC.googleDrive.saveText, googleDriveJsonTextSchema, ({ text }) => ctx.googleDrive.saveJsonText(text));
  noArgs(IPC.googleDrive.test, () => ctx.googleDrive.testConnection());
  noArgs(IPC.googleDrive.clear, () => ctx.googleDrive.clear());

  handle(IPC.dialogs.chooseFolder, chooseFolderSchema, async ({ defaultPath }) => {
    const result = await dialog.showOpenDialog({
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory']
    });
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    return ctx.paths.ensureWritable(selected);
  });
  noArgs(IPC.dialogs.chooseTextFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Tệp văn bản', extensions: ['txt'] }]
    });
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    return { path: selected, text: await readFile(selected, 'utf8') };
  });
  noArgs(IPC.dialogs.chooseCookiesFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Cookies (Netscape hoặc JSON)', extensions: ['txt', 'json'] }]
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  noArgs(IPC.dialogs.chooseJsonFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Tệp khóa Google Service Account (JSON)', extensions: ['json'] }]
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  noArgs(IPC.dialogs.chooseBackupFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Bản sao lưu video Tubmedia', extensions: ['sqlite'] }]
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle(IPC.dialogs.saveTextFile, saveTextFileSchema, async ({ defaultName, content, defaultFolder }) => {
    // Đuôi lấy theo tên gợi ý (.txt/.csv/.json); trước đây luôn ép .txt nên CSV thành ".csv.txt".
    const type = saveTextTypeFor(defaultName);
    const result = await dialog.showSaveDialog({
      defaultPath: defaultFolder ? join(defaultFolder, defaultName) : defaultName,
      filters: [{ name: type.filterName, extensions: [type.extension] }]
    });
    if (result.canceled || !result.filePath) return null;
    const filePath = withRequiredExtension(result.filePath, type.extension);
    await writeFile(filePath, content, 'utf8');
    return filePath;
  });

  noArgs(IPC.settings.get, () => ctx.settings.get());
  handle(IPC.settings.update, settingsPatchSchema, async (patch) => {
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined)
    ) as Partial<AppSettings>;

    const cookiesTouched =
      'cookiesFilePath' in definedPatch ||
      'cookiesBrowser' in definedPatch ||
      'cookiesBrowserProfile' in definedPatch;
    const updated = ctx.settings.update(definedPatch);
    ctx.queue.handleSettingsUpdated();
    if (cookiesTouched) {
      await ctx.queue.resumeCookieBlockedJobs('cookies-saved');
      await ctx.quickDownload.retryCookieBlocked();
    }
    return updated;
  });
  noArgs(IPC.settings.hardware, () => ctx.settings.detectHardware(true));
  noArgs(IPC.settings.profiles, () => ctx.settings.profiles());
  handle(IPC.settings.saveResourceProfile, resourceProfileSchema, (profile) => {
    const saved = ctx.settings.saveResource(profile);
    ctx.queue.handleSettingsUpdated();
    return saved;
  });
  handle(IPC.settings.saveQualityProfile, qualityProfileSchema, (profile) => {
    const { bitrateMode, ...requiredProfile } = profile;
    return ctx.settings.saveQuality({
      ...requiredProfile,
      ...(bitrateMode !== undefined ? { bitrateMode } : {})
    });
  });
  noArgs(IPC.settings.recommend, () => ctx.settings.recommend());

  noArgs(IPC.queue.list, () => ctx.queue.list());
  handle(IPC.queue.enqueueProject, projectIdSchema, ({ projectId }) => ctx.queue.enqueueProject(projectId));
  noArgs(IPC.queue.pauseAll, async () => {
    await ctx.queue.pauseAll();
    await ctx.quickDownload.pauseActive();
  });
  noArgs(IPC.queue.resumeAll, async () => {
    await ctx.queue.resumeAll();
    await ctx.quickDownload.resumeActive();
  });
  handle(IPC.queue.pause, jobIdSchema, ({ jobId }) => ctx.queue.pause(jobId));
  handle(IPC.queue.resume, jobIdSchema, ({ jobId }) => ctx.queue.resume(jobId));
  handle(IPC.queue.cancel, jobIdSchema, ({ jobId }) => ctx.queue.cancel(jobId));
  handle(IPC.queue.retry, jobIdSchema, ({ jobId }) => ctx.queue.retry(jobId));
  noArgs(IPC.queue.startupPrompt, () => ctx.queue.consumeStartupPrompt());
  noArgs(IPC.queue.resumeStartupHeld, () => ctx.queue.resumeStartupHeld());
  handle(IPC.queue.retryFailed, projectIdSchema.partial(), ({ projectId }) =>
    ctx.queue.retryFailed(projectId)
  );
  handle(IPC.queue.remove, queueRemoveSchema, ({ jobId, deleteOutput }) =>
    ctx.queue.remove(jobId, deleteOutput)
  );
  handle(IPC.queue.clearFinished, projectIdSchema.partial(), ({ projectId }) =>
    ctx.queue.clearFinished(projectId)
  );

  noArgs(IPC.tools.list, () => ctx.tools.list());
  noArgs(IPC.tools.healthCheck, async () => {
    const statuses = await ctx.tools.healthCheck();
    ctx.queue.recoverToolBlocked();
    return statuses;
  });
  noArgs(IPC.tools.checkUpdates, () => ctx.toolUpdates.check());
  handle(IPC.tools.update, toolNameSchema, async ({ name }) => {
    await ctx.toolUpdates.update(name);
    ctx.queue.recoverToolBlocked();
  });
  noArgs(IPC.tools.updateAll, async () => {
    const statuses = await ctx.toolUpdates.updateAll();
    ctx.queue.recoverToolBlocked();
    return statuses;
  });
  noArgs(IPC.tools.repairAll, async () => {
    const statuses = await ctx.toolUpdates.repairAll();
    ctx.queue.recoverToolBlocked();
    return statuses;
  });
  handle(IPC.tools.rollback, toolNameSchema, async ({ name }) => {
    await ctx.toolUpdates.rollback(name);
    ctx.queue.recoverToolBlocked();
  });
  // #4 (2026-10-05): địa chỉ cố định — không nhận URL từ giao diện.
  noArgs(IPC.tools.openNvidiaDriverPage, () => shell.openExternal(NVIDIA_DRIVER_DOWNLOAD_URL));
  noArgs(IPC.tools.openFolder, async () => {
    const folder = await ctx.tools.ensureWritableToolFolder();
    await openLocalPathOrThrow(folder, (target) => shell.openPath(target));
    return folder;
  });

  // Giai đoạn 6 mục 6 (2026-09-24) — "Xem thông tin tệp": handler này đã có sẵn từ trước (dùng nội bộ
  // trong luồng ghép, đã bao gồm sẵn fileSize) nhưng chưa từng được đưa ra giao diện. Thêm kiểm tra tệp
  // tồn tại để báo lỗi rõ ràng bằng tiếng Việt thay vì để lỗi ffprobe thô lọt ra ngoài.
  handle(IPC.media.analyze, showPathSchema, async ({ path }) => {
    const fileStat = await stat(path).catch(() => null);
    if (!fileStat || !fileStat.isFile()) throw new Error('Không tìm thấy tệp.');
    return ctx.analyzer.analyze(path);
  });
  handle(IPC.media.verifyFile, verifyFileSchema, ({ path, level }) => ctx.verifier.verify(path, level));
  handle(IPC.media.mergeProject, projectIdSchema, ({ projectId }) => ctx.queue.enqueueProject(projectId));

  handle(IPC.logs.list, logQuerySchema, (query) =>
    ctx.logRepo.list({
      limit: query.limit,
      ...(query.projectId !== undefined ? { projectId: query.projectId } : {}),
      ...(query.jobId !== undefined ? { jobId: query.jobId } : {}),
      ...(query.level !== undefined ? { level: query.level } : {}),
      ...(query.module !== undefined ? { module: query.module } : {}),
      ...(query.modules !== undefined ? { modules: query.modules } : {})
    })
  );
  noArgs(IPC.logs.openFolder, () =>
    openLocalPathOrThrow(join(ctx.userData, 'logs'), (target) => shell.openPath(target))
  );
  handle(IPC.logs.clear, clearLogsSchema, ({ projectId }) => {
    const removed = projectId ? ctx.logger.clearProject(projectId) : ctx.logger.clearAll();
    return { removed };
  });
  noArgs(IPC.logs.exportDiagnostics, async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    const source = join(ctx.userData, 'logs');
    const target = join(selected, `VideoStudio-Diagnostics-${Date.now()}`);
    await mkdir(target, { recursive: true });
    await exportSanitizedLogTree(source, join(target, 'logs'));
    const settings = ctx.settings.get();
    const diagnostic = {
      exportedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      buildCommit: APP_BUILD_COMMIT,
      hardware: await ctx.settings.detectHardware(),
      tools: ctx.tools.list(),
      settings: {
        ...settings,
        cookiesFilePath: settings.cookiesFilePath ? '[CONFIGURED]' : '',
        proxy: settings.proxy ? '[CONFIGURED]' : ''
      },
      projects: ctx.projects.list().map((project) => ({
        id: project.id,
        name: project.name,
        code: project.code,
        status: project.status
      })),
      jobs: ctx.queue.list().map((job) => ({
        id: job.id,
        projectId: job.projectId,
        type: job.type,
        status: job.status,
        errorCode: job.errorCode,
        errorMessage: job.errorMessage
      }))
    };
    await writeFile(
      join(target, 'diagnostic.json'),
      JSON.stringify(redactSecrets(diagnostic), null, 2),
      'utf8'
    );
    return target;
  });
  handle(IPC.errorReport.start, jobIdSchema, async ({ jobId }) => {
    const job = ctx.queue.list().find((entry) => entry.id === jobId);
    if (!job) throw new InvalidInputError('Không tìm thấy tác vụ để xuất báo cáo.');
    const project = job.projectId ? ctx.projects.get(job.projectId) : null;
    const result = await dialog.showSaveDialog({
      title: 'Lưu báo cáo lỗi',
      defaultPath: join(app.getPath('documents'), errorReportFileName(job, project?.name ?? null, new Date())),
      filters: [{ name: 'Tệp nén ZIP', extensions: ['zip'] }]
    });
    if (result.canceled || !result.filePath) return null;
    const outputPath = /\.zip$/i.test(result.filePath) ? result.filePath : result.filePath + '.zip';
    return errorReports.start(jobId, outputPath);
  });
  handle(IPC.errorReport.status, errorReportRunSchema, ({ runId }) => errorReports.status(runId));
  handle(IPC.errorReport.cancel, errorReportRunSchema, ({ runId }) => errorReports.cancel(runId));
  // Chỉ mở đúng tệp do lượt đã xong ghi ra — không nhận đường dẫn từ giao diện.
  handle(IPC.errorReport.reveal, errorReportRunSchema, ({ runId }) => {
    const status = errorReports.status(runId);
    if (status?.state === 'completed') shell.showItemInFolder(status.outputPath);
  });
  // 1.8.0: mở thư mục báo cáo lỗi tự động (chỉ thư mục cố định trong userData).
  noArgs(IPC.errorReport.openAutoFolder, async () => {
    await mkdir(ctx.autoErrorReports.directory, { recursive: true });
    return openLocalPathOrThrow(ctx.autoErrorReports.directory, (target) => shell.openPath(target));
  });
  // 1.8.0: ErrorBoundary ở giao diện gửi báo cáo lỗi sập giao diện để tự lưu.
  handle(IPC.errorReport.reportRenderer, rendererErrorReportSchema, async (payload) => {
    const err = new Error(payload.message);
    if (payload.name) err.name = payload.name;
    if (payload.stack) err.stack = payload.stack;
    ctx.logger.error('renderer', 'RENDERER_CRASH', `${err.name}: ${err.message}`, {
      metadata: { supportCode: payload.supportCode ?? null }
    });
    await ctx.autoErrorReports.record({
      source: 'renderer',
      error: err,
      context: {
        ...(payload.supportCode ? { supportCode: payload.supportCode } : {}),
        ...(payload.componentStack ? { componentStack: payload.componentStack } : {})
      }
    });
  });

  handle(IPC.backups.create, backupCreateSchema, ({ projectId, includeMedia }) =>
    ctx.backups.create(projectId, includeMedia)
  );
  handle(IPC.backups.preview, showPathSchema, ({ path }) => ctx.backups.preview(path));
  handle(IPC.backups.restore, backupRestoreSchema, ({ path, mode }) => {
    if (ctx.activeWorkCount() > 0) {
      throw new InvalidInputError('Không thể phục hồi khi còn tác vụ, tiến trình hoặc công việc nền đang chạy.');
    }
    const result = ctx.backups.restore(path, mode);
    setTimeout(() => {
      void (async () => {
        try {
          await ctx.queue.stop(true);
        } catch {
          // ignore
        }
        try {
          await ctx.logger.flush();
        } catch {
          // ignore
        }
        try {
          ctx.database.close();
        } catch {
          // ignore
        }
        const relaunchArgs = process.argv.slice(1).filter((arg) => arg !== '--relaunch');
        app.relaunch({ args: [...relaunchArgs, '--relaunch'] });
        app.exit(0);
      })();
    }, 150);
    return result;
  });

  // TUBMEDIA_SYSTEM_CLEANUP_HANDLERS
  handle(IPC.systemCleanup.start, systemCleanupRequestSchema, (request) => {
    // Chỉ chế độ xóa cần chặn khi còn tác vụ chạy. Xem trước (estimate) chỉ đọc dung lượng; trước đây
    // nó cũng bị chặn ngay sau khi mở app vì các tiến trình kiểm tra công cụ lúc khởi động (yt-dlp
    // --version, ffprobe...) được tính là "đang chạy", kèm thông báo sai là còn tác vụ tải/ghép.
    if (
      request.mode === 'clean' &&
      (ctx.queue.activeCount() > 0 || ctx.processes.count() > 0 || ctx.quickDownload.isActive())
    ) {
      throw new InvalidInputError(
        'Không thể dọn dẹp khi Tubmedia còn tác vụ tải, cắt, chuẩn hóa, ghép hoặc tải nhanh đang chạy.'
      );
    }
    return systemCleanup.start(request);
  });
  handle(IPC.systemCleanup.status, systemCleanupRunSchema, ({ runId }) => systemCleanup.status(runId));
  handle(IPC.systemCleanup.cancel, systemCleanupRunSchema, ({ runId }) => systemCleanup.cancel(runId));
  // GĐ4a: các hạng mục cần quyền quản trị (Windows Temp, cache Update, Delivery Optimization,
  // Component Store) không còn được Tubmedia tự chạy — chỉ mở công cụ Dọn dẹp ổ đĩa của Windows.
  noArgs(IPC.systemCleanup.openStorageSettings, async () => {
    await shell.openExternal('ms-settings:storagesense');
  });
  // GĐ4b: danh sách/hoàn tác khu cách ly — xem src/main/system/cleanup-quarantine.ts.
  noArgs(IPC.systemCleanup.quarantineList, () => cleanupQuarantine.listActive());
  handle(IPC.systemCleanup.quarantineRestore, systemCleanupQuarantineRestoreSchema, ({ ids }) =>
    cleanupQuarantine.restore(ids)
  );
  noArgs(IPC.systemCleanup.quarantineExpiring, () => cleanupQuarantine.expiringWithin(CLEANUP_QUARANTINE_REMIND_MS));
  // Mục 5 (2026-10-02): khu cách ly của danh sách — xem toàn bộ và xóa có chọn lọc (không có tự xóa).
  noArgs(IPC.quarantine.overview, () => ctx.quarantine.overview());
  handle(IPC.quarantine.deleteItems, quarantineDeleteSchema, ({ ids }) => ctx.quarantine.deleteItems(ids));

  // TUBMEDIA_VIDEO_LINK_FILTER_HANDLERS
  noArgs(IPC.videoFilter.chooseLinksFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        {
          name: 'Danh sách link',
          extensions: ['txt', 'csv', 'log', 'md', 'json', 'url', 'list']
        }
      ]
    });
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    const text = await readFile(selected, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > 10_000_000) {
      throw new InvalidInputError('File danh sách link vượt quá giới hạn 10 MB.');
    }
    return { path: selected, text };
  });
  handle(IPC.videoFilter.run, videoLinkFilterRequestSchema, (request) => {
    if (
      request.mode === 'move' &&
      (ctx.queue.activeCount() > 0 || ctx.processes.count() > 0 || ctx.quickDownload.isActive())
    ) {
      throw new InvalidInputError(
        'Không thể chuyển video khi Tubmedia còn tác vụ tải, cắt, chuẩn hóa, ghép hoặc Tải nhanh đang chạy. Xem trước vẫn có thể dùng.'
      );
    }
    return videoLinkFilter.run(request);
  });
  handle(IPC.videoFilter.saveReport, saveTextFileSchema, async ({ defaultName, content, defaultFolder }) => {
    const suggested = defaultName.toLowerCase().endsWith('.json') ? defaultName : `${defaultName}.json`;
    const result = await dialog.showSaveDialog({
      defaultPath: defaultFolder ? join(defaultFolder, suggested) : suggested,
      filters: [{ name: 'Báo cáo JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return null;
    const filePath = result.filePath.toLowerCase().endsWith('.json')
      ? result.filePath
      : `${result.filePath}.json`;
    await writeFile(filePath, content, 'utf8');
    return filePath;
  });
  // TUBMEDIA_QUICK_DOWNLOAD_HANDLERS
  noArgs(IPC.quickDownload.defaults, () => ({
    outputDirectory: ctx.quickDownload.defaultOutputDirectory()
  }));
  noArgs(IPC.quickDownload.current, () => ctx.quickDownload.currentStatus());
  noArgs(IPC.quickDownload.recentCompleted, () => ctx.quickDownload.recentCompleted());
  handle(IPC.quickDownload.chooseDirectory, chooseFolderSchema, async ({ defaultPath }) => {
    const result = await dialog.showOpenDialog({
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory']
    });
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    await ctx.paths.ensureWritable(selected);
    return selected;
  });
  handle(IPC.quickDownload.start, quickDownloadRequestSchema, (request) => {
    if (systemCleanup.isActive()) {
      throw new InvalidInputError(
        'Dọn dẹp hệ thống đang chạy. Hãy chờ dọn dẹp kết thúc hoặc hủy tác vụ dọn dẹp trước khi tải video.'
      );
    }
    return ctx.quickDownload.start(request);
  });
  handle(IPC.quickDownload.status, quickDownloadTaskSchema, ({ taskId }) => ctx.quickDownload.status(taskId));
  handle(IPC.quickDownload.pause, quickDownloadTaskSchema, ({ taskId }) => ctx.quickDownload.pause(taskId));
  handle(IPC.quickDownload.resume, quickDownloadTaskSchema, ({ taskId }) => ctx.quickDownload.resume(taskId));
  handle(IPC.quickDownload.cancel, quickDownloadTaskSchema, ({ taskId }) => ctx.quickDownload.cancel(taskId));
  handle(IPC.quickDownload.previewFrame, previewFrameRequestSchema, (request) =>
    ctx.previewFrame.extractFrame(request)
  );
  handle(IPC.quickDownload.revealOutput, quickDownloadTaskSchema, ({ taskId }) =>
    ctx.quickDownload.revealOutput(taskId)
  );

  // TUBMEDIA_LOCAL_CUT_HANDLERS — Giai đoạn 6 mục 2: cắt tệp video đã có sẵn trên máy, không qua tải.
  noArgs(IPC.localCut.chooseFile, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        { name: 'Tệp video', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'ts', 'm4v', 'flv'] }
      ]
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle(IPC.localCut.previewFrame, localCutPreviewFrameRequestSchema, (request) =>
    localCut.previewFrame(request)
  );
  handle(IPC.localCut.suggestCutPoints, localCutSuggestRequestSchema, ({ filePath }) =>
    localCut.suggestCutPoints(filePath)
  );
  handle(IPC.localCut.start, localCutRequestSchema, (request) => localCut.start(request));
  handle(IPC.localCut.status, localCutTaskSchema, ({ taskId }) => localCut.status(taskId));
  handle(IPC.localCut.cancel, localCutTaskSchema, ({ taskId }) => localCut.cancel(taskId));
  handle(IPC.localCut.revealOutput, localCutTaskSchema, ({ taskId }) => localCut.revealOutput(taskId));

  noArgs(IPC.updates.status, () => ctx.appUpdates.getStatus());
  noArgs(IPC.updates.check, () => ctx.appUpdates.check());
  noArgs(IPC.updates.download, () => ctx.appUpdates.download());
  // 2026-10-24: nút "Cài đặt & khởi động lại" ở trang Cập nhật và trong thông báo dùng chung luồng: hỏi việc đang chạy →
  // người dùng xác nhận → cài (allowActiveWork chỉ có khi người dùng đã chọn "Vẫn khởi động lại").
  handle(IPC.updates.install, updateInstallSchema, (options) =>
    ctx.appUpdates.install({ allowActiveWork: options?.allowActiveWork === true })
  );
  noArgs(IPC.updates.activeWork, () => ctx.appUpdates.activeWork());
  noArgs(IPC.updates.refreshIfStale, () => ctx.appUpdates.refreshIfStale(UPDATE_PAGE_REFRESH_AFTER_MS));
}
