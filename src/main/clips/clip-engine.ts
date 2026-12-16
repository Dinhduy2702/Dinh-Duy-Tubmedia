import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, extname, join } from 'node:path';
import {
  buildFfmpegStallMessage,
  FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
  FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
  isFfmpegFaststartSecondPassLine,
  parseFfmpegOutTimeSeconds
} from '@shared/utils/ffmpeg-progress.js';
import { sanitizeProgress } from '@shared/utils/progress-policy.js';
import { even } from '@shared/utils/quality-decision.js';
import { buildDiskFullWriteMessage, isDiskFullOutput } from '@shared/utils/disk-space-policy.js';
import type { ProjectItem, QueueJob, ResourceProfile } from '@shared/types/domain.js';
import { DiskFullError, ToolNotFoundError, ProcessingFailedError } from '@shared/errors/app-errors.js';
import type { ToolManager } from '../tools/tool-manager.js';
import type { ProcessManager } from '../processes/process-manager.js';
import { runFfmpegWithFastAacRescue } from '../processes/ffmpeg-aac-rescue.js';
import type { FileVerifier } from '../media/file-verifier.js';
import type { MediaAnalyzer } from '../media/media-analyzer.js';
import { buildHdrToSdrFilterChain, isHdrVideoSource, SDR_BT709_COLOR_ARGS } from '../media/aspect-ratio-filter.js';
import type { QuarantineService } from '../media/quarantine-service.js';
import { ensureDirectory } from '../files/ensure-directory.js';
import { ensureTubmediaOwnedDirectory, isReservedTubmediaDirectory } from '../files/file-ownership.js';
import { renameWithRetry } from '../files/non-conflicting-path.js';
export class ClipEngine {
  public constructor(
    private readonly tools: ToolManager,
    private readonly processes: ProcessManager,
    private readonly verifier: FileVerifier,
    private readonly quarantine: QuarantineService,
    private readonly analyzer?: MediaAnalyzer
  ) {}
  public async create(job: QueueJob, item: ProjectItem, input: string, tempFolder: string, resource: ResourceProfile, signal: AbortSignal, onProgress: (percent: number) => void): Promise<string> {
    const ffmpeg = this.tools.get('ffmpeg'); if (!ffmpeg.available || !ffmpeg.executablePath) throw new ToolNotFoundError('ffmpeg', ffmpeg.error ?? undefined);
    if (item.timestampStartSeconds === null && item.timestampEndSeconds === null && item.audioMode !== 'mute') return input;
    await ensureDirectory(tempFolder);
    if (isReservedTubmediaDirectory(tempFolder)) await ensureTubmediaOwnedDirectory(tempFolder, 'download-temp');
    const hasCut = item.timestampStartSeconds !== null || item.timestampEndSeconds !== null;
    const muteOnly = item.audioMode === 'mute' && !hasCut;
    const sourceExtension = extname(input).toLowerCase();
    const outputExtension = muteOnly && sourceExtension ? sourceExtension : '.mp4';
    const final = join(tempFolder, `clip-${item.position}-${item.id}${outputExtension}`);
    const pending = `${final}.pending${outputExtension}`;
    /* TUBMEDIA VERIFIED CLIP CHECKPOINT HOTFIX12 */
    const rangeStart = item.timestampStartSeconds ?? 0;
    if (
      (item.timestampStartSeconds !== null && (!Number.isFinite(item.timestampStartSeconds) || item.timestampStartSeconds < 0)) ||
      (item.timestampEndSeconds !== null && (!Number.isFinite(item.timestampEndSeconds) || item.timestampEndSeconds <= rangeStart))
    ) {
      throw new ProcessingFailedError('Mốc cắt không hợp lệ: thời điểm kết thúc phải lớn hơn thời điểm bắt đầu và các mốc không được âm.');
    }
    const sourceInfo = this.analyzer
      ? await this.analyzer.analyze(input, job.id).catch(() => null)
      : null;
    const expectAudio = item.audioMode !== 'mute' && (sourceInfo ? sourceInfo.audioCodec !== null : true);
    const availableDuration =
      sourceInfo && Number.isFinite(sourceInfo.duration) && sourceInfo.duration > 0
        ? Math.max(0, sourceInfo.duration - rangeStart)
        : null;
    const requestedDuration = item.timestampEndSeconds !== null
      ? item.timestampEndSeconds - rangeStart
      : 0;
    const expected =
      availableDuration !== null
        ? item.timestampEndSeconds !== null
          ? Math.min(requestedDuration, availableDuration)
          : availableDuration
        : requestedDuration;
    const receiptPath = `${final}.tubmedia-checkpoint.json`;
    const inputFile = await stat(input);
    const checkpointSignature = createHash('sha256')
      .update(JSON.stringify([
        input.replaceAll('\\', '/').toLowerCase(),
        inputFile.size,
        Math.round(inputFile.mtimeMs),
        item.timestampStartSeconds,
        item.timestampEndSeconds,
        item.audioMode
      ]), 'utf8')
      .digest('hex');
    let checkpointMatches = false;
    try {
      const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as { signature?: unknown };
      checkpointMatches = receipt.signature === checkpointSignature;
    } catch {
      checkpointMatches = false;
    }
    if (checkpointMatches) {
      const existingCheck = await this.verifier.verify(
        final, 'standard', expected > 0 ? expected : undefined,
        {
          jobId: job.id + '-clip-checkpoint', projectId: job.projectId, signal,
          expectedStreams: { video: true, audio: expectAudio }
        }
      );
      if (existingCheck.ok) {
        onProgress(100);
        return final;
      }
    }
    const args = ['-hide_banner', '-y', '-xerror', '-err_detect', 'explode'];
    if (item.timestampStartSeconds !== null) args.push('-ss', String(item.timestampStartSeconds));
    args.push('-i', input);
    if (item.timestampEndSeconds !== null) {
      const duration = item.timestampStartSeconds !== null ? item.timestampEndSeconds - item.timestampStartSeconds : item.timestampEndSeconds;
      args.push('-t', String(Math.max(0.01, duration)));
    }
    args.push('-map', '0:v:0');
    if (item.audioMode === 'mute') args.push('-an');
    else args.push('-map', '0:a:0?');
    if (muteOnly) {
      args.push('-c:v', 'copy');
    } else {
      const hdrToSdr = isHdrVideoSource(sourceInfo);
      const oddDimensions =
        sourceInfo !== null &&
        sourceInfo.width > 0 &&
        sourceInfo.height > 0 &&
        (sourceInfo.width % 2 !== 0 || sourceInfo.height % 2 !== 0);
      const vfParts: string[] = [];
      if (hdrToSdr) {
        vfParts.push(buildHdrToSdrFilterChain(ffmpeg.capabilities));
      }
      if (oddDimensions) {
        vfParts.push(`scale=${even(sourceInfo.width)}:${even(sourceInfo.height)}`);
      }
      if (vfParts.length > 0) {
        args.push('-vf', vfParts.join(','));
      }
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18');
      if (hdrToSdr) {
        args.push(...SDR_BT709_COLOR_ARGS);
      }
      args.push('-threads', String(resource.ffmpegThreads), '-filter_threads', String(resource.filterThreads));
      if (item.audioMode !== 'mute') args.push('-c:a', 'aac', '-ar', '48000');
      args.push('-movflags', '+faststart');
    }
    args.push('-progress', 'pipe:1', '-nostats', pending);
    const result = await runFfmpegWithFastAacRescue(
      this.processes,
      {
        jobId: job.id,
        projectId: job.projectId,
        tool: 'ffmpeg',
        executablePath: ffmpeg.executablePath,
        args,
        priority: resource.processPriority,
        cpuCapGroup: 'merge-encode',
        signal,
        timeoutMs: 24 * 60 * 60 * 1000,
        stallTimeoutMs: FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
        finalizeStallTimeoutMs: FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
        progressValueOfStdoutLine: parseFfmpegOutTimeSeconds,
        isFinalizeStderrLine: isFfmpegFaststartSecondPassLine,
        describeStall: ({ lastProgressValue }) => ({
          message: buildFfmpegStallMessage({
            stepLabel: 'cắt đoạn video',
            videoLabel: basename(input),
            sourceIndex: item.position,
            lastProgressSeconds: lastProgressValue
          }),
          details: {
            step: 'clip',
            sourcePath: input,
            sourceIndex: item.position,
            lastProgressSeconds: lastProgressValue
          }
        }),
        onStdoutLine: (line) => {
          if (!line.startsWith('out_time_ms=') || !Number.isFinite(expected) || expected <= 0) return;
          const microseconds = Number(line.slice(12));
          if (!Number.isFinite(microseconds)) return;
          onProgress(sanitizeProgress((microseconds / 1_000_000 / expected) * 100));
        }
      },
      {
        pendingPath: pending,
        logModule: 'clips',
        stepLabel: 'cắt đoạn video',
        videoLabel: basename(input),
        sourceIndex: item.position,
        onBeforeRetry: () => onProgress(0)
      }
    );
    if (result.code !== 0) {
      if (isDiskFullOutput(result.stderrTail)) {
        await rm(pending, { force: true }).catch(() => undefined);
        throw new DiskFullError(tempFolder, buildDiskFullWriteMessage(tempFolder, 'cắt đoạn video'));
      }
      try { await this.quarantine.move(pending, result.stderrTail || 'Tạo đoạn video thất bại.', { jobId: job.id, projectId: job.projectId }); } catch { /* pending chưa tồn tại */ }
      throw new ProcessingFailedError(result.stderrTail || 'Tạo đoạn video thất bại.');
    }
    let check: Awaited<ReturnType<FileVerifier['verify']>>;
    try {
      check = await this.verifier.verify(pending, 'standard', expected > 0 ? expected : undefined, { jobId: job.id, projectId: job.projectId, signal, expectedStreams: { video: true, audio: expectAudio } });
    } catch (error) {
      await rm(pending, { force: true }).catch(() => undefined);
      throw error;
    }
    if (!check.ok) {
      const quarantined = await this.quarantine.move(pending, check.reasons.join('; '), { jobId: job.id, projectId: job.projectId });
      throw new ProcessingFailedError(`Đoạn video bị lỗi và đã chuyển vào khu cách ly: ${quarantined}`);
    }
    const commitContext = { jobId: job.id, projectId: job.projectId };
    const backup = `${final}.previous-${Date.now()}.bak`;
    let hadExisting = false;
    try {
      await renameWithRetry(final, backup, commitContext);
      hadExisting = true;
    } catch { /* final chưa tồn tại */ }
    try {
      await renameWithRetry(pending, final, commitContext);
    } catch (error) {
      if (hadExisting) await renameWithRetry(backup, final, commitContext).catch(() => undefined);
      throw error;
    }
    if (hadExisting) await rm(backup, { force: true });
    await writeFile(
      receiptPath,
      JSON.stringify({ version: 1, signature: checkpointSignature, createdAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8'
    ).catch(() => undefined);
    onProgress(100); return final;
  }
}
