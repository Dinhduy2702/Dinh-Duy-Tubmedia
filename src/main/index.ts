import './runtime/electron-security-guard.js'; // TUBMEDIA_ELECTRON_SECURITY_GUARD
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  powerSaveBlocker,
  session,
  Tray,
  type Event as ElectronEvent
} from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { IPC } from '@shared/contracts/channels.js';
import type { AppUpdateStatus } from '@shared/types/domain.js';
import { AppContext } from './app/app-context.js';
import { APP_UPDATE_CHECK_INTERVAL_MS, MIN_BACKGROUND_CHECK_GAP_MS } from './updates/app-update-service.js';
import { decideCloseAction, decideMinimizeAction } from './app/window-close-policy.js';
import { runShutdownSequence, type ShutdownStep } from './app/shutdown-sequence.js';
import { registerIpc } from './ipc/register-ipc.js';
import { createMainWindow } from './windows/main-window.js';
import { runDetached } from './app/detached-task.js';
import { readDevelopmentEnvironment } from './runtime/development-environment.js';
import { REQUIRED_TOOL_NAMES } from './tools/tool-manager.js';
import { bundledDenoPath, ytDlpJsRuntimeArguments, ytDlpJsRuntimeStartupMessage } from './downloader/ytdlp-js-runtime.js';

let context: AppContext | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let statsTimer: NodeJS.Timeout | null = null;
let updateTimer: NodeJS.Timeout | null = null;
let updateInitialTimer: NodeJS.Timeout | null = null;
let powerSaveBlockerId: number | null = null;
let shutdownStarted = false;
let shutdownMode: 'preserve' | 'cancel' = 'preserve';
let allowWindowClose = false;

const developmentEnvironment = readDevelopmentEnvironment(process.env, app.isPackaged);
const { e2e: isE2E, e2eUserData, fakeUpdateStatusJson, e2eShutdownHangStep, e2eQueueStartDelayMs } = developmentEnvironment;

if (isE2E && e2eUserData) {
  app.setPath('userData', e2eUserData);
  // Sandbox luôn cả thư mục Tải xuống mặc định trong lúc kiểm thử e2e — QuickDownloadService dùng
  // app.getPath('downloads') làm thư mục lưu mặc định; nếu không đổi, một kịch bản e2e tải video thật
  // (không chỉ định rõ outputDirectory) sẽ vô tình ghi vào thư mục Downloads THẬT của máy đang chạy.
  // Downloads thật của Windows luôn tồn tại sẵn nên chỗ này phải tự tạo thư mục sandbox tương ứng.
  const e2eDownloads = join(e2eUserData, 'e2e-downloads');
  mkdirSync(e2eDownloads, { recursive: true });
  app.setPath('downloads', e2eDownloads);
}

app.setAppUserModelId('com.tubmedia.download-video');

const SHUTDOWN_TOTAL_TIMEOUT_MS = 15_000;
/** Chốt chặn cuối, độc lập với chuỗi dọn dẹp: phòng trường hợp chính chuỗi không trả về. */
const SHUTDOWN_WATCHDOG_MS = SHUTDOWN_TOTAL_TIMEOUT_MS + 2_000;

/** Ghi đồng bộ ra logs\shutdown.log — vẫn ghi được kể cả khi bộ ghi nhật ký chính bị treo. Không bao giờ ném lỗi. */
function createShutdownTrail(userData: string): (line: string) => void {
  const file = join(userData, 'logs', 'shutdown.log');
  return (line: string) => {
    try {
      mkdirSync(join(userData, 'logs'), { recursive: true });
      appendFileSync(file, `${new Date().toISOString()} [pid ${process.pid}] ${line}\n`, 'utf8');
    } catch {
      // Không ghi được nhật ký thoát thì vẫn phải thoát.
    }
  };
}

