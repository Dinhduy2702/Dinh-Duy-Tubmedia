import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppDatabase } from '@main/database/database.js';
import { ProjectRepository } from '@main/database/repositories/project-repository.js';
import { MediaSourceRepository } from '@main/database/repositories/media-source-repository.js';
import { QuarantineRepository } from '@main/database/repositories/quarantine-repository.js';
import { QuarantineService } from '@main/media/quarantine-service.js';
import { DownloadEngine } from '@main/downloader/download-engine.js';
import { GoogleDriveService, type DriveKeyCipher } from '@main/downloader/google-drive-service.js';
import { builtInResourceProfiles, defaultAppSettings } from '@main/settings/defaults.js';
import {
  CookiesExpiredError,
  DownloadFailedError,
  RetryWithConfiguredCookiesError
} from '@shared/errors/app-errors.js';
import type { AppSettings, MediaInfo, QueueJob } from '@shared/types/domain.js';

const { privateKey: TEST_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

const GDRIVE_403 =
  'ERROR: [GoogleDrive] 1JJyW_AJCNZ1vOKO3tCQ1I-XiJD4F8zjE: Unable to download JSON metadata: HTTP Error 403: Forbidden';
const SA_EMAIL = 'tubmedia-dl@tubmedia-team.iam.gserviceaccount.com';

const FAKE_CIPHER: DriveKeyCipher = {
  available: () => true,
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (encoded) => Buffer.from(encoded, 'base64').toString('utf8')
};

const VALID_MEDIA_INFO: MediaInfo = {
  duration: 12,
  width: 1920,
  height: 1080,
  fps: 30,
  videoCodec: 'h264',
  videoProfile: 'High',
  videoLevel: '4.1',
  pixelFormat: 'yuv420p',
  bitDepth: 8,
  timeBase: '1/30000',
  colorPrimaries: 'bt709',
  colorTransfer: 'bt709',
  colorSpace: 'bt709',
  hdr: false,
  audioCodec: 'aac',
  videoBitrate: 4_000_000,
  audioBitrate: 128_000,
  sampleRate: 48000,
  channels: 2,
  channelLayout: 'stereo',
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  fileSize: 1024
};

function makeSaJson(): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: 'tubmedia-team',
    private_key_id: 'key123456',
    private_key: TEST_PRIVATE_KEY,
    client_email: SA_EMAIL,
    token_uri: 'https://oauth2.googleapis.com/token'
  });
}

let folder = '';
let database: AppDatabase;
let projects: ProjectRepository;
let sources: MediaSourceRepository;
let settings: AppSettings;
let ytDlpCalls: string[][];
let logger: {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'tubmedia-gdrive-int-'));
  database = new AppDatabase(join(folder, 'db.sqlite'));
  projects = new ProjectRepository(database.db);
  sources = new MediaSourceRepository(database.db);
  settings = { ...defaultAppSettings };
  ytDlpCalls = [];
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
});

afterEach(() => {
  database.close();
  rmSync(folder, { recursive: true, force: true });
});

function createEngine(): DownloadEngine {
  const quarantine = new QuarantineService(logger as never, {
    items: new QuarantineRepository(database.db),
    projects,
    rootOf: () => folder
  });
  const run = vi.fn((options: { args: string[] }) => {
    ytDlpCalls.push(options.args);
    return Promise.resolve({
      code: 1,
      stdout: '',
      stderr: GDRIVE_403,
      stdoutTail: '',
      stderrTail: GDRIVE_403,
      cancelled: false,
      timedOut: false,
      durationMs: 10
    });
  });
  return new DownloadEngine(
    { run } as never,
    {
      get: (name: string) => ({
        available: true,
        executablePath: join(folder, `${name}.exe`),
        version: '2026.11.23',
        capabilities: []
      })
    } as never,
    sources,
    projects,
    { get: () => settings } as never,
    {
      analyze: vi.fn((filePath: string) =>
        Promise.resolve({ ...VALID_MEDIA_INFO, fileSize: readFileSync(filePath).byteLength })
      )
    } as never,
    {
      verify: vi.fn(() => Promise.resolve({ ok: true, reasons: [] })),
      measureAudio: vi.fn(() => Promise.resolve({ hasAudio: true, maxVolumeDb: -12 }))
    } as never,
    quarantine,
    logger as never
  );
}

