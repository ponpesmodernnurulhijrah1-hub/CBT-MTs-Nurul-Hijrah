import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Mic,
  ShieldAlert,
  Clock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flag,
  Send,
  LogOut,
  QrCode,
  Volume2,
  VolumeX,
  AlertTriangle,
  Lock,
  BookOpen,
  Check,
  Radio,
  Search,
  Video,
  VideoOff,
  X,
  Printer,
  Download,
  MessageSquare,
  Star,
  Edit3,
} from 'lucide-react';
import {
  downloadStudentAnswerAndScoreBackup,
  printStudentExamReceipt,
} from '../utils/exportHelpers';
import type {
  ClassItem,
  ExamResult,
  ExamSchedule,
  ExamSubmissionStatus,
  LiveStreamSession,
  Question,
  StudentFeedback,
  StudentFeedbackRecipient,
  SyncMutationOutcome,
  ViolationLogEntry,
} from '../types/cbt';
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_RECIPIENTS,
  MAX_FEEDBACK_MESSAGE_LENGTH,
  RATING_LABELS,
  type CreateFeedbackInput,
} from '../utils/feedbackUtils';
import {
  APP_EXIT_GRACE_SECONDS,
  MAX_APP_EXIT_CHANCES,
  STUDENT_EXAM_DRAFT_LS_KEY,
  buildExamResultPayload,
  computeExitGraceSecondsLeft,
  evaluateAppExitStrike,
  getOptionLetter,
  parseValidStudentExamDraft,
  serializeStudentExamDraft,
  shouldDebounceAppExit,
} from '../utils/examLogic';
import {
  forceAllDocumentMediaMaxVolume,
  forceTakeOverStudentAudioSystem,
  getAlarmAudioOutputStatus,
  getLoudAlarmAudioSrc,
  playLoudSiren,
  playVolumeCalibrationTone,
  playWarningBeep,
  registerAlarmAudioElement,
  releaseAudioSessionKeepalive,
  restoreMaxAlarmAudioOutput,
  stopLoudSiren,
  unlockAlarmAudio,
} from '../utils/alarmAudio';
import {
  classifyVolumeKeyboardEvent,
  detectMediaVolumeTamper,
  evaluatePreExamVolumeReadiness,
  formatVolumeTamperReasonLabel,
  getAudioTakeoverStatusSummary,
  shouldTriggerVolumeTamper,
  type VolumeTamperReason,
} from '../utils/volumeGuard';
import {
  archiveStudentViolationsForResult,
  clearStudentSessionViolations,
  loadStudentSessionViolations,
  markLastViolationReturned,
  recordStudentViolation,
} from '../utils/violationTracker';
import { useStudentWebRTCPublisher } from '../hooks/useWebRTCProctor';
import { useActiveMotionFlag, useLiquidMorphPill, useQuestionSlideDirection } from '../hooks/useLiquidMotion';
import { evaluateProctorHeartbeatDecision, shuffleFisherYates } from '../utils/concurrencyUtils';
import { withTimeout } from '../utils/connectionUtils';
import type { ProctorAlertKind } from '../utils/virtualPetUtils';
import {
  formatRichOptionOrAnswerHtml,
  hasRichMediaOrText,
  sanitizeRichHtmlForStorage,
} from '../utils/richMediaHelpers';
import { RichContentEditor } from './RichContentEditor';

interface StudentPortalProps {
  classes: ClassItem[];
  exams: ExamSchedule[];
  cloudConnected: boolean;
  queuedMutationsCount?: number;
  onExamActiveChange: (active: boolean) => void;
  onSubmitExamResult: (result: ExamResult) => Promise<SyncMutationOutcome | void>;
  onSubmitFeedback?: (
    input: CreateFeedbackInput
  ) => Promise<{ feedback: StudentFeedback; outcome: SyncMutationOutcome }>;
  onUpsertLiveStream: (session: LiveStreamSession) => Promise<void>;
  onDeleteLiveStream: (sessionId: string) => Promise<void>;
  onEnsureExamQuestions?: (examId: string) => Promise<Question[]>;
  onOpenQRInstall: () => void;
  onProctorWarning?: (detail: string, kind: ProctorAlertKind) => void;
  externalPrefill?: {
    id: number;
    namaSiswa?: string;
    kelas?: string;
    mataPelajaran?: string;
    token?: string;
  } | null;
}

type StudentViewStage = 'lobby' | 'exam' | 'submitted';

