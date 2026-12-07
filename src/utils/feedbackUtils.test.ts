import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countUnreadFeedbacksForRole,
  filterFeedbacks,
  getVisibleFeedbacksForRole,
  mergeAndSortFeedbacks,
  normalizeFeedbackRecord,
  prepareStudentFeedbackForSync,
  selectStaleFeedbackIdsForPruning,
  summarizeFeedbackStats,
} from './feedbackUtils';
import { compactStateForLocalStorage, inferSyncMetadataFromLabel } from './storeSyncUtils';

test('prepareStudentFeedbackForSync clamps rating, trims text, and strips empty optional fields', () => {
  const prepared = prepareStudentFeedbackForSync({
    examId: 'exam_1',
    namaSiswa: '  Aisyah Putri  ',
    noPeserta: '   ',
    kelas: 'VII A',
    mataPelajaran: 'Matematika',
    judulUjian: 'PTS Matematika',
    rating: 9,
    kategori: 'Kejelasan Soal',
    pesan: '  Soalnya sangat jelas dan gambarnya terbaca rapi.  ',
    tujuan: 'Guru & Admin',
    createdAtMs: 1_700_000_000_000,
  });

  assert.equal(prepared.rating, 5);
  assert.equal(prepared.namaSiswa, 'Aisyah Putri');
  assert.equal(prepared.noPeserta, undefined);
  assert.equal('noPeserta' in prepared, false);
  assert.equal(prepared.pesan, 'Soalnya sangat jelas dan gambarnya terbaca rapi.');
  assert.equal(prepared.dibacaOlehGuru, false);
  assert.equal(prepared.dibacaOlehAdmin, false);
  assert.equal(prepared.tujuan, 'Guru & Admin');
});

test('getVisibleFeedbacksForRole scopes Teacher to their subjects excluding Admin-only feedback, while Admin sees all', () => {
  const items = [
    prepareStudentFeedbackForSync({
      id: 'fb_1',
      examId: 'e1',
      namaSiswa: 'Budi',
      kelas: 'VII A',
      mataPelajaran: 'Matematika',
      judulUjian: 'Ujian MTK',
      rating: 5,
      kategori: 'Kejelasan Soal',
      pesan: 'Mantap',
      tujuan: 'Guru & Admin',
      createdAtMs: 1000,
    }),
    prepareStudentFeedbackForSync({
      id: 'fb_2',
      examId: 'e1',
      namaSiswa: 'Citra',
      kelas: 'VII A',
      mataPelajaran: 'Matematika',
      judulUjian: 'Ujian MTK',
      rating: 4,
      kategori: 'Kenyamanan Aplikasi',
      pesan: 'Khusus admin tentang jaringan',
      tujuan: 'Admin',
      createdAtMs: 2000,
    }),
    prepareStudentFeedbackForSync({
      id: 'fb_3',
      examId: 'e2',
      namaSiswa: 'Dina',
      kelas: 'VIII B',
      mataPelajaran: 'IPA',
      judulUjian: 'Ujian IPA',
      rating: 3,
      kategori: 'Pelaksanaan Ujian',
      pesan: 'Soal IPA lumayan menantang',
      tujuan: 'Guru Mapel',
      createdAtMs: 3000,
    }),
  ];

  const guruMtk = getVisibleFeedbacksForRole({
    feedbacks: items,
    role: 'guru',
    teacherSubjects: ['Matematika'],
  });
  assert.deepEqual(guruMtk.map((f) => f.id), ['fb_1']);

  const adminAll = getVisibleFeedbacksForRole({
    feedbacks: items,
    role: 'admin',
  });
  assert.deepEqual(adminAll.map((f) => f.id), ['fb_3', 'fb_2', 'fb_1']);
});

test('countUnreadFeedbacksForRole tracks guru and admin read states independently', () => {
  const f1 = {
    ...prepareStudentFeedbackForSync({
      id: 'fb_1',
      examId: 'e1',
      namaSiswa: 'Budi',
      kelas: 'VII A',
      mataPelajaran: 'Matematika',
      judulUjian: 'Ujian MTK',
      rating: 5,
      kategori: 'Kejelasan Soal',
      pesan: 'Bagus',
      tujuan: 'Guru & Admin',
    }),
    dibacaOlehGuru: true,
    dibacaOlehAdmin: false,
  };
  const f2 = {
    ...prepareStudentFeedbackForSync({
      id: 'fb_2',
      examId: 'e1',
      namaSiswa: 'Siti',
      kelas: 'VII B',
      mataPelajaran: 'Matematika',
      judulUjian: 'Ujian MTK',
      rating: 4,
      kategori: 'Saran untuk Guru & Admin',
      pesan: 'Perlu waktu tambah 5 menit',
      tujuan: 'Guru & Admin',
    }),
    dibacaOlehGuru: false,
    dibacaOlehAdmin: true,
  };

  assert.equal(
    countUnreadFeedbacksForRole({ feedbacks: [f1, f2], role: 'guru', teacherSubjects: ['Matematika'] }),
    1
  );
  assert.equal(
    countUnreadFeedbacksForRole({ feedbacks: [f1, f2], role: 'admin' }),
    1
  );
});