function setupDriveJob(fileId = '1JJyW_AJCNZ1vOKO3tCQ1I-XiJD4F8zjE', inputExtra: Record<string, unknown> = {}): QueueJob {
  const sourceFolder = join(folder, 'sources');
  mkdirSync(sourceFolder, { recursive: true });
  const project = projects.create({
    name: 'Hau_LeoBoar',
    sourceFolder,
    tempFolder: join(folder, 'tmp'),
    outputFolder: join(folder, 'out'),
    finalFileName: 'Hau_LeoBoar',
    qualityProfileId: 'q',
    resourceProfileId: 'r'
  });
  const sourceId = randomUUID();
  const now = new Date().toISOString();
  const url = `https://drive.google.com/file/d/${fileId}/view`;
  database.db
    .prepare(
      `INSERT INTO media_sources(id,identity,original_url,normalized_url,platform,extractor_key,media_id,title,uploader,source_file,verification_status,media_info_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,NULL,'unknown',NULL,?,?)`
    )
    .run(sourceId, `google-drive:${fileId}`, url, url, 'google-drive', 'google-drive', fileId, null, null, now, now);
  return {
    id: randomUUID(),
    projectId: project.id,
    itemId: null,
    sourceId,
    type: 'download',
    status: 'downloading',
    priority: 1,
    progress: 0,
    speed: null,
    etaSeconds: null,
    attempts: 0,
    maxAttempts: 3,
    input: { workflow: 'download-merge', ...inputExtra },
    errorCode: null,
    errorMessage: null,
    startedAt: now,
    finishedAt: null,
    createdAt: now,
    updatedAt: now
  };
}

describe('Google Drive Service Account API + Cookies fallback in DownloadEngine', () => {
  it('Tầng 1: tải trực tiếp tệp Google Drive riêng tư qua API mà không gọi yt-dlp', async () => {
    const payload = Buffer.from('PRIVATE_DRIVE_MP4_BYTES_' + 'ABCD'.repeat(512), 'utf8');
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.mock', expires_in: 3600 }));
        return;
      }
      if (url.pathname === '/drive/v3/files/1JJyW_AJCNZ1vOKO3tCQ1I-XiJD4F8zjE') {
        if (url.searchParams.get('alt') === 'media') {
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) });
          res.end(payload);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '1JJyW_AJCNZ1vOKO3tCQ1I-XiJD4F8zjE',
            name: 'BoarClip_Private.mp4',
            mimeType: 'video/mp4',
            size: String(payload.length),
            trashed: false
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Bind failed');

    try {
      const gdrive = new GoogleDriveService(join(folder, 'userdata'), {
        cipher: FAKE_CIPHER,
        apiBaseUrl: `http://127.0.0.1:${addr.port}/drive/v3`,
        tokenEndpointOverride: `http://127.0.0.1:${addr.port}/token`
      });
      await gdrive.saveJsonText(makeSaJson());

      const engine = createEngine();
      engine.setGoogleDrive(gdrive);
      const job = setupDriveJob();

      const res = await engine.run(job, builtInResourceProfiles[0]!, new AbortController().signal, () => undefined);
      expect(ytDlpCalls).toHaveLength(0);
      expect(basename(res.outputPath)).toContain('[Nguon-chat-luong-cao]');
      expect(basename(res.outputPath)).toContain('[1JJyW_AJCNZ1vOKO3tCQ1I-XiJD4F8zjE]');
      expect(basename(res.outputPath)).toContain('[LINK_4AD8253F7AAE]');
      expect(readFileSync(res.outputPath).equals(payload)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Tầng 2: chưa có khóa Drive nhưng có Cookies → thử lại 1 lần kèm Cookies; vẫn 403 thì báo DownloadFailedError chứ KHÔNG đánh CookiesExpiredError', async () => {
    settings = { ...defaultAppSettings, cookiesFilePath: join(folder, 'cookies.txt') };
    const engine = createEngine();
    const job = setupDriveJob();

    await expect(
      engine.run(job, builtInResourceProfiles[0]!, new AbortController().signal, () => undefined)
    ).rejects.toBeInstanceOf(RetryWithConfiguredCookiesError);

    // Lần 2 đã gắn cookies nhưng Google Drive vẫn từ chối -> dừng riêng video Drive, KHÔNG đánh hỏng cookies YouTube.
    const secondErr = await engine
      .run(
        { ...job, input: { ...job.input, cookieRetryRequested: true } },
        builtInResourceProfiles[0]!,
        new AbortController().signal,
        () => undefined
      )
      .catch((error: unknown) => error);
    expect(secondErr).toBeInstanceOf(DownloadFailedError);
    expect(secondErr).not.toBeInstanceOf(CookiesExpiredError);
    expect((secondErr as DownloadFailedError).retryable).toBe(false);
    expect((secondErr as Error).message).toContain('chưa mở chia sẻ công khai');
  });

  it('Đã nạp khóa Drive nhưng tệp chưa chia sẻ cho email dịch vụ → nhắc rõ email dịch vụ cần chia sẻ', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ya29.mock', expires_in: 3600 }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'File not found' } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Bind failed');

    try {
      const gdrive = new GoogleDriveService(join(folder, 'userdata'), {
        cipher: FAKE_CIPHER,
        apiBaseUrl: `http://127.0.0.1:${addr.port}/drive/v3`,
        tokenEndpointOverride: `http://127.0.0.1:${addr.port}/token`
      });
      await gdrive.saveJsonText(makeSaJson());

      const engine = createEngine();
      engine.setGoogleDrive(gdrive);
      const job = setupDriveJob();

      const err = await engine
        .run(job, builtInResourceProfiles[0]!, new AbortController().signal, () => undefined)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DownloadFailedError);
      expect((err as Error).message).toContain(SA_EMAIL);
      expect(ytDlpCalls).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
