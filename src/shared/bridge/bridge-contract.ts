import { z } from 'zod';
import type { AppSettings } from '../types/domain.js';
import type { DownloadWorkflow } from '../utils/download-quality.js';
import { isSafeMediaUrl } from '../utils/url.js';

export const BRIDGE_REQUEST_SCHEMA = 'tubmedia_bridge.v1' as const;
export const BRIDGE_RESULT_SCHEMA = 'tubmedia_bridge_result.v1' as const;
export const BRIDGE_ERROR_SCHEMA = 'tubmedia_bridge_error.v1' as const;
export const BRIDGE_DEFAULT_DIR = 'E:\\dinhduy\\_tubmedia_bridge';
export const BRIDGE_DEFAULT_ALLOWED_OUTPUT_ROOT = 'E:\\dinhduy';
export const BRIDGE_PROJECT_CODE_PREFIX = '__BRIDGE_';
export const BRIDGE_POLL_INTERVAL_MS = 2_500;

export const BRIDGE_JOB_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export const bridgeRequestSchema = z.object({
  schema: z.literal(BRIDGE_REQUEST_SCHEMA),
  job_id: z
    .string()
    .trim()
    .min(1, 'job_id không được để trống.')
    .max(160, 'job_id quá dài (tối đa 160 ký tự).')
    .refine(
      (value) =>
        BRIDGE_JOB_ID_PATTERN.test(value) &&
        value !== '.' &&
        value !== '..' &&
        !value.includes('..'),
      { message: 'job_id chỉ được chứa chữ, số, dấu chấm đơn, gạch dưới hoặc gạch ngang.' }
    ),
  created_at: z.string().trim().min(1).max(120).optional(),
  requester: z.string().trim().min(1).max(80).default('AGY'),
  output_dir: z
    .string()
    .trim()
    .min(1, 'output_dir không được để trống.')
    .max(4096, 'output_dir quá dài.'),
  min_height: z.coerce.number().int().min(0).max(4320).default(1080),
  preferred_container: z.enum(['auto', 'mp4', 'mkv']).default('mp4'),
  audio_mode: z.string().trim().min(1).max(40).default('best'),
  urls: z
    .array(z.string().trim().min(1, 'URL không được để trống.'))
    .min(1, 'Danh sách urls phải có ít nhất 1 liên kết.')
    .max(500, 'Tối đa 500 URL trong một lệnh Bridge.'),
  clip_ranges: z.array(z.record(z.string(), z.unknown())).optional()
});

export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;

export interface BridgeJobResultItem {
  url: string;
  status: 'ok' | 'error';
  file_path: string | null;
  error: string | null;
}

export interface BridgeJobResult {
  schema: typeof BRIDGE_RESULT_SCHEMA;
  job_id: string;
  requester: string;
  status: 'completed' | 'partial' | 'failed';
  output_dir: string;
  created_at?: string;
  finished_at: string;
  project_id?: string;
  total: number;
  succeeded: number;
  failed: number;
  error_code?: string;
  error?: string;
  items: BridgeJobResultItem[];
}

export interface BridgeJobError {
  schema: typeof BRIDGE_ERROR_SCHEMA;
  job_id: string;
  status: 'failed';
  error_code?: string;
  error: string;
  errors: string[];
  source_file: string;
  failed_at: string;
  requester?: string;
  output_dir?: string;
  project_id?: string;
  total?: number;
  succeeded?: number;
  failed?: number;
  items?: BridgeJobResultItem[];
}

export function bridgeProjectCode(jobId: string): string {
  return `${BRIDGE_PROJECT_CODE_PREFIX}${jobId}__`;
}

export function sanitizeBridgeJobIdFallback(rawStem: string): string {
  const cleaned = rawStem
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 120);
  return cleaned || `bridge_${Date.now()}`;
}

export function validateBridgeUrl(rawUrl: string): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: 'URL rỗng.' };
  if (trimmed.startsWith('-')) return { ok: false, reason: `URL không hợp lệ: ${trimmed}` };
  if (!isSafeMediaUrl(trimmed)) {
    return { ok: false, reason: `Chỉ chấp nhận URL http(s):// hợp lệ: ${rawUrl}` };
  }
  return { ok: true, url: trimmed };
}

/**
 * Áp dụng cài đặt chất lượng độc lập theo hợp đồng Bridge cho đúng tác vụ đó mà không chạm vào
 * AppSettings toàn cục của người dùng (tránh cài đặt CapCut / minFps / codec cá nhân làm lệch lệnh Bridge).
 */
export function applyBridgeJobSettings(
  baseSettings: AppSettings,
  workflow: DownloadWorkflow,
  jobInput: Record<string, unknown>
): AppSettings {
  if (workflow !== 'download-only' || jobInput.bridgeJob !== true) {
    return baseSettings;
  }

  const requestedMinHeight = jobInput.bridgeMinHeight;
  const clampedMinHeight =
    typeof requestedMinHeight === 'number' &&
    Number.isFinite(requestedMinHeight) &&
    requestedMinHeight >= 0
      ? Math.min(4320, Math.round(requestedMinHeight))
      : 0;

  const preferredContainer = jobInput.bridgePreferredContainer;
  const containerPreference: AppSettings['downloadContainerPreference'] =
    preferredContainer === 'auto' || preferredContainer === 'mp4' || preferredContainer === 'mkv'
      ? preferredContainer
      : baseSettings.downloadContainerPreference;

  return {
    ...baseSettings,
    downloadCompatibilityMode: 'source',
    downloadEditCopyMode: 'off',
    downloadMinHeight: clampedMinHeight,
    downloadMaxHeight: 0,
    downloadMinFps: 0,
    downloadMaxFps: 0,
    downloadCodecPreference: 'auto',
    downloadContainerPreference: containerPreference,
    downloadMinVideoBitrateKbps: 0,
    downloadVideoBitrateKbps: 0,
    downloadMinAudioBitrateKbps: 0,
    downloadAudioBitrateKbps: 0,
    downloadAllowBelowMinimum: clampedMinHeight === 0
  };
}
