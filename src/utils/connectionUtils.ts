import type { ParsedQuestionDraft } from './questionParser';

declare const __PUBLIC_AI_ORIGINS__: string[] | undefined;

export type ConnectionPhase = 'connecting' | 'connected' | 'retrying' | 'offline' | 'error';

export const DEFAULT_CONNECTION_TIMEOUT_MS = 6500;
export const MAX_AUTO_RETRY_ATTEMPTS = 3;
export const GEMINI_FREE_MODELS = ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'] as const;

const PREFERRED_AI_ORIGIN_SESSION_KEY = 'cbt_ai_preferred_origin';
let preferredAiOrigin: string | null = null;

function readSessionPreferredOrigin(): string | null {
  try {
    if (typeof sessionStorage !== 'undefined') {
      return normalizeHttpOrigin(sessionStorage.getItem(PREFERRED_AI_ORIGIN_SESSION_KEY));
    }
  } catch {
    // Ignore storage access errors
  }
  return null;
}

function setPreferredAiOrigin(origin: string | null): void {
  preferredAiOrigin = origin;
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (origin) {
        sessionStorage.setItem(PREFERRED_AI_ORIGIN_SESSION_KEY, origin);
      } else {
        sessionStorage.removeItem(PREFERRED_AI_ORIGIN_SESSION_KEY);
      }
    }
  } catch {
    // Ignore storage access errors
  }
}

export function resetPreferredAiOriginForTesting(): void {
  setPreferredAiOrigin(null);
}

function normalizeHttpOrigin(raw?: string | null): string | null {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function getSafeMetaEnv(key: string): string | undefined {
  try {
    const env = (import.meta as { env?: Record<string, string | undefined> }).env;
    return env?.[key];
  } catch {
    return undefined;
  }
}

function getBrowserConfiguredAiOrigin(): string | null {
  try {
    if (typeof window !== 'undefined') {
      if (window.location?.search) {
        const params = new URLSearchParams(window.location.search);
        const queryOrigin = normalizeHttpOrigin(params.get('ai_api'));
        if (queryOrigin) {
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('cbt_ai_api_base', queryOrigin);
            }
          } catch {
            // Ignore localStorage quota/privacy restriction
          }
          return queryOrigin;
        }
      }
      const w = window as unknown as { __CBT_AI_BASE_URL__?: string };
      const winOrigin = normalizeHttpOrigin(w.__CBT_AI_BASE_URL__);
      if (winOrigin) return winOrigin;
    }
    if (typeof localStorage !== 'undefined') {
      const stored = normalizeHttpOrigin(localStorage.getItem('cbt_ai_api_base'));
      if (stored) return stored;
    }
  } catch {
    // Ignore storage/window access restrictions
  }
  return null;
}

export class ConnectionTimeoutError extends Error {
  constructor(message = 'Waktu koneksi ke server habis.') {
    super(message);
    this.name = 'ConnectionTimeoutError';
  }
}

/**
 * Races an async promise against a strict timeout so cold-start network stalls
 * never trap the app in an infinite loading state.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = DEFAULT_CONNECTION_TIMEOUT_MS,
  timeoutMessage: string = 'Koneksi ke server melewati batas waktu.'
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          reject(new ConnectionTimeoutError(timeoutMessage));
        }, Math.max(100, timeoutMs));
      }),
    ]);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

/**
 * Performs a fetch wrapped with an AbortController timeout so slow or unreachable
 * endpoints fail cleanly within 5-8 seconds instead of hanging.
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = 6000
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timerId = setTimeout(() => {
    controller.abort();
  }, Math.max(100, timeoutMs));

  try {
    return await fetch(input, {
      credentials: 'same-origin',
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ConnectionTimeoutError(`Permintaan jaringan melebihi batas ${Math.round(timeoutMs / 1000)} detik.`);
    }
    throw err;
  } finally {
    clearTimeout(timerId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Calculates bounded exponential backoff delay for automatic connection retries.
 */
export function computeRetryDelayMs(
  attempt: number,
  baseMs: number = 1500,
  maxMs: number = 8000
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = baseMs * Math.pow(2, safeAttempt - 1);
  return Math.min(maxMs, raw);
}

