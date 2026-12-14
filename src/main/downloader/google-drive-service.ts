import { createPrivateKey, createSign, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { GoogleDriveAuthStatus, GoogleDriveConnectionCheck } from '@shared/types/domain.js';
import { InvalidInputError } from '@shared/errors/app-errors.js';
import { ensureDirectory } from '../files/ensure-directory.js';

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const METADATA_TIMEOUT_MS = 25_000;

export interface DriveKeyCipher {
  available(): boolean;
  encrypt(plainText: string): string;
  decrypt(cipherText: string): string;
}

export interface ParsedServiceAccount {
  clientEmail: string;
  projectId: string;
  privateKeyId: string;
  privateKey: string;
  tokenUri: string;
}

interface StoredServiceAccountRecord {
  version: 1;
  clientEmail: string;
  projectId: string;
  privateKeyId: string;
  tokenUri: string;
  encrypted: boolean;
  encryptedPrivateKey?: string;
  plainPrivateKey?: string;
  updatedAt: string;
}

export interface GoogleDriveDownloadProgress {
  percent: number;
  downloadedBytes: number;
  totalBytes: number | null;
  speed: string | null;
  etaSeconds: number | null;
  displayName: string;
}

export interface GoogleDriveDownloadRequest {
  fileId: string;
  partPath: string;
  signal: AbortSignal;
  onProgress?: (progress: GoogleDriveDownloadProgress) => void;
}

export type GoogleDriveDownloadOutcome =
  | {
      kind: 'downloaded';
      partPath: string;
      fileName: string;
      mimeType: string;
      totalBytes: number;
    }
  | {
      kind: 'fallback';
      httpStatus: number | null;
      reason: string;
      clientEmail: string;
    };

export interface GoogleDriveServiceOptions {
  cipher?: DriveKeyCipher;
  apiBaseUrl?: string;
  tokenEndpointOverride?: string;
}

function noopCipher(): DriveKeyCipher {
  return {
    available: () => false,
    encrypt: (plainText: string) => plainText,
    decrypt: (cipherText: string) => cipherText
  };
}

function isAllowedGoogleTokenUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'oauth2.googleapis.com' || host === 'accounts.google.com' || host.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

function keyIdHintOf(keyId: string): string {
  const trimmed = keyId.trim();
  if (!trimmed) return '';
  return trimmed.length <= 6 ? trimmed : `${trimmed.slice(0, 6)}…`;
}

function formatBytesPerSecond(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MiB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KiB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function parseGoogleDriveServiceAccountJson(rawText: string): ParsedServiceAccount {
  const trimmed = rawText.trim().replace(/^\uFEFF/, '');
  if (!trimmed) {
    throw new InvalidInputError('Nội dung tệp khóa Google Drive đang trống.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new InvalidInputError(
      'Tệp không phải định dạng JSON hợp lệ. Hãy chọn đúng tệp khóa .json tải từ Google Cloud Console (Service Account).'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidInputError('Tệp JSON khóa Google Drive không đúng cấu trúc.');
  }
  const obj = parsed as Record<string, unknown>;
  if ('installed' in obj || 'web' in obj) {
    throw new InvalidInputError(
      'Đây là tệp khóa OAuth ứng dụng, không phải khóa Tài khoản dịch vụ (Service Account). Hãy tạo khóa trong mục IAM & Admin › Service Accounts › Keys.'
    );
  }
  if (obj.type !== 'service_account') {
    throw new InvalidInputError(
      'Tệp JSON phải có "type": "service_account" (khóa Tài khoản dịch vụ Google). Hãy kiểm tra lại tệp bạn vừa chọn.'
    );
  }
  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
  if (!clientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
    throw new InvalidInputError('Tệp khóa thiếu địa chỉ client_email hợp lệ.');
  }
  const privateKey = typeof obj.private_key === 'string' ? obj.private_key.replace(/\\n/g, '\n').trim() : '';
  if (!privateKey || !privateKey.includes('BEGIN') || !privateKey.includes('PRIVATE KEY')) {
    throw new InvalidInputError('Tệp khóa thiếu trường private_key hợp lệ.');
  }
  try {
    createPrivateKey(privateKey);
  } catch {
    throw new InvalidInputError('Khóa riêng tư (private_key) trong tệp JSON bị hỏng hoặc không đúng định dạng PEM.');
  }
  const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
  const privateKeyId = typeof obj.private_key_id === 'string' ? obj.private_key_id.trim() : '';
  const tokenUri = typeof obj.token_uri === 'string' && obj.token_uri.trim() ? obj.token_uri.trim() : DEFAULT_TOKEN_URI;
  if (!isAllowedGoogleTokenUri(tokenUri)) {
    throw new InvalidInputError('Trường token_uri trong tệp khóa không trỏ tới máy chủ xác thực Google HTTPS hợp lệ.');
  }
  return { clientEmail, projectId, privateKeyId, privateKey, tokenUri };
}

function buildSignedJwt(account: ParsedServiceAccount, audience: string, nowSec: number): string {
  const header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT' };
  if (account.privateKeyId) header.kid = account.privateKeyId;
  const payload = {
    iss: account.clientEmail,
    scope: DRIVE_READONLY_SCOPE,
    aud: audience,
    iat: nowSec,
    exp: nowSec + 3600
  };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(account.privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

export class GoogleDriveService {
  private readonly storePath: string;
  private readonly cipher: DriveKeyCipher;
  private readonly apiBaseUrl: string;
  private readonly tokenEndpointOverride: string | null;
  private cachedRecord: StoredServiceAccountRecord | null = null;
  private cachedToken: { accessToken: string; expiresAt: number } | null = null;

  public constructor(userData: string, options: GoogleDriveServiceOptions = {}) {
    this.storePath = join(userData, 'security', 'google-drive-sa.json');
    this.cipher = options.cipher ?? noopCipher();
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_DRIVE_API_BASE).replace(/\/+$/, '');
    this.tokenEndpointOverride = options.tokenEndpointOverride ?? null;
    this.cachedRecord = this.loadRecordSync();
  }

  private loadRecordSync(): StoredServiceAccountRecord | null {
    if (!existsSync(this.storePath)) return null;
    try {
      const raw = readFileSync(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredServiceAccountRecord>;
      if (parsed.version !== 1 || typeof parsed.clientEmail !== 'string' || !parsed.clientEmail) return null;
      return {
        version: 1,
        clientEmail: parsed.clientEmail,
        projectId: typeof parsed.projectId === 'string' ? parsed.projectId : '',
        privateKeyId: typeof parsed.privateKeyId === 'string' ? parsed.privateKeyId : '',
        tokenUri: typeof parsed.tokenUri === 'string' && parsed.tokenUri ? parsed.tokenUri : DEFAULT_TOKEN_URI,
        encrypted: parsed.encrypted === true,
        ...(typeof parsed.encryptedPrivateKey === 'string' ? { encryptedPrivateKey: parsed.encryptedPrivateKey } : {}),
        ...(typeof parsed.plainPrivateKey === 'string' ? { plainPrivateKey: parsed.plainPrivateKey } : {}),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
      };
    } catch {
      return null;
    }
  }

  public isConfigured(): boolean {
    return this.cachedRecord !== null;
  }

  public status(): GoogleDriveAuthStatus {
    const rec = this.cachedRecord;
    if (!rec) {
      return {
        configured: false,
        clientEmail: '',
        projectId: '',
        keyIdHint: '',
        encrypted: false,
        updatedAt: null
      };
    }
    return {
      configured: true,
      clientEmail: rec.clientEmail,
      projectId: rec.projectId,
      keyIdHint: keyIdHintOf(rec.privateKeyId),
      encrypted: rec.encrypted,
      updatedAt: rec.updatedAt
    };
  }

  public async saveJsonFile(filePath: string): Promise<GoogleDriveAuthStatus> {
    const text = await readFile(filePath, 'utf8');
    return this.saveJsonText(text);
  }

  public async saveJsonText(rawJson: string): Promise<GoogleDriveAuthStatus> {
    const parsed = parseGoogleDriveServiceAccountJson(rawJson);
    const canEncrypt = this.cipher.available();
    const record: StoredServiceAccountRecord = {
      version: 1,
      clientEmail: parsed.clientEmail,
      projectId: parsed.projectId,
      privateKeyId: parsed.privateKeyId,
      tokenUri: parsed.tokenUri,
      encrypted: canEncrypt,
      ...(canEncrypt
        ? { encryptedPrivateKey: this.cipher.encrypt(parsed.privateKey) }
        : { plainPrivateKey: parsed.privateKey }),
      updatedAt: new Date().toISOString()
    };

    await ensureDirectory(dirname(this.storePath));
    const temporary = `${this.storePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      await rename(temporary, this.storePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }

    this.cachedRecord = record;
    this.cachedToken = null;
    return this.status();
  }

  public async clear(): Promise<GoogleDriveAuthStatus> {
    await rm(this.storePath, { force: true }).catch(() => undefined);
    this.cachedRecord = null;
    this.cachedToken = null;
    return this.status();
  }

  private resolveCredentials(): ParsedServiceAccount {
    const rec = this.cachedRecord;
    if (!rec) {
      throw new InvalidInputError('Chưa nạp tệp khóa Google Drive Service Account.');
    }
    let privateKey = '';
    if (rec.encrypted && rec.encryptedPrivateKey) {
      if (!this.cipher.available()) {
        throw new Error('Không thể giải mã khóa Google Drive trên máy này. Hãy nạp lại tệp khóa JSON.');
      }
      privateKey = this.cipher.decrypt(rec.encryptedPrivateKey);
    } else if (rec.plainPrivateKey) {
      privateKey = rec.plainPrivateKey;
    }
    if (!privateKey) {
      throw new Error('Tệp khóa Google Drive lưu trên máy bị thiếu dữ liệu. Hãy nạp lại tệp khóa JSON.');
    }
    return {
      clientEmail: rec.clientEmail,
      projectId: rec.projectId,
      privateKeyId: rec.privateKeyId,
      privateKey,
      tokenUri: rec.tokenUri
    };
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) {
      return this.cachedToken.accessToken;
    }
    const account = this.resolveCredentials();
    const tokenEndpoint = this.tokenEndpointOverride ?? account.tokenUri;
    const jwt = buildSignedJwt(account, account.tokenUri, Math.floor(now / 1000));
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
    const onOuterAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const response = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: controller.signal
      });
      const text = await response.text();
      if (!response.ok) {
        let detail = '';
        try {
          const parsed = JSON.parse(text) as { error_description?: string; error?: string };
          detail = parsed.error_description || parsed.error || '';
        } catch {
          detail = text.slice(0, 180);
        }
        throw new Error(
          `Không thể xác thực khóa Google Drive (HTTP ${response.status})${detail ? `: ${detail}` : ''}. Kiểm tra lại tệp khóa JSON và đồng hồ hệ thống.`
        );
      }
      const data = JSON.parse(text) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new Error('Google không trả về access_token hợp lệ.');
      }
      const ttlSeconds = typeof data.expires_in === 'number' && data.expires_in > 60 ? data.expires_in : 3600;
      this.cachedToken = {
        accessToken: data.access_token,
        expiresAt: Date.now() + ttlSeconds * 1000
      };
      return data.access_token;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  public async testConnection(): Promise<GoogleDriveConnectionCheck> {
    const current = this.status();
    if (!current.configured) {
      return { ok: false, clientEmail: '', message: 'Chưa nạp tệp khóa Google Drive.' };
    }
    try {
      const token = await this.getAccessToken();
      const response = await fetch(`${this.apiBaseUrl}/about?fields=user(emailAddress)`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(METADATA_TIMEOUT_MS)
      });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        if (response.status === 403 && /has not been used|is disabled|accessNotConfigured/i.test(body)) {
          return {
            ok: false,
            clientEmail: current.clientEmail,
            message:
              'Khóa hợp lệ nhưng dự án Google Cloud chưa bật Google Drive API. Vào APIs & Services › Library › tìm "Google Drive API" rồi bấm Enable.'
          };
        }
        return {
          ok: false,
          clientEmail: current.clientEmail,
          message: `Google Drive API trả về lỗi HTTP ${response.status}. Hãy kiểm tra lại khóa và quyền bật Google Drive API.`
        };
      }
      return {
        ok: true,
        clientEmail: current.clientEmail,
        message: `Kết nối Google Drive API thành công (${current.clientEmail}). Chỉ cần chia sẻ thư mục/tệp Drive cho email này với quyền Người xem là tải được.`
      };
    } catch (error) {
      return {
        ok: false,
        clientEmail: current.clientEmail,
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  public async downloadFile(request: GoogleDriveDownloadRequest): Promise<GoogleDriveDownloadOutcome> {
    const clientEmail = this.cachedRecord?.clientEmail ?? '';
    if (!this.cachedRecord) {
      return { kind: 'fallback', httpStatus: null, reason: 'Chưa cấu hình khóa Google Drive.', clientEmail: '' };
    }

    let token: string;
    try {
      token = await this.getAccessToken(request.signal);
    } catch (error) {
      if (request.signal.aborted) throw error;
      return {
        kind: 'fallback',
        httpStatus: null,
        reason: error instanceof Error ? error.message : String(error),
        clientEmail
      };
    }

    const encodedId = encodeURIComponent(request.fileId);
    const metaUrl = `${this.apiBaseUrl}/files/${encodedId}?fields=id,name,mimeType,size,trashed&supportsAllDrives=true`;
    const metaResp = await fetch(metaUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: request.signal
    });

    if (!metaResp.ok) {
      const bodyText = await metaResp.text().catch(() => '');
      return {
        kind: 'fallback',
        httpStatus: metaResp.status,
        reason:
          metaResp.status === 404 || metaResp.status === 403
            ? `Email dịch vụ ${clientEmail} chưa được chia sẻ quyền xem tệp này (HTTP ${metaResp.status}).`
            : `Google Drive API báo HTTP ${metaResp.status}: ${bodyText.slice(0, 160)}`,
        clientEmail
      };
    }

    const meta = (await metaResp.json()) as {
      id?: string;
      name?: string;
      mimeType?: string;
      size?: string;
      trashed?: boolean;
    };
    if (meta.trashed) {
      return {
        kind: 'fallback',
        httpStatus: 404,
        reason: 'Tệp Google Drive đang nằm trong thùng rác.',
        clientEmail
      };
    }
    const mimeType = meta.mimeType ?? 'application/octet-stream';
    if (mimeType.startsWith('application/vnd.google-apps.')) {
      return {
        kind: 'fallback',
        httpStatus: 400,
        reason: `Liên kết này là tài liệu/thư mục Google (${mimeType}), không phải tệp video.`,
        clientEmail
      };
    }

    const fileName = (meta.name ?? `${request.fileId}.mp4`).trim() || `${request.fileId}.mp4`;
    const expectedTotalBytes = meta.size && /^\d+$/.test(meta.size) ? Number(meta.size) : null;

    await ensureDirectory(dirname(request.partPath));
    let existingBytes = 0;
    try {
      const partStat = await stat(request.partPath);
      if (partStat.isFile() && partStat.size > 0) {
        if (expectedTotalBytes !== null && partStat.size === expectedTotalBytes) {
          request.onProgress?.({
            percent: 100,
            downloadedBytes: partStat.size,
            totalBytes: expectedTotalBytes,
            speed: null,
            etaSeconds: 0,
            displayName: fileName
          });
          return {
            kind: 'downloaded',
            partPath: request.partPath,
            fileName,
            mimeType,
            totalBytes: partStat.size
          };
        }
        if (expectedTotalBytes === null || partStat.size < expectedTotalBytes) {
          existingBytes = partStat.size;
        }
      }
    } catch {
      existingBytes = 0;
    }

    const mediaUrl = `${this.apiBaseUrl}/files/${encodedId}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (existingBytes > 0) {
      headers.range = `bytes=${existingBytes}-`;
    }

    const mediaResp = await fetch(mediaUrl, { headers, signal: request.signal });
    if (!mediaResp.ok || !mediaResp.body) {
      const bodyText = await mediaResp.text().catch(() => '');
      return {
        kind: 'fallback',
        httpStatus: mediaResp.status,
        reason: `Không tải được nội dung từ Google Drive API (HTTP ${mediaResp.status}): ${bodyText.slice(0, 160)}`,
        clientEmail
      };
    }

    const isResume = mediaResp.status === 206 && existingBytes > 0;
    const startOffset = isResume ? existingBytes : 0;
    const contentLengthHeader = mediaResp.headers.get('content-length');
    const contentLength = contentLengthHeader && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : null;
    const totalBytes = expectedTotalBytes ?? (contentLength !== null ? startOffset + contentLength : null);

    let downloadedBytes = startOffset;
    const startedAt = Date.now();
    let lastEmitAt = 0;
    const writer = createWriteStream(request.partPath, { flags: isResume ? 'a' : 'w' });
    const reader = (mediaResp.body as unknown as WebReadableStream<Uint8Array>).getReader();

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (request.signal.aborted) {
          throw new Error('Đã hủy tải Google Drive.');
        }
        if (value && value.byteLength > 0) {
          const ok = writer.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!ok) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = (): void => {
                writer.off('error', onErr);
                resolve();
              };
              const onErr = (err: Error): void => {
                writer.off('drain', onDrain);
                reject(err);
              };
              writer.once('drain', onDrain);
              writer.once('error', onErr);
            });
          }
          downloadedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastEmitAt >= 200) {
            lastEmitAt = now;
            const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
            const sessionBytes = Math.max(0, downloadedBytes - startOffset);
            const bytesPerSec = sessionBytes / elapsedSec;
            const percent =
              totalBytes && totalBytes > 0 ? Math.min(99.5, (downloadedBytes / totalBytes) * 100) : 0;
            const etaSeconds =
              totalBytes && totalBytes > downloadedBytes && bytesPerSec > 0
                ? Math.ceil((totalBytes - downloadedBytes) / bytesPerSec)
                : null;
            request.onProgress?.({
              percent,
              downloadedBytes,
              totalBytes,
              speed: formatBytesPerSecond(bytesPerSec),
              etaSeconds,
              displayName: fileName
            });
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        writer.once('error', reject);
        writer.end(() => resolve());
      });
    } catch (error) {
      writer.destroy();
      await reader.cancel().catch(() => undefined);
      throw error;
    }

    if (expectedTotalBytes !== null && downloadedBytes !== expectedTotalBytes) {
      return {
        kind: 'fallback',
        httpStatus: null,
        reason: `Dung lượng tải từ Google Drive API chưa khớp (${downloadedBytes}/${expectedTotalBytes} byte).`,
        clientEmail
      };
    }

    request.onProgress?.({
      percent: 100,
      downloadedBytes,
      totalBytes: downloadedBytes,
      speed: null,
      etaSeconds: 0,
      displayName: fileName
    });

    return {
      kind: 'downloaded',
      partPath: request.partPath,
      fileName,
      mimeType,
      totalBytes: downloadedBytes
    };
  }
}