/** Các bước dọn dẹp khi thoát, mỗi bước có giới hạn thời gian riêng (tổng tối đa SHUTDOWN_TOTAL_TIMEOUT_MS). */
function buildShutdownSteps(current: AppContext, preserve: boolean): ShutdownStep[] {
  const steps: ShutdownStep[] = [
    { name: 'bridge', timeoutMs: 2_000, run: () => current.bridge.stop() },
    { name: 'quickDownload', timeoutMs: 4_000, run: () => current.quickDownload.shutdown(preserve) },
    // Hàng đợi chờ tác vụ đang chạy kết thúc; quá giờ thì bước "processes" ngay sau sẽ giết tiến trình con.
    { name: 'queue', timeoutMs: 6_000, run: () => current.queue.stop(preserve) },
    { name: 'processes', timeoutMs: 4_000, run: () => current.processes.shutdown() },
    { name: 'logger', timeoutMs: 2_000, run: () => current.logger.flush() },
    { name: 'database', timeoutMs: 1_000, run: () => current.database.close() },
    {
      name: 'powerSaveBlocker',
      timeoutMs: 1_000,
      run: () => {
        if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
          powerSaveBlocker.stop(powerSaveBlockerId);
          powerSaveBlockerId = null;
        }
      }
    },
    { name: 'tray', timeoutMs: 1_000, run: () => tray?.destroy() }
  ];
  // Chỉ ở chế độ e2e: cố ý làm treo một bước để kiểm chứng app vẫn thoát hẳn (bài e2e "Thoát an toàn").
  return e2eShutdownHangStep
    ? steps.map((step) => (step.name === e2eShutdownHangStep ? { ...step, run: () => new Promise<void>(() => undefined) } : step))
    : steps;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function ensureTray(): void {
  if (tray) return;
  // .ico đa lớp (đã hint riêng 16/20/24/32px cho khay hệ thống): không resize() một ảnh lớn (làm mờ),
  // để Windows tự chọn đúng khung theo tỉ lệ hiển thị màn hình.
  const icon = nativeImage.createFromPath(join(app.getAppPath(), 'resources', 'icon.ico'));
  tray = new Tray(icon);
  tray.setToolTip('Download video Tubmedia');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Mở ứng dụng', click: showMainWindow },
      { type: 'separator' },
      {
        label: 'Thoát an toàn',
        click: () => {
          shutdownMode = 'preserve';
          allowWindowClose = true;
          app.quit();
        }
      }
    ])
  );
  tray.on('double-click', showMainWindow);
}

/** 1.7.6 việc D: nạp giao diện lỗi → ghi nhật ký (trước đây `void window.loadURL/loadFile` thành unhandled rejection). */
function logRendererLoadFailure(error: unknown): void {
  context?.logger.warn('app', 'RENDERER_LOAD_FAILED', error instanceof Error ? error.message : String(error));
}

/** 1.7.6: mở liên kết ngoài lỗi → ghi nhật ký (trước đây `void shell.openExternal` thành unhandled rejection). */
function logOpenExternalFailure(error: unknown): void {
  context?.logger.warn('app', 'OPEN_EXTERNAL_FAILED', error instanceof Error ? error.message : String(error));
}

function stopSchedulers(): void {
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  if (updateTimer) {
    clearInterval(updateTimer);
    updateTimer = null;
  }
  if (updateInitialTimer) {
    clearTimeout(updateInitialTimer);
    updateInitialTimer = null;
  }
}

async function requestClose(window: BrowserWindow): Promise<void> {
  if (!context || allowWindowClose) return;
  const settings = context.settings.get();
  const active = context.activeWorkCount();
  let action = decideCloseAction({ closeBehavior: settings.closeBehavior, activeCount: active });

  if (action === 'hide-to-tray') {
    ensureTray();
    window.hide();
    return;
  }

  if (action === 'quit') {
    // Gọi thẳng app.quit(): `window-all-closed` bỏ qua việc thoát khi đã có biểu tượng khay (tạo lúc mở app
    // nếu bật công tắc, hoặc sau lần thu nhỏ xuống khay) — chỉ đóng cửa sổ sẽ để app chạy ẩn.
    shutdownMode = 'preserve';
    allowWindowClose = true;
    app.quit();
    return;
  }

  if (action === 'ask') {
    const result = await dialog.showMessageBox(window, {
      type: 'warning',
      title: 'Đang có tác vụ chạy',
      message: `Hiện có ${active} tác vụ đang chạy.`,
      detail:
        'Tạm dừng và đóng sẽ giữ trạng thái để tiếp tục ở lần mở sau. Hủy và đóng sẽ kết thúc các tác vụ hiện tại.',
      buttons: ['Tạm dừng và đóng', 'Hủy tác vụ và đóng', 'Quay lại'],
      defaultId: 0,
      cancelId: 2,
      noLink: true
    });
    if (result.response === 2) return;
    action = result.response === 1 ? 'cancel_and_exit' : 'pause_and_exit';
  }

  shutdownMode = action === 'cancel_and_exit' ? 'cancel' : 'preserve';
  if (shutdownMode === 'cancel') context.queue.cancelAllActive();
  allowWindowClose = true;
  app.quit();
}

