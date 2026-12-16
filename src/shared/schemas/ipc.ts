import { z } from 'zod';
import { MAX_QUICK_DOWNLOAD_SECONDS } from '../quick-download.js';

export const idSchema = z.string().uuid();
export const pathSchema = z.string().trim().min(1).max(32_768);
// Dùng chung cho "Cắt tệp có sẵn" (Giai đoạn 6 mục 3) VÀ preset xuất theo nền tảng ở Ghép theo Timeline
// (Giai đoạn 6 mục 4) — cùng một khái niệm tỉ lệ khung hình, cùng cơ chế nền mờ kiểu CapCut khi khác
// 'original'. Enum khớp LOCAL_CUT_ASPECT_RATIOS ở src/shared/local-cut.ts (không import chéo vào tệp này,
// giữ đúng phong cách tự chứa hiện có).
export const aspectRatioSchema = z.enum(['original', '9:16', '1:1', '16:9']).default('original');
export const projectCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  code: z.string().trim().max(80).nullable().optional(),
  description: z.string().trim().max(4000).optional(),
  sourceFolder: pathSchema,
  tempFolder: pathSchema,
  outputFolder: pathSchema,
  finalFileName: z.string().trim().min(1).max(220),
  qualityProfileId: z.string().min(1),
  resourceProfileId: z.string().min(1),
  exportTimelineTxt: z.boolean().optional(),
  aspectRatio: aspectRatioSchema
});
export const projectUpdateSchema = projectCreateSchema.partial().extend({ id: idSchema });
export const parseInputSchema = z.object({ text: z.string().max(10_000_000) });
export const importInputSchema = z.object({
  projectId: idSchema,
  text: z.string().max(10_000_000),
  mode: z.enum(['append', 'replace'])
});
export const reorderSchema = z.object({ projectId: idSchema, itemIds: z.array(idSchema).max(50_000) });
export const idsSchema = z.object({ ids: z.array(idSchema).max(50_000) });
export const projectIdSchema = z.object({ projectId: idSchema });
export const jobIdSchema = z.object({ jobId: idSchema });
export const queueRemoveSchema = z.object({ jobId: idSchema, deleteOutput: z.boolean().default(false) });
const processPrioritySchema = z.enum(['idle', 'below_normal', 'normal', 'above_normal', 'high']);
export const appSettingsSchema = z
  .object({
    theme: z.enum(['system', 'light', 'dark']),
    language: z.literal('vi'),
    fontSize: z.enum(['medium', 'large', 'xlarge']),
    reduceMotion: z.boolean(),
    minimizeToTray: z.boolean(),
    autoResumeInterruptedOnStartup: z.boolean().default(false),
    dismissedSharedTempWarnings: z.record(z.string().max(64), z.string().max(4096)).default({}),
    startWithWindows: z.boolean(),
    closeBehavior: z.enum(['ask', 'pause_and_exit', 'cancel_and_exit', 'tray']),
    defaultSourceFolder: pathSchema,
    defaultTempFolder: pathSchema,
    defaultOutputFolder: pathSchema,
    defaultQualityProfileId: z.string().min(1).max(160),
    defaultResourceProfileId: z.string().min(1).max(160),
    verificationLevel: z.enum(['fast', 'standard', 'deep']),
    sourceCachePolicy: z.enum(['forever', 'days', 'project_complete', 'manual']),
    sourceCacheDays: z.number().int().min(1).max(3650),
    postMergeSourceCleanupMode: z.enum(['ask', 'auto_trash', 'keep']).default('ask'),
    logRetentionDays: z.number().int().min(1).max(3650),
    appUpdateChannel: z.enum(['stable', 'beta']),
    toolUpdateChannel: z.enum(['stable', 'beta']),
    autoCheckAppUpdates: z.boolean(),
    autoCheckToolUpdates: z.boolean(),
    toolManifestUrl: z.string().trim().pipe(z.union([z.literal(''), z.url()])),
    appFeedUrl: z.string().trim().pipe(z.union([z.literal(''), z.url()])),
    ytdlpPath: z.string().max(32_768),
    ffmpegPath: z.string().max(32_768),
    ffprobePath: z.string().max(32_768),
    aria2cPath: z.string().max(32_768),
    cookiesFilePath: z.string().max(32_768),
    cookiesBrowser: z.enum(['none', 'chrome', 'edge', 'firefox']),
    cookiesBrowserProfile: z.string().max(512),
    proxy: z.string().max(2048),
    rateLimit: z.string().max(100),
    useAria2c: z.boolean(),
    aria2Connections: z.number().int().min(1).max(32),
    maxGlobalDownloadWorkers: z.number().int().min(1).max(16),
    downloadConcurrentFragments: z.number().int().min(1).max(8),
    downloadFragmentsAuto: z.boolean().default(true),
    downloadAdaptiveBoost: z.boolean().default(true),
    // A1 (2026-09-25): tăng từ 4 lên 6 lane CẤU HÌNH song song; maxGlobalMergeJobs (trần ghép ĐỒNG THỜI
    // thật) cố tình giữ nguyên 1-4 theo khuyến nghị phần cứng có sẵn của app.
    downloadLaneCount: z.union([
      z.literal(1),
      z.literal(2),
      z.literal(3),
      z.literal(4),
      z.literal(5),
      z.literal(6)
    ]),
    mergeLaneCount: z.union([
      z.literal(1),
      z.literal(2),
      z.literal(3),
      z.literal(4),
      z.literal(5),
      z.literal(6)
    ]),
    maxGlobalMergeJobs: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    mergeCpuLimitMode: z.enum(['auto', '30', '50', '70', 'unlimited']).optional(),
    maxConcurrentDownloadLists: z
      .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6)])
      .default(0),
    downloadCompatibilityMode: z.enum(['source', 'capcut_sdr_1080p', 'capcut_sdr_2k']),
    // ADAPTIVE_SETTINGS_HOTFIX8_SCHEMA
    downloadEditCopyMode: z.enum(['off', 'capcut_sdr_1080p', 'capcut_sdr_2k']).default('off'),
    downloadMinHeight: z.number().int().min(0).max(4320),
    downloadMaxHeight: z.number().int().min(0).max(4320),
    downloadMinFps: z.number().min(0).max(240),
    downloadMaxFps: z.number().min(0).max(240),
    downloadCodecPreference: z.enum(['auto', 'h264', 'hevc', 'vp9', 'av1']),
    downloadContainerPreference: z.enum(['auto', 'mp4', 'mkv']),
    downloadMinVideoBitrateKbps: z.number().int().min(0).max(200000),
    downloadVideoBitrateKbps: z.number().int().min(0).max(200000),
    downloadMinAudioBitrateKbps: z.number().int().min(0).max(512),
    downloadAudioBitrateKbps: z.number().int().min(0).max(512),
    downloadAllowBelowMinimum: z.boolean(),
    downloadVerifyEntireFile: z.boolean(),
    progressRefreshMs: z.number().int().min(100).max(5000),
    // Giai đoạn 6 mục 7 (2026-09-24): mẫu đặt tên tệp Tải nhanh — chỉ 4 token {title}/{channel}/{date}/
    // {id} được thay thế thật; chặn '%' để không ai chèn được cú pháp trường yt-dlp riêng ngoài 4 token
    // đã định nghĩa, và chặn ký tự Windows cấm/ký tự điều khiển dù --windows-filenames đã tự làm sạch
    // tên tệp cuối cùng (chặn sớm ở đây cho người dùng phản hồi rõ ràng ngay khi lưu Cài đặt).
    quickDownloadFilenameTemplate: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(
        (value) => !/[%<>:"/\\|?*]/.test(value) && !Array.from(value).some((char) => char.charCodeAt(0) < 0x20),
        { message: 'Mẫu tên tệp không được chứa ký tự %, <>:"/\\|?* hoặc ký tự điều khiển.' }
      )
  })
  .strict();
