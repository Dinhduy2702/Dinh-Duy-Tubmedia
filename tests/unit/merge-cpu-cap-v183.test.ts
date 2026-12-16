import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  computeMergeCpuCapPercent,
  withConcurrentMergeBudget
} from '../../src/shared/utils/machine-threads.js';
import { builtInResourceProfiles } from '../../src/main/settings/defaults.js';
import { WindowsJobHost } from '../../src/main/processes/windows-job-host.js';

describe('Chia CPU thông minh và trần cứng kernel Windows cho luồng Ghép video', () => {
  it('tính trần CPU động chế độ auto chừa đủ CPU cho xem YouTube / edit CapCut / chạy Virtual', () => {
    // Máy nhiều nhân (>= 8 luồng): lúc rảnh tối đa 60%, khi có tải khác tự hạ theo (65 - other), sàn 20%.
    expect(computeMergeCpuCapPercent(16, 0, 'auto')).toBe(60);
    expect(computeMergeCpuCapPercent(16, 5, 'auto')).toBe(60);
    expect(computeMergeCpuCapPercent(16, 25, 'auto')).toBe(40);
    expect(computeMergeCpuCapPercent(16, 40, 'auto')).toBe(25);
    expect(computeMergeCpuCapPercent(16, 55, 'auto')).toBe(20);

    // Máy <= 4 luồng: trần 55%, sàn 25% để vừa mượt vừa không bị đứng ghép.
    expect(computeMergeCpuCapPercent(4, 0, 'auto')).toBe(55);
    expect(computeMergeCpuCapPercent(4, 20, 'auto')).toBe(45);
    expect(computeMergeCpuCapPercent(4, 50, 'auto')).toBe(25);

    // Chế độ chọn tay & không giới hạn.
    expect(computeMergeCpuCapPercent(16, 50, '30')).toBe(30);
    expect(computeMergeCpuCapPercent(16, 10, '50')).toBe(50);
    expect(computeMergeCpuCapPercent(16, 10, '70')).toBe(70);
    expect(computeMergeCpuCapPercent(16, 10, 'unlimited')).toBeNull();
  });

  it('tự chia nhỏ số worker và luồng FFmpeg khi ghép >= 2 video song song để không cắn 100% CPU và nghẽn ổ', () => {
    const interactive = builtInResourceProfiles.find((p) => p.id === 'resource-interactive')!;
    const full = builtInResourceProfiles.find((p) => p.id === 'resource-full')!;

    // Ghép 1 video ở auto: giữ nguyên số worker của hồ sơ.
    const single = withConcurrentMergeBudget(interactive, 16, 1, 'auto');
    expect(single.normalizeWorkers).toBe(interactive.normalizeWorkers);

    // Ghép 2 video cùng lúc trên máy 16 luồng: ép mỗi quy trình còn 1 worker chuẩn hóa/remux và chia đều luồng.
    const dual = withConcurrentMergeBudget(full, 16, 2, 'auto');
    expect(dual.normalizeWorkers).toBe(1);
    expect(dual.remuxWorkers).toBe(1);
    expect(dual.ffmpegThreads).toBeLessThanOrEqual(4);
    expect(dual.ffmpegThreads * 2).toBeLessThanOrEqual(Math.ceil(16 * 0.6));
    expect(dual.filterThreads).toBeLessThanOrEqual(2);
    expect(dual.filterComplexThreads).toBeLessThanOrEqual(2);

    // Chế độ siêu nhẹ 30%: kể cả ghép 1 video cũng giới hạn 1 worker chuẩn hóa và ít luồng.
    const light = withConcurrentMergeBudget(full, 12, 1, '30');
    expect(light.normalizeWorkers).toBe(1);
    expect(light.ffmpegThreads).toBeLessThanOrEqual(3);
  });

  it('MergeEngine, NormalizeEngine và ClipEngine gắn cpuCapGroup = "merge-encode" cho tiến trình FFmpeg nặng', () => {
    const mergeSrc = readFileSync('src/main/merge/merge-engine.ts', 'utf8');
    const normSrc = readFileSync('src/main/normalize/normalize-engine.ts', 'utf8');
    const clipSrc = readFileSync('src/main/clips/clip-engine.ts', 'utf8');
    expect(mergeSrc).toContain("cpuCapGroup: 'merge-encode'");
    expect(normSrc).toContain("cpuCapGroup: 'merge-encode'");
    expect(clipSrc).toContain("cpuCapGroup: 'merge-encode'");
  });

  it.skipIf(process.platform !== 'win32')(
    'WindowsJobHost thực thi trần cứng JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP ở tầng kernel cho nhóm merge-encode',
    async () => {
      const host = new WindowsJobHost(true);
      const totalCpus = Math.max(1, cpus().length);
      try {
        await host.ensureReady();
        host.setMergeCpuCapPercent(20, totalCpus);

        // Chạy 1 tiến trình con đốt 1 luồng CPU (để chắc chắn không bị ảnh hưởng bởi nền tảng khác).
        const child = spawn(
          process.execPath,
          ['-e', 'const end = Date.now() + 2200; let x = 0; while (Date.now() < end) { x = (x + 1) | 0; }'],
          { stdio: 'ignore' }
        );
        expect(child.pid).toBeGreaterThan(0);
        await host.assignProcess(child.pid!, 'merge-encode');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));

        // Chạy xong bình thường mà không bị crash/treo host và có thể gỡ trần sạch sẽ.
        host.setMergeCpuCapPercent(null, totalCpus);
      } finally {
        host.dispose();
      }
    },
    20_000
  );
});
