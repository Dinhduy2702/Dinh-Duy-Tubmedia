/**
 * Hướng C kế hoạch 429 (2026-10-13): giãn nhịp từ trước với nền tảng. Trước đây yt-dlp không nghỉ giữa các yêu cầu, nên
 * nhiều video cùng một nền tảng tải song song dồn yêu cầu tới cùng máy chủ.
 *
 * Chỉ giãn nhịp — KHÔNG đụng số kết nối: đo bằng yt-dlp + aria2c thật, cờ `--downloader http,https:<aria2c>` bị yt-dlp bỏ
 * qua nên app vẫn tải bằng bộ tải nội bộ của yt-dlp (ít kết nối); người dùng chọn giữ đúng thực tế đó.
 *
 * Chỉ áp cho nền tảng có tên (YouTube, TikTok…) — link tệp trực tiếp (máy chủ thường) giữ nguyên như cũ.
 */
export const PACED_PLATFORMS: ReadonlySet<string> = new Set([
  'youtube',
  'tiktok',
  'instagram',
  'facebook',
  'x-twitter',
  'google-drive',
  'vimeo',
  'reddit',
  'dailymotion',
  'twitch',
  'soundcloud'
]);

/** Tình trạng nền tảng lúc video bắt đầu tải — hàng đợi cung cấp. */
export interface DownloadPacingContext {
  /** Số video CÙNG nền tảng đang tải trên toàn ứng dụng, tính cả video này. */
  samePlatformActive: number;
  /** Số lần dính 429 liên tiếp gần đây của nền tảng (0 = không). */
  rateLimitStrikes: number;
  /** Đề xuất A: số mảnh hàng đợi đã tính cho video này (tự tận dụng phần trống). Không có → bộ tải dùng ô Cài đặt. */
  concurrentFragments?: number;
  /** V11: giới hạn băng thông đã chia theo số luồng tải thực tế để không vượt tổng giới hạn người dùng đặt. */
  rateLimit?: string;
  /** BUG #3 (1.8.2): tổng số video cùng nền tảng đang chờ/chạy trên hàng đợi để tự giãn nhịp cho lô lớn 25–45 video. */
  samePlatformQueued?: number;
  /** BUG #3 (1.8.2): số video cùng nền tảng vừa tải xong trong cửa sổ 30 phút gần đây để bảo vệ IP khi tải liên tiếp. */
  recentPlatformCompletions?: number;
}

const MIN_SPLIT_RATE_LIMIT_KB = 50;

/**
 * V11: Chia đều chuỗi `--limit-rate` (vd. `10M`, `500K`, `1G`) cho số luồng tải đang chạy thực tế
 * để tổng băng thông không vượt mức người dùng cài đặt. Giữ sàn tối thiểu 50K cho mỗi luồng.
 */
export function splitRateLimitPerStream(
  rateLimit: string | null | undefined,
  activeDownloads: number
): string | undefined {
  const trimmed = rateLimit?.trim() ?? '';
  if (!trimmed) return undefined;
  const streams = Math.max(1, Math.trunc(activeDownloads));
  if (streams <= 1) return trimmed;
  const match = /^(\d+(?:\.\d+)?)\s*([kmg])?(?:i?b)?$/i.exec(trimmed);
  if (!match) return trimmed;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return trimmed;
  const unit = (match[2] ?? '').toLowerCase();
  const multiplier =
    unit === 'g' ? 1024 * 1024 * 1024 : unit === 'm' ? 1024 * 1024 : unit === 'k' ? 1024 : 1;
  const totalBytesPerSecond = value * multiplier;
  const perStreamKb = Math.max(MIN_SPLIT_RATE_LIMIT_KB, Math.floor(totalBytesPerSecond / streams / 1024));
  return `${perStreamKb}K`;
}

/** Nghỉ ~1 s giữa các yêu cầu và 1–3 s trước mỗi lần tải khi từ 2 video cùng nền tảng tải song song. */
const BUSY_SLEEP_ARGS = ['--sleep-requests', '1', '--sleep-interval', '1', '--max-sleep-interval', '3'] as const;
/** Lô lớn (>= 15 video chờ hoặc đã tải gần đây): tự giãn nhịp nhẹ kể cả khi chạy 1 luồng để giảm dính bot-check/429. */
const LARGE_BATCH_SLEEP_ARGS = ['--sleep-requests', '1.5', '--sleep-interval', '2', '--max-sleep-interval', '5'] as const;
/** Đã tải liên tiếp >= 40 video trong 30 phút gần đây: giãn nhịp thêm để bảo vệ IP máy edit. */
const HEAVY_BATCH_SLEEP_ARGS = ['--sleep-requests', '2', '--sleep-interval', '2', '--max-sleep-interval', '6'] as const;
/** Nền tảng vừa dính 429: nghỉ lâu hơn (2 s giữa các yêu cầu, 3–8 s trước mỗi lần tải), kể cả với một video lẻ. */
const AFTER_RATE_LIMIT_SLEEP_ARGS = ['--sleep-requests', '2', '--sleep-interval', '3', '--max-sleep-interval', '8'] as const;

const LARGE_BATCH_THRESHOLD = 15;
const HEAVY_BATCH_COMPLETIONS_THRESHOLD = 40;

/** Tham số giãn nhịp thêm cho yt-dlp; [] = không nghỉ (một video lẻ, link trực tiếp hoặc chưa rõ nền tảng). */
export function downloadPacingArgs(platform: string | null, context: DownloadPacingContext | undefined): string[] {
  if (!platform || !PACED_PLATFORMS.has(platform)) return [];
  const active = Math.max(1, Math.trunc(context?.samePlatformActive ?? 1));
  const strikes = Math.max(0, Math.trunc(context?.rateLimitStrikes ?? 0));
  const queued = Math.max(0, Math.trunc(context?.samePlatformQueued ?? 0));
  const recentCompletions = Math.max(0, Math.trunc(context?.recentPlatformCompletions ?? 0));
  if (strikes > 0) return [...AFTER_RATE_LIMIT_SLEEP_ARGS];
  if (recentCompletions >= HEAVY_BATCH_COMPLETIONS_THRESHOLD) return [...HEAVY_BATCH_SLEEP_ARGS];
  if (queued >= LARGE_BATCH_THRESHOLD || recentCompletions >= LARGE_BATCH_THRESHOLD) {
    return [...LARGE_BATCH_SLEEP_ARGS];
  }
  return active >= 2 ? [...BUSY_SLEEP_ARGS] : [];
}