export interface ConnectionBannerModel {
  visible: boolean;
  tone: 'info' | 'warning' | 'error';
  title: string;
  detail: string;
  showRetryButton: boolean;
}

/**
 * Derives a clear, non-blocking fallback UI banner state from backend/Firestore connectivity.
 */
export function deriveConnectionBannerState(params: {
  phase: ConnectionPhase;
  attempt: number;
  maxAttempts: number;
  errorMessage?: string | null;
  hasConfirmedCloudSync: boolean;
  slowConnectingElapsed: boolean;
}): ConnectionBannerModel {
  if (params.phase === 'connected') {
    return {
      visible: false,
      tone: 'info',
      title: '',
      detail: '',
      showRetryButton: false,
    };
  }

  if (params.phase === 'offline') {
    return {
      visible: true,
      tone: 'warning',
      title: 'Mode Offline — Koneksi internet perangkat terputus',
      detail: 'Data tersimpan aman di perangkat dan akan tersinkron otomatis saat koneksi kembali.',
      showRetryButton: true,
    };
  }

  if (params.phase === 'error') {
    return {
      visible: true,
      tone: 'error',
      title: 'Gagal terhubung ke server pusat',
      detail:
        params.errorMessage ||
        'Koneksi ke database/API melewati batas waktu. Klik Hubungkan Ulang untuk mencoba lagi.',
      showRetryButton: true,
    };
  }

  if (params.phase === 'retrying') {
    return {
      visible: true,
      tone: 'warning',
      title: `Koneksi lambat — Mencoba ulang otomatis (${params.attempt}/${params.maxAttempts})`,
      detail:
        params.errorMessage ||
        'Sedang mengambil data terbaru dari server pusat tanpa memblokir akses halaman.',
      showRetryButton: true,
    };
  }

  // 'connecting'
  if (params.slowConnectingElapsed && !params.hasConfirmedCloudSync) {
    return {
      visible: true,
      tone: 'info',
      title: 'Menghubungkan ke database pusat...',
      detail: 'Menunggu respons server (maks. 6 detik). Anda tetap dapat menggunakan halaman ini.',
      showRetryButton: true,
    };
  }

  return {
    visible: false,
    tone: 'info',
    title: '',
    detail: '',
    showRetryButton: false,
  };
}

/**
 * Wraps dynamic React.lazy imports with one automatic retry so transient cold-start
 * chunk errors never hang <Suspense> indefinitely.
 */
export function retryLazyImport<T>(
  importer: () => Promise<T>,
  retries: number = 1,
  delayMs: number = 800
): Promise<T> {
  return importer().catch((err) => {
    if (retries <= 0) throw err;
    return new Promise<T>((resolve, reject) => {
      setTimeout(() => {
        retryLazyImport(importer, retries - 1, delayMs).then(resolve, reject);
      }, delayMs);
    });
  });
}

// ============================================================================
// Automatic Question Format Detection & Free-Tier Gemini AI API Integration
// ============================================================================

export type DetectedQuestionFormat =
  | 'pdf'
  | 'docx'
  | 'doc_legacy'
  | 'image'
  | 'spreadsheet'
  | 'html'
  | 'rtf'
  | 'json'
  | 'markdown'
  | 'plain_text'
  | 'hybrid_text_image'
  | 'empty';

export interface DetectedQuestionFormatInfo {
  format: DetectedQuestionFormat;
  label: string;
  supportsAiVision: boolean;
  supportsAiText: boolean;
  recommendedPipeline: 'vision' | 'text' | 'hybrid' | 'none';
}

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'svg',
  'avif',
  'tiff',
  'tif',
  'heic',
  'heif',
]);

const SPREADSHEET_EXTENSIONS = new Set(['xlsx', 'xls', 'ods', 'csv', 'tsv']);

/**
 * Automatically detects the source format of exam questions from file metadata
 * (MIME type / extension) and raw text/HTML/image payloads.
 */
