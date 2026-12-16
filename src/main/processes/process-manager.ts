import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as osConstants, setPriority as osSetPriority } from 'node:os';
import type { ProcessPriority } from '@shared/types/domain.js';
import {
  ProcessCancelledError,
  ProcessSpawnError,
  ProcessStalledError,
  ProcessTimeoutError
} from '@shared/errors/app-errors.js';
import type { Logger } from '../logging/logger.js';
import { toSignedExitCode } from '@shared/utils/nvenc-diagnosis.js';
import {
  defaultYtDlpRuntimeTemp,
  isYtDlpExecutable,
  type YtDlpRuntimeAllocation,
  type YtDlpRuntimeTemp
} from './ytdlp-runtime-temp.js';
import {
  defaultWindowsJobHost,
  type JobCpuCapGroup,
  type WindowsJobHost
} from './windows-job-host.js';

export interface ProcessStallInfo {
  stallTimeoutMs: number;
  lastProgressValue: number | null;
  inFinalize: boolean;
}

export interface ProcessRunOptions {
  jobId: string;
  projectId?: string | null;
  tool: string;
  executablePath: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  priority?: ProcessPriority;
  cpuCapGroup?: JobCpuCapGroup;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  finalizeStallTimeoutMs?: number;
  progressValueOfStdoutLine?: (line: string) => number | null;
  isFinalizeStderrLine?: (line: string) => boolean;
  describeStall?: (info: ProcessStallInfo) => { message: string; details?: Record<string, unknown> } | string;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}
export interface ProcessResult {
  code: number;
  stdoutTail: string;
  stderrTail: string;
  durationMs: number;
}
interface Managed {
  id: string;
  jobId: string;
  tool: string;
  process: ChildProcessWithoutNullStreams;
  startedAt: number;
  priority: ProcessPriority;
  suspended: boolean;
  controlTail: Promise<void>;
}

export const TRANSIENT_WINDOWS_PROCESS_ERRORS = [87, 1168] as const;
export const TRANSIENT_WINDOWS_PROCESS_NTSTATUS = [
  -1073741813, // 0xC000000B — STATUS_INVALID_CID: PID vừa biến mất.
  -1073741558 // 0xC000010A — STATUS_PROCESS_IS_TERMINATING.
] as const;

export function isTransientWindowsProcessNtStatus(status: number): boolean {
  return TRANSIENT_WINDOWS_PROCESS_NTSTATUS.includes(
    status as (typeof TRANSIENT_WINDOWS_PROCESS_NTSTATUS)[number]
  );
}

export function buildWindowsProcessControlScript(pid: number, action: 'pause' | 'resume'): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`PID Windows không hợp lệ: ${pid}`);
  }

  const nativeMethod = action === 'pause' ? 'NtSuspendProcess' : 'NtResumeProcess';
  const operation = action === 'pause' ? 'tạm dừng' : 'tiếp tục';
  const reverseForResume = action === 'resume' ? '$targets.Reverse()' : '';
  const transientWindowsErrors = TRANSIENT_WINDOWS_PROCESS_ERRORS.join(', ');
  const transientNtStatus = TRANSIENT_WINDOWS_PROCESS_NTSTATUS.join(', ');

  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$transientWindowsErrors = @(${transientWindowsErrors})
