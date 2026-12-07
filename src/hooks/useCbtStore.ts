import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import {
  type ConnectionPhase,
  ConnectionTimeoutError,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  MAX_AUTO_RETRY_ATTEMPTS,
  computeRetryDelayMs,
  fetchWithTimeout,
  withTimeout,
} from '../utils/connectionUtils';
import { APP_BUILD_HASH, APP_SCHEMA_VERSION, APP_VERSION } from '../config/version';
import type {
  AdminAccount,
  ClassItem,
  ExamResult,
  ExamSchedule,
  LiveStreamSession,
  Question,
  StudentFeedback,
  SubjectItem,
  SyncLogEntry,
  SyncLogStatus,
  SyncMutationOutcome,
  SyncStatusInfo,
  TeacherAccount,
  UserRole,
} from '../types/cbt';
import { hashCredential } from '../utils/crypto';
import {
  clearBankQuestionsForSubject,
  createExamWithSnapshot,
} from '../utils/examLogic';
import {
  EXAM_CHUNK_COLLECTION,
  FIRESTORE_SAFE_DOC_MAX_BYTES,
  MAX_SYNC_LOGS,
  cascadeClassRename,
  cascadeSubjectRename,
  chunkArray,
  chunkEntriesBySizeAndCount,
  compactStateForLocalStorage,
  createSyncLogEntry,
  deriveSyncStatus,
  enqueuePendingMutation,
  estimateJsonByteSize,
  filterOutPendingDeletes,
  getTeacherSubjects,
  inferSyncMetadataFromLabel,
  isPermanentFirestoreError,
  mergeAndSortSyncLogs,
  prepareExamResultForSync,
  prepareExamScheduleForFirestore,
  reassembleExamScheduleFromChunks,
  removePendingMutationByOpId,
  removeUndefinedFields,
  shouldSeedInitialDatabase,
  type PendingSyncMutation,
} from '../utils/storeSyncUtils';
import {
  isNewerAppVersion,
  resolveMonotonicPulseVersion,
  shouldAdvanceCloudSyncPulse,
} from '../utils/updaterLogic';
import {
  computeJitteredRetryDelayMs,
  findOrphanedExamChunkIds,
  partitionLiveStreamsByFreshness,
  pruneExpiredMapEntries,
  runWithConcurrencyLimit,
  selectStaleSyncLogIdsForPruning,
  shouldReconcileStaleSnapshotPending,
} from '../utils/concurrencyUtils';
import {
  type CreateFeedbackInput,
  MAX_FEEDBACK_AGE_MS,
  MAX_FEEDBACK_REPLY_LENGTH,
  MAX_FEEDBACKS_RETAINED,
  mergeAndSortFeedbacks,
  normalizeFeedbackRecord,
  prepareStudentFeedbackForSync,
  selectStaleFeedbackIdsForPruning,
} from '../utils/feedbackUtils';

const LS_KEY = 'cbt_mts_nurul_hijrah_db_v2';
const SEEDED_LS_KEY = 'cbt_mts_nurul_hijrah_seeded_v2';
const SYNC_QUEUE_LS_KEY = 'cbt_mts_nurul_hijrah_sync_queue_v1';
const SYNC_LOGS_LS_KEY = 'cbt_mts_nurul_hijrah_sync_logs_v1';
const DEVICE_ID_LS_KEY = 'cbt_mts_nurul_hijrah_device_id_v1';
const BC_NAME = 'cbt_mts_nurul_hijrah_sync_channel';
const PRIMARY_ADMIN_ID = 'admin_primary_rizqi';
const PRIMARY_ADMIN_USER = 'rizqi';
const PRIMARY_ADMIN_PASS = 'rizqi123';
const LEGACY_ADMIN_IDS = ['admin_seed_1', 'admin_seed_2'];

export interface CbtDatabaseState {
  subjects: SubjectItem[];
  classes: ClassItem[];
  teachers: TeacherAccount[];
  admins: AdminAccount[];
  questions: Question[];
  exams: ExamSchedule[];
  results: ExamResult[];
  liveStreams: LiveStreamSession[];
  feedbacks: StudentFeedback[];
}

const DEFAULT_SUBJECT_NAMES = [
  { nama: "Al-Qur'an Hadis", kode: 'QURDIS' },
  { nama: 'Akidah Akhlak', kode: 'AKIDAH' },
  { nama: 'Fikih', kode: 'FIKIH' },
  { nama: 'Sejarah Kebudayaan Islam', kode: 'SKI' },
  { nama: 'Bahasa Arab', kode: 'BARAB' },
  { nama: 'Pendidikan Pancasila', kode: 'PPKN' },
  { nama: 'Bahasa Indonesia', kode: 'BIND' },
  { nama: 'Matematika', kode: 'MTK' },
  { nama: 'IPA', kode: 'IPA' },
  { nama: 'IPS', kode: 'IPS' },
  { nama: 'Bahasa Inggris', kode: 'BING' },
  { nama: 'Informatika', kode: 'INF' },
];

const DEFAULT_CLASS_NAMES = [
  { nama: 'VII A', tingkat: 'VII' },
  { nama: 'VII B', tingkat: 'VII' },
  { nama: 'VIII A', tingkat: 'VIII' },
  { nama: 'VIII B', tingkat: 'VIII' },
  { nama: 'IX A', tingkat: 'IX' },
  { nama: 'IX B', tingkat: 'IX' },
];

function buildInitialSubjects(): SubjectItem[] {
  const now = new Date().toISOString();
  return DEFAULT_SUBJECT_NAMES.map((s, i) => ({
    id: `subj_${i + 1}`,
    nama: s.nama,
    kode: s.kode,
    createdAt: now,
  }));
}

function buildInitialClasses(): ClassItem[] {
  const now = new Date().toISOString();
  return DEFAULT_CLASS_NAMES.map((c, i) => ({
    id: `cls_${i + 1}`,
    nama: c.nama,
    tingkat: c.tingkat,
    createdAt: now,
  }));
}

function buildInitialQuestions(): Question[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'q_seed_1',
      mataPelajaran: 'Matematika',
      tipe: 'PG',
      pertanyaanHtml:
        '<p>Sebuah madrasah mengadakan pengadaan buku paket sesuai tabel berikut:</p><table><thead><tr><th>Kelas</th><th>Jumlah Siswa</th><th>Buku per Siswa</th></tr></thead><tbody><tr><td>VII A</td><td>32</td><td>4</td></tr><tr><td>VII B</td><td>30</td><td>4</td></tr></tbody></table><p>Berapakah total buku yang dibutuhkan untuk kelas VII A dan VII B?</p>',
      opsi: ['240 buku', '248 buku', '252 buku', '260 buku'],
      kunciJawaban: ['B'],
      bobot: 25,
      createdBy: 'Guru Matematika',
      createdAt: now,
    },
    {
      id: 'q_seed_2',
      mataPelajaran: 'Matematika',
      tipe: 'PG_KOMPLEKS',
      pertanyaanHtml:
        '<p>Pilihlah <strong>semua</strong> bilangan di bawah ini yang merupakan bilangan prima!</p>',
      opsi: ['11', '15', '17', '21'],
      kunciJawaban: ['A', 'C'],
      bobot: 25,
      createdBy: 'Guru Matematika',
      createdAt: now,
    },
    {
      id: 'q_seed_3',
      mataPelajaran: 'Matematika',
      tipe: 'BENAR_SALAH',
      pertanyaanHtml:
        '<p>Jumlah seluruh sudut dalam sebuah segitiga pada bidang datar adalah 180 derajat.</p>',
      opsi: ['Benar', 'Salah'],
      kunciJawaban: ['Benar'],
      bobot: 25,
      createdBy: 'Guru Matematika',
      createdAt: now,
    },
    {
      id: 'q_seed_4',
      mataPelajaran: 'Matematika',
      tipe: 'ESAI',
      pertanyaanHtml:
        '<p>Sebuah taman madrasah berbentuk persegi panjang memiliki panjang 18 m dan lebar 12 m. Hitunglah keliling dan luas taman tersebut!</p>',
      opsi: [],
      kunciJawaban: ['Keliling = 60 m, Luas = 216 m2'],
      bobot: 25,
      createdBy: 'Guru Matematika',
      createdAt: now,
    },
  ];
}

function buildInitialSeedExam(questions: Question[]): ExamSchedule {
  return createExamWithSnapshot({
    id: 'exam_seed_mtk_1',
    judulUjian: 'Penilaian Harian Terpadu Matematika',
    mataPelajaran: 'Matematika',
    kelasTarget: ['Semua Kelas'],
    durasiMenit: 45,
    token: 'NH2026',
    aktif: true,
    acakSoal: false,
    selectedQuestions: questions,
    createdBy: 'Guru Matematika',
  });
}

async function buildPrimaryAdminAccount(): Promise<AdminAccount> {
  const adminUserHash = await hashCredential(PRIMARY_ADMIN_USER);
  const adminPassHash = await hashCredential(PRIMARY_ADMIN_PASS);
  return {
    id: PRIMARY_ADMIN_ID,
    nama: 'Administrator Pusat MTs Nurul Hijrah',
    usernameHash: adminUserHash,
    passwordHash: adminPassHash,
    createdAt: new Date().toISOString(),
  };
}

async function buildInitialState(): Promise<CbtDatabaseState> {
  const now = new Date().toISOString();
  const questions = buildInitialQuestions();
  const seedExam = buildInitialSeedExam(questions);
  const primaryAdmin = await buildPrimaryAdminAccount();

  const teacherUserHash = await hashCredential('guru_mtk');
  const teacherPassHash = await hashCredential('guru123');

  return {
    subjects: buildInitialSubjects(),
    classes: buildInitialClasses(),
    teachers: [
      {
        id: 'teacher_seed_1',
        nama: 'Ustadz Ahmad Fauzan, S.Pd.',
        mataPelajaran: 'Matematika',
        mataPelajaranList: ['Matematika'],
        usernameHash: teacherUserHash,
        usernameMasked: '••••••••',
        passwordHash: teacherPassHash,
        aktif: true,
        createdAt: now,
      },
    ],
    admins: [primaryAdmin],
    questions,
    exams: [seedExam],
    results: [],
    liveStreams: [],
    feedbacks: [],
  };
}

function loadLocalState(): CbtDatabaseState | null {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CbtDatabaseState;
    return {
      ...parsed,
      liveStreams: [],
      feedbacks: Array.isArray(parsed.feedbacks) ? parsed.feedbacks : [],
    };
  } catch {
    return null;
  }
}

function saveLocalState(state: CbtDatabaseState) {
  const compact = compactStateForLocalStorage(state);
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(compact));
  } catch {
    // Quota fallback: strip heavy question bank cache before retrying so results/exams stay safe
    try {
      localStorage.removeItem(LS_KEY);
      localStorage.setItem(LS_KEY, JSON.stringify({ ...compact, questions: [] }));
    } catch {
      // Handle storage restriction gracefully
    }
  }
}

function loadPendingQueue(): PendingSyncMutation[] {
  try {
    const raw = localStorage.getItem(SYNC_QUEUE_LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PendingSyncMutation[]) : [];
  } catch {
    return [];
  }
}

function savePendingQueue(queue: PendingSyncMutation[]) {
  try {
    if (queue.length === 0) {
      localStorage.removeItem(SYNC_QUEUE_LS_KEY);
    } else {
      localStorage.setItem(SYNC_QUEUE_LS_KEY, JSON.stringify(queue));
    }
  } catch {
    // Critical recovery: evict bulky question-bank/log caches so student submissions are NEVER dropped
    try {
      localStorage.removeItem(LS_KEY);
      localStorage.removeItem(SYNC_LOGS_LS_KEY);
      localStorage.setItem(SYNC_QUEUE_LS_KEY, JSON.stringify(queue));
    } catch {
      // Ignore unrecoverable storage restrictions
    }
  }
}

