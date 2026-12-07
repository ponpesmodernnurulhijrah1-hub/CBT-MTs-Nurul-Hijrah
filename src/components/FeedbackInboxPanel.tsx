import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCheck,
  MessageSquare,
  RefreshCw,
  Reply,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { StudentFeedback, StudentFeedbackRecipient } from '../types/cbt';
import {
  MAX_FEEDBACK_REPLY_LENGTH,
  RATING_LABELS,
  countUnreadFeedbacksForRole,
  filterFeedbacks,
  isFeedbackReadByRole,
  summarizeFeedbackStats,
} from '../utils/feedbackUtils';

interface FeedbackInboxPanelProps {
  role: 'guru' | 'admin';
  actorName: string;
  feedbacks: StudentFeedback[];
  subjects: string[];
  lockedSubject?: string;
  onMarkRead: (feedbackId: string) => Promise<void>;
  onMarkAllRead: (feedbackIds: string[]) => Promise<void>;
  onReplyFeedback: (feedbackId: string, replyText: string) => Promise<void>;
  onDeleteFeedback: (feedbackId: string) => Promise<void>;
  onForceSync?: () => Promise<void>;
}

function formatFeedbackTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const FeedbackInboxPanel: React.FC<FeedbackInboxPanelProps> = ({
  role,
  actorName,
  feedbacks,
  subjects,
  lockedSubject,
  onMarkRead,
  onMarkAllRead,
  onReplyFeedback,
  onDeleteFeedback,
  onForceSync,
}) => {
  const [search, setSearch] = useState('');
  const [mapelFilter, setMapelFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'UNREAD' | 'READ' | 'REPLIED'>('ALL');
  const [ratingFilter, setRatingFilter] = useState<'ALL' | 'HIGH' | 'LOW'>('ALL');
  const [recipientFilter, setRecipientFilter] = useState<'ALL' | StudentFeedbackRecipient>('ALL');

  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [replyError, setReplyError] = useState<string | null>(null);
  const [savingReplyId, setSavingReplyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [syncingNow, setSyncingNow] = useState(false);

  const effectiveMapelFilter = lockedSubject || mapelFilter;

  const stats = useMemo(() => summarizeFeedbackStats(feedbacks), [feedbacks]);
  const unreadCount = useMemo(
    () =>
      countUnreadFeedbacksForRole({
        feedbacks,
        role,
        teacherSubjects: lockedSubject ? [lockedSubject] : undefined,
      }),
    [feedbacks, role, lockedSubject]
  );

  const filteredFeedbacks = useMemo(
    () =>
      filterFeedbacks({
        feedbacks,
        role,
        mapelFilter: effectiveMapelFilter,
        statusFilter,
        ratingFilter,
        recipientFilter,
        search,
      }),
    [
      feedbacks,
      role,
      effectiveMapelFilter,
      statusFilter,
      ratingFilter,
      recipientFilter,
      search,
    ]
  );

  const unreadIdsInView = useMemo(
    () =>
      filteredFeedbacks
        .filter((f) => !isFeedbackReadByRole(f, role))
        .map((f) => f.id),
    [filteredFeedbacks, role]
  );

  const availableSubjectOptions = useMemo(() => {
    const fromFeedbacks = feedbacks.map((f) => f.mataPelajaran).filter(Boolean);
    return Array.from(new Set([...subjects, ...fromFeedbacks]));
  }, [subjects, feedbacks]);

  const handleOpenReply = (item: StudentFeedback) => {
    setReplyTargetId(item.id);
    setReplyDraft(item.tanggapan || '');
    setReplyError(null);
    if (!isFeedbackReadByRole(item, role)) {
      void onMarkRead(item.id);
    }
  };

  const handleSaveReply = async (e: React.FormEvent, item: StudentFeedback) => {
    e.preventDefault();
    if (savingReplyId) return;
    const trimmed = replyDraft.trim();
    if (!trimmed) {
      setReplyError('Tuliskan tanggapan sebelum menyimpan.');
      return;
    }
    setReplyError(null);
    setSavingReplyId(item.id);
    try {
      await onReplyFeedback(item.id, trimmed);
      setReplyTargetId(null);
      setReplyDraft('');
    } catch (err) {
      setReplyError(
        err instanceof Error && err.message ? err.message : 'Gagal menyimpan tanggapan.'
      );
    } finally {
      setSavingReplyId(null);
    }
  };

  const handleRefreshSync = async () => {
    if (!onForceSync || syncingNow) return;
    setSyncingNow(true);
    try {
      await onForceSync();
    } finally {
      window.setTimeout(() => setSyncingNow(false), 350);
    }
  };

  return (
    <div className="space-y-6 panel-enter" data-testid="feedback-inbox-panel">
      {/* Top 3-KPI Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="surface-card p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-600">Total Pendapat Siswa</span>
            <MessageSquare className="h-4 w-4 text-emerald-700 shrink-0" />
          </div>
          <p
            data-testid="feedback-total-count"
            className="mt-2 font-mono-tabular text-2xl font-bold text-slate-900"
          >
            {stats.total}
          </p>
          <p className="mt-1 text-[11px] text-slate-600">
            Tersinkron otomatis setelah siswa selesai ujian
          </p>
        </div>

        <div className="surface-card p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-600">Rata-Rata Penilaian</span>
            <Star className="h-4 w-4 text-amber-500 fill-amber-400 shrink-0" />
          </div>
          <p className="mt-2 font-mono-tabular text-2xl font-bold text-slate-900">
            {stats.total > 0 ? `${stats.averageRating.toFixed(1)} / 5.0` : '—'}
          </p>
          <p className="mt-1 font-mono-tabular text-[11px] text-slate-600">
            {stats.repliedCount} sudah diberi tanggapan
          </p>
        </div>

        <div className="surface-card p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-600">Belum Dibaca</span>
            <CheckCheck className="h-4 w-4 text-emerald-700 shrink-0" />
          </div>
          <p
            data-testid="feedback-unread-count"
            className={`mt-2 font-mono-tabular text-2xl font-bold ${
              unreadCount > 0 ? 'text-emerald-800' : 'text-slate-900'
            }`}
          >
            {unreadCount}
          </p>
          <p className="mt-1 text-[11px] text-slate-600">
            Status baca {role === 'admin' ? 'Admin' : 'Guru'} tersimpan lintas perangkat
          </p>
        </div>
      </div>

      {/* Filter Bar & Actions */}
      <div className="surface-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">
              Umpan Balik &amp; Pendapat Siswa Setelah Ujian
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              {role === 'guru'
                ? `Menampilkan masukan siswa untuk mata pelajaran ${lockedSubject || 'Anda'} (selain pesan khusus Admin).`
                : 'Seluruh masukan, penilaian, dan saran siswa dari semua mata pelajaran tampil langsung secara real-time.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {unreadIdsInView.length > 0 && (
              <button
                type="button"
                data-testid="feedback-mark-all-read-btn"
                onClick={() => void onMarkAllRead(unreadIdsInView)}
                className="btn-press min-h-[40px] inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/50 bg-emerald-500/15 px-3.5 py-2 text-xs font-bold text-emerald-900 hover:bg-emerald-500/25 whitespace-nowrap shrink-0"
              >
                <CheckCheck className="h-4 w-4 text-emerald-700" />
                <span>Tandai Semua Dibaca ({unreadIdsInView.length})</span>
              </button>
            )}
            {onForceSync && (
              <button
                type="button"
                onClick={handleRefreshSync}
                disabled={syncingNow}
                className="btn-press min-h-[40px] inline-flex items-center gap-1.5 rounded-xl border border-white/75 bg-white/70 px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-white disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 text-emerald-700 ${syncingNow ? 'animate-spin' : ''}`} />
                <span>{syncingNow ? 'Menyinkronkan...' : 'Segarkan'}</span>
              </button>
            )}
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari siswa, kelas, judul ujian, atau isi pendapat..."
              aria-label="Cari umpan balik siswa"
              className="glass-input w-full rounded-xl pl-10 pr-8 py-2 text-xs text-slate-900"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="Bersihkan pencarian umpan balik"
                className="btn-press absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1 text-slate-500 hover:text-slate-800"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div
            className={`grid grid-cols-1 sm:grid-cols-2 ${
              lockedSubject ? 'lg:grid-cols-3' : 'lg:grid-cols-4'
            } gap-2.5`}
          >
            {!lockedSubject && (
              <select
                value={mapelFilter}
                onChange={(e) => setMapelFilter(e.target.value)}
                aria-label="Filter mata pelajaran umpan balik"
                className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium text-slate-800"
              >
                <option value="ALL">Semua Mata Pelajaran</option>
                {availableSubjectOptions.map((subj) => (
                  <option key={subj} value={subj}>
                    {subj}
                  </option>
                ))}
              </select>
            )}

            <select
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'ALL' | 'UNREAD' | 'READ' | 'REPLIED')
              }
              aria-label="Filter status baca umpan balik"
              className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium text-slate-800"
            >
              <option value="ALL">Semua Status</option>
              <option value="UNREAD">Belum Dibaca</option>
              <option value="READ">Sudah Dibaca</option>
              <option value="REPLIED">Sudah Ditanggapi</option>
            </select>

            <select
              value={ratingFilter}
              onChange={(e) => setRatingFilter(e.target.value as 'ALL' | 'HIGH' | 'LOW')}
              aria-label="Filter penilaian bintang"
              className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium text-slate-800"
            >
              <option value="ALL">Semua Rating</option>
              <option value="HIGH">Baik (4–5 Bintang)</option>
              <option value="LOW">Perlu Perhatian (1–3)</option>
            </select>

            <select
              value={recipientFilter}
              onChange={(e) =>
                setRecipientFilter(e.target.value as 'ALL' | StudentFeedbackRecipient)
              }
              aria-label="Filter tujuan penerima"
              className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium text-slate-800"
            >
              <option value="ALL">Semua Tujuan</option>
              <option value="Guru & Admin">Guru &amp; Admin</option>
              <option value="Guru Mapel">Guru Mapel</option>
              {role === 'admin' && <option value="Admin">Khusus Admin</option>}
            </select>
          </div>
        </div>

        {/* Feedback Items List */}
        {filteredFeedbacks.length === 0 ? (
          <div className="glass-subtle rounded-2xl p-8 text-center">
            <MessageSquare className="mx-auto h-8 w-8 text-slate-400" />
            <p className="mt-2 text-sm font-semibold text-slate-800">
              {feedbacks.length === 0
                ? 'Belum ada pendapat atau masukan dari siswa.'
                : 'Tidak ada umpan balik yang sesuai dengan filter.'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Pendapat yang dikirim siswa setelah menyelesaikan ujian akan muncul secara otomatis di sini.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/55">
            {filteredFeedbacks.map((item) => {
              const isRead = isFeedbackReadByRole(item, role);
              const isReplying = replyTargetId === item.id;
              const isConfirmingDelete = confirmDeleteId === item.id;

              return (
                <article
                  key={item.id}
                  data-testid={`feedback-item-${item.id}`}
                  className={`py-4 first:pt-1 last:pb-1 transition-colors ${
                    !isRead ? 'bg-emerald-50/40 -mx-3 px-3 rounded-2xl' : ''
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <h3 className="font-display text-sm font-bold text-slate-900">
                          {item.namaSiswa}
                        </h3>
                        <span className="text-xs text-slate-400" aria-hidden="true">
                          &middot;
                        </span>
                        <span className="text-xs font-medium text-slate-700">{item.kelas}</span>
                        <span className="text-xs text-slate-400" aria-hidden="true">
                          &middot;
                        </span>
                        <span className="text-xs font-semibold text-emerald-800">
                          {item.mataPelajaran}
                        </span>
                        {!isRead && (
                          <>
                            <span className="text-xs text-slate-400" aria-hidden="true">
                              &middot;
                            </span>
                            <span className="text-[11px] font-bold text-emerald-700">
                              Belum Dibaca
                            </span>
                          </>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600">
                        <span>{item.judulUjian}</span>
                        <span aria-hidden="true">&middot;</span>
                        <span>Topik: {item.kategori}</span>
                        <span aria-hidden="true">&middot;</span>
                        <span>Untuk: {item.tujuan}</span>
                        <span aria-hidden="true">&middot;</span>
                        <span className="font-mono-tabular">{formatFeedbackTime(item.createdAt)}</span>
                      </div>
                    </div>

                    {/* Star Rating & Numerical Display */}
                    <div className="flex items-center gap-2 shrink-0">
                      <div
                        className="flex items-center gap-0.5"
                        aria-label={`Penilaian ${item.rating} dari 5 bintang`}
                      >
                        {[1, 2, 3, 4, 5].map((star) => (
                          <Star
                            key={star}
                            className={`h-3.5 w-3.5 ${
                              star <= item.rating
                                ? 'text-amber-500 fill-amber-400'
                                : 'text-slate-300'
                            }`}
                          />
                        ))}
                      </div>
                      <span className="font-mono-tabular text-xs font-bold text-slate-800">
                        {item.rating}/5
                      </span>
                      <span className="hidden sm:inline text-[11px] text-slate-500">
                        ({RATING_LABELS[item.rating] || 'Baik'})
                      </span>
                    </div>
                  </div>

                  {/* Student Message Body */}
                  <p className="mt-2.5 text-sm leading-relaxed text-slate-800 whitespace-pre-wrap break-words">
                    {item.pesan}
                  </p>

                  {/* Existing Staff Response */}
                  {item.tanggapan && !isReplying && (
                    <div className="glass-subtle mt-3 rounded-xl px-3.5 py-2.5 text-xs">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
                        <span className="font-bold text-emerald-800">
                          Tanggapan {item.ditanggapiOleh || actorName}
                        </span>
                        {item.ditanggapiPada && (
                          <>
                            <span aria-hidden="true">&middot;</span>
                            <span className="font-mono-tabular">
                              {formatFeedbackTime(item.ditanggapiPada)}
                            </span>
                          </>
                        )}
                      </div>
                      <p className="mt-1 text-slate-800 whitespace-pre-wrap break-words">
                        {item.tanggapan}
                      </p>
                    </div>
                  )}

                  {/* Inline Reply Editor */}
                  {isReplying && (
                    <form
                      onSubmit={(e) => handleSaveReply(e, item)}
                      className="mt-3 space-y-2 rounded-2xl border border-white/75 bg-white/60 p-3.5"
                    >
                      <label
                        htmlFor={`reply-input-${item.id}`}
                        className="block text-xs font-semibold text-slate-800"
                      >
                        Tanggapan / Catatan Tindak Lanjut ({actorName})
                      </label>
                      <textarea
                        id={`reply-input-${item.id}`}
                        rows={2}
                        maxLength={MAX_FEEDBACK_REPLY_LENGTH}
                        value={replyDraft}
                        onChange={(e) => setReplyDraft(e.target.value)}
                        placeholder="Tuliskan tanggapan atau catatan evaluasi..."
                        className="glass-input w-full rounded-xl px-3 py-2 text-xs text-slate-900"
                      />
                      {replyError && (
                        <p className="text-[11px] font-semibold text-red-700">{replyError}</p>
                      )}
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setReplyTargetId(null);
                            setReplyDraft('');
                            setReplyError(null);
                          }}
                          className="btn-press min-h-[36px] rounded-xl border border-white/75 bg-white/70 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-white whitespace-nowrap"
                        >
                          Batal
                        </button>
                        <button
                          type="submit"
                          disabled={savingReplyId === item.id}
                          className="btn-press min-h-[36px] rounded-xl bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-60 whitespace-nowrap"
                        >
                          {savingReplyId === item.id ? 'Menyimpan...' : 'Simpan & Sinkronkan'}
                        </button>
                      </div>
                    </form>
                  )}

                  {/* Item Action Strip */}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {!isRead && (
                      <button
                        type="button"
                        data-testid={`feedback-mark-read-${item.id}`}
                        onClick={() => void onMarkRead(item.id)}
                        className="btn-press min-h-[36px] inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/50 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-900 hover:bg-emerald-500/25 whitespace-nowrap"
                      >
                        <Check className="h-3.5 w-3.5 text-emerald-700" />
                        <span>Tandai Dibaca</span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid={`feedback-reply-btn-${item.id}`}
                      onClick={() => handleOpenReply(item)}
                      className="btn-press min-h-[36px] inline-flex items-center gap-1.5 rounded-xl border border-white/75 bg-white/70 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-white whitespace-nowrap"
                    >
                      <Reply className="h-3.5 w-3.5 text-emerald-700" />
                      <span>{item.tanggapan ? 'Edit Tanggapan' : 'Beri Tanggapan'}</span>
                    </button>

                    {!isConfirmingDelete ? (
                      <button
                        type="button"
                        data-testid={`feedback-delete-btn-${item.id}`}
                        onClick={() => setConfirmDeleteId(item.id)}
                        aria-label={`Hapus umpan balik dari ${item.namaSiswa}`}
                        className="btn-press min-h-[36px] inline-flex items-center gap-1.5 rounded-xl border border-red-300/60 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-500/20 whitespace-nowrap"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Hapus</span>
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`feedback-confirm-delete-${item.id}`}
                          onClick={async () => {
                            await onDeleteFeedback(item.id);
                            setConfirmDeleteId(null);
                          }}
                          className="btn-press min-h-[36px] rounded-xl bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700 whitespace-nowrap"
                        >
                          Konfirmasi Hapus
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="btn-press min-h-[36px] rounded-xl border border-white/75 bg-white/70 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-white whitespace-nowrap"
                        >
                          Batal
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
