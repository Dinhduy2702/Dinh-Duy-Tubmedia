import { describe, expect, it } from 'vitest';
import { downloadPacingArgs } from '../../src/shared/utils/download-pacing.js';

describe('giãn nhịp tải lô lớn 25-45 video cho máy edit (BUG #3)', () => {
  it('lô lớn >= 15 video YouTube dù chạy 1 luồng vẫn tự bật giãn nhịp lô lớn', () => {
    expect(
      downloadPacingArgs('youtube', {
        samePlatformActive: 1,
        rateLimitStrikes: 0,
        samePlatformQueued: 25,
        recentPlatformCompletions: 0
      })
    ).toEqual(['--sleep-requests', '1.5', '--sleep-interval', '2', '--max-sleep-interval', '5']);
  });

  it('sau khi tải liên tiếp >= 40 video YouTube trong cửa sổ gần đây thì tự nâng giãn nhịp bảo vệ IP', () => {
    expect(
      downloadPacingArgs('youtube', {
        samePlatformActive: 1,
        rateLimitStrikes: 0,
        samePlatformQueued: 10,
        recentPlatformCompletions: 45
      })
    ).toEqual(['--sleep-requests', '2', '--sleep-interval', '2', '--max-sleep-interval', '6']);
  });

  it('đã dính 429 thì vẫn giữ nhịp nặng nhất; link trực tiếp vẫn không bị giãn nhịp', () => {
    expect(
      downloadPacingArgs('youtube', {
        samePlatformActive: 2,
        rateLimitStrikes: 1,
        samePlatformQueued: 30,
        recentPlatformCompletions: 50
      })
    ).toEqual(['--sleep-requests', '2', '--sleep-interval', '3', '--max-sleep-interval', '8']);

    expect(
      downloadPacingArgs('cdn.example.com', {
        samePlatformActive: 4,
        rateLimitStrikes: 0,
        samePlatformQueued: 40,
        recentPlatformCompletions: 60
      })
    ).toEqual([]);
  });
});
