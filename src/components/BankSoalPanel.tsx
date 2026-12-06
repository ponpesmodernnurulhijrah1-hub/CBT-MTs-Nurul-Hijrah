import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Trash2,
  Edit3,
  PlayCircle,
  AlertTriangle,
  X,
  Check,
  Loader2,
  CheckSquare,
  Square,
  Download,
} from 'lucide-react';
import type { Question, QuestionType } from '../types/cbt';
import { getOptionLetter } from '../utils/examLogic';
import {
  downloadQuestionTemplateCsv,
  downloadQuestionTemplateDocx,
} from '../utils/questionTemplates';
import {
  compressHtmlEmbeddedImagesBrowser,
  extractPlainTextFromHtml,
  formatRichOptionOrAnswerHtml,
  hasRichMediaOrText,
  sanitizeRichHtmlForStorage,
} from '../utils/richMediaHelpers';
import { RichContentEditor } from './RichContentEditor';

interface BankSoalPanelProps {
  questions: Question[];
  subjects: string[];
  selectedSubject: string;
  onChangeSubject: (subj: string) => void;
  lockedSubject?: string;
  teacherName: string;
  onAddQuestion: (q: Omit<Question, 'id' | 'createdAt'>) => Promise<unknown>;
  onUpdateQuestion: (q: Question) => Promise<void>;
  onDeleteQuestion: (id: string) => Promise<void>;
  onDeleteQuestionsBatch?: (ids: string[]) => Promise<void>;
  onClearSubjectBank: (subj: string) => Promise<void>;
  onOpenVideoTutorial?: () => void;
  openCreateSignal?: number;
}

const TYPE_LABELS: Record<QuestionType, string> = {
  PG: 'Pilihan Ganda',
  PG_KOMPLEKS: 'PG Kompleks',
  BENAR_SALAH: 'Benar / Salah',
  ESAI: 'Esai / Uraian',
};

const PAGE_SIZE = 25;

interface QuestionCardProps {
  q: Question;
  index: number;
  selected: boolean;
  isDeleting: boolean;
  onToggleSelect: (id: string) => void;
  onEdit: (q: Question) => void;
  onDelete: (id: string) => void;
}

const QuestionCard = memo<QuestionCardProps>(
  ({ q, index, selected, isDeleting, onToggleSelect, onEdit, onDelete }) => (
    <div
      className={`surface-card-interactive p-4 sm:p-5 ${
        selected ? 'border-emerald-500 ring-2 ring-emerald-500/25' : ''
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-slate-600">
          <button
            type="button"
            onClick={() => onToggleSelect(q.id)}
            aria-label={`Pilih soal ${index + 1}`}
            className="btn-press rounded-lg p-1 text-slate-500 hover:bg-white/60 hover:text-emerald-700"
          >
            {selected ? (
              <CheckSquare className="h-4 w-4 text-emerald-700" />
            ) : (
              <Square className="h-4 w-4" />
            )}
          </button>
          <span className="font-mono-tabular font-bold text-slate-900">
            Soal #{index + 1}
          </span>
          <span aria-hidden="true">&middot;</span>
          <span className="font-semibold text-emerald-700">{TYPE_LABELS[q.tipe]}</span>
          <span aria-hidden="true">&middot;</span>
          <span className="font-mono-tabular">Bobot {q.bobot}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onEdit(q)}
            disabled={isDeleting}
            className="btn-press inline-flex items-center gap-1 rounded-xl border border-white/65 bg-white/55 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-white/85 disabled:opacity-50"
          >
            <Edit3 className="h-3.5 w-3.5" />
            <span>Edit</span>
          </button>
          <button
            type="button"
            disabled={isDeleting}
            onClick={() => onDelete(q.id)}
            aria-label={`Hapus soal ${index + 1}`}
            className="btn-press inline-flex items-center gap-1 rounded-xl border border-red-300/60 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-500/20 disabled:opacity-50"
          >
            {isDeleting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>{isDeleting ? 'Menghapus...' : 'Hapus'}</span>
          </button>
        </div>
      </div>

      <div
        className="rich-question-content mt-3 text-sm text-slate-800"
        dangerouslySetInnerHTML={{ __html: sanitizeRichHtmlForStorage(q.pertanyaanHtml) || q.pertanyaanHtml }}
      />

      {q.opsi.length > 0 && (
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {q.opsi.map((opt, oIdx) => {
            const letter = q.tipe === 'BENAR_SALAH' ? opt : getOptionLetter(oIdx);
            const isKey = q.kunciJawaban.includes(letter);
            return (
              <div
                key={oIdx}
                className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs backdrop-blur-sm ${
                  isKey
                    ? 'border-emerald-400/60 bg-emerald-500/15 font-semibold text-emerald-950'
                    : 'border-white/55 bg-white/40 text-slate-700'
                }`}
              >
                <span className="font-mono-tabular font-bold pt-0.5 shrink-0">
                  {q.tipe === 'BENAR_SALAH' ? '' : `${letter}.`}
                </span>
                <div
                  dir="auto"
                  className="rich-question-content rich-option-content flex-1 min-w-0"
                  dangerouslySetInnerHTML={{ __html: formatRichOptionOrAnswerHtml(opt) }}
                />
                {isKey && <Check className="h-3.5 w-3.5 text-emerald-700 shrink-0 mt-0.5" />}
              </div>
            );
          })}
        </div>
      )}

      {q.tipe === 'ESAI' && q.kunciJawaban[0] && (
        <div className="glass-subtle mt-2.5 rounded-xl px-3 py-2 text-xs text-slate-700">
          <strong className="block mb-1">Pedoman Kunci Esai:</strong>
          <div
            dir="auto"
            className="rich-question-content rich-option-content"
            dangerouslySetInnerHTML={{ __html: formatRichOptionOrAnswerHtml(q.kunciJawaban[0]) }}
          />
        </div>
      )}
    </div>
  )
);

