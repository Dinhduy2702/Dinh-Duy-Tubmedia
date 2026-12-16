import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import {
  ChevronDown,
  Cpu,
  Download,
  Gauge,
  HardDrive,
  MonitorCog,
  LoaderCircle,
  RefreshCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  type LucideIcon
} from 'lucide-react';
import type { AppSettings, QualityProfile, ResourceProfile } from '@shared/types/domain';
import { planForListCount, recommendDownloadConcurrency, recommendedConcurrentFragments } from '@shared/utils/hardware-recommendation';
import { highestSourcePatch, light720Patch, reference1080Patch, type DownloadPresetPatch } from '@shared/utils/download-presets';
import {
  AUDIO_BITRATE_KBPS_SELECT_OPTIONS,
  CLIP_REMUX_WORKERS_OPTIONS,
  CPU_SOFT_LIMIT_PERCENT_OPTIONS,
  DISK_FREE_MIN_GB_OPTIONS,
  DOWNLOAD_ANALYZE_WORKERS_OPTIONS,
  FFMPEG_THREADS_OPTIONS,
  FILTER_THREADS_OPTIONS,
  FPS_SELECT_OPTIONS,
  GPU_JOBS_OPTIONS,
  HEIGHT_SELECT_OPTIONS,
  MEMORY_FREE_MIN_GB_OPTIONS,
  NORMALIZE_WORKERS_OPTIONS,
  PROGRESS_REFRESH_MS_SELECT_OPTIONS,
  QUALITY_CQ_OPTIONS,
  QUALITY_CRF_OPTIONS,
  QUALITY_CUSTOM_FPS_OPTIONS,
  QUALITY_MAX_HEIGHT_OPTIONS,
  QUALITY_MAX_WIDTH_OPTIONS,
  QUALITY_SAMPLE_RATE_OPTIONS,
  RATE_LIMIT_SELECT_OPTIONS,
  RETENTION_DAYS_SELECT_OPTIONS,
  VIDEO_BITRATE_KBPS_SELECT_OPTIONS,
  formatLegacyIntegerVi,
  withSavedSelectOption,
  type SelectOption
} from '@shared/utils/settings-select-options';
import { hasUnsavedSettingsChanges, mergeExternalSettingsUpdate } from '@shared/utils/settings-draft';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CookieManagerDialog } from '../components/CookieManagerDialog';
import { GoogleDriveAuthSection } from '../components/GoogleDriveAuthSection';
import { FolderField } from '../components/FolderField';
import { InfoDisclosure } from '../components/InfoDisclosure';
import { InfoHint } from '../components/InfoHint';
import { useAppStore } from '../stores/app-store';
import { createPersistentUiId, createUiEventId } from '../utils/ui-id';