export function detectQuestionSourceFormat(input: {
  fileName?: string | null;
  mimeType?: string | null;
  content?: string | null;
  imageCount?: number;
}): DetectedQuestionFormatInfo {
  const fileName = String(input.fileName || '').trim();
  const mime = String(input.mimeType || '').trim().toLowerCase();
  const content = String(input.content || '').trim();
  const imageCount = Math.max(0, Number(input.imageCount) || 0);
  const ext = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() || '' : '';

  if (
    ext === 'pdf' ||
    mime === 'application/pdf' ||
    mime.includes('pdf') ||
    content.startsWith('%PDF-')
  ) {
    const hasText = content.replace(/<[^>]+>/g, ' ').trim().length > 0;
    return {
      format: 'pdf',
      label: imageCount > 0 && hasText ? 'Dokumen PDF (Teks + Vision)' : imageCount > 0 ? 'Dokumen PDF (Vision Scan)' : 'Dokumen PDF',
      supportsAiVision: true,
      supportsAiText: true,
      recommendedPipeline: imageCount > 0 && hasText ? 'hybrid' : imageCount > 0 ? 'vision' : 'text',
    };
  }

  if (
    ext === 'docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime.includes('wordprocessingml')
  ) {
    return {
      format: 'docx',
      label: 'Dokumen Word (.docx)',
      supportsAiVision: imageCount > 0,
      supportsAiText: true,
      recommendedPipeline: imageCount > 0 ? 'hybrid' : 'text',
    };
  }

  if (ext === 'doc' || mime === 'application/msword') {
    return {
      format: 'doc_legacy',
      label: 'Dokumen Word Lama (.doc)',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) {
    return {
      format: 'image',
      label: 'Gambar / Foto Soal (AI Vision)',
      supportsAiVision: true,
      supportsAiText: false,
      recommendedPipeline: 'vision',
    };
  }

  if (
    SPREADSHEET_EXTENSIONS.has(ext) ||
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values'
  ) {
    return {
      format: 'spreadsheet',
      label: 'Spreadsheet Excel / CSV',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (ext === 'rtf' || mime === 'application/rtf' || mime === 'text/rtf' || content.startsWith('{\\rtf')) {
    return {
      format: 'rtf',
      label: 'Dokumen RTF',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (ext === 'html' || ext === 'htm' || mime === 'text/html') {
    return {
      format: 'html',
      label: /<table\b/i.test(content) ? 'Rich-Text / Tabel Word & HTML' : 'Rich-Text / HTML',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (ext === 'json' || ext === 'xml' || mime === 'application/json' || mime.includes('xml')) {
    return {
      format: 'json',
      label: ext === 'xml' ? 'Data XML' : 'Data JSON',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (ext === 'md' || mime === 'text/markdown') {
    return {
      format: 'markdown',
      label: 'Teks Markdown',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  const hasTextContent = content.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').trim().length > 0 || /<img\b|<table\b|<svg\b/i.test(content);

  if (imageCount > 0 && hasTextContent) {
    return {
      format: 'hybrid_text_image',
      label: 'Dokumen Campuran (Teks + Gambar)',
      supportsAiVision: true,
      supportsAiText: true,
      recommendedPipeline: 'hybrid',
    };
  }

  if (imageCount > 0) {
    return {
      format: 'image',
      label: 'Gambar / Halaman Scan (AI Vision)',
      supportsAiVision: true,
      supportsAiText: false,
      recommendedPipeline: 'vision',
    };
  }

  if (!hasTextContent) {
    return {
      format: 'empty',
      label: 'Belum Ada Konten',
      supportsAiVision: false,
      supportsAiText: false,
      recommendedPipeline: 'none',
    };
  }

  if (/<(?:html|body|table|tbody|tr|td|ol|ul|li|p|div|img)\b/i.test(content)) {
    return {
      format: 'html',
      label: /<table\b/i.test(content) ? 'Rich-Text / Tabel Word & HTML' : 'Rich-Text / HTML',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (/^\s*[\[{]/.test(content) && /[\]}]\s*$/.test(content)) {
    return {
      format: 'json',
      label: 'Data JSON',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  if (/^#{1,6}\s+|^\*\*|\n\|.+\|/m.test(content)) {
    return {
      format: 'markdown',
      label: 'Teks Markdown',
      supportsAiVision: false,
      supportsAiText: true,
      recommendedPipeline: 'text',
    };
  }

  return {
    format: 'plain_text',
    label: 'Teks Polos / Salinan Soal',
    supportsAiVision: false,
    supportsAiText: true,
    recommendedPipeline: 'text',
  };
}

/**
 * Resolves ordered AI endpoint URLs starting with any proven working origin or current same-origin,
 * then falling back automatically to configured public backend URLs (`VITE_API_BASE_URL`, shared
 * Cloud Run `ais-pre-...` origin, `APP_URL`) so AI works across all hosts, PWAs, and domains.
 */
export function resolveAiEndpointUrls(path: string, extraOrigins: string[] = []): string[] {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const urls: string[] = [];
  const addUrl = (originOrEmpty: string) => {
    const full = originOrEmpty ? `${originOrEmpty}${cleanPath}` : cleanPath;
    if (!urls.includes(full)) {
      urls.push(full);
    }
  };

  const hasBrowserOrigin =
    typeof window !== 'undefined' &&
    Boolean(window.location?.origin) &&
    /^https?:/i.test(window.location.origin);

  const sameOrigin = hasBrowserOrigin ? normalizeHttpOrigin(window.location.origin) : null;

  const activePreferredOrigin = preferredAiOrigin || readSessionPreferredOrigin();
  if (activePreferredOrigin) {
    preferredAiOrigin = activePreferredOrigin;
    addUrl(activePreferredOrigin);
  }

  if (sameOrigin) {
    addUrl(sameOrigin);
  } else {
    addUrl('');
  }

  const runtimeOrigin = getBrowserConfiguredAiOrigin();
  if (runtimeOrigin) addUrl(runtimeOrigin);

  for (const extra of extraOrigins) {
    const norm = normalizeHttpOrigin(extra);
    if (norm) addUrl(norm);
  }

  const envApiBase = normalizeHttpOrigin(getSafeMetaEnv('VITE_API_BASE_URL'));
  if (envApiBase) addUrl(envApiBase);

  if (sameOrigin && sameOrigin.includes('://ais-dev-')) {
    addUrl(sameOrigin.replace('://ais-dev-', '://ais-pre-'));
  }

  if (typeof __PUBLIC_AI_ORIGINS__ !== 'undefined' && Array.isArray(__PUBLIC_AI_ORIGINS__)) {
    for (const origin of __PUBLIC_AI_ORIGINS__) {
      const norm = normalizeHttpOrigin(origin);
      if (norm) addUrl(norm);
    }
  }

  return urls;
}

function appendCacheBust(url: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_cb=${Date.now()}`;
}

function isCrossOriginRequest(targetUrl: string): boolean {
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  if (!/^https?:\/\//i.test(targetUrl)) return false;
  const targetOrigin = normalizeHttpOrigin(targetUrl);
  const currentOrigin = normalizeHttpOrigin(window.location.origin);
  return Boolean(targetOrigin && currentOrigin && targetOrigin !== currentOrigin);
}

export async function safeParseResponseJson<T>(
  res: Response
): Promise<{ data: T | null; rawText: string; isHtmlResponse: boolean }> {
  const contentType = (res.headers?.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  const trimmed = rawText.trim();
  const looksLikeHtml =
    contentType.includes('text/html') ||
    /^<!doctype\s+html/i.test(trimmed) ||
    /^<html[\s>]/i.test(trimmed);

  if (!trimmed) {
    return { data: null, rawText, isHtmlResponse: looksLikeHtml };
  }
  try {
    return { data: JSON.parse(rawText) as T, rawText, isHtmlResponse: false };
  } catch {
    return { data: null, rawText, isHtmlResponse: looksLikeHtml };
  }
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (err instanceof ConnectionTimeoutError) return true;
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return true;
  }
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  return false;
}

/**
 * Formats AI HTTP/network/timeout failures into clear, actionable Indonesian messages
 * without masking real HTTP status codes or upstream errors.
 */
export function formatAiConnectionError(
  err: unknown,
  status?: number,
  serverMessage?: string,
  wasHtmlFallback?: boolean
): string {
  if (serverMessage && serverMessage.trim()) return serverMessage.trim();

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return 'Perangkat sedang offline. Sambungkan internet terlebih dahulu lalu klik Coba Lagi Smart AI (Gratis).';
  }

  if (isAbortOrTimeoutError(err)) {
    return 'Proses Gemini AI melebihi batas waktu untuk bagian dokumen ini. Sistem akan otomatis memperkecil ukuran bagian/gambar atau silakan klik Coba Lagi.';
  }

  if (wasHtmlFallback) {
    return `Endpoint AI mengembalikan halaman HTML${status ? ` (HTTP ${status})` : ''} alih-alih JSON. Pastikan server Express (/api/gemini/*) aktif dan muat ulang halaman jika baru diperbarui.`;
  }

  if (status === 401 || status === 403) {
    return `Akses ke endpoint Gemini AI ditolak (HTTP ${status}). Muat ulang halaman untuk memperbarui sesi server.`;
  }
  if (status === 404 || status === 405) {
    return `Endpoint AI (/api/gemini) tidak ditemukan di server (HTTP ${status}). Pastikan server aplikasi berjalan penuh, atau gunakan Deteksi Cerdas Lokal (Offline) secara gratis.`;
  }
  if (status === 413) {
    return 'Ukuran dokumen/gambar dalam satu pengiriman terlalu besar (HTTP 413). Sistem akan mengecilkan ukuran otomatis atau kirim bertahap per halaman.';
  }
  if (status === 429) {
    return 'Kuota permintaan Gemini AI gratis sedang padat sesaat (HTTP 429). Tunggu beberapa detik lalu klik Coba Lagi Smart AI.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return `Server Gemini AI sedang sibuk sementara (HTTP ${status}). Silakan klik Coba Lagi dalam beberapa detik.`;
  }
  if (status && status >= 400) {
    return `Permintaan ke endpoint Gemini AI gagal (HTTP ${status}). Silakan klik Coba Lagi Smart AI.`;
  }

  const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
  return `Koneksi jaringan ke endpoint Gemini AI terputus sementara${detail}. Pastikan koneksi stabil lalu klik Coba Lagi Smart AI (Gratis).`;
}

export interface RetryAiFetchOptions {
  url: string;
  init: RequestInit;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  retryOn504?: boolean;
  fetchImpl?: typeof fetch;
  extraOrigins?: string[];
  onRetry?: (attempt: number, reason: string) => void;
}

export interface RetryAiFetchResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  rawText: string;
  errorMessage?: string;
  wasTimeoutOrNetwork: boolean;
  wasPayloadTooLarge: boolean;
  wasHtmlFallback: boolean;
}

/**
 * Executes a JSON request against Free-Tier Google Gemini endpoints with automatic
 * multi-origin endpoint discovery (`window.location.origin`, `VITE_API_BASE_URL`, shared
 * Cloud Run backend), cross-origin CORS support, HTML-fallback detection, bounded timeouts,
 * and exponential-backoff retries.
 */
export async function fetchAiJsonWithRetry<T>(
  opts: RetryAiFetchOptions
): Promise<RetryAiFetchResult<T>> {
  const {
    url,
    init,
    timeoutMs = 36_000,
    maxRetries = 2,
    baseDelayMs = 650,
    retryOn504 = true,
    fetchImpl = fetch,
    extraOrigins = [],
    onRetry,
  } = opts;

  const candidates = resolveAiEndpointUrls(url, extraOrigins);
  let lastStatus = 0;
  let lastData: T | null = null;
  let lastRawText = '';
  let lastErr: unknown = null;
  let lastWasHtml = false;
  let lastServerMsg: string | undefined;

  let candidateIdx = 0;
  let sameHostRetry = 0;
  let totalAttempts = 0;
  const maxTotalAttempts = candidates.length + Math.max(0, maxRetries) * Math.min(candidates.length, 2) + 2;

  while (candidateIdx < candidates.length && totalAttempts < maxTotalAttempts) {
    totalAttempts += 1;
    const baseTarget = candidates[candidateIdx] || url;
    const targetOrigin = normalizeHttpOrigin(baseTarget);
    const targetUrl = sameHostRetry > 0 ? appendCacheBust(baseTarget) : baseTarget;
    const crossOrigin = isCrossOriginRequest(targetUrl);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const externalSignal = init.signal;
    const onExternalAbort = () => controller?.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller?.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const mergedHeaders: Record<string, string> = {
        Accept: 'application/json',
        ...((init.headers as Record<string, string> | undefined) || {}),
      };
      const res = await fetchImpl(targetUrl, {
        cache: 'no-store',
        ...init,
        credentials: crossOrigin ? 'omit' : init.credentials ?? 'same-origin',
        headers: mergedHeaders,
        signal: controller ? controller.signal : init.signal,
      });
      if (timer !== null) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);

      lastStatus = res.status;
      const parsed = await safeParseResponseJson<T & { error?: string }>(res);
      lastData = parsed.data;
      lastRawText = parsed.rawText;
      lastWasHtml = parsed.isHtmlResponse;
      lastServerMsg =
        parsed.data && typeof parsed.data === 'object' && typeof parsed.data.error === 'string'
          ? parsed.data.error
          : undefined;

      if (res.ok && !parsed.isHtmlResponse && parsed.data !== null) {
        if (targetOrigin) {
          setPreferredAiOrigin(targetOrigin);
        }
        return {
          ok: true,
          status: res.status,
          data: parsed.data,
          rawText: parsed.rawText,
          wasTimeoutOrNetwork: false,
          wasPayloadTooLarge: false,
          wasHtmlFallback: false,
        };
      }

      const isMissingEndpointOrHtml =
        res.status === 404 ||
        res.status === 405 ||
        res.status === 501 ||
        parsed.isHtmlResponse;

      if (isMissingEndpointOrHtml) {
        if (targetOrigin && preferredAiOrigin === targetOrigin) {
          setPreferredAiOrigin(null);
        }
        if (candidateIdx + 1 < candidates.length) {
          onRetry?.(
            totalAttempts,
            parsed.isHtmlResponse ? 'beralih ke server AI utama' : `endpoint HTTP ${res.status}, beralih server`
          );
          candidateIdx += 1;
          sameHostRetry = 0;
          continue;
        }
        if (parsed.isHtmlResponse && sameHostRetry < maxRetries) {
          sameHostRetry += 1;
          onRetry?.(sameHostRetry, 'cache/proxy HTML');
          await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, sameHostRetry - 1)));
          continue;
        }
        return {
          ok: false,
          status: res.status,
          data: parsed.data,
          rawText: parsed.rawText,
          errorMessage: formatAiConnectionError(null, res.status, lastServerMsg, parsed.isHtmlResponse),
          wasTimeoutOrNetwork: parsed.isHtmlResponse,
          wasPayloadTooLarge: res.status === 413,
          wasHtmlFallback: parsed.isHtmlResponse,
        };
      }

      if ((res.status === 401 || res.status === 403) && crossOrigin && candidateIdx + 1 < candidates.length) {
        if (targetOrigin && preferredAiOrigin === targetOrigin) {
          setPreferredAiOrigin(null);
        }
        candidateIdx += 1;
        sameHostRetry = 0;
        continue;
      }

      const retryableStatus =
        res.status === 429 ||
        res.status === 500 ||
        res.status === 502 ||
        res.status === 503 ||
        (retryOn504 && res.status === 504);

      if (retryableStatus && sameHostRetry < maxRetries) {
        sameHostRetry += 1;
        onRetry?.(sameHostRetry, `HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, sameHostRetry - 1)));
        continue;
      }

      if (retryableStatus && candidateIdx + 1 < candidates.length) {
        candidateIdx += 1;
        sameHostRetry = 0;
        continue;
      }

      return {
        ok: false,
        status: res.status,
        data: parsed.data,
        rawText: parsed.rawText,
        errorMessage: formatAiConnectionError(null, res.status, lastServerMsg, false),
        wasTimeoutOrNetwork: res.status === 502 || res.status === 503 || res.status === 504,
        wasPayloadTooLarge: res.status === 413,
        wasHtmlFallback: false,
      };
    } catch (err) {
      if (timer !== null) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      lastErr = err;
      // Do NOT allow an HTTP 404/HTML response from a skipped static candidate to mask a later network/CORS failure
      lastStatus = 0;
      lastData = null;
      lastRawText = '';
      lastWasHtml = false;
      lastServerMsg = undefined;

      if (externalSignal?.aborted) {
        break;
      }

      if (targetOrigin && preferredAiOrigin === targetOrigin) {
        setPreferredAiOrigin(null);
      }

      // Immediate failover when hitting CORS/connection-refused on a candidate host
      if (!isAbortOrTimeoutError(err) && candidateIdx + 1 < candidates.length) {
        onRetry?.(totalAttempts, 'beralih server AI cadangan');
        candidateIdx += 1;
        sameHostRetry = 0;
        continue;
      }

      if (sameHostRetry < maxRetries) {
        sameHostRetry += 1;
        const reason = isAbortOrTimeoutError(err) ? 'timeout' : 'jaringan';
        onRetry?.(sameHostRetry, reason);
        await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, sameHostRetry - 1)));
        continue;
      }

      if (candidateIdx + 1 < candidates.length) {
        candidateIdx += 1;
        sameHostRetry = 0;
        continue;
      }
      break;
    }
  }

  return {
    ok: false,
    status: lastStatus,
    data: lastData,
    rawText: lastRawText,
    errorMessage: formatAiConnectionError(lastErr, lastStatus || undefined, lastServerMsg, lastWasHtml),
    wasTimeoutOrNetwork: true,
    wasPayloadTooLarge: lastStatus === 413,
    wasHtmlFallback: lastWasHtml,
  };
}

export interface GeminiEndpointStatus {
  reachable: boolean;
  configured: boolean;
  liteReady: boolean;
  hydrogenReady: boolean;
  statusCode: number;
}

/**
 * Checks whether the Free-Tier Google Gemini backend endpoints are reachable and configured.
 */
export async function checkGeminiEndpointStatus(
  fetchImpl: typeof fetch = fetch
): Promise<GeminiEndpointStatus> {
  try {
    const res = await fetchAiJsonWithRetry<{
      configured?: boolean;
      liteReady?: boolean;
      hydrogenReady?: boolean;
    }>({
      url: '/api/gemini/status',
      init: { method: 'GET' },
      timeoutMs: 6_000,
      maxRetries: 1,
      baseDelayMs: 300,
      fetchImpl,
    });
    if (!res.ok || !res.data) {
      return {
        reachable: false,
        configured: false,
        liteReady: false,
        hydrogenReady: false,
        statusCode: res.status,
      };
    }
    return {
      reachable: true,
      configured: Boolean(res.data.configured),
      liteReady: Boolean(res.data.liteReady),
      hydrogenReady: Boolean(res.data.hydrogenReady),
      statusCode: res.status,
    };
  } catch {
    return {
      reachable: false,
      configured: false,
      liteReady: false,
      hydrogenReady: false,
      statusCode: 0,
    };
  }
}

export interface GeminiExtractParams {
  content: string;
  images?: Array<{ mimeType: string; data: string }>;
  mataPelajaran: string;
  autoSolveMissingKeys?: boolean;
  fileName?: string | null;
  mimeType?: string | null;
}

export interface GeminiExtractResponse {
  questions?: ParsedQuestionDraft[];
  modelUsed?: string;
  chunksProcessed?: number;
  error?: string;
  warning?: string;
}

/**
 * Sends text/HTML/PDF/DOCX/image question payloads directly to the Free-Tier Google Gemini
 * extraction endpoint (`/api/gemini/parse-questions`) with automatic source format metadata.
 */
export function extractQuestionsWithGemini(
  params: GeminiExtractParams,
  options?: Pick<
    RetryAiFetchOptions,
    'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'retryOn504' | 'fetchImpl' | 'onRetry'
  >
): Promise<RetryAiFetchResult<GeminiExtractResponse>> {
  const detected = detectQuestionSourceFormat({
    fileName: params.fileName,
    mimeType: params.mimeType,
    content: params.content,
    imageCount: params.images?.length ?? 0,
  });

  return fetchAiJsonWithRetry<GeminiExtractResponse>({
    url: '/api/gemini/parse-questions',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: params.content,
        images: params.images || [],
        mataPelajaran: params.mataPelajaran,
        autoSolveMissingKeys: params.autoSolveMissingKeys ?? true,
        sourceFormat: detected.format,
      }),
    },
    timeoutMs: options?.timeoutMs ?? 65_000,
    maxRetries: options?.maxRetries ?? 2,
    baseDelayMs: options?.baseDelayMs ?? 650,
    retryOn504: options?.retryOn504,
    fetchImpl: options?.fetchImpl,
    onRetry: options?.onRetry,
  });
}

export interface GeminiGenerateParams {
  topik: string;
  mataPelajaran: string;
  kelas: string;
  jumlah: number;
  tipe: string;
  kesulitan: string;
  sertakanTabel: boolean;
}

export function generateQuestionsWithGemini(
  params: GeminiGenerateParams,
  options?: Pick<RetryAiFetchOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'fetchImpl' | 'onRetry'>
) {
  return fetchAiJsonWithRetry<{
    questions?: ParsedQuestionDraft[];
    modelUsed?: string;
    error?: string;
  }>({
    url: '/api/gemini/generate-questions',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    timeoutMs: options?.timeoutMs ?? 65_000,
    maxRetries: options?.maxRetries ?? 2,
    baseDelayMs: options?.baseDelayMs ?? 700,
    fetchImpl: options?.fetchImpl,
    onRetry: options?.onRetry,
  });
}

export function enhanceQuestionsWithGemini(
  params: {
    questions: ParsedQuestionDraft[];
    action: 'solve_keys' | 'upgrade_hots' | 'fix_formatting';
    mataPelajaran: string;
  },
  options?: Pick<RetryAiFetchOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'fetchImpl' | 'onRetry'>
) {
  return fetchAiJsonWithRetry<{
    questions?: ParsedQuestionDraft[];
    modelUsed?: string;
    error?: string;
    warning?: string;
  }>({
    url: '/api/gemini/enhance-questions',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    timeoutMs: options?.timeoutMs ?? 65_000,
    maxRetries: options?.maxRetries ?? 2,
    baseDelayMs: options?.baseDelayMs ?? 700,
    fetchImpl: options?.fetchImpl,
    onRetry: options?.onRetry,
  });
}

export function analyzeQuestionsWithGemini<TReview>(
  params: {
    mataPelajaran: string;
    items: unknown[];
  },
  options?: Pick<RetryAiFetchOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'fetchImpl' | 'onRetry'>
) {
  return fetchAiJsonWithRetry<{
    reviews?: TReview[];
    modelUsed?: string;
    warning?: string;
    error?: string;
  }>({
    url: '/api/gemini/analyze-questions',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    timeoutMs: options?.timeoutMs ?? 65_000,
    maxRetries: options?.maxRetries ?? 2,
    baseDelayMs: options?.baseDelayMs ?? 700,
    fetchImpl: options?.fetchImpl,
    onRetry: options?.onRetry,
  });
}

export function suggestEssayScoreWithGemini(
  params: {
    mataPelajaran: string;
    items: Array<{
      questionHtml: string;
      rubric?: string;
      studentAnswer: string;
      bobot?: number;
    }>;
  },
  options?: Pick<RetryAiFetchOptions, 'timeoutMs' | 'maxRetries' | 'baseDelayMs' | 'fetchImpl' | 'onRetry'>
) {
  return fetchAiJsonWithRetry<{
    suggestedPercent?: number;
    reason?: string;
    error?: string;
  }>({
    url: '/api/gemini/suggest-essay-score',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
    timeoutMs: options?.timeoutMs ?? 36_000,
    maxRetries: options?.maxRetries ?? 1,
    baseDelayMs: options?.baseDelayMs ?? 600,
    fetchImpl: options?.fetchImpl,
    onRetry: options?.onRetry,
  });
}

export function askTeacherTutorWithGemini(
  params: {
    message: string;
    history: Array<{ role: 'user' | 'model'; text: string }>;
  },
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }
) {
  return fetchAiJsonWithRetry<{ reply?: string; error?: string }>({
    url: '/api/gemini/tutor',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: options?.signal,
    },
    timeoutMs: options?.timeoutMs ?? 25_000,
    maxRetries: 1,
    baseDelayMs: 500,
    fetchImpl: options?.fetchImpl,
  });
}

export function sendPetAssistantWithGemini<TAction = unknown>(
  params: {
    message: string;
    history: Array<{ role: 'user' | 'model'; text: string }>;
    petType: string;
    appContext: unknown;
  },
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }
) {
  return fetchAiJsonWithRetry<{
    reply?: string;
    actions?: TAction[];
    error?: string;
  }>({
    url: '/api/gemini/pet-assistant',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: options?.signal,
    },
    timeoutMs: options?.timeoutMs ?? 25_000,
    maxRetries: 1,
    baseDelayMs: 500,
    fetchImpl: options?.fetchImpl,
  });
}