$transientNtStatus = @(${transientNtStatus})
if (-not ('Tubmedia.NativeProcessControl' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Tubmedia {
  public static class NativeProcessControl {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    public static extern int NtSuspendProcess(IntPtr processHandle);
    [DllImport("ntdll.dll")]
    public static extern int NtResumeProcess(IntPtr processHandle);
  }
}
'@
}
$allProcesses = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$targets = New-Object 'System.Collections.Generic.List[int]'
$controlledTargets = New-Object 'System.Collections.Generic.List[int]'
$rootUnavailable = $false
$rootFailureMessage = $null
function Add-TubmediaProcessTree([int]$currentProcessId) {
  foreach ($childProcess in $allProcesses | Where-Object { [int]$_.ParentProcessId -eq $currentProcessId }) {
    Add-TubmediaProcessTree ([int]$childProcess.ProcessId)
  }
  [void]$targets.Add($currentProcessId)
}
Add-TubmediaProcessTree ${pid}
${reverseForResume}
foreach ($targetProcessId in $targets) {
  $handle = [Tubmedia.NativeProcessControl]::OpenProcess(0x0800, $false, $targetProcessId)
  if ($handle -eq [IntPtr]::Zero) {
    $openError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($transientWindowsErrors -contains $openError) {
      if ($targetProcessId -eq ${pid}) {
        $rootUnavailable = $true
      }
      continue
    }
    if ($targetProcessId -eq ${pid}) {
      $rootFailureMessage = "Không thể mở tiến trình PID ${pid} để ${operation}. Mã Windows: $openError"
    }
    continue
  }
  try {
    $result = [Tubmedia.NativeProcessControl]::${nativeMethod}($handle)
    if ($result -eq 0) {
      [void]$controlledTargets.Add($targetProcessId)
      continue
    }
    if ($transientNtStatus -contains $result) {
      if ($targetProcessId -eq ${pid}) {
        $rootUnavailable = $true
      }
      continue
    }
    if ($targetProcessId -eq ${pid}) {
      $rootFailureMessage = "Windows không thể ${operation} PID $targetProcessId. Mã NTSTATUS: $result"
    }
  } finally {
    [void][Tubmedia.NativeProcessControl]::CloseHandle($handle)
  }
}
${
  action === 'pause'
    ? `if ($rootUnavailable -or $null -ne $rootFailureMessage) {
  # Tiến trình cha đã kết thúc trong lúc duyệt cây. Hoàn tác các tiến trình con
  # vừa tạm dừng để không để lại FFmpeg/aria2c bị treo mồ côi.
  foreach ($controlledProcessId in $controlledTargets) {
    if ($controlledProcessId -eq ${pid}) {
      continue
    }
    $rollbackHandle = [Tubmedia.NativeProcessControl]::OpenProcess(0x0800, $false, $controlledProcessId)
    if ($rollbackHandle -eq [IntPtr]::Zero) {
      continue
    }
    try {
      [void][Tubmedia.NativeProcessControl]::NtResumeProcess($rollbackHandle)
    } finally {
      [void][Tubmedia.NativeProcessControl]::CloseHandle($rollbackHandle)
    }
  }
}`
    : ''
}
if ($null -ne $rootFailureMessage) {
  throw $rootFailureMessage
}
`;
}

export function processEnvironmentFor(
  tool: string,
  overrides?: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return {
    ...inherited,
    ...(tool === 'yt-dlp'
      ? {
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1'
        }
      : {}),
    ...overrides
  };
}

class RingLines {
  private readonly lines: string[] = [];
  public constructor(private readonly max = 400) {}
  public push(line: string): void {
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }
  public text(): string {
    return this.lines.join('\n');
  }
}
function lineConsumer(stream: NodeJS.ReadableStream, callback: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n|\r/);
      buffer = lines.pop() ?? '';
      for (const line of lines) callback(line);
    });
    stream.on('end', () => {
      if (buffer) callback(buffer);
      resolve();
    });
    stream.on('error', reject);
  });
}
export class ProcessManager {
  private readonly active = new Map<string, Managed>();
  public constructor(
    private readonly logger: Logger,
    private readonly ytDlpRuntimeTemp: YtDlpRuntimeTemp = defaultYtDlpRuntimeTemp,
    private readonly jobHost: WindowsJobHost = defaultWindowsJobHost
  ) {
    if (this.jobHost.isEnabled()) {
      void this.jobHost.ensureReady();
    }
  }
  public setBackgroundEncodeCpuCap(percentOfAppCpus: number | null, appLogicalCpus: number): void {
    this.jobHost.setEncodeCpuCapPercent(percentOfAppCpus, appLogicalCpus);
  }
  public setMergeCpuCap(percentOfAppCpus: number | null, appLogicalCpus: number): void {
    this.jobHost.setMergeCpuCapPercent(percentOfAppCpus, appLogicalCpus);
  }
  public count(): number {
    return this.active.size;
  }
  public hasJob(jobId: string): boolean {
    return [...this.active.values()].some((item) => item.jobId === jobId);
  }
  public isToolActive(tool: string): boolean {
    return [...this.active.values()].some((item) => item.tool === tool);
  }
  public logEvent(
    level: 'info' | 'warn',
    module: string,
    eventCode: string,
    message: string,
    context?: { jobId?: string; projectId?: string | null; metadata?: Record<string, unknown> }
  ): void {
    const details = {
      ...(context?.jobId ? { jobId: context.jobId } : {}),
      ...(context?.projectId ? { projectId: context.projectId } : {}),
      ...(context?.metadata ? { metadata: context.metadata } : {})
    };
    if (level === 'warn') this.logger.warn(module, eventCode, message, details);
    else this.logger.info(module, eventCode, message, details);
  }
  /** 2026-11-05 (sửa B): PID các tiến trình `tool` của những tác vụ này đang chạy ở mức ưu tiên thấp (việc nền của app). */
  public lowPriorityPids(jobIds: ReadonlySet<string>, tool: string): number[] {
    const pids: number[] = [];
    for (const item of this.active.values()) {
      if (item.tool !== tool || !jobIds.has(item.jobId) || !item.process.pid) continue;
      if (item.priority === 'below_normal' || item.priority === 'idle') pids.push(item.process.pid);
    }
    return pids;
  }
  public async run(options: ProcessRunOptions): Promise<ProcessResult> {
    const id = randomUUID();
    const startedAt = Date.now();
    const stdout = new RingLines();
    const stderr = new RingLines();
    // yt-dlp (PyInstaller một tệp) bị taskkill /F thì để sót %TEMP%\_MEIxxxx — cho mỗi tiến trình một thư mục tạm riêng,
    // xóa khi tiến trình kết thúc (xem ytdlp-runtime-temp.ts).
    const runtimeTemp: YtDlpRuntimeAllocation | null = isYtDlpExecutable(options.executablePath)
      ? await this.ytDlpRuntimeTemp.allocate().catch(() => null)
      : null;
    if (this.jobHost.isEnabled()) {
      await this.jobHost.ensureReady();
    }
    const child = spawn(options.executablePath, options.args, {
      cwd: options.cwd,
      env: processEnvironmentFor(options.tool, { ...(runtimeTemp?.env ?? {}), ...options.env }),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    // Nếu tiến trình thoát ngay, ghi/đóng stdin có thể phát 'error' (EPIPE). Không có
    // listener thì lỗi này trở thành uncaught exception trong main process.
    child.stdin.on('error', () => undefined);
    child.stdin.end();
    const managed: Managed = {
      id,
      jobId: options.jobId,
      tool: options.tool,
      process: child,
      startedAt,
      priority: options.priority ?? 'below_normal',
      suspended: false,
      controlTail: Promise.resolve()
    };
    this.active.set(id, managed);
    // Đăng ký lắng nghe error/close/stdout/stderr ĐỒNG BỘ ngay sau spawn (không chen await ở giữa)
    // để các tiến trình cực ngắn (như ffmpeg -muxers/-version thoát trong vài ms) không bao giờ mất sự kiện close.
    const exitPromise = new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode) => resolve(exitCode ?? -1));
    });
    exitPromise.catch(() => undefined);
    let assignSettled = !child.pid || !this.jobHost.isEnabled();
    const earlyStdoutLines: string[] = [];
    const earlyStderrLines: string[] = [];
    const assignPromise = assignSettled
      ? Promise.resolve()
      : this.jobHost
          .assignProcess(child.pid!, options.cpuCapGroup ?? 'default')
          .catch(() => undefined);
    this.logger.info('process', 'PROCESS_STARTED', `${options.tool} PID ${child.pid ?? 0} đã bắt đầu.`, {
      jobId: options.jobId,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      metadata: { executable: options.executablePath, argsCount: options.args.length }
    });
    if (child.pid && process.platform === 'win32') void this.setPriority(child.pid, managed.priority);
    let cancelled = false;
    const abort = (): void => {
      cancelled = true;
      void this.kill(id).catch((error) => {
        this.logger.error(
          'process',
          'PROCESS_CANCEL_FAILED',
          `Không thể hủy cây tiến trình ${options.tool}: ${error instanceof Error ? error.message : String(error)}`,
          {
            jobId: options.jobId,
            ...(options.projectId ? { projectId: options.projectId } : {})
          }
        );
      });
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    // Tín hiệu có thể đã bị hủy trước khi tiến trình được tạo (người dùng bấm Hủy
    // giữa hai bước). Sự kiện 'abort' sẽ không bắn lại nên phải xử lý ngay tại đây.
    if (options.signal?.aborted) abort();
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          this.logger.warn('process', 'PROCESS_TIMEOUT', `${options.tool} quá thời gian.`, {
            jobId: options.jobId
          });
          void this.kill(id).catch((error) => {
            this.logger.error(
              'process',
              'PROCESS_TIMEOUT_KILL_FAILED',
              `Không thể kết thúc cây tiến trình quá hạn: ${error instanceof Error ? error.message : String(error)}`,
              { jobId: options.jobId }
            );
          });
        }, options.timeoutMs)
      : null;
    let stdoutCallbackEnabled = true;
    let stderrCallbackEnabled = true;
    const watchStall = Boolean(
      options.stallTimeoutMs && options.stallTimeoutMs > 0 && options.progressValueOfStdoutLine
    );
    let maxProgressValue: number | null = null;
    let inFinalize = false;
    let unpausedIdleMs = 0;
    let lastStallSampleAt = Date.now();
    let stalled = false;
    let triggeredStallLimitMs = options.stallTimeoutMs ?? 0;
    const stallTimer = watchStall
      ? setInterval(
          () => {
            const now = Date.now();
            const delta = Math.max(0, now - lastStallSampleAt);
            lastStallSampleAt = now;
            if (!managed.suspended) {
              unpausedIdleMs += delta;
            }
            const baseLimit = options.stallTimeoutMs ?? 0;
            const limit = inFinalize
              ? Math.max(baseLimit, options.finalizeStallTimeoutMs ?? baseLimit)
              : baseLimit;
            if (!stalled && !cancelled && !timedOut && unpausedIdleMs >= limit) {
              stalled = true;
              triggeredStallLimitMs = limit;
              this.logger.warn(
                'process',
                'PROCESS_STALLED',
                `${options.tool} đứng tiến độ quá ${Math.round(limit / 1000)} giây.`,
                {
                  jobId: options.jobId,
                  ...(options.projectId ? { projectId: options.projectId } : {}),
                  metadata: {
                    pid: child.pid ?? 0,
                    lastProgressValue: maxProgressValue,
                    stallTimeoutMs: limit,
                    inFinalize
                  }
                }
              );
              void this.kill(id).catch((error) => {
                this.logger.error(
                  'process',
                  'PROCESS_STALL_KILL_FAILED',
                  `Không thể kết thúc cây tiến trình bị đứng tiến độ: ${error instanceof Error ? error.message : String(error)}`,
                  { jobId: options.jobId, ...(options.projectId ? { projectId: options.projectId } : {}) }
                );
              });
            }
          },
          Math.max(25, Math.min(2_000, Math.floor((options.stallTimeoutMs ?? 1_000) / 4)))
        )
      : null;
    const invokeStdoutCallback = (line: string): void => {
      if (!stdoutCallbackEnabled || !options.onStdoutLine) return;
      try {
        options.onStdoutLine(line);
      } catch (error) {
        stdoutCallbackEnabled = false;
        this.logger.warn(
          'process',
          'PROCESS_STDOUT_CALLBACK_DISABLED',
          'Đã bỏ qua lỗi đọc tiến trình stdout để tiến trình media tiếp tục an toàn.',
          {
            jobId: options.jobId,
            ...(options.projectId ? { projectId: options.projectId } : {}),
            metadata: {
              tool: options.tool,
              error: error instanceof Error ? error.message : String(error),
              line: line.slice(-500)
            }
          }
        );
      }
    };
    const invokeStderrCallback = (line: string): void => {
      if (!stderrCallbackEnabled || !options.onStderrLine) return;
      try {
        options.onStderrLine(line);
      } catch (error) {
        stderrCallbackEnabled = false;
        this.logger.warn(
          'process',
          'PROCESS_STDERR_CALLBACK_DISABLED',
          'Đã bỏ qua lỗi đọc tiến trình stderr để tiến trình media tiếp tục an toàn.',
          {
            jobId: options.jobId,
            ...(options.projectId ? { projectId: options.projectId } : {}),
            metadata: {
              tool: options.tool,
              error: error instanceof Error ? error.message : String(error),
              line: line.slice(-500)
            }
          }
        );
      }
    };
    const outPromise = lineConsumer(child.stdout, (line) => {
      stdout.push(line);
      if (watchStall && options.progressValueOfStdoutLine) {
        const progressValue = options.progressValueOfStdoutLine(line);
        if (
          progressValue !== null &&
          Number.isFinite(progressValue) &&
          (maxProgressValue === null ? progressValue > 0 : progressValue > maxProgressValue + 1e-6)
        ) {
          maxProgressValue = progressValue;
          unpausedIdleMs = 0;
          lastStallSampleAt = Date.now();
        }
      }
      if (!assignSettled) {
        if (options.onStdoutLine) earlyStdoutLines.push(line);
        return;
      }
      invokeStdoutCallback(line);
    });
    const errPromise = lineConsumer(child.stderr, (line) => {
      stderr.push(line);
      if (watchStall && !inFinalize && options.isFinalizeStderrLine?.(line)) {
        inFinalize = true;
        unpausedIdleMs = 0;
        lastStallSampleAt = Date.now();
      }
      if (!assignSettled) {
        if (options.onStderrLine) earlyStderrLines.push(line);
        return;
      }
      invokeStderrCallback(line);
    });
    let code: number;
    try {
      await assignPromise;
      assignSettled = true;
      for (const line of earlyStdoutLines.splice(0)) invokeStdoutCallback(line);
      for (const line of earlyStderrLines.splice(0)) invokeStderrCallback(line);
      code = await exitPromise;
    } catch (error) {
      await Promise.allSettled([outPromise, errPromise]);
      throw new ProcessSpawnError(options.tool, error instanceof Error ? error.message : String(error));
    } finally {
      if (timer) clearTimeout(timer);
      if (stallTimer) clearInterval(stallTimer);
      options.signal?.removeEventListener('abort', abort);
      this.active.delete(id);
      if (runtimeTemp) void runtimeTemp.release();
    }
    await Promise.allSettled([outPromise, errPromise]);
    const result = {
      code,
      stdoutTail: stdout.text(),
      stderrTail: stderr.text(),
      durationMs: Date.now() - startedAt
    };
    this.logger.info('process', 'PROCESS_FINISHED', `${options.tool} kết thúc với mã ${toSignedExitCode(code)}.`, {
      jobId: options.jobId,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      metadata: { durationMs: result.durationMs }
    });
    if (cancelled) throw new ProcessCancelledError();
    if (stalled) {
      const stallInfo: ProcessStallInfo = {
        stallTimeoutMs: triggeredStallLimitMs,
        lastProgressValue: maxProgressValue,
        inFinalize
      };
      const described = options.describeStall?.(stallInfo);
      const fallbackMessage = `${options.tool} bị đứng tiến độ quá ${Math.max(1, Math.round(triggeredStallLimitMs / 1000))} giây nên đã được dừng an toàn.`;
      const message =
        typeof described === 'string'
          ? described
          : described?.message?.trim() || fallbackMessage;
      const extraDetails = typeof described === 'object' && described !== null ? described.details : undefined;
      throw new ProcessStalledError(options.tool, message, {
        stallTimeoutMs: triggeredStallLimitMs,
        lastProgressValue: maxProgressValue,
        inFinalize,
        ...(extraDetails ?? {})
      });
    }
    if (timedOut) throw new ProcessTimeoutError(options.tool, options.timeoutMs ?? 0);
    return result;
  }
  public setPriority(pid: number, priority: ProcessPriority): Promise<void> {
    if (process.platform !== 'win32') return Promise.resolve();
    const map: Record<ProcessPriority, number> = {
      idle: osConstants.priority.PRIORITY_LOW,
      below_normal: osConstants.priority.PRIORITY_BELOW_NORMAL,
      normal: osConstants.priority.PRIORITY_NORMAL,
      above_normal: osConstants.priority.PRIORITY_ABOVE_NORMAL,
      high: osConstants.priority.PRIORITY_HIGH
    };
    try {
      osSetPriority(pid, map[priority]);
    } catch {
      // Tiến trình đã thoát hoặc không đủ quyền đổi ưu tiên — bỏ qua an toàn.
    }
    return Promise.resolve();
  }
  private matchesJobFamily(candidateJobId: string, jobId: string): boolean {
    return candidateJobId === jobId || candidateJobId.startsWith(`${jobId}-`);
  }
  public async pauseByJob(jobId: string): Promise<number> {
    let paused = 0;
    for (const [id, process] of this.active) {
      if (!this.matchesJobFamily(process.jobId, jobId)) continue;
      await this.pause(id);
      paused += 1;
    }
    return paused;
  }
  public async resumeByJob(jobId: string): Promise<void> {
    for (const [id, p] of this.active) {
      if (this.matchesJobFamily(p.jobId, jobId)) await this.resume(id);
    }
  }
  private async pause(id: string): Promise<void> {
    await this.setSuspended(id, true);
  }
  private async resume(id: string): Promise<void> {
    await this.setSuspended(id, false);
  }
  public async kill(id: string): Promise<void> {
    const m = this.active.get(id);
    if (!m?.process.pid) return;
    if (process.platform === 'win32') {
      const child = spawn('taskkill.exe', ['/PID', String(m.process.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      });
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          try {
            m.process.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(new Error('taskkill quá thời gian 12 giây.'));
        }, 12_000);
        timer.unref?.();
        child.once('error', (error) => finish(error instanceof Error ? error : new Error(String(error))));
        child.once('close', (code) =>
          code === 0 || code === 128
            ? finish()
            : finish(new Error(`taskkill thất bại với mã ${code ?? -1}.`))
        );
      });
    } else m.process.kill('SIGKILL');
  }
  public async killByJob(jobId: string): Promise<void> {
    for (const [id, p] of this.active) {
      if (this.matchesJobFamily(p.jobId, jobId)) await this.kill(id);
    }
  }
  public async shutdown(): Promise<void> {
    // allSettled: một tiến trình không kill được không được làm bỏ sót các tiến trình còn lại.
    const results = await Promise.allSettled([...this.active.keys()].map((id) => this.kill(id)));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length > 0) {
      this.logger.warn(
        'process',
        'PROCESS_SHUTDOWN_PARTIAL',
        `Không thể kết thúc ${failed.length}/${results.length} tiến trình khi đóng ứng dụng.`
      );
    }
    this.jobHost.dispose();
  }

  private async setSuspended(id: string, suspended: boolean): Promise<void> {
    const managed = this.active.get(id);
    if (!managed?.process.pid) return;

    const requestedControl = managed.controlTail.then(async () => {
      if (this.active.get(id) !== managed || !managed.process.pid) return;
      if (managed.suspended === suspended) return;

      if (process.platform === 'win32') {
        await this.controlWindowsProcessTree(managed.process.pid, suspended ? 'pause' : 'resume');
      } else {
        managed.process.kill(suspended ? 'SIGSTOP' : 'SIGCONT');
      }

      managed.suspended = suspended;
    });

    managed.controlTail = requestedControl.catch(() => undefined);
    await requestedControl;
  }

  private async controlWindowsProcessTree(pid: number, action: 'pause' | 'resume'): Promise<void> {
    const operation = action === 'pause' ? 'tạm dừng' : 'tiếp tục';
    await this.runPowerShell(
      buildWindowsProcessControlScript(pid, action),
      `Không thể ${operation} tiến trình nền`
    );
  }

  private async runPowerShell(command: string, failureMessage: string): Promise<void> {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(new Error(`${failureMessage} (quá thời gian 15 giây).`));
      }, 15_000);
      timer.unref?.();
      child.once('error', (error) => finish(error instanceof Error ? error : new Error(String(error))));
      child.once('close', (code) => {
        if (code === 0) {
          finish();
          return;
        }
        const detail = stderr.trim();
        finish(new Error(detail ? `${failureMessage}: ${detail}` : `${failureMessage} (mã ${code ?? -1}).`));
      });
    });
  }
}