export const settingsPatchSchema = appSettingsSchema.partial().strip();
export const resourceProfileSchema = z
  .object({
    id: z.string().min(1).max(160),
    name: z.string().min(1).max(160),
    description: z.string().max(1000),
    downloadWorkers: z.number().int().min(1).max(16),
    analyzeWorkers: z.number().int().min(1).max(16),
    normalizeWorkers: z.number().int().min(1).max(4),
    remuxWorkers: z.number().int().min(1).max(8),
    clipWorkers: z.number().int().min(1).max(8),
    ffmpegThreads: z.number().int().min(1).max(128),
    filterThreads: z.number().int().min(1).max(64),
    filterComplexThreads: z.number().int().min(1).max(64),
    processPriority: processPrioritySchema,
    cpuSoftLimitPercent: z.number().min(20).max(100),
    memoryFreeMinimumBytes: z.number().int().nonnegative(),
    diskFreeMinimumBytes: z.number().int().nonnegative(),
    gpuJobs: z.number().int().min(0).max(4),
    builtIn: z.boolean()
  })
  .strict();
export const qualityProfileSchema = z
  .object({
    id: z.string().min(1).max(160),
    name: z.string().min(1).max(160),
    description: z.string().max(1000),
    mode: z.enum([
      'highest_source',
      'smart_merge',
      'compatible_1080p',
      'smooth_background',
      'maximum_cpu',
      'custom'
    ]),
    maxWidth: z.number().int().positive().nullable(),
    maxHeight: z.number().int().positive().nullable(),
    allowUpscale: z.boolean(),
    fpsMode: z.enum(['source', '30', '60', 'custom']),
    customFps: z.number().positive().max(240).nullable(),
    videoCodec: z.enum(['copy', 'h264', 'hevc']),
    encoder: z.enum(['cpu_auto', 'auto', 'libx264', 'h264_nvenc', 'hevc_nvenc']),
    crf: z.number().int().min(0).max(51),
    cq: z.number().int().min(0).max(51),
    preset: z.string().min(1).max(100),
    bitrateMode: z.enum(['quality', 'source_average']).optional(),
    pixelFormat: z.string().min(1).max(100),
    hdrMode: z.enum(['keep', 'tonemap_sdr', 'auto', 'forbid']),
    audioMode: z.enum(['copy_if_compatible', 'aac_256', 'aac_320', 'mute', 'silent']),
    sampleRate: z.number().int().min(8000).max(192000),
    forceStereo: z.boolean(),
    builtIn: z.boolean()
  })
  .strict();
