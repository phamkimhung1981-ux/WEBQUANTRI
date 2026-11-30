import React, { useEffect, useState } from 'react';
import { useAuth } from '../store/AuthContext';
import { useAppContext } from '../store/AppContext';
import { Card } from '../components/ui/Card';
import Avatar from '../components/ui/Avatar';
import AvatarModal from '../components/profile/AvatarModal';
import BackButton from '../components/ui/BackButton';
import { CURRENT_SYSTEM_VERSION, LAST_UPDATED, SYSTEM_BUILD_TIME, SYSTEM_COMMIT_SHA, SYSTEM_ENV } from '../version';
import {
  formatSyncTimestamp,
  getFirestoreUsageMetrics,
  getQuotaManagerState,
  resetSessionUsageMetrics,
  subscribeFirestoreUsage,
  subscribeQuotaManager,
  FirestoreQuotaState,
  FirestoreUsageMetrics,
  ModuleUsageStat
} from '../utils/firestoreQuotaManager';
import { 
  User, 
  Camera, 
  Save, 
  CheckCircle2, 
  School,
  Database,
  Calendar,
  RefreshCw,
  GitBranch,
  Clock,
  Activity,
  AlertTriangle,
  ExternalLink,
  RotateCcw
} from 'lucide-react';

export default function Settings() {
  const { user, updateUser, refreshPermissions } = useAuth();
  const { updateTeacher } = useAppContext();
  const [isAvatarModalOpen, setIsAvatarModalOpen] = useState(false);
  const [name, setName] = useState(user?.name || 'System Admin');
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [quotaState, setQuotaState] = useState<FirestoreQuotaState>(() => getQuotaManagerState());
  const [usageMetrics, setUsageMetrics] = useState<FirestoreUsageMetrics>(() => getFirestoreUsageMetrics());
  const [isSyncingNow, setIsSyncingNow] = useState(false);

  useEffect(() => {
    const unsubQuota = subscribeQuotaManager(setQuotaState);
    const unsubUsage = subscribeFirestoreUsage(setUsageMetrics);
    return () => {
      unsubQuota();
      unsubUsage();
    };
  }, []);

  const topModules = (Object.values(usageMetrics.byModule) as ModuleUsageStat[])
    .sort((a, b) => (b.reads + b.writes) - (a.reads + a.writes))
    .slice(0, 8);

  const handleManualSync = async () => {
    setIsSyncingNow(true);
    try {
      await refreshPermissions({ manual: true });
    } finally {
      setIsSyncingNow(false);
    }
  };

  const handleSaveAvatar = async (newAvatarUrl: string) => {
    await updateUser({ avatar: newAvatarUrl });
    if (user?.id && user.id !== 'admin') {
      updateTeacher(user.id, { avatar: newAvatarUrl });
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setSaveSuccess(false);

    try {
      await updateUser({ name });
      if (user?.id && user.id !== 'admin') {
        updateTeacher(user.id, { name });
      }
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 3000);
    } catch (err) {
      console.error(err);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="p-4 sm:p-6 max-w-4xl mx-auto space-y-6">
      <div className="flex items-center">
        <BackButton />
      </div>
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Cài đặt & Hồ sơ cá nhân</h1>
        <p className="text-sm text-slate-500 mt-1">
          Quản lý tài khoản, cập nhật ảnh đại diện và xem thông tin hệ thống THPT Sơn Lương
        </p>
      </div>

      {saveSuccess && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-sm flex items-center gap-2 animate-in fade-in">
          <CheckCircle2 size={18} className="text-emerald-600 flex-shrink-0" />
          <span>Thông tin hồ sơ và ảnh đại diện đã được cập nhật thành công!</span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {/* Left Column: Avatar & Basic Info */}
        <Card className="p-6 flex flex-col items-center text-center space-y-4 md:col-span-1">
          <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
            Ảnh đại diện
          </span>

          <div className="relative group">
            <Avatar
              src={user?.avatar}
              name={user?.name || 'User'}
              size="2xl"
              editable={true}
              onEdit={() => setIsAvatarModalOpen(true)}
              className="ring-4 ring-slate-100 shadow-md"
            />
          </div>

          <div>
            <h3 className="text-base font-bold text-slate-900">{user?.name || 'System Admin'}</h3>
            <p className="text-xs text-blue-600 font-semibold mt-0.5">Chức vụ: {user?.role || 'BGH'}</p>
            <p className="text-xs text-slate-400 mt-0.5">Tài khoản: @{user?.username || 'admin'}</p>
          </div>

          <button
            type="button"
            onClick={() => setIsAvatarModalOpen(true)}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold rounded-xl transition-colors border border-blue-200"
          >
            <Camera size={15} />
            Đổi ảnh đại diện
          </button>

          <div className="text-[11px] text-slate-400 leading-relaxed px-2">
            Hỗ trợ tải ảnh từ máy tính, dán URL ảnh hoặc chọn từ các mẫu ảnh đại diện có sẵn.
          </div>
        </Card>

        {/* Right Column: Profile Form & System Details */}
        <div className="md:col-span-2 space-y-6">
          <Card className="p-6">
            <h2 className="text-base font-bold text-slate-900 mb-4 flex items-center gap-2">
              <User size={18} className="text-blue-600" />
              Thông tin cá nhân
            </h2>

            <form onSubmit={handleSaveProfile} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                  Họ và tên hiển thị
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-3.5 py-2.5 border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  placeholder="Nhập họ và tên..."
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                    Tên đăng nhập
                  </label>
                  <input
                    type="text"
                    disabled
                    value={user?.username || 'admin'}
                    className="w-full px-3.5 py-2.5 border border-slate-200 rounded-xl text-sm bg-slate-50 text-slate-500 cursor-not-allowed"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                    Vai trò / Phân quyền
                  </label>
                  <input
                    type="text"
                    disabled
                    value={user?.role || 'BGH'}
                    className="w-full px-3.5 py-2.5 border border-slate-200 rounded-xl text-sm bg-slate-50 text-slate-500 cursor-not-allowed"
                  />
                </div>
              </div>

              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={isSaving}
                  className="inline-flex items-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition-colors shadow-sm shadow-blue-500/30"
                >
                  <Save size={15} />
                  {isSaving ? 'Đang lưu...' : 'Lưu thông tin cá nhân'}
                </button>
              </div>
            </form>
          </Card>

          {/* School & System Info */}
          <Card className="p-6">
            <h2 className="text-base font-bold text-slate-900 mb-4 flex items-center gap-2">
              <School size={18} className="text-blue-600" />
              Thông tin đơn vị & Hệ thống
            </h2>

            <div className="space-y-3 text-sm">
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500">Tên hệ thống</span>
                <span className="font-bold text-slate-900">
                  Hệ Thống Quản Lý Giáo Viên THPT Sơn Lương
                </span>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500">Đơn vị trường</span>
                <span className="font-medium text-slate-800">
                  Trường THPT Sơn Lương
                </span>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500">Năm học</span>
                <span className="font-medium text-slate-800 flex items-center gap-1.5">
                  <Calendar size={14} className="text-slate-400" /> 2025 - 2026
                </span>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500">Website Production</span>
                <a 
                  href="https://webquanlythptsonluong.vercel.app/" 
                  target="_blank" 
                  rel="noopener noreferrer" 
                  className="font-bold text-blue-600 hover:text-blue-800 hover:underline flex items-center gap-1 text-xs sm:text-sm"
                >
                  webquanlythptsonluong.vercel.app
                </a>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500">Phiên bản hệ thống</span>
                <span className="font-extrabold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-200 text-xs">
                  {CURRENT_SYSTEM_VERSION} ({LAST_UPDATED})
                </span>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500 flex items-center gap-1">
                  <Clock size={13} className="text-slate-400" />
                  Thời điểm Build
                </span>
                <span className="font-mono text-xs text-slate-700">
                  {SYSTEM_BUILD_TIME.substring(0, 19).replace('T', ' ')} UTC
                </span>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500 flex items-center gap-1">
                  <GitBranch size={13} className="text-slate-400" />
                  Mã Commit / Build ID
                </span>
                <span className="font-mono text-xs text-slate-700 bg-slate-100 px-2 py-0.5 rounded">
                  {SYSTEM_COMMIT_SHA}
                </span>
              </div>
              <div className="flex justify-between py-2 border-b border-slate-100">
                <span className="text-slate-500">Môi trường</span>
                <span className={`font-bold text-xs px-2 py-0.5 rounded ${SYSTEM_ENV === 'production' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'}`}>
                  {SYSTEM_ENV.toUpperCase()}
                </span>
              </div>
              <div className="flex flex-col py-2 border-b border-slate-100 gap-1">
                <div className="flex justify-between items-center">
                  <span className="text-slate-500 flex items-center gap-1.5">
                    <Database size={13} className="text-slate-400" />
                    Cơ sở dữ liệu đám mây
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                    <CheckCircle2 size={12} /> Đang kết nối Realtime
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 font-mono bg-slate-50 p-2 rounded-lg border border-slate-200/80 space-y-0.5 mt-1">
                  <div><strong>Firebase Project:</strong> windy-system-q9v0l</div>
                  <div className="truncate"><strong>Firestore DB ID:</strong> ai-studio-hthngqunlgiovint-0d69b880-7502-4902-b08f-94cb8fcead53</div>
                  <div><strong>Khu vực / Trạng thái:</strong> asia-southeast1 • Dùng chung DEV & Vercel</div>
                </div>
              </div>

              <div className="pt-3 space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    if (typeof window !== 'undefined') {
                      try {
                        const keysToRemove: string[] = [];
                        for (let i = 0; i < localStorage.length; i++) {
                          const k = localStorage.key(i);
                          if (
                            k &&
                            !k.includes('user') &&
                            !k.includes('auth') &&
                            !k.includes('login') &&
                            !k.includes('seeded') &&
                            !k.includes('firestore_usage')
                          ) {
                            keysToRemove.push(k);
                          }
                        }
                        keysToRemove.forEach(k => localStorage.removeItem(k));
                      } catch {}

                      if ('serviceWorker' in navigator) {
                        navigator.serviceWorker.getRegistrations().then(registrations => {
                          registrations.forEach(r => r.unregister());
                        });
                      }
                      window.location.reload();
                    }
                  }}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl transition-colors shadow-sm"
                >
                  <RefreshCw size={14} className="text-white" />
                  Đồng bộ máy chủ & Dọn sạch bộ nhớ đệm (Force Resync)
                </button>
                <p className="text-[11px] text-slate-400 text-center leading-normal">
                  Dọn sạch bộ nhớ đệm cũ trên trình duyệt, tải lại dữ liệu mới nhất từ Firestore (giữ nguyên phiên đăng nhập và nhật ký hạn mức).
                </p>
              </div>
            </div>
          </Card>

          {/* Firestore Quota & Usage Monitor */}
          <Card className="p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Activity size={18} className="text-blue-600" />
                Giám sát Hạn mức Cơ sở dữ liệu (Firestore)
              </h2>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border ${
                  usageMetrics.warningLevel === 'exceeded'
                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                    : usageMetrics.warningLevel === 'critical'
                      ? 'bg-orange-50 text-orange-700 border-orange-200'
                      : usageMetrics.warningLevel === 'warning'
                        ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                }`}
              >
                {usageMetrics.warningLevel === 'exceeded'
                  ? 'Vượt hạn mức (Quota Exceeded)'
                  : usageMetrics.warningLevel === 'critical'
                    ? 'Cảnh báo cao'
                    : usageMetrics.warningLevel === 'warning'
                      ? 'Lưu lượng tăng cao'
                      : 'Hoạt động ổn định'}
              </span>
            </div>

            {usageMetrics.warningReason && (
              <div className="mb-4 p-3 rounded-xl border border-amber-200 bg-amber-50 text-amber-900 text-xs flex items-start gap-2">
                <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                <span>{usageMetrics.warningReason}</span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-[11px] font-semibold text-slate-500">Lượt đọc hôm nay</div>
                <div className="text-lg font-extrabold text-slate-900 mt-0.5">
                  {usageMetrics.dailyReads.toLocaleString('vi-VN')}
                </div>
                <div className="text-[10px] text-slate-400">
                  Phiên: {usageMetrics.sessionReads.toLocaleString('vi-VN')} / 50.000 gói miễn phí
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-[11px] font-semibold text-slate-500">Lượt ghi hôm nay</div>
                <div className="text-lg font-extrabold text-slate-900 mt-0.5">
                  {usageMetrics.dailyWrites.toLocaleString('vi-VN')}
                </div>
                <div className="text-[10px] text-slate-400">
                  Phiên: {usageMetrics.sessionWrites.toLocaleString('vi-VN')} / 20.000 gói miễn phí
                </div>
              </div>
              <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200/70">
                <div className="text-[11px] font-semibold text-emerald-700">Tỷ lệ dùng Cache</div>
                <div className="text-lg font-extrabold text-emerald-800 mt-0.5">
                  {usageMetrics.cacheHitRate}%
                </div>
                <div className="text-[10px] text-emerald-700/80">
                  Tiết kiệm {usageMetrics.dailyCacheHits.toLocaleString('vi-VN')} lượt gọi
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-[11px] font-semibold text-slate-500">Lỗi truy cập</div>
                <div className={`text-lg font-extrabold mt-0.5 ${usageMetrics.errorCount > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
                  {usageMetrics.errorCount}
                </div>
                <div className="text-[10px] text-slate-400">
                  Quota errors: {usageMetrics.quotaErrorCount}
                </div>
              </div>
            </div>

            <div className="text-[11px] text-slate-500 mb-4 flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3 py-2 rounded-lg border border-slate-200/70">
              <span>
                Đồng bộ thành công gần nhất:{' '}
                <strong className="text-slate-700">{formatSyncTimestamp(quotaState.lastSyncedAt)}</strong>
              </span>
              <span>Ngày thống kê: <strong className="text-slate-700">{usageMetrics.dateKey}</strong></span>
            </div>

            {topModules.length > 0 && (
              <div className="mb-4">
                <div className="text-xs font-bold text-slate-700 mb-2">
                  Thống kê truy cập theo Module (thiết bị này)
                </div>
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 text-slate-500 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="px-3 py-2">Module / Nhóm dữ liệu</th>
                        <th className="px-3 py-2 text-right">Đọc</th>
                        <th className="px-3 py-2 text-right">Ghi</th>
                        <th className="px-3 py-2 text-right">Cache hit</th>
                        <th className="px-3 py-2 text-right">Lỗi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {topModules.map((m) => (
                        <tr key={m.module} className="hover:bg-slate-50/60">
                          <td className="px-3 py-2 font-medium text-slate-800">{m.module}</td>
                          <td className="px-3 py-2 text-right font-mono text-slate-700">{m.reads.toLocaleString('vi-VN')}</td>
                          <td className="px-3 py-2 text-right font-mono text-slate-700">{m.writes.toLocaleString('vi-VN')}</td>
                          <td className="px-3 py-2 text-right font-mono text-emerald-700">{m.cacheHits.toLocaleString('vi-VN')}</td>
                          <td className={`px-3 py-2 text-right font-mono ${m.errors > 0 ? 'text-rose-600 font-bold' : 'text-slate-400'}`}>
                            {m.errors}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {usageMetrics.recentErrors.length > 0 && (
              <div className="mb-4">
                <div className="text-xs font-bold text-rose-700 mb-1.5">
                  Lỗi truy cập gần đây ({usageMetrics.recentErrors.length})
                </div>
                <div className="max-h-36 overflow-y-auto space-y-1.5 bg-rose-50/50 border border-rose-200/70 rounded-xl p-2.5 text-[11px]">
                  {usageMetrics.recentErrors.slice(0, 6).map((err, idx) => (
                    <div key={`${err.timestamp}-${idx}`} className="flex items-start justify-between gap-2 border-b border-rose-100 last:border-b-0 pb-1 last:pb-0">
                      <span className="text-rose-900">
                        <strong className="font-mono">[{err.code}]</strong> {err.context}: {err.message}
                      </span>
                      <span className="text-rose-500 font-mono shrink-0">
                        {formatSyncTimestamp(err.timestamp).split(' ')[0]}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isSyncingNow}
                onClick={handleManualSync}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-bold transition-colors"
              >
                <RefreshCw size={13} className={isSyncingNow ? 'animate-spin' : ''} />
                {isSyncingNow ? 'Đang kiểm tra...' : 'Thử đồng bộ lại'}
              </button>
              <button
                type="button"
                onClick={() => resetSessionUsageMetrics()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors"
              >
                <RotateCcw size={13} />
                Đặt lại bộ đếm phiên
              </button>
              <a
                href="https://console.firebase.google.com/project/windy-system-q9v0l/firestore/databases/ai-studio-hthngqunlgiovint-0d69b880-7502-4902-b08f-94cb8fcead53/data?openUpgradeDialog=true"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-bold transition-colors ml-auto"
              >
                <ExternalLink size={13} />
                Kiểm tra gói Firebase
              </a>
            </div>
          </Card>
        </div>
      </div>

      <AvatarModal
        isOpen={isAvatarModalOpen}
        onClose={() => setIsAvatarModalOpen(false)}
        currentAvatar={user?.avatar}
        userName={user?.name || 'System Admin'}
        onSave={handleSaveAvatar}
      />
    </div>
  );
}