function wireWindow(window: BrowserWindow): void {
  if (!context) return;
  context.sender.setWebContents(window.webContents);
  context.logger.setWindow(window);
  context.queue.setWindow(window);
  context.tools.setWindow(window);
  context.appUpdates.setWindow(window);
  window.on('close', (event: ElectronEvent) => {
    if (allowWindowClose) return;
    event.preventDefault();
    // 1.7.6 việc D: requestClose đọc cài đặt/hàng đợi và mở hộp hỏi — lỗi ở đó trước đây thành unhandled rejection và cửa
    // sổ không đóng được. Giờ ghi nhật ký rồi vẫn thoát an toàn (giữ tác vụ để lần mở sau tiếp tục) vì người dùng đã bấm X.
    runDetached(
      () => requestClose(window),
      (error) => {
        context?.logger.error('app', 'CLOSE_REQUEST_FAILED', error instanceof Error ? (error.stack ?? error.message) : String(error));
        shutdownMode = 'preserve';
        allowWindowClose = true;
        app.quit();
      }
    );
  });
  // Nút thu nhỏ (—) để Windows thu nhỏ bình thường xuống thanh tác vụ — KHÔNG ẩn cửa sổ (ẩn từng khiến tưởng app đã
  // đóng hẳn, 2026-10-20). Công tắc khay chỉ bảo đảm có biểu tượng ở khay (kể cả khi vừa bật công tắc lúc app đang mở).
  window.on('minimize', () => {
    if (!context) return;
    if (decideMinimizeAction({ minimizeToTray: context.settings.get().minimizeToTray }) !== 'minimize-with-tray-icon') return;
    ensureTray();
  });
}

async function connectToolsAtStartup(current: AppContext): Promise<void> {
  const required = new Set<string>(REQUIRED_TOOL_NAMES);
  const final = await current.tools.ensureRequiredReady();
  const ready = final.filter(
    (tool) =>
      required.has(tool.name) && tool.available && tool.health !== 'broken' && Boolean(tool.executablePath)
  ).length;
  const recovered = current.tools.requiredReady() ? current.queue.recoverToolBlocked() : 0;
  current.logger.info(
    'tools',
    'TOOLS_AUTO_CONNECTED',
    `Đã tự động dò, tải nếu thiếu và kiểm tra công cụ khi khởi động (${ready}/${required.size} công cụ bắt buộc sẵn sàng` +
      `${recovered > 0 ? `; khôi phục ${recovered} tác vụ từng bị chặn` : ''}).`
  );
  // 1.8.0 việc A: ghi một lần lúc khởi động để nhật ký máy người dùng cho biết ngay có bộ chạy JS cho yt-dlp hay không.
  const ytdlp = current.tools.get('yt-dlp');
  const denoPath = bundledDenoPath();
  current.logger.info('tools', 'YTDLP_JS_RUNTIME', ytDlpJsRuntimeStartupMessage(ytdlp.version, denoPath), {
    metadata: {
      ytdlpVersion: ytdlp.version,
      jsRuntime: denoPath ? 'deno-bundled' : 'none',
      denoPath,
      jsRuntimeArgsApplied: ytDlpJsRuntimeArguments(ytdlp, denoPath).length > 0
    }
  });
}

async function runBackgroundUpdateChecks(current: AppContext): Promise<void> {
  if (current.settings.get().autoCheckToolUpdates) {
    await current.toolUpdates.check().catch((error: unknown) => {
      current.logger.warn(
        'update',
        'TOOL_UPDATE_CHECK_FAILED',
        error instanceof Error ? error.message : String(error)
      );
    });
  }
  if (current.settings.get().autoCheckAppUpdates) {
    await current.appUpdates.check(true).catch((error: unknown) => {
      current.logger.warn(
        'update',
        'APP_UPDATE_CHECK_FAILED',
        error instanceof Error ? error.message : String(error)
      );
    });
  }
}

