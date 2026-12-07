export const PENDING_DELETE_TTL_MS = 15_000;
export const FIRESTORE_BATCH_LIMIT = 400;
export const FIRESTORE_SAFE_BATCH_MAX_BYTES = 2_500_000; // Stay safely under Firestore 10 MiB WriteBatch RPC limit
export const FIRESTORE_SAFE_DOC_MAX_BYTES = 950_000; // Stay safely under Firestore 1 MiB single document limit
export const EXAM_CHUNK_COLLECTION = 'exam_question_chunks';
export const EXAM_INLINE_MAX_BYTES = 750_000;
export const EXAM_CHUNK_MAX_BYTES = 550_000;
export const MAX_SYNC_QUEUE_ITEMS = 500;

/**
 * Estimates UTF-8 JSON byte payload size for Firestore documents and batches.
 */
export function estimateJsonByteSize(value: unknown): number {
  const json = JSON.stringify(value ?? null) || '';
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(json).length;
  }
  return Buffer.byteLength(json, 'utf8');
}

/**
 * Splits Firestore write entries by BOTH operation count (<= maxOps) AND serialized byte size
 * (<= maxBytes), preventing batch failures when importing questions with embedded images.
 */
export function chunkEntriesBySizeAndCount<T>(
  entries: Array<{ id: string; data: T }>,
  maxOps: number = 100,
  maxBytes: number = FIRESTORE_SAFE_BATCH_MAX_BYTES
): Array<Array<{ id: string; data: T }>> {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const safeMaxOps = Math.max(1, Math.floor(maxOps));
  const safeMaxBytes = Math.max(10_000, Math.floor(maxBytes));

  const chunks: Array<Array<{ id: string; data: T }>> = [];
  let current: Array<{ id: string; data: T }> = [];
  let currentBytes = 0;

  for (const entry of entries) {
    const entryBytes = estimateJsonByteSize(entry.data) + estimateJsonByteSize(entry.id) + 128;
    const wouldExceedOps = current.length >= safeMaxOps;
    const wouldExceedBytes = current.length > 0 && currentBytes + entryBytes > safeMaxBytes;

    if (wouldExceedOps || wouldExceedBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(entry);
    currentBytes += entryBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Detects non-transient Firestore rejections (oversized doc, invalid schema, permission denied)
 * that should NOT be retried indefinitely in the offline queue.
 */
export function isPermanentFirestoreError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();

  return (
    msg.includes('doc_too_large') ||
    code.includes('invalid-argument') ||
    code.includes('permission-denied') ||
    code.includes('unauthenticated') ||
    msg.includes('exceeds the maximum allowed size') ||
    msg.includes('maximum size') ||
    msg.includes('entity too large') ||
    msg.includes('permission_denied') ||
    msg.includes('missing or insufficient permissions')
  );
}

/**
 * Recursively strips `undefined` properties and array holes without JSON double-serialization,
 * preventing main-thread lag on large base64-embedded Word question banks.
 */
export function removeUndefinedFields<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    const cleaned = value
      .filter((item) => item !== undefined)
      .map((item) => removeUndefinedFields(item));
    return cleaned as unknown as T;
  }

  if (value instanceof Date) {
    return value.toISOString() as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = removeUndefinedFields(v);
    }
  }
  return out as T;
}

/**
 * Splits large Firestore batch mutations into safe chunks (<= 400 ops)
 * so deleting or importing >500 questions never throws Firestore batch limit errors.
 */
