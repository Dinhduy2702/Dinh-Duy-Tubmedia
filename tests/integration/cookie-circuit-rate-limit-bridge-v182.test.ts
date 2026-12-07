import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppDatabase } from '@main/database/database.js';
import { ItemRepository } from '@main/database/repositories/item-repository.js';
import { LogRepository } from '@main/database/repositories/log-repository.js';
import { MediaSourceRepository } from '@main/database/repositories/media-source-repository.js';
import { ProjectRepository } from '@main/database/repositories/project-repository.js';
import { QuarantineRepository } from '@main/database/repositories/quarantine-repository.js';
import { QueueRepository } from '@main/database/repositories/queue-repository.js';
import { InputService } from '@main/input/input-service.js';
import { Logger } from '@main/logging/logger.js';
import { QuarantineService } from '@main/media/quarantine-service.js';
import { ProjectService } from '@main/projects/project-service.js';
import { QueueManager } from '@main/queue/queue-manager.js';
import { PathService } from '@main/storage/path-service.js';
import { BridgeInboxService } from '@main/automation/bridge-inbox-service.js';
import { DownloadEngine } from '@main/downloader/download-engine.js';
import { builtInQualityProfiles, builtInResourceProfiles, defaultAppSettings } from '@main/settings/defaults.js';
import { CookiesExpiredError, SourceRateLimitedError } from '@shared/errors/app-errors.js';
import { IPC } from '@shared/contracts/channels.js';
import type { BridgeJobError, BridgeJobResult } from '@shared/bridge/bridge-contract.js';
import type { AppSettings, AttentionNotice, QueueJob, ResourceProfile } from '@shared/types/domain.js';

const cleanupDirs: string[] = [];
const cleanupBridges: BridgeInboxService[] = [];
const cleanupQueues: QueueManager[] = [];
const cleanupDbs: AppDatabase[] = [];

