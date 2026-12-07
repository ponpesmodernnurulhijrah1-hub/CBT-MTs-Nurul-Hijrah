import type { StudentFeedback, StudentFeedbackRecipient } from '../types/cbt';

export const MAX_FEEDBACKS_RETAINED = 200;
export const MAX_FEEDBACK_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_FEEDBACK_MESSAGE_LENGTH = 1500;
export const MAX_FEEDBACK_REPLY_LENGTH = 1000;

export const FEEDBACK_CATEGORIES = [
  'Kejelasan Soal',
  'Kenyamanan Aplikasi',
  'Pelaksanaan Ujian',
  'Saran untuk Guru & Admin',
] as const;

export const FEEDBACK_RECIPIENTS: ReadonlyArray<{
  value: StudentFeedbackRecipient;
  label: string;
}> = [
  { value: 'Guru & Admin', label: 'Guru & Admin' },
  { value: 'Guru Mapel', label: 'Khusus Guru Mapel' },
  { value: 'Admin', label: 'Khusus Admin' },
];

export const RATING_LABELS: Record<number, string> = {
  1: 'Perlu Banyak Perbaikan',
  2: 'Kurang Memuaskan',
  3: 'Cukup Baik',
  4: 'Baik & Lancar',
  5: 'Sangat Puas',
};

export interface CreateFeedbackInput {
  id?: string;
  examId: string;
  resultId?: string;
  namaSiswa: string;
  noPeserta?: string;
  kelas: string;
  mataPelajaran: string;
  judulUjian: string;
  rating: number;
  kategori: string;
  pesan: string;
  tujuan?: StudentFeedbackRecipient;
  createdAt?: string;
  createdAtMs?: number;
}

function clampRating(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 5;
  return Math.min(5, Math.max(1, Math.round(num)));
}

function normalizeRecipient(raw: unknown): StudentFeedbackRecipient {
  if (raw === 'Guru Mapel' || raw === 'Admin' || raw === 'Guru & Admin') {
    return raw;
  }
  return 'Guru & Admin';
}

