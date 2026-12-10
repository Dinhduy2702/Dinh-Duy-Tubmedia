import type * as FsPromises from 'node:fs/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureDirectory } from '../../src/main/files/ensure-directory.js';
import {
  commitFileWithoutOverwrite,
  nonConflictingPath,
  reserveNonConflictingDirectory
} from '../../src/main/files/non-conflicting-path.js';

const folders: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe('nonConflictingPath', () => {
  it('never selects an existing user file for replacement', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tubmedia-path-'));
    folders.push(folder);
    const desired = join(folder, 'video.mp4');
    await writeFile(desired, 'user-file');
    expect(await nonConflictingPath(desired)).toBe(join(folder, 'video (2).mp4'));
    await writeFile(join(folder, 'video (2).mp4'), 'another-file');
    expect(await nonConflictingPath(desired)).toBe(join(folder, 'video (3).mp4'));
  });

  it('commits a pending file without overwriting an existing destination', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tubmedia-commit-'));
    folders.push(folder);
    const desired = join(folder, 'video.mp4');
    const pending = join(folder, 'video.pending.mp4');
    await writeFile(desired, 'user-file');
    await writeFile(pending, 'verified-output');

    const committed = await commitFileWithoutOverwrite(pending, desired);

    expect(committed).toBe(join(folder, 'video (2).mp4'));
    expect(await readFile(desired, 'utf8')).toBe('user-file');
    expect(await readFile(committed, 'utf8')).toBe('verified-output');
  });

  it('reserves non-conflicting sibling folders when base folder already exists', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tubmedia-reserve-'));
    folders.push(folder);

    const first = await reserveNonConflictingDirectory(folder, 'Hau_MaxFarmUs_12.12.26');
    const second = await reserveNonConflictingDirectory(folder, 'Hau_MaxFarmUs_12.12.26');

    expect(first).toEqual({
      folderPath: join(folder, 'Hau_MaxFarmUs_12.12.26'),
      folderName: 'Hau_MaxFarmUs_12.12.26'
    });
    expect(second).toEqual({
      folderPath: join(folder, 'Hau_MaxFarmUs_12.12.26 (2)'),
      folderName: 'Hau_MaxFarmUs_12.12.26 (2)'
    });
  });

  it('allows ensureDirectory on the real OS drive root without throwing EPERM', async () => {
    const root = parse(tmpdir()).root;
    await expect(ensureDirectory(root)).resolves.toBeUndefined();
  });

  it('reserves a dedicated product folder directly inside a Windows drive root without EPERM', async () => {
    const driveRoot = 'E:\\';
    const created: string[] = [];

    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof FsPromises>();
      return {
        ...actual,
        stat: vi.fn(async (target: Parameters<typeof actual.stat>[0]) => {
          if (String(target) === driveRoot) {
            return { isDirectory: () => true } as Awaited<ReturnType<typeof actual.stat>>;
          }
          return actual.stat(target);
        }),
        mkdir: vi.fn(async (target: Parameters<typeof actual.mkdir>[0], options?: Parameters<typeof actual.mkdir>[1]) => {
          const targetStr = String(target);
          if (targetStr === driveRoot) {
            const err = Object.assign(new Error(`EPERM: operation not permitted, mkdir '${driveRoot}'`), {
              code: 'EPERM'
            });
            throw err;
          }
          if (targetStr.startsWith(driveRoot)) {
            created.push(targetStr);
            return undefined;
          }
          return actual.mkdir(target, options);
        })
      };
    });

    try {
      const mod = await import('../../src/main/files/non-conflicting-path.js');
      const reserved = await mod.reserveNonConflictingDirectory(driveRoot, 'Hậu_MaxFarmUs_12.12.26');
      expect(reserved).toEqual({
        folderPath: join(driveRoot, 'Hậu_MaxFarmUs_12.12.26'),
        folderName: 'Hậu_MaxFarmUs_12.12.26'
      });
      expect(created).toEqual([join(driveRoot, 'Hậu_MaxFarmUs_12.12.26')]);
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });
});