export const logQuerySchema = z.object({
  projectId: idSchema.optional(),
  jobId: idSchema.optional(),
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  module: z.string().max(100).optional(),
  modules: z.array(z.string().max(100)).max(50).optional(),
  limit: z.number().int().min(1).max(5000).default(500)
});
export const showPathSchema = z.object({ path: pathSchema });
export const chooseFolderSchema = z.object({ defaultPath: pathSchema.optional() });
export const verifyFileSchema = z.object({ path: pathSchema, level: z.enum(['fast', 'standard', 'deep']) });
export const backupCreateSchema = z.object({
  projectId: idSchema.optional(),
  includeMedia: z.boolean().default(false)
});
export const backupRestoreSchema = z.object({ path: pathSchema, mode: z.enum(['merge', 'replace']) });
export const toolNameSchema = z.object({ name: z.enum(['yt-dlp', 'ffmpeg', 'ffprobe', 'ffplay', 'aria2c']) });

// A1 (2026-09-25): khớp DownloadLaneId/MergeLaneId ở domain.ts — tăng từ 4 lên 6 lane.
const downloadLaneIdSchema = z.enum([
  'download-1',
  'download-2',
  'download-3',
  'download-4',
  'download-5',
  'download-6'
]);
const mergeLaneIdSchema = z.enum(['merge-1', 'merge-2', 'merge-3', 'merge-4', 'merge-5', 'merge-6']);
export const workbenchSlotSchema = z.object({
  slot: z.union([downloadLaneIdSchema, mergeLaneIdSchema])
});
export const downloadLaneSchema = z.object({
  slot: downloadLaneIdSchema,
  name: z.string().trim().min(1).max(160),
  linksText: z.string().min(1).max(10_000_000),
  outputFolder: pathSchema,
  tempFolder: pathSchema,
  resourceProfileId: z.string().min(1).max(160)
});
export const downloadLaneDraftSchema = z.object({
  slot: downloadLaneIdSchema,
  name: z.string().trim().max(160),
  linksText: z.string().max(10_000_000),
  outputFolder: z.string().max(32_768),
  tempFolder: z.string().max(32_768),
  resourceProfileId: z.string().max(160),
  downloadWorkers: z.number().int().min(1).max(16)
});
export const downloadMergeDraftSchema = z.object({
  slot: mergeLaneIdSchema,
  name: z.string().trim().max(160),
  linksText: z.string().max(10_000_000),
  sourceFolder: z.string().max(32_768),
  tempFolder: z.string().max(32_768),
  outputFolder: z.string().max(32_768),
  finalFileName: z.string().trim().max(220),
  qualityProfileId: z.string().max(160),
  resourceProfileId: z.string().max(160),
  exportTimelineTxt: z.boolean(),
  /** TUBMEDIA TIMELINE ONLY IPC HOTFIX12 */
  timelineOnly: z.boolean().default(false),
  /** Giai đoạn 6 mục 4 (2026-09-24): preset xuất theo nền tảng — chỉ đổi tỉ lệ khung hình. */
  aspectRatio: aspectRatioSchema
});
export const downloadMergeSchema = z.object({
  slot: mergeLaneIdSchema,
  name: z.string().trim().min(1).max(160),
  linksText: z.string().min(1).max(10_000_000),
  sourceFolder: pathSchema,
  tempFolder: pathSchema,
  outputFolder: pathSchema,
  finalFileName: z.string().trim().min(1).max(220),
  qualityProfileId: z.string().min(1).max(160),
  resourceProfileId: z.string().min(1).max(160),
  exportTimelineTxt: z.boolean(),
  timelineOnly: z.boolean().default(false),
  /** Giai đoạn 6 mục 4 (2026-09-24): preset xuất theo nền tảng — chỉ đổi tỉ lệ khung hình. */
  aspectRatio: aspectRatioSchema
});