export function prepareStudentFeedbackForSync(input: CreateFeedbackInput): StudentFeedback {
  const nowMs =
    typeof input.createdAtMs === 'number' && Number.isFinite(input.createdAtMs)
      ? input.createdAtMs
      : Date.now();
  const createdAtIso =
    typeof input.createdAt === 'string' && input.createdAt.trim()
      ? input.createdAt.trim()
      : new Date(nowMs).toISOString();

  const safeId =
    (typeof input.id === 'string' && input.id.trim()) ||
    `fb_${nowMs}_${Math.random().toString(36).slice(2, 7)}`;

  const cleanMsg = String(input.pesan || '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, MAX_FEEDBACK_MESSAGE_LENGTH);

  const cleanNoPeserta =
    typeof input.noPeserta === 'string' && input.noPeserta.trim()
      ? input.noPeserta.trim().slice(0, 40)
      : undefined;

  const cleanResultId =
    typeof input.resultId === 'string' && input.resultId.trim()
      ? input.resultId.trim().slice(0, 80)
      : undefined;

  return {
    id: safeId,
    examId: String(input.examId || '').trim().slice(0, 80),
    ...(cleanResultId ? { resultId: cleanResultId } : {}),
    namaSiswa: String(input.namaSiswa || 'Siswa').trim().slice(0, 120),
    ...(cleanNoPeserta ? { noPeserta: cleanNoPeserta } : {}),
    kelas: String(input.kelas || '-').trim().slice(0, 60),
    mataPelajaran: String(input.mataPelajaran || 'Umum').trim().slice(0, 100),
    judulUjian: String(input.judulUjian || 'Ujian CBT').trim().slice(0, 160),
    rating: clampRating(input.rating),
    kategori: String(input.kategori || FEEDBACK_CATEGORIES[0]).trim().slice(0, 60),
    pesan: cleanMsg,
    tujuan: normalizeRecipient(input.tujuan),
    dibacaOlehGuru: false,
    dibacaOlehAdmin: false,
    createdAt: createdAtIso,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

export function normalizeFeedbackRecord(raw: Record<string, unknown>, idFallback?: string): StudentFeedback {
  const createdAtMs =
    typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs)
      ? raw.createdAtMs
      : Date.parse(String(raw.createdAt || '')) || Date.now();
  const updatedAtMs =
    typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)
      ? raw.updatedAtMs
      : createdAtMs;

  const cleanNoPeserta =
    typeof raw.noPeserta === 'string' && raw.noPeserta.trim()
      ? raw.noPeserta.trim().slice(0, 40)
      : undefined;
  const cleanResultId =
    typeof raw.resultId === 'string' && raw.resultId.trim()
      ? raw.resultId.trim().slice(0, 80)
      : undefined;
  const cleanTanggapan =
    typeof raw.tanggapan === 'string' && raw.tanggapan.trim()
      ? raw.tanggapan.trim().slice(0, MAX_FEEDBACK_REPLY_LENGTH)
      : undefined;

  return {
    id: String(raw.id || idFallback || `fb_${createdAtMs}`),
    examId: String(raw.examId || ''),
    ...(cleanResultId ? { resultId: cleanResultId } : {}),
    namaSiswa: String(raw.namaSiswa || 'Siswa'),
    ...(cleanNoPeserta ? { noPeserta: cleanNoPeserta } : {}),
    kelas: String(raw.kelas || '-'),
    mataPelajaran: String(raw.mataPelajaran || 'Umum'),
    judulUjian: String(raw.judulUjian || 'Ujian CBT'),
    rating: clampRating(raw.rating),
    kategori: String(raw.kategori || FEEDBACK_CATEGORIES[0]),
    pesan: String(raw.pesan || '').slice(0, MAX_FEEDBACK_MESSAGE_LENGTH),
    tujuan: normalizeRecipient(raw.tujuan),
    dibacaOlehGuru: Boolean(raw.dibacaOlehGuru),
    dibacaOlehAdmin: Boolean(raw.dibacaOlehAdmin),
    ...(cleanTanggapan ? { tanggapan: cleanTanggapan } : {}),
    ...(typeof raw.ditanggapiOleh === 'string' && raw.ditanggapiOleh.trim()
      ? { ditanggapiOleh: raw.ditanggapiOleh.trim().slice(0, 80) }
      : {}),
    ...(typeof raw.ditanggapiPada === 'string' && raw.ditanggapiPada.trim()
      ? { ditanggapiPada: raw.ditanggapiPada.trim() }
      : {}),
    createdAt: String(raw.createdAt || new Date(createdAtMs).toISOString()),
    createdAtMs,
    updatedAtMs,
  };
}

export function mergeAndSortFeedbacks(
  localItems: StudentFeedback[],
  cloudItems: StudentFeedback[],
  maxItems: number = MAX_FEEDBACKS_RETAINED
): StudentFeedback[] {
  const byId = new Map<string, StudentFeedback>();
  const upsert = (item: StudentFeedback) => {
    if (!item || !item.id) return;
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, item);
      return;
    }
    const prevTouch = prev.updatedAtMs ?? prev.createdAtMs;
    const nextTouch = item.updatedAtMs ?? item.createdAtMs;
    if (nextTouch >= prevTouch) {
      byId.set(item.id, item);
    }
  };
  for (const item of localItems) upsert(item);
  for (const item of cloudItems) upsert(item);

  return Array.from(byId.values())
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .slice(0, Math.max(1, maxItems));
}

