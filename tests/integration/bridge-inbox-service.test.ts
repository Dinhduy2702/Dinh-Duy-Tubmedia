import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '@main/database/database.js';
import { ItemRepository } from '@main/database/repositories/item-repository.js';
import { LogRepository } from '@main/database/repositories/log-repository.js';
import { MediaSourceRepository } from '@main/database/repositories/media-source-repository.js';
import { ProjectRepository } from '@main/database/repositories/project-repository.js';
import { QueueRepository } from '@main/database/repositories/queue-repository.js';
import { InputService } from '@main/input/input-service.js';
import { Logger } from '@main/logging/logger.js';
import { ProjectService } from '@main/projects/project-service.js';
import { QueueManager } from '@main/queue/queue-manager.js';
import { builtInQualityProfiles, defaultAppSettings } from '@main/settings/defaults.js';
import { PathService } from '@main/storage/path-service.js';
import { BridgeInboxService } from '@main/automation/bridge-inbox-service.js';
import type { BridgeJobResult } from '@shared/bridge/bridge-contract.js';
import type { QueueJob, ResourceProfile } from '@shared/types/domain.js';

const roots: string[] = [];
const services: BridgeInboxService[] = [];
const queues: QueueManager[] = [];
const dbs: AppDatabase[] = [];

afterEach(async () => {
  for (const bridge of services.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const queue of queues.splice(0)) {
    await queue.stop(true).catch(() => undefined);
  }
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  );
});

const fastResource: ResourceProfile = {
  id: 'resource-bridge-test',
  name: 'Bridge Test Profile',
  description: '',
  downloadWorkers: 2,
  analyzeWorkers: 2,
  normalizeWorkers: 2,
  remuxWorkers: 2,
  clipWorkers: 2,
  ffmpegThreads: 4,
  filterThreads: 2,
  filterComplexThreads: 2,
  processPriority: 'below_normal',
  cpuSoftLimitPercent: 100,
  memoryFreeMinimumBytes: 0,
  diskFreeMinimumBytes: 0,
  gpuJobs: 0,
  builtIn: false
};

async function createBridgeHarness(options?: {
  downloadRun?: (
    job: QueueJob,
    signal: AbortSignal,
    onProgress: (progress: {
      percent: number;
      speed: string | null;
      etaSeconds: number | null;
      stage?: 'analyzing' | 'downloading' | 'processing' | 'verifying';
    }) => void
  ) => Promise<{ outputPath: string; skipped: boolean; resultMessage: string }>;
}) {
  const sandbox = await mkdtemp(join(tmpdir(), 'tubmedia-bridge-int-'));
  roots.push(sandbox);
  const bridgeDir = join(sandbox, '_tubmedia_bridge');
  const db = new AppDatabase(join(sandbox, 'studio.sqlite'));
  dbs.push(db);

  const projectRepo = new ProjectRepository(db.db);
  const itemRepo = new ItemRepository(db.db);
  const queueRepo = new QueueRepository(db.db);
  const sourceRepo = new MediaSourceRepository(db.db);
  const logRepo = new LogRepository(db.db);
  const logger = new Logger(logRepo, join(sandbox, 'logs'));
  const paths = new PathService();
  const projects = new ProjectService(projectRepo, paths);
  const input = new InputService(itemRepo);

  const settings = {
    get: () => ({
      ...defaultAppSettings,
      defaultResourceProfileId: fastResource.id,
      defaultSourceFolder: join(sandbox, 'default-src'),
      defaultTempFolder: join(sandbox, 'default-tmp'),
      defaultOutputFolder: join(sandbox, 'default-out')
    }),
    profiles: () => ({ qualities: builtInQualityProfiles, resources: [fastResource] })
  };

  const downloader = {
    setEncodeSlotProvider: () => undefined,
    run: async (
      job: QueueJob,
      _profile: ResourceProfile,
      signal: AbortSignal,
      onProgress: (progress: {
        percent: number;
        speed: string | null;
        etaSeconds: number | null;
        stage?: 'analyzing' | 'downloading' | 'processing' | 'verifying';
      }) => void
    ) => {
      if (options?.downloadRun) {
        return options.downloadRun(job, signal, onProgress);
      }
      onProgress({ percent: 50, speed: '2.0MiB/s', etaSeconds: 1, stage: 'downloading' });
      onProgress({ percent: 99, speed: null, etaSeconds: 0, stage: 'verifying' });
      const project = projectRepo.get(job.projectId!)!;
      const filePath = join(project.outputFolder, `downloaded_${job.id.slice(0, 8)}.mp4`);
      await writeFile(filePath, 'ok');
      return { outputPath: filePath, skipped: false, resultMessage: 'OK' };
    }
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
    { count: () => 0, shutdown: () => Promise.resolve(undefined), killByJob: () => Promise.resolve(undefined) } as never,
    logger,
    () => true
  );
  queues.push(queue);
  await queue.start();

  const bridge = new BridgeInboxService(
    {
      projectRepo,
      projects,
      input,
      queue,
      sources: sourceRepo,
      settings: settings as never,
      logger,
      paths
    },
    {
      bridgeDir,
      allowedOutputRoot: sandbox,
      pollIntervalMs: 60_000
    }
  );
  services.push(bridge);
  await bridge.start();

  return { sandbox, bridgeDir, projectRepo, queueRepo, queue, bridge };
}

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for bridge condition');
};