export const StudentPortal: React.FC<StudentPortalProps> = ({
  classes,
  exams,
  cloudConnected,
  queuedMutationsCount = 0,
  onExamActiveChange,
  onSubmitExamResult,
  onSubmitFeedback,
  onUpsertLiveStream,
  onDeleteLiveStream,
  onEnsureExamQuestions,
  onOpenQRInstall,
  onProctorWarning,
  externalPrefill,
}) => {
  const [stage, setStage] = useState<StudentViewStage>('lobby');

  // Lobby form state
  const [namaSiswa, setNamaSiswa] = useState('');
  const [noPeserta, setNoPeserta] = useState('');
  const [kelas, setKelas] = useState(classes[0]?.nama || '');
  const [selectedExamId, setSelectedExamId] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [lobbyError, setLobbyError] = useState<string | null>(null);
  const [startingExam, setStartingExam] = useState(false);

  // Active exam state
  const [activeExam, setActiveExam] = useState<ExamSchedule | null>(null);
  const [examQuestions, setExamQuestions] = useState<Question[]>([]);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [answersMap, setAnswersMap] = useState<Record<string, string[]>>({});
  const [doubtfulMap, setDoubtfulMap] = useState<Record<string, boolean>>({});
  const [navFilter, setNavFilter] = useState<'ALL' | 'UNANSWERED' | 'DOUBTFUL'>('ALL');
  const [fontScale, setFontScale] = useState<'normal' | 'large' | 'xlarge'>('normal');
  const [scheduleSearch, setScheduleSearch] = useState('');
  const [previewActive, setPreviewActive] = useState(false);
  const [previewAudioLevel, setPreviewAudioLevel] = useState(0);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewChecking, setPreviewChecking] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submittedSummary, setSubmittedSummary] = useState<ExamResult | null>(null);
  const [submittedSyncState, setSubmittedSyncState] = useState<'synced' | 'queued'>('synced');
  const [showConfirmSubmit, setShowConfirmSubmit] = useState(false);

  // Proctoring & Hardware state
  const [sessionId, setSessionId] = useState('');
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [mediaLockedReason, setMediaLockedReason] = useState<string | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [tabViolations, setTabViolations] = useState(0);
  const [faceWarnings, setFaceWarnings] = useState(0);
  const [faceStatus, setFaceStatus] = useState('Wajah Terdeteksi');
  const [exitGraceSecondsLeft, setExitGraceSecondsLeft] = useState<number | null>(null);
  const [exitGraceReturned, setExitGraceReturned] = useState(false);
  const [lastExitSource, setLastExitSource] = useState('');
  const [securityBanner, setSecurityBanner] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [timerToast, setTimerToast] = useState<string | null>(null);
  const [backupSavedFile, setBackupSavedFile] = useState<string | null>(null);
  const [persistentAlarmOnSummary, setPersistentAlarmOnSummary] = useState(false);

  // Mandatory Pre-Exam Max-Volume Gate & In-Exam Volume Tamper Alarm State
  const [volumeTestPlayed, setVolumeTestPlayed] = useState(false);
  const [volumeTesting, setVolumeTesting] = useState(false);
  const [volumeAudioReady, setVolumeAudioReady] = useState(true);
  const [volumeMaxConfirmed, setVolumeMaxConfirmed] = useState(false);
  const [volumeTestNotice, setVolumeTestNotice] = useState<string | null>(null);
  const [volumeAlertReason, setVolumeAlertReason] = useState<string | null>(null);
  const [volumeTamperCount, setVolumeTamperCount] = useState(0);
  const [audioSystemTakenOver, setAudioSystemTakenOver] = useState(false);
  const [audioSessionMode, setAudioSessionMode] = useState('standard');

  // Post-exam student feedback state
  const [feedbackRating, setFeedbackRating] = useState<number>(5);
  const [feedbackCategory, setFeedbackCategory] = useState<string>(FEEDBACK_CATEGORIES[0]);
  const [feedbackRecipient, setFeedbackRecipient] =
    useState<StudentFeedbackRecipient>('Guru & Admin');
  const [feedbackMessage, setFeedbackMessage] = useState('');
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [submittedFeedback, setSubmittedFeedback] = useState<StudentFeedback | null>(null);
  const [feedbackSyncState, setFeedbackSyncState] = useState<'synced' | 'queued'>('synced');
  const [isEditingFeedback, setIsEditingFeedback] = useState(false);

  const alarmAudioSrc = useMemo(() => getLoudAlarmAudioSrc(), []);
  const alarmAudioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewStreamRef = useRef<MediaStream | null>(null);
  const tokenInputRef = useRef<HTMLInputElement | null>(null);
  const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const submittedRef = useRef(false);
  const pendingResultIdRef = useRef<string | null>(null);
  const tabViolationsRef = useRef(0);
  const faceWarningsRef = useRef(0);
  const faceStatusRef = useRef('Wajah Terdeteksi');
  const audioLevelRef = useRef(0);
  const warned15Ref = useRef(false);
  const warned5Ref = useRef(false);
  const exitStartedAtRef = useRef<number | null>(null);
  const examDeadlineMsRef = useRef<number>(0);
  const lastExitViolationTsRef = useRef(0);
  const wasFullscreenRef = useRef(false);
  const violationHistoryRef = useRef<ViolationLogEntry[]>([]);
  const timerToastTimerRef = useRef<number | null>(null);
  const lastVolumeTamperTsRef = useRef(0);
  const suppressVolumeChecksUntilRef = useRef(0);
  const filterNavRef = useRef<HTMLDivElement | null>(null);
  const questionGridRef = useRef<HTMLDivElement | null>(null);
  const questionSlideDirection = useQuestionSlideDirection(currentIdx);
  const questionMotion = useActiveMotionFlag(currentIdx, 360);
  const questionSlideClass =
    questionSlideDirection === 'forward'
      ? 'question-slide-next'
      : questionSlideDirection === 'backward'
        ? 'question-slide-prev'
        : 'panel-enter';
  const filterMorph = useLiquidMorphPill(
    filterNavRef,
    stage === 'exam' ? navFilter : null,
    `${examQuestions.length}-${navFilter}`
  );
  const hasValidAnswer = (vals?: string[]) => Boolean(vals?.some((v) => hasRichMediaOrText(v)));
  const isCurrentInFilteredGrid =
    stage === 'exam' &&
    examQuestions[currentIdx] !== undefined &&
    (() => {
      const cq = examQuestions[currentIdx];
      if (!cq) return false;
      const isAns = hasValidAnswer(answersMap[cq.id]);
      const isDoubt = Boolean(doubtfulMap[cq.id]);
      if (navFilter === 'UNANSWERED') return !isAns;
      if (navFilter === 'DOUBTFUL') return isDoubt;
      return true;
    })();
  const questionGridMorph = useLiquidMorphPill(
    questionGridRef,
    isCurrentInFilteredGrid ? currentIdx : null,
    `${examQuestions.length}-${navFilter}`
  );

  useEffect(() => {
    registerAlarmAudioElement(alarmAudioRef.current);
    return () => {
      stopLoudSiren();
      releaseAudioSessionKeepalive();
      registerAlarmAudioElement(null);
    };
  }, []);

  // Automatically reflect background queue flush completion on receipt screen
  useEffect(() => {
    if (stage === 'submitted' && cloudConnected && queuedMutationsCount === 0) {
      if (submittedSyncState === 'queued') {
        setSubmittedSyncState('synced');
      }
      if (feedbackSyncState === 'queued') {
        setFeedbackSyncState('synced');
      }
    }
  }, [stage, submittedSyncState, feedbackSyncState, cloudConnected, queuedMutationsCount]);

  // Sync default class & exam options dynamically when Admin/Teacher updates
  useEffect(() => {
    if (classes.length > 0 && (!kelas || !classes.some((c) => c.nama === kelas))) {
      setKelas(classes[0].nama);
    }
  }, [classes, kelas]);

  useEffect(() => {
    if (!externalPrefill || stage !== 'lobby') return;
    if (externalPrefill.namaSiswa) setNamaSiswa(externalPrefill.namaSiswa);
    if (externalPrefill.kelas) {
      const matchedCls = classes.find(
        (c) => c.nama.toLowerCase() === externalPrefill.kelas!.toLowerCase()
      );
      if (matchedCls) setKelas(matchedCls.nama);
    }
    if (externalPrefill.mataPelajaran) {
      const q = externalPrefill.mataPelajaran.toLowerCase();
      const matchedExam = exams.find(
        (e) => e.aktif && e.mataPelajaran.toLowerCase().includes(q)
      );
      if (matchedExam) setSelectedExamId(matchedExam.id);
    }
    if (externalPrefill.token) setTokenInput(externalPrefill.token.toUpperCase());
  }, [externalPrefill, stage, classes, exams]);

  const availableExams = useMemo(() => {
    return exams.filter((e) => {
      if (!e.aktif) return false;
      if (!kelas) return true;
      return e.kelasTarget.includes('Semua Kelas') || e.kelasTarget.includes(kelas);
    });
  }, [exams, kelas]);

  useEffect(() => {
    if (
      availableExams.length > 0 &&
      !availableExams.some((e) => e.id === selectedExamId)
    ) {
      setSelectedExamId(availableExams[0].id);
    }
  }, [availableExams, selectedExamId]);

  const stopPreviewHardware = useCallback(() => {
    if (previewStreamRef.current) {
      previewStreamRef.current.getTracks().forEach((t) => t.stop());
      previewStreamRef.current = null;
    }
    if (previewVideoRef.current) {
      previewVideoRef.current.srcObject = null;
    }
    setPreviewActive(false);
    setPreviewAudioLevel(0);
  }, []);

  useEffect(() => {
    return () => {
      stopPreviewHardware();
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
      if (timerToastTimerRef.current !== null) {
        window.clearTimeout(timerToastTimerRef.current);
        timerToastTimerRef.current = null;
      }
    };
  }, [stopPreviewHardware]);

  useEffect(() => {
    if (!previewActive || !previewStreamRef.current) return;
    const stream = previewStreamRef.current;
    if (previewVideoRef.current) {
      previewVideoRef.current.srcObject = stream;
    }
    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let dataArr: Uint8Array<ArrayBuffer> | null = null;
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        audioCtx = new Ctx();
        const src = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 128;
        src.connect(analyser);
        dataArr = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      }
    } catch {
      // Ignore audio preview meter errors
    }
    const meterId = window.setInterval(() => {
      if (analyser && dataArr) {
        analyser.getByteFrequencyData(dataArr);
        let sum = 0;
        for (let i = 0; i < dataArr.length; i++) sum += dataArr[i];
        setPreviewAudioLevel(Math.min(100, Math.round((sum / dataArr.length / 128) * 100)));
      }
    }, 180);
    return () => {
      window.clearInterval(meterId);
      audioCtx?.close().catch(() => {});
    };
  }, [previewActive]);

  const handleToggleHardwarePreview = async () => {
    if (previewActive) {
      stopPreviewHardware();
      setPreviewError(null);
      return;
    }
    setPreviewError(null);
    setPreviewChecking(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Peramban tidak mendukung akses kamera/mikrofon.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 320, height: 240 },
        audio: true,
      });
      previewStreamRef.current = stream;
      setPreviewActive(true);
    } catch {
      setPreviewError(
        'Kamera atau mikrofon belum terdeteksi / izin ditolak. Pastikan perangkat memiliki kamera & mikrofon aktif sebelum memulai ujian.'
      );
    } finally {
      setPreviewChecking(false);
    }
  };

  const stopHardwareAndFullscreen = useCallback(
    async (sid: string, keepAlarmActive = false) => {
      if (!keepAlarmActive) {
        stopLoudSiren();
        releaseAudioSessionKeepalive();
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
      setLocalStream(null);
      if (sid) {
        await withTimeout(onDeleteLiveStream(sid), 1200, 'Timeout hapus sesi proctor').catch(() => {});
      }
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    },
    [onDeleteLiveStream]
  );

  // UNIFIED SUBMIT HANDLER (100% identical path for Normal & Pelanggaran, awaits DB before exit with error recovery)
  const handleUnifiedSubmit = useCallback(
    async (status: ExamSubmissionStatus, reason?: string) => {
      if (submittedRef.current || !activeExam) return;
      submittedRef.current = true;
      setIsSubmitting(true);
      setSubmitError(null);
      setShowConfirmSubmit(false);

      exitStartedAtRef.current = null;
      setExitGraceSecondsLeft(null);
      setExitGraceReturned(false);
      setVolumeAlertReason(null);

      const isViolation = status === 'Pelanggaran';
      if (isViolation) {
        // Keep persistent loud alarm looping continuously across submit screen until manually turned off
        playLoudSiren(0);
        setPersistentAlarmOnSummary(true);
      } else {
        setPersistentAlarmOnSummary(false);
      }

      const examWithOrderedQuestions: ExamSchedule = {
        ...activeExam,
        questionsSnapshot: examQuestions,
      };

      const persistedSessionViolations = loadStudentSessionViolations(
        activeExam.id,
        namaSiswa,
        kelas
      );
      const finalViolationHistory =
        persistedSessionViolations.length > 0
          ? persistedSessionViolations
          : violationHistoryRef.current;

      const payload = buildExamResultPayload({
        id: pendingResultIdRef.current ?? undefined,
        exam: examWithOrderedQuestions,
        namaSiswa,
        noPeserta: noPeserta.trim() || undefined,
        kelas,
        answersMap,
        doubtfulMap,
        status,
        pelanggaranTab: tabViolationsRef.current,
        peringatanWajah: faceWarningsRef.current,
        alasanSubmit: reason,
        violationHistory: finalViolationHistory,
      });

      try {
        // Persist safely (direct to cloud when responsive, or atomically queued for auto-sync under heavy burst)
        const syncOutcome = await onSubmitExamResult(payload);
        const isQueued = Boolean(syncOutcome && syncOutcome.queued && !syncOutcome.syncedToCloud);
        setSubmittedSyncState(isQueued ? 'queued' : 'synced');

        archiveStudentViolationsForResult({
          resultId: payload.id,
          examId: activeExam.id,
          namaSiswa,
          kelas,
          entries: finalViolationHistory,
        });
        try {
          window.localStorage.removeItem(STUDENT_EXAM_DRAFT_LS_KEY);
        } catch {
          // Ignore storage errors
        }
        await stopHardwareAndFullscreen(sessionId, isViolation);

        setSubmittedSummary(payload);
        setBackupSavedFile(null);
        setFeedbackRating(5);
        setFeedbackCategory(FEEDBACK_CATEGORIES[0]);
        setFeedbackRecipient('Guru & Admin');
        setFeedbackMessage('');
        setFeedbackError(null);
        setSubmittedFeedback(null);
        setIsEditingFeedback(false);
        setStage('submitted');
        onExamActiveChange(false);
      } catch (err) {
        submittedRef.current = false;
        const msg =
          err instanceof Error && err.message
            ? err.message
            : 'Gagal mengirim jawaban ke server karena jaringan sibuk.';
        setSubmitError(
          `${msg} Jawaban Anda masih tersimpan aman di perangkat — klik "Simpan Hasil Jawaban & Nilai" sebagai cadangan atau coba kirim ulang.`
        );
      } finally {
        setIsSubmitting(false);
      }
    },
    [
      activeExam,
      examQuestions,
      namaSiswa,
      noPeserta,
      kelas,
      answersMap,
      doubtfulMap,
      sessionId,
      onSubmitExamResult,
      stopHardwareAndFullscreen,
      onExamActiveChange,
    ]
  );

  const handleUnifiedSubmitRef = useRef(handleUnifiedSubmit);
  handleUnifiedSubmitRef.current = handleUnifiedSubmit;

  const onProctorWarningRef = useRef(onProctorWarning);
  onProctorWarningRef.current = onProctorWarning;

  // React instantly if Guru / Admin stops/deactivates this exam remotely via real-time sync
  useEffect(() => {
    if (stage !== 'exam' || !activeExam || submittedRef.current) return;
    const liveSchedule = exams.find((ex) => ex.id === activeExam.id);
    if (!liveSchedule || !liveSchedule.aktif) {
      setSecurityBanner('Ujian telah dihentikan oleh Guru/Admin Pengawas. Jawaban otomatis dikirim.');
      void handleUnifiedSubmitRef.current('Selesai', 'Dihentikan oleh Guru/Admin Pengawas');
    }
  }, [stage, activeExam, exams]);

  // WebRTC Publisher hook
  useStudentWebRTCPublisher({
    enabled: stage === 'exam' && Boolean(sessionId) && Boolean(localStream),
    sessionId,
    localStream,
    onRemoteWarning: useCallback((msg: string) => {
      setSecurityBanner(msg);
      onProctorWarningRef.current?.(msg, 'teacher');
      // Do not replace an ongoing continuous app-exit alarm with a 3.2s timed siren
      if (exitStartedAtRef.current === null && !submittedRef.current) {
        playLoudSiren(3200);
      }
    }, []),
  });

  // Attach localStream to student preview video
  useEffect(() => {
    if (videoRef.current && localStream) {
      videoRef.current.srcObject = localStream;
    }
  }, [localStream, stage]);

  // Auto-save active exam draft to localStorage so crashes/reloads never lose student answers
  useEffect(() => {
    if (stage !== 'exam' || !activeExam || examQuestions.length === 0 || submittedRef.current) return;
    try {
      const draftJson = serializeStudentExamDraft({
        examId: activeExam.id,
        namaSiswa: namaSiswa.trim(),
        noPeserta: noPeserta.trim() || undefined,
        kelas,
        questionOrderIds: examQuestions.map((q) => q.id),
        answersMap,
        doubtfulMap,
        deadlineMs: examDeadlineMsRef.current,
        tabViolations: tabViolationsRef.current,
        faceWarnings: faceWarningsRef.current,
        pendingResultId:
          pendingResultIdRef.current ||
          `res_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        updatedAt: Date.now(),
      });
      window.localStorage.setItem(STUDENT_EXAM_DRAFT_LS_KEY, draftJson);
    } catch {
      // Ignore storage quota errors
    }
  }, [stage, activeExam, examQuestions, namaSiswa, noPeserta, kelas, answersMap, doubtfulMap]);

  // Wall-clock Countdown Timer & 15-min / 5-min toast alerts (immune to tab throttling)
  useEffect(() => {
    if (stage !== 'exam' || examDeadlineMsRef.current <= 0) return;

    const syncRemainingTime = () => {
      const next = Math.max(0, Math.ceil((examDeadlineMsRef.current - Date.now()) / 1000));
      setRemainingSeconds(next);

      if (next > 0 && next <= 900 && next > 300 && !warned15Ref.current) {
        warned15Ref.current = true;
        playWarningBeep();
        setTimerToast('Perhatian: Waktu ujian tersisa 15 menit lagi!');
        if (timerToastTimerRef.current !== null) window.clearTimeout(timerToastTimerRef.current);
        timerToastTimerRef.current = window.setTimeout(() => {
          timerToastTimerRef.current = null;
          setTimerToast(null);
        }, 6000);
      }
      if (next > 0 && next <= 300 && !warned5Ref.current) {
        warned5Ref.current = true;
        playWarningBeep();
        setTimerToast('Peringatan Penting: Waktu ujian tinggal 5 menit lagi!');
        if (timerToastTimerRef.current !== null) window.clearTimeout(timerToastTimerRef.current);
        timerToastTimerRef.current = window.setTimeout(() => {
          timerToastTimerRef.current = null;
          setTimerToast(null);
        }, 7000);
      }
      if (next <= 0) {
        handleUnifiedSubmitRef.current('Selesai', 'Waktu ujian habis (Auto-Submit)');
      }
    };

    syncRemainingTime();
    const timerId = window.setInterval(syncRemainingTime, 1000);

    return () => {
      window.clearInterval(timerId);
      if (timerToastTimerRef.current !== null) {
        window.clearTimeout(timerToastTimerRef.current);
        timerToastTimerRef.current = null;
      }
    };
  }, [stage]);

  // Ultra-High Security: App Exit / Switch App / Copy-Paste / Right-Click Protection
  // Max 3x chances (1/3, 2/3, 3/3). Exiting/switching apps triggers very loud noisy alarm + 30s return timer.
  // >3x OR staying outside >30 seconds triggers immediate auto-submit as Pelanggaran!
  useEffect(() => {
    if (stage !== 'exam') return;

    const registerAppExitViolation = (sourceLabel: string) => {
      if (submittedRef.current) return;
      const now = Date.now();

      // Prevent double-counting when browser fires blur + visibilitychange for one exit,
      // or if student is still outside with the 30s countdown already running.
      if (
        shouldDebounceAppExit(lastExitViolationTsRef.current, now) ||
        exitStartedAtRef.current !== null
      ) {
        return;
      }
      lastExitViolationTsRef.current = now;

      const evalResult = evaluateAppExitStrike(tabViolationsRef.current, sourceLabel);
      tabViolationsRef.current = evalResult.nextCount;
      setTabViolations(evalResult.nextCount);
      setLastExitSource(sourceLabel);

      if (activeExam) {
        violationHistoryRef.current = recordStudentViolation({
          examId: activeExam.id,
          namaSiswa,
          kelas,
          strikeNumber: evalResult.nextCount,
          reason: sourceLabel,
        });
      }

      if (evalResult.exceededLimit) {
        exitStartedAtRef.current = null;
        setExitGraceSecondsLeft(null);
        setExitGraceReturned(false);
        playLoudSiren(0);
        setSecurityBanner(
          `PELANGGARAN BERAT (${evalResult.nextCount}x keluar / membuka aplikasi lain)! Jawaban langsung dikirim.`
        );
        handleUnifiedSubmitRef.current('Pelanggaran', evalResult.autoSubmitReason);
        return;
      }

      // Strikes 1..3: Sound continuous very loud noisy alarm + start 30-second return grace timer!
      playLoudSiren(0);
      exitStartedAtRef.current = now;
      setExitGraceReturned(false);
      setExitGraceSecondsLeft(APP_EXIT_GRACE_SECONDS);
      onProctorWarningRef.current?.(
        `Peringatan ke-${evalResult.nextCount}/${MAX_APP_EXIT_CHANCES}: ${sourceLabel}`,
        'violation'
      );
      setSecurityBanner(
        `ALARM PELANGGARAN (${evalResult.nextCount}/${MAX_APP_EXIT_CHANCES}): Terdeteksi ${sourceLabel}! Segera kembali dalam ${APP_EXIT_GRACE_SECONDS} detik atau jawaban otomatis dikirim.`
      );
    };

    const handleReturnToApp = () => {
      if (submittedRef.current) return;
      if (
        exitStartedAtRef.current !== null &&
        document.visibilityState === 'visible' &&
        document.hasFocus()
      ) {
        // Student returned within the 30-second window: pause auto-submit countdown and log return time
        exitStartedAtRef.current = null;
        setExitGraceReturned(true);
        if (activeExam) {
          violationHistoryRef.current = markLastViolationReturned({
            examId: activeExam.id,
            namaSiswa,
            kelas,
          });
        }
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        registerAppExitViolation('Pindah Tab / Membuka Aplikasi Lain');
      } else {
        handleReturnToApp();
      }
    };
    const onBlur = () => {
      registerAppExitViolation('Membuka Aplikasi Lain / Keluar Layar Ujian');
    };
    const onFocus = () => {
      handleReturnToApp();
    };
    const onPageHide = () => {
      registerAppExitViolation('Keluar dari Aplikasi');
    };
    const onFullscreenChange = () => {
      if (document.fullscreenElement) {
        wasFullscreenRef.current = true;
      } else if (wasFullscreenRef.current) {
        wasFullscreenRef.current = false;
        registerAppExitViolation('Keluar dari Mode Layar Penuh');
      }
    };
    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    const onCopyPaste = (e: ClipboardEvent) => e.preventDefault();
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        ['c', 'v', 'x', 'u', 'p', 's'].includes(e.key.toLowerCase())
      ) {
        e.preventDefault();
      }
      if (e.key === 'F12') e.preventDefault();
    };

    // High-accuracy wall-clock 30s grace timer (immune to background tab interval throttling)
    const graceCheckId = window.setInterval(() => {
      if (submittedRef.current || exitStartedAtRef.current === null) return;
      const left = computeExitGraceSecondsLeft(
        exitStartedAtRef.current,
        Date.now(),
        APP_EXIT_GRACE_SECONDS
      );
      setExitGraceSecondsLeft(left);
      if (left <= 0) {
        exitStartedAtRef.current = null;
        setExitGraceReturned(false);
        playLoudSiren(0);
        if (activeExam) {
          violationHistoryRef.current = recordStudentViolation({
            examId: activeExam.id,
            namaSiswa,
            kelas,
            strikeNumber: tabViolationsRef.current,
            reason: `Timeout ${APP_EXIT_GRACE_SECONDS} detik — tidak kembali ke layar ujian`,
          });
        }
        handleUnifiedSubmitRef.current(
          'Pelanggaran',
          `Tidak kembali ke layar ujian dalam batas waktu ${APP_EXIT_GRACE_SECONDS} detik (Keluar ke-${tabViolationsRef.current}/${MAX_APP_EXIT_CHANCES})`
        );
      }
    }, 250);

    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('copy', onCopyPaste);
    document.addEventListener('paste', onCopyPaste);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearInterval(graceCheckId);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('copy', onCopyPaste);
      document.removeEventListener('paste', onCopyPaste);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [stage, activeExam, namaSiswa, kelas]);

  // Mandatory Pre-Exam Volume Calibration, Auto-Takeover & Tamper Monitor in Lobby
  useEffect(() => {
    if (stage !== 'lobby') return;

    let lobbyTakeoverClaimed = false;
    const handleFirstLobbyGesture = () => {
      if (lobbyTakeoverClaimed) return;
      lobbyTakeoverClaimed = true;
      suppressVolumeChecksUntilRef.current = Math.max(
        suppressVolumeChecksUntilRef.current,
        Date.now() + 900
      );
      void forceTakeOverStudentAudioSystem({ playChime: false })
        .then((res) => {
          setAudioSystemTakenOver(res.takenOver);
          setAudioSessionMode(res.audioSessionMode);
          setVolumeAudioReady(!res.muted && res.volume >= 0.99);
        })
        .catch(() => {});
    };

    const handleLobbyVolumeKey = (e: KeyboardEvent) => {
      const kind = classifyVolumeKeyboardEvent(e);
      if (kind === 'volume_down' || kind === 'volume_mute') {
        setVolumeMaxConfirmed(false);
        setVolumeTestNotice(
          'Volume perangkat terdeteksi dikecilkan/disenyapkan! Naikkan kembali volume ke MAKSIMAL (100%) lalu klik Ambil Alih & Paksa Volume 100%.'
        );
      }
    };

    const handleLobbyAudioChange = (ev: Event) => {
      const target = ev.target as HTMLMediaElement | null;
      if (target && target.dataset?.cameraPreview === 'true') return;
      if (Date.now() < suppressVolumeChecksUntilRef.current) return;

      forceAllDocumentMediaMaxVolume();
      const status = getAlarmAudioOutputStatus();
      const ok = !status.muted && status.volume >= 0.99;
      setVolumeAudioReady(ok);
      if (!ok) {
        setVolumeMaxConfirmed(false);
        setVolumeTestNotice(
          'Suara tab/peramban terdeteksi dibisukan atau dikecilkan. Klik Ambil Alih & Paksa Volume 100% untuk mengunci kembali suara.'
        );
      }
    };

    window.addEventListener('pointerdown', handleFirstLobbyGesture, { passive: true });
    window.addEventListener('keydown', handleFirstLobbyGesture, { passive: true });
    window.addEventListener('keydown', handleLobbyVolumeKey);
    window.addEventListener('keyup', handleLobbyVolumeKey);
    document.addEventListener('volumechange', handleLobbyAudioChange, true);
    return () => {
      window.removeEventListener('pointerdown', handleFirstLobbyGesture);
      window.removeEventListener('keydown', handleFirstLobbyGesture);
      window.removeEventListener('keydown', handleLobbyVolumeKey);
      window.removeEventListener('keyup', handleLobbyVolumeKey);
      document.removeEventListener('volumechange', handleLobbyAudioChange, true);
    };
  }, [stage]);

  // Continuous In-Exam Audio Takeover, Instant 100% Force-Restore & Persistent Alarm
  useEffect(() => {
    if (stage !== 'exam') return;

    const triggerVolumeTamperAlarm = (kind: VolumeTamperReason) => {
      if (submittedRef.current) return;
      const now = Date.now();
      // Always snap all browser media outputs straight back to unmuted 100% first
      forceAllDocumentMediaMaxVolume();

      if (now < suppressVolumeChecksUntilRef.current) return;

      suppressVolumeChecksUntilRef.current = now + 1500;
      void restoreMaxAlarmAudioOutput().catch(() => false);

      const label = formatVolumeTamperReasonLabel(kind);
      setVolumeAlertReason(label);
      playLoudSiren(0);

      if (!shouldTriggerVolumeTamper(lastVolumeTamperTsRef.current, now)) {
        return;
      }
      lastVolumeTamperTsRef.current = now;
      setVolumeTamperCount((prev) => prev + 1);

      if (activeExam) {
        violationHistoryRef.current = recordStudentViolation({
          examId: activeExam.id,
          namaSiswa,
          kelas,
          strikeNumber: tabViolationsRef.current,
          reason: `Volume Dikecilkan/Disenyapkan: ${label}`,
        });
      }

      onProctorWarningRef.current?.(
        `ALARM VOLUME: ${label}. Sistem memaksa volume kembali ke 100%!`,
        'violation'
      );
      setSecurityBanner(
        `ALARM VOLUME AKTIF: ${label}! Sistem telah memaksa suara ke 100% — pastikan penggeser fisik perangkat tetap MAKSIMAL.`
      );
    };

    const handleExamVolumeKey = (e: KeyboardEvent) => {
      const kind = classifyVolumeKeyboardEvent(e);
      if (kind === 'volume_mute') {
        e.preventDefault();
        triggerVolumeTamperAlarm('hardware_mute_key');
      } else if (kind === 'volume_down') {
        e.preventDefault();
        triggerVolumeTamperAlarm('hardware_volume_down_key');
      }
    };

    const checkMediaAudioState = (ev?: Event) => {
      if (submittedRef.current) return;
      if (ev?.target instanceof HTMLElement && ev.target.dataset?.cameraPreview === 'true') {
        return;
      }

      const now = Date.now();
      const out = getAlarmAudioOutputStatus();
      let res = detectMediaVolumeTamper({
        muted: out.muted,
        volume: out.volume,
        audioContextState: out.contextState,
        isTabVisible: document.visibilityState === 'visible',
        isAlarmSuppressedCooldown: now < suppressVolumeChecksUntilRef.current,
      });

      if (!res.tampered && now >= suppressVolumeChecksUntilRef.current) {
        const mediaEls = document.querySelectorAll<HTMLMediaElement>('audio, video');
        for (const el of mediaEls) {
          if (el.dataset?.cameraPreview === 'true') continue;
          if (el.muted) {
            res = { tampered: true, kind: 'audio_element_muted', message: null };
            break;
          }
          if (typeof el.volume === 'number' && el.volume < 0.99) {
            res = { tampered: true, kind: 'audio_element_lowered', message: null };
            break;
          }
        }
      }

      // Immediately force every eligible audio/video element back to 100% unmuted
      forceAllDocumentMediaMaxVolume();
      setAudioSystemTakenOver(true);
      setAudioSessionMode(out.audioSessionMode);

      if (res.tampered && res.kind) {
        triggerVolumeTamperAlarm(res.kind);
      }
    };

    document.addEventListener('volumechange', checkMediaAudioState, true);
    window.addEventListener('keydown', handleExamVolumeKey);
    window.addEventListener('keyup', handleExamVolumeKey);
    const watchdogId = window.setInterval(() => checkMediaAudioState(), 120);

    return () => {
      window.clearInterval(watchdogId);
      document.removeEventListener('volumechange', checkMediaAudioState, true);
      window.removeEventListener('keydown', handleExamVolumeKey);
      window.removeEventListener('keyup', handleExamVolumeKey);
    };
  }, [stage, activeExam, namaSiswa, kelas]);

  // Continuous Camera/Mic Health + Audio Meter + Face/Eye Gaze Detection + Live Stream Sync
  useEffect(() => {
    if (stage !== 'exam' || !localStream || !activeExam || !sessionId) return;

    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let dataArr: Uint8Array<ArrayBuffer> | null = null;

    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        audioCtx = new Ctx();
        const src = audioCtx.createMediaStreamSource(localStream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        dataArr = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      }
    } catch {
      // Ignore audio analyser init errors
    }

    // Audio level meter loop (every 200ms)
    const audioMeterId = window.setInterval(() => {
      const videoTrack = localStream.getVideoTracks()[0];
      const audioTrack = localStream.getAudioTracks()[0];

      if (
        !videoTrack ||
        !audioTrack ||
        videoTrack.readyState !== 'live' ||
        audioTrack.readyState !== 'live' ||
        !videoTrack.enabled ||
        !audioTrack.enabled
      ) {
        setMediaLockedReason(
          'Kamera depan atau mikrofon terputus/dimatikan! Wajib aktifkan kembali untuk melanjutkan ujian.'
        );
      } else {
        setMediaLockedReason(null);
      }

      if (analyser && dataArr) {
        analyser.getByteFrequencyData(dataArr);
        let sum = 0;
        for (let i = 0; i < dataArr.length; i++) sum += dataArr[i];
        const avg = Math.min(100, Math.round((sum / dataArr.length / 128) * 100));
        audioLevelRef.current = avg;
        setAudioLevel(avg);
      }
    }, 200);

    // Instantiate FaceDetector once outside the polling loop to avoid GC churn
    const DetectorCtor = (
      window as unknown as {
        FaceDetector?: new () => { detect: (img: HTMLCanvasElement) => Promise<unknown[]> };
      }
    ).FaceDetector;
    let cachedDetector: { detect: (img: HTMLCanvasElement) => Promise<unknown[]> } | null = null;
    if (DetectorCtor) {
      try {
        cachedDetector = new DetectorCtor();
      } catch {
        cachedDetector = null;
      }
    }

    let isProctorTickRunning = false;
    let lastHeartbeatAtMs = Date.now();
    let lastSnapshotAtMs = Date.now();
    let lastTelemetrySignature = `${faceWarningsRef.current}|${tabViolationsRef.current}|${faceStatusRef.current}`;

    // Adaptive Live Camera Preview Snapshot + Camera/Face Presence Check + Live Stream Sync loop
    let lastFaceAlertAtMs = 0;
    const FACE_ALERT_COOLDOWN_MS = 15_000;
    const proctorLoopId = window.setInterval(async () => {
      if (submittedRef.current || isProctorTickRunning) return;
      isProctorTickRunning = true;
      try {
        const nowMs = Date.now();
        const videoEl = videoRef.current;
        const canvasEl = snapshotCanvasRef.current;
        let currentFaceStatus = 'Wajah Terdeteksi';
        let faceAlertMessage: string | null = null;
        let canvasReadyForSnapshot = false;

        if (videoEl && canvasEl && videoEl.readyState >= 2) {
          try {
            canvasEl.width = 128;
            canvasEl.height = 96;
            const ctx = canvasEl.getContext('2d');
            if (ctx) {
              ctx.drawImage(videoEl, 0, 0, 128, 96);
              canvasReadyForSnapshot = true;

              // Lightweight pixel luminance/variance check for covered/blocked camera
              const imgData = ctx.getImageData(16, 12, 96, 72).data;
              let sum = 0;
              let sumSq = 0;
              const pixels = imgData.length / 4;
              for (let i = 0; i < imgData.length; i += 4) {
                const luma = 0.299 * imgData[i] + 0.587 * imgData[i + 1] + 0.114 * imgData[i + 2];
                sum += luma;
                sumSq += luma * luma;
              }
              const mean = pixels > 0 ? sum / pixels : 0;
              const stdDev = pixels > 0 ? Math.sqrt(Math.max(0, sumSq / pixels - mean * mean)) : 0;
              if (mean < 12 && stdDev < 6) {
                currentFaceStatus = 'Kamera Tertutup';
                faceAlertMessage =
                  'Kamera depan tampak tertutup atau terlalu gelap. Pastikan wajah terlihat jelas.';
              } else if (cachedDetector) {
                try {
                  const faces = await cachedDetector.detect(canvasEl);
                  if (!faces || faces.length === 0) {
                    currentFaceStatus = 'Wajah Tidak Terlihat';
                    faceAlertMessage =
                      'Wajah tidak terdeteksi di kamera. Posisikan wajah di depan kamera.';
                  }
                } catch {
                  // Native FaceDetector unavailable/unsupported on this context
                }
              }
            }
          } catch {
            // Ignore canvas taint
          }
        }

        const prevFaceStatus = faceStatusRef.current;
        faceStatusRef.current = currentFaceStatus;
        setFaceStatus(currentFaceStatus);

        if (
          faceAlertMessage &&
          (currentFaceStatus !== prevFaceStatus ||
            nowMs - lastFaceAlertAtMs >= FACE_ALERT_COOLDOWN_MS)
        ) {
          lastFaceAlertAtMs = nowMs;
          faceWarningsRef.current += 1;
          setFaceWarnings(faceWarningsRef.current);
          onProctorWarningRef.current?.(faceAlertMessage, 'face');
        }

        const currentTelemetrySignature = `${faceWarningsRef.current}|${tabViolationsRef.current}|${currentFaceStatus}`;
        const hasPriorityChange =
          currentFaceStatus !== 'Wajah Terdeteksi' && currentFaceStatus !== prevFaceStatus;

        const decision = evaluateProctorHeartbeatDecision({
          nowMs,
          lastHeartbeatAtMs,
          lastSnapshotAtMs,
          lastTelemetrySignature,
          currentTelemetrySignature,
          hasPriorityChange,
          heartbeatIntervalMs: 25_000,
          snapshotIntervalMs: 45_000,
        });

        if (decision.shouldWriteDoc) {
          let snapshotPreview: string | undefined;
          if (decision.shouldIncludeSnapshot && canvasReadyForSnapshot && canvasEl) {
            try {
              snapshotPreview = canvasEl.toDataURL('image/jpeg', 0.34);
              lastSnapshotAtMs = nowMs;
            } catch {
              // Ignore canvas serialization error
            }
          }
          lastHeartbeatAtMs = nowMs;
          lastTelemetrySignature = currentTelemetrySignature;

          onUpsertLiveStream({
            sessionId,
            namaSiswa,
            noPeserta: noPeserta.trim() || undefined,
            kelas,
            mataPelajaran: activeExam.mataPelajaran,
            judulUjian: activeExam.judulUjian,
            examId: activeExam.id,
            status: 'aktif',
            audioLevel: audioLevelRef.current,
            pelanggaranTab: tabViolationsRef.current,
            peringatanWajah: faceWarningsRef.current,
            lastFaceStatus: currentFaceStatus,
            ...(snapshotPreview ? { snapshotPreview } : {}),
            updatedAt: nowMs,
          }).catch(() => {});
        }
      } finally {
        isProctorTickRunning = false;
      }
    }, 5000);

    return () => {
      window.clearInterval(audioMeterId);
      window.clearInterval(proctorLoopId);
      audioCtx?.close().catch(() => {});
    };
  }, [stage, localStream, activeExam, sessionId, namaSiswa, noPeserta, kelas, onUpsertLiveStream]);

  const acquireStudentMediaStream = useCallback(async (): Promise<MediaStream> => {
    // 1. Reuse already-live preview stream directly so mobile camera HAL never throws NotReadableError
    const existingPreview = previewStreamRef.current;
    if (existingPreview) {
      const hasLiveVideo = existingPreview
        .getVideoTracks()
        .some((t) => t.readyState === 'live');
      const hasLiveAudio = existingPreview
        .getAudioTracks()
        .some((t) => t.readyState === 'live');
      if (hasLiveVideo && hasLiveAudio) {
        previewStreamRef.current = null;
        if (previewVideoRef.current) previewVideoRef.current.srcObject = null;
        setPreviewActive(false);
        setPreviewAudioLevel(0);
        return existingPreview;
      }
      stopPreviewHardware();
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Peramban tidak mendukung akses kamera dan mikrofon.');
    }

    const constraintsLadder: MediaStreamConstraints[] = [
      { video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 240 } }, audio: true },
      { video: { facingMode: 'user' }, audio: true },
      { video: true, audio: true },
    ];

    let lastErr: unknown = null;
    for (const constraints of constraintsLadder) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        lastErr = err;
        const errName = (err as { name?: string })?.name || '';
        if (errName === 'NotAllowedError' || errName === 'SecurityError') {
          throw err;
        }
        if (errName === 'NotReadableError' || errName === 'AbortError') {
          await new Promise((r) => window.setTimeout(r, 250));
          try {
            return await navigator.mediaDevices.getUserMedia(constraints);
          } catch (retryErr) {
            lastErr = retryErr;
          }
        }
      }
    }
    throw lastErr || new Error('Gagal membuka kamera dan mikrofon.');
  }, [stopPreviewHardware]);

  const handleStartExam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (startingExam) return;
    setLobbyError(null);

    if (!namaSiswa.trim()) {
      setLobbyError('Masukkan Nama Lengkap Siswa terlebih dahulu.');
      return;
    }
    if (!kelas) {
      setLobbyError('Pilih Kelas Anda terlebih dahulu.');
      return;
    }
    const targetExam = availableExams.find((ex) => ex.id === selectedExamId);
    if (!targetExam) {
      setLobbyError('Tidak ada jadwal ujian aktif yang dipilih.');
      return;
    }
    if (tokenInput.trim().toUpperCase() !== targetExam.token.toUpperCase()) {
      setLobbyError('Token ujian tidak valid! Periksa kembali token dari guru pengawas.');
      return;
    }

    const audioOut = getAlarmAudioOutputStatus();
    const volumeReadiness = evaluatePreExamVolumeReadiness({
      audioEngineReady: volumeAudioReady,
      testTonePlayed: volumeTestPlayed,
      userConfirmedMax: volumeMaxConfirmed,
      appVolumeLevel: audioOut.volume,
      appMuted: audioOut.muted,
    });
    if (!volumeReadiness.ready && volumeReadiness.reason) {
      setLobbyError(volumeReadiness.reason);
      return;
    }

    setStartingExam(true);
    try {
      // On-demand chunk hydration if background snapshot hasn't loaded questions yet under burst
      let loadedQuestions = targetExam.questionsSnapshot;
      if (loadedQuestions.length === 0 && onEnsureExamQuestions) {
        loadedQuestions = await onEnsureExamQuestions(targetExam.id).catch(() => []);
      }
      if (!loadedQuestions || loadedQuestions.length === 0) {
        setLobbyError(
          'Paket soal pada jadwal ujian ini sedang dimuat atau masih kosong. Pastikan koneksi stabil lalu klik Mulai Ujian lagi.'
        );
        return;
      }

      // Unlock audio non-blockingly inside click gesture
      void withTimeout(unlockAlarmAudio(), 700, 'Timeout unlock audio').catch(() => false);

      let stream: MediaStream;
      try {
        stream = await acquireStudentMediaStream();
      } catch (mediaErr) {
        const errName = (mediaErr as { name?: string })?.name || '';
        if (errName === 'NotReadableError') {
          setLobbyError(
            'Kamera atau mikrofon sedang dipakai aplikasi lain. Tutup aplikasi kamera lain lalu klik Mulai Ujian Sekarang.'
          );
        } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          setLobbyError(
            'Kamera depan atau mikrofon tidak ditemukan pada perangkat ini.'
          );
        } else {
          setLobbyError(
            'Akses KAMERA DEPAN dan MIKROFON wajib diizinkan untuk mengikuti ujian CBT ini.'
          );
        }
        return;
      }

      localStreamRef.current = stream;
      setLocalStream(stream);

      const newSessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setSessionId(newSessionId);

      // Restore interrupted exam draft if same student & same exam still has remaining time
      let rawDraft: string | null = null;
      try {
        rawDraft = window.localStorage.getItem(STUDENT_EXAM_DRAFT_LS_KEY);
      } catch {
        rawDraft = null;
      }
      const restoredDraft = parseValidStudentExamDraft(rawDraft, {
        examId: targetExam.id,
        namaSiswa,
        kelas,
      });

      let qs: Question[];
      if (restoredDraft && restoredDraft.questionOrderIds.length > 0) {
        const qById = new Map(loadedQuestions.map((q) => [q.id, q]));
        const ordered = restoredDraft.questionOrderIds
          .map((id) => qById.get(id))
          .filter((q): q is Question => Boolean(q));
        const remaining = loadedQuestions.filter(
          (q) => !restoredDraft.questionOrderIds.includes(q.id)
        );
        qs = [...ordered, ...remaining];
      } else {
        qs = targetExam.acakSoal ? shuffleFisherYates(loadedQuestions) : [...loadedQuestions];
      }

      pendingResultIdRef.current =
        restoredDraft?.pendingResultId ||
        `res_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      const restoredViolations = restoredDraft
        ? loadStudentSessionViolations(targetExam.id, namaSiswa, kelas)
        : [];
      if (!restoredDraft) {
        clearStudentSessionViolations(targetExam.id, namaSiswa, kelas);
      }

      submittedRef.current = false;
      tabViolationsRef.current = restoredDraft?.tabViolations ?? 0;
      faceWarningsRef.current = restoredDraft?.faceWarnings ?? 0;
      faceStatusRef.current = 'Wajah Terdeteksi';
      warned15Ref.current = false;
      warned5Ref.current = false;
      exitStartedAtRef.current = null;
      lastExitViolationTsRef.current = 0;
      wasFullscreenRef.current = false;
      violationHistoryRef.current = restoredViolations;

      const resolvedExam: ExamSchedule = {
        ...targetExam,
        questionsSnapshot: loadedQuestions,
      };
      setActiveExam(resolvedExam);
      setExamQuestions(qs);
      setCurrentIdx(0);
      setAnswersMap(restoredDraft ? restoredDraft.answersMap : {});
      setDoubtfulMap(restoredDraft ? restoredDraft.doubtfulMap : {});
      setTabViolations(restoredDraft?.tabViolations ?? 0);
      setFaceWarnings(restoredDraft?.faceWarnings ?? 0);
      setFaceStatus('Wajah Terdeteksi');
      setExitGraceSecondsLeft(null);
      setExitGraceReturned(false);
      setLastExitSource('');
      setSecurityBanner(null);
      setSubmitError(null);
      setBackupSavedFile(null);
      setMediaLockedReason(null);
      setVolumeAlertReason(null);
      setVolumeTamperCount(0);
      lastVolumeTamperTsRef.current = 0;
      suppressVolumeChecksUntilRef.current = Date.now() + 1500;
      void forceTakeOverStudentAudioSystem({ playChime: false })
        .then((res) => {
          setAudioSystemTakenOver(res.takenOver);
          setAudioSessionMode(res.audioSessionMode);
        })
        .catch(() => false);

      const initialDurationSeconds = Math.max(60, targetExam.durasiMenit * 60);
      const nextDeadline =
        restoredDraft && restoredDraft.deadlineMs > Date.now() + 5000
          ? restoredDraft.deadlineMs
          : Date.now() + initialDurationSeconds * 1000;
      examDeadlineMsRef.current = nextDeadline;
      setRemainingSeconds(Math.max(1, Math.ceil((nextDeadline - Date.now()) / 1000)));

      if (restoredDraft) {
        setTimerToast('Jawaban sebelumnya berhasil dipulihkan otomatis dari penyimpanan perangkat.');
        if (timerToastTimerRef.current !== null) window.clearTimeout(timerToastTimerRef.current);
        timerToastTimerRef.current = window.setTimeout(() => {
          timerToastTimerRef.current = null;
          setTimerToast(null);
        }, 5000);
      }

      setStage('exam');
      onExamActiveChange(true);

      // Fire initial proctoring heartbeat, beep, and fullscreen non-blockingly so 100+ concurrent logins never stall
      void onUpsertLiveStream({
        sessionId: newSessionId,
        namaSiswa: namaSiswa.trim(),
        noPeserta: noPeserta.trim() || undefined,
        kelas,
        mataPelajaran: targetExam.mataPelajaran,
        judulUjian: targetExam.judulUjian,
        examId: targetExam.id,
        status: 'aktif',
        audioLevel: 0,
        pelanggaranTab: tabViolationsRef.current,
        peringatanWajah: faceWarningsRef.current,
        lastFaceStatus: 'Wajah Terdeteksi',
        updatedAt: Date.now(),
      }).catch(() => {});

      try {
        playWarningBeep();
      } catch {
        // Ignore audio errors
      }
      document.documentElement.requestFullscreen?.().catch(() => {});
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Gagal memulai sesi ujian.';
      setLobbyError(`${msg} Silakan coba klik Mulai Ujian Sekarang kembali.`);
    } finally {
      setStartingExam(false);
    }
  };

  const handleTestLobbyVolume = useCallback(async () => {
    if (volumeTesting) return;
    setVolumeTesting(true);
    setLobbyError(null);
    suppressVolumeChecksUntilRef.current = Date.now() + 1400;
    try {
      const res = await forceTakeOverStudentAudioSystem({ playChime: true });
      const ok = !res.muted && res.volume >= 0.99 && res.played;
      setAudioSystemTakenOver(res.takenOver);
      setAudioSessionMode(res.audioSessionMode);
      setVolumeAudioReady(ok);
      setVolumeTestPlayed(true);
      if (ok) {
        setVolumeTestNotice(
          'Sistem berhasil mengambil alih & memaksa audio aplikasi ke 100%! Pastikan penggeser fisik HP/Laptop di posisi maksimal, lalu centang konfirmasi di bawah.'
        );
      } else {
        setVolumeMaxConfirmed(false);
        setVolumeTestNotice(
          'Audio peramban masih disenyapkan/terblokir. Nyalakan suara browser/tab 100%, lalu klik Ambil Alih & Paksa Volume 100% lagi.'
        );
      }
    } finally {
      setVolumeTesting(false);
    }
  }, [volumeTesting]);

  const handleReactivateMedia = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 320, height: 240 },
        audio: true,
      });
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = stream;
      setLocalStream(stream);
      setMediaLockedReason(null);
    } catch {
      setMediaLockedReason('Izin kamera dan mikrofon masih ditolak. Mohon aktifkan di pengaturan browser.');
    }
  };

  const handleDownloadCurrentDraftBackup = useCallback(() => {
    if (!activeExam) return;
    const examOrdered: ExamSchedule = {
      ...activeExam,
      questionsSnapshot: examQuestions,
    };
    const draftPayload = buildExamResultPayload({
      id: pendingResultIdRef.current ?? undefined,
      exam: examOrdered,
      namaSiswa,
      noPeserta: noPeserta.trim() || undefined,
      kelas,
      answersMap,
      doubtfulMap,
      status: 'Selesai',
      pelanggaranTab: tabViolationsRef.current,
      peringatanWajah: faceWarningsRef.current,
      alasanSubmit: 'Cadangan Jawaban & Nilai Siswa (Sebelum/Saat Pengiriman)',
      violationHistory: violationHistoryRef.current,
    });
    const savedName = downloadStudentAnswerAndScoreBackup(draftPayload, examOrdered);
    setBackupSavedFile(savedName);
  }, [activeExam, examQuestions, namaSiswa, noPeserta, kelas, answersMap, doubtfulMap]);

  const setAnswerForQuestion = (q: Question, value: string) => {
    setAnswersMap((prev) => {
      if (q.tipe === 'PG_KOMPLEKS') {
        const current = prev[q.id] || [];
        const next = current.includes(value)
          ? current.filter((v) => v !== value)
          : [...current, value];
        return { ...prev, [q.id]: next };
      }
      return { ...prev, [q.id]: [value] };
    });
  };

  const persistentAudioElement = (
    <audio
      ref={alarmAudioRef}
      src={alarmAudioSrc}
      loop
      playsInline
      preload="auto"
      className="hidden"
      data-testid="persistent-alarm-audio"
      aria-label="Alarm Keamanan Ujian"
    />
  );

  const selectedExamPreview = useMemo(
    () => availableExams.find((e) => e.id === selectedExamId) || null,
    [availableExams, selectedExamId]
  );

  const filteredScheduleList = useMemo(() => {
    const q = scheduleSearch.trim().toLowerCase();
    if (!q) return availableExams;
    return availableExams.filter(
      (ex) =>
        ex.mataPelajaran.toLowerCase().includes(q) ||
        ex.judulUjian.toLowerCase().includes(q)
    );
  }, [availableExams, scheduleSearch]);

  // Keyboard navigation in Active Exam (ArrowLeft / ArrowRight outside input/textarea)
  useEffect(() => {
    if (stage !== 'exam' || examQuestions.length === 0) return;
    const handleKeyNav = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowLeft') {
        setCurrentIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        setCurrentIdx((i) => Math.min(examQuestions.length - 1, i + 1));
      }
    };
    window.addEventListener('keydown', handleKeyNav);
    return () => window.removeEventListener('keydown', handleKeyNav);
  }, [stage, examQuestions.length]);

  // --- STAGE 1: STUDENT LOBBY ---
  if (stage === 'lobby') {
    const isNameReady = namaSiswa.trim().length > 0;
    const isExamReady = Boolean(selectedExamPreview);
    const isTokenReady = tokenInput.trim().length >= 4;
    const isVolumeMaxReady = volumeAudioReady && volumeTestPlayed && volumeMaxConfirmed;
    const liveAudioStatus = getAlarmAudioOutputStatus();
    const audioTakeoverSummary = getAudioTakeoverStatusSummary({
      takenOver: audioSystemTakenOver || liveAudioStatus.takenOver,
      volume: liveAudioStatus.volume,
      muted: liveAudioStatus.muted,
      audioSessionMode: audioSessionMode || liveAudioStatus.audioSessionMode,
      contextState: liveAudioStatus.contextState,
    });
    const completedSteps = [isNameReady, isExamReady, isTokenReady, isVolumeMaxReady].filter(
      Boolean
    ).length;

    return (
      <>
        {persistentAudioElement}
        <main className="mx-auto max-w-7xl px-3.5 sm:px-6 py-4 sm:py-8 panel-enter">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-5 lg:gap-6 items-stretch">
            {/* Left: Login Ujian Form + Interactive Readiness Tracker */}
            <div className="md:col-span-7 surface-card rounded-3xl p-5 sm:p-7 lg:p-8 flex flex-col justify-between">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <span className="font-semibold text-slate-600">
                    Portal Peserta Ujian &middot; MTs Nurul Hijrah
                  </span>
                  <span
                    className={`font-semibold ${
                      cloudConnected ? 'text-emerald-800' : 'text-amber-800'
                    }`}
                  >
                    {cloudConnected ? 'Tersinkron Cloud Real-Time' : 'Mode Penyimpanan Lokal'}
                  </span>
                </div>

                <h1 className="mt-2 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
                  Masuk Ruang Ujian CBT
                </h1>
                <p className="mt-1.5 text-sm text-slate-600">
                  Lengkapi identitas peserta, pilih jadwal ujian yang dibuka pengawas, masukkan token, dan pastikan volume perangkat maksimal (100%).
                </p>

                {/* Interactive 4-Step Readiness Progress Bar */}
                <div className="glass-subtle mt-5 rounded-2xl p-3.5">
                  <div className="flex items-center justify-between text-xs mb-2.5">
                    <span className="font-semibold text-slate-700">Kesiapan Masuk Ruang Ujian</span>
                    <span className="font-mono-tabular font-bold text-emerald-800">
                      {completedSteps}/4 langkah siap
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 sm:gap-2 text-[11px] sm:text-xs">
                    <div
                      className={`flex items-center gap-1.5 sm:gap-2 rounded-xl border px-2 sm:px-2.5 py-1.5 sm:py-2 transition-colors duration-200 ${
                        isNameReady
                          ? 'border-emerald-400/60 bg-white/75 text-emerald-900 font-semibold shadow-xs'
                          : 'border-white/50 bg-white/30 text-slate-600'
                      }`}
                    >
                      <span
                        className={`flex h-4 w-4 sm:h-5 sm:w-5 shrink-0 items-center justify-center rounded-md sm:rounded-lg font-mono-tabular text-[10px] sm:text-[11px] font-bold transition-colors ${
                          isNameReady ? 'bg-emerald-700 text-white' : 'bg-white/70 text-slate-600'
                        }`}
                      >
                        {isNameReady ? <Check className="h-3 w-3" /> : '1'}
                      </span>
                      <span className="whitespace-nowrap">Identitas</span>
                    </div>
                    <div
                      className={`flex items-center gap-1.5 sm:gap-2 rounded-xl border px-2 sm:px-2.5 py-1.5 sm:py-2 transition-colors duration-200 ${
                        isExamReady
                          ? 'border-emerald-400/60 bg-white/75 text-emerald-900 font-semibold shadow-xs'
                          : 'border-white/50 bg-white/30 text-slate-600'
                      }`}
                    >
                      <span
                        className={`flex h-4 w-4 sm:h-5 sm:w-5 shrink-0 items-center justify-center rounded-md sm:rounded-lg font-mono-tabular text-[10px] sm:text-[11px] font-bold transition-colors ${
                          isExamReady ? 'bg-emerald-700 text-white' : 'bg-white/70 text-slate-600'
                        }`}
                      >
                        {isExamReady ? <Check className="h-3 w-3" /> : '2'}
                      </span>
                      <span className="whitespace-nowrap">Jadwal</span>
                    </div>
                    <div
                      className={`flex items-center gap-1.5 sm:gap-2 rounded-xl border px-2 sm:px-2.5 py-1.5 sm:py-2 transition-colors duration-200 ${
                        isTokenReady
                          ? 'border-emerald-400/60 bg-white/75 text-emerald-900 font-semibold shadow-xs'
                          : 'border-white/50 bg-white/30 text-slate-600'
                      }`}
                    >
                      <span
                        className={`flex h-4 w-4 sm:h-5 sm:w-5 shrink-0 items-center justify-center rounded-md sm:rounded-lg font-mono-tabular text-[10px] sm:text-[11px] font-bold transition-colors ${
                          isTokenReady ? 'bg-emerald-700 text-white' : 'bg-white/70 text-slate-600'
                        }`}
                      >
                        {isTokenReady ? <Check className="h-3 w-3" /> : '3'}
                      </span>
                      <span className="whitespace-nowrap">Token</span>
                    </div>
                    <div
                      className={`flex items-center gap-1.5 sm:gap-2 rounded-xl border px-2 sm:px-2.5 py-1.5 sm:py-2 transition-colors duration-200 ${
                        isVolumeMaxReady
                          ? 'border-emerald-400/60 bg-white/75 text-emerald-900 font-semibold shadow-xs'
                          : 'border-amber-400/55 bg-amber-50/55 text-amber-950 font-medium'
                      }`}
                    >
                      <span
                        className={`flex h-4 w-4 sm:h-5 sm:w-5 shrink-0 items-center justify-center rounded-md sm:rounded-lg font-mono-tabular text-[10px] sm:text-[11px] font-bold transition-colors ${
                          isVolumeMaxReady
                            ? 'bg-emerald-700 text-white'
                            : 'bg-amber-600 text-white'
                        }`}
                      >
                        {isVolumeMaxReady ? <Check className="h-3 w-3" /> : '4'}
                      </span>
                      <span className="whitespace-nowrap">Volume 100%</span>
                    </div>
                  </div>
                </div>

                <form onSubmit={handleStartExam} className="mt-5 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="sm:col-span-2">
                      <label htmlFor="student-name" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Nama Lengkap Siswa
                      </label>
                      <input
                        id="student-name"
                        type="text"
                        value={namaSiswa}
                        onChange={(e) => setNamaSiswa(e.target.value)}
                        placeholder="Ketik nama lengkap sesuai daftar hadir..."
                        className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm text-slate-900"
                      />
                    </div>
                    <div>
                      <label htmlFor="student-number" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        No. Peserta Ujian
                      </label>
                      <input
                        id="student-number"
                        type="text"
                        value={noPeserta}
                        onChange={(e) => setNoPeserta(e.target.value)}
                        placeholder="Opsional (mis. 01-0024)"
                        className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono-tabular text-slate-900 placeholder:font-sans"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label htmlFor="student-class" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Kelas
                      </label>
                      <select
                        id="student-class"
                        value={kelas}
                        onChange={(e) => setKelas(e.target.value)}
                        className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm text-slate-900"
                      >
                        {classes.length === 0 && <option value="">Belum ada kelas</option>}
                        {classes.map((c) => (
                          <option key={c.id} value={c.nama}>
                            {c.nama}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="student-token" className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Token Ujian
                      </label>
                      <input
                        ref={tokenInputRef}
                        id="student-token"
                        type="text"
                        value={tokenInput}
                        onChange={(e) => setTokenInput(e.target.value.toUpperCase())}
                        placeholder="Ketik kode token"
                        className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono-tabular font-bold uppercase tracking-widest text-slate-900 placeholder:font-sans placeholder:font-normal placeholder:normal-case placeholder:tracking-normal"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="student-exam" className="block text-xs font-semibold text-slate-700 mb-1.5">
                      Jadwal Ujian &amp; Mata Pelajaran Aktif
                    </label>
                    <select
                      id="student-exam"
                      value={selectedExamId}
                      onChange={(e) => setSelectedExamId(e.target.value)}
                      className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm text-slate-900"
                    >
                      {availableExams.length === 0 ? (
                        <option value="">-- Belum ada jadwal ujian aktif untuk kelas ini --</option>
                      ) : (
                        availableExams.map((ex) => (
                          <option key={ex.id} value={ex.id}>
                            {ex.mataPelajaran} — {ex.judulUjian} ({ex.questionsSnapshot.length} soal · {ex.durasiMenit} menit)
                          </option>
                        ))
                      )}
                    </select>
                  </div>

                  {selectedExamPreview && (
                    <div className="glass-subtle rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold text-emerald-800">
                          {selectedExamPreview.mataPelajaran}
                        </p>
                        <p className="font-display text-sm font-bold text-slate-900 truncate">
                          {selectedExamPreview.judulUjian}
                        </p>
                      </div>
                      <span className="font-mono-tabular text-xs font-bold text-slate-800 shrink-0">
                        {selectedExamPreview.questionsSnapshot.length} soal &middot;{' '}
                        {selectedExamPreview.durasiMenit} menit
                      </span>
                    </div>
                  )}

                  {/* Mandatory Audio System Takeover & Max-Volume Pre-Exam Gate */}
                  <div
                    data-testid="lobby-volume-gate"
                    className={`rounded-2xl border p-4 space-y-3 transition-colors ${
                      isVolumeMaxReady
                        ? 'border-emerald-400/70 bg-emerald-500/10'
                        : 'border-amber-400/70 bg-amber-500/10'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0 sm:flex-1">
                        <span
                          className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                            isVolumeMaxReady
                              ? 'border-emerald-400/60 bg-emerald-700 text-white'
                              : 'border-amber-400/60 bg-amber-600 text-white'
                          }`}
                        >
                          <Volume2 className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <h2 className="font-display text-xs sm:text-sm font-bold text-slate-900">
                            Pengambilalihan Sistem Audio &amp; Kunci Volume 100%
                          </h2>
                          <p className="mt-0.5 text-[11px] leading-relaxed text-slate-700">
                            Sistem otomatis mengambil alih saluran suara peramban dan mengunci volume ujian pada posisi <strong>100% (Maksimal)</strong>. Jika volume diturunkan atau disenyapkan saat ujian, sistem langsung memaksa suara kembali ke 100% &amp; membunyikan alarm keras.
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        data-testid="lobby-test-volume-btn"
                        disabled={volumeTesting}
                        onClick={handleTestLobbyVolume}
                        className="btn-press min-h-[42px] w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/15 bg-white/90 px-3.5 py-2 text-xs font-bold text-slate-900 shadow-xs hover:bg-white disabled:opacity-60 whitespace-nowrap shrink-0"
                      >
                        <Volume2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
                        <span>
                          {volumeTesting ? 'Mengambil Alih Audio...' : 'Ambil Alih & Paksa Volume 100%'}
                        </span>
                      </button>
                    </div>

                    <p
                      data-testid="lobby-audio-takeover-status"
                      className={`text-[11px] font-semibold ${
                        audioTakeoverSummary.enforced100 ? 'text-emerald-900' : 'text-amber-900'
                      }`}
                    >
                      {audioTakeoverSummary.label}
                    </p>

                    {volumeTestNotice && (
                      <p
                        className={`text-[11px] font-medium leading-relaxed ${
                          volumeAudioReady && volumeTestPlayed ? 'text-emerald-900' : 'text-red-800'
                        }`}
                      >
                        {volumeTestNotice}
                      </p>
                    )}

                    <label className="flex items-start gap-2.5 cursor-pointer select-none rounded-xl border border-white/65 bg-white/55 px-3 py-2.5 text-xs text-slate-800 hover:bg-white/80">
                      <input
                        type="checkbox"
                        data-testid="lobby-confirm-volume-checkbox"
                        checked={volumeMaxConfirmed}
                        disabled={!volumeTestPlayed || !volumeAudioReady}
                        onChange={(e) => {
                          setVolumeMaxConfirmed(e.target.checked);
                          if (e.target.checked) {
                            setLobbyError(null);
                            setVolumeTestNotice(
                              'Pengambilalihan audio & volume maksimal (100%) aktif — Anda siap masuk ruang ujian.'
                            );
                          }
                        }}
                        className="mt-0.5 h-4 w-4 rounded border-slate-400 text-emerald-700 accent-emerald-700 disabled:opacity-50"
                      />
                      <span className="leading-snug font-medium">
                        Saya mengizinkan sistem mengunci audio aplikasi ke 100% dan telah menaikkan penggeser volume fisik HP/Laptop ke <strong>MAKSIMAL (100%)</strong>.
                      </span>
                    </label>
                  </div>

                  {lobbyError && (
                    <div className="rounded-xl border border-red-300/70 bg-red-500/15 backdrop-blur-xs px-3.5 py-2.5 text-xs font-medium text-red-900">
                      {lobbyError}
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-3 pt-1">
                    <button
                      type="submit"
                      disabled={startingExam || availableExams.length === 0}
                      className="btn-press min-h-[46px] flex-1 sm:min-w-[220px] flex items-center justify-center gap-2 rounded-xl bg-emerald-700 px-5 py-3 text-sm font-bold text-white shadow-[0_10px_24px_-10px_rgba(4,120,87,0.6)] hover:bg-emerald-800 disabled:opacity-50 whitespace-nowrap"
                    >
                      <Camera className="h-4 w-4 shrink-0" />
                      <span>
                        {startingExam
                          ? 'Mengaktifkan Kamera & Mikrofon...'
                          : 'Mulai Ujian Sekarang'}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={previewChecking}
                      onClick={handleToggleHardwarePreview}
                      className={`btn-press min-h-[46px] inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3 text-xs font-semibold whitespace-nowrap backdrop-blur-md ${
                        previewActive
                          ? 'border-red-300/70 bg-red-500/15 text-red-800 hover:bg-red-500/25'
                          : 'border-white/70 bg-white/55 text-slate-800 hover:bg-white/80'
                      }`}
                    >
                      {previewActive ? <VideoOff className="h-4 w-4" /> : <Video className="h-4 w-4 text-emerald-700" />}
                      <span>
                        {previewChecking
                          ? 'Memeriksa...'
                          : previewActive
                            ? 'Tutup Tes Kamera'
                            : 'Tes Kamera & Mic'}
                      </span>
                    </button>
                  </div>

                  {/* Interactive Pre-Exam Camera & Microphone Check */}
                  {(previewActive || previewError) && (
                    <div className="glass-subtle rounded-2xl p-3.5 panel-enter">
                      {previewError ? (
                        <div className="flex items-start justify-between gap-3 text-xs text-amber-900">
                          <div className="flex items-start gap-2">
                            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
                            <span>{previewError}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPreviewError(null)}
                            aria-label="Tutup pesan perangkat"
                            className="btn-press rounded-lg p-1 text-slate-500 hover:bg-white/60 hover:text-slate-800"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-4">
                          <video
                            ref={previewVideoRef}
                            data-camera-preview="true"
                            autoPlay
                            playsInline
                            muted
                            className="h-20 w-28 rounded-xl border border-white/60 bg-slate-950 object-cover shrink-0 shadow-xs"
                          />
                          <div className="flex-1 min-w-0 space-y-2 text-xs">
                            <p className="font-semibold text-emerald-900">
                              Kamera dan mikrofon siap digunakan untuk ujian
                            </p>
                            <div>
                              <div className="flex justify-between text-[11px] text-slate-600 mb-1">
                                <span>Tes level suara mikrofon</span>
                                <span className="font-mono-tabular">{previewAudioLevel}%</span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/60">
                                <div
                                  className="h-full w-full origin-left bg-emerald-600 transition-transform duration-150"
                                  style={{ transform: `scaleX(${Math.max(0.04, previewAudioLevel / 100)})` }}
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </form>
              </div>
            </div>

            {/* Right: Interactive Schedule Quick-Pick, Security Rules & PWA Card */}
            <div className="md:col-span-5 flex flex-col gap-5">
              {/* Clickable Quick Exam Switcher for Selected Class */}
              <div className="surface-card rounded-3xl p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-display text-sm font-bold text-slate-900 flex items-center gap-2">
                    <BookOpen className="h-4 w-4 text-emerald-700 shrink-0" />
                    <span>Jadwal Terbuka ({kelas || 'Semua'})</span>
                  </h2>
                  <span className="font-mono-tabular text-xs font-semibold text-slate-600">
                    {availableExams.length} aktif
                  </span>
                </div>

                {availableExams.length > 2 && (
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={scheduleSearch}
                      onChange={(e) => setScheduleSearch(e.target.value)}
                      placeholder="Cari mata pelajaran atau judul tes..."
                      className="glass-input w-full rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-900"
                    />
                  </div>
                )}

                {availableExams.length === 0 ? (
                  <p className="text-xs text-slate-600">
                    Belum ada jadwal ujian aktif untuk kelas {kelas}. Hubungi guru atau admin.
                  </p>
                ) : filteredScheduleList.length === 0 ? (
                  <p className="text-xs text-slate-600">
                    Tidak ada jadwal yang cocok dengan kata kunci &ldquo;{scheduleSearch}&rdquo;.
                  </p>
                ) : (
                  <div className="max-h-48 overflow-y-auto space-y-2 pr-0.5">
                    {filteredScheduleList.map((ex) => {
                      const isSelected = ex.id === selectedExamId;
                      return (
                        <button
                          key={ex.id}
                          type="button"
                          onClick={() => {
                            setSelectedExamId(ex.id);
                            tokenInputRef.current?.focus();
                          }}
                          className={`btn-press w-full rounded-2xl border px-3.5 py-2.5 text-left transition-colors ${
                            isSelected
                              ? 'border-emerald-500/60 bg-emerald-500/15 shadow-xs'
                              : 'border-white/60 bg-white/40 hover:bg-white/70'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-slate-900 truncate">
                              {ex.mataPelajaran}
                            </span>
                            <span className="font-mono-tabular text-[11px] font-semibold text-emerald-800 shrink-0">
                              {ex.durasiMenit} mnt
                            </span>
                          </div>
                          <p className="truncate text-[11px] text-slate-600 mt-0.5">
                            {ex.judulUjian} &middot; {ex.questionsSnapshot.length} soal
                          </p>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Tata Tertib Pengawasan Live CBT */}
              <div className="surface-card rounded-3xl p-5 space-y-3">
                <h2 className="font-display text-sm font-bold text-slate-900">
                  Tata Tertib Pengawasan Live CBT
                </h2>
                <ul className="space-y-2.5 text-xs text-slate-700 leading-relaxed">
                  <li className="flex items-start gap-2.5">
                    <Camera className="h-4 w-4 shrink-0 text-emerald-700 mt-0.5" />
                    <span>
                      Kamera depan &amp; mikrofon wajib menyala selama ujian untuk pengawasan langsung.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <Volume2 className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
                    <span>
                      Keluar aplikasi atau pindah tab memicu <strong>alarm keras</strong> serta hitung mundur <strong>30 detik</strong> untuk kembali.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <ShieldAlert className="h-4 w-4 shrink-0 text-red-600 mt-0.5" />
                    <span>
                      Batas keluar maksimal <strong>3x</strong>. Lebih dari 3x atau lewat 30 detik, jawaban dikirim otomatis sebagai <strong>Pelanggaran</strong>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <VolumeX className="h-4 w-4 shrink-0 text-red-600 mt-0.5" />
                    <span>
                      Volume perangkat wajib <strong>MAKSIMAL (100%)</strong>. Mensenyapkan atau mengecilkan volume saat ujian memicu <strong>alarm keras</strong> &amp; tercatat di pengawas.
                    </span>
                  </li>
                </ul>
              </div>

              {/* Mobile PWA Install Card (iOS Dark Glass) */}
              <div className="glass-dark flex-1 rounded-3xl p-5 text-white flex flex-col justify-between">
                <div>
                  <p className="text-[11px] font-semibold text-emerald-300">
                    Aplikasi Mobile Siswa
                  </p>
                  <h3 className="mt-1 font-display text-base font-bold">Scan QR Install di HP</h3>
                  <p className="mt-1.5 text-xs text-slate-200 leading-relaxed">
                    Pasang CBT MTs Nurul Hijrah ke layar utama Android atau iPhone untuk pengalaman ujian layar penuh.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenQRInstall}
                  className="btn-press mt-4 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600/95 border border-emerald-400/35 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-500 whitespace-nowrap"
                >
                  <QrCode className="h-4 w-4" />
                  <span>Tampilkan Kode QR Install</span>
                </button>
              </div>
            </div>
          </div>
        </main>
      </>
    );
  }

  // --- STAGE 3: SUBMITTED SUMMARY ---
  if (stage === 'submitted' && submittedSummary) {
    return (
      <>
        {persistentAudioElement}
        <main className="mx-auto max-w-xl px-4 py-12 panel-enter">
          <div className="surface-card rounded-3xl p-8 text-center">
            <div
              className={`mx-auto flex h-14 w-14 items-center justify-center rounded-2xl backdrop-blur-md ${
                submittedSummary.status === 'Selesai'
                  ? 'bg-emerald-500/15 text-emerald-800 border border-emerald-400/50'
                  : 'bg-red-500/15 text-red-700 border border-red-400/50'
              }`}
            >
              {submittedSummary.status === 'Selesai' ? (
                <CheckCircle2 className="h-8 w-8" />
              ) : (
                <ShieldAlert className="h-8 w-8" />
              )}
            </div>

            <h1 className="mt-4 font-display text-2xl font-bold text-slate-900">
              {submittedSummary.status === 'Selesai'
                ? 'Terima Kasih, Jawaban Berhasil Dikirim'
                : 'Ujian Dihentikan & Jawaban Terkirim'}
            </h1>
            <p className="mt-1.5 text-sm text-slate-600">{submittedSummary.alasanSubmit}</p>

            {submittedSummary.status === 'Pelanggaran' && persistentAlarmOnSummary && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-red-400/70 bg-red-500/15 backdrop-blur-md px-4 py-3 text-left">
                <div className="flex items-center gap-2 text-xs font-bold text-red-900">
                  <Volume2 className="h-4 w-4 shrink-0 text-red-600" />
                  <span>Alarm pelanggaran sedang berbunyi keras.</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    stopLoudSiren();
                    setPersistentAlarmOnSummary(false);
                  }}
                  className="btn-press rounded-xl bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700 whitespace-nowrap"
                >
                  Matikan Alarm
                </button>
              </div>
            )}

            <div className="glass-subtle mt-6 rounded-2xl p-4 text-left text-xs space-y-2.5">
              <div className="flex justify-between">
                <span className="text-slate-600">Nama Peserta</span>
                <span className="font-semibold text-slate-900">{submittedSummary.namaSiswa}</span>
              </div>
              {submittedSummary.noPeserta && (
                <div className="flex justify-between">
                  <span className="text-slate-600">No. Peserta Ujian</span>
                  <span className="font-mono-tabular font-semibold text-slate-900">
                    {submittedSummary.noPeserta}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-600">Kelas / Mapel</span>
                <span className="font-semibold text-slate-900">
                  {submittedSummary.kelas} &middot; {submittedSummary.mataPelajaran}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">Status Pengumpulan</span>
                <span
                  className={`font-bold ${
                    submittedSummary.status === 'Selesai' ? 'text-emerald-800' : 'text-red-700'
                  }`}
                >
                  {submittedSummary.status === 'Selesai' ? 'Selesai (Normal)' : 'Pelanggaran'}
                </span>
              </div>
              {(submittedSummary.peringatanWajah ?? 0) > 0 && (
                <div className="flex justify-between">
                  <span className="text-slate-600">Catatan Kamera / Wajah</span>
                  <span className="font-mono-tabular font-semibold text-amber-800">
                    {submittedSummary.peringatanWajah}x terdeteksi
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-600">Status Sinkronisasi</span>
                <span
                  data-testid="student-sync-receipt-status"
                  className={`font-bold ${
                    submittedSyncState === 'synced' ? 'text-emerald-800' : 'text-amber-800'
                  }`}
                >
                  {submittedSyncState === 'synced'
                    ? 'Tersinkron ke Pusat'
                    : 'Tersimpan Lokal · Menyinkronkan Otomatis...'}
                </span>
              </div>
              <div className="flex justify-between border-t border-white/50 pt-2.5">
                <span className="text-slate-600">Skor Objektif Sementara</span>
                <span className="font-mono-tabular text-base font-bold text-emerald-800">
                  {submittedSummary.skorPG}
                </span>
              </div>
            </div>

            <div className="mt-6 flex flex-wrap gap-2.5">
              <button
                type="button"
                data-testid="student-download-backup-btn"
                onClick={() => {
                  const saved = downloadStudentAnswerAndScoreBackup(
                    submittedSummary,
                    activeExam || undefined
                  );
                  setBackupSavedFile(saved);
                }}
                className="btn-press inline-flex flex-1 min-w-fit items-center justify-center gap-2 rounded-xl border border-emerald-500/50 bg-emerald-500/15 px-4 py-2.5 text-xs font-bold text-emerald-950 hover:bg-emerald-500/25 whitespace-nowrap"
              >
                <Download className="h-4 w-4 text-emerald-700 shrink-0" />
                <span>Simpan Hasil Jawaban &amp; Nilai</span>
              </button>
              <button
                type="button"
                onClick={() => printStudentExamReceipt(submittedSummary, activeExam || undefined)}
                className="btn-press inline-flex flex-1 min-w-fit items-center justify-center gap-2 rounded-xl border border-white/75 bg-white/75 px-4 py-2.5 text-xs font-bold text-slate-800 hover:bg-white whitespace-nowrap"
              >
                <Printer className="h-4 w-4 text-emerald-700 shrink-0" />
                <span>Cetak Bukti</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  stopLoudSiren();
                  releaseAudioSessionKeepalive();
                  setAudioSystemTakenOver(false);
                  setAudioSessionMode('standard');
                  setPersistentAlarmOnSummary(false);
                  setVolumeAlertReason(null);
                  setVolumeTestPlayed(false);
                  setVolumeMaxConfirmed(false);
                  setVolumeTestNotice(null);
                  setBackupSavedFile(null);
                  setStage('lobby');
                  setSubmittedSummary(null);
                  setTokenInput('');
                }}
                className="btn-press flex-1 min-w-fit rounded-xl bg-emerald-700 px-5 py-2.5 text-xs sm:text-sm font-semibold text-white hover:bg-emerald-800 whitespace-nowrap"
              >
                Kembali ke Beranda Ujian
              </button>
            </div>
            {backupSavedFile && (
              <p className="mt-2.5 text-[11px] font-semibold text-emerald-800">
                File cadangan tersimpan: {backupSavedFile}
              </p>
            )}
          </div>

          {/* Post-Exam Student Feedback Card */}
          {onSubmitFeedback && (
            <section
              aria-labelledby="student-feedback-heading"
              data-testid="student-feedback-section"
              className="surface-card mt-5 rounded-3xl p-6 sm:p-7 text-left"
            >
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-400/45 bg-emerald-500/15 text-emerald-800">
                  <MessageSquare className="h-5 w-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <h2
                    id="student-feedback-heading"
                    className="font-display text-base font-bold text-slate-900"
                  >
                    Penyampaian &amp; Pendapat untuk Guru dan Admin
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-600">
                    Sampaikan kesan, kendala soal, atau saran Anda setelah ujian. Masukan langsung tersinkron otomatis ke dashboard Guru dan Admin.
                  </p>
                </div>
              </div>

              {submittedFeedback && !isEditingFeedback ? (
                <div
                  data-testid="student-feedback-confirmation"
                  className="glass-subtle mt-4 rounded-2xl p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-emerald-800">
                      <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0" />
                      <span>
                        {feedbackSyncState === 'synced'
                          ? `Terkirim & tersinkron otomatis ke ${submittedFeedback.tujuan}`
                          : 'Tersimpan lokal · Menyinkronkan otomatis ke Guru & Admin...'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setFeedbackRating(submittedFeedback.rating);
                        setFeedbackCategory(submittedFeedback.kategori);
                        setFeedbackRecipient(submittedFeedback.tujuan);
                        setFeedbackMessage(submittedFeedback.pesan);
                        setIsEditingFeedback(true);
                      }}
                      className="btn-press inline-flex items-center gap-1 rounded-xl border border-white/75 bg-white/75 px-3 py-1 text-[11px] font-semibold text-slate-800 hover:bg-white whitespace-nowrap"
                    >
                      <Edit3 className="h-3 w-3 text-emerald-700" />
                      <span>Ubah Pendapat</span>
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600">
                    <span className="inline-flex items-center gap-1 font-semibold text-slate-800">
                      <Star className="h-3.5 w-3.5 text-amber-500 fill-amber-400" />
                      <span className="font-mono-tabular">{submittedFeedback.rating}/5</span>
                    </span>
                    <span aria-hidden="true">&middot;</span>
                    <span>{submittedFeedback.kategori}</span>
                    <span aria-hidden="true">&middot;</span>
                    <span>Tujuan: {submittedFeedback.tujuan}</span>
                  </div>

                  <p className="text-xs leading-relaxed text-slate-800 whitespace-pre-wrap break-words">
                    {submittedFeedback.pesan}
                  </p>
                </div>
              ) : (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (feedbackSubmitting) return;
                    const trimmed = feedbackMessage.trim();
                    if (!trimmed) {
                      setFeedbackError('Tuliskan penyampaian atau pendapat Anda terlebih dahulu.');
                      return;
                    }
                    setFeedbackError(null);
                    setFeedbackSubmitting(true);
                    try {
                      const res = await onSubmitFeedback({
                        id: submittedFeedback?.id,
                        examId: submittedSummary.examId,
                        resultId: submittedSummary.id,
                        namaSiswa: submittedSummary.namaSiswa,
                        noPeserta: submittedSummary.noPeserta,
                        kelas: submittedSummary.kelas,
                        mataPelajaran: submittedSummary.mataPelajaran,
                        judulUjian: submittedSummary.judulUjian,
                        rating: feedbackRating,
                        kategori: feedbackCategory,
                        tujuan: feedbackRecipient,
                        pesan: trimmed,
                      });
                      setSubmittedFeedback(res.feedback);
                      setFeedbackSyncState(
                        res.outcome.queued && !res.outcome.syncedToCloud ? 'queued' : 'synced'
                      );
                      setIsEditingFeedback(false);
                    } catch (err) {
                      setFeedbackError(
                        err instanceof Error && err.message
                          ? err.message
                          : 'Gagal mengirim pendapat. Silakan coba lagi.'
                      );
                    } finally {
                      setFeedbackSubmitting(false);
                    }
                  }}
                  className="mt-4 space-y-4"
                >
                  {/* Rating Stars */}
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-semibold text-slate-800">
                        Penilaian Pengalaman Ujian
                      </span>
                      <span className="text-xs font-semibold text-emerald-800">
                        {feedbackRating}/5 &middot; {RATING_LABELS[feedbackRating]}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5" role="group" aria-label="Rating ujian 1 sampai 5 bintang">
                      {[1, 2, 3, 4, 5].map((star) => {
                        const active = star <= feedbackRating;
                        return (
                          <button
                            key={star}
                            type="button"
                            data-testid={`feedback-star-${star}`}
                            onClick={() => setFeedbackRating(star)}
                            aria-label={`Beri rating ${star} bintang`}
                            aria-pressed={feedbackRating === star}
                            className={`btn-press min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl border transition-colors ${
                              active
                                ? 'border-amber-400/70 bg-amber-400/20 text-amber-600'
                                : 'border-white/75 bg-white/60 text-slate-400 hover:bg-white'
                            }`}
                          >
                            <Star className={`h-5 w-5 ${active ? 'fill-amber-400 text-amber-500' : ''}`} />
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Category & Recipient Row */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="student-feedback-category"
                        className="block text-xs font-semibold text-slate-800 mb-1"
                      >
                        Topik Penyampaian
                      </label>
                      <select
                        id="student-feedback-category"
                        value={feedbackCategory}
                        onChange={(e) => setFeedbackCategory(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium text-slate-900"
                      >
                        {FEEDBACK_CATEGORIES.map((cat) => (
                          <option key={cat} value={cat}>
                            {cat}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="student-feedback-recipient"
                        className="block text-xs font-semibold text-slate-800 mb-1"
                      >
                        Ditujukan Kepada
                      </label>
                      <select
                        id="student-feedback-recipient"
                        value={feedbackRecipient}
                        onChange={(e) =>
                          setFeedbackRecipient(e.target.value as StudentFeedbackRecipient)
                        }
                        className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium text-slate-900"
                      >
                        {FEEDBACK_RECIPIENTS.map((rec) => (
                          <option key={rec.value} value={rec.value}>
                            {rec.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Message Input */}
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label
                        htmlFor="student-feedback-message"
                        className="block text-xs font-semibold text-slate-800"
                      >
                        Pendapat, Kesan, atau Masukan Anda
                      </label>
                      <span className="font-mono-tabular text-[11px] text-slate-500">
                        {feedbackMessage.length}/{MAX_FEEDBACK_MESSAGE_LENGTH}
                      </span>
                    </div>
                    <textarea
                      id="student-feedback-message"
                      data-testid="student-feedback-textarea"
                      rows={3}
                      maxLength={MAX_FEEDBACK_MESSAGE_LENGTH}
                      value={feedbackMessage}
                      onChange={(e) => {
                        setFeedbackMessage(e.target.value);
                        if (feedbackError) setFeedbackError(null);
                      }}
                      placeholder="Contoh: Soal nomor 4 sangat jelas, atau saran agar tampilan aplikasi semakin nyaman..."
                      className="glass-input w-full rounded-xl px-3.5 py-2.5 text-xs text-slate-900"
                    />
                  </div>

                  {feedbackError && (
                    <p
                      role="alert"
                      className="rounded-xl border border-red-300/70 bg-red-500/10 px-3 py-2 text-xs font-semibold text-red-800"
                    >
                      {feedbackError}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {isEditingFeedback && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsEditingFeedback(false);
                          setFeedbackError(null);
                        }}
                        className="btn-press min-h-[40px] rounded-xl border border-white/75 bg-white/70 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-white whitespace-nowrap"
                      >
                        Batal
                      </button>
                    )}
                    <button
                      type="submit"
                      data-testid="student-feedback-submit-btn"
                      disabled={feedbackSubmitting}
                      className="btn-press min-h-[40px] inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
                    >
                      <Send className="h-3.5 w-3.5" />
                      <span>
                        {feedbackSubmitting
                          ? 'Mengirim Pendapat...'
                          : isEditingFeedback
                            ? 'Perbarui & Sinkronkan'
                            : `Kirim ke ${feedbackRecipient}`}
                      </span>
                    </button>
                  </div>
                </form>
              )}
            </section>
          )}
        </main>
      </>
    );
  }

  // --- STAGE 2: ACTIVE EXAM VIEW ---
  const currentQ = examQuestions[currentIdx];
  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;
  const answeredCount = examQuestions.filter((q) => hasValidAnswer(answersMap[q.id])).length;
  const doubtfulCount = examQuestions.filter((q) => Boolean(doubtfulMap[q.id])).length;
  const unansweredCount = examQuestions.length - answeredCount;
  const progressPercent =
    examQuestions.length > 0 ? Math.round((answeredCount / examQuestions.length) * 100) : 0;

  const filteredNavItems = examQuestions
    .map((q, idx) => ({ q, idx }))
    .filter(({ q }) => {
      const isAnswered = hasValidAnswer(answersMap[q.id]);
      const isDoubtful = Boolean(doubtfulMap[q.id]);
      if (navFilter === 'UNANSWERED') return !isAnswered;
      if (navFilter === 'DOUBTFUL') return isDoubtful;
      return true;
    });

  const handleResumeAfterExit = () => {
    exitStartedAtRef.current = null;
    setExitGraceSecondsLeft(null);
    setExitGraceReturned(false);
    setSecurityBanner(null);
    stopLoudSiren();
    if (activeExam) {
      violationHistoryRef.current = markLastViolationReturned({
        examId: activeExam.id,
        namaSiswa,
        kelas,
      });
    }
    document.documentElement.requestFullscreen?.().catch(() => {});
  };

  return (
    <>
      {persistentAudioElement}
      <main className="mx-auto max-w-7xl px-4 sm:px-6 py-5 select-none panel-enter">
        {/* Hidden canvas for lightweight proctor preview snapshot */}
        <canvas ref={snapshotCanvasRef} className="hidden" />

        {/* Urgent 30-Second Return Countdown & Loud Alarm Modal */}
        {exitGraceSecondsLeft !== null && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-red-950/75 p-4 backdrop-blur-md"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="exit-alarm-title"
          >
            <div className="glass-modal w-full max-w-md border-2 border-red-400/80 p-6 text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-red-500/15 text-red-600 border border-red-300/60">
                <AlertTriangle className="h-8 w-8" />
              </div>

              <h2 id="exit-alarm-title" className="mt-3 font-display text-lg font-extrabold text-red-700">
                PERINGATAN! TERDETEKSI KELUAR APLIKASI
              </h2>
              <p className="mt-1 text-xs font-medium text-slate-600">
                Sumber: {lastExitSource || 'Keluar Layar Ujian'}
              </p>

              <div className="mt-4 rounded-2xl border border-red-300/70 bg-red-500/10 px-4 py-3">
                {exitGraceReturned ? (
                  <p className="text-xs font-bold text-emerald-800">
                    Anda telah kembali dalam batas waktu 30 detik. Klik tombol di bawah untuk mematikan alarm &amp; melanjutkan ujian.
                  </p>
                ) : (
                  <>
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-red-700">
                      Sisa Waktu Kembali ke Ujian
                    </p>
                    <p
                      className="mt-1 font-mono-tabular text-4xl font-black text-red-600"
                      data-testid="exit-grace-countdown"
                    >
                      {exitGraceSecondsLeft} detik
                    </p>
                  </>
                )}
              </div>

              <div className="glass-subtle mt-3 flex items-center justify-between rounded-xl px-3.5 py-2 text-xs font-mono-tabular">
                <span className="text-slate-600">Kesempatan Keluar:</span>
                <span className="font-bold text-red-700">
                  {tabViolations} / {MAX_APP_EXIT_CHANCES} (Sisa {Math.max(0, MAX_APP_EXIT_CHANCES - tabViolations)}x)
                </span>
              </div>

              <p className="mt-2.5 text-[11px] leading-relaxed text-slate-600">
                Jika tidak kembali sebelum 30 detik habis atau keluar lebih dari 3x, jawaban otomatis dikirim sebagai <strong>Pelanggaran</strong>.
              </p>

              <button
                type="button"
                onClick={handleResumeAfterExit}
                className="btn-press mt-5 w-full rounded-xl bg-emerald-700 px-4 py-3 text-sm font-bold text-white hover:bg-emerald-800"
              >
                Lanjutkan Ujian &amp; Matikan Alarm
              </button>
            </div>
          </div>
        )}

        {/* Blocking Volume Tamper Alarm Modal when student mutes or lowers volume */}
        {volumeAlertReason && (
          <div
            data-testid="volume-tamper-alarm-modal"
            className="fixed inset-0 z-[55] flex items-center justify-center bg-red-950/80 p-4 backdrop-blur-md"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="volume-alarm-title"
          >
            <div className="glass-modal w-full max-w-md border-2 border-red-400/85 p-6 text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-red-500/20 text-red-600 border border-red-300/70">
                <VolumeX className="h-8 w-8" />
              </div>

              <h2 id="volume-alarm-title" className="mt-3 font-display text-lg font-extrabold text-red-700">
                ALARM! VOLUME DISENYAPKAN / DIKECILKAN
              </h2>
              <p className="mt-1.5 text-xs font-semibold text-slate-700">
                {volumeAlertReason}
              </p>

              <div className="mt-4 rounded-2xl border border-red-300/70 bg-red-500/10 px-4 py-3 text-xs leading-relaxed text-red-900">
                Volume perangkat wajib tetap berada di posisi <strong>MAKSIMAL (100%)</strong> selama ujian berlangsung. Segera naikkan kembali volume HP/Laptop Anda ke 100%, lalu tekan tombol di bawah untuk menguji suara dan mematikan alarm.
              </div>

              {volumeTamperCount > 0 && (
                <p className="mt-2.5 font-mono-tabular text-[11px] font-semibold text-slate-600">
                  Peringatan volume tercatat ke pengawas: {volumeTamperCount}x
                </p>
              )}

              <button
                type="button"
                data-testid="volume-alarm-resume-btn"
                onClick={async () => {
                  suppressVolumeChecksUntilRef.current = Date.now() + 1600;
                  await restoreMaxAlarmAudioOutput().catch(() => false);
                  stopLoudSiren();
                  void playVolumeCalibrationTone().catch(() => null);
                  setVolumeAlertReason(null);
                  setSecurityBanner(null);
                  if (activeExam) {
                    violationHistoryRef.current = markLastViolationReturned({
                      examId: activeExam.id,
                      namaSiswa,
                      kelas,
                    });
                  }
                }}
                className="btn-press mt-5 min-h-[46px] w-full rounded-xl bg-emerald-700 px-4 py-3 text-xs sm:text-sm font-bold text-white hover:bg-emerald-800"
              >
                Volume Sudah Maksimal (100%) — Matikan Alarm
              </button>
            </div>
          </div>
        )}

        {/* Blocking Media Lock Modal if camera or microphone disabled */}
        {mediaLockedReason && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
            role="dialog"
            aria-modal="true"
          >
            <div className="glass-modal w-full max-w-md border-red-300/70 p-6 text-center">
              <Lock className="mx-auto h-10 w-10 text-red-600" />
              <h2 className="mt-3 font-display text-lg font-bold text-slate-900">
                Lembar Soal Dikunci Sementara
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">{mediaLockedReason}</p>
              <button
                type="button"
                onClick={handleReactivateMedia}
                className="btn-press mt-5 w-full rounded-xl bg-emerald-700 px-4 py-2.5 text-sm font-bold text-white hover:bg-emerald-800"
              >
                Aktifkan Kembali Kamera &amp; Mikrofon
              </button>
            </div>
          </div>
        )}

        {/* Timer Toast (15 mins / 5 mins) */}
        {timerToast && (
          <div className="mb-4 flex items-center justify-between rounded-2xl border border-amber-300/80 bg-amber-50/85 backdrop-blur-md px-4 py-3 text-xs font-bold text-amber-900 shadow-sm panel-enter">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-amber-700" />
              <span>{timerToast}</span>
            </div>
            <button
              type="button"
              onClick={() => setTimerToast(null)}
              className="btn-press rounded-lg px-2 py-1 text-amber-800 hover:bg-amber-200/50"
            >
              Tutup
            </button>
          </div>
        )}

        {/* Submit Network Error Recovery Banner */}
        {submitError && (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-400/80 bg-amber-50/90 backdrop-blur-md px-4 py-3 text-xs font-semibold text-amber-950 shadow-sm panel-enter"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 shrink-0 text-amber-700" />
              <span>{submitError}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="student-error-save-backup-btn"
                onClick={handleDownloadCurrentDraftBackup}
                className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-amber-400 bg-white px-3 py-1.5 text-[11px] font-bold text-amber-950 hover:bg-amber-100/60"
              >
                <Download className="h-3.5 w-3.5 text-emerald-700" />
                <span>Simpan Hasil Jawaban &amp; Nilai</span>
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleUnifiedSubmit('Selesai', 'Kirim ulang setelah gangguan jaringan')}
                className="btn-press rounded-xl bg-emerald-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                Coba Kirim Ulang
              </button>
              <button
                type="button"
                onClick={() => setSubmitError(null)}
                className="btn-press rounded-xl border border-amber-300 bg-white/70 px-2.5 py-1.5 text-[11px] font-semibold text-amber-900 hover:bg-white"
              >
                Tutup
              </button>
            </div>
          </div>
        )}

        {/* Security Warning Banner */}
        {securityBanner && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-red-400/80 bg-red-50/85 backdrop-blur-md px-4 py-3 text-xs font-bold text-red-900 shadow-sm panel-enter">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 shrink-0 text-red-600" />
              <span>{securityBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                stopLoudSiren();
                setSecurityBanner(null);
              }}
              className="btn-press rounded-xl bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-red-700"
            >
              Saya Mengerti
            </button>
          </div>
        )}

        {/* Modern iOS Glass Exam Header Strip with Floating Corner Timer */}
        <div className="surface-card rounded-2xl mb-5 px-4 sm:px-5 py-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h1 className="font-display text-base font-bold text-slate-900 truncate">
                {activeExam?.judulUjian}
              </h1>
              <p className="text-xs text-slate-600 truncate">
                {activeExam?.mataPelajaran} &middot; {namaSiswa} ({kelas})
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <div className="hidden sm:block text-right pr-2.5 border-r border-white/60">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Suara Ujian
                </p>
                <p
                  data-testid="exam-volume-status"
                  className={`inline-flex items-center gap-1 font-mono-tabular text-xs font-bold ${
                    volumeAlertReason ? 'text-red-700' : 'text-emerald-800'
                  }`}
                >
                  {volumeAlertReason ? (
                    <>
                      <VolumeX className="h-3.5 w-3.5 shrink-0" />
                      <span>Dikecilkan!</span>
                    </>
                  ) : (
                    <>
                      <Volume2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Audio Terkunci 100%</span>
                    </>
                  )}
                </p>
              </div>

              <div className="text-right pr-2.5 border-r border-white/60">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Progres
                </p>
                <p className="font-mono-tabular text-xs font-bold text-slate-900">
                  {answeredCount}/{examQuestions.length} ({progressPercent}%)
                </p>
              </div>

              {/* Sleek Elevated Frosted Timer Badge */}
              <div
                className={`flex items-center gap-2 rounded-xl px-3.5 py-2 font-mono-tabular text-sm font-bold backdrop-blur-md shadow-xs border transition-colors ${
                  remainingSeconds <= 300
                    ? 'bg-red-500/20 text-red-800 border-red-400/70'
                    : 'bg-white/75 text-emerald-800 border-white/80'
                }`}
              >
                <Clock className="h-4 w-4 shrink-0" />
                <span>
                  {String(mins).padStart(2, '0')}:{String(secs).padStart(2, '0')}
                </span>
              </div>

              <button
                type="button"
                onClick={() => {
                  document
                    .getElementById('student-question-navigator')
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                className="btn-press lg:hidden min-h-[40px] inline-flex items-center gap-1.5 rounded-xl border border-white/75 bg-white/75 px-3 py-2 text-xs font-bold text-slate-800 hover:bg-white whitespace-nowrap"
              >
                <span>Daftar Soal</span>
              </button>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleUnifiedSubmit('Pelanggaran', 'Paksa Keluar Darurat oleh Siswa')}
                className="btn-press min-h-[40px] inline-flex items-center gap-1.5 rounded-xl bg-red-600/95 px-3.5 py-2 text-xs font-bold text-white hover:bg-red-700 whitespace-nowrap"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Paksa Keluar</span>
              </button>
            </div>
          </div>

          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/60">
            <div
              className="h-full w-full origin-left bg-emerald-600 transition-transform duration-300"
              style={{ transform: `scaleX(${Math.max(0, Math.min(1, progressPercent / 100))})` }}
            />
          </div>
        </div>

        {/* Main Split Workspace (8-col Focus Question Card + 4-col Proctoring & Navigator) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Question Card (Denser Frosted Reading Layer for Razor-Sharp Legibility) */}
          <div className="lg:col-span-8 exam-reading-surface rounded-3xl p-5 sm:p-7 flex flex-col justify-between">
            {currentQ && (
              <div
                key={currentQ.id}
                className={questionSlideClass}
                data-motion-active={questionMotion.motionActive ? 'true' : undefined}
                onAnimationEnd={questionMotion.onAnimationEnd}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/75 pb-3.5">
                  <div className="flex items-center gap-2.5 text-xs">
                    <span className="rounded-xl bg-slate-950/90 border border-white/30 px-3 py-1 font-mono-tabular font-bold text-white shadow-xs">
                      Soal {currentIdx + 1} / {examQuestions.length}
                    </span>
                    <span className="font-semibold text-slate-800">
                      {currentQ.tipe === 'PG' && 'Pilihan Ganda'}
                      {currentQ.tipe === 'PG_KOMPLEKS' && 'Pilihan Ganda Kompleks (Pilih > 1)'}
                      {currentQ.tipe === 'BENAR_SALAH' && 'Benar / Salah'}
                      {currentQ.tipe === 'ESAI' && 'Esai / Uraian'}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Interactive Reading Size Zoom */}
                    <div className="glass-subtle inline-flex items-center rounded-xl p-0.5" role="group" aria-label="Ukuran huruf soal">
                      <button
                        type="button"
                        onClick={() =>
                          setFontScale((s) => (s === 'xlarge' ? 'large' : 'normal'))
                        }
                        disabled={fontScale === 'normal'}
                        className="btn-press rounded-lg px-2 py-1 text-[11px] font-bold text-slate-700 hover:bg-white/80 disabled:opacity-40"
                        aria-label="Perkecil huruf soal"
                      >
                        A-
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setFontScale((s) => (s === 'normal' ? 'large' : 'xlarge'))
                        }
                        disabled={fontScale === 'xlarge'}
                        className="btn-press rounded-lg px-2 py-1 text-[11px] font-bold text-slate-700 hover:bg-white/80 disabled:opacity-40"
                        aria-label="Perbesar huruf soal"
                      >
                        A+
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        setDoubtfulMap((prev) => ({ ...prev, [currentQ.id]: !prev[currentQ.id] }))
                      }
                      className={`btn-press inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                        doubtfulMap[currentQ.id]
                          ? 'bg-amber-500 text-white shadow-xs'
                          : 'border border-white/75 bg-white/70 text-slate-800 hover:bg-white'
                      }`}
                    >
                      <Flag className="h-3.5 w-3.5" />
                      <span>Ragu-ragu</span>
                    </button>
                  </div>
                </div>

                <div
                  className={`rich-question-content mt-5 leading-relaxed text-slate-950 ${
                    fontScale === 'xlarge'
                      ? 'text-xl'
                      : fontScale === 'large'
                        ? 'text-lg'
                        : 'text-base'
                  }`}
                  dangerouslySetInnerHTML={{
                    __html:
                      sanitizeRichHtmlForStorage(currentQ.pertanyaanHtml) ||
                      currentQ.pertanyaanHtml,
                  }}
                />

                {/* Interactive Glass Answer Option Cards */}
                <div className="mt-6 space-y-2.5">
                  {(currentQ.tipe === 'PG' ||
                    currentQ.tipe === 'PG_KOMPLEKS' ||
                    currentQ.tipe === 'BENAR_SALAH') &&
                    currentQ.opsi.map((optText, oIdx) => {
                      const value =
                        currentQ.tipe === 'BENAR_SALAH' ? optText : getOptionLetter(oIdx);
                      const selected = (answersMap[currentQ.id] || []).includes(value);
                      return (
                        <label
                          key={oIdx}
                          style={{ '--option-index': oIdx } as React.CSSProperties}
                          className={`liquid-option-card liquid-option-stagger group flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 text-sm ${
                            selected
                              ? 'border-emerald-600/75 bg-emerald-50/90 font-semibold text-slate-950 shadow-[0_12px_26px_-12px_rgba(4,120,87,0.35)]'
                              : 'border-white/85 bg-white/80 text-slate-950 hover:-translate-y-0.5 hover:border-sky-300/90 hover:bg-white/95 hover:shadow-sm'
                          }`}
                        >
                          <input
                            type={currentQ.tipe === 'PG_KOMPLEKS' ? 'checkbox' : 'radio'}
                            name={`q-${currentQ.id}`}
                            checked={selected}
                            onChange={() => setAnswerForQuestion(currentQ, value)}
                            className="mt-0.5 h-4 w-4 accent-emerald-700 shrink-0"
                          />
                          {currentQ.tipe !== 'BENAR_SALAH' && (
                            <span
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg font-mono-tabular text-xs font-bold transition-colors ${
                                selected
                                  ? 'bg-emerald-700 text-white shadow-xs'
                                  : 'bg-slate-100/90 border border-slate-200/80 text-slate-800 group-hover:bg-sky-50'
                              }`}
                            >
                              {value}
                            </span>
                          )}
                          <div
                            dir="auto"
                            className="rich-question-content rich-option-content flex-1 min-w-0 pt-0.5 text-slate-950"
                            dangerouslySetInnerHTML={{ __html: formatRichOptionOrAnswerHtml(optText) }}
                          />
                          {selected && <Check className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />}
                        </label>
                      );
                    })}

                  {currentQ.tipe === 'ESAI' && (
                    <div className="select-text">
                      <RichContentEditor
                        id={`essay-${currentQ.id}`}
                        testId="student-essay-editor"
                        label="Jawaban Uraian Anda (Mendukung Teks, Tabel & Gambar):"
                        value={(answersMap[currentQ.id] || [''])[0]}
                        onChange={(html) => setAnswerForQuestion(currentQ, html)}
                        variant="question"
                        placeholder="Ketik jawaban esai secara jelas, atau sisipkan tabel dan gambar di sini..."
                        minHeightClass="min-h-[160px]"
                        maxHeightClass="max-h-[340px]"
                        imageMaxDim={900}
                        imageMaxDataUrlLength={140_000}
                      />
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Navigation Footer */}
            <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-white/55 pt-4">
              <button
                type="button"
                disabled={currentIdx === 0}
                onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                className="btn-press min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-white/70 bg-white/55 px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-white/85 disabled:opacity-40 whitespace-nowrap"
              >
                <ChevronLeft className="h-4 w-4" />
                <span>Sebelumnya</span>
                <span className="kbd-hint hidden sm:inline-flex ml-1">&larr;</span>
              </button>

              <div className="flex items-center gap-2">
                {currentIdx < examQuestions.length - 1 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setCurrentIdx((i) => Math.min(examQuestions.length - 1, i + 1))
                    }
                    className="btn-press min-h-[44px] inline-flex items-center gap-1.5 rounded-xl bg-slate-900/95 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 whitespace-nowrap"
                  >
                    <span className="kbd-hint hidden sm:inline-flex mr-1 bg-slate-800 border-slate-700 text-slate-200">&rarr;</span>
                    <span>Selanjutnya</span>
                    <ChevronRight className="h-4 w-4" />
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setShowConfirmSubmit(true)}
                    className="btn-press min-h-[44px] inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-5 py-2 text-xs font-bold text-white hover:bg-emerald-800 whitespace-nowrap"
                  >
                    <Send className="h-4 w-4" />
                    <span>{isSubmitting ? 'Mengirim...' : 'Kirim Jawaban'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Right Column: Live Proctoring HUD & Interactive Question Navigator */}
          <div className="lg:col-span-4 space-y-5 lg:sticky lg:top-20">
            {/* Live Video & Audio Proctoring Box */}
            <div className="surface-card rounded-3xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="font-display text-xs font-bold text-slate-900">
                  Pengawasan Live Aktif
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800">
                  <Radio className="h-3.5 w-3.5" />
                  <span>LIVE</span>
                </span>
              </div>

              <div className="flex items-center gap-3">
                <video
                  ref={videoRef}
                  data-camera-preview="true"
                  autoPlay
                  playsInline
                  muted
                  className="h-24 w-32 rounded-2xl border border-white/60 bg-slate-950 object-cover shrink-0 shadow-xs"
                />
                <div className="flex-1 min-w-0 space-y-2 text-xs">
                  <div>
                    <div className="flex items-center justify-between text-[11px] text-slate-600 mb-1">
                      <span className="inline-flex items-center gap-1">
                        <Mic className="h-3 w-3 text-emerald-700" />
                        <span>Mikrofon</span>
                      </span>
                      <span className="font-mono-tabular">{audioLevel}%</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/60">
                      <div
                        className="h-full w-full origin-left bg-emerald-600 transition-transform duration-150"
                        style={{ transform: `scaleX(${Math.max(0.05, audioLevel / 100)})` }}
                      />
                    </div>
                  </div>

                  <div className="text-[11px] text-slate-700">
                    Kamera:{' '}
                    <strong
                      className={
                        faceStatus === 'Wajah Terdeteksi' ? 'text-emerald-800' : 'text-amber-800'
                      }
                    >
                      {faceStatus}
                    </strong>
                    {faceWarnings > 0 ? (
                      <span className="ml-1 font-mono-tabular text-amber-800">
                        ({faceWarnings}x)
                      </span>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-between text-[11px] font-mono-tabular pt-0.5">
                    <span>
                      Keluar:{' '}
                      <strong className={tabViolations > 0 ? 'text-red-700' : 'text-slate-900'}>
                        {tabViolations}/{MAX_APP_EXIT_CHANCES}
                      </strong>
                    </span>
                    <span className="text-slate-600">Batas: {APP_EXIT_GRACE_SECONDS} dtk</span>
                  </div>
                </div>
              </div>

              <div className="glass-subtle flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] text-slate-700">
                <Volume2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
                <span>Alarm keamanan otomatis aktif selama ujian berlangsung.</span>
              </div>
            </div>

            {/* Interactive Question Navigator Grid */}
            <div id="student-question-navigator" className="surface-card rounded-3xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-xs font-bold text-slate-900">
                  Navigasi Nomor Soal
                </h2>
                <span className="text-[11px] font-mono-tabular text-slate-600">
                  {answeredCount}/{examQuestions.length} Terjawab
                </span>
              </div>

              {/* Filter Tabs for Fast Jump with Liquid Morphing Pill */}
              <div ref={filterNavRef} className="relative glass-subtle grid grid-cols-3 gap-1 rounded-xl p-1">
                <div aria-hidden="true" className="liquid-gooey-stage pointer-events-none absolute inset-0 z-0">
                  <span
                    style={filterMorph.pillStyle}
                    data-morphing={filterMorph.isMorphing ? 'true' : undefined}
                    data-morph-animating={filterMorph.isMoving ? 'true' : undefined}
                    data-morph-axis={filterMorph.morphAxis}
                    className="liquid-morph-pill rounded-lg"
                  />
                </div>
                <button
                  type="button"
                  data-morph-active={navFilter === 'ALL' ? 'true' : undefined}
                  onClick={() => setNavFilter('ALL')}
                  className={`btn-press relative z-10 rounded-lg py-1 text-[11px] font-semibold transition-colors ${
                    navFilter === 'ALL'
                      ? filterMorph.visible
                        ? 'text-slate-950'
                        : 'bg-white/85 text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Semua ({examQuestions.length})
                </button>
                <button
                  type="button"
                  data-morph-active={navFilter === 'UNANSWERED' ? 'true' : undefined}
                  onClick={() => setNavFilter('UNANSWERED')}
                  className={`btn-press relative z-10 rounded-lg py-1 text-[11px] font-semibold transition-colors ${
                    navFilter === 'UNANSWERED'
                      ? filterMorph.visible
                        ? 'text-slate-950'
                        : 'bg-white/85 text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Belum ({unansweredCount})
                </button>
                <button
                  type="button"
                  data-morph-active={navFilter === 'DOUBTFUL' ? 'true' : undefined}
                  onClick={() => setNavFilter('DOUBTFUL')}
                  className={`btn-press relative z-10 rounded-lg py-1 text-[11px] font-semibold transition-colors ${
                    navFilter === 'DOUBTFUL'
                      ? filterMorph.visible
                        ? 'text-amber-900 font-bold'
                        : 'bg-amber-500 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Ragu ({doubtfulCount})
                </button>
              </div>

              {filteredNavItems.length === 0 ? (
                <p className="py-4 text-center text-xs text-slate-600">
                  Tidak ada nomor soal pada filter ini.
                </p>
              ) : (
                <div ref={questionGridRef} className="relative grid grid-cols-5 gap-2">
                  <div aria-hidden="true" className="liquid-gooey-stage pointer-events-none absolute inset-0 z-20">
                    <span
                      style={questionGridMorph.pillStyle}
                      data-morphing={questionGridMorph.isMorphing ? 'true' : undefined}
                      data-morph-animating={questionGridMorph.isMoving ? 'true' : undefined}
                      data-morph-axis={questionGridMorph.morphAxis}
                      className="liquid-morph-ring"
                    />
                  </div>
                  {filteredNavItems.map(({ q, idx }) => {
                    const isAnswered = hasValidAnswer(answersMap[q.id]);
                    const isDoubtful = Boolean(doubtfulMap[q.id]);
                    const isCurrent = idx === currentIdx;

                    let cls = 'border-white/75 bg-white/55 text-slate-800 hover:bg-white/85';
                    if (isDoubtful) cls = 'border-amber-400/80 bg-amber-400/25 text-amber-950 font-bold';
                    else if (isAnswered)
                      cls = 'border-emerald-600 bg-emerald-700 text-white font-bold shadow-xs';

                    return (
                      <button
                        key={q.id}
                        type="button"
                        data-morph-active={isCurrent ? 'true' : undefined}
                        onClick={() => setCurrentIdx(idx)}
                        className={`btn-press liquid-question-btn relative z-10 h-9 rounded-xl border font-mono-tabular text-xs transition-colors ${cls} ${
                          isCurrent && !questionGridMorph.visible ? 'ring-2 ring-slate-900 ring-offset-1' : ''
                        }`}
                      >
                        {idx + 1}
                      </button>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowConfirmSubmit(true)}
                className="btn-press mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-800"
              >
                <Send className="h-4 w-4" />
                <span>{isSubmitting ? 'Menyimpan Jawaban...' : 'Selesai & Kirim Jawaban'}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Confirm Manual Submit Modal with Interactive Jump Breakdown */}
        {showConfirmSubmit && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-md"
            role="dialog"
            aria-modal="true"
          >
            <div className="glass-modal w-full max-w-md p-6">
              <h3 className="font-display text-base font-bold text-slate-900">
                Konfirmasi Kirim Jawaban Ujian
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">
                Klik status di bawah jika ingin meninjau ulang soal sebelum mengumpulkan jawaban ke server.
              </p>

              <div className="mt-4 grid grid-cols-3 gap-2.5">
                <div className="rounded-2xl border border-emerald-300/70 bg-emerald-500/15 p-3 text-center">
                  <p className="font-mono-tabular text-lg font-bold text-emerald-900">{answeredCount}</p>
                  <p className="text-[11px] font-medium text-emerald-800">Dijawab</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowConfirmSubmit(false);
                    setNavFilter('DOUBTFUL');
                    const firstDoubt = examQuestions.findIndex((q) => Boolean(doubtfulMap[q.id]));
                    if (firstDoubt >= 0) setCurrentIdx(firstDoubt);
                  }}
                  className="btn-press rounded-2xl border border-amber-300/70 bg-amber-500/15 p-3 text-center hover:bg-amber-500/25"
                >
                  <p className="font-mono-tabular text-lg font-bold text-amber-900">{doubtfulCount}</p>
                  <p className="text-[11px] font-medium text-amber-800">Ragu-ragu</p>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowConfirmSubmit(false);
                    setNavFilter('UNANSWERED');
                    const firstBlank = examQuestions.findIndex((q) => !hasValidAnswer(answersMap[q.id]));
                    if (firstBlank >= 0) setCurrentIdx(firstBlank);
                  }}
                  className="btn-press rounded-2xl border border-white/70 bg-white/55 p-3 text-center hover:bg-white/85"
                >
                  <p className="font-mono-tabular text-lg font-bold text-slate-900">{unansweredCount}</p>
                  <p className="text-[11px] font-medium text-slate-700">Belum</p>
                </button>
              </div>

              <div className="mt-4">
                <button
                  type="button"
                  data-testid="student-save-draft-backup-btn"
                  onClick={handleDownloadCurrentDraftBackup}
                  className="btn-press flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/45 bg-emerald-500/10 px-4 py-2.5 text-xs font-bold text-emerald-950 hover:bg-emerald-500/20"
                >
                  <Download className="h-4 w-4 text-emerald-700 shrink-0" />
                  <span>Simpan Hasil Jawaban &amp; Nilai (Cadangan)</span>
                </button>
                {backupSavedFile && (
                  <p className="mt-1.5 text-center text-[11px] font-semibold text-emerald-800">
                    Tersimpan ke perangkat: {backupSavedFile}
                  </p>
                )}
              </div>

              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowConfirmSubmit(false)}
                  className="btn-press rounded-xl border border-white/70 bg-white/60 px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-white/90"
                >
                  Periksa Kembali
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => handleUnifiedSubmit('Selesai', 'Dikirim manual oleh siswa')}
                  className="btn-press rounded-xl bg-emerald-700 px-5 py-2 text-xs font-bold text-white hover:bg-emerald-800"
                >
                  {isSubmitting ? 'Menyimpan...' : 'Ya, Kirim Jawaban'}
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </>
  );
};