export function getVisibleFeedbacksForRole(params: {
  feedbacks: StudentFeedback[];
  role: 'guru' | 'admin';
  teacherSubjects?: string[];
}): StudentFeedback[] {
  const { feedbacks, role, teacherSubjects = [] } = params;
  if (role === 'admin') {
    return [...feedbacks].sort((a, b) => b.createdAtMs - a.createdAtMs);
  }
  const normalizedSubjects = new Set(
    teacherSubjects.map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  return feedbacks
    .filter((f) => {
      if (f.tujuan === 'Admin') return false;
      if (normalizedSubjects.size === 0) return true;
      return normalizedSubjects.has(f.mataPelajaran.trim().toLowerCase());
    })
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
}

export function isFeedbackReadByRole(
  feedback: StudentFeedback,
  role: 'guru' | 'admin'
): boolean {
  return role === 'admin' ? Boolean(feedback.dibacaOlehAdmin) : Boolean(feedback.dibacaOlehGuru);
}

export function countUnreadFeedbacksForRole(params: {
  feedbacks: StudentFeedback[];
  role: 'guru' | 'admin';
  teacherSubjects?: string[];
}): number {
  const visible = getVisibleFeedbacksForRole(params);
  return visible.filter((f) => !isFeedbackReadByRole(f, params.role)).length;
}

export function filterFeedbacks(params: {
  feedbacks: StudentFeedback[];
  role: 'guru' | 'admin';
  mapelFilter?: string;
  statusFilter?: 'ALL' | 'UNREAD' | 'READ' | 'REPLIED';
  ratingFilter?: 'ALL' | 'HIGH' | 'LOW';
  recipientFilter?: 'ALL' | StudentFeedbackRecipient;
  search?: string;
}): StudentFeedback[] {
  const {
    feedbacks,
    role,
    mapelFilter = 'ALL',
    statusFilter = 'ALL',
    ratingFilter = 'ALL',
    recipientFilter = 'ALL',
    search = '',
  } = params;
  const q = search.trim().toLowerCase();

  return feedbacks.filter((f) => {
    if (mapelFilter !== 'ALL' && f.mataPelajaran !== mapelFilter) return false;
    if (recipientFilter !== 'ALL' && f.tujuan !== recipientFilter) return false;
    const isRead = isFeedbackReadByRole(f, role);
    if (statusFilter === 'UNREAD' && isRead) return false;
    if (statusFilter === 'READ' && !isRead) return false;
    if (statusFilter === 'REPLIED' && !f.tanggapan) return false;
    if (ratingFilter === 'HIGH' && f.rating < 4) return false;
    if (ratingFilter === 'LOW' && f.rating > 3) return false;
    if (!q) return true;
    const haystack = [
      f.namaSiswa,
      f.kelas,
      f.mataPelajaran,
      f.judulUjian,
      f.kategori,
      f.pesan,
      f.tanggapan || '',
      f.noPeserta || '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function summarizeFeedbackStats(feedbacks: StudentFeedback[]): {
  total: number;
  averageRating: number;
  repliedCount: number;
} {
  if (feedbacks.length === 0) {
    return { total: 0, averageRating: 0, repliedCount: 0 };
  }
  let ratingSum = 0;
  let repliedCount = 0;
  for (const item of feedbacks) {
    ratingSum += clampRating(item.rating);
    if (item.tanggapan && item.tanggapan.trim()) repliedCount += 1;
  }
  return {
    total: feedbacks.length,
    averageRating: Math.round((ratingSum / feedbacks.length) * 10) / 10,
    repliedCount,
  };
}

export function selectStaleFeedbackIdsForPruning(
  items: Array<{ id: string; createdAtMs?: number }>,
  maxKeep: number = MAX_FEEDBACKS_RETAINED,
  maxAgeMs: number = MAX_FEEDBACK_AGE_MS,
  nowMs: number = Date.now()
): string[] {
  if (!Array.isArray(items) || items.length <= maxKeep) return [];
  const sorted = [...items].sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
  const idsToDelete: string[] = [];
  for (let i = maxKeep; i < sorted.length; i++) {
    const item = sorted[i];
    const ts = item.createdAtMs ?? 0;
    if (nowMs - ts >= maxAgeMs || i >= maxKeep + 25) {
      idsToDelete.push(item.id);
    }
  }
  return idsToDelete;
}
