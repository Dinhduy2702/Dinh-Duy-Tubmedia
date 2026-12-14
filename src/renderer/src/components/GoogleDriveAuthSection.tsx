import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, Copy, FileKey2, ShieldCheck, Trash2, Upload } from 'lucide-react';
import type { GoogleDriveAuthStatus, GoogleDriveConnectionCheck } from '@shared/types/domain';
import { InfoDisclosure } from './InfoDisclosure';
import { Notice } from './ui/Notice';
import { showNotice } from '../utils/notify';
import { useAppStore } from '../stores/app-store';

export function GoogleDriveAuthSection(): React.JSX.Element {
  const setError = useAppStore((s) => s.setError);
  const [status, setStatus] = useState<GoogleDriveAuthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [checkResult, setCheckResult] = useState<GoogleDriveConnectionCheck | null>(null);

  useEffect(() => {
    let active = true;
    void window.desktop.googleDrive
      .status()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const chooseJsonFile = async (): Promise<void> => {
    try {
      const selected = await window.desktop.dialogs.chooseJsonFile();
      if (!selected) return;
      setBusy(true);
      setCheckResult(null);
      const saved = await window.desktop.googleDrive.saveFile(selected);
      setStatus(saved);
      setPasteOpen(false);
      setJsonText('');
      showNotice(
        'success',
        'Đã lưu khóa Google Drive',
        `Đã kết nối email dịch vụ ${saved.clientEmail}. Hãy chia sẻ thư mục Google Drive cho email này (quyền Người xem).`
      );
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };

  const savePastedJson = async (): Promise<void> => {
    const trimmed = jsonText.trim();
    if (!trimmed) {
      showNotice('warning', 'Chưa có nội dung JSON', 'Hãy dán toàn bộ nội dung tệp khóa Service Account (.json) vào ô trước khi lưu.');
      return;
    }
    try {
      setBusy(true);
      setCheckResult(null);
      const saved = await window.desktop.googleDrive.saveText(trimmed);
      setStatus(saved);
      setPasteOpen(false);
      setJsonText('');
      showNotice(
        'success',
        'Đã lưu khóa Google Drive',
        `Đã kết nối email dịch vụ ${saved.clientEmail}.`
      );
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };

  const runTest = async (): Promise<void> => {
    try {
      setBusy(true);
      const result = await window.desktop.googleDrive.test();
      setCheckResult(result);
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };

  const clearKey = async (): Promise<void> => {
    try {
      setBusy(true);
      const next = await window.desktop.googleDrive.clear();
      setStatus(next);
      setCheckResult(null);
      showNotice('info', 'Đã xóa khóa Google Drive', 'Ứng dụng đã gỡ khóa Tài khoản dịch vụ khỏi máy.');
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  };

  const copyEmail = async (): Promise<void> => {
    if (!status?.clientEmail) return;
    try {
      await window.desktop.app.writeClipboard(status.clientEmail);
      showNotice('success', 'Đã sao chép email dịch vụ', `Dán ${status.clientEmail} vào mục Chia sẻ trên Google Drive với quyền Người xem.`);
    } catch (error) {
      setError(error);
    }
  };

  const configured = status?.configured === true;

  return (
    <div className="mt-7" data-testid="google-drive-auth-section">
      <h3 className="mb-3 font-black">Google Drive (tải tệp riêng tư)</h3>
      <InfoDisclosure
        icon={configured ? ShieldCheck : FileKey2}
        title={configured ? `Đang kết nối: ${status.clientEmail}` : 'Chưa nạp khóa Google Drive (tải tệp riêng tư)'}
        summary={
          configured
            ? `Dự án: ${status.projectId || 'không rõ'}${status.keyIdHint ? ` · Khóa ${status.keyIdHint}` : ''}${status.encrypted ? ' · Mã hóa Windows DPAPI' : ''}`
            : 'Nạp 1 tệp khóa Tài khoản dịch vụ (.json) để tải ổn định các video Google Drive không mở công khai, không bao giờ hết hạn cookies.'
        }
        status={configured ? 'ĐÃ KẾT NỐI' : 'CHƯA CẤU HÌNH'}
        tone={configured ? 'good' : 'neutral'}
        actions={
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => void chooseJsonFile()}>
              <Upload size={14} /> {configured ? 'Đổi tệp JSON' : 'Chọn tệp khóa JSON'}
            </button>
            <button className="btn btn-small" type="button" disabled={busy} onClick={() => setPasteOpen((prev) => !prev)}>
              {pasteOpen ? 'Đóng ô dán' : 'Dán nội dung JSON'}
            </button>
            {configured && (
              <>
                <button className="btn btn-small" type="button" disabled={busy} onClick={() => void copyEmail()}>
                  <Copy size={14} /> Chép email chia sẻ
                </button>
                <button className="btn btn-small" type="button" disabled={busy} onClick={() => void runTest()}>
                  <CheckCircle2 size={14} /> Kiểm tra kết nối
                </button>
                <button className="btn btn-small" type="button" disabled={busy} onClick={() => void clearKey()}>
                  <Trash2 size={14} /> Xóa khóa
                </button>
              </>
            )}
          </div>
        }
      >
        <p className="settings-detail-copy">
          Khi tải link Google Drive, Tubmedia ưu tiên tải trực tiếp tệp gốc qua Google Drive API bằng khóa này (có nối tiếp tải dở, không dính lỗi 403 hay màn hình quét virus). Nếu gặp link công khai chưa chia sẻ cho email dịch vụ, app tự động chuyển sang cách tải công khai bình thường.
        </p>
      </InfoDisclosure>

      {pasteOpen && (
        <div className="mt-3 rounded-xl border p-3" style={{ borderColor: 'var(--border)', background: 'var(--panel2)' }}>
          <label className="block">
            <span className="label">Dán toàn bộ nội dung tệp khóa Service Account (.json)</span>
            <textarea
              className="input mt-1 w-full font-mono text-xs"
              rows={6}
              value={jsonText}
              onChange={(event) => setJsonText(event.target.value)}
              placeholder='{"type": "service_account", "project_id": "...", "private_key": "...", "client_email": "..."}'
            />
          </label>
          <div className="mt-2 flex justify-end gap-2">
            <button className="btn btn-small" type="button" disabled={busy} onClick={() => { setPasteOpen(false); setJsonText(''); }}>
              Hủy
            </button>
            <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => void savePastedJson()}>
              Lưu khóa Google Drive
            </button>
          </div>
        </div>
      )}

      {checkResult && (
        <Notice
          className="mt-3"
          tone={checkResult.ok ? 'success' : 'error'}
          title={checkResult.ok ? 'Kết nối Google Drive API thành công' : 'Chưa kết nối được Google Drive API'}
        >
          <p>{checkResult.message}</p>
        </Notice>
      )}

      <details className="settings-inline-note mt-3">
        <summary>
          Cách tạo 1 khóa Google Drive miễn phí dùng chung cho cả đội (5 bước, làm 1 lần)
          <ChevronDown size={15} />
        </summary>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm">
          <li>Vào <b>console.cloud.google.com</b>, tạo 1 dự án mới (vd. <i>Tubmedia-Drive</i>).</li>
          <li>Vào <b>APIs &amp; Services › Library</b>, tìm <b>Google Drive API</b> rồi bấm <b>Enable</b>.</li>
          <li>Vào <b>IAM &amp; Admin › Service Accounts › Create Service Account</b>, đặt tên (vd. <i>tubmedia-tai</i>) rồi bấm <b>Done</b>.</li>
          <li>Mở tài khoản vừa tạo › tab <b>Keys › Add Key › Create new key › JSON</b> để tải tệp khóa <code>.json</code> về máy (có thể tạo tối đa 10 tệp khóa riêng trên cùng 1 tài khoản cho từng máy edit).</li>
          <li>Sao chép địa chỉ email dịch vụ (đuôi <code>@....iam.gserviceaccount.com</code>), mở thư mục gốc trên Google Drive › <b>Chia sẻ</b> cho email đó quyền <b>Người xem (Viewer)</b>, rồi nạp tệp <code>.json</code> vào nút ở trên.</li>
        </ol>
      </details>
    </div>
  );
}