function getOrCreateDeviceId(): string {
  try {
    const isStandalone =
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(display-mode: standalone)').matches ||
        (window.navigator as unknown as { standalone?: boolean }).standalone === true);
    const prefix = isStandalone ? 'PWA' : 'WEB';
    const existing = localStorage.getItem(DEVICE_ID_LS_KEY);
    if (existing) {
      const code = existing.replace(/^(PWA|WEB)-/, '');
      const formatted = `${prefix}-${code}`;
      if (formatted !== existing) localStorage.setItem(DEVICE_ID_LS_KEY, formatted);
      return formatted;
    }
    const fresh = `${prefix}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    localStorage.setItem(DEVICE_ID_LS_KEY, fresh);
    return fresh;
  } catch {
    return 'WEB-LOCAL';
  }
}

function loadLocalSyncLogs(): SyncLogEntry[] {
  try {
    const raw = localStorage.getItem(SYNC_LOGS_LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SyncLogEntry[]).slice(0, MAX_SYNC_LOGS) : [];
  } catch {
    return [];
  }
}

function saveLocalSyncLogs(logs: SyncLogEntry[]) {
  try {
    localStorage.setItem(SYNC_LOGS_LS_KEY, JSON.stringify(logs.slice(0, MAX_SYNC_LOGS)));
  } catch {
    // Ignore storage quota errors
  }
}

function describeMutationDetails(ops: PendingSyncMutation[]): string {
  const parts = ops.map((op) => {
    if (op.type === 'set_batch') {
      return `${op.colName} (${op.entries?.length || 0} item)`;
    }
    if (op.type === 'delete_batch') {
      return `hapus ${op.docIds?.length || 0} item dari ${op.colName}`;
    }
    if (op.type === 'delete') {
      return `hapus ${op.colName}/${op.docId || '-'}`;
    }
    return `${op.colName}/${op.docId || '-'}`;
  });
  return `Firestore: ${parts.join(' · ')}`;
}

function hasSeededMarker(): boolean {
  try {
    return localStorage.getItem(SEEDED_LS_KEY) === '1';
  } catch {
    return false;
  }
}

function markDatabaseSeeded() {
  try {
    localStorage.setItem(SEEDED_LS_KEY, '1');
  } catch {
    // Ignore storage errors
  }
}

const DEFAULT_SINGLE_WRITE_TIMEOUT_MS = 4500;
const DEFAULT_BATCH_WRITE_TIMEOUT_MS = 9500;

async function commitFirestoreDeleteChunks(
  colName: string,
  ids: string[],
  timeoutMs: number = DEFAULT_BATCH_WRITE_TIMEOUT_MS
): Promise<void> {
  if (ids.length === 0) return;
  const chunks = chunkArray(ids);
  for (const chunk of chunks) {
    try {
      const batch = writeBatch(db);
      for (const id of chunk) {
        batch.delete(doc(db, colName, id));
      }
      await withTimeout(
        batch.commit(),
        timeoutMs,
        `Hapus batch ${colName} melewati batas waktu.`
      );
    } catch (batchErr) {
      if (batchErr instanceof ConnectionTimeoutError || isPermanentFirestoreError(batchErr)) {
        throw batchErr;
      }
      for (const id of chunk) {
        await withTimeout(
          deleteDoc(doc(db, colName, id)),
          DEFAULT_SINGLE_WRITE_TIMEOUT_MS,
          `Hapus ${colName}/${id} melewati batas waktu.`
        );
      }
      if (chunk.length === 0) throw batchErr;
    }
  }
}

async function commitFirestoreSetChunks<T extends Record<string, unknown>>(
  colName: string,
  entries: Array<{ id: string; data: T }>,
  timeoutMs: number = DEFAULT_BATCH_WRITE_TIMEOUT_MS
): Promise<void> {
  if (entries.length === 0) return;

  const cleanedEntries = entries.map((entry, idx) => {
    const cleaned = removeUndefinedFields(entry.data);
    const docBytes = estimateJsonByteSize(cleaned);
    if (docBytes > FIRESTORE_SAFE_DOC_MAX_BYTES) {
      const kb = Math.round(docBytes / 1024);
      throw new Error(
        `DOC_TOO_LARGE: Ukuran soal ke-${idx + 1} (${kb} KB) melebihi batas maksimal 950 KB per dokumen Firestore. Kompres atau kurangi ukuran gambar pada soal tersebut.`
      );
    }
    return { id: entry.id, data: cleaned };
  });

  const chunks = chunkEntriesBySizeAndCount(cleanedEntries, 100);
  for (const chunk of chunks) {
    try {
      const batch = writeBatch(db);
      for (const entry of chunk) {
        batch.set(doc(db, colName, entry.id), entry.data);
      }
      await withTimeout(
        batch.commit(),
        timeoutMs,
        `Simpan batch ${colName} melewati batas waktu.`
      );
    } catch (batchErr) {
      if (batchErr instanceof ConnectionTimeoutError || isPermanentFirestoreError(batchErr)) {
        throw batchErr;
      }
      for (const entry of chunk) {
        await withTimeout(
          setDoc(doc(db, colName, entry.id), entry.data),
          DEFAULT_SINGLE_WRITE_TIMEOUT_MS,
          `Simpan ${colName}/${entry.id} melewati batas waktu.`
        );
      }
    }
  }
}

async function executeSingleMutation(
  op: PendingSyncMutation,
  timeoutMs?: number
): Promise<void> {
  switch (op.type) {
    case 'set': {
      if (!op.docId || !op.data) return;
      const cleaned = removeUndefinedFields(op.data);
      const docBytes = estimateJsonByteSize(cleaned);
      if (docBytes > FIRESTORE_SAFE_DOC_MAX_BYTES) {
        const kb = Math.round(docBytes / 1024);
        throw new Error(
          `DOC_TOO_LARGE: Ukuran data "${op.label || op.colName}" (${kb} KB) melebihi batas maksimal 950 KB per dokumen Firestore. Kompres atau kurangi ukuran gambar terlebih dahulu.`
        );
      }
      await withTimeout(
        setDoc(doc(db, op.colName, op.docId), cleaned),
        timeoutMs ?? DEFAULT_SINGLE_WRITE_TIMEOUT_MS,
        `Pengiriman "${op.label || op.colName}" melewati batas waktu, masuk antrean sinkron otomatis.`
      );
      return;
    }
    case 'delete':
      if (!op.docId) return;
      await withTimeout(
        deleteDoc(doc(db, op.colName, op.docId)),
        timeoutMs ?? DEFAULT_SINGLE_WRITE_TIMEOUT_MS,
        `Penghapusan "${op.label || op.colName}" melewati batas waktu, masuk antrean sinkron otomatis.`
      );
      return;
    case 'set_batch':
      if (!op.entries || op.entries.length === 0) return;
      await commitFirestoreSetChunks(
        op.colName,
        op.entries,
        Math.max(DEFAULT_BATCH_WRITE_TIMEOUT_MS, timeoutMs ?? 0)
      );
      return;
    case 'delete_batch':
      if (!op.docIds || op.docIds.length === 0) return;
      await commitFirestoreDeleteChunks(
        op.colName,
        op.docIds,
        Math.max(DEFAULT_BATCH_WRITE_TIMEOUT_MS, timeoutMs ?? 0)
      );
      return;
  }
}

export function useCbtStore(activeRole: UserRole = 'siswa', actorName?: string) {
  const [state, setState] = useState<CbtDatabaseState>(() => {
    const local = loadLocalState();
    if (local) return local;
    const seedQuestions = buildInitialQuestions();
    return {
      subjects: buildInitialSubjects(),
      classes: buildInitialClasses(),
      teachers: [],
      admins: [],
      questions: seedQuestions,
      exams: [buildInitialSeedExam(seedQuestions)],
      results: [],
      liveStreams: [],
      feedbacks: [],
    };
  });

  const [cloudConnected, setCloudConnected] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [connectionPhase, setConnectionPhase] = useState<ConnectionPhase>(() =>
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'connecting'
  );
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [hasConfirmedCloudSync, setHasConfirmedCloudSync] = useState(false);
  const [isReady, setIsReady] = useState(true);
  const [activeWritesCount, setActiveWritesCount] = useState(0);
  const [queuedMutationsCount, setQueuedMutationsCount] = useState<number>(
    () => loadPendingQueue().length
  );
  const [hasSnapshotPendingWrites, setHasSnapshotPendingWrites] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSyncSummary, setLastSyncSummary] = useState<string | null>(
    'Menghubungkan ke database pusat...'
  );
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncLogs, setSyncLogs] = useState<SyncLogEntry[]>(() => loadLocalSyncLogs());
  const [pulseAppVersion, setPulseAppVersion] = useState<string | null>(null);
  const [pulseBuildHash, setPulseBuildHash] = useState<string | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;

  const actorContextRef = useRef<{ role: UserRole; name: string }>({
    role: activeRole,
    name: actorName || (activeRole === 'admin' ? 'Administrator' : activeRole === 'guru' ? 'Guru' : 'Peserta Ujian'),
  });
  actorContextRef.current = {
    role: activeRole,
    name: actorName || (activeRole === 'admin' ? 'Administrator' : activeRole === 'guru' ? 'Guru' : 'Peserta Ujian'),
  };

  const deviceIdRef = useRef<string>(getOrCreateDeviceId());
  const bcRef = useRef<BroadcastChannel | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const adminMigratedRef = useRef(false);
  const cloudBootstrapDoneRef = useRef(false);
  const cloudSeededConfirmRef = useRef(false);
  const hadCloudDocsRef = useRef<Record<string, boolean>>({});
  const pendingDeletedIdsRef = useRef<Map<string, number>>(new Map());
  const pendingQueueRef = useRef<PendingSyncMutation[]>(loadPendingQueue());
  const flushingQueueRef = useRef(false);
  const pendingColWritesRef = useRef<Record<string, boolean>>({});
  const remotePulseVersionRef = useRef<string | null>(null);
  const remotePulseHashRef = useRef<string | null>(null);
  const pulseBootSyncedRef = useRef(false);
  const autoRetryTimerRef = useRef<number | null>(null);
  const manualReconnectFnRef = useRef<(() => void) | null>(null);
  const backgroundFlushTimerRef = useRef<number | null>(null);
  const queueRetryAttemptRef = useRef<number>(0);
  const examChunksCacheRef = useRef<Map<string, Question[]>>(new Map());
  const examsSnapSeqRef = useRef<number>(0);
  const lastLiveStreamPruneAtRef = useRef<number>(0);
  const lastSyncLogsPruneAtRef = useRef<number>(0);
  const lastFeedbackPruneAtRef = useRef<number>(0);

  const hydrateExamsFromRawDocs = useCallback(
    async (rawDocs: Array<Record<string, unknown>>, fallbackList?: ExamSchedule[]): Promise<ExamSchedule[]> => {
      const isStudent = actorContextRef.current.role === 'siswa';
      const missingChunkIds = new Set<string>();
      for (const raw of rawDocs) {
        // Students only need question chunks for currently active exams to avoid unnecessary reads
        if (isStudent && raw.aktif === false) continue;
        const inlineQs = Array.isArray(raw.questionsSnapshot) ? raw.questionsSnapshot : [];
        const chunkIds = Array.isArray(raw.snapshotChunkIds)
          ? raw.snapshotChunkIds.map((id) => String(id)).filter(Boolean)
          : [];
        if (inlineQs.length === 0 && chunkIds.length > 0) {
          for (const cid of chunkIds) {
            if (!examChunksCacheRef.current.has(cid)) {
              missingChunkIds.add(cid);
            }
          }
        }
      }

      if (missingChunkIds.size > 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
        await runWithConcurrencyLimit(Array.from(missingChunkIds), 4, async (cid) => {
          try {
            const snap = await withTimeout(
              getDoc(doc(db, EXAM_CHUNK_COLLECTION, cid)),
              4500,
              'Timeout muat potongan soal ujian.'
            );
            if (snap.exists()) {
              const data = snap.data() as { questions?: Question[] };
              if (Array.isArray(data.questions)) {
                examChunksCacheRef.current.set(cid, data.questions);
              }
            }
          } catch {
            // Keep fallback questions if chunk fetch temporarily fails
          }
        });
      }

      const fallbackMap = new Map<string, Question[]>();
      if (fallbackList) {
        for (const ex of fallbackList) {
          if (Array.isArray(ex.questionsSnapshot) && ex.questionsSnapshot.length > 0) {
            fallbackMap.set(ex.id, ex.questionsSnapshot);
          }
        }
      }

      return rawDocs.map((raw) =>
        reassembleExamScheduleFromChunks(
          raw,
          examChunksCacheRef.current,
          fallbackMap.get(String(raw.id || ''))
        )
      );
    },
    []
  );

  const ensureExamQuestionsLoaded = useCallback(async (examId: string): Promise<Question[]> => {
    const existing = stateRef.current.exams.find((e) => e.id === examId);
    if (existing && Array.isArray(existing.questionsSnapshot) && existing.questionsSnapshot.length > 0) {
      return existing.questionsSnapshot;
    }

    let rawExam: Record<string, unknown> | null = existing
      ? (existing as unknown as Record<string, unknown>)
      : null;

    const existingChunks = Array.isArray(existing?.snapshotChunkIds)
      ? existing!.snapshotChunkIds
      : [];

    if (!rawExam || (existingChunks.length === 0 && (!existing?.questionsSnapshot || existing.questionsSnapshot.length === 0))) {
      try {
        const snap = await withTimeout(
          getDoc(doc(db, 'exams', examId)),
          4500,
          'Timeout memuat detail jadwal ujian.'
        );
        if (snap.exists()) {
          rawExam = { ...(snap.data() as Record<string, unknown>), id: snap.id };
        }
      } catch {
        // Ignore and fallback to local state
      }
    }

    if (!rawExam) return existing?.questionsSnapshot || [];

    const hydrated = await hydrateExamsFromRawDocs([rawExam], stateRef.current.exams);
    const resolvedExam = hydrated[0];
    if (resolvedExam && resolvedExam.questionsSnapshot.length > 0) {
      setState((prev) => ({
        ...prev,
        exams: prev.exams.some((e) => e.id === examId)
          ? prev.exams.map((e) => (e.id === examId ? resolvedExam : e))
          : prev.exams,
      }));
      return resolvedExam.questionsSnapshot;
    }
    return existing?.questionsSnapshot || [];
  }, [hydrateExamsFromRawDocs]);

  const refreshPendingSnapshotFlag = useCallback(() => {
    const anyPending = Object.values(pendingColWritesRef.current).some(Boolean);
    setHasSnapshotPendingWrites(anyPending);
  }, []);

  const broadcastSyncMeta = useCallback(
    (meta: { lastSyncedAt: string | null; lastSyncSummary: string | null; syncError: string | null }) => {
      try {
        bcRef.current?.postMessage({
          type: 'SYNC_META',
          payload: meta,
        });
      } catch {
        // Ignore broadcast errors
      }
    },
    []
  );

  const recordSyncLog = useCallback(
    (params: {
      id?: string;
      status: SyncLogStatus;
      summary: string;
      details: string;
      collection: string;
      errorMessage?: string;
      publishPulse?: boolean;
    }) => {
      const { entity, action } = inferSyncMetadataFromLabel(params.summary, params.collection);
      const actor = actorContextRef.current;
      const entry = createSyncLogEntry({
        id: params.id,
        status: params.status,
        entity,
        action,
        actorRole: actor.role,
        actorName: actor.name,
        summary: params.summary,
        details: params.details,
        collection: params.collection,
        deviceId: deviceIdRef.current,
        errorMessage: params.errorMessage,
      });

      let nextMergedLogs: SyncLogEntry[] | null = null;
      setSyncLogs((prev) => {
        const merged = mergeAndSortSyncLogs([entry], prev, MAX_SYNC_LOGS);
        nextMergedLogs = merged;
        return merged;
      });
      queueMicrotask(() => {
        if (!nextMergedLogs) return;
        try {
          bcRef.current?.postMessage({
            type: 'SYNC_LOGS',
            payload: nextMergedLogs,
          });
        } catch {
          // Ignore broadcast errors
        }
      });

      // Skip remote sync_logs writes for high-concurrency student submissions so >100 simultaneous
      // students do not double Firestore/IndexedDB write traffic; Guru & Admin keep full cloud audit logs.
      if (actor.role !== 'siswa' && (typeof navigator === 'undefined' || navigator.onLine)) {
        void setDoc(
          doc(db, 'sync_logs', entry.id),
          removeUndefinedFields(entry as unknown as Record<string, unknown>)
        ).catch(() => {});

        // Only structural guru/admin/system updates publish to the global cbt_sync_pulse doc
        // so >100 concurrent student exam submissions do not contend on a single Firestore doc.
        if (params.publishPulse && params.status === 'Berhasil') {
          const monotonicVersion = resolveMonotonicPulseVersion(
            APP_VERSION,
            remotePulseVersionRef.current
          );
          const canWriteLocalHash = !isNewerAppVersion(remotePulseVersionRef.current, APP_VERSION);
          void setDoc(doc(db, 'settings', 'cbt_sync_pulse'), {
            rev: entry.timestampMs,
            updatedAt: entry.timestamp,
            summary: entry.summary,
            actorName: entry.actorName,
            actorRole: entry.actorRole,
            collection: entry.collection,
            deviceId: entry.deviceId,
            appVersion: monotonicVersion,
            buildHash: canWriteLocalHash
              ? APP_BUILD_HASH
              : remotePulseHashRef.current || APP_BUILD_HASH,
            schemaVersion: APP_SCHEMA_VERSION,
          }).catch(() => {});
        }
      }
    },
    []
  );

  const markPendingDeletes = useCallback((colName: string, ids: string[]) => {
    const now = Date.now();
    pruneExpiredMapEntries(pendingDeletedIdsRef.current, now, 15_000);
    hadCloudDocsRef.current[colName] = true;
    for (const id of ids) {
      pendingDeletedIdsRef.current.set(`${colName}:${id}`, now);
    }
  }, []);

  const scheduleSaveLocalState = useCallback((next: CbtDatabaseState) => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      saveLocalState(next);
    }, 350);
  }, []);

  const hasMountedPersistRef = useRef(false);
  useEffect(() => {
    if (!hasMountedPersistRef.current) {
      hasMountedPersistRef.current = true;
      return;
    }
    scheduleSaveLocalState(stateRef.current);
  }, [
    state.subjects,
    state.classes,
    state.teachers,
    state.admins,
    state.questions,
    state.exams,
    state.results,
    state.feedbacks,
    scheduleSaveLocalState,
  ]);

  const hasMountedLogsPersistRef = useRef(false);
  useEffect(() => {
    if (!hasMountedLogsPersistRef.current) {
      hasMountedLogsPersistRef.current = true;
      return;
    }
    saveLocalSyncLogs(syncLogs);
  }, [syncLogs]);

  const updateAndBroadcast = useCallback(
    (updater: (prev: CbtDatabaseState) => CbtDatabaseState) => {
      let nextSnapshot: CbtDatabaseState | null = null;
      setState((prev) => {
        const next = updater(prev);
        nextSnapshot = next;
        return next;
      });
      queueMicrotask(() => {
        if (!nextSnapshot) return;
        try {
          bcRef.current?.postMessage({
            type: 'SYNC_STATE',
            payload: { ...nextSnapshot, liveStreams: [] },
          });
        } catch {
          // Ignore broadcast errors
        }
      });
    },
    []
  );

  const enqueueAndSaveMutation = useCallback((mutation: PendingSyncMutation) => {
    const nextQueue = enqueuePendingMutation(pendingQueueRef.current, mutation);
    pendingQueueRef.current = nextQueue;
    savePendingQueue(nextQueue);
    setQueuedMutationsCount(nextQueue.length);
  }, []);

  const flushPendingQueueRef = useRef<(() => Promise<void>) | null>(null);

  const scheduleBackgroundQueueFlush = useCallback((delayMs: number) => {
    if (typeof window === 'undefined') return;
    if (backgroundFlushTimerRef.current !== null) {
      window.clearTimeout(backgroundFlushTimerRef.current);
    }
    backgroundFlushTimerRef.current = window.setTimeout(() => {
      backgroundFlushTimerRef.current = null;
      void flushPendingQueueRef.current?.();
    }, Math.max(250, delayMs));
  }, []);

  const flushPendingQueue = useCallback(async () => {
    if (flushingQueueRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setCloudConnected(false);
      return;
    }
    if (pendingQueueRef.current.length === 0) {
      queueRetryAttemptRef.current = 0;
      return;
    }

    flushingQueueRef.current = true;
    setActiveWritesCount((c) => c + 1);
    setSyncError(null);
    const flushedLabels: string[] = [];
    const flushedCols = new Set<string>();
    let lastTransientError: string | null = null;

    try {
      const snapshotOps = [...pendingQueueRef.current];
      await runWithConcurrencyLimit(snapshotOps, 4, async (nextOp) => {
        try {
          await executeSingleMutation(nextOp, 5500);
          flushedLabels.push(nextOp.label);
          flushedCols.add(nextOp.colName);
          pendingQueueRef.current = removePendingMutationByOpId(
            pendingQueueRef.current,
            nextOp.opId
          );
          savePendingQueue(pendingQueueRef.current);
          setQueuedMutationsCount(pendingQueueRef.current.length);
        } catch (opErr) {
          if (isPermanentFirestoreError(opErr)) {
            // Drop permanently invalid/oversized queued mutations so healthy future saves never stall
            pendingQueueRef.current = removePendingMutationByOpId(
              pendingQueueRef.current,
              nextOp.opId
            );
            savePendingQueue(pendingQueueRef.current);
            setQueuedMutationsCount(pendingQueueRef.current.length);
          } else {
            lastTransientError =
              opErr instanceof Error ? opErr.message : 'Koneksi pusat sedang sibuk';
          }
        }
      });

      const remaining = pendingQueueRef.current.length;
      if (remaining === 0) {
        queueRetryAttemptRef.current = 0;
        const nowIso = new Date().toISOString();
        const summary =
          flushedLabels.length > 0
            ? 'Antrean perubahan berhasil disinkronkan ke pusat'
            : 'Database pusat tersinkronisasi';
        setCloudConnected(true);
        setLastSyncedAt(nowIso);
        setLastSyncSummary(summary);
        setSyncError(null);
        broadcastSyncMeta({
          lastSyncedAt: nowIso,
          lastSyncSummary: summary,
          syncError: null,
        });
        if (flushedLabels.length > 0) {
          recordSyncLog({
            status: 'Berhasil',
            summary,
            details: `Antrean terkirim (${flushedLabels.length} operasi): ${flushedLabels.slice(0, 4).join(', ')}`,
            collection: Array.from(flushedCols).join(',') || 'system',
            publishPulse: true,
          });
        }
      } else {
        queueRetryAttemptRef.current += 1;
        const retryDelay = computeJitteredRetryDelayMs(queueRetryAttemptRef.current);
        scheduleBackgroundQueueFlush(retryDelay);
        if (flushedLabels.length > 0) {
          setLastSyncedAt(new Date().toISOString());
          setLastSyncSummary(
            `${flushedLabels.length} terkirim · ${remaining} menunggu giliran sinkron otomatis`
          );
        }
        if (lastTransientError && queueRetryAttemptRef.current >= 4) {
          setSyncError(lastTransientError);
        }
      }
    } finally {
      flushingQueueRef.current = false;
      setActiveWritesCount((c) => Math.max(0, c - 1));
    }
  }, [broadcastSyncMeta, recordSyncLog, scheduleBackgroundQueueFlush]);

  flushPendingQueueRef.current = flushPendingQueue;

  const runSyncedMutations = useCallback(
    async (
      label: string,
      ops: PendingSyncMutation[],
      writeTimeoutMs: number = DEFAULT_SINGLE_WRITE_TIMEOUT_MS
    ): Promise<SyncMutationOutcome> => {
      if (ops.length === 0) return { syncedToCloud: true, queued: false };
      const logId = `slog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const cols = Array.from(new Set(ops.map((o) => o.colName))).join(',');
      const details = describeMutationDetails(ops);

      const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
      if (isOffline) {
        setCloudConnected(false);
        for (const op of ops) enqueueAndSaveMutation(op);
        setLastSyncSummary(`${label} (menunggu internet)`);
        recordSyncLog({
          id: logId,
          status: 'Menunggu',
          summary: label,
          details: `${details} · Masuk antrean offline lokal`,
          collection: cols,
        });
        return { syncedToCloud: false, queued: true };
      }

      setActiveWritesCount((c) => c + 1);
      setSyncError(null);

      let completedIdx = 0;
      try {
        for (; completedIdx < ops.length; completedIdx++) {
          await executeSingleMutation(ops[completedIdx], writeTimeoutMs);
        }

        const nowIso = new Date().toISOString();
        setLastSyncedAt(nowIso);
        setLastSyncSummary(label);
        setSyncError(null);
        setCloudConnected(true);
        broadcastSyncMeta({
          lastSyncedAt: nowIso,
          lastSyncSummary: label,
          syncError: null,
        });
        recordSyncLog({
          id: logId,
          status: 'Berhasil',
          summary: label,
          details,
          collection: cols,
          publishPulse: true,
        });
        return { syncedToCloud: true, queued: false };
      } catch (err) {
        const permanent = isPermanentFirestoreError(err);
        if (!permanent) {
          for (let i = completedIdx; i < ops.length; i++) {
            enqueueAndSaveMutation(ops[i]);
          }
          scheduleBackgroundQueueFlush(computeJitteredRetryDelayMs(0, 900, 2600));
        }
        const rawMsg = err instanceof Error ? err.message : String(err || '');
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          setCloudConnected(false);
          setLastSyncSummary(`${label} (tersimpan lokal)`);
          recordSyncLog({
            id: logId,
            status: 'Menunggu',
            summary: label,
            details: `${details} · Koneksi terputus, disimpan ke antrean`,
            collection: cols,
          });
          return { syncedToCloud: false, queued: true };
        }
        if (!permanent) {
          // Transient timeout / >100-user burst congestion: queued safely for automatic jittered retry
          setLastSyncSummary(`${label} (antrean sinkron otomatis)`);
          setSyncError(null);
          recordSyncLog({
            id: logId,
            status: 'Menunggu',
            summary: label,
            details: `${details} · Dialihkan ke antrean cepat latar belakang`,
            collection: cols,
          });
          return { syncedToCloud: false, queued: true };
        }
        const msg = rawMsg || 'Data ditolak server pusat';
        setSyncError(msg);
        recordSyncLog({
          id: logId,
          status: 'Gagal',
          summary: label,
          details,
          collection: cols,
          errorMessage: msg,
        });
        return { syncedToCloud: false, queued: false, errorMessage: msg };
      } finally {
        setActiveWritesCount((c) => Math.max(0, c - 1));
      }
    },
    [broadcastSyncMeta, enqueueAndSaveMutation, recordSyncLog, scheduleBackgroundQueueFlush]
  );

  const forceSyncNow = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const offlineMsg = 'Perangkat sedang offline. Perubahan tersimpan lokal dan akan dikirim saat online.';
      setCloudConnected(false);
      setConnectionPhase('offline');
      setSyncError(offlineMsg);
      recordSyncLog({
        status: 'Menunggu',
        summary: 'Sinkronisasi manual tertunda (Offline)',
        details: 'Perangkat tidak terhubung ke internet',
        collection: 'settings',
        errorMessage: offlineMsg,
      });
      return;
    }

    setActiveWritesCount((c) => c + 1);
    setSyncError(null);
    try {
      await flushPendingQueue();

      const roleNow = actorContextRef.current.role;
      const [metaSnap, subjSnap, clsSnap, examSnap] = await withTimeout(
        Promise.all([
          getDocFromServer(doc(db, 'settings', 'cbt_bootstrap')).catch(() => null),
          getDocsFromServer(collection(db, 'subjects')),
          getDocsFromServer(collection(db, 'classes')),
          getDocsFromServer(collection(db, 'exams')),
        ]),
        DEFAULT_CONNECTION_TIMEOUT_MS,
        'Sinkronisasi manual ke database pusat melewati batas waktu.'
      );
      void metaSnap;

      const staffSnaps =
        roleNow !== 'siswa'
          ? await withTimeout(
              Promise.all([
                getDocsFromServer(collection(db, 'teachers')),
                getDocsFromServer(collection(db, 'admins')),
                getDocsFromServer(collection(db, 'questions')),
                getDocsFromServer(collection(db, 'results')),
                getDocsFromServer(
                  query(
                    collection(db, 'feedbacks'),
                    orderBy('createdAtMs', 'desc'),
                    limit(MAX_FEEDBACKS_RETAINED)
                  )
                ).catch(() => null),
              ]),
              DEFAULT_CONNECTION_TIMEOUT_MS,
              'Sinkronisasi data guru/admin/soal melewati batas waktu.'
            )
          : null;

      const primaryAdmin = await buildPrimaryAdminAccount();

      const filterServerCol = (
        colName: string,
        snapDocs: typeof subjSnap.docs
      ): Array<Record<string, unknown> & { id: string }> =>
        filterOutPendingDeletes(
          snapDocs.map((d) => ({ ...(d.data() as Record<string, unknown>), id: d.id })),
          pendingDeletedIdsRef.current,
          (d) => `${colName}:${String(d.id)}`
        ) as Array<Record<string, unknown> & { id: string }>;

      const nextSubjects = !subjSnap.empty
        ? (filterServerCol('subjects', subjSnap.docs).map((d) => {
            const nama = String(d.nama || '');
            return {
              ...d,
              nama,
              kode: String(d.kode || nama.slice(0, 5).toUpperCase()),
              createdAt: String(d.createdAt || new Date().toISOString()),
            };
          }) as unknown as SubjectItem[])
        : null;

      const nextClasses = !clsSnap.empty
        ? (filterServerCol('classes', clsSnap.docs).map((d) => {
            const nama = String(d.nama || '');
            return {
              ...d,
              nama,
              tingkat: String(d.tingkat || nama),
              createdAt: String(d.createdAt || new Date().toISOString()),
            };
          }) as unknown as ClassItem[])
        : null;

      const nextExams = !examSnap.empty
        ? await hydrateExamsFromRawDocs(
            filterServerCol('exams', examSnap.docs),
            stateRef.current.exams
          )
        : null;

      let nextTeachers: TeacherAccount[] | null = null;
      let cleanAdmins: AdminAccount[] = [];
      let nextQuestions: Question[] | null = null;
      let nextResults: ExamResult[] | null = null;
      let nextFeedbacks: StudentFeedback[] | null = null;
      if (staffSnaps) {
        const [teachSnap, adminSnap, qSnap, rSnap, fbSnap] = staffSnaps;
        if (!teachSnap.empty) {
          nextTeachers = filterServerCol('teachers', teachSnap.docs).map((d) => {
            const primaryMapel = String(d.mataPelajaran || d.mapel || 'Matematika');
            const list = Array.isArray(d.mataPelajaranList)
              ? d.mataPelajaranList.map((m) => String(m)).filter(Boolean)
              : [primaryMapel];
            return {
              ...d,
              nama: String(d.nama || ''),
              mataPelajaran: primaryMapel,
              mataPelajaranList: Array.from(new Set([primaryMapel, ...list])),
              usernameHash: String(d.usernameHash || ''),
              usernameMasked: '••••••••',
              passwordHash: String(d.passwordHash || d.passHash || ''),
              aktif: d.aktif !== false,
              createdAt: String(d.createdAt || new Date().toISOString()),
            };
          }) as unknown as TeacherAccount[];
        }
        const rawAdmins = adminSnap.docs.map((d) => ({
          ...(d.data() as Record<string, unknown>),
          id: d.id,
        })) as unknown as AdminAccount[];
        cleanAdmins = rawAdmins.filter(
          (a) => !LEGACY_ADMIN_IDS.includes(a.id) && a.id !== PRIMARY_ADMIN_ID
        );
        if (!qSnap.empty || hadCloudDocsRef.current.questions || cloudSeededConfirmRef.current) {
          if (!qSnap.empty) hadCloudDocsRef.current.questions = true;
          nextQuestions = filterServerCol('questions', qSnap.docs).map((d) => ({
            ...d,
            pertanyaanHtml: String(d.pertanyaanHtml || ''),
            opsi: Array.isArray(d.opsi) ? d.opsi.map((o) => String(o || '')) : [],
            kunciJawaban: Array.isArray(d.kunciJawaban) ? d.kunciJawaban.map((k) => String(k || '')) : [],
          })) as unknown as Question[];
        }
        if (!rSnap.empty || hadCloudDocsRef.current.results || cloudSeededConfirmRef.current) {
          if (!rSnap.empty) hadCloudDocsRef.current.results = true;
          nextResults = filterServerCol('results', rSnap.docs).map((d) => ({
            ...d,
            jawabanDetail: Array.isArray(d.jawabanDetail) ? d.jawabanDetail : [],
            status: d.status === 'Pelanggaran' ? 'Pelanggaran' : 'Selesai',
          })) as unknown as ExamResult[];
        }
        if (fbSnap && (!fbSnap.empty || hadCloudDocsRef.current.feedbacks || cloudSeededConfirmRef.current)) {
          if (!fbSnap.empty) hadCloudDocsRef.current.feedbacks = true;
          nextFeedbacks = filterServerCol('feedbacks', fbSnap.docs).map((d) =>
            normalizeFeedbackRecord(d, d.id)
          );
        }
      }

      let syncedStateSnapshot: CbtDatabaseState | null = null;
      setState((prev) => {
        const next: CbtDatabaseState = {
          ...prev,
          subjects: nextSubjects ?? prev.subjects,
          classes: nextClasses ?? prev.classes,
          teachers: nextTeachers ?? prev.teachers,
          admins: [primaryAdmin, ...cleanAdmins],
          exams: nextExams ?? prev.exams,
          questions: nextQuestions ?? prev.questions,
          results: nextResults ?? prev.results,
          feedbacks: nextFeedbacks ?? prev.feedbacks,
        };
        syncedStateSnapshot = next;
        return next;
      });
      queueMicrotask(() => {
        if (!syncedStateSnapshot) return;
        try {
          bcRef.current?.postMessage({
            type: 'SYNC_STATE',
            payload: { ...syncedStateSnapshot, liveStreams: [] },
          });
        } catch {
          // Ignore broadcast errors
        }
      });

      const nowIso = new Date().toISOString();
      const summary = 'Sinkronisasi manual & tarik data pusat selesai';
      setCloudConnected(true);
      setConnectionPhase('connected');
      setConnectionError(null);
      setHasConfirmedCloudSync(true);
      setLastSyncedAt(nowIso);
      setLastSyncSummary(summary);
      broadcastSyncMeta({
        lastSyncedAt: nowIso,
        lastSyncSummary: summary,
        syncError: null,
      });
      recordSyncLog({
        status: 'Berhasil',
        summary,
        details: 'Antrean lokal terkirim & seluruh data terbaru ditarik dari Cloud Firestore',
        collection: 'settings',
        publishPulse: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal menghubungi server database pusat';
      setSyncError(msg);
      recordSyncLog({
        status: 'Gagal',
        summary: 'Verifikasi sinkronisasi manual gagal',
        details: 'Gagal memverifikasi atau menarik data terbaru dari Cloud Firestore',
        collection: 'settings',
        errorMessage: msg,
      });
    } finally {
      setActiveWritesCount((c) => Math.max(0, c - 1));
    }
  }, [broadcastSyncMeta, flushPendingQueue, hydrateExamsFromRawDocs, recordSyncLog]);

  // Core lightweight listeners, cold-start server bootstrap with timeout/auto-retry, & credential initialization
  useEffect(() => {
    let active = true;
    let currentAttempt = 0;

    const clearAutoRetryTimer = () => {
      if (autoRetryTimerRef.current !== null) {
        window.clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
    };

    const normalizeServerDocs = (colName: string, rawDocs: Array<Record<string, unknown>>) =>
      rawDocs.map((d) => {
        if (colName === 'subjects') {
          const nama = String(d.nama || '');
          return {
            ...d,
            nama,
            kode: String(d.kode || nama.slice(0, 5).toUpperCase()),
            createdAt: String(d.createdAt || new Date().toISOString()),
          };
        }
        if (colName === 'classes') {
          const nama = String(d.nama || '');
          return {
            ...d,
            nama,
            tingkat: String(d.tingkat || nama),
            createdAt: String(d.createdAt || new Date().toISOString()),
          };
        }
        if (colName === 'teachers') {
          const primaryMapel = String(d.mataPelajaran || d.mapel || 'Matematika');
          const list = Array.isArray(d.mataPelajaranList)
            ? d.mataPelajaranList.map((m) => String(m)).filter(Boolean)
            : [primaryMapel];
          return {
            ...d,
            nama: String(d.nama || ''),
            mataPelajaran: primaryMapel,
            mataPelajaranList: Array.from(new Set([primaryMapel, ...list])),
            usernameHash: String(d.usernameHash || ''),
            usernameMasked: '••••••••',
            passwordHash: String(d.passwordHash || d.passHash || ''),
            aktif: d.aktif !== false,
            createdAt: String(d.createdAt || new Date().toISOString()),
          };
        }
        if (colName === 'exams') {
          return {
            ...d,
            kelasTarget: Array.isArray(d.kelasTarget) ? d.kelasTarget : ['Semua Kelas'],
            questionsSnapshot: Array.isArray(d.questionsSnapshot) ? d.questionsSnapshot : [],
          };
        }
        if (colName === 'questions') {
          return {
            ...d,
            pertanyaanHtml: String(d.pertanyaanHtml || ''),
            opsi: Array.isArray(d.opsi) ? d.opsi.map((o) => String(o || '')) : [],
            kunciJawaban: Array.isArray(d.kunciJawaban) ? d.kunciJawaban.map((k) => String(k || '')) : [],
          };
        }
        return d;
      });

    const syncInitialDataFromServer = async (attemptNum: number) => {
      if (!active) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setCloudConnected(false);
        setConnectionPhase('offline');
        setConnectionError('Perangkat tidak terhubung ke internet.');
        return;
      }

      setConnectionPhase(attemptNum === 0 ? 'connecting' : 'retrying');
      setRetryAttempt(attemptNum);
      if (attemptNum === 0) {
        setConnectionError(null);
      }

      try {
        // Verify standalone API health asynchronously alongside direct Firestore server fetch (6.5s strict timeout)
        void fetchWithTimeout(`/api/health?_cb=${Date.now()}`, { cache: 'no-store' }, 5000).catch(
          () => null
        );

        const metaRef = doc(db, 'settings', 'cbt_bootstrap');
        const metaSnap = await withTimeout(
          getDocFromServer(metaRef),
          DEFAULT_CONNECTION_TIMEOUT_MS,
          'Koneksi ke database pusat melewati batas waktu (6,5 detik).'
        );

        if (!active) return;

        if (!metaSnap.exists()) {
          const seeded = await buildInitialState();
          const current = stateRef.current;
          const subjectsToSeed = current.subjects.length ? current.subjects : seeded.subjects;
          const classesToSeed = current.classes.length ? current.classes : seeded.classes;
          const teachersToSeed = current.teachers.length ? current.teachers : seeded.teachers;
          const questionsToSeed = current.questions.length ? current.questions : seeded.questions;
          const examsToSeed = current.exams.length ? current.exams : seeded.exams;

          await withTimeout(
            Promise.all([
              commitFirestoreSetChunks(
                'subjects',
                subjectsToSeed.map((s) => ({ id: s.id, data: s as unknown as Record<string, unknown> }))
              ),
              commitFirestoreSetChunks(
                'classes',
                classesToSeed.map((c) => ({ id: c.id, data: c as unknown as Record<string, unknown> }))
              ),
              commitFirestoreSetChunks(
                'teachers',
                teachersToSeed.map((t) => ({ id: t.id, data: t as unknown as Record<string, unknown> }))
              ),
              commitFirestoreSetChunks(
                'questions',
                questionsToSeed.map((q) => ({ id: q.id, data: q as unknown as Record<string, unknown> }))
              ),
              commitFirestoreSetChunks(
                'exams',
                examsToSeed.map((ex) => ({ id: ex.id, data: ex as unknown as Record<string, unknown> }))
              ),
            ]),
            DEFAULT_CONNECTION_TIMEOUT_MS,
            'Inisialisasi database awal melewati batas waktu.'
          );
          await withTimeout(
            setDoc(metaRef, {
              seeded: true,
              seededAt: new Date().toISOString(),
            }),
            DEFAULT_CONNECTION_TIMEOUT_MS,
            'Simpan penanda database awal melewati batas waktu.'
          );
        }

        cloudBootstrapDoneRef.current = true;
        cloudSeededConfirmRef.current = true;
        hadCloudDocsRef.current = {
          subjects: true,
          classes: true,
          teachers: true,
          exams: true,
          questions: true,
          results: true,
          feedbacks: true,
        };

        clearAutoRetryTimer();
        setCloudConnected(true);
        setConnectionPhase('connected');
        setConnectionError(null);
        setRetryAttempt(0);
        setHasConfirmedCloudSync(true);
        setSyncError(null);
        setLastSyncedAt(new Date().toISOString());
        setLastSyncSummary('Terhubung real-time dengan database pusat');

        if (pendingQueueRef.current.length > 0) {
          void flushPendingQueue();
        }
      } catch (err) {
        if (!active) return;
        const msg =
          err instanceof Error && err.message
            ? err.message
            : 'Gagal menghubungi database pusat.';
        setConnectionError(msg);

        if (attemptNum < MAX_AUTO_RETRY_ATTEMPTS) {
          const nextAttempt = attemptNum + 1;
          const delayMs = computeRetryDelayMs(nextAttempt);
          setConnectionPhase('retrying');
          setRetryAttempt(nextAttempt);
          clearAutoRetryTimer();
          autoRetryTimerRef.current = window.setTimeout(() => {
            autoRetryTimerRef.current = null;
            currentAttempt = nextAttempt;
            void syncInitialDataFromServer(nextAttempt);
          }, delayMs);
        } else {
          setConnectionPhase('error');
        }
      }
    };

    manualReconnectFnRef.current = () => {
      clearAutoRetryTimer();
      currentAttempt = 0;
      void syncInitialDataFromServer(0);
    };

    const init = async () => {
      const primaryAdmin = await buildPrimaryAdminAccount();
      if (!active) return;

      const existing = loadLocalState();
      const needsSeed = shouldSeedInitialDatabase({
        hasLocalSnapshot: Boolean(existing),
        existingExamsCount: existing?.exams.length ?? 0,
        alreadySeededMarker: hasSeededMarker(),
      });

      if (needsSeed) {
        const seeded = await buildInitialState();
        if (!active) return;
        markDatabaseSeeded();
        setState((prev) => ({
          subjects: prev.subjects.length ? prev.subjects : seeded.subjects,
          classes: prev.classes.length ? prev.classes : seeded.classes,
          teachers: prev.teachers.length ? prev.teachers : seeded.teachers,
          admins: [primaryAdmin],
          questions: prev.questions.length ? prev.questions : seeded.questions,
          exams: prev.exams.length ? prev.exams : seeded.exams,
          results: prev.results,
          liveStreams: prev.liveStreams,
          feedbacks: prev.feedbacks,
        }));
      } else {
        markDatabaseSeeded();
        setState((prev) => {
          const filtered = prev.admins.filter(
            (a) => !LEGACY_ADMIN_IDS.includes(a.id) && a.id !== PRIMARY_ADMIN_ID
          );
          const nextAdmins = [primaryAdmin, ...filtered];
          return { ...prev, admins: nextAdmins };
        });
      }
      if (active) setIsReady(true);

      // Run initial server sync asynchronously so UI & login render immediately without blocking
      void syncInitialDataFromServer(currentAttempt);
    };

    void init();

    // Multi-tab instant sync (never wipe in-memory liveStreams!)
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(BC_NAME);
      bcRef.current = bc;
      bc.onmessage = (ev) => {
        if (ev.data?.type === 'SYNC_STATE' && ev.data?.payload) {
          const incoming = ev.data.payload as CbtDatabaseState;
          setState((prev) => ({
            ...incoming,
            feedbacks: Array.isArray(incoming.feedbacks) ? incoming.feedbacks : prev.feedbacks,
            liveStreams: prev.liveStreams,
          }));
        } else if (ev.data?.type === 'SYNC_META' && ev.data?.payload) {
          const meta = ev.data.payload as {
            lastSyncedAt: string | null;
            lastSyncSummary: string | null;
            syncError: string | null;
          };
          if (meta.lastSyncedAt) setLastSyncedAt(meta.lastSyncedAt);
          if (meta.lastSyncSummary) setLastSyncSummary(meta.lastSyncSummary);
          setSyncError(meta.syncError);
        } else if (ev.data?.type === 'SYNC_LOGS' && Array.isArray(ev.data?.payload)) {
          const incomingLogs = ev.data.payload as SyncLogEntry[];
          setSyncLogs((prev) => mergeAndSortSyncLogs(incomingLogs, prev, MAX_SYNC_LOGS));
        }
      };
    }

    // Fallback storage-event listener for Safari/iOS installed PWAs across tabs/windows
    const onStorageSync = (ev: StorageEvent) => {
      if (ev.key === LS_KEY && ev.newValue) {
        try {
          const parsed = JSON.parse(ev.newValue) as CbtDatabaseState;
          setState((prev) => ({
            ...parsed,
            feedbacks: Array.isArray(parsed.feedbacks) ? parsed.feedbacks : prev.feedbacks,
            liveStreams: prev.liveStreams,
          }));
        } catch {
          // Ignore malformed JSON
        }
      } else if (ev.key === SYNC_LOGS_LS_KEY && ev.newValue) {
        try {
          const parsedLogs = JSON.parse(ev.newValue) as SyncLogEntry[];
          if (Array.isArray(parsedLogs)) {
            setSyncLogs((prev) => mergeAndSortSyncLogs(parsedLogs, prev, MAX_SYNC_LOGS));
          }
        } catch {
          // Ignore malformed JSON
        }
      }
    };

    // Online/offline & periodic retry listeners
    const onOnline = () => {
      setCloudConnected(true);
      setSyncError(null);
      manualReconnectFnRef.current?.();
      void flushPendingQueue();
    };
    const onOffline = () => {
      setCloudConnected(false);
      setConnectionPhase('offline');
    };
    const onBeforeUnload = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        saveLocalState(stateRef.current);
      }
    };
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (pendingQueueRef.current.length > 0) {
        void flushPendingQueue();
      }
    };
    window.addEventListener('storage', onStorageSync);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    window.addEventListener('beforeunload', onBeforeUnload);

    const retryIntervalId = window.setInterval(() => {
      if (pendingQueueRef.current.length > 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
        void flushPendingQueue();
      }
    }, 10_000);

    // Real-time Firestore onSnapshot subscriptions with metadata tracking
    const unsubs: Array<() => void> = [];

    const subscribeCoreCollection = <K extends keyof CbtDatabaseState>(
      colName: string,
      key: K,
      idField: string = 'id'
    ) => {
      try {
        const unsub = onSnapshot(
          collection(db, colName),
          { includeMetadataChanges: true },
          async (snap) => {
            if (!active) return;

            pendingColWritesRef.current[colName] = snap.metadata.hasPendingWrites;
            refreshPendingSnapshotFlag();

            if (!snap.metadata.fromCache) {
              setCloudConnected(true);
              setConnectionPhase('connected');
              setConnectionError(null);
              setSyncError(null);
              setRetryAttempt(0);
              setHasConfirmedCloudSync(true);
              if (autoRetryTimerRef.current !== null) {
                window.clearTimeout(autoRetryTimerRef.current);
                autoRetryTimerRef.current = null;
              }
              if (!snap.metadata.hasPendingWrites && pendingQueueRef.current.length === 0) {
                setLastSyncedAt(new Date().toISOString());
              }
            }

            // Sync/migrate Firestore admins so rizqi / rizqi123 is always active and legacy defaults are removed
            if (colName === 'admins') {
              const primaryAdmin = await buildPrimaryAdminAccount();
              if (!active) return;
              const rawAdmins = snap.docs.map((d) => ({
                ...(d.data() as Record<string, unknown>),
                id: d.id,
              })) as unknown as AdminAccount[];

              const hasLegacy = rawAdmins.some((a) => LEGACY_ADMIN_IDS.includes(a.id));
              const hasUpdatedPrimary = rawAdmins.some(
                (a) =>
                  a.id === PRIMARY_ADMIN_ID &&
                  a.usernameHash === primaryAdmin.usernameHash &&
                  a.passwordHash === primaryAdmin.passwordHash
              );

              if ((!hasUpdatedPrimary || hasLegacy) && !adminMigratedRef.current) {
                adminMigratedRef.current = true;
                try {
                  const batch = writeBatch(db);
                  LEGACY_ADMIN_IDS.forEach((legacyId) => {
                    if (rawAdmins.some((a) => a.id === legacyId)) {
                      batch.delete(doc(db, 'admins', legacyId));
                    }
                  });
                  batch.set(
                    doc(db, 'admins', PRIMARY_ADMIN_ID),
                    removeUndefinedFields(primaryAdmin)
                  );
                  await withTimeout(
                    batch.commit(),
                    DEFAULT_CONNECTION_TIMEOUT_MS,
                    'Migrasi admin melewati batas waktu.'
                  );
                } catch {
                  // Offline / fallback handled locally below
                }
              }

              const cleanAdmins = rawAdmins.filter(
                (a) => !LEGACY_ADMIN_IDS.includes(a.id) && a.id !== PRIMARY_ADMIN_ID
              );
              const mergedAdmins = [primaryAdmin, ...cleanAdmins];
              setState((prev) => ({ ...prev, admins: mergedAdmins }));
              return;
            }

            // If Firestore is empty and has never been confirmed seeded from server, keep seed defaults
            if (
              snap.empty &&
              !hadCloudDocsRef.current[colName] &&
              !cloudSeededConfirmRef.current
            ) {
              return;
            }
            if (!snap.empty) {
              hadCloudDocsRef.current[colName] = true;
            }

            const rawDocs = filterOutPendingDeletes(
              snap.docs.map((d) => ({
                ...(d.data() as Record<string, unknown>),
                [idField]: d.id,
              })),
              pendingDeletedIdsRef.current,
              (d) => `${colName}:${String((d as Record<string, unknown>)[idField])}`
            );

            if (colName === 'exams') {
              const snapSeq = ++examsSnapSeqRef.current;
              const hydratedExams = await hydrateExamsFromRawDocs(rawDocs, stateRef.current.exams);
              if (!active || snapSeq !== examsSnapSeqRef.current) return;
              setState((prev) => ({ ...prev, exams: hydratedExams }));
              return;
            }

            const normalizedDocs = rawDocs.map((d) => {
              if (colName === 'subjects') {
                const nama = String(d.nama || '');
                return {
                  ...d,
                  nama,
                  kode: String(d.kode || nama.slice(0, 5).toUpperCase()),
                  createdAt: String(d.createdAt || new Date().toISOString()),
                };
              }
              if (colName === 'classes') {
                const nama = String(d.nama || '');
                return {
                  ...d,
                  nama,
                  tingkat: String(d.tingkat || nama),
                  createdAt: String(d.createdAt || new Date().toISOString()),
                };
              }
              if (colName === 'teachers') {
                const primaryMapel = String(d.mataPelajaran || d.mapel || 'Matematika');
                const list = Array.isArray(d.mataPelajaranList)
                  ? d.mataPelajaranList.map((m) => String(m)).filter(Boolean)
                  : [primaryMapel];
                return {
                  ...d,
                  nama: String(d.nama || ''),
                  mataPelajaran: primaryMapel,
                  mataPelajaranList: Array.from(new Set([primaryMapel, ...list])),
                  usernameHash: String(d.usernameHash || ''),
                  usernameMasked: '••••••••',
                  passwordHash: String(d.passwordHash || d.passHash || ''),
                  aktif: d.aktif !== false,
                  createdAt: String(d.createdAt || new Date().toISOString()),
                };
              }
              return d;
            }) as unknown as CbtDatabaseState[K];

            setState((prev) => ({ ...prev, [key]: normalizedDocs }));
          },
          (err) => {
            if (!active) return;
            if (!navigator.onLine) setCloudConnected(false);
            else if (err?.message) {
              setSyncError(`Sinkronisasi ${colName} tertunda: ${err.message}`);
            }
          }
        );
        unsubs.push(unsub);
      } catch {
        // Ignore Firestore initialization edge cases
      }
    };

    subscribeCoreCollection('subjects', 'subjects');
    subscribeCoreCollection('classes', 'classes');
    subscribeCoreCollection('exams', 'exams');

    // Global cross-device real-time sync pulse listener (updates sync status & appVersion across ALL devices)
    try {
      const unsubPulse = onSnapshot(
        doc(db, 'settings', 'cbt_sync_pulse'),
        (snap) => {
          if (!active) return;
          if (!snap.exists()) {
            if (
              !pulseBootSyncedRef.current &&
              (typeof navigator === 'undefined' || navigator.onLine)
            ) {
              pulseBootSyncedRef.current = true;
              const nowIso = new Date().toISOString();
              void setDoc(
                doc(db, 'settings', 'cbt_sync_pulse'),
                {
                  rev: Date.now(),
                  updatedAt: nowIso,
                  summary: 'Sinkronisasi versi aplikasi aktif',
                  deviceId: deviceIdRef.current,
                  appVersion: APP_VERSION,
                  buildHash: APP_BUILD_HASH,
                  schemaVersion: APP_SCHEMA_VERSION,
                },
                { merge: true }
              ).catch(() => {});
            }
            return;
          }
          const data = snap.data() as {
            updatedAt?: string;
            summary?: string;
            actorName?: string;
            deviceId?: string;
            appVersion?: string;
            buildHash?: string;
          };
          const remoteVer = data.appVersion ? String(data.appVersion).trim() : '';
          const remoteHash = data.buildHash ? String(data.buildHash).trim() : '';
          if (remoteVer) {
            remotePulseVersionRef.current = remoteVer;
            setPulseAppVersion(remoteVer);
          }
          if (remoteHash) {
            remotePulseHashRef.current = remoteHash;
            setPulseBuildHash(remoteHash);
          }
          // If this live host runs a newer release (or verified newer buildHash of the same release),
          // bump cloud pulse forward so every other installed PWA/browser immediately receives the update!
          // Skip ephemeral localhost test browsers so unpublished local checks never notify external PWAs prematurely.
          const isLoopbackHost =
            typeof window !== 'undefined' &&
            (window.location?.hostname === 'localhost' ||
              window.location?.hostname === '127.0.0.1');
          if (
            !pulseBootSyncedRef.current &&
            !isLoopbackHost &&
            (typeof navigator === 'undefined' || navigator.onLine)
          ) {
            const canAdvanceImmediately = shouldAdvanceCloudSyncPulse({
              clientVersion: APP_VERSION,
              clientBuildHash: APP_BUILD_HASH,
              remoteVersion: remoteVer,
              remoteBuildHash: remoteHash,
            });
            if (canAdvanceImmediately) {
              pulseBootSyncedRef.current = true;
              const nowIso = new Date().toISOString();
              void setDoc(
                doc(db, 'settings', 'cbt_sync_pulse'),
                {
                  rev: Date.now(),
                  updatedAt: nowIso,
                  summary: `Rilis versi aplikasi ${APP_VERSION}`,
                  deviceId: deviceIdRef.current,
                  appVersion: APP_VERSION,
                  buildHash: APP_BUILD_HASH,
                  schemaVersion: APP_SCHEMA_VERSION,
                },
                { merge: true }
              ).catch(() => {});
            } else if (
              remoteVer === APP_VERSION &&
              remoteHash &&
              remoteHash !== APP_BUILD_HASH
            ) {
              pulseBootSyncedRef.current = true;
              void fetchWithTimeout(
                `/api/version?_cb=${Date.now()}`,
                { cache: 'no-store' },
                4500
              )
                .then((res) => (res.ok ? res.json() : null))
                .then(
                  (manifest: { version?: string; buildHash?: string; buildId?: string } | null) => {
                    if (!active || !manifest) return;
                    const authVer = String(manifest.version || '').trim();
                    const authHash = String(manifest.buildHash || manifest.buildId || '').trim();
                    if (
                      shouldAdvanceCloudSyncPulse({
                        clientVersion: APP_VERSION,
                        clientBuildHash: APP_BUILD_HASH,
                        remoteVersion: remoteVer,
                        remoteBuildHash: remoteHash,
                        authoritativeServerVersion: authVer,
                        authoritativeServerBuildHash: authHash,
                      })
                    ) {
                      const nowIso = new Date().toISOString();
                      void setDoc(
                        doc(db, 'settings', 'cbt_sync_pulse'),
                        {
                          rev: Date.now(),
                          updatedAt: nowIso,
                          summary: `Sinkronisasi build ${APP_VERSION}`,
                          deviceId: deviceIdRef.current,
                          appVersion: APP_VERSION,
                          buildHash: APP_BUILD_HASH,
                          schemaVersion: APP_SCHEMA_VERSION,
                        },
                        { merge: true }
                      ).catch(() => {});
                    }
                  }
                )
                .catch(() => {});
            }
          }
          if (data.updatedAt) {
            setLastSyncedAt(String(data.updatedAt));
          }
          if (data.summary) {
            const actorTag =
              data.actorName && data.deviceId !== deviceIdRef.current
                ? `${data.summary} (${data.actorName})`
                : data.summary;
            setLastSyncSummary(actorTag);
          }
        },
        () => {}
      );
      unsubs.push(unsubPulse);
    } catch {
      // Ignore listener init errors
    }

    return () => {
      active = false;
      clearAutoRetryTimer();
      if (backgroundFlushTimerRef.current !== null) {
        window.clearTimeout(backgroundFlushTimerRef.current);
        backgroundFlushTimerRef.current = null;
      }
      manualReconnectFnRef.current = null;
      window.clearInterval(retryIntervalId);
      unsubs.forEach((u) => u());
      bcRef.current?.close();
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        saveLocalState(stateRef.current);
      }
      window.removeEventListener('storage', onStorageSync);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [flushPendingQueue, hydrateExamsFromRawDocs, refreshPendingSnapshotFlag, scheduleSaveLocalState]);

  // Staff & heavy collections (teachers, admins, questions, results, live_streams, sync_logs) ONLY subscribe for Guru & Admin
  useEffect(() => {
    if (activeRole === 'siswa') return;

    let active = true;
    const unsubs: Array<() => void> = [];

    const subscribeHeavyCollection = <K extends keyof CbtDatabaseState>(
      colName: string,
      key: K,
      idField: string = 'id'
    ) => {
      try {
        const unsub = onSnapshot(
          collection(db, colName),
          { includeMetadataChanges: true },
          async (snap) => {
            if (!active) return;
            if (colName !== 'live_streams') {
              pendingColWritesRef.current[colName] = snap.metadata.hasPendingWrites;
              refreshPendingSnapshotFlag();
            }
            if (!snap.metadata.fromCache) {
              setCloudConnected(true);
              setSyncError(null);
              if (colName !== 'live_streams' && !snap.metadata.hasPendingWrites) {
                setLastSyncedAt(new Date().toISOString());
              }
            }

            if (colName === 'admins') {
              const primaryAdmin = await buildPrimaryAdminAccount();
              if (!active) return;
              const rawAdmins = snap.docs.map((d) => ({
                ...(d.data() as Record<string, unknown>),
                id: d.id,
              })) as unknown as AdminAccount[];

              const hasLegacy = rawAdmins.some((a) => LEGACY_ADMIN_IDS.includes(a.id));
              const hasUpdatedPrimary = rawAdmins.some(
                (a) =>
                  a.id === PRIMARY_ADMIN_ID &&
                  a.usernameHash === primaryAdmin.usernameHash &&
                  a.passwordHash === primaryAdmin.passwordHash
              );

              if ((!hasUpdatedPrimary || hasLegacy) && !adminMigratedRef.current) {
                adminMigratedRef.current = true;
                try {
                  const batch = writeBatch(db);
                  LEGACY_ADMIN_IDS.forEach((legacyId) => {
                    if (rawAdmins.some((a) => a.id === legacyId)) {
                      batch.delete(doc(db, 'admins', legacyId));
                    }
                  });
                  batch.set(
                    doc(db, 'admins', PRIMARY_ADMIN_ID),
                    removeUndefinedFields(primaryAdmin)
                  );
                  await withTimeout(
                    batch.commit(),
                    DEFAULT_CONNECTION_TIMEOUT_MS,
                    'Migrasi admin melewati batas waktu.'
                  );
                } catch {
                  // Ignore migration timeout
                }
              }

              const cleanAdmins = rawAdmins.filter(
                (a) => !LEGACY_ADMIN_IDS.includes(a.id) && a.id !== PRIMARY_ADMIN_ID
              );
              setState((prev) => ({ ...prev, admins: [primaryAdmin, ...cleanAdmins] }));
              return;
            }

            if (
              snap.empty &&
              !hadCloudDocsRef.current[colName] &&
              !cloudSeededConfirmRef.current
            ) {
              return;
            }
            if (!snap.empty) {
              hadCloudDocsRef.current[colName] = true;
            }
            const rawDocs = filterOutPendingDeletes(
              snap.docs.map((d) => ({
                ...(d.data() as Record<string, unknown>),
                [idField]: d.id,
              })),
              pendingDeletedIdsRef.current,
              (d) => `${colName}:${String((d as Record<string, unknown>)[idField])}`
            );

            if (colName === 'live_streams') {
              const nowMs = Date.now();
              const { freshSessions, staleSessionIdsForDelete } = partitionLiveStreamsByFreshness(
                rawDocs as unknown as LiveStreamSession[],
                nowMs
              );
              setState((prev) => ({ ...prev, liveStreams: freshSessions }));
              if (
                staleSessionIdsForDelete.length > 0 &&
                nowMs - lastLiveStreamPruneAtRef.current >= 120_000 &&
                (typeof navigator === 'undefined' || navigator.onLine)
              ) {
                lastLiveStreamPruneAtRef.current = nowMs;
                void commitFirestoreDeleteChunks('live_streams', staleSessionIdsForDelete, 4500).catch(
                  () => {}
                );
              }
              return;
            }

            const normalizedDocs = rawDocs.map((d) => {
              if (colName === 'teachers') {
                const primaryMapel = String(d.mataPelajaran || d.mapel || 'Matematika');
                const list = Array.isArray(d.mataPelajaranList)
                  ? d.mataPelajaranList.map((m) => String(m)).filter(Boolean)
                  : [primaryMapel];
                return {
                  ...d,
                  nama: String(d.nama || ''),
                  mataPelajaran: primaryMapel,
                  mataPelajaranList: Array.from(new Set([primaryMapel, ...list])),
                  usernameHash: String(d.usernameHash || ''),
                  usernameMasked: '••••••••',
                  passwordHash: String(d.passwordHash || d.passHash || ''),
                  aktif: d.aktif !== false,
                  createdAt: String(d.createdAt || new Date().toISOString()),
                };
              }
              if (colName === 'results') {
                return {
                  ...d,
                  jawabanDetail: Array.isArray(d.jawabanDetail) ? d.jawabanDetail : [],
                  status: d.status === 'Pelanggaran' ? 'Pelanggaran' : 'Selesai',
                };
              }
              if (colName === 'questions') {
                return {
                  ...d,
                  pertanyaanHtml: String(d.pertanyaanHtml || ''),
                  opsi: Array.isArray(d.opsi) ? d.opsi.map((o) => String(o || '')) : [],
                  kunciJawaban: Array.isArray(d.kunciJawaban)
                    ? d.kunciJawaban.map((k) => String(k || ''))
                    : [],
                };
              }
              return d;
            }) as unknown as CbtDatabaseState[K];

            setState((prev) => ({ ...prev, [key]: normalizedDocs }));
          },
          () => {
            if (active && !navigator.onLine) setCloudConnected(false);
          }
        );
        unsubs.push(unsub);
      } catch {
        // Ignore
      }
    };

    subscribeHeavyCollection('teachers', 'teachers');
    subscribeHeavyCollection('admins', 'admins');
    subscribeHeavyCollection('questions', 'questions');
    subscribeHeavyCollection('results', 'results');
    subscribeHeavyCollection('live_streams', 'liveStreams', 'sessionId');

    // Bounded real-time listener for post-exam student feedback (Guru & Admin only)
    try {
      const feedbackQuery = query(
        collection(db, 'feedbacks'),
        orderBy('createdAtMs', 'desc'),
        limit(MAX_FEEDBACKS_RETAINED)
      );
      const unsubFeedbacks = onSnapshot(
        feedbackQuery,
        { includeMetadataChanges: true },
        (snap) => {
          if (!active) return;
          pendingColWritesRef.current.feedbacks = snap.metadata.hasPendingWrites;
          refreshPendingSnapshotFlag();
          if (!snap.metadata.fromCache) {
            setCloudConnected(true);
            setSyncError(null);
            if (!snap.metadata.hasPendingWrites) {
              setLastSyncedAt(new Date().toISOString());
            }
          }
          if (
            snap.empty &&
            !hadCloudDocsRef.current.feedbacks &&
            !cloudSeededConfirmRef.current
          ) {
            return;
          }
          if (!snap.empty) {
            hadCloudDocsRef.current.feedbacks = true;
          }
          const rawDocs = filterOutPendingDeletes(
            snap.docs.map((d) => ({
              ...(d.data() as Record<string, unknown>),
              id: d.id,
            })),
            pendingDeletedIdsRef.current,
            (d) => `feedbacks:${String(d.id)}`
          );
          const normalizedFeedbacks = rawDocs.map((d) => normalizeFeedbackRecord(d, String(d.id)));
          setState((prev) => {
            const pendingFeedbackOps = pendingQueueRef.current.filter(
              (op) => op.colName === 'feedbacks'
            );
            const merged =
              pendingFeedbackOps.length > 0
                ? mergeAndSortFeedbacks(prev.feedbacks, normalizedFeedbacks, MAX_FEEDBACKS_RETAINED)
                : normalizedFeedbacks;
            return { ...prev, feedbacks: merged };
          });

          const nowMs = Date.now();
          if (
            activeRole === 'admin' &&
            nowMs - lastFeedbackPruneAtRef.current >= 5 * 60_000 &&
            (typeof navigator === 'undefined' || navigator.onLine)
          ) {
            lastFeedbackPruneAtRef.current = nowMs;
            void getDocs(
              query(
                collection(db, 'feedbacks'),
                orderBy('createdAtMs', 'desc'),
                limit(MAX_FEEDBACKS_RETAINED + 50)
              )
            )
              .then((fullSnap) => {
                if (!active || fullSnap.empty) return;
                const items = fullSnap.docs.map((d) => {
                  const data = d.data() as { createdAtMs?: number };
                  return { id: d.id, createdAtMs: data.createdAtMs };
                });
                const staleIds = selectStaleFeedbackIdsForPruning(
                  items,
                  MAX_FEEDBACKS_RETAINED,
                  MAX_FEEDBACK_AGE_MS,
                  nowMs
                );
                if (staleIds.length > 0) {
                  return commitFirestoreDeleteChunks('feedbacks', staleIds, 4500);
                }
              })
              .catch(() => {});
          }
        },
        () => {
          if (active && !navigator.onLine) setCloudConnected(false);
        }
      );
      unsubs.push(unsubFeedbacks);
    } catch {
      // Ignore feedback query listener init edge cases
    }

    if (activeRole === 'admin') {
      try {
        const logsQuery = query(
          collection(db, 'sync_logs'),
          orderBy('timestampMs', 'desc'),
          limit(MAX_SYNC_LOGS)
        );
        const unsubLogs = onSnapshot(
          logsQuery,
          (snap) => {
            if (!active) return;
            const cloudLogs = snap.docs.map((d) => ({
              ...(d.data() as Record<string, unknown>),
              id: d.id,
            })) as unknown as SyncLogEntry[];
            setSyncLogs((prev) => mergeAndSortSyncLogs(prev, cloudLogs, MAX_SYNC_LOGS));

            const nowMs = Date.now();
            if (
              nowMs - lastSyncLogsPruneAtRef.current >= 5 * 60_000 &&
              (typeof navigator === 'undefined' || navigator.onLine)
            ) {
              lastSyncLogsPruneAtRef.current = nowMs;
              void getDocs(
                query(collection(db, 'sync_logs'), orderBy('timestampMs', 'desc'), limit(200))
              )
                .then((fullSnap) => {
                  if (!active || fullSnap.empty) return;
                  const logItems = fullSnap.docs.map((d) => {
                    const data = d.data() as { timestampMs?: number };
                    return { id: d.id, timestampMs: data.timestampMs };
                  });
                  const staleIds = selectStaleSyncLogIdsForPruning(
                    logItems,
                    MAX_SYNC_LOGS,
                    7 * 24 * 60 * 60 * 1000,
                    nowMs
                  );
                  if (staleIds.length > 0) {
                    return commitFirestoreDeleteChunks('sync_logs', staleIds, 4500);
                  }
                })
                .catch(() => {});
            }
          },
          () => {}
        );
        unsubs.push(unsubLogs);
      } catch {
        // Ignore query init edge cases
      }
    }

    return () => {
      active = false;
      unsubs.forEach((u) => u());
      // Clear heavy-collection pending write flags on role change so UI never stays stuck on "Menyinkronkan..."
      pendingColWritesRef.current.questions = false;
      pendingColWritesRef.current.results = false;
      pendingColWritesRef.current.feedbacks = false;
      refreshPendingSnapshotFlag();
    };
  }, [activeRole, refreshPendingSnapshotFlag]);

  // Watchdog: clear stale IndexedDB hasPendingWrites metadata flags if no writes/queue are actually active
  useEffect(() => {
    if (
      !shouldReconcileStaleSnapshotPending({
        hasSnapshotPendingWrites,
        activeWritesCount,
        queuedMutationsCount,
      })
    ) {
      return;
    }
    const timerId = window.setTimeout(() => {
      for (const key of Object.keys(pendingColWritesRef.current)) {
        pendingColWritesRef.current[key] = false;
      }
      setHasSnapshotPendingWrites(false);
    }, 5000);
    return () => window.clearTimeout(timerId);
  }, [hasSnapshotPendingWrites, activeWritesCount, queuedMutationsCount]);

  // --- SUBJECTS CRUD ---
  const addSubject = useCallback(
    async (nama: string, kode: string) => {
      const item: SubjectItem = {
        id: `subj_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        nama: nama.trim(),
        kode: kode.trim().toUpperCase() || nama.trim().slice(0, 5).toUpperCase(),
        createdAt: new Date().toISOString(),
      };
      updateAndBroadcast((prev) => ({ ...prev, subjects: [...prev.subjects, item] }));
      await runSyncedMutations(`Mapel "${item.nama}" ditambahkan`, [
        {
          opId: `op_${Date.now()}_subj_add`,
          type: 'set',
          colName: 'subjects',
          docId: item.id,
          data: item as unknown as Record<string, unknown>,
          label: `Mapel "${item.nama}" ditambahkan`,
          createdAt: Date.now(),
        },
      ]);
      return item;
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const updateSubject = useCallback(
    async (id: string, nama: string, kode: string) => {
      const oldSubj = stateRef.current.subjects.find((s) => s.id === id);
      const updatedName = nama.trim();
      const updatedCode = kode.trim().toUpperCase();
      const nextSubj: SubjectItem = oldSubj
        ? { ...oldSubj, nama: updatedName, kode: updatedCode }
        : {
            id,
            nama: updatedName,
            kode: updatedCode || updatedName.slice(0, 5).toUpperCase(),
            createdAt: new Date().toISOString(),
          };

      const cascaded = oldSubj
        ? cascadeSubjectRename({
            oldName: oldSubj.nama,
            newName: updatedName,
            teachers: stateRef.current.teachers,
            questions: stateRef.current.questions,
            exams: stateRef.current.exams,
            results: stateRef.current.results,
            feedbacks: stateRef.current.feedbacks,
          })
        : null;

      updateAndBroadcast((prev) => {
        const nextCascade = oldSubj
          ? cascadeSubjectRename({
              oldName: oldSubj.nama,
              newName: updatedName,
              teachers: prev.teachers,
              questions: prev.questions,
              exams: prev.exams,
              results: prev.results,
              feedbacks: prev.feedbacks,
            })
          : null;
        return {
          ...prev,
          subjects: prev.subjects.map((s) => (s.id === id ? nextSubj : s)),
          teachers: nextCascade ? nextCascade.teachers : prev.teachers,
          questions: nextCascade ? nextCascade.questions : prev.questions,
          exams: nextCascade ? nextCascade.exams : prev.exams,
          results: nextCascade ? nextCascade.results : prev.results,
          feedbacks: nextCascade ? nextCascade.feedbacks : prev.feedbacks,
        };
      });

      const ops: PendingSyncMutation[] = [
        {
          opId: `op_${Date.now()}_subj_upd`,
          type: 'set',
          colName: 'subjects',
          docId: id,
          data: nextSubj as unknown as Record<string, unknown>,
          label: `Mapel "${updatedName}" diperbarui`,
          createdAt: Date.now(),
        },
      ];

      if (cascaded) {
        if (cascaded.affectedTeachers.length > 0) {
          ops.push({
            opId: `op_${Date.now()}_subj_c_teach`,
            type: 'set_batch',
            colName: 'teachers',
            entries: cascaded.affectedTeachers.map((t) => ({
              id: t.id,
              data: t as unknown as Record<string, unknown>,
            })),
            label: `Sinkron mapel guru`,
            createdAt: Date.now(),
          });
        }
        if (cascaded.affectedQuestions.length > 0) {
          ops.push({
            opId: `op_${Date.now()}_subj_c_q`,
            type: 'set_batch',
            colName: 'questions',
            entries: cascaded.affectedQuestions.map((q) => ({
              id: q.id,
              data: q as unknown as Record<string, unknown>,
            })),
            label: `Sinkron mapel bank soal`,
            createdAt: Date.now(),
          });
        }
        if (cascaded.affectedExams.length > 0) {
          ops.push({
            opId: `op_${Date.now()}_subj_c_ex`,
            type: 'set_batch',
            colName: 'exams',
            entries: cascaded.affectedExams.map((ex) => ({
              id: ex.id,
              data: ex as unknown as Record<string, unknown>,
            })),
            label: `Sinkron mapel jadwal`,
            createdAt: Date.now(),
          });
        }
        if (cascaded.affectedResults.length > 0) {
          ops.push({
            opId: `op_${Date.now()}_subj_c_res`,
            type: 'set_batch',
            colName: 'results',
            entries: cascaded.affectedResults.map((r) => ({
              id: r.id,
              data: r as unknown as Record<string, unknown>,
            })),
            label: `Sinkron mapel hasil nilai`,
            createdAt: Date.now(),
          });
        }
        if (cascaded.affectedFeedbacks.length > 0) {
          ops.push({
            opId: `op_${Date.now()}_subj_c_fb`,
            type: 'set_batch',
            colName: 'feedbacks',
            entries: cascaded.affectedFeedbacks.map((f) => ({
              id: f.id,
              data: f as unknown as Record<string, unknown>,
            })),
            label: `Sinkron mapel umpan balik`,
            createdAt: Date.now(),
          });
        }
      }

      await runSyncedMutations(`Mapel "${updatedName}" diperbarui & tersinkron`, ops);
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteSubject = useCallback(
    async (id: string) => {
      const target = stateRef.current.subjects.find((s) => s.id === id);
      markPendingDeletes('subjects', [id]);
      updateAndBroadcast((prev) => ({
        ...prev,
        subjects: prev.subjects.filter((s) => s.id !== id),
      }));
      await runSyncedMutations(`Mapel "${target?.nama || id}" dihapus`, [
        {
          opId: `op_${Date.now()}_subj_del`,
          type: 'delete',
          colName: 'subjects',
          docId: id,
          label: `Hapus mapel`,
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- CLASSES CRUD (With Cascade Sync) ---
  const addClass = useCallback(
    async (nama: string, tingkat: string) => {
      const item: ClassItem = {
        id: `cls_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        nama: nama.trim(),
        tingkat: tingkat.trim() || 'VII',
        createdAt: new Date().toISOString(),
      };
      updateAndBroadcast((prev) => ({ ...prev, classes: [...prev.classes, item] }));
      await runSyncedMutations(`Kelas "${item.nama}" ditambahkan`, [
        {
          opId: `op_${Date.now()}_cls_add`,
          type: 'set',
          colName: 'classes',
          docId: item.id,
          data: item as unknown as Record<string, unknown>,
          label: `Kelas "${item.nama}" ditambahkan`,
          createdAt: Date.now(),
        },
      ]);
      return item;
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const updateClass = useCallback(
    async (id: string, nama: string, tingkat: string) => {
      const nextName = nama.trim();
      const nextTingkat = tingkat.trim();
      const existing = stateRef.current.classes.find((c) => c.id === id);
      if (!existing) return;

      const updatedClass: ClassItem = { ...existing, nama: nextName, tingkat: nextTingkat };
      const cascaded = cascadeClassRename({
        oldName: existing.nama,
        newName: nextName,
        exams: stateRef.current.exams,
        results: stateRef.current.results,
      });

      updateAndBroadcast((prev) => {
        const nextCascade = cascadeClassRename({
          oldName: existing.nama,
          newName: nextName,
          exams: prev.exams,
          results: prev.results,
        });
        return {
          ...prev,
          classes: prev.classes.map((c) => (c.id === id ? updatedClass : c)),
          exams: nextCascade.exams,
          results: nextCascade.results,
        };
      });

      const ops: PendingSyncMutation[] = [
        {
          opId: `op_${Date.now()}_cls_upd`,
          type: 'set',
          colName: 'classes',
          docId: id,
          data: updatedClass as unknown as Record<string, unknown>,
          label: `Kelas "${nextName}" diperbarui`,
          createdAt: Date.now(),
        },
      ];
      if (cascaded.affectedExams.length > 0) {
        ops.push({
          opId: `op_${Date.now()}_cls_c_ex`,
          type: 'set_batch',
          colName: 'exams',
          entries: cascaded.affectedExams.map((ex) => ({
            id: ex.id,
            data: ex as unknown as Record<string, unknown>,
          })),
          label: `Sinkron target kelas jadwal`,
          createdAt: Date.now(),
        });
      }
      if (cascaded.affectedResults.length > 0) {
        ops.push({
          opId: `op_${Date.now()}_cls_c_res`,
          type: 'set_batch',
          colName: 'results',
          entries: cascaded.affectedResults.map((r) => ({
            id: r.id,
            data: r as unknown as Record<string, unknown>,
          })),
          label: `Sinkron kelas hasil nilai`,
          createdAt: Date.now(),
        });
      }

      await runSyncedMutations(`Kelas "${nextName}" diperbarui & tersinkron`, ops);
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteClass = useCallback(
    async (id: string) => {
      const target = stateRef.current.classes.find((c) => c.id === id);
      markPendingDeletes('classes', [id]);
      updateAndBroadcast((prev) => ({
        ...prev,
        classes: prev.classes.filter((c) => c.id !== id),
      }));
      await runSyncedMutations(`Kelas "${target?.nama || id}" dihapus`, [
        {
          opId: `op_${Date.now()}_cls_del`,
          type: 'delete',
          colName: 'classes',
          docId: id,
          label: `Hapus kelas`,
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- TEACHERS CRUD (Privacy-Hardened with SHA-256 + Multi-Subject) ---
  const addTeacher = useCallback(
    async (params: {
      nama: string;
      mataPelajaran: string;
      mataPelajaranList?: string[];
      username: string;
      password: string;
    }) => {
      const usernameHash = await hashCredential(params.username);
      const passwordHash = await hashCredential(params.password);
      const subjectList = Array.from(
        new Set([params.mataPelajaran, ...(params.mataPelajaranList || [])].filter(Boolean))
      );
      const teacher: TeacherAccount = {
        id: `teacher_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        nama: params.nama.trim(),
        mataPelajaran: subjectList[0] || params.mataPelajaran,
        mataPelajaranList: subjectList,
        usernameHash,
        usernameMasked: '••••••••',
        passwordHash,
        aktif: true,
        createdAt: new Date().toISOString(),
      };
      updateAndBroadcast((prev) => ({ ...prev, teachers: [...prev.teachers, teacher] }));
      await runSyncedMutations(`Akun guru "${teacher.nama}" disimpan`, [
        {
          opId: `op_${Date.now()}_teach_add`,
          type: 'set',
          colName: 'teachers',
          docId: teacher.id,
          data: teacher as unknown as Record<string, unknown>,
          label: `Tambah guru ${teacher.nama}`,
          createdAt: Date.now(),
        },
      ]);
      return teacher;
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const updateTeacher = useCallback(
    async (
      id: string,
      params: {
        nama: string;
        mataPelajaran: string;
        mataPelajaranList?: string[];
        newUsername?: string;
        newPassword?: string;
        aktif: boolean;
      }
    ) => {
      const existing = stateRef.current.teachers.find((t) => t.id === id);
      if (!existing) return;

      const usernameHash =
        params.newUsername && params.newUsername.trim()
          ? await hashCredential(params.newUsername)
          : existing.usernameHash;
      const passwordHash =
        params.newPassword && params.newPassword.trim()
          ? await hashCredential(params.newPassword)
          : existing.passwordHash;

      const subjectList = Array.from(
        new Set([params.mataPelajaran, ...(params.mataPelajaranList || [])].filter(Boolean))
      );

      const updated: TeacherAccount = {
        ...existing,
        nama: params.nama.trim(),
        mataPelajaran: subjectList[0] || params.mataPelajaran,
        mataPelajaranList: subjectList,
        usernameHash,
        usernameMasked: '••••••••',
        passwordHash,
        aktif: params.aktif,
      };

      updateAndBroadcast((prev) => ({
        ...prev,
        teachers: prev.teachers.map((t) => (t.id === id ? updated : t)),
      }));
      await runSyncedMutations(`Akun guru "${updated.nama}" diperbarui`, [
        {
          opId: `op_${Date.now()}_teach_upd`,
          type: 'set',
          colName: 'teachers',
          docId: id,
          data: updated as unknown as Record<string, unknown>,
          label: `Update guru ${updated.nama}`,
          createdAt: Date.now(),
        },
      ]);
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteTeacher = useCallback(
    async (id: string) => {
      const target = stateRef.current.teachers.find((t) => t.id === id);
      markPendingDeletes('teachers', [id]);
      updateAndBroadcast((prev) => ({
        ...prev,
        teachers: prev.teachers.filter((t) => t.id !== id),
      }));
      await runSyncedMutations(`Akun guru "${target?.nama || id}" dihapus`, [
        {
          opId: `op_${Date.now()}_teach_del`,
          type: 'delete',
          colName: 'teachers',
          docId: id,
          label: `Hapus guru`,
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- QUESTIONS BANK CRUD ---
  const addQuestion = useCallback(
    async (q: Omit<Question, 'id' | 'createdAt'>) => {
      const item: Question = {
        ...q,
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        createdAt: new Date().toISOString(),
      };
      updateAndBroadcast((prev) => ({ ...prev, questions: [...prev.questions, item] }));
      const syncResult = await runSyncedMutations(`Soal ${item.mataPelajaran} ditambahkan`, [
        {
          opId: `op_${Date.now()}_q_add`,
          type: 'set',
          colName: 'questions',
          docId: item.id,
          data: item as unknown as Record<string, unknown>,
          label: `Tambah soal ${item.mataPelajaran}`,
          createdAt: Date.now(),
        },
      ]);
      if (!syncResult.syncedToCloud && !syncResult.queued && syncResult.errorMessage) {
        updateAndBroadcast((prev) => ({
          ...prev,
          questions: prev.questions.filter((existing) => existing.id !== item.id),
        }));
        throw new Error(syncResult.errorMessage);
      }
      return item;
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const addQuestionsBatch = useCallback(
    async (items: Array<Omit<Question, 'id' | 'createdAt'>>) => {
      if (items.length === 0) {
        return { created: [] as Question[], syncedToCloud: true, queued: false };
      }
      const now = new Date().toISOString();
      const created: Question[] = items.map((q, idx) => ({
        ...q,
        id: `q_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
        createdAt: now,
      }));
      const createdIds = new Set(created.map((c) => c.id));
      updateAndBroadcast((prev) => ({ ...prev, questions: [...prev.questions, ...created] }));

      const syncResult = await runSyncedMutations(
        `${created.length} soal ditambahkan ke Bank Soal`,
        [
          {
            opId: `op_${Date.now()}_q_batch_add`,
            type: 'set_batch',
            colName: 'questions',
            entries: created.map((item) => ({
              id: item.id,
              data: item as unknown as Record<string, unknown>,
            })),
            label: `Simpan ${created.length} soal`,
            createdAt: Date.now(),
          },
        ],
        7500
      );

      if (!syncResult.syncedToCloud && !syncResult.queued && syncResult.errorMessage) {
        // Roll back optimistically added items if Firestore permanently rejected the write
        updateAndBroadcast((prev) => ({
          ...prev,
          questions: prev.questions.filter((q) => !createdIds.has(q.id)),
        }));
        throw new Error(syncResult.errorMessage);
      }

      return {
        created,
        syncedToCloud: syncResult.syncedToCloud,
        queued: syncResult.queued,
        errorMessage: syncResult.errorMessage,
      };
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const updateQuestion = useCallback(
    async (updated: Question) => {
      const prevQuestion = stateRef.current.questions.find((q) => q.id === updated.id);
      updateAndBroadcast((prev) => ({
        ...prev,
        questions: prev.questions.map((q) => (q.id === updated.id ? updated : q)),
      }));
      const syncResult = await runSyncedMutations(`Soal ${updated.mataPelajaran} diperbarui`, [
        {
          opId: `op_${Date.now()}_q_upd`,
          type: 'set',
          colName: 'questions',
          docId: updated.id,
          data: updated as unknown as Record<string, unknown>,
          label: `Edit soal ${updated.mataPelajaran}`,
          createdAt: Date.now(),
        },
      ]);
      if (!syncResult.syncedToCloud && !syncResult.queued && syncResult.errorMessage) {
        if (prevQuestion) {
          updateAndBroadcast((prev) => ({
            ...prev,
            questions: prev.questions.map((q) => (q.id === updated.id ? prevQuestion : q)),
          }));
        }
        throw new Error(syncResult.errorMessage);
      }
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteQuestion = useCallback(
    async (id: string) => {
      markPendingDeletes('questions', [id]);
      updateAndBroadcast((prev) => ({
        ...prev,
        questions: prev.questions.filter((q) => q.id !== id),
      }));
      await runSyncedMutations('1 butir soal dihapus dari Bank Soal', [
        {
          opId: `op_${Date.now()}_q_del`,
          type: 'delete',
          colName: 'questions',
          docId: id,
          label: 'Hapus 1 soal',
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  const deleteQuestionsBatch = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      markPendingDeletes('questions', ids);
      updateAndBroadcast((prev) => ({
        ...prev,
        questions: prev.questions.filter((q) => !idSet.has(q.id)),
      }));
      await runSyncedMutations(`${ids.length} soal dihapus dari Bank Soal`, [
        {
          opId: `op_${Date.now()}_q_del_batch`,
          type: 'delete_batch',
          colName: 'questions',
          docIds: ids,
          label: `Hapus ${ids.length} soal`,
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  const clearBankBySubject = useCallback(
    async (mataPelajaran: string) => {
      const toDelete = stateRef.current.questions.filter(
        (q) => q.mataPelajaran === mataPelajaran
      );
      if (toDelete.length === 0) return;
      const ids = toDelete.map((q) => q.id);
      markPendingDeletes('questions', ids);
      updateAndBroadcast((prev) => ({
        ...prev,
        questions: clearBankQuestionsForSubject(prev.questions, mataPelajaran),
      }));
      await runSyncedMutations(`Bank Soal ${mataPelajaran} dikosongkan (${ids.length} soal)`, [
        {
          opId: `op_${Date.now()}_q_clear`,
          type: 'delete_batch',
          colName: 'questions',
          docIds: ids,
          label: `Kosongkan Bank Soal ${mataPelajaran}`,
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- EXAM SCHEDULES CRUD (Snapshot-Safe + Chunk-Overflow Safe + Real-Time Sync) ---
  const saveExamSchedule = useCallback(
    async (exam: ExamSchedule) => {
      const prevExam = stateRef.current.exams.find((e) => e.id === exam.id);
      const exists = Boolean(prevExam);
      updateAndBroadcast((prev) => {
        const has = prev.exams.some((e) => e.id === exam.id);
        return {
          ...prev,
          exams: has
            ? prev.exams.map((e) => (e.id === exam.id ? exam : e))
            : [exam, ...prev.exams],
        };
      });
      const label = exists
        ? `Jadwal "${exam.judulUjian}" diperbarui`
        : `Jadwal "${exam.judulUjian}" diterbitkan`;

      const prepared = prepareExamScheduleForFirestore(exam);
      if (prepared.isChunked) {
        for (const chunk of prepared.chunkEntries) {
          const questions = (chunk.data as { questions?: Question[] }).questions;
          if (Array.isArray(questions)) {
            examChunksCacheRef.current.set(chunk.id, questions);
          }
        }
      }

      const nextChunkIds = prepared.isChunked ? prepared.chunkEntries.map((c) => c.id) : [];
      const orphanedChunkIds = findOrphanedExamChunkIds(prevExam?.snapshotChunkIds, nextChunkIds);
      for (const cid of orphanedChunkIds) {
        examChunksCacheRef.current.delete(cid);
      }

      const ops: PendingSyncMutation[] = [];
      if (prepared.isChunked && prepared.chunkEntries.length > 0) {
        ops.push({
          opId: `op_${Date.now()}_exam_chunks`,
          type: 'set_batch',
          colName: EXAM_CHUNK_COLLECTION,
          entries: prepared.chunkEntries,
          label: `Potongan soal ${exam.judulUjian}`,
          createdAt: Date.now(),
        });
      }
      if (orphanedChunkIds.length > 0) {
        ops.push({
          opId: `op_${Date.now()}_exam_orphan_chunks`,
          type: 'delete_batch',
          colName: EXAM_CHUNK_COLLECTION,
          docIds: orphanedChunkIds,
          label: `Bersihkan potongan soal lama ${exam.judulUjian}`,
          createdAt: Date.now(),
        });
      }
      ops.push({
        opId: `op_${Date.now()}_exam_save`,
        type: 'set',
        colName: 'exams',
        docId: exam.id,
        data: prepared.examDoc,
        label,
        createdAt: Date.now(),
      });

      const syncResult = await runSyncedMutations(label, ops, prepared.isChunked ? 8500 : 5000);
      if (!syncResult.syncedToCloud && !syncResult.queued && syncResult.errorMessage) {
        updateAndBroadcast((prev) => ({
          ...prev,
          exams: prevExam
            ? prev.exams.map((e) => (e.id === exam.id ? prevExam : e))
            : prev.exams.filter((e) => e.id !== exam.id),
        }));
        throw new Error(syncResult.errorMessage);
      }
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const toggleExamActive = useCallback(
    async (id: string) => {
      const target = stateRef.current.exams.find((e) => e.id === id);
      if (!target) return;
      const updated: ExamSchedule = {
        ...target,
        aktif: !target.aktif,
        updatedAt: new Date().toISOString(),
      };
      updateAndBroadcast((prev) => ({
        ...prev,
        exams: prev.exams.map((e) => (e.id === id ? updated : e)),
      }));
      const label = updated.aktif
        ? `Ujian "${updated.judulUjian}" diaktifkan`
        : `Ujian "${updated.judulUjian}" dihentikan/ditutup`;

      const prepared = prepareExamScheduleForFirestore(updated);
      const ops: PendingSyncMutation[] = [];
      if (prepared.isChunked && prepared.chunkEntries.length > 0) {
        for (const chunk of prepared.chunkEntries) {
          const questions = (chunk.data as { questions?: Question[] }).questions;
          if (Array.isArray(questions)) {
            examChunksCacheRef.current.set(chunk.id, questions);
          }
        }
        ops.push({
          opId: `op_${Date.now()}_exam_t_chunks`,
          type: 'set_batch',
          colName: EXAM_CHUNK_COLLECTION,
          entries: prepared.chunkEntries,
          label: `Sinkron paket soal ${updated.judulUjian}`,
          createdAt: Date.now(),
        });
      }
      ops.push({
        opId: `op_${Date.now()}_exam_toggle`,
        type: 'set',
        colName: 'exams',
        docId: id,
        data: prepared.examDoc,
        label,
        createdAt: Date.now(),
      });

      await runSyncedMutations(label, ops);
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteExamSchedule = useCallback(
    async (id: string) => {
      const target = stateRef.current.exams.find((e) => e.id === id);
      const chunkIds = Array.isArray(target?.snapshotChunkIds) ? target.snapshotChunkIds : [];
      markPendingDeletes('exams', [id]);
      for (const cid of chunkIds) {
        examChunksCacheRef.current.delete(cid);
      }
      updateAndBroadcast((prev) => ({
        ...prev,
        exams: prev.exams.filter((e) => e.id !== id),
      }));
      const ops: PendingSyncMutation[] = [
        {
          opId: `op_${Date.now()}_exam_del`,
          type: 'delete',
          colName: 'exams',
          docId: id,
          label: 'Hapus jadwal ujian',
          createdAt: Date.now(),
        },
      ];
      if (chunkIds.length > 0) {
        ops.push({
          opId: `op_${Date.now()}_exam_del_chunks`,
          type: 'delete_batch',
          colName: EXAM_CHUNK_COLLECTION,
          docIds: chunkIds,
          label: 'Bersihkan potongan soal ujian',
          createdAt: Date.now(),
        });
      }
      await runSyncedMutations(`Jadwal "${target?.judulUjian || id}" dihapus`, ops);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- UNIFIED EXAM RESULT SUBMISSION (Idempotent, Non-Hanging Fast-Queue under >100 Concurrent Users) ---
  const submitExamResult = useCallback(
    async (result: ExamResult): Promise<SyncMutationOutcome> => {
      const clean = prepareExamResultForSync(result);
      updateAndBroadcast((prev) => {
        const exists = prev.results.some((r) => r.id === clean.id);
        return {
          ...prev,
          results: exists
            ? prev.results.map((r) => (r.id === clean.id ? clean : r))
            : [clean, ...prev.results],
        };
      });
      const outcome = await runSyncedMutations(
        `Jawaban ${clean.namaSiswa} tersimpan`,
        [
          {
            opId: `op_${Date.now()}_res_submit_${clean.id}`,
            type: 'set',
            colName: 'results',
            docId: clean.id,
            data: clean as unknown as Record<string, unknown>,
            label: `Submit hasil ${clean.namaSiswa}`,
            createdAt: Date.now(),
          },
        ],
        3000
      );
      if (!outcome.syncedToCloud && !outcome.queued && outcome.errorMessage) {
        throw new Error(outcome.errorMessage);
      }
      return outcome;
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const updateResultEssayScore = useCallback(
    async (resultId: string, newEssayPercent: number, updatedNilaiAkhir: number) => {
      const target = stateRef.current.results.find((r) => r.id === resultId);
      if (!target) return;
      const updated: ExamResult = {
        ...target,
        skorEsai: newEssayPercent,
        nilaiAkhir: updatedNilaiAkhir,
      };
      updateAndBroadcast((prev) => ({
        ...prev,
        results: prev.results.map((r) => (r.id === resultId ? updated : r)),
      }));
      const syncResult = await runSyncedMutations(
        `Nilai esai ${updated.namaSiswa} (${updatedNilaiAkhir}) tersimpan`,
        [
          {
            opId: `op_${Date.now()}_res_essay`,
            type: 'set',
            colName: 'results',
            docId: resultId,
            data: updated as unknown as Record<string, unknown>,
            label: `Koreksi esai ${updated.namaSiswa}`,
            createdAt: Date.now(),
          },
        ]
      );
      if (!syncResult.syncedToCloud && !syncResult.queued && syncResult.errorMessage) {
        updateAndBroadcast((prev) => ({
          ...prev,
          results: prev.results.map((r) => (r.id === resultId ? target : r)),
        }));
        throw new Error(syncResult.errorMessage);
      }
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteExamResult = useCallback(
    async (resultId: string) => {
      const target = stateRef.current.results.find((r) => r.id === resultId);
      markPendingDeletes('results', [resultId]);
      updateAndBroadcast((prev) => ({
        ...prev,
        results: prev.results.filter((r) => r.id !== resultId),
      }));
      await runSyncedMutations(`Hasil ujian ${target?.namaSiswa || ''} dihapus`, [
        {
          opId: `op_${Date.now()}_res_del`,
          type: 'delete',
          colName: 'results',
          docId: resultId,
          label: 'Hapus hasil ujian',
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- POST-EXAM STUDENT FEEDBACK (Auto-Synced Real-Time to Guru & Admin) ---
  const submitStudentFeedback = useCallback(
    async (
      input: CreateFeedbackInput
    ): Promise<{ feedback: StudentFeedback; outcome: SyncMutationOutcome }> => {
      const clean = prepareStudentFeedbackForSync(input);
      if (!clean.pesan) {
        throw new Error('Tuliskan pendapat atau masukan Anda sebelum mengirim.');
      }
      updateAndBroadcast((prev) => ({
        ...prev,
        feedbacks: mergeAndSortFeedbacks(prev.feedbacks, [clean], MAX_FEEDBACKS_RETAINED),
      }));
      const outcome = await runSyncedMutations(
        `Umpan balik ujian dari ${clean.namaSiswa} terkirim`,
        [
          {
            opId: `op_${Date.now()}_fb_submit_${clean.id}`,
            type: 'set',
            colName: 'feedbacks',
            docId: clean.id,
            data: clean as unknown as Record<string, unknown>,
            label: `Kirim umpan balik ${clean.namaSiswa}`,
            createdAt: Date.now(),
          },
        ],
        3000
      );
      if (!outcome.syncedToCloud && !outcome.queued && outcome.errorMessage) {
        throw new Error(outcome.errorMessage);
      }
      return { feedback: clean, outcome };
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const markFeedbackRead = useCallback(
    async (feedbackId: string, readerRole: 'guru' | 'admin') => {
      const target = stateRef.current.feedbacks.find((f) => f.id === feedbackId);
      if (!target) return;
      const alreadyRead =
        readerRole === 'admin' ? Boolean(target.dibacaOlehAdmin) : Boolean(target.dibacaOlehGuru);
      if (alreadyRead) return;

      const updated: StudentFeedback = {
        ...target,
        ...(readerRole === 'admin' ? { dibacaOlehAdmin: true } : { dibacaOlehGuru: true }),
        updatedAtMs: Date.now(),
      };
      updateAndBroadcast((prev) => ({
        ...prev,
        feedbacks: prev.feedbacks.map((f) => (f.id === feedbackId ? updated : f)),
      }));
      await runSyncedMutations(`Umpan balik ${target.namaSiswa} ditandai dibaca`, [
        {
          opId: `op_${Date.now()}_fb_read_${feedbackId}`,
          type: 'set',
          colName: 'feedbacks',
          docId: feedbackId,
          data: removeUndefinedFields(updated) as unknown as Record<string, unknown>,
          label: `Tandai dibaca umpan balik ${target.namaSiswa}`,
          createdAt: Date.now(),
        },
      ]);
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const markAllFeedbacksRead = useCallback(
    async (feedbackIds: string[], readerRole: 'guru' | 'admin') => {
      const idSet = new Set(feedbackIds);
      const nowMs = Date.now();
      const targets = stateRef.current.feedbacks.filter((f) => {
        if (!idSet.has(f.id)) return false;
        return readerRole === 'admin' ? !f.dibacaOlehAdmin : !f.dibacaOlehGuru;
      });
      if (targets.length === 0) return;

      const updatedById = new Map<string, StudentFeedback>();
      for (const item of targets) {
        updatedById.set(item.id, {
          ...item,
          ...(readerRole === 'admin' ? { dibacaOlehAdmin: true } : { dibacaOlehGuru: true }),
          updatedAtMs: nowMs,
        });
      }

      updateAndBroadcast((prev) => ({
        ...prev,
        feedbacks: prev.feedbacks.map((f) => updatedById.get(f.id) ?? f),
      }));

      await runSyncedMutations(
        `${targets.length} umpan balik ditandai sudah dibaca`,
        [
          {
            opId: `op_${nowMs}_fb_read_all`,
            type: 'set_batch',
            colName: 'feedbacks',
            entries: Array.from(updatedById.values()).map((item) => ({
              id: item.id,
              data: removeUndefinedFields(item) as unknown as Record<string, unknown>,
            })),
            label: `Tandai dibaca ${targets.length} umpan balik`,
            createdAt: nowMs,
          },
        ]
      );
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const replyStudentFeedback = useCallback(
    async (
      feedbackId: string,
      replyText: string,
      responderName: string,
      responderRole: 'guru' | 'admin'
    ) => {
      const cleanReply = String(replyText || '').trim().slice(0, MAX_FEEDBACK_REPLY_LENGTH);
      if (!cleanReply) {
        throw new Error('Isi tanggapan tidak boleh kosong.');
      }
      const target = stateRef.current.feedbacks.find((f) => f.id === feedbackId);
      if (!target) return;

      const nowMs = Date.now();
      const updated: StudentFeedback = {
        ...target,
        tanggapan: cleanReply,
        ditanggapiOleh: String(responderName || (responderRole === 'admin' ? 'Admin' : 'Guru')).slice(0, 80),
        ditanggapiPada: new Date(nowMs).toISOString(),
        ...(responderRole === 'admin' ? { dibacaOlehAdmin: true } : { dibacaOlehGuru: true }),
        updatedAtMs: nowMs,
      };
      updateAndBroadcast((prev) => ({
        ...prev,
        feedbacks: prev.feedbacks.map((f) => (f.id === feedbackId ? updated : f)),
      }));
      const outcome = await runSyncedMutations(
        `Tanggapan umpan balik ${target.namaSiswa} tersimpan`,
        [
          {
            opId: `op_${nowMs}_fb_reply_${feedbackId}`,
            type: 'set',
            colName: 'feedbacks',
            docId: feedbackId,
            data: removeUndefinedFields(updated) as unknown as Record<string, unknown>,
            label: `Tanggapi umpan balik ${target.namaSiswa}`,
            createdAt: nowMs,
          },
        ]
      );
      if (!outcome.syncedToCloud && !outcome.queued && outcome.errorMessage) {
        updateAndBroadcast((prev) => ({
          ...prev,
          feedbacks: prev.feedbacks.map((f) => (f.id === feedbackId ? target : f)),
        }));
        throw new Error(outcome.errorMessage);
      }
    },
    [runSyncedMutations, updateAndBroadcast]
  );

  const deleteStudentFeedback = useCallback(
    async (feedbackId: string) => {
      const target = stateRef.current.feedbacks.find((f) => f.id === feedbackId);
      markPendingDeletes('feedbacks', [feedbackId]);
      updateAndBroadcast((prev) => ({
        ...prev,
        feedbacks: prev.feedbacks.filter((f) => f.id !== feedbackId),
      }));
      await runSyncedMutations(`Umpan balik ${target?.namaSiswa || ''} dihapus`, [
        {
          opId: `op_${Date.now()}_fb_del_${feedbackId}`,
          type: 'delete',
          colName: 'feedbacks',
          docId: feedbackId,
          label: `Hapus umpan balik ${target?.namaSiswa || feedbackId}`,
          createdAt: Date.now(),
        },
      ]);
    },
    [markPendingDeletes, runSyncedMutations, updateAndBroadcast]
  );

  // --- LIVE PROCTORING STREAMS (Ephemeral: strictly timeout-bounded, never blocks exam start/submit) ---
  const upsertLiveStream = useCallback(async (session: LiveStreamSession) => {
    const clean = removeUndefinedFields(session);
    setState((prev) => {
      const exists = prev.liveStreams.some((s) => s.sessionId === clean.sessionId);
      return {
        ...prev,
        liveStreams: exists
          ? prev.liveStreams.map((s) => (s.sessionId === clean.sessionId ? clean : s))
          : [clean, ...prev.liveStreams],
      };
    });
    await withTimeout(
      setDoc(doc(db, 'live_streams', clean.sessionId), clean, { merge: true }),
      2500,
      'Live stream heartbeat timeout'
    ).catch(() => {});
  }, []);

  const sendProctorWarning = useCallback(async (sessionId: string, message: string) => {
    const timestamp = Date.now();
    setState((prev) => ({
      ...prev,
      liveStreams: prev.liveStreams.map((s) =>
        s.sessionId === sessionId
          ? { ...s, proctorWarningMessage: message, proctorAlarmTriggerAt: timestamp }
          : s
      ),
    }));
    await withTimeout(
      setDoc(
        doc(db, 'live_streams', sessionId),
        { proctorWarningMessage: message, proctorAlarmTriggerAt: timestamp },
        { merge: true }
      ),
      2500,
      'Send proctor warning timeout'
    ).catch(() => {});
  }, []);

  const deleteLiveStream = useCallback(
    async (sessionId: string) => {
      markPendingDeletes('live_streams', [sessionId]);
      setState((prev) => ({
        ...prev,
        liveStreams: prev.liveStreams.filter((s) => s.sessionId !== sessionId),
      }));
      await withTimeout(
        deleteDoc(doc(db, 'live_streams', sessionId)),
        2000,
        'Delete live stream timeout'
      ).catch(() => {});
    },
    [markPendingDeletes]
  );

  // --- AUTHENTICATION VERIFIERS ---
  const authenticateTeacher = useCallback(
    async (username: string, password: string): Promise<TeacherAccount | null> => {
      const trimmedUser = username.trim();
      const uHash = await hashCredential(trimmedUser);
      const pHash = await hashCredential(password);

      let candidates = stateRef.current.teachers;
      if (candidates.length === 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          const teachSnap = await withTimeout(
            getDocsFromServer(collection(db, 'teachers')),
            4500,
            'Timeout muat daftar guru.'
          );
          if (!teachSnap.empty) {
            candidates = teachSnap.docs.map((d) => {
              const raw = d.data() as Record<string, unknown>;
              const primaryMapel = String(raw.mataPelajaran || raw.mapel || 'Matematika');
              const list = Array.isArray(raw.mataPelajaranList)
                ? raw.mataPelajaranList.map((m) => String(m)).filter(Boolean)
                : [primaryMapel];
              return {
                ...(raw as unknown as TeacherAccount),
                id: d.id,
                nama: String(raw.nama || ''),
                mataPelajaran: primaryMapel,
                mataPelajaranList: Array.from(new Set([primaryMapel, ...list])),
                usernameHash: String(raw.usernameHash || ''),
                usernameMasked: '••••••••',
                passwordHash: String(raw.passwordHash || raw.passHash || ''),
                aktif: raw.aktif !== false,
                createdAt: String(raw.createdAt || new Date().toISOString()),
              };
            });
            setState((prev) => ({ ...prev, teachers: candidates }));
          }
        } catch {
          // Fallback to existing candidates
        }
      }

      const found = candidates.find((t) => {
        if (!t.aktif) return false;
        const raw = t as unknown as Record<string, unknown>;
        const legacyUser = typeof raw.username === 'string' ? raw.username.trim() : '';
        const userMatch =
          t.usernameHash === uHash ||
          (legacyUser !== '' && (legacyUser === trimmedUser || legacyUser === uHash));
        const storedPassHash = t.passwordHash || String(raw.passHash || '');
        const legacyPlainPass = typeof raw.password === 'string' ? raw.password : '';
        const passMatch = storedPassHash === pHash || (legacyPlainPass !== '' && legacyPlainPass === password);
        return userMatch && passMatch;
      });
      if (!found) return null;
      return {
        ...found,
        mataPelajaranList: getTeacherSubjects(found),
      };
    },
    []
  );

  const authenticateAdmin = useCallback(
    async (username: string, password: string): Promise<AdminAccount | null> => {
      const trimmedUser = username.trim();
      const uHash = await hashCredential(trimmedUser);
      const pHash = await hashCredential(password);

      const candidates =
        stateRef.current.admins.length > 0
          ? stateRef.current.admins
          : [await buildPrimaryAdminAccount()];

      const found = candidates.find((a) => {
        if (LEGACY_ADMIN_IDS.includes(a.id)) return false;
        const raw = a as unknown as Record<string, unknown>;
        const legacyUser = typeof raw.username === 'string' ? raw.username.trim() : '';
        const userMatch = a.usernameHash === uHash || (legacyUser !== '' && legacyUser === trimmedUser);
        const storedPassHash = a.passwordHash || String(raw.passHash || '');
        const legacyPlainPass = typeof raw.password === 'string' ? raw.password : '';
        const passMatch = storedPassHash === pHash || (legacyPlainPass !== '' && legacyPlainPass === password);
        return userMatch && passMatch;
      });
      return found || null;
    },
    []
  );

  const syncInfo = useMemo<SyncStatusInfo>(() => {
    const status = deriveSyncStatus({
      isOnline: cloudConnected,
      activeWritesCount,
      queuedCount: queuedMutationsCount,
      hasSnapshotPendingWrites,
      lastError: syncError,
    });
    return {
      status,
      pendingCount: activeWritesCount + queuedMutationsCount,
      queuedMutationsCount,
      lastSyncedAt,
      lastSyncSummary,
      errorMessage: syncError,
      cloudConnected,
    };
  }, [
    activeWritesCount,
    cloudConnected,
    hasSnapshotPendingWrites,
    lastSyncSummary,
    lastSyncedAt,
    queuedMutationsCount,
    syncError,
  ]);

  const reconnectNow = useCallback(async () => {
    manualReconnectFnRef.current?.();
    await forceSyncNow();
  }, [forceSyncNow]);

  return {
    ...state,
    cloudConnected,
    connectionPhase,
    connectionError,
    retryAttempt,
    hasConfirmedCloudSync,
    syncInfo,
    syncLogs,
    pulseAppVersion,
    pulseBuildHash,
    deviceId: deviceIdRef.current,
    forceSyncNow,
    reconnectNow,
    ensureExamQuestionsLoaded,
    isReady,
    addSubject,
    updateSubject,
    deleteSubject,
    addClass,
    updateClass,
    deleteClass,
    addTeacher,
    updateTeacher,
    deleteTeacher,
    addQuestion,
    addQuestionsBatch,
    updateQuestion,
    deleteQuestion,
    deleteQuestionsBatch,
    clearBankBySubject,
    saveExamSchedule,
    toggleExamActive,
    deleteExamSchedule,
    submitExamResult,
    updateResultEssayScore,
    deleteExamResult,
    submitStudentFeedback,
    markFeedbackRead,
    markAllFeedbacksRead,
    replyStudentFeedback,
    deleteStudentFeedback,
    upsertLiveStream,
    sendProctorWarning,
    deleteLiveStream,
    authenticateTeacher,
    authenticateAdmin,
  };
}