function syncPowerSaveBlocker(current: AppContext): void {
  const hasActiveWork = current.activeWorkCount() > 0;
  if (hasActiveWork && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    current.logger.info(
      'app',
      'POWER_SAVE_BLOCKER_STARTED',
      'Đã tạm ngăn máy ngủ trong khi tác vụ đang xử lý.'
    );
    return;
  }
  if (!hasActiveWork && powerSaveBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId);
    powerSaveBlockerId = null;
    current.logger.info(
      'app',
      'POWER_SAVE_BLOCKER_STOPPED',
      'Đã trả lại chế độ ngủ bình thường của Windows.'
    );
  }
}

function startStatsTimer(): void {
  statsTimer = setInterval(() => {
    if (shutdownStarted) return;
    const currentWindow = mainWindow;
    const currentContext = context;
    if (!currentContext) return;
    syncPowerSaveBlocker(currentContext);
    if (
      !currentWindow ||
      currentWindow.isDestroyed() ||
      currentWindow.isMinimized() ||
      !currentWindow.isVisible()
    )
      return;
    void currentContext.systemStats
      .sample()
      .then((stats) => {
        if (!currentWindow.isDestroyed() && currentWindow.isVisible() && !currentWindow.isMinimized()) {
          currentWindow.webContents.send(IPC.events.systemStats, stats);
        }
      })
      .catch((error: unknown) => {
        currentContext.logger.debug(
          'app',
          'SYSTEM_STATS_SAMPLE_FAILED',
          error instanceof Error ? error.message : String(error)
        );
      });
  }, 2_000);
}

/**
 * Dò bản mới chạy ngầm đều đặn suốt lúc app mở (2026-10-24: mỗi giờ, trước đây 6 giờ) — độc lập với việc thông báo có được
 * hiện hay không (người dùng đã vào trang Cập nhật thì chỉ ẩn thông báo, không ngừng dò).
 */
function startUpdateScheduler(current: AppContext): void {
  const check = (): void => {
    if (shutdownStarted) return;
    current.appUpdates.refreshIfStale(MIN_BACKGROUND_CHECK_GAP_MS);
  };
  updateInitialTimer = setTimeout(check, 25_000);
  updateTimer = setInterval(check, APP_UPDATE_CHECK_INTERVAL_MS);
}

