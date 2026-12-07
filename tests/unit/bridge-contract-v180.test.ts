import { describe, expect, it } from 'vitest';
import {
  BRIDGE_DEFAULT_ALLOWED_OUTPUT_ROOT,
  BRIDGE_DEFAULT_DIR,
  BRIDGE_REQUEST_SCHEMA,
  BRIDGE_RESULT_SCHEMA,
  applyBridgeJobSettings
} from '../../src/shared/bridge/bridge-contract.js';
import {
  parseAndValidateBridgeRequest,
  resolveBridgePaths
} from '../../src/main/automation/bridge-inbox-service.js';
import { defaultAppSettings } from '../../src/main/settings/defaults.js';

describe('TubMedia Bridge contract & security validation (tubmedia_bridge.v1)', () => {
  it('dùng mặc định E:\\dinhduy\\_tubmedia_bridge và hỗ trợ TUBMEDIA_BRIDGE_DIR cho sandbox', () => {
    const prod = resolveBridgePaths({});
    expect(prod.bridgeDir).toBe(BRIDGE_DEFAULT_DIR);
    expect(prod.allowedOutputRoot).toBe(BRIDGE_DEFAULT_ALLOWED_OUTPUT_ROOT);
    expect(prod.explicitlyConfigured).toBe(false);
    expect(prod.inboxDir.endsWith('inbox')).toBe(true);
    expect(prod.processingDir.endsWith('processing')).toBe(true);
    expect(prod.outboxDir.endsWith('outbox')).toBe(true);
    expect(prod.failedDir.endsWith('failed')).toBe(true);

    const sandbox = resolveBridgePaths({
      TUBMEDIA_BRIDGE_DIR: 'C:\\Temp\\sandbox\\_tubmedia_bridge'
    });
    expect(sandbox.bridgeDir).toBe('C:\\Temp\\sandbox\\_tubmedia_bridge');
    expect(sandbox.allowedOutputRoot).toBe('C:\\Temp\\sandbox');
    expect(sandbox.explicitlyConfigured).toBe(true);
  });

  it('chấp nhận payload tubmedia_bridge.v1 hợp lệ trong E:\\dinhduy\\', () => {
    const raw = JSON.stringify({
      schema: BRIDGE_REQUEST_SCHEMA,
      job_id: 'FarmMachina_Tap03',
      created_at: '2026-12-07 15:00:00',
      requester: 'AGY2',
      output_dir: 'E:\\dinhduy\\AGY2_TAP03\\video_youtube_tubmedia',
      min_height: 1080,
      preferred_container: 'mp4',
      audio_mode: 'best',
      urls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ']
    });
    const parsed = parseAndValidateBridgeRequest(raw, {
      fallbackJobId: 'FarmMachina_Tap03',
      paths: resolveBridgePaths({})
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.request.job_id).toBe('FarmMachina_Tap03');
      expect(parsed.request.min_height).toBe(1080);
      expect(parsed.cleanUrls).toEqual(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
      expect(BRIDGE_RESULT_SCHEMA).toBe('tubmedia_bridge_result.v1');
    }
  });

  it('chặn path traversal và output_dir nằm ngoài E:\\dinhduy\\ (hoặc sandbox) và chặn ghi vào chính _tubmedia_bridge', () => {
    const paths = resolveBridgePaths({});
    const badDirs = [
      'C:\\Users\\Hi\\Desktop\\evil',
      'D:\\outside\\video',
      'E:\\dinhduy',
      'E:\\dinhduy\\..\\..\\Windows\\System32',
      'E:\\dinhduy\\AGY2\\..\\..\\other',
      '\\\\?\\C:\\Users\\Hi\\evil',
      'relative\\folder',
      'E:\\dinhduy\\_tubmedia_bridge\\outbox'
    ];
    for (const output_dir of badDirs) {
      const parsed = parseAndValidateBridgeRequest(
        JSON.stringify({
          schema: BRIDGE_REQUEST_SCHEMA,
          job_id: 'bad_dir_test',
          requester: 'AGY2',
          output_dir,
          urls: ['https://youtu.be/dQw4w9WgXcQ']
        }),
        { fallbackJobId: 'bad_dir_test', paths }
      );
      expect(parsed.ok, output_dir).toBe(false);
    }
  });

  it('từ chối URL không phải http(s)://, tham số dòng lệnh và job_id chứa ký tự đường dẫn', () => {
    const paths = resolveBridgePaths({
      TUBMEDIA_BRIDGE_DIR: 'C:\\Temp\\sandbox\\_tubmedia_bridge'
    });
    for (const badUrl of [
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      '--exec=calc.exe',
      'ftp://example.com/a.mp4',
      'https://youtube.com/watch?v=1\n--postprocessor-args'
    ]) {
      const res = parseAndValidateBridgeRequest(
        JSON.stringify({
          schema: BRIDGE_REQUEST_SCHEMA,
          job_id: 'bad_url_test',
          output_dir: 'C:\\Temp\\sandbox\\out',
          urls: [badUrl]
        }),
        { fallbackJobId: 'bad_url_test', paths }
      );
      expect(res.ok, badUrl).toBe(false);
    }

    const badJobId = parseAndValidateBridgeRequest(
      JSON.stringify({
        schema: BRIDGE_REQUEST_SCHEMA,
        job_id: '..\\..\\evil',
        output_dir: 'C:\\Temp\\sandbox\\out',
        urls: ['https://youtu.be/dQw4w9WgXcQ']
      }),
      { fallbackJobId: 'fallback_name', paths }
    );
    expect(badJobId.ok).toBe(false);
    if (!badJobId.ok) {
      expect(badJobId.safeJobId).toBe('fallback_name');
    }
  });

  it('applyBridgeJobSettings tách độc lập khỏi chế độ CapCut / minFps / codec cá nhân mà không sửa global settings', () => {
    const customUserSettings = {
      ...defaultAppSettings,
      downloadCompatibilityMode: 'capcut_sdr_1080p' as const,
      downloadEditCopyMode: 'capcut_sdr_1080p' as const,
      downloadMaxHeight: 720,
      downloadMinFps: 60,
      downloadCodecPreference: 'hevc' as const,
      downloadAllowBelowMinimum: true
    };
    const overridden = applyBridgeJobSettings(customUserSettings, 'download-only', {
      bridgeJob: true,
      bridgeMinHeight: 1080,
      bridgePreferredContainer: 'mp4'
    });
    expect(overridden.downloadCompatibilityMode).toBe('source');
    expect(overridden.downloadEditCopyMode).toBe('off');
    expect(overridden.downloadMinHeight).toBe(1080);
    expect(overridden.downloadMaxHeight).toBe(0);
    expect(overridden.downloadMinFps).toBe(0);
    expect(overridden.downloadCodecPreference).toBe('auto');
    expect(overridden.downloadContainerPreference).toBe('mp4');
    expect(overridden.downloadAllowBelowMinimum).toBe(false);
    expect(customUserSettings.downloadCompatibilityMode).toBe('capcut_sdr_1080p');

    const anyHeight = applyBridgeJobSettings(customUserSettings, 'download-only', {
      bridgeJob: true,
      bridgeMinHeight: 0,
      bridgePreferredContainer: 'mkv'
    });
    expect(anyHeight.downloadMinHeight).toBe(0);
    expect(anyHeight.downloadAllowBelowMinimum).toBe(true);
    expect(anyHeight.downloadContainerPreference).toBe('mkv');

    const untouched = applyBridgeJobSettings(customUserSettings, 'download-only', {});
    expect(untouched).toBe(customUserSettings);
  });
});