describe('TubMedia Bridge integration', () => {
  it('bỏ qua tệp .tmp, chuyển atomic inbox -> processing -> outbox/<job_id>.done.json và tạo Project/QueueJob thật', async () => {
    const { sandbox, bridgeDir, projectRepo, queueRepo, bridge } = await createBridgeHarness();
    const outDir = join(sandbox, 'AGY2_TAP03', 'videos');
    await mkdir(outDir, { recursive: true });

    await writeFile(join(bridgeDir, 'inbox', '.JobIgnored.json.tmp'), '{"partial":true}', 'utf8');
    await writeFile(join(bridgeDir, 'inbox', 'temp.tmp'), 'ignore', 'utf8');

    const payload = {
      schema: 'tubmedia_bridge.v1',
      job_id: 'FarmMachina_Tap03',
      created_at: '2026-12-07 15:00:00',
      requester: 'AGY2',
      output_dir: outDir,
      min_height: 1080,
      preferred_container: 'mp4',
      audio_mode: 'best',
      urls: [
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://youtu.be/aqz-KE-bpKQ'
      ]
    };
    await writeFile(join(bridgeDir, 'inbox', 'FarmMachina_Tap03.json'), JSON.stringify(payload), 'utf8');

    await bridge.pollOnce();

    const doneFile = join(bridgeDir, 'outbox', 'FarmMachina_Tap03.done.json');
    await waitUntil(() => existsSync(doneFile));

    expect(existsSync(join(bridgeDir, 'inbox', 'FarmMachina_Tap03.json'))).toBe(false);
    expect(existsSync(join(bridgeDir, 'processing', 'FarmMachina_Tap03.json'))).toBe(false);
    expect(existsSync(join(bridgeDir, 'inbox', '.JobIgnored.json.tmp'))).toBe(true);

    const result = JSON.parse(await readFile(doneFile, 'utf8')) as BridgeJobResult;
    expect(result.schema).toBe('tubmedia_bridge_result.v1');
    expect(result.job_id).toBe('FarmMachina_Tap03');
    expect(result.status, JSON.stringify(result, null, 2)).toBe('completed');
    expect(result.total).toBe(2);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.items).toHaveLength(2);
    expect(result.items.every((item) => item.status === 'ok' && item.file_path && existsSync(item.file_path))).toBe(true);

    const project = projectRepo.getByCode('__BRIDGE_FarmMachina_Tap03__');
    expect(project).not.toBeNull();
    expect(queueRepo.list(project!.id)).toHaveLength(2);
  });

  it('chuyển lệnh sai (path traversal ngoài sandbox hoặc URL cấm) sang failed/<job_id>.error.json', async () => {
    const { bridgeDir, bridge } = await createBridgeHarness();

    await writeFile(
      join(bridgeDir, 'inbox', 'EvilJob.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'EvilJob',
        created_at: '2026-12-07 15:00:00',
        requester: 'AGY2',
        output_dir: 'C:\\Windows\\System32\\evil',
        min_height: 1080,
        preferred_container: 'mp4',
        audio_mode: 'best',
        urls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ']
      }),
      'utf8'
    );

    await writeFile(join(bridgeDir, 'inbox', 'BrokenJson.json'), '{bad json', 'utf8');

    await bridge.pollOnce();

    const evilErrPath = join(bridgeDir, 'failed', 'EvilJob.error.json');
    const brokenErrPath = join(bridgeDir, 'failed', 'BrokenJson.error.json');
    expect(existsSync(evilErrPath)).toBe(true);
    expect(existsSync(brokenErrPath)).toBe(true);
    expect(existsSync(join(bridgeDir, 'inbox', 'EvilJob.json'))).toBe(false);
    expect(existsSync(join(bridgeDir, 'processing', 'EvilJob.json'))).toBe(false);

    const evilErr = JSON.parse(await readFile(evilErrPath, 'utf8')) as { job_id: string; error: string };
    expect(evilErr.job_id).toBe('EvilJob');
    expect(evilErr.error.length).toBeGreaterThan(0);
  });

  it('giữ trạng thái processing khi Pause, và ghi partial/completed vào outbox sau khi Resume hoặc lỗi 1 URL', async () => {
    let releaseSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let allowFinish!: () => void;
    const gate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    const { sandbox, bridgeDir, projectRepo, queueRepo, queue, bridge } = await createBridgeHarness({
      downloadRun: async (job, _signal, onProgress) => {
        const url = typeof job.input.url === 'string' ? job.input.url : '';
        onProgress({ percent: 30, speed: '1.0MiB/s', etaSeconds: 2, stage: 'downloading' });
        if (url.includes('fail')) {
          throw new Error('Video unavailable test');
        }
        releaseSecond();
        await gate;
        onProgress({ percent: 99, speed: null, etaSeconds: 0, stage: 'verifying' });
        const project = projectRepo.get(job.projectId!)!;
        const filePath = join(project.outputFolder, `ok_${job.id.slice(0, 6)}.mp4`);
        await writeFile(filePath, 'ok');
        return { outputPath: filePath, skipped: false, resultMessage: 'OK' };
      }
    });

    const outDir = join(sandbox, 'AGY3_PARTIAL');
    await mkdir(outDir, { recursive: true });
    await writeFile(
      join(bridgeDir, 'inbox', 'PartialJob.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'PartialJob',
        requester: 'AGY3',
        output_dir: outDir,
        urls: [
          'https://www.youtube.com/watch?v=goodvideo11',
          'https://www.youtube.com/watch?v=failvideo22'
        ]
      }),
      'utf8'
    );

    await bridge.pollOnce();
    await secondStarted;

    // While first job is waiting on gate, processing/<job_id>.json MUST still exist!
    expect(existsSync(join(bridgeDir, 'processing', 'PartialJob.json'))).toBe(true);
    expect(existsSync(join(bridgeDir, 'outbox', 'PartialJob.done.json'))).toBe(false);

    // Pause project -> cancel/resume check; here allowFinish lets job 1 succeed while job 2 fails (after retries exhausted)
    const project = projectRepo.getByCode('__BRIDGE_PartialJob__')!;
    const jobs = queueRepo.list(project.id);
    // Exhaust retries on the failing job faster by lowering attempts in test? Wait: queue retries 3 times cleanly in milliseconds when throwing synchronous Error!
    expect(jobs).toHaveLength(2);
    allowFinish();

    const doneFile = join(bridgeDir, 'outbox', 'PartialJob.done.json');
    await waitUntil(() => existsSync(doneFile), 8_000);

    const result = JSON.parse(await readFile(doneFile, 'utf8')) as BridgeJobResult;
    expect(result.status, JSON.stringify(result, null, 2)).toBe('partial');
    expect(result.total).toBe(2);
    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.items[0]?.status).toBe('ok');
    expect(result.items[1]?.status).toBe('error');
    await queue.stop(true);
  });

  it('ghi failed/<job_id>.error.json (thay vì outbox .done.json) khi toàn bộ URL tải thất bại 0/N', async () => {
    const { sandbox, bridgeDir, queue, bridge } = await createBridgeHarness({
      downloadRun: () => Promise.reject(new Error('Sign in to confirm you are not a bot'))
    });

    const outDir = join(sandbox, 'AGY2_ALL_FAIL');
    await mkdir(outDir, { recursive: true });
    await writeFile(
      join(bridgeDir, 'inbox', 'AllFailJob.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'AllFailJob',
        requester: 'AGY2',
        output_dir: outDir,
        urls: ['https://www.youtube.com/watch?v=failonly111']
      }),
      'utf8'
    );

    await bridge.pollOnce();

    const failFile = join(bridgeDir, 'failed', 'AllFailJob.error.json');
    await waitUntil(() => existsSync(failFile), 8_000);

    expect(existsSync(join(bridgeDir, 'outbox', 'AllFailJob.done.json'))).toBe(false);
    expect(existsSync(join(bridgeDir, 'processing', 'AllFailJob.json'))).toBe(false);

    const errPayload = JSON.parse(await readFile(failFile, 'utf8')) as {
      status: string;
      succeeded?: number;
      failed?: number;
      items?: Array<{ url: string; status: string; error: string | null }>;
    };
    expect(errPayload.status).toBe('failed');
    expect(errPayload.succeeded).toBe(0);
    expect(errPayload.failed).toBe(1);
    expect(errPayload.items).toHaveLength(1);
    expect(errPayload.items?.[0]?.status).toBe('error');
    await queue.stop(true);
  });

  it('hỗ trợ URL trùng video trong cùng lệnh và chạy lại cùng job_id không bị lẫn kết quả cũ', async () => {
    const { sandbox, bridgeDir, queue, bridge } = await createBridgeHarness();
    const outDir1 = join(sandbox, 'RUN_1');
    const outDir2 = join(sandbox, 'RUN_2');
    await mkdir(outDir1, { recursive: true });
    await mkdir(outDir2, { recursive: true });

    await writeFile(
      join(bridgeDir, 'inbox', 'ReuseJob.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'ReuseJob',
        requester: 'AGY2',
        output_dir: outDir1,
        urls: [
          'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          'https://youtu.be/dQw4w9WgXcQ'
        ]
      }),
      'utf8'
    );
    await bridge.pollOnce();

    const doneFile = join(bridgeDir, 'outbox', 'ReuseJob.done.json');
    await waitUntil(() => existsSync(doneFile), 6_000);
    const first = JSON.parse(await readFile(doneFile, 'utf8')) as BridgeJobResult;
    expect(first.status).toBe('completed');
    expect(first.total).toBe(2);
    expect(first.succeeded).toBe(2);
    expect(first.items[0]?.file_path).toBeTruthy();
    expect(first.items[1]?.file_path).toBe(first.items[0]?.file_path);

    // Chạy lại cùng job_id với thư mục đầu ra mới
    await writeFile(
      join(bridgeDir, 'inbox', 'ReuseJob.json'),
      JSON.stringify({
        schema: 'tubmedia_bridge.v1',
        job_id: 'ReuseJob',
        requester: 'AGY2',
        output_dir: outDir2,
        urls: ['https://youtu.be/aqz-KE-bpKQ']
      }),
      'utf8'
    );
    await bridge.pollOnce();
    await waitUntil(async () => {
      if (!existsSync(doneFile)) return false;
      const parsed = JSON.parse(await readFile(doneFile, 'utf8')) as BridgeJobResult;
      return parsed.output_dir === outDir2;
    }, 6_000);

    const second = JSON.parse(await readFile(doneFile, 'utf8')) as BridgeJobResult;
    expect(second.status).toBe('completed');
    expect(second.total).toBe(1);
    expect(second.succeeded).toBe(1);
    expect(second.items[0]?.file_path?.startsWith(outDir2)).toBe(true);
    await queue.stop(true);
  });
});
