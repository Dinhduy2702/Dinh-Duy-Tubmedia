import { createHash, randomUUID } from 'node:crypto';
import { access, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type {
  MediaInfo,
  QualityDecision,
  QualityProfile,
  QueueJob,
  ResourceProfile
} from '@shared/types/domain.js';
import { decideQuality } from '@shared/utils/quality-decision.js';
import {
  isNvencEncoder,
  selectVideoEncoder,
  type ResolvedVideoEncoder
} from '@shared/utils/encoder-selection.js';
import { sanitizeFilename } from '@shared/utils/filename.js';
import { matchNormalizationTarget } from '@shared/utils/normalization-match.js';
import { buildAnullsrcInput, clampAacChannels, sourceEquivalentVideoBitrate } from '@shared/utils/merge-target.js';
import {
  buildFfmpegStallMessage,
  FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
  FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
  isFfmpegFaststartSecondPassLine,
  parseFfmpegOutTimeSeconds
} from '@shared/utils/ffmpeg-progress.js';
import { sanitizeProgress } from '@shared/utils/progress-policy.js';
import { buildDiskFullWriteMessage, isDiskFullOutput } from '@shared/utils/disk-space-policy.js';
import { DiskFullError, ProcessingFailedError, ToolNotFoundError } from '@shared/errors/app-errors.js';
import type { ToolManager } from '../tools/tool-manager.js';
import type { ProcessManager, ProcessResult } from '../processes/process-manager.js';
import { runFfmpegWithFastAacRescue } from '../processes/ffmpeg-aac-rescue.js';
import type { MediaAnalyzer } from '../media/media-analyzer.js';
import type { FileVerifier } from '../media/file-verifier.js';
import type { QuarantineService } from '../media/quarantine-service.js';
import type { Logger } from '../logging/logger.js';
import { ensureDirectory } from '../files/ensure-directory.js';
import { ensureTubmediaOwnedDirectory, isReservedTubmediaDirectory } from '../files/file-ownership.js';
import { renameWithRetry } from '../files/non-conflicting-path.js';

export interface NormalizeTarget {
  width: number;
  height: number;
  fps: number;
  hdr: boolean;
  colorTransfer?: 'smpte2084' | 'arib-std-b67' | null;
  videoCodec: 'h264' | 'hevc';
  pixelFormat: string;
  audioCodec: 'aac' | null;
  sampleRate: number | null;
  channels: number | null;
  videoBitrate?: number | null;
}

function safeCpuPreset(value: string | undefined): string {
  if (!value || /^p[1-7]$/i.test(value)) return 'veryfast';
  return value;
}

function safeNvencPreset(value: string | undefined): string {
  return value && /^p[1-7]$/i.test(value) ? value.toLowerCase() : 'p5';
}

function normalizedExtension(path: string): string {
  return extname(path).toLocaleLowerCase('en-US');
}

const MAX_SAFE_TEMP_PATH_LENGTH = 250;
const PENDING_SUFFIX_RESERVE = 24;

function trimStemSafely(stem: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (stem.length <= maxLength) return stem;
  let sliced = stem.slice(0, maxLength);
  const last = sliced.charCodeAt(sliced.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) sliced = sliced.slice(0, -1);
  return sliced.replace(/[. ]+$/g, '');
}

function buildBoundedCachePath(outputFolder: string, safeStem: string, suffix: string, fallbackShortTag: string): string {
  const maxFinalLength = MAX_SAFE_TEMP_PATH_LENGTH - PENDING_SUFFIX_RESERVE;
  const separatorLength = 1;
  const maxStemLength = maxFinalLength - outputFolder.length - separatorLength - suffix.length;
  if (maxStemLength >= 4) {
    const trimmed = trimStemSafely(safeStem, maxStemLength) || 'v';
    return join(outputFolder, `${trimmed}${suffix}`);
  }
  const compactSuffix = suffix.replace(/^\./, '');
  const withoutStem = join(outputFolder, compactSuffix);
  if (withoutStem.length <= maxFinalLength) return withoutStem;
  return join(outputFolder, `${fallbackShortTag}.mp4`);
}

/**
 * Tệp tạm riêng cho MỖI lần làm bản đệm (hai quy trình dùng chung một nguồn trước đây cùng ghi vào "<bản đệm>.pending.mp4").
 * Giữ đuôi ".pending.mp4" và kẹp độ dài đường dẫn <= 250 ký tự (tránh lỗi Windows 260 ký tự).
 */
function cachePendingPath(final: string): string {
  const candidate = final + '.' + randomUUID().slice(0, 8) + '.pending.mp4';
  if (candidate.length <= MAX_SAFE_TEMP_PATH_LENGTH) return candidate;
  const hash = createHash('sha256').update(final).digest('hex').slice(0, 10);
  const compact = join(dirname(final), `${hash}.${randomUUID().slice(0, 6)}.pending.mp4`);
  if (compact.length <= MAX_SAFE_TEMP_PATH_LENGTH) return compact;
  return join(dirname(final), `${randomUUID().slice(0, 8)}.pending.mp4`);
}

export class NormalizeEngine {
  private activeGpuJobs = 0;
  private readonly gpuWaiters: Array<() => void> = [];

  public constructor(
    private readonly tools: ToolManager,
    private readonly processes: ProcessManager,
    private readonly analyzer: MediaAnalyzer,
    private readonly verifier: FileVerifier,
    private readonly quarantine: QuarantineService,
    private readonly logger: Logger
  ) {}

  private async withGpuSlot<T>(limit: number, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const safeLimit = Math.max(1, Math.floor(limit));
    if (this.activeGpuJobs >= safeLimit) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error('Đã dừng khi đang chờ lượt GPU.'));
          return;
        }
        const onAbort = (): void => {
          const index = this.gpuWaiters.indexOf(wake);
          if (index >= 0) this.gpuWaiters.splice(index, 1);
          reject(signal.reason instanceof Error ? signal.reason : new Error('Đã dừng khi đang chờ lượt GPU.'));
        };
        const wake = (): void => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        this.gpuWaiters.push(wake);
      });
    }
    this.activeGpuJobs += 1;
    try {
      return await run();
    } finally {
      this.activeGpuJobs = Math.max(0, this.activeGpuJobs - 1);
      const next = this.gpuWaiters.shift();
      if (next) next();
    }
  }

  public async normalize(
    job: QueueJob,
    input: string,
    outputFolder: string,
    profile: QualityProfile,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (percent: number) => void
  ): Promise<string> {
    const source = await this.analyzer.analyze(input, job.id);
    const decision = decideQuality(source, profile);
    if (decision.action === 'COPY') return input;

    const target: NormalizeTarget = {
      width: decision.target.width,
      height: decision.target.height,
      fps: decision.target.fps,
      hdr: decision.target.hdr,
      videoCodec: decision.target.videoCodec === 'hevc' ? 'hevc' : 'h264',
      pixelFormat: decision.target.pixelFormat,
      audioCodec: decision.target.audioCodec ? 'aac' : null,
      sampleRate: decision.target.sampleRate,
      channels: decision.target.channels,
      videoBitrate: null
    };

    return this.normalizeToTarget(
      job,
      input,
      source,
      outputFolder,
      target,
      resource,
      signal,
      onProgress,
      profile,
      decision
    );
  }

  /**
   * Remux stream-compatible media to a clean MP4 without re-encoding.
   * This is the fast fallback for mixed containers or broken timestamps before
   * resorting to an expensive full normalization pass.
   *
   * `sourceDecodeVerified`: nguồn đã được giải mã toàn bộ ngay trước đó (bước "kiểm tra toàn bộ nguồn stream-copy" của
   * MergeEngine) → tệp vừa remux chỉ cần kiểm standard, khỏi giải mã lần hai.
   */
  public async remuxForConcat(
    job: QueueJob,
    input: string,
    outputFolder: string,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (percent: number) => void,
    options: { sourceDecodeVerified?: boolean; sourceIndex?: number; sourceLabel?: string } = {}
  ): Promise<string> {
    const source = await this.analyzer.analyze(input, job.id);
    const ffmpeg = this.tools.get('ffmpeg');
    if (!ffmpeg.available || !ffmpeg.executablePath) throw new ToolNotFoundError('ffmpeg', ffmpeg.error ?? undefined);

    await ensureDirectory(outputFolder);
    if (isReservedTubmediaDirectory(outputFolder)) {
      await ensureTubmediaOwnedDirectory(outputFolder, 'normalize-cache');
    }
    const key = await this.cacheKey(input, {
      operation: 'remux-v4-core-resilience',
      format: 'mp4',
      videoCodec: source.videoCodec,
      audioCodec: source.audioCodec
    });
    const safe = sanitizeFilename(basename(input).replace(/\.[^.]+$/, ''));
    const final = buildBoundedCachePath(outputFolder, safe, `.${key}.remux.mp4`, `${key}.r`);
    const pending = cachePendingPath(final);

    if (await this.validRemuxCache(final, source, job, signal)) {
      this.logger.info('normalize', 'REMUX_CACHE_HIT', 'Đã dùng lại tệp remux tương thích trong bộ nhớ đệm.', {
        ...(job.projectId ? { projectId: job.projectId } : {}),
        jobId: job.id,
        metadata: { input, cached: final }
      });
      onProgress(100);
      return final;
    }

    await rm(pending, { force: true });
    let result: ProcessResult;
    try {
      result = await this.processes.run({
        jobId: job.id,
        projectId: job.projectId,
        tool: 'ffmpeg',
        executablePath: ffmpeg.executablePath,
        args: [
          '-hide_banner', '-nostdin', '-y',
          '-fflags', '+genpts',
          '-copyts',
          '-start_at_zero',
          '-i', input,
          '-map', '0:v:0',
          '-map', '0:a:0?',
          '-map_metadata', '-1',
          '-map_chapters', '-1',
          '-c', 'copy',
          '-avoid_negative_ts', 'make_zero',
          '-movflags', '+faststart',
          '-video_track_timescale', '90000',
          '-progress', 'pipe:1',
          '-nostats',
          pending
        ],
        priority: resource.processPriority,
        cpuCapGroup: 'merge-encode',
        signal,
        timeoutMs: 12 * 60 * 60 * 1000,
        stallTimeoutMs: FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
        finalizeStallTimeoutMs: FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
        progressValueOfStdoutLine: parseFfmpegOutTimeSeconds,
        isFinalizeStderrLine: isFfmpegFaststartSecondPassLine,
        describeStall: ({ lastProgressValue }) => ({
          message: buildFfmpegStallMessage({
            stepLabel: 'đóng gói lại (remux)',
            videoLabel: options.sourceLabel ?? basename(input),
            sourceIndex: options.sourceIndex ?? null,
            lastProgressSeconds: lastProgressValue
          }),
          details: {
            step: 'remux',
            sourcePath: input,
            sourceIndex: options.sourceIndex ?? null,
            lastProgressSeconds: lastProgressValue
          }
        }),
        onStdoutLine: (line) => {
          if (!line.startsWith('out_time_ms=')) return;
          const microseconds = Number(line.slice(12));
          if (!Number.isFinite(microseconds) || source.duration <= 0) return;
          onProgress(sanitizeProgress((microseconds / 1_000_000 / source.duration) * 100));
        }
      });
    } catch (error) {
      await rm(pending, { force: true }).catch(() => undefined);
      throw error;
    }

    if (result.code !== 0) {
      await rm(pending, { force: true });
      if (isDiskFullOutput(result.stderrTail)) {
        throw new DiskFullError(outputFolder, buildDiskFullWriteMessage(outputFolder, 'remux video'));
      }
      throw new ProcessingFailedError(result.stderrTail || 'Remux video thất bại.');
    }

    // Tệp vừa remux phải giải mã được TOÀN BỘ hình + tiếng (mức deep, như bản đệm lấy lại — FIX18). Remux là chép luồng nên
    // gói hỏng của nguồn đi thẳng sang; ở bước chuẩn hóa timestamp, tệp remux thay chỗ nguồn nên nguồn cũng không qua bước
    // "kiểm tra toàn bộ nguồn stream-copy" của MergeEngine — trước đây tiếng hỏng lọt tới tận hậu kiểm thành phẩm.
    const level = options.sourceDecodeVerified ? 'standard' : 'deep';
    let check: Awaited<ReturnType<FileVerifier['verify']>>;
    try {
      check = await this.verifier.verify(pending, level, source.duration, {
        jobId: job.id,
        projectId: job.projectId,
        signal,
        expectedStreams: { video: true, audio: source.audioCodec !== null }
      });
    } catch (error) {
      await rm(pending, { force: true }).catch(() => undefined);
      if (signal.aborted && signal.reason instanceof Error && signal.reason.name !== 'AbortError') {
        throw signal.reason;
      }
      throw error;
    }
    if (signal.aborted) {
      // Tạm dừng/hủy giữa lúc kiểm: tệp chưa bị chứng minh là hỏng → không cách ly, chỉ bỏ tệp tạm.
      await rm(pending, { force: true }).catch(() => undefined);
      throw signal.reason instanceof Error ? signal.reason : new Error('Đã dừng khi đang kiểm tệp remux.');
    }
    if (!check.ok) {
      const reason = check.reasons.join('; ');
      this.logger.warn('normalize', 'REMUX_FRESH_REJECTED', 'Tệp vừa remux không qua kiểm tra giải mã — không dùng làm bản đệm.', {
        ...(job.projectId ? { projectId: job.projectId } : {}),
        jobId: job.id,
        metadata: { input, level, reason: reason.slice(0, 1_500) }
      });
      const quarantined = await this.quarantine.move(pending, reason, { jobId: job.id, projectId: job.projectId });
      throw new ProcessingFailedError(
        level === 'deep'
          ? `Tệp remux không giải mã được toàn bộ — remux chép nguyên luồng nên lỗi nằm ở video nguồn ${basename(input)} ` +
              `(${reason.slice(0, 300)}). Tệp lỗi đã chuyển vào khu cách ly: ${quarantined}`
          : `Tệp remux bị lỗi, đã chuyển vào khu cách ly: ${quarantined}`
      );
    }

    const committed = await this.commitCacheFile(pending, final, job);
    onProgress(100);
    return committed;
  }

  public async normalizeToTarget(
    job: QueueJob,
    input: string,
    source: MediaInfo,
    outputFolder: string,
    target: NormalizeTarget,
    resource: ResourceProfile,
    signal: AbortSignal,
    onProgress: (percent: number) => void,
    profile?: QualityProfile,
    existingDecision?: QualityDecision,
    forceVideoTranscode = false,
    forceAudioTranscode = false,
    context?: {
      sourceIndex?: number;
      sourceLabel?: string;
      forceCpuEncoder?: boolean;
      onEncoderUsed?: (encoder: ResolvedVideoEncoder, fellBackToCpu: boolean) => void;
    }
  ): Promise<string> {
    /* TUBMEDIA FORCE VIDEO NORMALIZE R33 */
    const streamMatch = matchNormalizationTarget(source, target);
    const matches =
      streamMatch.videoMatches &&
      streamMatch.audioMatches &&
      !forceVideoTranscode &&
      !forceAudioTranscode;

    if (matches) return input;

    const ffmpeg = this.tools.get('ffmpeg');
    if (!ffmpeg.available || !ffmpeg.executablePath) throw new ToolNotFoundError('ffmpeg', ffmpeg.error ?? undefined);

    await ensureDirectory(outputFolder);
    if (isReservedTubmediaDirectory(outputFolder)) {
      await ensureTubmediaOwnedDirectory(outputFolder, 'normalize-cache');
    }

    const caps = ffmpeg.capabilities;
    const requested = context?.forceCpuEncoder ? 'cpu_auto' : (profile?.encoder ?? 'cpu_auto');
    const effectiveGpuJobs = context?.forceCpuEncoder ? 0 : resource.gpuJobs;
    const videoCopy = streamMatch.videoCopy && !forceVideoTranscode;
    const audioCopy = streamMatch.audioCopy && !forceAudioTranscode;
    const addSilentAudio = streamMatch.addSilentAudio;
    const selection = selectVideoEncoder(target.videoCodec, requested, caps, effectiveGpuJobs);

    const safe = sanitizeFilename(basename(input).replace(/\.[^.]+$/, ''));
    const resolveCachePath = async (resolvedEncoder: ResolvedVideoEncoder | 'copy'): Promise<string> => {
      const cacheKey = await this.cacheKey(input, {
        operation: forceVideoTranscode
          ? 'normalize-v7-force-video-core-resilience'
          : forceAudioTranscode
            ? 'normalize-v7-force-audio-core-resilience'
            : 'normalize-v7-core-resilience',
        target,
        encoder: requested,
        resolvedEncoder,
        crf: profile?.crf ?? 18,
        cq: profile?.cq ?? 20,
        bitrateMode: profile?.bitrateMode ?? 'quality',
        preset: profile?.preset ?? 'veryfast',
        audioMode: profile?.audioMode ?? 'aac_256'
      });
      const fpsLabel = Math.round(target.fps * 100) / 100;
      return buildBoundedCachePath(
        outputFolder,
        safe,
        `.${cacheKey}.normalized-${target.width}x${target.height}-${fpsLabel}fps.mp4`,
        `${cacheKey}.n`
      );
    };

    let encoder: ResolvedVideoEncoder = selection.encoder;
    let final = await resolveCachePath(videoCopy ? 'copy' : encoder);
    let pending = cachePendingPath(final);

    if (await this.validNormalizeCache(final, target, job, signal)) {
      this.logger.info('normalize', 'NORMALIZE_CACHE_HIT', 'Đã dùng lại video chuẩn hóa hợp lệ trong bộ nhớ đệm.', {
        ...(job.projectId ? { projectId: job.projectId } : {}),
        jobId: job.id,
        metadata: { input, cached: final, resolvedEncoder: videoCopy ? 'copy' : encoder }
      });
      if (!videoCopy) context?.onEncoderUsed?.(encoder, false);
      onProgress(100);
      return final;
    }

    const targetTransfer = target.colorTransfer?.toLowerCase();
    const hdrColorTransfer =
      targetTransfer === 'arib-std-b67'
        ? 'arib-std-b67'
        : targetTransfer === 'smpte2084'
          ? 'smpte2084'
          : source.colorTransfer?.toLowerCase() === 'arib-std-b67'
            ? 'arib-std-b67'
            : 'smpte2084';
    const canonicalScaleColorOptions = target.hdr
      ? 'in_range=auto:out_range=tv:out_color_matrix=bt2020:out_chroma_loc=left'
      : 'in_range=auto:out_range=tv:out_color_matrix=bt709:out_chroma_loc=left';

    const filters: string[] = [];
    if (source.hdr && !target.hdr) {
      if (!caps.includes('zscale') || !caps.includes('tonemap')) {
        throw new ProcessingFailedError('FFmpeg thiếu zscale/tonemap để chuyển HDR sang SDR.');
      }
      filters.push(
        'zscale=t=linear:npl=100',
        'format=gbrpf32le',
        'tonemap=hable:desat=0',
        'zscale=p=bt709:t=bt709:m=bt709:r=tv'
      );
    }

    if (source.width !== target.width || source.height !== target.height) {
      const allowUpscale = profile?.allowUpscale === true;
      const scaleWidth = allowUpscale ? String(target.width) : `min(iw\\,${target.width})`;
      const scaleHeight = allowUpscale ? String(target.height) : `min(ih\\,${target.height})`;
      filters.push(
        `scale=w='${scaleWidth}':h='${scaleHeight}':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos:${canonicalScaleColorOptions}`,
        `pad=${target.width}:${target.height}:(ow-iw)/2:(oh-ih)/2:color=black`
      );

      if (!allowUpscale && (source.width < target.width || source.height < target.height)) {
        this.logger.info(
          'normalize',
          'MERGE_NO_UPSCALE_PADDING',
          'Clip nhỏ được giữ nguyên tỷ lệ và thêm viền để không phóng lớn hoặc cắt mất nội dung.',
          {
            ...(job.projectId ? { projectId: job.projectId } : {}),
            jobId: job.id,
            metadata: {
              sourceWidth: source.width,
              sourceHeight: source.height,
              targetWidth: target.width,
              targetHeight: target.height
            }
          }
        );
      }
    } else if (!videoCopy) {
      filters.push(`scale=${canonicalScaleColorOptions}`);
    }
    if (!videoCopy) {
      filters.push(`fps=${target.fps}`);
      filters.push('setsar=1', `format=${target.pixelFormat}`);
      filters.push(
        target.hdr
          ? `setparams=range=tv:color_primaries=bt2020:color_trc=${hdrColorTransfer}:colorspace=bt2020nc`
          : 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
      );
    }

    if (!videoCopy && selection.usedCpuFallback && selection.reason) {
      this.logger.warn('normalize', 'ENCODER_CPU_FALLBACK', selection.reason, {
        ...(job.projectId ? { projectId: job.projectId } : {}),
        jobId: job.id,
        metadata: {
          requestedEncoder: requested,
          selectedEncoder: selection.encoder,
          targetCodec: target.videoCodec
        }
      });
    }

    const sourceSizeBitrate =
      profile?.bitrateMode === 'source_average'
        ? target.videoBitrate ?? sourceEquivalentVideoBitrate(source)
        : null;

    const buildArgs = (encoder: ResolvedVideoEncoder): string[] => {
      const args = ['-hide_banner', '-nostdin', '-y', '-xerror', '-err_detect', 'explode', '-i', input];
      if (addSilentAudio) {
        args.push(
          '-f',
          'lavfi',
          '-i',
          buildAnullsrcInput(target.channels, target.sampleRate, source.duration)
        );
      }

      args.push('-map', '0:v:0');
      if (target.audioCodec) args.push('-map', addSilentAudio ? '1:a:0' : '0:a:0?');
      else args.push('-an');
      if (filters.length) args.push('-vf', filters.join(','));

      if (videoCopy) {
        args.push('-c:v', 'copy');
      } else {
        args.push('-c:v', encoder);
        const preset = isNvencEncoder(encoder)
          ? safeNvencPreset(profile?.preset)
          : safeCpuPreset(profile?.preset);
        if (profile?.bitrateMode === 'source_average' && sourceSizeBitrate && sourceSizeBitrate > 0) {
          const bitrate = Math.round(sourceSizeBitrate);
          args.push(
            '-preset', preset,
            '-b:v', String(bitrate),
            '-minrate', String(Math.round(bitrate * 0.85)),
            '-maxrate', String(Math.round(bitrate * 1.15)),
            '-bufsize', String(Math.round(bitrate * 2))
          );
        } else if (isNvencEncoder(encoder)) {
          args.push('-preset', preset, '-cq', String(profile?.cq ?? 20), '-b:v', '0');
        } else {
          args.push('-preset', preset, '-crf', String(profile?.crf ?? 18));
        }
        if (encoder === 'libx265') {
          args.push('-x265-params', 'no-info=1');
        }
        args.push(
          '-threads', String(resource.ffmpegThreads),
          '-filter_threads', String(resource.filterThreads),
          '-filter_complex_threads', String(resource.filterComplexThreads),
          '-pix_fmt', target.pixelFormat
        );
      }

      if (target.audioCodec) {
        if (audioCopy && !addSilentAudio) args.push('-c:a', 'copy');
        else {
          args.push(
            '-c:a', 'aac',
            '-b:a', profile?.audioMode === 'aac_320' ? '320k' : '256k',
            '-ar', String(target.sampleRate ?? 48000),
            '-ac', String(clampAacChannels(target.channels))
          );
        }
      }

      if (addSilentAudio) args.push('-shortest');
      if (!videoCopy) {
        if (target.hdr) {
          args.push(
            '-color_primaries', 'bt2020',
            '-color_trc', hdrColorTransfer,
            '-colorspace', 'bt2020nc',
            '-color_range', 'tv',
            '-chroma_sample_location', 'left'
          );
        } else {
          args.push(
            '-color_primaries', 'bt709',
            '-color_trc', 'bt709',
            '-colorspace', 'bt709',
            '-color_range', 'tv',
            '-chroma_sample_location', 'left'
          );
        }
      } else if (!target.hdr) {
        args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
      }
      args.push(
        '-map_metadata', '-1',
        '-avoid_negative_ts', 'make_zero',
        '-movflags', '+faststart',
        '-video_track_timescale', '90000',
        '-progress', 'pipe:1',
        '-nostats',
        pending
      );
      return args;
    };

    const runEncoder = async (encoder: ResolvedVideoEncoder): Promise<ProcessResult> => {
      await rm(pending, { force: true });
      this.logger.info(
        'normalize',
        'ENCODER_SELECTED',
        videoCopy ? 'Video tương thích, sử dụng stream copy.' : `Encoder đang dùng: ${encoder}.`,
        {
          ...(job.projectId ? { projectId: job.projectId } : {}),
          jobId: job.id,
          metadata: {
            requestedEncoder: requested,
            encoder,
            targetCodec: target.videoCodec,
            videoStreamCopy: videoCopy,
            audioStreamCopy: audioCopy
          }
        }
      );
      const stepLabel = videoCopy ? 'chuẩn hóa âm thanh' : 'chuẩn hóa video';
      const videoLabel = context?.sourceLabel ?? basename(input);
      return runFfmpegWithFastAacRescue(
        this.processes,
        {
          jobId: job.id,
          projectId: job.projectId,
          tool: 'ffmpeg',
          executablePath: ffmpeg.executablePath!,
          args: buildArgs(encoder),
          priority: resource.processPriority,
          cpuCapGroup: 'merge-encode',
          signal,
          timeoutMs: 48 * 60 * 60 * 1000,
          stallTimeoutMs: FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
          finalizeStallTimeoutMs: FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
          progressValueOfStdoutLine: parseFfmpegOutTimeSeconds,
          isFinalizeStderrLine: isFfmpegFaststartSecondPassLine,
          describeStall: ({ lastProgressValue }) => ({
            message: buildFfmpegStallMessage({
              stepLabel,
              videoLabel,
              sourceIndex: context?.sourceIndex ?? null,
              lastProgressSeconds: lastProgressValue
            }),
            details: {
              step: 'normalize',
              sourcePath: input,
              sourceIndex: context?.sourceIndex ?? null,
              encoder,
              videoStreamCopy: videoCopy,
              audioStreamCopy: audioCopy,
              lastProgressSeconds: lastProgressValue
            }
          }),
          onStdoutLine: (line) => {
            if (!line.startsWith('out_time_ms=')) return;
            const microseconds = Number(line.slice(12));
            if (!Number.isFinite(microseconds) || !Number.isFinite(source.duration) || source.duration <= 0) return;
            onProgress(sanitizeProgress((microseconds / 1_000_000 / source.duration) * 100));
          }
        },
        {
          pendingPath: pending,
          logModule: 'normalize',
          stepLabel,
          videoLabel,
          sourceIndex: context?.sourceIndex ?? null,
          onBeforeRetry: () => onProgress(0)
        }
      );
    };

    let fellBackToCpu = false;
    let result =
      !videoCopy && isNvencEncoder(encoder)
        ? await this.withGpuSlot(effectiveGpuJobs, signal, () => runEncoder(encoder))
        : await runEncoder(encoder);

    if (!videoCopy && result.code !== 0 && isNvencEncoder(encoder) && !isDiskFullOutput(result.stderrTail)) {
      const failedEncoder = encoder;
      encoder = selection.cpuEncoder;
      fellBackToCpu = true;
      await rm(pending, { force: true }).catch(() => undefined);
      final = await resolveCachePath(encoder);
      pending = cachePendingPath(final);
      this.logger.warn(
        'normalize',
        'NVENC_RUNTIME_FAILED_CPU_RETRY',
        `NVENC không khởi động được. Ứng dụng tự chuyển sang ${encoder} và thử lại.`,
        {
          ...(job.projectId ? { projectId: job.projectId } : {}),
          jobId: job.id,
          metadata: {
            failedEncoder,
            cpuEncoder: encoder,
            technicalTail: result.stderrTail.slice(-1200)
          }
        }
      );
      if (await this.validNormalizeCache(final, target, job, signal)) {
        context?.onEncoderUsed?.(encoder, true);
        onProgress(100);
        return final;
      }
      onProgress(0);
      result = await runEncoder(encoder);
    }

    if (result.code !== 0) {
      if (isDiskFullOutput(result.stderrTail)) {
        await rm(pending, { force: true }).catch(() => undefined);
        throw new DiskFullError(outputFolder, buildDiskFullWriteMessage(outputFolder, 'chuẩn hóa video'));
      }
      try {
        await this.quarantine.move(
          pending,
          result.stderrTail || 'Normalize thất bại.',
          { jobId: job.id, projectId: job.projectId }
        );
      } catch {
        // pending chưa tồn tại
      }
      throw new ProcessingFailedError(
        result.stderrTail || existingDecision?.reasons.join('; ') || 'Normalize thất bại.'
      );
    }

    let check: Awaited<ReturnType<FileVerifier['verify']>>;
    try {
      check = await this.verifier.verify(pending, 'standard', source.duration, {
        jobId: job.id,
        projectId: job.projectId,
        signal,
        expectedStreams: { video: true, audio: target.audioCodec !== null }
      });
    } catch (error) {
      await rm(pending, { force: true }).catch(() => undefined);
      throw error;
    }
    if (!check.ok) {
      const quarantined = await this.quarantine.move(
        pending,
        check.reasons.join('; '),
        { jobId: job.id, projectId: job.projectId }
      );
      throw new ProcessingFailedError(`Tệp chuẩn hóa bị lỗi và đã chuyển vào khu cách ly: ${quarantined}`);
    }

    // Tiếng vừa mã hóa lại phải giải mã được TOÀN BỘ (rẻ). Vụ khách 2026-10-15: bộ mã hóa AAC của ffmpeg 8.0 (gyan.dev)
    // tạo một gói hỏng giữa NA361 ở 256k/48 kHz — kiểm 3 khung hình không thấy, hậu kiểm thành phẩm mới chặn.
    if (target.audioCodec && !audioCopy && !addSilentAudio) {
      await this.repairCorruptAudioEncode(job, input, pending, target, resource, signal, profile, ffmpeg.version);
    }

    const committed = await this.commitCacheFile(pending, final, job);
    if (!videoCopy) context?.onEncoderUsed?.(encoder, fellBackToCpu);
    onProgress(100);
    return committed;
  }

  /**
   * Luồng tiếng của tệp vừa chuẩn hóa không giải mã được → mã hóa lại CHỈ phần tiếng từ nguồn bằng bộ mã hóa AAC dự phòng
   * (-aac_coder fast), giữ nguyên phần hình đã mã hóa. Vẫn hỏng → cách ly và báo lỗi nêu rõ phiên bản ffmpeg.
   */
  private async repairCorruptAudioEncode(
    job: QueueJob,
    input: string,
    pending: string,
    target: NormalizeTarget,
    resource: ResourceProfile,
    signal: AbortSignal,
    profile: QualityProfile | undefined,
    ffmpegVersion: string | null
  ): Promise<void> {
    const options = { jobId: job.id, projectId: job.projectId, signal };
    const failure = await this.verifier.decodeStreamFailure(pending, 'audio', options);
    if (!failure) return;
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Đã dừng khi đang kiểm tiếng.');

    const context = { ...(job.projectId ? { projectId: job.projectId } : {}), jobId: job.id };
    this.logger.warn(
      'normalize',
      'NORMALIZE_AUDIO_ENCODE_CORRUPT',
      'Bộ mã hóa AAC của ffmpeg tạo luồng tiếng hỏng — đang mã hóa lại phần tiếng bằng cách dự phòng.',
      { ...context, metadata: { input, ffmpegVersion, ffmpegError: failure } }
    );

    const ffmpeg = this.tools.get('ffmpeg');
    const repairedCandidate = /\.pending\.mp4$/i.test(pending)
      ? pending.replace(/\.pending\.mp4$/i, '.af.pending.mp4')
      : `${pending}.af.pending.mp4`;
    const repaired =
      repairedCandidate.length <= MAX_SAFE_TEMP_PATH_LENGTH
        ? repairedCandidate
        : join(dirname(pending), `${randomUUID().slice(0, 8)}.af.pending.mp4`);
    await rm(repaired, { force: true });
    let result: ProcessResult;
    try {
      result = await this.processes.run({
        jobId: job.id,
        projectId: job.projectId,
        tool: 'ffmpeg',
        executablePath: ffmpeg.executablePath!,
        args: [
          '-hide_banner', '-nostdin', '-y', '-xerror', '-err_detect', 'explode',
          '-i', pending,
          '-i', input,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-aac_coder', 'fast',
          '-b:a', profile?.audioMode === 'aac_320' ? '320k' : '256k',
          '-ar', String(target.sampleRate ?? 48000),
          '-ac', String(clampAacChannels(target.channels)),
          '-map_metadata', '-1',
          '-avoid_negative_ts', 'make_zero',
          '-movflags', '+faststart',
          '-video_track_timescale', '90000',
          '-progress', 'pipe:1',
          '-nostats',
          repaired
        ],
        priority: resource.processPriority,
        cpuCapGroup: 'merge-encode',
        signal,
        timeoutMs: 12 * 60 * 60 * 1000,
        stallTimeoutMs: FFMPEG_PROGRESS_STALL_TIMEOUT_MS,
        finalizeStallTimeoutMs: FFMPEG_FASTSTART_FINALIZE_STALL_TIMEOUT_MS,
        progressValueOfStdoutLine: parseFfmpegOutTimeSeconds,
        isFinalizeStderrLine: isFfmpegFaststartSecondPassLine,
        describeStall: ({ lastProgressValue }) => ({
          message: buildFfmpegStallMessage({
            stepLabel: 'mã hóa lại âm thanh dự phòng',
            videoLabel: basename(input),
            lastProgressSeconds: lastProgressValue,
            advice:
              'Bước sửa âm thanh bằng bộ mã hoá tiếng nhanh vẫn bị kẹt; hãy thay video này bằng tệp khác rồi bấm chạy lại.'
          }),
          details: { step: 'normalize-audio-repair', sourcePath: input, lastProgressSeconds: lastProgressValue }
        })
      });
    } catch (error) {
      await rm(repaired, { force: true }).catch(() => undefined);
      throw error;
    }

    if (result.code !== 0 && isDiskFullOutput(result.stderrTail)) {
      await rm(repaired, { force: true }).catch(() => undefined);
      throw new DiskFullError(pending, buildDiskFullWriteMessage(pending, 'mã hóa lại âm thanh dự phòng'));
    }

    const stillBroken =
      result.code !== 0
        ? result.stderrTail || 'Mã hóa lại phần tiếng thất bại.'
        : await this.verifier.decodeStreamFailure(repaired, 'audio', options);
    if (stillBroken) {
      await rm(repaired, { force: true }).catch(() => undefined);
      const quarantined = await this.quarantine.move(pending, failure, { jobId: job.id, projectId: job.projectId });
      throw new ProcessingFailedError(
        `ffmpeg ${ffmpegVersion ?? ''} tạo luồng tiếng hỏng khi chuẩn hóa và mã hóa lại cũng không sửa được ` +
          `(${stillBroken.slice(0, 300)}). Tệp lỗi đã chuyển vào khu cách ly: ${quarantined}`
      );
    }
    await rm(pending, { force: true });
    await renameWithRetry(repaired, pending, { jobId: job.id, projectId: job.projectId });
    this.logger.info('normalize', 'NORMALIZE_AUDIO_ENCODE_REPAIRED', 'Đã mã hóa lại phần tiếng; luồng tiếng giải mã sạch.', {
      ...context,
      metadata: { input, ffmpegVersion }
    });
  }

  /**
   * Chốt tệp vừa làm thành bản đệm. Hai quy trình dùng chung một nguồn có thể cùng làm lại một bản đệm: trước đây chốt bằng
   * rm(bản đệm) + rename — bản đệm đang bị quy trình kia mở (đang ghép) thì Windows từ chối xóa (EBUSY) → quy trình này hỏng.
   * Giờ ghi đè thẳng; không ghi đè được (đang bị mở) thì dùng tệp vừa làm dưới tên riêng cho quy trình này, KHÔNG dùng bản
   * đệm cũ (có thể chính là bản vừa bị loại vì không qua kiểm tra).
   */
  private async commitCacheFile(pending: string, final: string, job: QueueJob): Promise<string> {
    const commitContext = { jobId: job.id, projectId: job.projectId };
    try {
      await renameWithRetry(pending, final, commitContext);
      return final;
    } catch (error) {
      const tag = randomUUID().slice(0, 8);
      const ownCandidate = final.replace(/\.mp4$/i, '') + '.' + tag + '.mp4';
      const own =
        ownCandidate.length <= MAX_SAFE_TEMP_PATH_LENGTH
          ? ownCandidate
          : join(dirname(final), `${createHash('sha256').update(final).digest('hex').slice(0, 12)}.${tag}.mp4`);
      await renameWithRetry(pending, own, commitContext);
      this.logger.warn('normalize', 'NORMALIZE_CACHE_IN_USE', 'Bản đệm đang được quy trình khác dùng — quy trình này dùng bản vừa làm dưới tên riêng.', {
        ...(job.projectId ? { projectId: job.projectId } : {}),
        jobId: job.id,
        metadata: { cached: final, used: own, error: error instanceof Error ? error.message : String(error) }
      });
      return own;
    }
  }

  private async cacheKey(input: string, payload: Record<string, unknown>): Promise<string> {
    const file = await stat(input);
    return createHash('sha256')
      .update(JSON.stringify({
        path: input.toLocaleLowerCase('en-US'),
        size: file.size,
        modified: Math.round(file.mtimeMs),
        extension: normalizedExtension(input),
        ...payload
      }))
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * Bản đệm chỉ được dùng lại sau khi GIẢI MÃ TOÀN BỘ hình + tiếng (mức deep). Trước đây chỉ thử 3 khung hình (standard,
   * không giải mã tiếng): vụ khách 2026-10-15 có bản đệm hỏng một gói AAC ở giữa, được coi là hợp lệ và dùng lại ở MỌI
   * lần ghép — lần nào hậu kiểm cũng chặn ở cùng chỗ. Bản đệm không qua được thì xóa để làm lại từ nguồn.
   * Bản đệm không đi qua bước "kiểm tra toàn bộ nguồn stream-copy" của MergeEngine nên phải tự kiểm ở đây.
   */
  private async validNormalizeCache(
    path: string,
    target: NormalizeTarget,
    job: QueueJob,
    signal: AbortSignal
  ): Promise<boolean> {
    try {
      await access(path, constants.R_OK);
    } catch {
      return false;
    }
    try {
      /* TUBMEDIA VERIFIED CACHE REUSE R35 */
      const info = await this.analyzer.analyze(path, job.id);
      const match = matchNormalizationTarget(info, target);
      if (!(match.videoMatches && match.audioMatches && info.timeBase === '1/90000')) {
        throw new Error('Bản đệm không còn khớp thông số chuẩn hóa.');
      }
      await this.assertCacheDecodes(path, info.duration, target.audioCodec !== null, job, signal);
      return true;
    } catch (error) {
      await this.rejectCache('NORMALIZE_CACHE_REJECTED', path, error, job, signal);
      return false;
    }
  }

  private async validRemuxCache(
    path: string,
    source: MediaInfo,
    job: QueueJob,
    signal: AbortSignal
  ): Promise<boolean> {
    try {
      await access(path, constants.R_OK);
    } catch {
      return false;
    }
    try {
      /* TUBMEDIA VERIFIED CACHE REUSE R35 */
      const info = await this.analyzer.analyze(path, job.id);
      const matches =
        Math.abs(info.duration - source.duration) <= Math.max(1.5, source.duration * 0.01) &&
        info.videoCodec === source.videoCodec &&
        info.width === source.width &&
        info.height === source.height &&
        info.audioCodec === source.audioCodec &&
        info.timeBase === '1/90000';
      if (!matches) throw new Error('Bản đệm remux không còn khớp với nguồn.');
      await this.assertCacheDecodes(path, source.duration, source.audioCodec !== null, job, signal);
      return true;
    } catch (error) {
      await this.rejectCache('REMUX_CACHE_REJECTED', path, error, job, signal);
      return false;
    }
  }

  private async assertCacheDecodes(
    path: string,
    duration: number,
    audio: boolean,
    job: QueueJob,
    signal: AbortSignal
  ): Promise<void> {
    const check = await this.verifier.verify(path, 'deep', duration, {
      jobId: job.id + '-cache-check',
      projectId: job.projectId,
      signal,
      expectedStreams: { video: true, audio }
    });
    if (!check.ok) throw new Error(check.reasons.join('; '));
  }

  private async rejectCache(
    eventCode: 'NORMALIZE_CACHE_REJECTED' | 'REMUX_CACHE_REJECTED',
    path: string,
    error: unknown,
    job: QueueJob,
    signal: AbortSignal
  ): Promise<void> {
    // Tạm dừng/hủy giữa lúc kiểm: bản đệm chưa bị chứng minh là hỏng → giữ lại, để lần sau kiểm tiếp.
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Đã dừng khi đang kiểm bản đệm.');
    this.logger.warn('normalize', eventCode, 'Bản đệm không qua kiểm tra giải mã toàn bộ — xóa và làm lại từ nguồn.', {
      ...(job.projectId ? { projectId: job.projectId } : {}),
      jobId: job.id,
      metadata: {
        cached: path,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 1_500)
      }
    });
    await rm(path, { force: true }).catch(() => undefined);
  }
}