QuestionCard.displayName = 'QuestionCard';

export const BankSoalPanel: React.FC<BankSoalPanelProps> = ({
  questions,
  subjects,
  selectedSubject,
  onChangeSubject,
  lockedSubject,
  teacherName,
  onAddQuestion,
  onUpdateQuestion,
  onDeleteQuestion,
  onDeleteQuestionsBatch,
  onClearSubjectBank,
  onOpenVideoTutorial,
  openCreateSignal,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | QuestionType>('ALL');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());
  const [isClearing, setIsClearing] = useState(false);
  const [isBatchDeleting, setIsBatchDeleting] = useState(false);

  const validSelected = subjects.includes(selectedSubject)
    ? selectedSubject
    : subjects[0] || '';
  const activeSubject = lockedSubject || validSelected;

  const subjectQuestions = useMemo(
    () => questions.filter((q) => q.mataPelajaran === activeSubject),
    [questions, activeSubject]
  );

  const filteredQuestions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return subjectQuestions.filter((q) => {
      if (typeFilter !== 'ALL' && q.tipe !== typeFilter) return false;
      if (query) {
        const plainStem = extractPlainTextFromHtml(q.pertanyaanHtml).toLowerCase();
        const plainOpts = q.opsi.map((o) => extractPlainTextFromHtml(o).toLowerCase()).join(' ');
        if (!plainStem.includes(query) && !plainOpts.includes(query)) return false;
      }
      return true;
    });
  }, [subjectQuestions, typeFilter, searchQuery]);

  const displayedQuestions = useMemo(
    () => filteredQuestions.slice(0, visibleCount),
    [filteredQuestions, visibleCount]
  );

  // Reset pagination & stale selections when changing module or filters
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
    setSelectedIds(new Set());
  }, [activeSubject, typeFilter]);

  useEffect(() => {
    const existingIds = new Set(questions.map((q) => q.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (existingIds.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [questions]);

  const [showEditor, setShowEditor] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tipe, setTipe] = useState<QuestionType>('PG');
  const [pertanyaanHtml, setPertanyaanHtml] = useState('<p></p>');
  const [opsi, setOpsi] = useState<string[]>(['', '', '', '']);
  const [kunciJawaban, setKunciJawaban] = useState<string[]>(['A']);
  const [bobot, setBobot] = useState<number>(10);
  const [showConfirmClear, setShowConfirmClear] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [savingQuestion, setSavingQuestion] = useState(false);

  const deletingIdsRef = useRef<Set<string>>(new Set());

  const openCreateModal = useCallback(() => {
    setEditingId(null);
    setTipe('PG');
    setPertanyaanHtml('');
    setOpsi(['', '', '', '']);
    setKunciJawaban(['A']);
    setBobot(10);
    setEditorError(null);
    setShowEditor(true);
  }, []);

  useEffect(() => {
    if (openCreateSignal && openCreateSignal > 0) {
      openCreateModal();
    }
  }, [openCreateSignal, openCreateModal]);

  const openEditModal = useCallback((q: Question) => {
    setEditingId(q.id);
    setTipe(q.tipe);
    setPertanyaanHtml(q.pertanyaanHtml);
    setOpsi(q.opsi.length > 0 ? [...q.opsi] : ['', '', '', '']);
    setKunciJawaban([...q.kunciJawaban]);
    setBobot(q.bobot || 10);
    setEditorError(null);
    setShowEditor(true);
  }, []);

  const handleToggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleDeleteSingle = useCallback(
    async (id: string) => {
      if (deletingIdsRef.current.has(id)) return;
      deletingIdsRef.current.add(id);
      setDeletingIds((prev) => new Set(prev).add(id));
      try {
        await onDeleteQuestion(id);
      } finally {
        deletingIdsRef.current.delete(id);
        setDeletingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [onDeleteQuestion]
  );

  const handleDeleteSelected = async () => {
    if (selectedIds.size === 0 || isBatchDeleting) return;
    const ids = Array.from(selectedIds);
    setIsBatchDeleting(true);
    try {
      if (onDeleteQuestionsBatch) {
        await onDeleteQuestionsBatch(ids);
      } else {
        for (const id of ids) {
          await onDeleteQuestion(id);
        }
      }
      setSelectedIds(new Set());
    } finally {
      setIsBatchDeleting(false);
    }
  };

  const handleConfirmClearBank = async () => {
    if (isClearing) return;
    setIsClearing(true);
    try {
      await onClearSubjectBank(activeSubject);
      setSelectedIds(new Set());
      setShowConfirmClear(false);
    } finally {
      setIsClearing(false);
    }
  };

  const handleTypeChange = (nextType: QuestionType) => {
    setTipe(nextType);
    if (nextType === 'BENAR_SALAH') {
      setOpsi(['Benar', 'Salah']);
      setKunciJawaban(['Benar']);
    } else if (nextType === 'ESAI') {
      setOpsi([]);
      setKunciJawaban(['']);
      setBobot(20);
    } else {
      if (opsi.length < 2 || (opsi.length === 2 && opsi[0] === 'Benar')) {
        setOpsi(['', '', '', '']);
      }
      setKunciJawaban(nextType === 'PG_KOMPLEKS' ? ['A', 'B'] : ['A']);
      setBobot(10);
    }
  };

  const handleSaveQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingQuestion) return;
    setEditorError(null);

    const rawQuestionHtml = sanitizeRichHtmlForStorage(pertanyaanHtml);
    if (!hasRichMediaOrText(rawQuestionHtml)) {
      setEditorError('Teks pertanyaan atau gambar/tabel wajib diisi.');
      return;
    }

    const cleanBobot = Number.isFinite(bobot) && bobot > 0 ? Math.min(100, Math.round(bobot)) : 10;

    const preparedOpsiRaw =
      tipe === 'BENAR_SALAH'
        ? ['Benar', 'Salah']
        : tipe === 'ESAI'
          ? []
          : opsi
              .map((o) => sanitizeRichHtmlForStorage(o))
              .filter((o) => hasRichMediaOrText(o));

    if ((tipe === 'PG' || tipe === 'PG_KOMPLEKS') && preparedOpsiRaw.length < 2) {
      setEditorError('Minimal harus ada 2 pilihan jawaban yang berisi teks, tabel, atau gambar.');
      return;
    }

    let cleanKunci = kunciJawaban;
    if (tipe === 'PG' || tipe === 'PG_KOMPLEKS') {
      const validLetters = preparedOpsiRaw.map((_, i) => getOptionLetter(i));
      cleanKunci = kunciJawaban.filter((k) => validLetters.includes(k));
      if (cleanKunci.length === 0) {
        setEditorError('Pilih minimal 1 kunci jawaban pada opsi yang terisi.');
        return;
      }
    } else if (tipe === 'BENAR_SALAH') {
      cleanKunci = kunciJawaban[0] === 'Salah' ? ['Salah'] : ['Benar'];
    } else {
      const rubric = sanitizeRichHtmlForStorage(kunciJawaban[0] || '');
      cleanKunci = hasRichMediaOrText(rubric) ? [rubric] : [];
    }

    setSavingQuestion(true);
    try {
      const compressedQuestionHtml = await compressHtmlEmbeddedImagesBrowser(rawQuestionHtml, {
        maxDim: 1200,
        maxDataUrlLength: 220_000,
      });
      const compressedOpsi: string[] = [];
      for (const opt of preparedOpsiRaw) {
        compressedOpsi.push(
          await compressHtmlEmbeddedImagesBrowser(opt, {
            maxDim: 760,
            maxDataUrlLength: 120_000,
          })
        );
      }
      if (tipe === 'ESAI' && cleanKunci[0]) {
        cleanKunci = [
          await compressHtmlEmbeddedImagesBrowser(cleanKunci[0], {
            maxDim: 900,
            maxDataUrlLength: 160_000,
          }),
        ];
      }

      if (editingId) {
        const existing = questions.find((q) => q.id === editingId);
        if (existing) {
          await onUpdateQuestion({
            ...existing,
            mataPelajaran: activeSubject,
            tipe,
            pertanyaanHtml: compressedQuestionHtml,
            opsi: compressedOpsi,
            kunciJawaban: cleanKunci,
            bobot: cleanBobot,
          });
        }
      } else {
        await onAddQuestion({
          mataPelajaran: activeSubject,
          tipe,
          pertanyaanHtml: compressedQuestionHtml,
          opsi: compressedOpsi,
          kunciJawaban: cleanKunci,
          bobot: cleanBobot,
          createdBy: teacherName,
        });
      }
      setShowEditor(false);
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : 'Gagal menyimpan soal ke database.');
    } finally {
      setSavingQuestion(false);
    }
  };

  const toggleComplexKey = (letter: string) => {
    setKunciJawaban((prev) =>
      prev.includes(letter) ? prev.filter((k) => k !== letter) : [...prev, letter].sort()
    );
  };

  const allDisplayedSelected =
    displayedQuestions.length > 0 && displayedQuestions.every((q) => selectedIds.has(q.id));

  const toggleSelectAllDisplayed = () => {
    if (allDisplayedSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(displayedQuestions.map((q) => q.id)));
    }
  };

  return (
    <div className="space-y-4 panel-enter">
      {/* Top Tutorial Banner */}
      {onOpenVideoTutorial && (
        <div className="glass-subtle flex flex-wrap items-center justify-between gap-3 rounded-2xl border-emerald-300/50 bg-emerald-500/10 px-5 py-3.5">
          <div>
            <p className="text-sm font-semibold text-emerald-950">
              Baru pertama kali menyusun soal CBT?
            </p>
            <p className="text-xs text-emerald-900/80">
              Pelajari cara membuat soal PG, PG Kompleks, Esai, hingga Import Word dalam 3 menit.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenVideoTutorial}
            className="btn-press inline-flex items-center gap-2 rounded-xl bg-emerald-700 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-800 whitespace-nowrap shrink-0 shadow-sm"
          >
            <PlayCircle className="h-4 w-4" />
            <span>Tonton Video Tutorial (3 Menit)</span>
          </button>
        </div>
      )}

      {/* Action & Interactive Filter Bar */}
      <div className="surface-card p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {!lockedSubject ? (
              <div className="flex items-center gap-2">
                <label htmlFor="bank-mapel-select" className="text-xs font-semibold text-slate-600">
                  Mata Pelajaran:
                </label>
                <select
                  id="bank-mapel-select"
                  value={activeSubject}
                  onChange={(e) => onChangeSubject(e.target.value)}
                  className="glass-input rounded-xl px-3 py-2 text-sm font-medium text-slate-900"
                >
                  {subjects.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="font-display text-sm font-bold text-slate-900">
                Bank Soal: {activeSubject}
              </div>
            )}
            <span className="text-xs text-slate-500 font-mono-tabular">
              {subjectQuestions.length} butir soal tersedia
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedIds.size > 0 && (
              <button
                type="button"
                disabled={isBatchDeleting}
                onClick={handleDeleteSelected}
                className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-red-300/70 bg-red-500/15 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-500/25 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {isBatchDeleting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                <span>Hapus Terpilih ({selectedIds.size})</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => downloadQuestionTemplateDocx(activeSubject, subjectQuestions)}
              className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-emerald-300/70 bg-white/75 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-white whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{subjectQuestions.length > 0 ? 'Export Word (.docx)' : 'Format Word (.docx)'}</span>
            </button>

            <button
              type="button"
              onClick={() => downloadQuestionTemplateCsv(activeSubject, subjectQuestions)}
              className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-sky-300/70 bg-white/75 px-3 py-2 text-xs font-semibold text-sky-900 hover:bg-white whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{subjectQuestions.length > 0 ? 'Export CSV (.csv)' : 'Format CSV (.csv)'}</span>
            </button>

            <button
              type="button"
              onClick={openCreateModal}
              className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-800 whitespace-nowrap shrink-0 shadow-sm"
            >
              <Plus className="h-4 w-4" />
              <span>Tambah Soal Baru</span>
            </button>

            <button
              type="button"
              disabled={subjectQuestions.length === 0 || isClearing}
              onClick={() => setShowConfirmClear(true)}
              className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Trash2 className="h-4 w-4" />
              <span>Kosongkan Bank Soal</span>
            </button>
          </div>
        </div>

        {/* Interactive Question Search + Type Segmented Filter */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/50 pt-3">
          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari teks pertanyaan di bank soal..."
              className="glass-input w-full sm:w-64 rounded-xl px-3.5 py-2 text-xs text-slate-900"
            />
            {displayedQuestions.length > 0 && (
              <button
                type="button"
                onClick={toggleSelectAllDisplayed}
                className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-white/65 bg-white/50 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-white/80 shrink-0"
              >
                {allDisplayedSelected ? (
                  <CheckSquare className="h-3.5 w-3.5 text-emerald-700" />
                ) : (
                  <Square className="h-3.5 w-3.5 text-slate-400" />
                )}
                <span>
                  {allDisplayedSelected ? 'Batal Pilih' : `Pilih (${displayedQuestions.length})`}
                </span>
              </button>
            )}
          </div>

          <div className="glass-subtle inline-flex max-w-full overflow-x-auto items-center gap-1 rounded-xl p-1">
            {(
              [
                { id: 'ALL', label: 'Semua' },
                { id: 'PG', label: 'PG' },
                { id: 'PG_KOMPLEKS', label: 'PG Kompleks' },
                { id: 'BENAR_SALAH', label: 'Benar/Salah' },
                { id: 'ESAI', label: 'Esai' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTypeFilter(t.id)}
                className={`btn-press rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  typeFilter === t.id
                    ? 'bg-white/85 text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-white/40'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Question Cards List */}
      {filteredQuestions.length === 0 ? (
        <div className="surface-card border-dashed p-10 text-center">
          <p className="text-sm font-semibold text-slate-700">
            {subjectQuestions.length === 0
              ? `Bank Soal untuk ${activeSubject} masih kosong.`
              : 'Tidak ada butir soal yang cocok dengan filter pencarian.'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {subjectQuestions.length === 0
              ? 'Klik "Tambah Soal Baru" atau gunakan menu "Import Soal AI" untuk mengunggah dokumen Word/PDF.'
              : 'Ubah kata kunci pencarian atau pilih tipe "Semua".'}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {displayedQuestions.map((q, idx) => (
            <QuestionCard
              key={q.id}
              q={q}
              index={idx}
              selected={selectedIds.has(q.id)}
              isDeleting={deletingIds.has(q.id) || isClearing}
              onToggleSelect={handleToggleSelect}
              onEdit={openEditModal}
              onDelete={handleDeleteSingle}
            />
          ))}

          {filteredQuestions.length > displayedQuestions.length && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                className="btn-press inline-flex items-center gap-2 rounded-xl border border-white/65 bg-white/60 px-5 py-2.5 text-xs font-semibold text-slate-700 backdrop-blur-md hover:bg-white/85"
              >
                Muat {Math.min(PAGE_SIZE, filteredQuestions.length - displayedQuestions.length)} Soal Berikutnya ({filteredQuestions.length - displayedQuestions.length} tersisa)
              </button>
            </div>
          )}
        </div>
      )}

      {/* Confirm Bulk Clear Modal */}
      {showConfirmClear && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <div className="glass-modal w-full max-w-md p-6">
            <div className="flex items-start gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-red-500/15 text-red-700 border border-red-300/60">
                <AlertTriangle className="h-5 w-5" />
              </span>
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  Kosongkan Bank Soal {activeSubject}?
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600">
                  Seluruh <strong>{subjectQuestions.length}</strong> butir soal di modul{' '}
                  <strong>{activeSubject}</strong> akan dihapus permanen agar Anda siap menyusun paket soal baru.
                  {filteredQuestions.length !== subjectQuestions.length && (
                    <span className="block mt-1 text-amber-700">
                      (Termasuk soal di luar filter pencarian saat ini.)
                    </span>
                  )}
                </p>
                <p className="mt-2 rounded-xl border border-emerald-300/60 bg-emerald-500/10 p-2.5 text-xs text-emerald-900">
                  <strong>Keamanan Data Aktif:</strong> Soal yang sudah dimasukkan ke menu <em>Data Tes / Jadwal Ujian</em> tetap utuh dan tidak ikut terhapus.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                disabled={isClearing}
                onClick={() => setShowConfirmClear(false)}
                className="btn-press rounded-xl border border-white/65 bg-white/60 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-white/85 disabled:opacity-50"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={isClearing}
                onClick={handleConfirmClearBank}
                className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-60"
              >
                {isClearing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{isClearing ? 'Menghapus...' : 'Ya, Kosongkan Bank Soal'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create / Edit Question Modal */}
      {showEditor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveQuestion}
            className="glass-modal flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-white/55 px-5 py-4">
              <h3 className="font-display text-base font-bold text-slate-900">
                {editingId ? 'Edit Butir Soal' : `Tambah Soal Baru (${activeSubject})`}
              </h3>
              <button
                type="button"
                onClick={() => setShowEditor(false)}
                className="btn-press rounded-xl p-1.5 text-slate-500 hover:bg-white/60"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tipe Soal
                  </label>
                  <select
                    value={tipe}
                    onChange={(e) => handleTypeChange(e.target.value as QuestionType)}
                    className="glass-input w-full rounded-xl px-3.5 py-2 text-sm text-slate-900"
                  >
                    <option value="PG">Pilihan Ganda Biasa (A-E)</option>
                    <option value="PG_KOMPLEKS">Pilihan Ganda Kompleks (&gt;1 Benar)</option>
                    <option value="BENAR_SALAH">Benar / Salah</option>
                    <option value="ESAI">Esai / Uraian</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Bobot Nilai
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={bobot}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setBobot(Number.isFinite(val) ? val : 10);
                    }}
                    className="glass-input w-full rounded-xl px-3.5 py-2 text-sm font-mono-tabular text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Pertanyaan (Mendukung Tabel, Gambar, Paste Word &amp; Screenshot Ctrl+V)
                </label>
                <RichContentEditor
                  key={`q-stem-${editingId || 'new'}`}
                  value={pertanyaanHtml}
                  onChange={setPertanyaanHtml}
                  variant="question"
                  testId="question-stem-editor"
                  ariaLabel="Editor Pertanyaan Soal"
                  placeholder="Ketik pertanyaan di sini, sisipkan tabel custom, atau tempel/unggah gambar..."
                />
              </div>

              {(tipe === 'PG' || tipe === 'PG_KOMPLEKS') && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700">
                        Pilihan Jawaban &amp; Kunci ({tipe === 'PG_KOMPLEKS' ? 'Centang semua yang benar' : 'Pilih satu kunci'})
                      </label>
                      <p className="text-[11px] text-slate-500">
                        Setiap opsi jawaban A–E mendukung teks, tabel, dan gambar.
                      </p>
                    </div>
                    {opsi.length < 5 && (
                      <button
                        type="button"
                        onClick={() => setOpsi([...opsi, ''])}
                        className="btn-press rounded-lg border border-emerald-300/70 bg-emerald-50/70 px-2.5 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-100/80"
                      >
                        + Tambah Opsi E
                      </button>
                    )}
                  </div>
                  {opsi.map((val, idx) => {
                    const letter = getOptionLetter(idx);
                    const checked = kunciJawaban.includes(letter);
                    return (
                      <div
                        key={`${editingId || 'new'}-opt-${idx}`}
                        className={`rounded-2xl border p-3 transition-colors ${
                          checked
                            ? 'border-emerald-400/70 bg-emerald-50/55'
                            : 'border-white/70 bg-white/45'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                            {tipe === 'PG' ? (
                              <input
                                type="radio"
                                name="kunci-pg"
                                checked={checked}
                                onChange={() => setKunciJawaban([letter])}
                                aria-label={`Kunci ${letter}`}
                                className="h-4 w-4 accent-emerald-700"
                              />
                            ) : (
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleComplexKey(letter)}
                                aria-label={`Kunci ${letter}`}
                                className="h-4 w-4 accent-emerald-700"
                              />
                            )}
                            <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-slate-900 font-mono-tabular text-xs font-bold text-white">
                              {letter}
                            </span>
                            <span className="text-xs font-semibold text-slate-700">
                              Opsi {letter} {idx < 2 ? '(Wajib)' : '(Opsional)'}
                            </span>
                            {checked && (
                              <span className="rounded-md bg-emerald-700 px-1.5 py-0.5 text-[10px] font-bold text-white">
                                Kunci Benar
                              </span>
                            )}
                          </label>

                          {idx >= 2 && opsi.length > 2 && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextOpsi = opsi.filter((_, oIdx) => oIdx !== idx);
                                setOpsi(nextOpsi);
                                const validNext = nextOpsi.map((_, i) => getOptionLetter(i));
                                setKunciJawaban((prev) => {
                                  const kept = prev.filter((k) => validNext.includes(k));
                                  return kept.length > 0 ? kept : [validNext[0]];
                                });
                              }}
                              aria-label={`Hapus opsi ${letter}`}
                              className="btn-press rounded-lg p-1 text-slate-400 hover:bg-red-500/10 hover:text-red-600"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>

                        <RichContentEditor
                          value={val}
                          onChange={(nextHtml) => {
                            setOpsi((prev) => {
                              const next = [...prev];
                              next[idx] = nextHtml;
                              return next;
                            });
                          }}
                          variant="compact"
                          testId={`question-option-${letter}`}
                          ariaLabel={`Teks atau media pilihan ${letter}`}
                          placeholder={`Isi jawaban ${letter}, atau klik Tabel / Gambar di kanan atas...`}
                        />
                      </div>
                    );
                  })}
                </div>
              )}

              {tipe === 'BENAR_SALAH' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Kunci Pernyataan
                  </label>
                  <div className="flex gap-3">
                    {['Benar', 'Salah'].map((choice) => (
                      <label
                        key={choice}
                        className="glass-subtle flex items-center gap-2 rounded-xl px-4 py-2 text-sm cursor-pointer"
                      >
                        <input
                          type="radio"
                          name="kunci-bs"
                          checked={kunciJawaban[0] === choice}
                          onChange={() => setKunciJawaban([choice])}
                          className="accent-emerald-700"
                        />
                        <span>{choice}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {tipe === 'ESAI' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Pedoman Jawaban Esai (Opsional — Mendukung Tabel &amp; Gambar)
                  </label>
                  <RichContentEditor
                    key={`q-rubric-${editingId || 'new'}`}
                    value={kunciJawaban[0] || ''}
                    onChange={(nextHtml) => setKunciJawaban([nextHtml])}
                    variant="compact"
                    minHeightClass="min-h-[92px] max-h-[240px] overflow-y-auto"
                    testId="question-essay-rubric-editor"
                    ariaLabel="Pedoman Jawaban Esai"
                    placeholder="Tulis poin kunci jawaban, tabel rubrik, atau gambar panduan koreksi..."
                  />
                </div>
              )}

              {editorError && (
                <div className="rounded-xl border border-red-300/70 bg-red-500/15 px-3.5 py-2 text-xs font-medium text-red-900">
                  {editorError}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-white/50 bg-white/35 px-5 py-3.5">
              <button
                type="button"
                disabled={savingQuestion}
                onClick={() => setShowEditor(false)}
                className="btn-press rounded-xl border border-white/65 bg-white/60 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-white/85 disabled:opacity-50"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={savingQuestion}
                className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-5 py-2 text-xs font-semibold text-white hover:bg-emerald-800 shadow-sm disabled:opacity-60"
              >
                {savingQuestion && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{savingQuestion ? 'Menyimpan...' : 'Simpan ke Bank Soal'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