export const cookieTextSchema = z.object({ text: z.string().min(1).max(20_000_000) });
export const googleDriveJsonTextSchema = z.object({ text: z.string().min(1).max(1_000_000) });
export const clipboardTextSchema = z.object({ text: z.string().max(20_000_000) });
export const saveTextFileSchema = z.object({
  defaultName: z.string().trim().min(1).max(220),
  content: z.string().max(20_000_000),
  defaultFolder: z.string().max(32_768).optional()
});
export const browserCookieSchema = z.object({
  browser: z.enum(['chrome', 'edge', 'firefox']),
  profile: z.string().max(512).default('')
});
export const listBrowserProfilesSchema = z.object({
  browser: z.enum(['none', 'chrome', 'edge', 'firefox'])
});
export const clearWorkbenchSchema = z.object({ slot: z.union([downloadLaneIdSchema, mergeLaneIdSchema]) });
export const clearLogsSchema = z.object({ projectId: idSchema.optional() });

// TUBMEDIA_FEATURE_IPC_SCHEMAS
// GĐ4a (2026-09-23): bỏ hẳn scope 'wholeMachine' và 7 hạng mục cần quyền quản trị/không thể hoàn tác
// (recycleBin, windowsTemp, windowsUpdate, deliveryOptimization, componentStore, diskInventory,
// disableHibernate) — xem src/shared/system-cleanup.ts để biết lý do từng mục.
export const systemCleanupCategorySchema = z.enum([
  'userTemp',
  'thumbnailCache',
  'crashReports',
  'browserCache',
  'capcutCache',
  'zaloCache',
  'tubmediaResidue'
]);
export const systemCleanupRequestSchema = z
  .object({
    mode: z.enum(['estimate', 'clean']),
    categories: z.array(systemCleanupCategorySchema).min(1).max(7)
  })
  .strict();
export const systemCleanupRunSchema = z
  .object({
    runId: idSchema
  })
  .strict();
export const errorReportRunSchema = z
  .object({
    runId: idSchema
  })
  .strict();
