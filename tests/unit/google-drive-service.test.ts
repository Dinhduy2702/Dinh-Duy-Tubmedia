import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactSecretText, redactSecrets } from '../../src/shared/utils/secret-redaction.js';
import {
  GoogleDriveService,
  parseGoogleDriveServiceAccountJson,
  type DriveKeyCipher
} from '../../src/main/downloader/google-drive-service.js';

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeServiceAccountJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: 'tubmedia-team-demo',
    private_key_id: 'abcdef1234567890',
    private_key: TEST_PRIVATE_KEY,
    client_email: 'tubmedia-dl@tubmedia-team-demo.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...overrides
  });
}

function makeFakeCipher(): DriveKeyCipher {
  return {
    available: () => true,
    encrypt: (plain) => Buffer.from(`ENC:${plain}`, 'utf8').toString('base64'),
    decrypt: (encoded) => {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      if (!decoded.startsWith('ENC:')) throw new Error('Invalid cipher payload');
      return decoded.slice(4);
    }
  };
}

describe('secret redaction for Google Drive Service Account', () => {
  it('redacts private_key fields, PEM blocks and Bearer tokens', () => {
    const raw = `Authorization: Bearer ya29.secret_token_value\nBearer ya29.standalone_token\n${TEST_PRIVATE_KEY}`;
    const cleaned = redactSecretText(raw);
    expect(cleaned).not.toContain('ya29.secret_token_value');
    expect(cleaned).not.toContain('ya29.standalone_token');
    expect(cleaned).not.toContain('BEGIN PRIVATE KEY');
    expect(cleaned).toContain('Bearer [REDACTED]');
    expect(cleaned).toContain('[REDACTED_PRIVATE_KEY]');

    const obj = redactSecrets({
      client_email: 'bot@demo.iam.gserviceaccount.com',
      private_key: TEST_PRIVATE_KEY,
      accessToken: 'ya29.abc'
    }) as Record<string, unknown>;
    expect(obj.private_key).toBe('[REDACTED]');
    expect(obj.accessToken).toBe('[REDACTED]');
    expect(obj.client_email).toBe('bot@demo.iam.gserviceaccount.com');
  });
});

describe('parseGoogleDriveServiceAccountJson', () => {
  it('accepts valid Google Service Account JSON', () => {
    const parsed = parseGoogleDriveServiceAccountJson(makeServiceAccountJson());
    expect(parsed.clientEmail).toBe('tubmedia-dl@tubmedia-team-demo.iam.gserviceaccount.com');
    expect(parsed.projectId).toBe('tubmedia-team-demo');
    expect(parsed.privateKeyId).toBe('abcdef1234567890');
    expect(parsed.tokenUri).toBe('https://oauth2.googleapis.com/token');
  });

  it('rejects OAuth desktop client JSON with a clear Vietnamese message', () => {
    expect(() =>
      parseGoogleDriveServiceAccountJson(JSON.stringify({ installed: { client_id: 'abc.apps.googleusercontent.com' } }))
    ).toThrow(/Service Account|Tài khoản dịch vụ/i);
  });

  it('rejects non-Google token_uri to prevent SSRF', () => {
    expect(() =>
      parseGoogleDriveServiceAccountJson(makeServiceAccountJson({ token_uri: 'https://evil.example.com/token' }))
    ).toThrow(/token_uri|Google/i);
  });
});