const sections = ['Chung', 'Hiệu năng', 'Tải danh sách', 'Tải & Ghép', 'Lưu trữ', 'Kiểm tra', 'Cập nhật'] as const;
type Section = (typeof sections)[number];
type Patch = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function SettingsPage(): React.JSX.Element | null {
  const current = useAppStore((state) => state.settings);
  const hardware = useAppStore((state) => state.hardware);
  const resources = useAppStore((state) => state.resources);
  const qualities = useAppStore((state) => state.qualities);
  const setSettings = useAppStore((state) => state.setSettings);
  const setError = useAppStore((state) => state.setError);
  const setAttention = useAppStore((state) => state.setAttention);
  const setPage = useAppStore((state) => state.setPage);
  const pendingNavigationPage = useAppStore((state) => state.pendingNavigationPage);
  const setSettingsDirty = useAppStore((state) => state.setSettingsDirty);
  const cancelPendingNavigation = useAppStore((state) => state.cancelPendingNavigation);
  const [settings, setLocal] = useState<AppSettings | null>(current);
  const [section, setSection] = useState<Section>('Chung');
  const [saving, setSaving] = useState(false);
  const [settingsAction, setSettingsAction] = useState<'detect' | 'recommend' | 'apply' | null>(null);
  const [recommended, setRecommended] = useState<ResourceProfile | null>(null);
  const lastSaveFailed = useRef(false);
  const prevCurrentRef = useRef<AppSettings | null>(current);
  const concurrency = hardware ? recommendDownloadConcurrency(hardware) : null;
  const currentPlan = concurrency && settings
    ? planForListCount(concurrency, settings.downloadLaneCount, settings.downloadVerifyEntireFile)
    : null;
  const isDirty = hasUnsavedSettingsChanges(settings, current);

  useEffect(() => {
    if (!current) {
      prevCurrentRef.current = null;
      return;
    }
    const prev = prevCurrentRef.current;
    prevCurrentRef.current = current;
    setLocal((local) => mergeExternalSettingsUpdate(local, prev, current));
  }, [current]);

  useEffect(() => {
    setSettingsDirty(isDirty);
  }, [isDirty, setSettingsDirty]);

  useEffect(() => {
    return () => {
      setSettingsDirty(false);
      cancelPendingNavigation();
    };
  }, [cancelPendingNavigation, setSettingsDirty]);
  if (!settings) return null;

  const patch: Patch = (key, value) => setLocal((snapshot) => snapshot ? { ...snapshot, [key]: value } : snapshot);
  const save = async (): Promise<boolean> => {
    setSaving(true);
    try {
      const next = await window.desktop.settings.update(settings);
      prevCurrentRef.current = next;
      setSettings(next);
      setLocal(next);
      // Lỗi cố định của lần lưu trước còn treo trên màn hình sẽ che mất thông báo thành công này.
      if (lastSaveFailed.current) {
        lastSaveFailed.current = false;
        setError(null);
      }
      setAttention({ id: createUiEventId('settings-save'), severity: 'success', title: 'Đã lưu cài đặt', message: 'Các thiết lập mới sẽ được áp dụng cho tác vụ tiếp theo.', sticky: false });
      return true;
    } catch (error) {
      lastSaveFailed.current = true;
      setError(messageOf(error));
      return false;
    }
    finally { setSaving(false); }
  };
  const detect = async (): Promise<void> => {
    setSettingsAction('detect');
    try {
      const nextHardware = await window.desktop.settings.hardware();
      useAppStore.setState({ hardware: nextHardware });
      setAttention({
        id: createUiEventId('hardware-detect'),
        severity: 'success',
        title: 'Đã kiểm tra cấu hình máy',
        message: `Đã nhận diện ${nextHardware.logicalCpuCount} luồng xử lý Bộ xử lý trung tâm và ${(nextHardware.totalMemoryBytes / 1024 ** 3).toFixed(0)} GB RAM.`,
        sticky: false
      });
    } catch (error) { setError(messageOf(error)); }
    finally { setSettingsAction(null); }
  };
  const recommend = async (): Promise<void> => {
    setSettingsAction('recommend');
    try {
      const nextRecommendation = await window.desktop.settings.recommend();
      setRecommended(nextRecommendation);
      setAttention({
        id: createUiEventId('hardware-recommend'),
        severity: 'info',
        title: 'Đã tạo cấu hình khuyến nghị',
        message: 'Kiểm tra bảng đề xuất bên phải rồi nhấn Lưu và áp dụng theo số danh sách.',
        sticky: false
      });
    } catch (error) { setError(messageOf(error)); }
    finally { setSettingsAction(null); }
  };
  const applyRecommendation = async (): Promise<void> => {
    if (!recommended || !concurrency || !currentPlan) return;
    setSettingsAction('apply');
    try {
      const saved = await window.desktop.settings.saveResourceProfile({
        ...recommended,
        downloadWorkers: currentPlan.workersPerList,
        builtIn: false
      });
      const nextSettings = await window.desktop.settings.update({
        defaultResourceProfileId: saved.id,
        // 2026-10-24: số mảnh mỗi video và trần tổng video giờ tự dò theo máy — không ghi cứng số của lần quét này.
        downloadFragmentsAuto: true
      });
      useAppStore.setState({
        resources: [...resources.filter((item) => item.id !== saved.id), saved],
        settings: nextSettings
      });
      setSettings(nextSettings);
      setLocal(nextSettings);
      setAttention({ id: createUiEventId('hardware-apply'), severity: 'success', title: 'Đã áp dụng cấu hình tối ưu', message: `${currentPlan.workersPerList} luồng tải/danh sách; tổng video tải đồng thời và số mảnh mỗi video tự theo máy (hiện tối đa ${concurrency.maximumSafeGlobalWorkers} video).`, sticky: false });
    } catch (error) { setError(messageOf(error)); }
    finally { setSettingsAction(null); }
  };

  return <div className="page-shell settings-page">
    <div className="page-heading">
      <div>
        <h1 className="text-2xl font-black">Cài đặt</h1>
        <p className="mt-1 text-sm" style={{ color: 'var(--muted)' }}>Đường dẫn, luồng tải, luồng xử lý, chất lượng, cookies và mọi tùy chọn vận hành được chỉnh trên giao diện.</p>
      </div>
      <button className="btn btn-primary" onClick={() => void save()} disabled={saving}><Save size={17}/>{saving ? 'Đang lưu...' : 'Lưu cài đặt'}</button>
    </div>

    {isDirty && (
      <div
        className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
        data-testid="settings-unsaved-bar"
        role="status"
        style={{ borderColor: 'var(--warn)', background: 'color-mix(in srgb,var(--warn) 10%,var(--panel2))' }}
      >
        <div>
          <b>Bạn có thay đổi cài đặt chưa lưu.</b>{' '}
          <span style={{ color: 'var(--muted)' }}>Nhấn Lưu cài đặt để áp dụng cho các tác vụ tiếp theo.</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-small"
            disabled={saving}
            onClick={() => {
              if (current) setLocal(current);
            }}
          >
            Hủy thay đổi
          </button>
          <button type="button" className="btn btn-primary btn-small" disabled={saving} onClick={() => void save()}>
            <Save size={15} />
            Lưu ngay
          </button>
        </div>
      </div>
    )}

    <div className="settings-layout mt-5 grid gap-4 2xl:grid-cols-[250px_1fr_360px]">
      <aside className="card settings-nav h-fit p-2">
        {sections.map((item) => <button key={item} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-bold" style={section === item ? { background: 'color-mix(in srgb,var(--accent) 16%,var(--panel))', color: 'var(--accent)' } : { color: 'var(--muted)' }} onClick={() => setSection(item)}><SectionIcon name={item}/>{item}</button>)}
      </aside>

      <section className="card settings-content p-5">
        {section === 'Chung' && <General settings={settings} patch={patch} qualities={qualities} resources={resources}/>} 
        {section === 'Hiệu năng' && <Performance settings={settings} patch={patch} resources={resources} setError={setError}/>} 
        {section === 'Tải danh sách' && <DownloadSettings settings={settings} patch={patch} setError={setError}/>} 
        {section === 'Tải & Ghép' && <ProcessingSettings settings={settings} patch={patch} qualities={qualities} setError={setError}/>} 
        {section === 'Lưu trữ' && <Storage settings={settings} patch={patch}/>} 
        {section === 'Kiểm tra' && <Verification settings={settings} patch={patch}/>} 
        {section === 'Cập nhật' && <UpdateSettings settings={settings} patch={patch}/>} 
      </section>

      <aside className="settings-assistant space-y-4">
        <div className="card p-4">
          <div className="flex items-center justify-between"><h2 className="font-extrabold">Cấu hình máy</h2><button className="btn p-1.5" title="Kiểm tra lại cấu hình máy" onClick={() => void detect()} disabled={settingsAction !== null}>{settingsAction === 'detect' ? <LoaderCircle className="animate-spin" size={15}/> : <RefreshCcw size={15}/>}</button></div>
          <div className="mt-3 space-y-2 text-sm"><Row a="Bộ xử lý trung tâm" b={hardware?.cpuModel ?? '—'}/><Row a="Luồng xử lý" b={String(hardware?.logicalCpuCount ?? 0)}/><Row a="Nhân vật lý" b={String(hardware?.physicalCpuCount ?? 0)}/><Row a="RAM" b={`${((hardware?.totalMemoryBytes ?? 0) / 1024 ** 3).toFixed(0)} GB`}/><Row a="Bộ xử lý đồ họa" b={hardware?.gpuAdapters.map((item) => item.name).join(', ') || 'Chưa nhận diện'}/><Row a="Ổ đĩa" b={hardware?.disks.map((disk) => `${disk.device} ${disk.type === 'ssd' ? 'SSD' : disk.type === 'hdd' ? 'HDD' : 'chưa rõ loại'}`).join(' · ') || 'Chưa nhận diện'}/></div>
          <button className="btn mt-4 w-full" onClick={() => void recommend()} disabled={settingsAction !== null}>{settingsAction === 'recommend' ? <LoaderCircle className="animate-spin" size={17}/> : <Sparkles size={17}/>} {settingsAction === 'recommend' ? 'Đang phân tích...' : 'Tạo đề xuất tự động'}</button>
        </div>
        {recommended && concurrency && currentPlan && <div className="card p-4" style={{ borderColor: 'var(--accent)' }}><h3 className="font-extrabold">{recommended.name}</h3><p className="mt-1 text-xs" style={{ color: 'var(--muted)' }}>{recommended.description}</p><div className="mt-3 space-y-2 text-sm"><Row a="Số danh sách khuyến nghị" b={String(concurrency.recommendedConcurrentLists)}/><Row a={`Luồng tải mỗi danh sách khi mở ${settings.downloadLaneCount} danh sách`} b={String(currentPlan.workersPerList)}/><Row a="Giới hạn tổng hiện tại" b={String(currentPlan.globalWorkers)}/><Row a="Tối đa an toàn" b={String(concurrency.maximumSafeGlobalWorkers)}/><Row a="Mảnh tải đồng thời mỗi video" b={String(concurrency.recommendedConcurrentFragments)}/><Row a="Luồng xử lý FFmpeg" b={String(recommended.ffmpegThreads)}/></div><p className="mt-3 text-xs" style={{ color: 'var(--muted)' }}>{concurrency.summary} {currentPlan.note}</p><div className="mt-3 space-y-1 rounded-lg border p-2 text-[11px]" style={{ borderColor: 'var(--border)', background: 'var(--panel2)' }}>{concurrency.plans.map((plan) => <div key={plan.listCount} className="flex justify-between gap-2"><span>{plan.listCount} danh sách</span><b>{plan.workersPerList}/danh sách · {plan.globalWorkers} tổng</b></div>)}</div><button className="btn btn-primary mt-4 w-full" onClick={() => void applyRecommendation()} disabled={settingsAction !== null}>{settingsAction === 'apply' ? <LoaderCircle className="animate-spin" size={17}/> : <Save size={17}/>} {settingsAction === 'apply' ? 'Đang áp dụng...' : 'Lưu và áp dụng theo số danh sách'}</button></div>}
        <details className="settings-safety-note">
          <summary><ShieldCheck size={17}/><span><b>Nguyên tắc áp dụng cấu hình</b><small>Chỉ tác động các tác vụ được tạo sau khi lưu.</small></span><ChevronDown size={16}/></summary>
          <p>Số luồng tải và luồng xử lý mới chỉ áp dụng cho tác vụ tiếp theo. Tiến trình nền, tệp và cơ sở dữ liệu luôn được xử lý qua lớp bảo vệ của ứng dụng.</p>
        </details>
      </aside>
    </div>

    <ConfirmDialog
      open={pendingNavigationPage !== null}
      title="Bạn có thay đổi cài đặt chưa lưu"
      message="Nếu rời khỏi trang Cài đặt ngay bây giờ, các chỉnh sửa chưa lưu sẽ bị mất."
      cancelLabel="Ở lại trang Cài đặt"
      secondaryLabel="Bỏ thay đổi và chuyển"
      secondaryDanger
      confirmLabel="Lưu và chuyển trang"
      busy={saving}
      onCancel={cancelPendingNavigation}
      onSecondary={() => {
        const nextPage = pendingNavigationPage;
        if (current) setLocal(current);
        setSettingsDirty(false);
        cancelPendingNavigation();
        if (nextPage) setPage(nextPage, { force: true });
      }}
      onConfirm={() => {
        const nextPage = pendingNavigationPage;
        void save().then((ok) => {
          if (ok && nextPage) {
            setSettingsDirty(false);
            setPage(nextPage, { force: true });
          } else if (!ok) {
            cancelPendingNavigation();
          }
        });
      }}
    />
  </div>;
}

function SectionIcon({ name }: { name: Section }): React.JSX.Element {
  const Icon = name === 'Chung' ? MonitorCog : name === 'Hiệu năng' ? Gauge : name === 'Tải danh sách' ? Download : name === 'Tải & Ghép' ? SlidersHorizontal : name === 'Lưu trữ' ? HardDrive : name === 'Kiểm tra' ? ShieldCheck : Wrench;
  return <Icon size={17}/>;
}

export function General({ settings, patch, qualities, resources }: { settings: AppSettings; patch: Patch; qualities: QualityProfile[]; resources: ResourceProfile[] }): React.JSX.Element {
  return <Block title="Giao diện và mặc định" icon={MonitorCog}><Grid><Select label="Giao diện" value={settings.theme} onChange={(value) => patch('theme', value as AppSettings['theme'])} options={[['system','Theo giao diện Windows'],['dark','Màu tối'],['light','Màu sáng']]}/><Select label="Cỡ chữ" value={settings.fontSize} onChange={(value) => patch('fontSize', value as AppSettings['fontSize'])} options={[['medium','Vừa (15px, mặc định)'],['large','Lớn'],['xlarge','Rất lớn']]}/><Select label="Khi đóng ứng dụng" value={settings.closeBehavior} onChange={(value) => patch('closeBehavior', value as AppSettings['closeBehavior'])} options={[['ask','Luôn hỏi'],['pause_and_exit','Tạm dừng và đóng'],['cancel_and_exit','Hủy và đóng'],['tray','Thu nhỏ xuống khay hệ thống']]}/><Select label="Thành phẩm Tải & Ghép mặc định" value={settings.defaultQualityProfileId} onChange={(value) => patch('defaultQualityProfileId', value)} options={qualities.map((item) => [item.id, item.name])}/><Select label="Cấu hình tài nguyên mặc định" value={settings.defaultResourceProfileId} onChange={(value) => patch('defaultResourceProfileId', value)} options={resources.map((item) => [item.id, item.name])}/><Toggle label="Giảm hiệu ứng chuyển động" checked={settings.reduceMotion} onChange={(value) => patch('reduceMotion', value)}/><Toggle label="Hiện biểu tượng ở khay hệ thống khi thu nhỏ (—)" checked={settings.minimizeToTray} onChange={(value) => patch('minimizeToTray', value)}/><Toggle label="Khởi động cùng Windows" checked={settings.startWithWindows} onChange={(value) => patch('startWithWindows', value)}/><Toggle label="Tự tiếp tục tác vụ dở khi mở app" checked={settings.autoResumeInterruptedOnStartup} onChange={(value) => patch('autoResumeInterruptedOnStartup', value)}/></Grid></Block>;
}

export function Performance({ settings, patch, resources, setError }: { settings: AppSettings; patch: Patch; resources: ResourceProfile[]; setError: (error: string | null) => void }): React.JSX.Element {
  const selected = resources.find((item) => item.id === settings.defaultResourceProfileId) ?? resources[0];
  const makeDraft = (source: ResourceProfile | undefined): ResourceProfile | null =>
    source
      ? { ...source, id: createPersistentUiId('resource-custom'), name: `${source.name} · Tùy chỉnh`, builtIn: false }
      : null;
  const [draft, setDraft] = useState<ResourceProfile | null>(() => makeDraft(selected));
  useEffect(() => {
    setDraft(makeDraft(selected));
  }, [selected]);
  const saveDraft = async (): Promise<void> => {
    if (!draft) return;
    try {
      const saved = await window.desktop.settings.saveResourceProfile({ ...draft, builtIn: false });
      useAppStore.setState({ resources: [...resources.filter((item) => item.id !== saved.id), saved] });
      patch('defaultResourceProfileId', saved.id);
      useAppStore.getState().setAttention({ id: createUiEventId('resource-profile'), severity: 'success', title: 'Đã lưu Cấu hình tài nguyên', message: `Cấu hình ${saved.name} đã được chọn làm mặc định sau khi lưu cài đặt.`, sticky: false });
    } catch (error) { setError(messageOf(error)); }
  };
  if (!draft) return <Block title="Cấu hình tài nguyên" icon={Cpu}><p>Không có Cấu hình tài nguyên.</p></Block>;
  type NumericResourceKey = 'downloadWorkers' | 'analyzeWorkers' | 'normalizeWorkers' | 'remuxWorkers' | 'clipWorkers' | 'ffmpegThreads' | 'filterThreads' | 'filterComplexThreads' | 'cpuSoftLimitPercent' | 'memoryFreeMinimumBytes' | 'diskFreeMinimumBytes' | 'gpuJobs';
  const number = (key: NumericResourceKey, value: number): void => setDraft({ ...draft, [key]: value });
  return <Block title="Cấu hình tài nguyên" icon={Cpu}>
    <Select label="Cấu hình đang dùng" value={settings.defaultResourceProfileId} onChange={(value) => patch('defaultResourceProfileId', value)} options={resources.map((item) => [item.id, item.name])}/>
    <h3 className="mb-3 mt-6 font-black">Tạo cấu hình tùy chỉnh từ cấu hình đang chọn</h3>
    <Grid><Text label="Tên cấu hình" value={draft.name} onChange={(value) => setDraft({ ...draft, name: value })}/><Select label="Mức ưu tiên tiến trình" value={draft.processPriority} onChange={(value) => setDraft({ ...draft, processPriority: value as ResourceProfile['processPriority'] })} options={[['idle','Rất thấp'],['below_normal','Dưới bình thường'],['normal','Bình thường'],['above_normal','Trên bình thường'],['high','Cao']]}/><NumericSelect label="Luồng tải mỗi danh sách" value={draft.downloadWorkers} options={DOWNLOAD_ANALYZE_WORKERS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('downloadWorkers', value)}/><NumericSelect label="Luồng phân tích" value={draft.analyzeWorkers} options={DOWNLOAD_ANALYZE_WORKERS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('analyzeWorkers', value)}/><NumericSelect label="Luồng chuẩn hóa" value={draft.normalizeWorkers} options={NORMALIZE_WORKERS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('normalizeWorkers', value)}/><NumericSelect label="Luồng cắt đoạn" value={draft.clipWorkers} options={CLIP_REMUX_WORKERS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('clipWorkers', value)}/><NumericSelect label="Luồng đóng gói lại" value={draft.remuxWorkers} options={CLIP_REMUX_WORKERS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('remuxWorkers', value)}/><NumericSelect label="Tác vụ Bộ xử lý đồ họa" value={draft.gpuJobs} options={GPU_JOBS_OPTIONS} formatLegacy={(v) => `${v} tác vụ GPU`} onChange={(value) => number('gpuJobs', value)}/><NumericSelect label="Luồng xử lý FFmpeg" value={draft.ffmpegThreads} options={FFMPEG_THREADS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('ffmpegThreads', value)}/><NumericSelect label="Luồng bộ lọc" value={draft.filterThreads} options={FILTER_THREADS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('filterThreads', value)}/><NumericSelect label="Luồng bộ lọc phức hợp" value={draft.filterComplexThreads} options={FILTER_THREADS_OPTIONS} formatLegacy={(v) => `${v} luồng`} onChange={(value) => number('filterComplexThreads', value)}/><NumericSelect label="Giới hạn Bộ xử lý trung tâm mềm %" value={draft.cpuSoftLimitPercent} options={CPU_SOFT_LIMIT_PERCENT_OPTIONS} formatLegacy={(v) => `${v}%`} onChange={(value) => number('cpuSoftLimitPercent', value)}/><NumericSelect label="RAM trống tối thiểu" value={Math.round(draft.memoryFreeMinimumBytes / 1024 ** 3)} options={MEMORY_FREE_MIN_GB_OPTIONS} formatLegacy={(v) => `${v} GB`} onChange={(value) => number('memoryFreeMinimumBytes', value * 1024 ** 3)}/><NumericSelect label="Dung lượng ổ đĩa trống tối thiểu" value={Math.round(draft.diskFreeMinimumBytes / 1024 ** 3)} options={DISK_FREE_MIN_GB_OPTIONS} formatLegacy={(v) => `${v} GB`} onChange={(value) => number('diskFreeMinimumBytes', value * 1024 ** 3)}/></Grid>
    <button className="btn btn-primary mt-5" onClick={() => void saveDraft()}><Save size={17}/>Lưu cấu hình tùy chỉnh</button>
  </Block>;
}

export function DownloadSettings({ settings, patch, setError }: { settings: AppSettings; patch: Patch; setError: (error: string | null) => void }): React.JSX.Element {
  const hardware = useAppStore((state) => state.hardware);
  const concurrency = hardware ? recommendDownloadConcurrency(hardware) : null;
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false);
  const chooseCookies = async (): Promise<void> => {
    try {
      const selected = await window.desktop.dialogs.chooseCookiesFile();
      if (selected) {
        patch('cookiesFilePath', selected);
        patch('cookiesBrowser', 'none');
      }
    } catch (error) { setError(messageOf(error)); }
  };
  const qualityInvalid = settings.downloadMaxHeight > 0 && settings.downloadMinHeight > settings.downloadMaxHeight;
  const fpsInvalid = settings.downloadMaxFps > 0 && settings.downloadMinFps > settings.downloadMaxFps;
  const videoBitrateInvalid = settings.downloadVideoBitrateKbps > 0 && settings.downloadMinVideoBitrateKbps > settings.downloadVideoBitrateKbps;
  const audioInvalid = settings.downloadAudioBitrateKbps > 0 && settings.downloadMinAudioBitrateKbps > settings.downloadAudioBitrateKbps;
  const capCutMode = settings.downloadCompatibilityMode !== 'source';
  const highestSourceActive =
    !capCutMode &&
    settings.downloadMinHeight === 0 &&
    settings.downloadMaxHeight === 0 &&
    settings.downloadMinFps === 0 &&
    settings.downloadMaxFps === 0 &&
    settings.downloadCodecPreference === 'auto' &&
    settings.downloadMinVideoBitrateKbps === 0 &&
    settings.downloadVideoBitrateKbps === 0 &&
    settings.downloadMinAudioBitrateKbps === 0 &&
    settings.downloadAudioBitrateKbps === 0;
  const reference1080Active =
    !capCutMode &&
    settings.downloadMinHeight === 720 &&
    settings.downloadMaxHeight === 1080 &&
    settings.downloadMinFps === 0 &&
    settings.downloadMaxFps === 0 &&
    settings.downloadCodecPreference === 'h264' &&
    settings.downloadContainerPreference === 'mp4' &&
    settings.downloadAllowBelowMinimum &&
    settings.downloadFragmentsAuto;
  const light720Active =
    !capCutMode &&
    settings.downloadMinHeight === 0 &&
    settings.downloadMaxHeight === 720 &&
    settings.downloadCodecPreference === 'h264' &&
    settings.downloadContainerPreference === 'mp4';
  // 1.7.6 việc E: mẫu chất lượng không đổi chế độ CapCut (trước đây đặt 'source' → tắt "CapCut trực tiếp").
  const applyPreset = (values: DownloadPresetPatch): void => {
    for (const [key, value] of Object.entries(values)) patch(key as keyof AppSettings, value as never);
  };
  const useHighestSource = (): void => applyPreset(highestSourcePatch());
  const useReference1080 = (): void => applyPreset(reference1080Patch());
  const useLight720 = (): void => applyPreset(light720Patch());
  return <Block title="Tải danh sách video · đầu ra riêng" icon={Download}>
    <InfoDisclosure className="settings-scope-disclosure mb-5" icon={Download} title="Phạm vi: Tải danh sách" summary="Không tác động nguồn hoặc thành phẩm của Tải & Ghép." status="ĐỘC LẬP" tone="info">
      <p className="settings-detail-copy">Thiết lập này chỉ áp dụng cho Tải danh sách. yt-dlp tự xử lý YouTube, Google Drive, TikTok, Facebook, Instagram, X, Vimeo, Reddit, Dailymotion và những nền tảng được hỗ trợ khác; Cookies, mạng và công cụ là hạ tầng dùng chung.</p>
    </InfoDisclosure>
    <h3 className="mb-3 font-black">Chất lượng đầu ra của Tải danh sách</h3>
    <div className="download-preset-grid">
      <div className={`download-source-preset ${reference1080Active ? 'is-active' : ''}`}>
        <ShieldCheck size={19}/><div><b>Đa nền tảng 720p–1080p · KHUYÊN DÙNG</b><span>H.264 + MP4, dễ phát và dễ dựng.<InfoHint text="H.264 + MP4, fallback thông minh, số mảnh tải mỗi video tự theo máy; đầu ra giống workflow tham chiếu, dễ phát và dễ dựng."/></span></div>
        <button className="btn" type="button" disabled={reference1080Active} onClick={useReference1080}>{reference1080Active ? 'Đang dùng' : 'Áp dụng'}</button>
      </div>
      <div className={`download-source-preset ${highestSourceActive ? 'is-active' : ''}`}>
        <HardDrive size={19}/><div><b>Nguồn cao nhất</b><span>Giữ 2K/4K, HDR và bitrate tối đa.<InfoHint text="Không giới hạn độ phân giải, FPS hay codec; mạnh nhất khi cần giữ 2K/4K, HDR và bitrate tối đa nền tảng cung cấp."/></span></div>
        <button className="btn" type="button" disabled={highestSourceActive} onClick={useHighestSource}>{highestSourceActive ? 'Đang dùng' : 'Áp dụng'}</button>
      </div>
      <div className={`download-source-preset ${light720Active ? 'is-active' : ''}`}>
        <Gauge size={19}/><div><b>720p nhẹ và nhanh</b><span>Tối đa 720p/30 FPS, tiết kiệm dung lượng.<InfoHint text="H.264 MP4 tối đa 720p/30 FPS; mạnh nhất khi cần tiết kiệm dung lượng, tải nhanh và xem trên máy cấu hình thấp."/></span></div>
        <button className="btn" type="button" disabled={light720Active} onClick={useLight720}>{light720Active ? 'Đang dùng' : 'Áp dụng'}</button>
      </div>
    </div>
    {capCutMode && <p className="mb-3 text-sm" style={{ color: 'var(--muted)' }}>Đang dùng &quot;CapCut trực tiếp&quot;: các mẫu chất lượng trên được lưu nhưng chỉ có tác dụng khi chọn &quot;Theo nguồn&quot; ở ô bên dưới. Áp dụng mẫu không đổi chế độ CapCut.</p>}
    <Select label="Chế độ tương thích video" value={settings.downloadCompatibilityMode} onChange={(value) => patch('downloadCompatibilityMode', value as AppSettings['downloadCompatibilityMode'])} options={[["source","Theo nguồn · dùng thiết lập thủ công"],["capcut_sdr_1080p","CapCut trực tiếp · SDR 1080p"],["capcut_sdr_2k","CapCut trực tiếp · SDR 1080p–2K (1440p)"]]}/>
    {capCutMode
      ? <div className="my-4 rounded-xl border p-4 text-sm leading-6" style={{ borderColor: 'var(--good)', background: 'color-mix(in srgb,var(--good) 7%,var(--panel2))' }}>
        <b style={{ color: 'var(--good)' }}>Dựng trực tiếp trong CapCut, không tạo và không cần Proxy</b>
        <p className="mt-1" style={{ color: 'var(--muted)' }}>Nguồn tối thiểu 1080p, xuất MP4 H.264 SDR dựng thẳng trong CapCut.<InfoHint text="Ứng dụng bắt buộc nguồn tối thiểu 1080p, giữ tối đa 60 FPS và xuất MP4 H.264 8-bit yuv420p, SDR BT.709, AAC 48 kHz. HDR/PQ/HLG/BT.2020, 10-bit, VP9, AV1 hoặc HEVC chỉ được chuyển đổi sau khi bạn chủ động chọn chế độ này."/></p>
      </div>
      : <>
        <div className="mt-4"/>
        <Grid>
          <NumericSelect label="Độ phân giải tối thiểu" value={settings.downloadMinHeight} options={HEIGHT_SELECT_OPTIONS} formatLegacy={(v) => `${v}p`} onChange={(value) => patch('downloadMinHeight', value)}/>
          <NumericSelect label="Độ phân giải tối đa" value={settings.downloadMaxHeight} options={HEIGHT_SELECT_OPTIONS} formatLegacy={(v) => `${v}p`} onChange={(value) => patch('downloadMaxHeight', value)}/>
          <NumericSelect label="FPS tối thiểu" value={settings.downloadMinFps} options={FPS_SELECT_OPTIONS} formatLegacy={(v) => `${v} FPS`} onChange={(value) => patch('downloadMinFps', value)}/>
          <NumericSelect label="FPS tối đa" value={settings.downloadMaxFps} options={FPS_SELECT_OPTIONS} formatLegacy={(v) => `${v} FPS`} onChange={(value) => patch('downloadMaxFps', value)}/>
          <Select label="Ưu tiên codec video" value={settings.downloadCodecPreference} onChange={(value) => patch('downloadCodecPreference', value as AppSettings['downloadCodecPreference'])} options={[["auto","Tự động · chất lượng tốt nhất"],["h264","H.264 · tương thích cao"],["hevc","HEVC/H.265"],["vp9","VP9"],["av1","AV1"]]}/>
          <Select label="Định dạng tệp thành phẩm" value={settings.downloadContainerPreference} onChange={(value) => patch('downloadContainerPreference', value as AppSettings['downloadContainerPreference'])} options={[["auto","Tự động · ưu tiên MP4, dự phòng MKV"],["mp4","Bắt buộc MP4"],["mkv","Giữ MKV"]]}/>
          <NumericSelect label="Bitrate video tối thiểu" value={settings.downloadMinVideoBitrateKbps} options={VIDEO_BITRATE_KBPS_SELECT_OPTIONS} formatLegacy={(v) => `${formatLegacyIntegerVi(v)} kbps`} onChange={(value) => patch('downloadMinVideoBitrateKbps', value)}/>
          <NumericSelect label="Bitrate video tối đa" value={settings.downloadVideoBitrateKbps} options={VIDEO_BITRATE_KBPS_SELECT_OPTIONS} formatLegacy={(v) => `${formatLegacyIntegerVi(v)} kbps`} onChange={(value) => patch('downloadVideoBitrateKbps', value)}/>
          <NumericSelect label="Bitrate âm thanh tối thiểu" value={settings.downloadMinAudioBitrateKbps} options={AUDIO_BITRATE_KBPS_SELECT_OPTIONS} formatLegacy={(v) => `${v} kbps`} onChange={(value) => patch('downloadMinAudioBitrateKbps', value)}/>
          <NumericSelect label="Bitrate âm thanh tối đa" value={settings.downloadAudioBitrateKbps} options={AUDIO_BITRATE_KBPS_SELECT_OPTIONS} formatLegacy={(v) => `${v} kbps`} onChange={(value) => patch('downloadAudioBitrateKbps', value)}/>
          <Toggle label="Cho phép fallback thấp hơn mức tối thiểu khi nguồn không có" checked={settings.downloadAllowBelowMinimum} onChange={(value) => patch('downloadAllowBelowMinimum', value)}/>
        </Grid>
      </>}
    <div className="mt-4"/>
    <Grid>
      <Select label="Số danh sách hiển thị" value={String(settings.downloadLaneCount)} onChange={(value) => patch('downloadLaneCount', Number(value) as AppSettings['downloadLaneCount'])} options={[["1","1 danh sách"],["2","2 danh sách"],["3","3 danh sách"],["4","4 danh sách"],["5","5 danh sách"],["6","6 danh sách"]]}/>
      <Toggle label="Kiểm tra toàn bộ video sau tải bằng FFmpeg (Chuyên sâu)" checked={settings.downloadVerifyEntireFile} onChange={(value) => patch('downloadVerifyEntireFile', value)}/>
    </Grid>
    {!capCutMode && (qualityInvalid || fpsInvalid || videoBitrateInvalid || audioInvalid) && <div className="mt-3 rounded-xl border p-3 text-sm" style={{ borderColor: 'var(--bad)', color: 'var(--bad)' }}>Giới hạn không hợp lệ: giá trị tối thiểu không được lớn hơn giá trị tối đa, trừ khi tối đa bằng 0.</div>}
    <p className="mt-3 text-xs leading-5" style={{ color: 'var(--muted)' }}>Kiểm tra chuyên sâu chính xác hơn nhưng dùng thêm CPU và ổ đĩa.<InfoHint text="Kiểm tra toàn bộ chuyên sâu giải mã toàn bộ tệp để phát hiện lỗi ở đầu, giữa hoặc cuối video. Tính năng này chính xác hơn nhưng dùng thêm Bộ xử lý trung tâm và tốc độ đọc ổ đĩa; ứng dụng sẽ đề xuất giảm luồng tải khi bật."/></p>

    <h3 className="mb-3 mt-7 font-black">Cookies và đăng nhập</h3>
    <InfoDisclosure
      className="settings-cookie-disclosure"
      icon={ShieldCheck}
      title="Cookies chỉ dùng khi video yêu cầu"
      summary="Ứng dụng luôn thử tải công khai trước."
      status="BẢO MẬT"
      tone="good"
      actions={<button className="btn btn-small btn-primary" type="button" onClick={() => setCookieDialogOpen(true)}>Quản lý cookies</button>}
    >
      <p className="settings-detail-copy">Chỉ khi yt-dlp xác nhận video cần đăng nhập, cookies đã lưu mới được dùng hoặc ứng dụng mới thông báo cho bạn thêm cookies.</p>
    </InfoDisclosure>
    <Grid>
      <Select label="Cookies từ trình duyệt" value={settings.cookiesBrowser} onChange={(value) => { const next = value as AppSettings['cookiesBrowser']; patch('cookiesBrowser', next); if (next !== settings.cookiesBrowser) patch('cookiesBrowserProfile', ''); if (next !== 'none') patch('cookiesFilePath', ''); }} options={[["none","Không dùng"],["chrome","Chrome"],["edge","Edge"],["firefox","Firefox"]]}/>
      <Text label="Hồ sơ trình duyệt (không bắt buộc)" value={settings.cookiesBrowserProfile} onChange={(value) => patch('cookiesBrowserProfile', value)} placeholder={settings.cookiesBrowser === 'firefox' ? 'Để trống (khuyên dùng cho Firefox)' : 'Mặc định hoặc Hồ sơ 1'}/>
      <label><span className="label">Tệp cookies Netscape</span><div className="flex gap-2"><input className="input" value={settings.cookiesFilePath} onChange={(event: ChangeEvent<HTMLInputElement>) => patch('cookiesFilePath', event.target.value)}/><button className="btn" type="button" onClick={() => void chooseCookies()}>Chọn</button></div></label>
    </Grid>
    <details className="settings-inline-note mt-3"><summary>Phương án khi Chrome/Edge khóa cookies<ChevronDown size={15}/></summary><p>Ứng dụng sẽ tạm dừng đúng hàng đợi; Firefox, dán trực tiếp hoặc tệp TXT là phương án thay thế.</p></details>
    <CookieManagerDialog open={cookieDialogOpen} onClose={() => setCookieDialogOpen(false)} onConfigured={async () => { const next = await window.desktop.settings.get(); patch('cookiesFilePath', next.cookiesFilePath); patch('cookiesBrowser', next.cookiesBrowser); patch('cookiesBrowserProfile', next.cookiesBrowserProfile); }}/>
    <GoogleDriveAuthSection />

    <h3 className="mb-3 mt-7 font-black">Công cụ và mạng</h3>
    <Grid>
      <Text label="Đường dẫn yt-dlp" value={settings.ytdlpPath} onChange={(value) => patch('ytdlpPath', value)} placeholder="Để trống để dùng tool portable/managed/PATH"/>
      <Text label="Đường dẫn FFmpeg" value={settings.ffmpegPath} onChange={(value) => patch('ffmpegPath', value)}/>
      <Text label="Đường dẫn ffprobe" value={settings.ffprobePath} onChange={(value) => patch('ffprobePath', value)}/>
      <Text label="Đường dẫn aria2c" value={settings.aria2cPath} onChange={(value) => patch('aria2cPath', value)}/>
      <Text label="Proxy mạng khi tải (không liên quan Proxy của CapCut)" value={settings.proxy} onChange={(value) => patch('proxy', value)} placeholder="Để trống nếu không dùng proxy mạng"/>
      <Select label="Giới hạn tốc độ" value={settings.rateLimit} onChange={(value) => patch('rateLimit', value)} options={withSavedSelectOption(RATE_LIMIT_SELECT_OPTIONS, settings.rateLimit, (v) => v)}/>
      {/* Hướng C 429 (2026-10-13): đo bằng yt-dlp + aria2c thật, cờ bật aria2c bị yt-dlp bỏ qua — việc tải luôn dùng bộ tải có sẵn
          của yt-dlp. Hai ô "Dùng aria2c" / "Kết nối aria2c mỗi video" không có tác dụng nên được thay bằng ghi chú đúng sự thật. */}
      <div data-aria2-status="unused" className="rounded-xl border p-3 text-sm" style={{ borderColor: 'var(--border)', background: 'var(--panel2)' }}>
        <b>aria2c</b>
        <span className="mt-1 block" style={{ color: 'var(--muted)' }}>Video được tải bằng bộ tải có sẵn của yt-dlp (ít kết nối, đỡ bị nền tảng giới hạn) — hiện không dùng aria2c.</span>
      </div>
      {/* Lag bước 1 (2026-10-12): thay ô chết "Tổng video tải đồng thời toàn ứng dụng" (không còn được hàng đợi đọc từ 1.3.0). Đây là trần SỐ DANH SÁCH chạy cùng lúc; mỗi danh sách vẫn dùng đủ luồng theo hồ sơ. */}
      <Select label="Số danh sách tải chạy cùng lúc (mỗi danh sách vẫn đủ luồng theo hồ sơ)" value={String(settings.maxConcurrentDownloadLists)} onChange={(value) => patch('maxConcurrentDownloadLists', Number(value) as AppSettings['maxConcurrentDownloadLists'])} options={[["0", `Tự động theo máy${concurrency ? ` (${concurrency.recommendedConcurrentLists})` : ''}`],["1","1 danh sách"],["2","2 danh sách"],["3","3 danh sách"],["4","4 danh sách"],["5","5 danh sách"],["6","6 danh sách"]]}/>
      {/* Đề xuất A (2026-10-24): bật mặc định — tăng dần số video/mảnh khi mạng và ổ còn trống, tự lùi khi không nhanh hơn. */}
      <Toggle label="Tự tận dụng mạng còn trống" hint="Khi mạng và ổ lưu còn trống, Tubmedia tăng dần số video tải cùng lúc và số mảnh mỗi video (không vượt mức máy chịu được). Tự lùi lại khi tăng mà không nhanh hơn, khi ổ lưu bận liên tục hoặc khi nền tảng giới hạn. Tắt để giữ đúng số luồng của cấu hình." checked={settings.downloadAdaptiveBoost} onChange={(value) => patch('downloadAdaptiveBoost', value)}/>
      {/* 2026-10-24: mặc định "Tự động theo máy" (máy rất yếu 1, còn lại 2); chọn số cụ thể thì dùng đúng số đó. */}
      <Select label="Mảnh tải đồng thời mỗi video (dùng cho cả Tải nhanh)" value={settings.downloadFragmentsAuto ? 'auto' : String(settings.downloadConcurrentFragments)} onChange={(value) => { if (value === 'auto') { patch('downloadFragmentsAuto', true); } else { patch('downloadFragmentsAuto', false); patch('downloadConcurrentFragments', Number(value)); } }} options={[["auto", `Tự động theo máy${hardware ? ` (${recommendedConcurrentFragments(hardware.logicalCpuCount, hardware.totalMemoryBytes)})` : ''}`], ...[1, 2, 3, 4, 5, 6, 7, 8].map((count): [string, string] => [String(count), `${count} mảnh`])]}/>
    </Grid>

    <h3 className="mb-3 mt-7 font-black">Tên tệp Tải nhanh</h3>
    <Grid>
      <Text label="Mẫu đặt tên tệp" value={settings.quickDownloadFilenameTemplate} onChange={(value) => patch('quickDownloadFilenameTemplate', value)} placeholder="{title} [{id}]"/>
    </Grid>
    <p className="settings-detail-copy">
      Token: <code>{'{title}'}</code> <code>{'{channel}'}</code> <code>{'{date}'}</code> <code>{'{id}'}</code>
      <InfoHint text="{title} tên video, {channel} kênh/tác giả, {date} ngày tải (hôm nay), {id} mã video trên nền tảng. Chỉ áp dụng cho Tải nhanh. Nếu tên theo mẫu quá dài hoặc không hợp lệ với Windows, ứng dụng tự động thử lại bằng tên rút gọn an toàn."/>
    </p>
  </Block>;
}

export function ProcessingSettings({ settings, patch, qualities, setError }: { settings: AppSettings; patch: Patch; qualities: QualityProfile[]; setError: (error: string | null) => void }): React.JSX.Element {
  const tools = useAppStore((state) => state.tools);
  const ffmpeg = tools.find((tool) => tool.name === 'ffmpeg');
  const cpuReady = Boolean(ffmpeg?.capabilities.includes('libx264'));
  const nvencReady = Boolean(ffmpeg?.capabilities.includes('h264_nvenc') || ffmpeg?.capabilities.includes('hevc_nvenc'));
  const nvencUnavailable = Boolean(ffmpeg?.capabilities.includes('h264_nvenc_unavailable') || ffmpeg?.capabilities.includes('hevc_nvenc_unavailable'));
  const selected = qualities.find((item) => item.id === settings.defaultQualityProfileId) ?? qualities[0];
  const makeDraft = (source: QualityProfile | undefined): QualityProfile | null =>
    source
      ? { ...source, id: createPersistentUiId('quality-custom'), name: `${source.name} · Tùy chỉnh`, mode: 'custom', builtIn: false }
      : null;
  const [draft, setDraft] = useState<QualityProfile | null>(() => makeDraft(selected));
  useEffect(() => {
    setDraft(makeDraft(selected));
  }, [selected]);
  const saveDraft = async (): Promise<void> => {
    if (!draft) return;
    try {
      const saved = await window.desktop.settings.saveQualityProfile({ ...draft, builtIn: false });
      useAppStore.setState({ qualities: [...qualities.filter((item) => item.id !== saved.id), saved] });
      patch('defaultQualityProfileId', saved.id);
      useAppStore.getState().setAttention({ id: createUiEventId('quality-profile'), severity: 'success', title: 'Đã lưu Cấu hình chất lượng', message: `Cấu hình ${saved.name} đã được chọn làm mặc định sau khi lưu cài đặt.`, sticky: false });
    } catch (error) { setError(messageOf(error)); }
  };
  if (!draft) return <Block title="Tải & Ghép · thành phẩm riêng" icon={SlidersHorizontal}><p>Không có cấu hình thành phẩm ghép.</p></Block>;
  return <Block title="Tải & Ghép · thành phẩm riêng" icon={SlidersHorizontal}>
    <InfoDisclosure className="settings-scope-disclosure mb-5" icon={SlidersHorizontal} title="Phạm vi: Tải & Ghép" summary="Chỉ quyết định video thành phẩm cuối." status="ĐỘC LẬP" tone="good">
      <p className="settings-detail-copy">Link Google Drive trong Tải & Ghép dùng cơ chế tải mặc định/nguyên bản của yt-dlp như code tham chiếu, không ép format source và không chịu giới hạn chất lượng của Tải danh sách. Các lựa chọn bên dưới chỉ quyết định cách tạo thành phẩm cuối.</p>
    </InfoDisclosure>
    <div className="mb-5 grid gap-4 lg:grid-cols-3"><Select label="Số quy trình tải & ghép hiển thị" value={String(settings.mergeLaneCount)} onChange={(value) => patch('mergeLaneCount', Number(value) as AppSettings['mergeLaneCount'])} options={[["1","1 quy trình"],["2","2 quy trình"],["3","3 quy trình"],["4","4 quy trình"],["5","5 quy trình"],["6","6 quy trình"]]}/><Select label="Quy trình ghép hoạt động đồng thời" value={String(settings.maxGlobalMergeJobs)} onChange={(value) => patch('maxGlobalMergeJobs', Number(value) as AppSettings['maxGlobalMergeJobs'])} options={[["1","1 quy trình (mượt nhất)"],["2","2 quy trình"],["3","3 quy trình"],["4","4 quy trình"]]}/><Select label="Giới hạn CPU khi ghép video" value={settings.mergeCpuLimitMode ?? 'auto'} onChange={(value) => patch('mergeCpuLimitMode', value as NonNullable<AppSettings['mergeCpuLimitMode']>)} options={[["auto","Tự động nhường máy (mượt khi xem YouTube / edit)"],["30","Siêu nhẹ (tối đa 30% CPU)"],["50","Cân bằng (tối đa 50% CPU)"],["70","Nhanh (tối đa 70% CPU)"],["unlimited","Không giới hạn (treo máy)"]]}/></div>
    <details className="settings-inline-note mb-5"><summary>Cách giới hạn quy trình song song hoạt động<ChevronDown size={15}/></summary><p>Khi xuất 4K/HEVC, kiểm tra chuyên sâu hoặc chuẩn hóa nhiều nguồn, nên giữ giới hạn hoạt động thấp. Quy trình vượt giới hạn sẽ chờ lượt và không tranh tài nguyên.</p></details>
    <InfoDisclosure
      className="settings-encoder-disclosure mb-5"
      icon={Cpu}
      title="Mã hóa bằng bộ xử lý trung tâm tự động"
      summary="H.264 dùng libx264 · HEVC dùng libx265"
      status={cpuReady ? 'SẴN SÀNG' : 'CẦN KIỂM TRA'}
      tone={cpuReady ? (nvencUnavailable ? 'warning' : 'good') : 'warning'}
      // Phần A (2026-10-06): NVENC không dùng được không chặn việc (CPU tự thay thế) — trạng thái đã ghi ở thanh tiêu
      // đề, không tự mở khung để tránh chữ dài đứng cố định. Chỉ tự mở khi CPU cũng chưa sẵn sàng.
      autoOpen={!cpuReady}
    >
      <p className="settings-detail-copy">NVENC chỉ chạy khi user ép chọn và kiểm tra thực tế thành công. {nvencUnavailable ? 'NVIDIA hiện không tương thích; tác vụ tự chuyển sang bộ xử lý trung tâm và không bị dừng.' : nvencReady ? 'NVENC đã vượt qua kiểm tra, nhưng CPU tự động vẫn là mặc định an toàn.' : 'Ứng dụng tiếp tục dùng CPU để ưu tiên tính ổn định.'}</p>
    </InfoDisclosure>
    <Select label="Cấu hình đang dùng" value={settings.defaultQualityProfileId} onChange={(value) => patch('defaultQualityProfileId', value)} options={qualities.map((item) => [item.id, item.name])}/>
    <h3 className="mb-3 mt-6 font-black">Tạo cấu hình chất lượng tùy chỉnh</h3>
    <Grid><Text label="Tên cấu hình" value={draft.name} onChange={(value) => setDraft({ ...draft, name: value })}/><Select label="Bộ mã hóa video" value={draft.videoCodec} onChange={(value) => setDraft({ ...draft, videoCodec: value as QualityProfile['videoCodec'] })} options={[['copy','Sao chép khi tương thích'],['h264','H.264'],['hevc','HEVC']]}/><Select label="Bộ mã hóa" value={draft.encoder} onChange={(value) => setDraft({ ...draft, encoder: value as QualityProfile['encoder'] })} options={[['cpu_auto','Bộ xử lý trung tâm tự động · khuyến nghị'],['auto','Tự động · ưu tiên bộ xử lý trung tâm'],['libx264','Bộ xử lý trung tâm cố định · libx264/libx265 theo codec'],['h264_nvenc','Ép H.264 NVENC · nâng cao'],['hevc_nvenc','Ép HEVC NVENC · nâng cao']]}/><Select label="Kiểm soát dung lượng khi phải mã hóa lại" value={draft.bitrateMode ?? 'quality'} onChange={(value) => setDraft({ ...draft, bitrateMode: value as NonNullable<QualityProfile['bitrateMode']> })} options={[['quality','Theo CRF/CQ · dung lượng có thể giảm mạnh'],['source_average','Theo dung lượng thật từng nguồn · khuyến nghị']]}/><Select label="FPS" value={draft.fpsMode} onChange={(value) => setDraft({ ...draft, fpsMode: value as QualityProfile['fpsMode'] })} options={[['source','Cao nhất theo nguồn'],['30','30'],['60','60'],['custom','Tùy chỉnh']]}/><NullableNumericSelect label="Chiều rộng tối đa" value={draft.maxWidth} options={QUALITY_MAX_WIDTH_OPTIONS} formatLegacy={(v) => `${v} px`} onChange={(value) => setDraft({ ...draft, maxWidth: value })}/><NullableNumericSelect label="Chiều cao tối đa" value={draft.maxHeight} options={QUALITY_MAX_HEIGHT_OPTIONS} formatLegacy={(v) => `${v}p`} onChange={(value) => setDraft({ ...draft, maxHeight: value })}/><NullableNumericSelect label="FPS tùy chỉnh" value={draft.customFps} options={QUALITY_CUSTOM_FPS_OPTIONS} formatLegacy={(v) => `${v} FPS`} onChange={(value) => setDraft({ ...draft, customFps: value })}/><NumericSelect label="CRF Bộ xử lý trung tâm" value={draft.crf} options={QUALITY_CRF_OPTIONS} formatLegacy={(v) => v} onChange={(value) => setDraft({ ...draft, crf: value })}/><NumericSelect label="CQ NVENC" value={draft.cq} options={QUALITY_CQ_OPTIONS} formatLegacy={(v) => v} onChange={(value) => setDraft({ ...draft, cq: value })}/><Text label="Mức tối ưu mã hóa" value={draft.preset} onChange={(value) => setDraft({ ...draft, preset: value })}/><Text label="Định dạng điểm ảnh" value={draft.pixelFormat} onChange={(value) => setDraft({ ...draft, pixelFormat: value })}/><Select label="HDR" value={draft.hdrMode} onChange={(value) => setDraft({ ...draft, hdrMode: value as QualityProfile['hdrMode'] })} options={[['auto','Tự động'],['keep','Giữ dải sáng HDR'],['tonemap_sdr','Chuyển SDR'],['forbid','Không HDR']]}/><Select label="Âm thanh" value={draft.audioMode} onChange={(value) => setDraft({ ...draft, audioMode: value as QualityProfile['audioMode'] })} options={[['copy_if_compatible','Sao chép nếu tương thích'],['aac_256','AAC 256k'],['aac_320','AAC 320k'],['mute','Tắt âm thanh'],['silent','Đường âm thanh im lặng']]}/><NumericSelect label="Tần số lấy mẫu" value={draft.sampleRate} options={QUALITY_SAMPLE_RATE_OPTIONS} formatLegacy={(v) => `${formatLegacyIntegerVi(v)} Hz`} onChange={(value) => setDraft({ ...draft, sampleRate: value })}/><Toggle label="Cho phép phóng lớn" checked={draft.allowUpscale} onChange={(value) => setDraft({ ...draft, allowUpscale: value })}/><Toggle label="Ép âm thanh nổi" checked={draft.forceStereo} onChange={(value) => setDraft({ ...draft, forceStereo: value })}/></Grid>
    <button className="btn btn-primary mt-5" onClick={() => void saveDraft()}><Save size={17}/>Lưu cấu hình chất lượng</button>
  </Block>;
}

export function Storage({ settings, patch }: { settings: AppSettings; patch: Patch }): React.JSX.Element {
  return <Block title="Thư mục và bộ nhớ đệm" icon={HardDrive}><div className="space-y-4"><FolderField label="Thư mục nguồn mặc định" value={settings.defaultSourceFolder} onChange={(value) => patch('defaultSourceFolder', value)}/><FolderField label="Thư mục tạm mặc định" warnIfSharedTemp value={settings.defaultTempFolder} onChange={(value) => patch('defaultTempFolder', value)}/><FolderField label="Thư mục đầu ra mặc định" value={settings.defaultOutputFolder} onChange={(value) => patch('defaultOutputFolder', value)}/><Grid><Select label="Sau khi ghép xong video thành phẩm" hint="Các video nguồn được chuyển vào Thùng rác (tự động giữ nguyên video đang dùng ở danh sách khác hoặc trong dự án CapCut). Nếu sau này bạn dán lại các liên kết này để ghép mới, Tubmedia sẽ tải lại từ mạng." value={settings.postMergeSourceCleanupMode ?? 'ask'} onChange={(value) => patch('postMergeSourceCleanupMode', value as AppSettings['postMergeSourceCleanupMode'])} options={[['ask','Luôn hỏi (mặc định)'],['auto_trash','Luôn tự dọn (vào Thùng rác)'],['keep','Luôn giữ']]}/><Select label="Chính sách lưu nguồn" value={settings.sourceCachePolicy} onChange={(value) => patch('sourceCachePolicy', value as AppSettings['sourceCachePolicy'])} options={[['forever','Giữ vĩnh viễn'],['days','Giữ theo số ngày'],['project_complete','Xóa khi hoàn tất'],['manual','Chỉ xóa thủ công']]}/><NumericSelect label="Số ngày giữ bộ nhớ đệm" value={settings.sourceCacheDays} options={RETENTION_DAYS_SELECT_OPTIONS} formatLegacy={(v) => `${v} ngày`} onChange={(value) => patch('sourceCacheDays', value)}/></Grid></div></Block>;
}
export function Verification({ settings, patch }: { settings: AppSettings; patch: Patch }): React.JSX.Element { return <Block title="Kiểm tra tệp và nhật ký" icon={ShieldCheck} info="Tệp lỗi được giữ trong khu cách ly để bảo vệ thành phẩm; Tubmedia không tự xóa khu cách ly — xem và xóa ở Dọn dẹp máy. Kiểm tra chuyên sâu giải mã toàn bộ tệp."><Grid><Select label="Mức kiểm tra mặc định" value={settings.verificationLevel} onChange={(value) => patch('verificationLevel', value as AppSettings['verificationLevel'])} options={[['fast','Nhanh'],['standard','Tiêu chuẩn'],['deep','Chuyên sâu']]}/><NumericSelect label="Giữ nhật ký" value={settings.logRetentionDays} options={RETENTION_DAYS_SELECT_OPTIONS} formatLegacy={(v) => `${v} ngày`} onChange={(value) => patch('logRetentionDays', value)}/><NumericSelect label="Làm mới giao diện" value={settings.progressRefreshMs} options={PROGRESS_REFRESH_MS_SELECT_OPTIONS} formatLegacy={(v) => `${v} ms`} onChange={(value) => patch('progressRefreshMs', value)}/></Grid></Block>; }
export function UpdateSettings({ settings, patch }: { settings: AppSettings; patch: Patch }): React.JSX.Element { return <Block title="Cập nhật công cụ và ứng dụng" icon={Wrench} info="Bản cài đặt phát hành sẽ tự đọc máy chủ cập nhật đã đóng gói. Trường URL bên dưới chỉ dùng khi cần đổi sang máy chủ HTTPS riêng mà không build lại ứng dụng. Khuyến nghị: để trống URL tùy chọn và build bản phát hành bằng npm.cmd run release:windows — khi đó latest.yml/beta.yml và blockmap được tạo đồng bộ với installer."><Grid><Text label="Địa chỉ danh sách cập nhật công cụ (cũ, không bắt buộc)" value={settings.toolManifestUrl} onChange={(value) => patch('toolManifestUrl', value)}/><Text label="Máy chủ cập nhật ứng dụng tùy chọn (HTTPS)" value={settings.appFeedUrl} onChange={(value) => patch('appFeedUrl', value)}/><Select label="Kênh cập nhật công cụ" value={settings.toolUpdateChannel} onChange={(value) => patch('toolUpdateChannel', value as AppSettings['toolUpdateChannel'])} options={[['stable','Ổn định'],['beta','Thử nghiệm']]}/><Select label="Kênh cập nhật ứng dụng" value={settings.appUpdateChannel} onChange={(value) => patch('appUpdateChannel', value as AppSettings['appUpdateChannel'])} options={[['stable','Ổn định'],['beta','Thử nghiệm']]}/><Toggle label="Tự kiểm tra cập nhật công cụ" checked={settings.autoCheckToolUpdates} onChange={(value) => patch('autoCheckToolUpdates', value)}/><Toggle label="Tự kiểm tra cập nhật ứng dụng khi khởi động và mỗi 6 giờ" checked={settings.autoCheckAppUpdates} onChange={(value) => patch('autoCheckAppUpdates', value)}/></Grid></Block>; }

function Block({ title, icon: Icon, info, children }: { title: string; icon: LucideIcon; info?: string; children: ReactNode }): React.JSX.Element { return <div><h2 className="mb-5 flex items-center gap-2 text-lg font-black"><Icon size={20} style={{ color: 'var(--accent)' }}/>{title}{info && <InfoHint text={info}/>}</h2>{children}</div>; }
function Grid({ children }: { children: ReactNode }): React.JSX.Element { return <div className="grid gap-4 lg:grid-cols-2">{children}</div>; }
function Text({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (value: string) => void; placeholder?: string }): React.JSX.Element { return <label><span className="label">{label}</span><input className="input" value={value} placeholder={placeholder} onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value)}/></label>; }
function NumericSelect({ label, value, options, formatLegacy, onChange }: { label: string; value: number; options: ReadonlyArray<SelectOption>; formatLegacy: (raw: string) => string; onChange: (value: number) => void }): React.JSX.Element {
  const stringValue = Number.isFinite(value) ? String(value) : options[0]?.[0] ?? '0';
  return <Select label={label} value={stringValue} options={withSavedSelectOption(options, stringValue, formatLegacy)} onChange={(next) => onChange(Number(next))}/>;
}
function NullableNumericSelect({ label, value, options, formatLegacy, onChange }: { label: string; value: number | null; options: ReadonlyArray<SelectOption>; formatLegacy: (raw: string) => string; onChange: (value: number | null) => void }): React.JSX.Element {
  const stringValue = value !== null && Number.isFinite(value) ? String(value) : '';
  return <Select label={label} value={stringValue} options={withSavedSelectOption(options, stringValue, formatLegacy)} onChange={(next) => onChange(next === '' ? null : Number(next))}/>;
}
function Select({ label, value, onChange, options, hint }: { label: string; value: string; onChange: (value: string) => void; options: Array<[string,string]>; hint?: string }): React.JSX.Element { return <label><span className="label">{label}{hint ? <InfoHint text={hint}/> : null}</span><select className="select" value={value} onChange={(event: ChangeEvent<HTMLSelectElement>) => onChange(event.target.value)}>{options.map(([optionValue, optionLabel]) => <option key={optionValue} value={optionValue}>{optionLabel}</option>)}</select></label>; }
function Toggle({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (value: boolean) => void; hint?: string }): React.JSX.Element { return <label className="flex items-center justify-between rounded-xl border p-3" style={{ borderColor: 'var(--border)', background: 'var(--panel2)' }}><span className="text-sm font-bold">{label}{hint ? <InfoHint text={hint}/> : null}</span><input type="checkbox" checked={checked} onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.target.checked)} className="h-5 w-5 accent-blue-500"/></label>; }
function Row({ a, b }: { a: string; b: string }): React.JSX.Element { return <div className="flex justify-between gap-3"><span style={{ color: 'var(--muted)' }}>{a}</span><b className="text-right">{b}</b></div>; }