export const rendererErrorReportSchema = z
  .object({
    name: z.string().max(120).optional(),
    message: z.string().min(1).max(8_000),
    stack: z.string().max(32_000).optional(),
    componentStack: z.string().max(32_000).optional(),
    supportCode: z.string().max(64).optional()
  })
  .strict();
export const systemCleanupQuarantineRestoreSchema = z
  .object({
    ids: z.array(idSchema).min(1).max(500)
  })
  .strict();
export const quarantineDeleteSchema = z
  .object({
    ids: z.array(idSchema).min(1).max(5000)
  })
  .strict();

export const videoLinkFilterRequestSchema = z
  .object({
    sourceFolder: pathSchema,
    destinationFolder: pathSchema,
    linksText: z.string().min(1).max(10_000_000),
    mode: z.enum(['preview', 'move']),
    flatten: z.boolean().default(false),
    titleMatch: z.boolean().default(true),
    useYtDlp: z.boolean().default(true)
  })
  .strict();
export const quickDownloadRequestSchema = z
  .object({
    url: z.string().trim().min(1).max(4096),
    outputDirectory: pathSchema,
    quality: z.enum(['best', '1080p', '720p', '480p']),
    mediaMode: z.enum(['video-audio', 'audio-only', 'video-only']).default('video-audio'),
    mode: z.enum(['full', 'range']),
    startTime: z.string().trim().max(32).optional(),
    endTime: z.string().trim().max(32).optional(),
    accurateCut: z.boolean().default(false),
    downloadSubtitles: z.boolean().default(false),
    subtitleLanguage: z.string().trim().max(64).default('vi,en'),
    downloadThumbnail: z.boolean().default(false),
    writeMetadata: z.boolean().default(false),
    embedCredit: z.boolean().default(true)
  })
  .strict();
export const quickDownloadTaskSchema = z
  .object({
    taskId: idSchema
  })
  .strict();
/* Giai đoạn 3 (2026-09-23): mốc thời gian tính bằng giây, không âm, không quá dài một cách bất thường
   (24 giờ) — chặn giá trị vô lý trước khi truyền cho yt-dlp/ffmpeg. */
export const previewFrameRequestSchema = z
  .object({
    url: z.string().trim().min(1).max(4096),
    timestampSeconds: z.number().min(0).max(MAX_QUICK_DOWNLOAD_SECONDS)
  })
  .strict();

// Giai đoạn 6 mục 2/3 (2026-09-23/24): "Cắt tệp có sẵn" — cắt một đoạn từ video đã có sẵn trên máy, không
// qua tải. filePath không dùng pathSchema (giới hạn 32KB, cho đường dẫn thư mục) vì đây là đường dẫn
// TỆP — vẫn giới hạn độ dài hợp lý để chặn giá trị bất thường.
export const localCutPreviewFrameRequestSchema = z
  .object({
    filePath: z.string().trim().min(1).max(4096),
    timestampSeconds: z.number().min(0).max(MAX_QUICK_DOWNLOAD_SECONDS),
    aspectRatio: aspectRatioSchema
  })
  .strict();
export const localCutRequestSchema = z
  .object({
    filePath: z.string().trim().min(1).max(4096),
    outputDirectory: pathSchema,
    startTime: z.string().trim().min(1).max(32),
    endTime: z.string().trim().min(1).max(32),
    accurateCut: z.boolean().default(false),
    aspectRatio: aspectRatioSchema
  })
  .strict();
/** 2026-10-24: allowActiveWork chỉ gửi khi người dùng đã xác nhận "Vẫn khởi động lại" dù đang có việc chạy. */
export const updateInstallSchema = z
  .object({ allowActiveWork: z.boolean().optional() })
  .strict()
  .optional();

export const localCutTaskSchema = z
  .object({
    taskId: idSchema
  })
  .strict();
// Tính năng C1 (2026-09-26): "Gợi ý điểm cắt tự động" — chỉ cần đường dẫn tệp, không có tham số ngưỡng
// (độ nhạy CỐ ĐỊNH, không cho chỉnh — đã hỏi và được người dùng chọn).
export const localCutSuggestRequestSchema = z
  .object({
    filePath: z.string().trim().min(1).max(4096)
  })
  .strict();