test('mergeAndSortFeedbacks prefers newer updatedAtMs and deduplicates safely', () => {
  const older = prepareStudentFeedbackForSync({
    id: 'fb_1',
    examId: 'e1',
    namaSiswa: 'Budi',
    kelas: 'VII A',
    mataPelajaran: 'Matematika',
    judulUjian: 'Ujian MTK',
    rating: 4,
    kategori: 'Kejelasan Soal',
    pesan: 'Awal',
    createdAtMs: 1000,
  });
  const newer = {
    ...older,
    dibacaOlehAdmin: true,
    tanggapan: 'Terima kasih masukannya',
    updatedAtMs: 5000,
  };

  const merged = mergeAndSortFeedbacks([older], [newer]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].dibacaOlehAdmin, true);
  assert.equal(merged[0].tanggapan, 'Terima kasih masukannya');
});

test('filterFeedbacks filters by status, rating tier, mapel, and search query', () => {
  const list = [
    {
      ...prepareStudentFeedbackForSync({
        id: 'f1',
        examId: 'e1',
        namaSiswa: 'Ahmad',
        kelas: 'VII A',
        mataPelajaran: 'Matematika',
        judulUjian: 'UH 1',
        rating: 5,
        kategori: 'Kejelasan Soal',
        pesan: 'Sangat mudah dipahami',
      }),
      dibacaOlehAdmin: false,
    },
    {
      ...prepareStudentFeedbackForSync({
        id: 'f2',
        examId: 'e2',
        namaSiswa: 'Zaki',
        kelas: 'IX B',
        mataPelajaran: 'IPA',
        judulUjian: 'UH IPA',
        rating: 2,
        kategori: 'Kenyamanan Aplikasi',
        pesan: 'Kamera agak lambat saat mulai',
      }),
      dibacaOlehAdmin: true,
      tanggapan: 'Sudah dicek',
    },
  ];

  assert.equal(
    filterFeedbacks({ feedbacks: list, role: 'admin', statusFilter: 'UNREAD' }).length,
    1
  );
  assert.equal(
    filterFeedbacks({ feedbacks: list, role: 'admin', statusFilter: 'REPLIED' }).length,
    1
  );
  assert.equal(
    filterFeedbacks({ feedbacks: list, role: 'admin', ratingFilter: 'LOW', search: 'kamera' }).length,
    1
  );
  const stats = summarizeFeedbackStats(list);
  assert.equal(stats.total, 2);
  assert.equal(stats.averageRating, 3.5);
  assert.equal(stats.repliedCount, 1);
});

test('selectStaleFeedbackIdsForPruning respects maxKeep and age thresholds', () => {
  const now = 1_800_000_000_000;
  const oldAge = 95 * 24 * 60 * 60 * 1000;
  const items = [
    { id: 'newest', createdAtMs: now - 1000 },
    { id: 'mid', createdAtMs: now - 5000 },
    { id: 'old_1', createdAtMs: now - oldAge },
    { id: 'recent_extra', createdAtMs: now - 20_000 },
  ];
  const stale = selectStaleFeedbackIdsForPruning(items, 2, 90 * 24 * 60 * 60 * 1000, now);
  assert.deepEqual(stale, ['old_1']);
});

test('normalizeFeedbackRecord and storeSyncUtils infer Umpan Balik entity cleanly', () => {
  const normalized = normalizeFeedbackRecord({
    namaSiswa: 'Nadia',
    rating: 0,
    pesan: 'Oke',
    tujuan: 'Unknown',
  }, 'fb_norm_1');
  assert.equal(normalized.id, 'fb_norm_1');
  assert.equal(normalized.rating, 1);
  assert.equal(normalized.tujuan, 'Guru & Admin');

  const meta = inferSyncMetadataFromLabel('Umpan balik ujian dari Nadia dikirim', 'feedbacks');
  assert.equal(meta.entity, 'Umpan Balik');
  assert.equal(meta.action, 'Tambah');

  const compact = compactStateForLocalStorage({
    questions: [],
    liveStreams: [{ sessionId: 'x' }],
    feedbacks: Array.from({ length: 220 }, (_, i) =>
      prepareStudentFeedbackForSync({
        id: `fb_${i}`,
        examId: 'e1',
        namaSiswa: 'Siswa',
        kelas: 'VII A',
        mataPelajaran: 'Matematika',
        judulUjian: 'Tes',
        rating: 5,
        kategori: 'Kejelasan Soal',
        pesan: 'Ok',
      })
    ),
  });
  assert.equal(compact.liveStreams?.length, 0);
  assert.equal(compact.feedbacks?.length, 200);
});