afterEach(async () => {
  for (const bridge of cleanupBridges.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const queue of cleanupQueues.splice(0)) {
    await queue.stop(true).catch(() => undefined);
  }
  for (const db of cleanupDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const fastResource: ResourceProfile = {
  id: 'resource-v182-test',
  name: 'V182 Test',
  description: '',
  downloadWorkers: 1,
  analyzeWorkers: 1,
  normalizeWorkers: 1,
  remuxWorkers: 1,
  clipWorkers: 1,
  ffmpegThreads: 2,
  filterThreads: 1,
  filterComplexThreads: 1,
  processPriority: 'below_normal',
  cpuSoftLimitPercent: 100,
  memoryFreeMinimumBytes: 0,
  diskFreeMinimumBytes: 0,
  gpuJobs: 0,
  builtIn: false
};

const waitUntil = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  describeState?: () => string
): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const detail = describeState ? ` | state=${describeState()}` : '';
  throw new Error(`Timed out waiting for condition${detail}`);
};

describe('BUG #1 + #2 + #3 thực chiến: Cookie Circuit-Breaker, Rate-Limit Recovery, Bridge Fail-Fast & Public Fallback', () => {
  it('BUG #1: COOKIES_EXPIRED ở job #1 ngắt mạch ngay cho 9 job YouTube còn lại (1 thông báo, không spam 10 request) nhưng không chặn TikTok', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tubmedia-bug1-'));
    cleanupDirs.push(root);
    const db = new AppDatabase(join(root, 'studio.sqlite'));
    cleanupDbs.push(db);
    const projects = new ProjectRepository(db.db);
    const queueRepo = new QueueRepository(db.db);
    const items = new ItemRepository(db.db);
    const sources = new MediaSourceRepository(db.db);
    const logger = new Logger(new LogRepository(db.db), join(root, 'logs'));
    const notices: AttentionNotice[] = [];
    const runCalls: string[] = [];

    const cookiesPath = join(root, 'cookies.txt');
    writeFileSync(cookiesPath, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\texpired1\n');
    const settings: AppSettings = {
      ...defaultAppSettings,
      cookiesFilePath: cookiesPath,
      cookiesBrowser: 'none',
      defaultResourceProfileId: fastResource.id,
      maxConcurrentDownloadLists: 6,
      downloadAdaptiveBoost: false
    };

    const downloader = {
      setEncodeSlotProvider: () => undefined,
      run: vi.fn(
        async (
          job: QueueJob,
          _profile: unknown,
          _signal: unknown,
          onProgress: (p: { percent: number; speed: string | null; etaSeconds: number | null; stage?: string }) => void
        ) => {
          const url = typeof job.input.url === 'string' ? job.input.url : '';
          runCalls.push(url);
          onProgress({ percent: 25, speed: '1.0MiB/s', etaSeconds: 1, stage: 'downloading' });
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (url.includes('youtube.com')) {
            throw new CookiesExpiredError({ failureSubtype: 'cookies_invalid' });
          }
          const outFile = join(root, `tiktok_${job.id.slice(0, 6)}.mp4`);
          await writeFile(outFile, 'ok');
          return { outputPath: outFile, skipped: false, resultMessage: 'OK' };
        }
      )
    };

    const manager = new QueueManager(
      queueRepo,
      projects,
      items,
      sources,
      { get: () => settings, profiles: () => ({ qualities: builtInQualityProfiles, resources: [fastResource] }) } as never,
      downloader as never,
      {} as never,
      {} as never,
      { count: () => 0, pauseByJob: () => Promise.resolve(), shutdown: () => Promise.resolve(), killByJob: () => Promise.resolve() } as never,
      logger,
      () => true
    );
    cleanupQueues.push(manager);
    manager.setWindow({
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      show: vi.fn(),
      restore: vi.fn(),
      flashFrame: vi.fn(),
      focus: vi.fn(),
      webContents: {
        send: (channel: string, payload: unknown) => {
          if (channel === IPC.events.attention) notices.push(payload as AttentionNotice);
        }
      }
    } as never);

    const ytProject = projects.create({
      name: 'YT Batch 10',
      sourceFolder: join(root, 'yt'),
      tempFolder: join(root, 'yt_tmp'),
      outputFolder: join(root, 'yt_out'),
      finalFileName: 'yt',
      qualityProfileId: builtInQualityProfiles[0]!.id,
      resourceProfileId: fastResource.id
    });
    const ttProject = projects.create({
      name: 'TikTok List',
      sourceFolder: join(root, 'tt'),
      tempFolder: join(root, 'tt_tmp'),
      outputFolder: join(root, 'tt_out'),
      finalFileName: 'tt',
      qualityProfileId: builtInQualityProfiles[0]!.id,
      resourceProfileId: fastResource.id
    });
    for (const d of ['yt', 'yt_tmp', 'yt_out', 'tt', 'tt_tmp', 'tt_out']) mkdirSync(join(root, d), { recursive: true });

    await manager.start();
    for (let i = 1; i <= 10; i += 1) {
      queueRepo.create({
        projectId: ytProject.id,
        type: 'download',
        input: { url: `https://www.youtube.com/watch?v=ytjob${String(i).padStart(6, '0')}` }
      });
    }
    const tiktokJob = queueRepo.create({
      projectId: ttProject.id,
      type: 'download',
      input: { url: 'https://www.tiktok.com/@creator/video/7123456789012345678' }
    });
    // Chờ job đầu tiên chạy, ngắt mạch và TikTok hoàn tất
    await waitUntil(
      () => {
        const ytJobs = queueRepo.list(ytProject.id);
        const tt = queueRepo.get(tiktokJob.id);
        return ytJobs.every((j) => j.status === 'paused') && tt?.status === 'completed';
      },
      6_000,
      () =>
        JSON.stringify({
          yt: queueRepo.list(ytProject.id).map((j) => `${j.status}:${j.errorCode}`),
          tt: queueRepo.get(tiktokJob.id)?.status,
          ttErr: queueRepo.get(tiktokJob.id)?.errorMessage,
          runCalls
        })
    );

    const ytCalls = runCalls.filter((u) => u.includes('youtube.com'));
    expect(ytCalls.length, 'circuit-breaker phải chặn 9 job YouTube còn lại, chỉ gọi 1 lần').toBe(1);
    expect(queueRepo.list(ytProject.id).every((j) => j.status === 'paused' && j.errorCode === 'COOKIES_EXPIRED')).toBe(true);
    expect(notices.filter((n) => n.code === 'COOKIES_EXPIRED').length).toBe(1);
    expect(queueRepo.get(tiktokJob.id)?.status).toBe('completed');
  });

  it('BUG #2A: khi YouTube hết vòng tự thử SOURCE_RATE_LIMITED (stopped), các job pending ở dự án khác cũng chuyển sang paused thay vì kẹt pending vĩnh viễn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tubmedia-bug2a-'));
    cleanupDirs.push(root);
    const db = new AppDatabase(join(root, 'studio.sqlite'));
    cleanupDbs.push(db);
    const projects = new ProjectRepository(db.db);
    const queueRepo = new QueueRepository(db.db);
    const logger = new Logger(new LogRepository(db.db), join(root, 'logs'));
    const settings: AppSettings = {
      ...defaultAppSettings,
      defaultResourceProfileId: fastResource.id,
      maxConcurrentDownloadLists: 6,
      downloadAdaptiveBoost: false
    };

    const downloader = {
      setEncodeSlotProvider: () => undefined,
      run: vi.fn(() => Promise.reject(new SourceRateLimitedError({ httpStatus: 429 })))
    };

    const manager = new QueueManager(
      queueRepo,
      projects,
      new ItemRepository(db.db),
      new MediaSourceRepository(db.db),
      { get: () => settings, profiles: () => ({ qualities: builtInQualityProfiles, resources: [fastResource] }) } as never,
      downloader as never,
      {} as never,
      {} as never,
      { count: () => 0, pauseByJob: () => Promise.resolve(), shutdown: () => Promise.resolve(), killByJob: () => Promise.resolve() } as never,
      logger,
      () => true
    );
    cleanupQueues.push(manager);
    manager.setRateLimitWaitOverrideMs(30);

    const p1 = projects.create({
      name: 'List 1',
      sourceFolder: join(root, 'p1'),
      tempFolder: join(root, 'p1_t'),
      outputFolder: join(root, 'p1_o'),
      finalFileName: 'p1',
      qualityProfileId: builtInQualityProfiles[0]!.id,
      resourceProfileId: fastResource.id
    });
    const p2 = projects.create({
      name: 'Savanna 2',
      sourceFolder: join(root, 'p2'),
      tempFolder: join(root, 'p2_t'),
      outputFolder: join(root, 'p2_o'),
      finalFileName: 'p2',
      qualityProfileId: builtInQualityProfiles[0]!.id,
      resourceProfileId: fastResource.id
    });
    for (const d of ['p1', 'p1_t', 'p1_o', 'p2', 'p2_t', 'p2_o']) mkdirSync(join(root, d), { recursive: true });

    await manager.start();
    queueRepo.create({ projectId: p1.id, type: 'download', input: { url: 'https://www.youtube.com/watch?v=rl000000001' } });
    queueRepo.create({ projectId: p2.id, type: 'download', input: { url: 'https://www.youtube.com/watch?v=rl000000002' } });
    queueRepo.create({ projectId: p2.id, type: 'download', input: { url: 'https://www.youtube.com/watch?v=rl000000003' } });

    await waitUntil(() => {
      const all = [...queueRepo.list(p1.id), ...queueRepo.list(p2.id)];
      return all.every((j) => j.status === 'paused' && j.errorCode === 'SOURCE_RATE_LIMITED');
    }, 8_000);

    expect(queueRepo.list(p2.id).every((j) => j.status === 'paused' && j.errorCode === 'SOURCE_RATE_LIMITED')).toBe(true);
  });

  it('BUG #2B: Bridge trả ngay failed (error_code: COOKIES_EXPIRED) khi toàn bộ bị paused do cookie, và trả partial (error_code: SOURCE_RATE_LIMITED) khi kẹt rate-limit quá ngưỡng', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tubmedia-bug2b-'));
    cleanupDirs.push(root);
    const bridgeDir = join(root, '_tubmedia_bridge');
    const db = new AppDatabase(join(root, 'studio.sqlite'));
    cleanupDbs.push(db);
    const projectRepo = new ProjectRepository(db.db);
    const itemRepo = new ItemRepository(db.db);
    const queueRepo = new QueueRepository(db.db);
    const sourceRepo = new MediaSourceRepository(db.db);
    const logger = new Logger(new LogRepository(db.db), join(root, 'logs'));
    const paths = new PathService();
    const projectService = new ProjectService(projectRepo, paths);
    const inputService = new InputService(itemRepo);

    const cookiesPath = join(root, 'cookies.txt');
    writeFileSync(cookiesPath, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\texpired2\n');
    const settings = {
      get: () => ({
        ...defaultAppSettings,
        cookiesFilePath: cookiesPath,
        defaultResourceProfileId: fastResource.id,
        defaultSourceFolder: join(root, 'src'),
        defaultTempFolder: join(root, 'tmp'),
        defaultOutputFolder: join(root, 'out')
      }),
      profiles: () => ({ qualities: builtInQualityProfiles, resources: [fastResource] })
    };

    const downloader = {
      setEncodeSlotProvider: () => undefined,
      run: vi.fn(
        async (
          job: QueueJob,
          _profile: unknown,
          _signal: unknown,
          onProgress: (p: { percent: number; speed: string | null; etaSeconds: number | null; stage?: string }) => void
        ) => {
          const url = typeof job.input.url === 'string' ? job.input.url : '';
          onProgress({ percent: 40, speed: '2.0MiB/s', etaSeconds: 1, stage: 'downloading' });
          if (url.includes('cookiebad')) {
            throw new CookiesExpiredError({ failureSubtype: 'cookies_invalid' });
          }
          if (url.includes('ratelimit')) {
            throw new SourceRateLimitedError({ httpStatus: 429 });
          }
          const project = projectRepo.get(job.projectId!)!;
          const filePath = join(project.outputFolder, `ok_${job.id.slice(0, 6)}.mp4`);
          await writeFile(filePath, 'ok');
          return { outputPath: filePath, skipped: false, resultMessage: 'OK' };
        }
      )
    };

    const queue = new QueueManager(
      queueRepo,
      projectRepo,
      itemRepo,
      sourceRepo,
      settings as never,
      downloader as never,
      {} as never,
      {} as never,
      { count: () => 0, pauseByJob: () => Promise.resolve(), shutdown: () => Promise.resolve(), killByJob: () => Promise.resolve() } as never,
      logger,
      () => true
    );
    cleanupQueues.push(queue);
    await queue.start();

    const bridge = new BridgeInboxService(
      {
        projectRepo,
        projects: projectService,
        input: inputService,
        queue,
        sources: sourceRepo,
        settings: settings as never,
        logger,
        paths
      },
      {
        bridgeDir,
        allowedOutputRoot: root,
        pollIntervalMs: 100,
        maxRateLimitWaitMs: 200
      }
    );
    cleanupBridges.push(bridge);
    await bridge.start();

    // Case 1: 3 link dính COOKIES_EXPIRED → Bridge lập tức ghi failed/<job_id>.error.json kèm error_code
    const out1 = join(root, 'out_cookie');
    await mkdir(out1, { recursive: true });
    await writeFile(
      join(bridgeDir, 'inbox', 'CookieFailBatch.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'CookieFailBatch',
        requester: 'AGY1',
        output_dir: out1,
        urls: [
          'https://www.youtube.com/watch?v=cookiebad01',
          'https://www.youtube.com/watch?v=cookiebad02',
          'https://www.youtube.com/watch?v=cookiebad03'
        ]
      }),
      'utf8'
    );
    await bridge.pollOnce();

    const failReceipt = join(bridgeDir, 'failed', 'CookieFailBatch.error.json');
    const cookieProcessing = join(bridgeDir, 'processing', 'CookieFailBatch.json');
    await waitUntil(() => existsSync(failReceipt) && !existsSync(cookieProcessing), 5_000);
    expect(existsSync(cookieProcessing)).toBe(false);
    const failJson = JSON.parse(await readFile(failReceipt, 'utf8')) as BridgeJobError;
    expect(failJson.status).toBe('failed');
    expect(failJson.error_code).toBe('COOKIES_EXPIRED');
    expect(failJson.succeeded).toBe(0);
    expect(failJson.failed).toBe(3);

    // Mở lại mạch cookie (giả lập sau khi xử lý xong lô trước) và test Case 2: 1 ok + 1 SOURCE_RATE_LIMITED kẹt cooldown quá maxRateLimitWaitMs
    queue.clearCookieCircuit();
    const out2 = join(root, 'out_rl');
    await mkdir(out2, { recursive: true });
    await writeFile(
      join(bridgeDir, 'inbox', 'SavannaPartial.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'SavannaPartial',
        requester: 'AGY4',
        output_dir: out2,
        urls: [
          'https://www.youtube.com/watch?v=goodvideo99',
          'https://www.youtube.com/watch?v=ratelimit09'
        ]
      }),
      'utf8'
    );
    await bridge.pollOnce();

    const partialReceipt = join(bridgeDir, 'outbox', 'SavannaPartial.done.json');
    const partialProcessing = join(bridgeDir, 'processing', 'SavannaPartial.json');
    await waitUntil(
      () => existsSync(partialReceipt) && !existsSync(partialProcessing),
      6_000,
      () =>
        JSON.stringify({
          jobs: queueRepo.list().map((j) => `${j.projectId?.slice(0, 6)}:${j.status}:${j.errorCode}`),
          waits: queue.rateLimitWaits(),
          failedExists: existsSync(join(bridgeDir, 'failed', 'SavannaPartial.error.json'))
        })
    );
    expect(existsSync(join(bridgeDir, 'processing', 'SavannaPartial.json'))).toBe(false);
    const partialJson = JSON.parse(await readFile(partialReceipt, 'utf8')) as BridgeJobResult;
    expect(partialJson.status).toBe('partial');
    expect(partialJson.error_code).toBe('SOURCE_RATE_LIMITED');
    expect(partialJson.succeeded).toBe(1);
    expect(partialJson.failed).toBe(1);
  });

  it('BUG #3: DownloadEngine thử fallback không-cookie bằng player_client hợp pháp (tv,android_vr,mweb) + deno sạch trước khi đụng cookie hỏng', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tubmedia-bug3-'));
    cleanupDirs.push(root);
    const db = new AppDatabase(join(root, 'studio.sqlite'));
    cleanupDbs.push(db);
    const projects = new ProjectRepository(db.db);
    const sources = new MediaSourceRepository(db.db);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const quarantine = new QuarantineService(logger, {
      items: new QuarantineRepository(db.db),
      projects,
      rootOf: () => root
    });

    const cookies = join(root, 'cookies.txt');
    writeFileSync(cookies, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\texpired3\n');
    const settings: AppSettings = { ...defaultAppSettings, cookiesFilePath: cookies, cookiesBrowser: 'none' };

    const sourceFolder = join(root, 'video');
    mkdirSync(sourceFolder, { recursive: true });
    const project = projects.create({
      name: 'Public Fallback Test',
      sourceFolder,
      tempFolder: join(root, 'tam'),
      outputFolder: join(root, 'tp'),
      finalFileName: 'pf',
      qualityProfileId: 'q',
      resourceProfileId: 'r'
    });
    const sourceId = randomUUID();
    const now = new Date().toISOString();
    const url = 'https://www.youtube.com/watch?v=pubfallback1';
    db.db
      .prepare(
        `INSERT INTO media_sources(id,identity,original_url,normalized_url,platform,extractor_key,media_id,title,uploader,source_file,download_policy,verification_status,media_info_json,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,'unknown',NULL,?,?)`
      )
      .run(sourceId, `youtube:${sourceId}`, url, url, 'youtube', 'youtube', 'pubfallback1', now, now);

    const outMp4 = join(sourceFolder, 'Public Video [pubfallback1].mp4');
    const seenArgs: string[][] = [];
    const processes = {
      run: vi.fn(async (spec: { args: string[]; onStdoutLine?: (line: string) => void }) => {
        seenArgs.push([...spec.args]);
        const hasFallbackClient = spec.args.some((a) => a.includes('youtube:player_client=tv,android_vr,mweb'));
        const hasCookies = spec.args.includes('--cookies') || spec.args.includes('--cookies-from-browser');
        if (!hasFallbackClient) {
          return {
            code: 1,
            stdoutTail: '',
            stderrTail: "ERROR: [youtube] pubfallback1: Sign in to confirm you're not a bot."
          };
        }
        expect(hasCookies, 'lượt fallback công khai không được gắn cookie hỏng').toBe(false);
        await writeFile(outMp4, 'fake-mp4-data');
        spec.onStdoutLine?.(`__VDMSP_FILE__:${outMp4}`);
        spec.onStdoutLine?.('__VDMSP_TITLE__:Public Video');
        spec.onStdoutLine?.('__VDMSP_ID__:pubfallback1');
        return { code: 0, stdoutTail: '', stderrTail: '' };
      })
    };

    const engine = new DownloadEngine(
      processes as never,
      {
        get: (name: string) => ({
          available: true,
          executablePath: join(root, `${name}.exe`),
          capabilities: name === 'yt-dlp' ? ['ytdlp_js_runtimes', 'ytdlp_remote_components'] : []
        })
      } as never,
      sources,
      projects,
      { get: () => settings } as never,
      {
        analyze: vi.fn(() =>
          Promise.resolve({
            width: 1920,
            height: 1080,
            fps: 30,
            duration: 15,
            fileSize: 1024,
            videoCodec: 'h264',
            audioCodec: 'aac',
            pixelFormat: 'yuv420p',
            formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
            hdr: false,
            bitDepth: 8,
            colorPrimaries: 'bt709',
            colorTransfer: 'bt709',
            colorSpace: 'bt709',
            sampleRate: 48_000,
            channels: 2,
            videoBitrate: 4_000_000,
            audioBitrate: 128_000
          })
        )
      } as never,
      {
        verify: vi.fn(() => Promise.resolve({ ok: true, warnings: [], errors: [] })),
        measureAudio: vi.fn(() => Promise.resolve({ maxVolumeDb: -12, meanVolumeDb: -20 }))
      } as never,
      quarantine,
      logger as never
    );

    const job: QueueJob = {
      id: randomUUID(),
      projectId: project.id,
      type: 'download',
      status: 'downloading',
      priority: 0,
      sourceId,
      itemId: null,
      input: {},
      progress: 0,
      speed: null,
      etaSeconds: null,
      attempts: 0,
      maxAttempts: 3,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null
    };

    const res = await engine.run(job, builtInResourceProfiles[0]!, new AbortController().signal, () => undefined);
    expect(res.outputPath).toBe(outMp4);
    expect(seenArgs.length).toBe(2);
    expect(seenArgs[1]?.some((a) => a.includes('youtube:player_client=tv,android_vr,mweb'))).toBe(true);
    expect(seenArgs[1]?.some((a) => a.includes('web_safari'))).toBe(false);
    expect(seenArgs[1]?.includes('--cookies')).toBe(false);
  });
});