describe('GoogleDriveService storage, JWT signing and Drive v3 API download', () => {
  it('encrypts private key on disk, verifies RS256 JWT signature, downloads with Range resume and handles 404 fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tubmedia-gdrive-'));
    tempDirs.push(dir);

    const payloadBytes = Buffer.from('FAKE_MP4_HEADER_' + '0123456789ABCDEF'.repeat(1024), 'utf8');
    let tokenRequests = 0;
    let receivedRangeHeader: string | undefined;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/token') {
        tokenRequests += 1;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const params = new URLSearchParams(body);
          const assertion = params.get('assertion') ?? '';
          const [headerB64, payloadB64, sigB64] = assertion.split('.');
          const verifier = createVerify('RSA-SHA256');
          verifier.update(`${headerB64}.${payloadB64}`);
          const validSig = verifier.verify(TEST_PUBLIC_KEY, Buffer.from(sigB64 ?? '', 'base64url'));
          if (!validSig) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'ya29.test_access_token', expires_in: 3600 }));
        });
        return;
      }

      if (req.headers.authorization !== 'Bearer ya29.test_access_token') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
        return;
      }

      if (url.pathname === '/drive/v3/about') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ user: { emailAddress: 'tubmedia-dl@tubmedia-team-demo.iam.gserviceaccount.com' } }));
        return;
      }

      if (url.pathname === '/drive/v3/files/PRIVATE_ID_1') {
        if (url.searchParams.get('alt') === 'media') {
          receivedRangeHeader = req.headers.range;
          const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
          const start = match ? Number(match[1]) : 0;
          const slice = payloadBytes.subarray(start);
          res.writeHead(start > 0 ? 206 : 200, {
            'content-type': 'video/mp4',
            'content-length': String(slice.length),
            ...(start > 0 ? { 'content-range': `bytes ${start}-${payloadBytes.length - 1}/${payloadBytes.length}` } : {})
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'PRIVATE_ID_1',
            name: 'Boar_Clip_01.mp4',
            mimeType: 'video/mp4',
            size: String(payloadBytes.length),
            trashed: false
          })
        );
        return;
      }

      if (url.pathname === '/drive/v3/files/NOT_SHARED_ID') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'File not found: NOT_SHARED_ID' } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const service = new GoogleDriveService(dir, {
        cipher: makeFakeCipher(),
        apiBaseUrl: `${baseUrl}/drive/v3`,
        tokenEndpointOverride: `${baseUrl}/token`
      });

      expect(service.isConfigured()).toBe(false);
      const savedStatus = await service.saveJsonText(makeServiceAccountJson());
      expect(savedStatus.configured).toBe(true);
      expect(savedStatus.clientEmail).toBe('tubmedia-dl@tubmedia-team-demo.iam.gserviceaccount.com');
      expect(savedStatus.encrypted).toBe(true);
      expect(savedStatus.keyIdHint).toBe('abcdef…');

      const rawStored = await readFile(join(dir, 'security', 'google-drive-sa.json'), 'utf8');
      expect(rawStored).not.toContain('BEGIN PRIVATE KEY');

      const check = await service.testConnection();
      expect(check.ok).toBe(true);
      expect(tokenRequests).toBe(1);

      // Tạo sẵn một tệp .part 128 byte để xác minh Range resume.
      const workDir = join(dir, 'work');
      const partPath = join(workDir, 'PRIVATE_ID_1.part');
      await writeFile(join(dir, 'dummy.txt'), 'ok');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(workDir, { recursive: true });
      await writeFile(partPath, payloadBytes.subarray(0, 128));

      const progressUpdates: number[] = [];
      const downloaded = await service.downloadFile({
        fileId: 'PRIVATE_ID_1',
        partPath,
        signal: new AbortController().signal,
        onProgress: (p) => progressUpdates.push(p.percent)
      });

      expect(downloaded.kind).toBe('downloaded');
      if (downloaded.kind === 'downloaded') {
        expect(downloaded.fileName).toBe('Boar_Clip_01.mp4');
        expect(downloaded.totalBytes).toBe(payloadBytes.length);
        expect(receivedRangeHeader).toBe('bytes=128-');
        const full = await readFile(partPath);
        expect(full.equals(payloadBytes)).toBe(true);
        expect(progressUpdates.at(-1)).toBe(100);
      }

      // Cache token: lần gọi thứ 2 không tạo thêm request /token.
      const notShared = await service.downloadFile({
        fileId: 'NOT_SHARED_ID',
        partPath: join(workDir, 'NOT_SHARED_ID.part'),
        signal: new AbortController().signal
      });
      expect(notShared.kind).toBe('fallback');
      if (notShared.kind === 'fallback') {
        expect(notShared.httpStatus).toBe(404);
      }
      expect(tokenRequests).toBe(1);

      const cleared = await service.clear();
      expect(cleared.configured).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