function initializeApplication(): void {
  Menu.setApplicationMenu(null);
  // Tubmedia không cần camera, micro, vị trí hoặc thông báo hệ thống từ nội dung web.
  // Từ chối mặc định giúp một URL/renderer bị lỗi không thể tự xin quyền nhạy cảm.
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) =>
    callback(false)
  );
  const prepareForAppUpdate = async (): Promise<void> => {
    const activeContext = context;
    if (!activeContext || shutdownStarted) return;
    // quitAndInstall phải được phép sở hữu quá trình thoát. Nếu before-quit tự
    // gọi app.exit(), NSIS updater có thể không kịp thay thế bản cài đặt.
    shutdownStarted = true;
    shutdownMode = 'preserve';
    allowWindowClose = true;
    stopSchedulers();
    // Cùng các bước có giới hạn thời gian như khi thoát thường: một bước treo không được chặn việc cài bản cập nhật.
    const trail = createShutdownTrail(activeContext.userData);
    trail('BẮT ĐẦU THOÁT để cài bản cập nhật');
    try {
      const report = await runShutdownSequence(buildShutdownSteps(activeContext, true), {
        totalTimeoutMs: SHUTDOWN_TOTAL_TIMEOUT_MS,
        trail
      });
      trail(`THOÁT XONG (cài bản cập nhật) sau ${report.totalMs} ms`);
    } finally {
      try {
        activeContext.database.close();
      } catch {
        // ignore
      }
      tray = null;
    }
  };
  const current = new AppContext(prepareForAppUpdate);
  context = current;
  current.initialize();
  // Lưới an toàn cuối cùng: promise bị từ chối hoặc ngoại lệ không ai bắt chỉ được ghi nhật ký + tự lưu báo cáo lỗi
  // (auto-error-report.ts) thay vì bật hộp thoại lỗi nghiêm trọng của Electron và làm gián đoạn tác vụ đang chạy.
  process.on('unhandledRejection', (reason: unknown) => {
    current.logger.error(
      'app',
      'UNHANDLED_REJECTION',
      reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
    );
    void current.autoErrorReports.record({ source: 'main-unhandled-rejection', error: reason });
  });
  process.on('uncaughtException', (error: Error) => {
    current.logger.error('app', 'UNCAUGHT_EXCEPTION', error.stack ?? error.message);
    void current.autoErrorReports.record({ source: 'main-uncaught-exception', error });
  });
  const startupTools = connectToolsAtStartup(current)
    .catch((error: unknown) => {
      current.logger.warn(
        'tools',
        'TOOLS_AUTO_CONNECT_FAILED',
        error instanceof Error ? error.message : String(error)
      );
    })
    // Chỉ khi chạy e2e từ mã nguồn (mặc định 0): mô phỏng kết nối công cụ lâu lúc mở app.
    .then(() => (e2eQueueStartDelayMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, e2eQueueStartDelayMs)) : undefined))
    .finally(() => {
      if (shutdownStarted) return;
      // Hàng đợi chỉ được khôi phục sau khi trạng thái công cụ đã được xác định.
      // Cổng canExecute trong QueueManager tiếp tục giữ tác vụ nếu công cụ bắt buộc vẫn thiếu.
      // start() giữ mọi tác vụ dở ở trạng thái tạm dừng và chờ người dùng chọn Tiếp tục (trừ khi bật tự tiếp tục).
      void current.queue
        .start()
        .then(() => {
          if (shutdownStarted) return;
          if (!isE2E || Boolean(process.env.TUBMEDIA_BRIDGE_DIR?.trim())) {
            void current.bridge.start().catch((error: unknown) => {
              current.logger.warn(
                'bridge',
                'BRIDGE_START_FAILED',
                error instanceof Error ? error.message : String(error)
              );
            });
          }
        })
        .catch((error: unknown) => {
          current.logger.error(
            'queue',
            'QUEUE_START_FAILED',
            error instanceof Error ? (error.stack ?? error.message) : String(error)
          );
        });
    });
  // Giao diện được mở ngay với dữ liệu local. Kiểm tra/sửa công cụ vẫn chạy
  // tự động ở nền; QueueManager chỉ khởi động sau khi ba công cụ bắt buộc đã
  // được xác định để không tạo trạng thái sẵn sàng giả.
  registerIpc(current);
  mainWindow = createMainWindow(logRendererLoadFailure, logOpenExternalFailure);
  wireWindow(mainWindow);
  // TUBMEDIA E2E FAKE UPDATE STATUS HOOK (2026-09-25): chỉ có tác dụng khi đặt CẢ HAI biến môi trường
  // e2e tường minh — không tồn tại trong bản phát hành thật. Cho bài kiểm thật mô phỏng ĐÚNG sự kiện
  // "vừa phát hiện bản cập nhật mới" (lúc khởi động hoặc kiểm tra định kỳ) mà không cần mạng thật/máy
  // chủ cập nhật thật — AppUpdateService/electron-updater hoàn toàn không bị đụng tới.
  if (isE2E && fakeUpdateStatusJson) {
    const fakeStatusJson = fakeUpdateStatusJson;
    const windowForFakeStatus = mainWindow;
    try {
      const fakeStatus = JSON.parse(fakeStatusJson) as AppUpdateStatus;
      // 'did-finish-load' chỉ báo trang HTML đã tải xong — KHÔNG đảm bảo React đã mount và
      // useDesktopEvents() đã đăng ký lắng nghe onUpdateStatus (sự kiện gửi quá sớm sẽ bị mất, không ai
      // nhận). Gửi LẶP LẠI trong vài giây đầu thay vì đúng 1 lần: renderer tự chống lặp thông báo theo
      // đúng state+version trong phiên (updateNoticesShownThisSession trong use-desktop-events.ts) nên gửi thêm vài lần
      // không gây hiện thông báo nhiều lần — chỉ đảm bảo CHẮC CHẮN có ít nhất một lượt gửi tới đúng lúc
      // renderer đã sẵn sàng nhận, không phụ thuộc vào thời điểm chính xác của 'did-finish-load'.
      let attemptsLeft = 20;
      const sendFakeStatus = (): void => {
        attemptsLeft -= 1;
        if (windowForFakeStatus.isDestroyed()) return;
        windowForFakeStatus.webContents.send(IPC.events.updateStatus, fakeStatus);
        if (attemptsLeft > 0) setTimeout(sendFakeStatus, 300);
      };
      windowForFakeStatus.webContents.once('did-finish-load', () => setTimeout(sendFakeStatus, 300));
    } catch (error) {
      console.error('TUBMEDIA_E2E_FAKE_UPDATE_STATUS_JSON không hợp lệ:', error);
    }
  }
  void startupTools.then(async () => {
    await Promise.allSettled([current.tools.healthCheckOptional(), runBackgroundUpdateChecks(current)]);
  });

  if (current.settings.get().minimizeToTray || current.settings.get().closeBehavior === 'tray') {
    ensureTray();
  }
  startStatsTimer();
  startUpdateScheduler(current);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow(logRendererLoadFailure, logOpenExternalFailure);
      wireWindow(mainWindow);
    } else {
      showMainWindow();
    }
  });
}