export function chunkArray<T>(items: T[], chunkSize: number = FIRESTORE_BATCH_LIMIT): T[][] {
  if (items.length === 0) return [];
  const safeSize = Math.max(1, Math.floor(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Filters incoming Firestore snapshot documents against recently deleted IDs
 * so slow/in-flight listeners never flicker deleted records back into UI state.
 */
export function filterOutPendingDeletes<T>(
  docs: T[],
  pendingDeletes: Map<string, number>,
  getId: (doc: T) => string,
  nowMs: number = Date.now(),
  ttlMs: number = PENDING_DELETE_TTL_MS
): T[] {
  for (const [id, deletedAt] of pendingDeletes.entries()) {
    if (nowMs - deletedAt > ttlMs) {
      pendingDeletes.delete(id);
    }
  }
  if (pendingDeletes.size === 0) return docs;
  return docs.filter((item) => !pendingDeletes.has(getId(item)));
}

/**
 * Determines whether the database should seed default demo questions/exams.
 * Once seeded, deleting all exams/questions intentionally must never resurrect seed data on reload.
 */
import type {
  ExamResult,
  ExamSchedule,
  Question,
  StudentFeedback,
  SyncStatus,
  TeacherAccount,
} from '../types/cbt';

export function shouldSeedInitialDatabase(params: {
  hasLocalSnapshot: boolean;
  existingExamsCount: number;
  alreadySeededMarker: boolean;
}): boolean {
  if (params.alreadySeededMarker) return false;
  if (!params.hasLocalSnapshot) return true;
  return params.existingExamsCount === 0;
}

export interface PendingSyncMutation {
  opId: string;
  type: 'set' | 'delete' | 'set_batch' | 'delete_batch';
  colName: string;
  docId?: string;
  docIds?: string[];
  data?: Record<string, unknown>;
  entries?: Array<{ id: string; data: Record<string, unknown> }>;
  label: string;
  createdAt: number;
}

export function deriveSyncStatus(params: {
  isOnline: boolean;
  activeWritesCount: number;
  queuedCount: number;
  hasSnapshotPendingWrites: boolean;
  lastError: string | null;
}): SyncStatus {
  if (!params.isOnline) return 'offline';
  if (params.activeWritesCount > 0 || params.hasSnapshotPendingWrites) return 'syncing';
  if (params.lastError) return 'error';
  if (params.queuedCount > 0) return 'syncing';
  return 'synced';
}

export function enqueuePendingMutation(
  queue: PendingSyncMutation[],
  mutation: PendingSyncMutation,
  maxItems: number = MAX_SYNC_QUEUE_ITEMS
): PendingSyncMutation[] {
  const deduped = queue.filter((item) => {
    if (mutation.type === 'set' || mutation.type === 'delete') {
      return !(
        (item.type === 'set' || item.type === 'delete') &&
        item.colName === mutation.colName &&
        item.docId === mutation.docId
      );
    }
    return item.opId !== mutation.opId;
  });
  const next = [...deduped, mutation];
  if (next.length <= maxItems) return next;
  // Preserve high-priority exam & result submissions before trimming older mutations
  const isCritical = (op: PendingSyncMutation) =>
    op.colName === 'results' || op.colName === 'exams' || op.colName === EXAM_CHUNK_COLLECTION;
  const critical = next.filter(isCritical);
  const regular = next.filter((op) => !isCritical(op));
  const combined = [...regular.slice(Math.max(0, regular.length - Math.max(0, maxItems - critical.length))), ...critical];
  return combined.length > maxItems ? combined.slice(combined.length - maxItems) : combined;
}

/**
 * Atomically removes a completed or permanently rejected mutation by its unique opId
 * so concurrent enqueues arriving while an async flush is in flight are never lost.
 */
export function removePendingMutationByOpId(
  queue: PendingSyncMutation[],
  opId: string
): PendingSyncMutation[] {
  return queue.filter((item) => item.opId !== opId);
}

/**
 * Sanitizes and bounds an ExamResult payload before Firestore / queue persistence.
 */
export function prepareExamResultForSync(result: ExamResult): ExamResult {
  const cleaned = removeUndefinedFields(result);
  const cappedHistory = Array.isArray(cleaned.violationHistory)
    ? cleaned.violationHistory.slice(-50)
    : undefined;
  return {
    ...cleaned,
    namaSiswa: String(cleaned.namaSiswa || '').trim().slice(0, 120),
    kelas: String(cleaned.kelas || '').trim().slice(0, 60),
    alasanSubmit: cleaned.alasanSubmit ? String(cleaned.alasanSubmit).slice(0, 300) : cleaned.alasanSubmit,
    ...(cappedHistory ? { violationHistory: cappedHistory } : {}),
  };
}

export interface PreparedExamFirestorePayload {
  isChunked: boolean;
  examDoc: Record<string, unknown>;
  chunkEntries: Array<{ id: string; data: Record<string, unknown> }>;
}

/**
 * Serializes an ExamSchedule for Firestore cleanly:
 * - Exams <= 750 KB store `questionsSnapshot` inline in a single document.
 * - Image-heavy exams > 750 KB transparently split `questionsSnapshot` into `exam_question_chunks`
 *   so publishing or toggling an exam NEVER fails with DOC_TOO_LARGE.
 */
export function prepareExamScheduleForFirestore(
  exam: ExamSchedule,
  inlineMaxBytes: number = EXAM_INLINE_MAX_BYTES,
  chunkMaxBytes: number = EXAM_CHUNK_MAX_BYTES
): PreparedExamFirestorePayload {
  const cleaned = removeUndefinedFields({ ...exam });
  delete cleaned.snapshotChunkIds;
  delete cleaned.snapshotQuestionCount;

  const inlineBytes = estimateJsonByteSize(cleaned);
  if (inlineBytes <= inlineMaxBytes || !Array.isArray(cleaned.questionsSnapshot) || cleaned.questionsSnapshot.length === 0) {
    return {
      isChunked: false,
      examDoc: cleaned as unknown as Record<string, unknown>,
      chunkEntries: [],
    };
  }

  const questionEntries = cleaned.questionsSnapshot.map((q) => ({
    id: q.id,
    data: removeUndefinedFields(q),
  }));
  const grouped = chunkEntriesBySizeAndCount(questionEntries, 40, chunkMaxBytes);
  const chunkEntries = grouped.map((group, index) => {
    const chunkId = `${cleaned.id}__c_${index}`;
    return {
      id: chunkId,
      data: {
        id: chunkId,
        examId: cleaned.id,
        index,
        questions: group.map((g) => g.data),
      } as Record<string, unknown>,
    };
  });

  const examDoc: Record<string, unknown> = {
    ...(cleaned as unknown as Record<string, unknown>),
    questionsSnapshot: [],
    snapshotChunkIds: chunkEntries.map((c) => c.id),
    snapshotQuestionCount: cleaned.questionsSnapshot.length,
  };

  return {
    isChunked: true,
    examDoc,
    chunkEntries,
  };
}

/**
 * Re-assembles a chunked ExamSchedule document fetched from Firestore using chunk cache/map.
 */
export function reassembleExamScheduleFromChunks(
  rawExam: Record<string, unknown>,
  chunksById: Map<string, Question[]>,
  fallbackQuestions?: Question[]
): ExamSchedule {
  const inlineQuestions = Array.isArray(rawExam.questionsSnapshot)
    ? (rawExam.questionsSnapshot as Question[])
    : [];
  const chunkIds = Array.isArray(rawExam.snapshotChunkIds)
    ? rawExam.snapshotChunkIds.map((id) => String(id)).filter(Boolean)
    : [];

  let resolvedQuestions = inlineQuestions;
  if (inlineQuestions.length === 0 && chunkIds.length > 0) {
    const assembled: Question[] = [];
    let allFound = true;
    for (const cid of chunkIds) {
      const part = chunksById.get(cid);
      if (part && Array.isArray(part)) {
        assembled.push(...part);
      } else {
        allFound = false;
      }
    }
    if (assembled.length > 0 && (allFound || !fallbackQuestions?.length)) {
      resolvedQuestions = assembled;
    } else if (fallbackQuestions && fallbackQuestions.length > 0) {
      resolvedQuestions = fallbackQuestions;
    }
  }

  return {
    ...(rawExam as unknown as ExamSchedule),
    kelasTarget: Array.isArray(rawExam.kelasTarget)
      ? (rawExam.kelasTarget as string[])
      : ['Semua Kelas'],
    questionsSnapshot: resolvedQuestions,
  };
}

/**
 * Ensures cached app state stays safely under browser localStorage quota (~2.8 MB)
 * so critical pending submission queues (`SYNC_QUEUE_LS_KEY`) are never starved by image-heavy question banks.
 */
export function compactStateForLocalStorage<
  T extends { questions?: Question[]; liveStreams?: unknown[]; feedbacks?: StudentFeedback[] }
>(state: T, maxBytes: number = 2_800_000): T {
  const compactBase = {
    ...state,
    liveStreams: [],
    ...(Array.isArray(state.feedbacks)
      ? { feedbacks: state.feedbacks.slice(0, 200) }
      : {}),
  } as T;
  if (estimateJsonByteSize(compactBase) <= maxBytes) {
    return compactBase;
  }
  return {
    ...compactBase,
    questions: [],
  };
}

export function getTeacherSubjects(teacher: Pick<TeacherAccount, 'mataPelajaran' | 'mataPelajaranList'>): string[] {
  const list = Array.isArray(teacher.mataPelajaranList) ? teacher.mataPelajaranList : [];
  const merged = [teacher.mataPelajaran, ...list]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  return Array.from(new Set(merged));
}

export function cascadeSubjectRename(params: {
  oldName: string;
  newName: string;
  teachers: TeacherAccount[];
  questions: Question[];
  exams: ExamSchedule[];
  results: ExamResult[];
  feedbacks?: StudentFeedback[];
}) {
  const { oldName, newName } = params;
  if (!oldName || oldName === newName) {
    return {
      teachers: params.teachers,
      questions: params.questions,
      exams: params.exams,
      results: params.results,
      feedbacks: params.feedbacks ?? ([] as StudentFeedback[]),
      affectedTeachers: [] as TeacherAccount[],
      affectedQuestions: [] as Question[],
      affectedExams: [] as ExamSchedule[],
      affectedResults: [] as ExamResult[],
      affectedFeedbacks: [] as StudentFeedback[],
    };
  }

  const affectedTeachers: TeacherAccount[] = [];
  const teachers = params.teachers.map((t) => {
    const subjects = getTeacherSubjects(t);
    if (!subjects.includes(oldName) && t.mataPelajaran !== oldName) return t;
    const nextList = subjects.map((s) => (s === oldName ? newName : s));
    const updated: TeacherAccount = {
      ...t,
      mataPelajaran: t.mataPelajaran === oldName ? newName : t.mataPelajaran,
      mataPelajaranList: Array.from(new Set(nextList)),
    };
    affectedTeachers.push(updated);
    return updated;
  });

  const affectedQuestions: Question[] = [];
  const questions = params.questions.map((q) => {
    if (q.mataPelajaran !== oldName) return q;
    const updated = { ...q, mataPelajaran: newName };
    affectedQuestions.push(updated);
    return updated;
  });

  const affectedExams: ExamSchedule[] = [];
  const exams = params.exams.map((ex) => {
    if (ex.mataPelajaran !== oldName) return ex;
    const updated = { ...ex, mataPelajaran: newName };
    affectedExams.push(updated);
    return updated;
  });

  const affectedResults: ExamResult[] = [];
  const results = params.results.map((r) => {
    if (r.mataPelajaran !== oldName) return r;
    const updated = { ...r, mataPelajaran: newName };
    affectedResults.push(updated);
    return updated;
  });

  const affectedFeedbacks: StudentFeedback[] = [];
  const feedbacks = (params.feedbacks ?? []).map((f) => {
    if (f.mataPelajaran !== oldName) return f;
    const updated = { ...f, mataPelajaran: newName };
    affectedFeedbacks.push(updated);
    return updated;
  });

  return {
    teachers,
    questions,
    exams,
    results,
    feedbacks,
    affectedTeachers,
    affectedQuestions,
    affectedExams,
    affectedResults,
    affectedFeedbacks,
  };
}

export function cascadeClassRename(params: {
  oldName: string;
  newName: string;
  exams: ExamSchedule[];
  results: ExamResult[];
}) {
  const { oldName, newName } = params;
  if (!oldName || oldName === newName) {
    return {
      exams: params.exams,
      results: params.results,
      affectedExams: [] as ExamSchedule[],
      affectedResults: [] as ExamResult[],
    };
  }

  const affectedExams: ExamSchedule[] = [];
  const exams = params.exams.map((ex) => {
    if (!ex.kelasTarget.includes(oldName)) return ex;
    const updated: ExamSchedule = {
      ...ex,
      kelasTarget: Array.from(new Set(ex.kelasTarget.map((c) => (c === oldName ? newName : c)))),
    };
    affectedExams.push(updated);
    return updated;
  });

  const affectedResults: ExamResult[] = [];
  const results = params.results.map((r) => {
    if (r.kelas !== oldName) return r;
    const updated = { ...r, kelas: newName };
    affectedResults.push(updated);
    return updated;
  });

  return {
    exams,
    results,
    affectedExams,
    affectedResults,
  };
}

import type {
  SyncLogAction,
  SyncLogEntity,
  SyncLogEntry,
  SyncLogStatus,
  UserRole,
} from '../types/cbt';

export const MAX_SYNC_LOGS = 80;

export function inferSyncMetadataFromLabel(
  label: string,
  colName: string
): { entity: SyncLogEntity; action: SyncLogAction } {
  const lowerLabel = (label || '').toLowerCase();
  const lowerCol = (colName || '').toLowerCase();

  let entity: SyncLogEntity = 'Sistem';
  if (
    lowerCol.includes('feedback') ||
    lowerLabel.includes('umpan balik') ||
    lowerLabel.includes('pendapat') ||
    lowerLabel.includes('tanggapan')
  )
    entity = 'Umpan Balik';
  else if (lowerCol.includes('subject') || lowerLabel.includes('mapel')) entity = 'Mapel';
  else if (lowerCol.includes('class') || lowerLabel.includes('kelas')) entity = 'Kelas';
  else if (lowerCol.includes('teacher') || lowerLabel.includes('guru')) entity = 'Guru';
  else if (lowerCol.includes('question') || lowerLabel.includes('soal')) entity = 'Soal';
  else if (lowerCol.includes('exam') || lowerLabel.includes('jadwal') || lowerLabel.includes('ujian'))
    entity = 'Jadwal';
  else if (lowerCol.includes('result') || lowerLabel.includes('nilai') || lowerLabel.includes('jawaban'))
    entity = 'Hasil Ujian';
  else if (lowerCol.includes('live') || lowerLabel.includes('pengawas') || lowerLabel.includes('tegur'))
    entity = 'Pengawasan';

  let action: SyncLogAction = 'Sinkron';
  if (lowerLabel.includes('manual') || lowerLabel.includes('paksa')) action = 'Paksa';
  else if (lowerLabel.includes('hapus') || lowerLabel.includes('kosong')) action = 'Hapus';
  else if (lowerLabel.includes('tambah') || lowerLabel.includes('terbit') || lowerLabel.includes('simpan') || lowerLabel.includes('kirim'))
    action = 'Tambah';
  else if (
    lowerLabel.includes('perbarui') ||
    lowerLabel.includes('ubah') ||
    lowerLabel.includes('edit') ||
    lowerLabel.includes('diaktifkan') ||
    lowerLabel.includes('dihentikan') ||
    lowerLabel.includes('koreksi') ||
    lowerLabel.includes('dibaca') ||
    lowerLabel.includes('tanggapi')
  ) {
    action = 'Ubah';
  }

  return { entity, action };
}

export function createSyncLogEntry(params: {
  id?: string;
  timestampMs?: number;
  status: SyncLogStatus;
  entity: SyncLogEntity;
  action: SyncLogAction;
  actorRole: UserRole | 'sistem';
  actorName: string;
  summary: string;
  details: string;
  collection: string;
  deviceId: string;
  errorMessage?: string;
}): SyncLogEntry {
  const tsMs = typeof params.timestampMs === 'number' ? params.timestampMs : Date.now();
  const safeId =
    params.id || `slog_${tsMs}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    id: safeId,
    timestamp: new Date(tsMs).toISOString(),
    timestampMs: tsMs,
    status: params.status,
    entity: params.entity,
    action: params.action,
    actorRole: params.actorRole,
    actorName: (params.actorName || 'Sistem').slice(0, 80),
    summary: (params.summary || '').slice(0, 180),
    details: (params.details || '').slice(0, 420),
    collection: (params.collection || 'system').slice(0, 60),
    deviceId: (params.deviceId || 'WEB-LOCAL').slice(0, 40),
    ...(params.errorMessage ? { errorMessage: params.errorMessage.slice(0, 240) } : {}),
  };
}

const LOG_STATUS_PRIORITY: Record<SyncLogStatus, number> = {
  Menunggu: 1,
  Gagal: 2,
  Berhasil: 3,
};

export function mergeAndSortSyncLogs(
  localLogs: SyncLogEntry[],
  cloudLogs: SyncLogEntry[],
  maxLogs: number = MAX_SYNC_LOGS
): SyncLogEntry[] {
  const byId = new Map<string, SyncLogEntry>();

  const upsert = (entry: SyncLogEntry) => {
    if (!entry || !entry.id) return;
    const existing = byId.get(entry.id);
    if (!existing) {
      byId.set(entry.id, entry);
      return;
    }
    const existingPrio = LOG_STATUS_PRIORITY[existing.status] ?? 0;
    const nextPrio = LOG_STATUS_PRIORITY[entry.status] ?? 0;
    if (nextPrio > existingPrio || (nextPrio === existingPrio && entry.timestampMs >= existing.timestampMs)) {
      byId.set(entry.id, entry);
    }
  };

  for (const item of localLogs) upsert(item);
  for (const item of cloudLogs) upsert(item);

  return Array.from(byId.values())
    .sort((a, b) => b.timestampMs - a.timestampMs)
    .slice(0, Math.max(1, maxLogs));
}

export function filterSyncLogs(
  logs: SyncLogEntry[],
  filters: {
    status?: 'ALL' | SyncLogStatus;
    entity?: 'ALL' | SyncLogEntity;
    search?: string;
  }
): SyncLogEntry[] {
  const statusFilter = filters.status || 'ALL';
  const entityFilter = filters.entity || 'ALL';
  const q = (filters.search || '').trim().toLowerCase();

  return logs.filter((item) => {
    if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
    if (entityFilter !== 'ALL' && item.entity !== entityFilter) return false;
    if (!q) return true;
    const haystack = [
      item.summary,
      item.details,
      item.actorName,
      item.actorRole,
      item.entity,
      item.action,
      item.collection,
      item.deviceId,
      item.errorMessage || '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

function escapeCsvCell(val: string): string {
  const raw = String(val ?? '');
  if (raw.includes(',') || raw.includes('"') || raw.includes('\n')) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function buildSyncLogsCsv(logs: SyncLogEntry[]): string {
  const header = [
    'Waktu',
    'Status',
    'Kategori',
    'Aksi',
    'Peran',
    'Aktor',
    'Perangkat',
    'Koleksi',
    'Ringkasan',
    'Detail Perubahan',
    'Catatan Error',
  ];
  const rows = logs.map((l) => [
    l.timestamp,
    l.status,
    l.entity,
    l.action,
    l.actorRole,
    l.actorName,
    l.deviceId,
    l.collection,
    l.summary,
    l.details,
    l.errorMessage || '',
  ]);
  return [header, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\n');
}