/**
 * Khi khởi động lại ngay sau cập nhật (--force-run) hoặc sau khôi phục sao lưu (--relaunch),
 * tiến trình cũ có thể còn đang đóng vài trăm mili-giây nên thử xin khóa đơn thể nhiều lần.
 */
function acquireSingleInstanceLock(): boolean {
  if (isE2E) return true;
  const isRelaunch = process.argv.includes('--force-run') || process.argv.includes('--relaunch');
  const maxAttempts = isRelaunch ? 12 : 1;
  const waitBuffer = isRelaunch ? new Int32Array(new SharedArrayBuffer(4)) : null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (app.requestSingleInstanceLock()) return true;
    if (attempt < maxAttempts && waitBuffer) {
      Atomics.wait(waitBuffer, 0, 0, 250);
    }
  }
  return false;
}

const lock = acquireSingleInstanceLock();
if (!lock) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);
  void app
    .whenReady()
    .then(initializeApplication)
    .catch((error: unknown) => {
      console.error(error);
      // Không thoát âm thầm: người dùng cần biết vì sao ứng dụng không mở được
      // (ví dụ cơ sở dữ liệu hỏng hoặc migration thất bại).
      dialog.showErrorBox(
        'Download video Tubmedia không thể khởi động',
        error instanceof Error ? error.message : String(error)
      );
      app.quit();
    });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !tray) app.quit();
});

app.on('before-quit', (event: ElectronEvent) => {
  if (!context || shutdownStarted) return;
  event.preventDefault();
  shutdownStarted = true;
  const current = context;
  context = null;
  stopSchedulers();

  // Sau phát hành 1.6.0 (2026-10-06): bấm X mà app không thoát hẳn. Mỗi bước dọn dẹp giờ có giới hạn thời gian (bước
  // treo thì chuyển sang bước sau — bước giết tiến trình con vẫn chạy), tổng tối đa 15 giây, và mọi diễn biến ghi
  // đồng bộ ra logs\shutdown.log. Chốt chặn cuối: hẹn giờ độc lập buộc app.exit nếu cả chuỗi vẫn không trả về.
  const trail = createShutdownTrail(current.userData);
  trail(`BẮT ĐẦU THOÁT (chế độ ${shutdownMode}, ${current.queue.activeCount()} tác vụ hàng đợi đang chạy)`);
  const watchdog = setTimeout(() => {
    trail(`QUÁ ${SHUTDOWN_WATCHDOG_MS} ms mà chuỗi dọn dẹp chưa trả về — BUỘC THOÁT`);
    try {
      current.database.close();
    } catch {
      // ignore
    }
    app.exit(0);
  }, SHUTDOWN_WATCHDOG_MS);

  void (async () => {
    try {
      const report = await runShutdownSequence(buildShutdownSteps(current, shutdownMode === 'preserve'), {
        totalTimeoutMs: SHUTDOWN_TOTAL_TIMEOUT_MS,
        trail
      });
      trail(`THOÁT XONG sau ${report.totalMs} ms${report.forced ? ' — buộc thoát vì quá giới hạn tổng' : ''}`);
    } catch (error) {
      trail(`LỖI ngoài dự kiến khi dọn dẹp: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      try {
        current.database.close();
      } catch {
        // ignore
      }
      clearTimeout(watchdog);
      app.exit(0);
    }
  })();
});
