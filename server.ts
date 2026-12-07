import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type FunctionDeclaration,
  type GenerateContentParameters,
  type Schema,
} from '@google/genai';
import {
  chunkArray,
  chunkHtmlForAi,
  extractBalancedJsonArray,
  extractBalancedJsonObject,
  normalizeAiQuestions,
  parseGeminiRetryDelayMs,
  stripHtmlBoilerplateForAi,
  tokenizeDataImages,
} from './src/utils/aiQuestionUtils.ts';
import type { ParsedQuestionDraft } from './src/utils/questionParser.ts';
import {
  buildPetSystemInstruction,
  isValidPetId,
  normalizePetActions,
  type PetAppContextSummary,
  type PetCharacterId,
  type PetClientAction,
} from './src/utils/virtualPetUtils.ts';
import {
  AsyncSemaphore,
  QueueFullError,
  SlidingWindowRateLimiter,
} from './src/utils/concurrencyUtils.ts';
import { APP_VERSION } from './src/config/version.ts';
import { computeRuntimeVersionManifest } from './buildHash.ts';

export { APP_VERSION };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '25mb' }));

// Allow cross-origin requests to public /api/* & /version.json so everyone can use AI features
// even when accessing the frontend via Shared App, Firebase Hosting, PWA, or custom domains.
app.use(['/api', '/version.json'], (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Cache-Control, X-Requested-With'
  );
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

let cachedGeminiKey: string | null = null;
let cachedGeminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    cachedGeminiKey = null;
    cachedGeminiClient = null;
    return null;
  }
  if (cachedGeminiClient && cachedGeminiKey === apiKey) {
    return cachedGeminiClient;
  }
  cachedGeminiKey = apiKey;
  cachedGeminiClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedGeminiClient;
}

const teacherAiSemaphore = new AsyncSemaphore(6, 50, 18_000);
const interactiveAiSemaphore = new AsyncSemaphore(8, 80, 15_000);

const teacherAiRateLimiter = new SlidingWindowRateLimiter(35, 60_000, 1000);
const petAiRateLimiter = new SlidingWindowRateLimiter(20, 60_000, 2000);

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function enforceAiRateLimit(
  req: express.Request,
  res: express.Response,
  limiter: SlidingWindowRateLimiter
): boolean {
  const result = limiter.consume(getClientIp(req));
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
    res.status(429).json({
      code: 'CLIENT_RATE_LIMIT',
      retryAfterSec: result.retryAfterSec,
      error: `Terlalu banyak permintaan dalam waktu singkat. Coba lagi dalam ${result.retryAfterSec} detik.`,
    });
    return false;
  }
  return true;
}

const QUESTION_ARRAY_SCHEMA: Schema = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      tipe: {
        type: Type.STRING,
        description: 'Salah satu dari: PG, PG_KOMPLEKS, BENAR_SALAH, ESAI',
      },
      pertanyaanHtml: {
        type: Type.STRING,
        description:
          'Badan soal lengkap dalam HTML bersih dalam BAHASA & AKSARA ASLI dokumen sumber (jangan diterjemahkan; pertahankan table, img, bold, italic, sub/sup, harakat Arab, dan <p dir="rtl"> untuk teks RTL)',
      },
      opsi: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description:
          'Daftar teks opsi jawaban bersih dalam bahasa/aksara asli tanpa awalan A./B./C./أ./ب./1./(A)',
      },
      kunciJawaban: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description:
          'Huruf indeks kunci kanonik (misal ["A"] atau ["A","C"]; opsi Arab أ/ب/ج/د dipetakan berurutan menjadi ["A"]/["B"]/["C"]/["D"]), atau ["Benar"]/["Salah"] untuk Benar-Salah (True-False/صواب-خطأ), atau rubrik jawaban dalam bahasa soal untuk ESAI',
      },
      bobot: {
        type: Type.NUMBER,
        description: 'Bobot nilai soal (misal 10 untuk PG/BS, 15 PG Kompleks, 20 Esai)',
      },
      kesulitan: {
        type: Type.STRING,
        description: 'Tingkat kesulitan: Mudah, Sedang, atau Sulit',
      },
      pembahasan: {
        type: Type.STRING,
        description: 'Penjelasan singkat 1 kalimat dalam bahasa yang sama dengan bahasa soal',
      },
      stemImageBoxes: {
        type: Type.ARRAY,
        items: {
          type: Type.ARRAY,
          items: { type: Type.NUMBER },
        },
        description:
          'Khusus input GAMBAR/FOTO/PDF: koordinat bounding box [ymin, xmin, ymax, xmax] skala 0-1000 untuk setiap gambar/diagram/grafik/ilustrasi visual yang ada di dalam PERTANYAAN soal ini (kosong [] bila pertanyaan hanya teks). Pasangkan dengan tag <img src="__CBT_VIS_STEM_0__"> di pertanyaanHtml.',
      },
      optionImageBoxes: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            optionIndex: {
              type: Type.INTEGER,
              description: 'Indeks opsi 0-based: 0=A, 1=B, 2=C, 3=D, 4=E',
            },
            box: {
              type: Type.ARRAY,
              items: { type: Type.NUMBER },
              description:
                'Koordinat [ymin, xmin, ymax, xmax] skala 0-1000 area gambar/diagram yang berada pada pilihan jawaban tersebut',
            },
          },
          required: ['optionIndex', 'box'],
        },
        description:
          'Khusus input GAMBAR/FOTO/PDF: koordinat bounding box gambar/diagram/bentuk/simbol visual yang berada di dalam PILIHAN JAWABAN (opsi A..E). Pasangkan optionIndex=0 dengan <img src="__CBT_VIS_OPT_0__"> pada opsi[0], dst.',
      },
    },
    required: ['tipe', 'pertanyaanHtml', 'opsi', 'kunciJawaban'],
  },
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatGeminiErrorMessage(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const rawMsg = err instanceof Error ? err.message : String(err || '');
  const upper = rawMsg.toUpperCase();

  if (upper.includes('API_KEY_INVALID') || upper.includes('PERMISSION_DENIED') || upper.includes('403')) {
    return {
      status: 403,
      code: 'API_KEY_INVALID',
      message:
        'Kunci API Gemini server tidak valid atau belum memiliki izin. Periksa GEMINI_API_KEY di panel Settings > Secrets.',
    };
  }
  if (upper.includes('PERDAY') || upper.includes('GENERATEREQUESTSPERDAY') || upper.includes('PER DAY')) {
    return {
      status: 429,
      code: 'DAILY_QUOTA_EXHAUSTED',
      message:
        'Batas permintaan harian model AI gratis sedang penuh sesaat. Sistem mencoba model cadangan gratis atau silakan coba kembali beberapa saat lagi.',
    };
  }
  if (upper.includes('RESOURCE_EXHAUSTED') || upper.includes('429')) {
    return {
      status: 429,
      code: 'RATE_LIMIT',
      message: 'Permintaan ke AI terlalu padat sesaat. Tunggu beberapa detik lalu coba ulang.',
    };
  }
  if (upper.includes('TIMEOUT') || upper.includes('DEADLINE_EXCEEDED')) {
    return {
      status: 504,
      code: 'TIMEOUT',
      message:
        'Proses AI melebihi batas waktu karena halaman dokumen sangat padat. Sistem akan membagi bagian lebih kecil atau silakan kirim ulang.',
    };
  }
  if (upper.includes('UNAVAILABLE') || upper.includes('503') || upper.includes('HIGH DEMAND')) {
    return {
      status: 503,
      code: 'UNAVAILABLE',
      message:
        'Layanan Gemini AI sedang mengalami lonjakan trafik sementara. Silakan klik ulang dalam beberapa detik.',
    };
  }
  if (err instanceof QueueFullError) {
    return {
      status: 503,
      code: 'QUEUE_BUSY',
      message: err.message || 'Antrean AI server sedang padat. Silakan coba lagi beberapa detik.',
    };
  }
  if (upper.includes('NOT_FOUND') || upper.includes('404')) {
    return {
      status: 502,
      code: 'MODEL_NOT_FOUND',
      message: 'Model AI yang diminta tidak tersedia. Hubungi administrator server.',
    };
  }
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: rawMsg || 'Gagal menghubungi layanan Gemini AI.',
  };
}

function runWithAbortTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`TIMEOUT: ${label} melebihi batas waktu ${ms}ms`));
    }, ms);
    fn(controller.signal).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isModelNotFoundError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toUpperCase();
  return msg.includes('NOT_FOUND') || msg.includes('404') || msg.includes('MODEL_NOT_FOUND');
}

function isRetryableGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toUpperCase();
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.includes('TIMEOUT') ||
    msg.includes('ABORT') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('FETCH FAILED') ||
    msg.includes('INTERNAL')
  );
}

interface ResilienceCallOptions {
  contents: GenerateContentParameters['contents'];
  systemInstruction: string;
  jsonSchema?: Schema;
  tools?: GenerateContentParameters['config'] extends { tools?: infer T } ? T : unknown[];
  preferMinimalLite?: boolean;
}

const modelBackoffUntilMs: Record<string, number> = {};

// Lightweight in-memory TTL cache (30 min, max 150 entries) so repeated parses/queries use 0 API quota
const AI_CACHE_TTL_MS = 30 * 60 * 1000;
const AI_CACHE_MAX_ENTRIES = 150;
const aiResponseCache = new Map<string, { expiresAt: number; payload: unknown }>();

function makeAiCacheKey(namespace: string, data: unknown): string {
  return `${namespace}:${crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
}

function getCachedAiResponse<T>(key: string): T | null {
  const entry = aiResponseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    aiResponseCache.delete(key);
    return null;
  }
  return entry.payload as T;
}

function setCachedAiResponse(key: string, payload: unknown): void {
  if (aiResponseCache.size >= AI_CACHE_MAX_ENTRIES) {
    const oldestKey = aiResponseCache.keys().next().value;
    if (oldestKey) aiResponseCache.delete(oldestKey);
  }
  aiResponseCache.set(key, {
    expiresAt: Date.now() + AI_CACHE_TTL_MS,
    payload,
  });
}

/**
 * Calls Gemini using the high-throughput Free Tier model (`gemini-3.1-flash-lite`) as primary
 * to avoid daily 20-request ceilings on `gemini-4-hydrogen`, with AbortSignal timeouts and
 * secondary model fallback only if the primary free-tier model is transiently unavailable.
 */
async function callGeminiWithResilience(
  ai: GoogleGenAI,
  opts: ResilienceCallOptions,
  lane: 'teacher' | 'interactive' = 'teacher'
) {
  const semaphore = lane === 'interactive' ? interactiveAiSemaphore : teacherAiSemaphore;
  const release = await semaphore.acquire();
  try {
    return await executeGeminiWithResilience(ai, opts);
  } finally {
    release();
  }
}

async function executeGeminiWithResilience(ai: GoogleGenAI, opts: ResilienceCallOptions) {
  const startedAt = Date.now();
  const now = startedAt;
  const liteInBackoff = now < (modelBackoffUntilMs['gemini-3.1-flash-lite'] || 0);
  const hydrogenInBackoff = now < (modelBackoffUntilMs['gemini-4-hydrogen'] || 0);

  const litePlan = {
    model: 'gemini-3.1-flash-lite',
    retries: 1,
    timeoutMs: 24_000,
    thinkingLevel: opts.preferMinimalLite ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
  };
  const hydrogenPlan = {
    model: 'gemini-4-hydrogen',
    retries: 0,
    timeoutMs: 28_000,
    thinkingLevel: ThinkingLevel.LOW,
  };

  const modelPlans: Array<typeof litePlan> = [];
  if (!liteInBackoff) {
    modelPlans.push(litePlan);
    if (!hydrogenInBackoff) modelPlans.push(hydrogenPlan);
  } else if (!hydrogenInBackoff) {
    modelPlans.push(hydrogenPlan);
  } else {
    modelPlans.push({ ...litePlan, retries: 0 });
  }

  let lastErr: unknown = null;

  for (let pIdx = 0; pIdx < modelPlans.length; pIdx++) {
    const plan = modelPlans[pIdx];
    const hasNextModel = pIdx < modelPlans.length - 1;

    for (let attempt = 0; attempt <= plan.retries; attempt++) {
      // Keep total server latency strictly bounded well within client/proxy request windows
      if (attempt > 0 && Date.now() - startedAt > 18_000) {
        break;
      }
      try {
        const response = await runWithAbortTimeout(
          (abortSignal) => {
            const config: Record<string, unknown> = {
              systemInstruction: opts.systemInstruction,
              thinkingConfig: { thinkingLevel: plan.thinkingLevel },
              abortSignal,
            };
            if (opts.jsonSchema) {
              config.responseMimeType = 'application/json';
              config.responseSchema = opts.jsonSchema;
            }
            if (opts.tools && opts.tools.length > 0) {
              config.tools = opts.tools;
            }
            return ai.models.generateContent({
              model: plan.model,
              contents: opts.contents,
              config,
            });
          },
          plan.timeoutMs,
          plan.model
        );

        return { response, modelUsed: plan.model };
      } catch (err) {
        lastErr = err;
        const errText = err instanceof Error ? err.message : String(err);
        const upperErr = errText.toUpperCase();

        if (isModelNotFoundError(err)) {
          modelBackoffUntilMs[plan.model] = Date.now() + 5 * 60_000;
          if (hasNextModel) {
            console.info(`[Gemini] ${plan.model} tidak tersedia sementara, beralih ke model cadangan.`);
            break;
          }
          throw err;
        }

        if (!isRetryableGeminiError(err)) {
          throw err;
        }
        const isQuotaExhausted =
          upperErr.includes('RESOURCE_EXHAUSTED') || upperErr.includes('429');

        if (isQuotaExhausted) {
          const isDaily =
            upperErr.includes('PERDAY') ||
            upperErr.includes('GENERATEREQUESTSPERDAY') ||
            upperErr.includes('PER DAY');
          const parsedDelay = parseGeminiRetryDelayMs(err);
          const effectiveBackoff = isDaily ? parsedDelay : Math.min(parsedDelay, 12_000);
          modelBackoffUntilMs[plan.model] = Date.now() + effectiveBackoff;

          if (!isDaily && attempt < plan.retries && effectiveBackoff <= 12_000) {
            await sleep(Math.min(2000, Math.max(800, effectiveBackoff / 4)));
            continue;
          }
          if (hasNextModel) {
            console.info(`[Gemini] ${plan.model} kuota terbatas, beralih ke model cadangan.`);
            break;
          }
          break;
        }

        const isTimeoutErr =
          upperErr.includes('TIMEOUT') ||
          upperErr.includes('DEADLINE_EXCEEDED') ||
          upperErr.includes('ABORT');

        if (!isTimeoutErr && attempt < plan.retries && Date.now() - startedAt <= 18_000) {
          console.info(
            `[Gemini] ${plan.model} percobaan ${attempt + 1} gagal (${errText}), mencoba ulang...`
          );
          await sleep(500 * Math.pow(2, attempt));
        } else {
          if (hasNextModel) {
            console.info(`[Gemini] ${plan.model} gagal (${errText}), beralih ke model cadangan.`);
          }
          break;
        }
      }
    }
  }

  throw lastErr;
}

const VERSION_SNAPSHOT_CACHE_TTL_MS = 5_000;
const MAX_SSE_CLIENTS = 300;
let cachedVersionSnapshot: ReturnType<typeof computeRuntimeVersionManifest> | null = null;
let cachedVersionAtMs = 0;

function computeVersionSnapshot(forceRefresh = false): {
  version: string;
  buildId: string;
  buildHash: string;
  schemaVersion: number;
  builtAt?: string;
} {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedVersionSnapshot &&
    now - cachedVersionAtMs < VERSION_SNAPSHOT_CACHE_TTL_MS
  ) {
    return cachedVersionSnapshot;
  }
  const fresh = computeRuntimeVersionManifest(__dirname, process.env.NODE_ENV === 'production');
  cachedVersionSnapshot = fresh;
  cachedVersionAtMs = now;
  return fresh;
}

let lastBroadcastSnapshot = computeVersionSnapshot(true);
const versionSseClients = new Set<express.Response>();

function broadcastVersionChangeIfChanged() {
  const next = computeVersionSnapshot(true);
  if (
    next.version === lastBroadcastSnapshot.version &&
    next.buildHash === lastBroadcastSnapshot.buildHash
  ) {
    return;
  }
  lastBroadcastSnapshot = next;
  const payload = `event: version\ndata: ${JSON.stringify(next)}\n\n`;
  for (const client of versionSseClients) {
    if (client.writableEnded || client.destroyed) {
      versionSseClients.delete(client);
      continue;
    }
    try {
      client.write(payload);
    } catch {
      versionSseClients.delete(client);
    }
  }
}

let watchDebounceTimer: NodeJS.Timeout | null = null;
function scheduleVersionCheck(filename?: string | Buffer | null) {
  const name = filename ? String(filename) : '';
  if (name.endsWith('.test.ts') || name.endsWith('.test.tsx')) return;
  cachedVersionAtMs = 0;
  if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
  watchDebounceTimer = setTimeout(() => {
    broadcastVersionChangeIfChanged();
  }, 250);
}

try {
  const srcDir = path.resolve(__dirname, 'src');
  if (fs.existsSync(srcDir)) {
    fs.watch(srcDir, { recursive: true }, (_ev, file) => scheduleVersionCheck(file));
  }
  for (const singleFile of ['index.html', 'server.ts', 'vite.config.ts', 'buildHash.ts']) {
    const full = path.resolve(__dirname, singleFile);
    if (fs.existsSync(full)) {
      fs.watch(full, () => scheduleVersionCheck(singleFile));
    }
  }
  const distDir = path.resolve(__dirname, 'dist');
  if (fs.existsSync(distDir)) {
    fs.watch(distDir, (_ev, file) => scheduleVersionCheck(file));
  }
} catch {
  // Some virtual filesystems do not support recursive fs.watch; /api/version polling remains active
}

function sendVersionManifest(_req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const snap = computeVersionSnapshot();
  lastBroadcastSnapshot = snap;
  res.json({
    version: snap.version,
    buildId: snap.buildId,
    buildHash: snap.buildHash,
    schemaVersion: snap.schemaVersion,
    builtAt: snap.builtAt,
    serverTime: new Date().toISOString(),
  });
}

// Fast standalone health & version manifest endpoints (no editor session required)
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const snap = computeVersionSnapshot();
  res.json({
    ok: true,
    status: 'ready',
    version: snap.version,
    buildHash: snap.buildHash,
    serverTime: new Date().toISOString(),
  });
});

app.get('/api/version', sendVersionManifest);
app.get('/version.json', sendVersionManifest);

// Purge stale browser HTTP disk caches cleanly WITHOUT wiping localStorage/IndexedDB
app.get('/api/purge-http-cache', (_req, res) => {
  res.setHeader('Clear-Site-Data', '"cache"');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const snap = computeVersionSnapshot();
  res.json({
    purged: true,
    version: snap.version,
    buildHash: snap.buildHash,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/version-stream', (req, res) => {
  if (versionSseClients.size >= MAX_SSE_CLIENTS) {
    res.status(503).json({ error: 'Terlalu banyak koneksi pemantau versi aktif.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const snap = computeVersionSnapshot();
  lastBroadcastSnapshot = snap;
  res.write(`event: version\ndata: ${JSON.stringify(snap)}\n\n`);

  versionSseClients.add(res);
  const keepalive = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(keepalive);
      versionSseClients.delete(res);
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(keepalive);
      versionSseClients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepalive);
    versionSseClients.delete(res);
  });
});

function sendGeminiStatus(_req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const apiKey = process.env.GEMINI_API_KEY;
  const configured = Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
  const now = Date.now();
  res.json({
    configured,
    liteReady: configured && now >= (modelBackoffUntilMs['gemini-3.1-flash-lite'] || 0),
    hydrogenReady: configured && now >= (modelBackoffUntilMs['gemini-4-hydrogen'] || 0),
    freeModels: ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
  });
}

app.get('/api/gemini/status', sendGeminiStatus);
app.get('/api/gemini/health', sendGeminiStatus);

// Server-side Smart AI Multimodal Question Parser (HTML/Word/PDF/Images + Chunking + Auto-Solve)
app.post('/api/gemini/parse-questions', async (req, res) => {
  req.setTimeout?.(95_000);
  res.setTimeout?.(95_000);
  if (!enforceAiRateLimit(req, res, teacherAiRateLimiter)) return;
  try {
    const {
      content = '',
      images = [],
      assets: clientAssets = {},
      mataPelajaran = 'Umum',
      autoSolveMissingKeys = true,
      sourceFormat = 'auto',
    } = req.body as {
      content?: string;
      images?: Array<{ mimeType: string; data: string }>;
      assets?: Record<string, string>;
      mataPelajaran?: string;
      autoSolveMissingKeys?: boolean;
      sourceFormat?: string;
    };

    const validImages = Array.isArray(images)
      ? images.filter(
          (img) =>
            img &&
            typeof img.mimeType === 'string' &&
            typeof img.data === 'string' &&
            img.data.length > 0
        )
      : [];

    if (!content.trim() && validImages.length === 0) {
      res.status(400).json({ error: 'Konten soal atau gambar tidak boleh kosong.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        code: 'API_KEY_MISSING',
        error: 'GEMINI_API_KEY belum terkonfigurasi di Settings > Secrets.',
      });
      return;
    }

    const { cleanedHtml, assets: tokenizedAssets } = tokenizeDataImages(content);
    const mergedAssets: Record<string, string> = {
      ...(clientAssets && typeof clientAssets === 'object' ? clientAssets : {}),
      ...tokenizedAssets,
    };
    const compactHtml = stripHtmlBoilerplateForAi(cleanedHtml);

    const cacheKey = makeAiCacheKey('parse', {
      compactHtml,
      assetKeys: Object.keys(mergedAssets),
      imageHashes: validImages.map((img) => `${img.mimeType}:${img.data.length}:${img.data.slice(0, 64)}`),
      mataPelajaran,
      autoSolveMissingKeys,
    });
    const cachedParse = getCachedAiResponse<{ questions: ParsedQuestionDraft[]; modelUsed: string; chunksProcessed: number }>(cacheKey);
    if (cachedParse) {
      res.json({
        ...cachedParse,
        questions: normalizeAiQuestions(cachedParse.questions, mergedAssets),
        cached: true,
      });
      return;
    }

    const chunks = compactHtml ? chunkHtmlForAi(compactHtml, 2400) : [];
    const formatHint =
      sourceFormat && sourceFormat !== 'auto'
        ? `Format sumber terdeteksi otomatis: ${String(sourceFormat).toUpperCase()}. `
        : '';
    const systemInstruction =
      'Anda adalah pakar ekstraktor & konverter soal CBT multibahasa universal yang mampu membaca dan mengekstrak soal dalam BAHASA DAN AKSARA APA PUN (Indonesia, Inggris, Arab berharakat/RTL, Jawa/Sunda/daerah, Jepang/Mandarin/Korea, Prancis/Jerman/Spanyol/Turki, hingga notasi matematika/sains) serta SEGALA FORMAT dokumen. ' +
      formatHint +
      'ATURAN BAHASA WAJIB: Pertahankan 100% bahasa asli, ejaan, aksara, diakritik, harakat Arab, dan tanda baca pada pertanyaanHtml dan opsi — DILARANG menerjemahkan soal ke bahasa lain. Untuk paragraf/tabel berbahasa RTL (Arab, Urdu, Ibrani), pertahankan atau tambahkan atribut dir="rtl" pada tag <p>/<div dir="rtl">. ' +
      'Anda mampu membaca soal dari: HTML Microsoft Word (<ol>/<li>, nested list, tabel tata letak 2 kolom), Excel/CSV/TSV berbentuk tabel dengan header bahasa apa pun, PDF teks maupun foto/scan dokumen, Markdown, JSON/XML, RTF, hingga teks mentah dengan penomoran Latin (1., (1), Question 1), Arab-Indik (١., ٢.), CJK (第1题, 1、), atau tanpa penomoran, opsi sebaris/bertingkat (A./B./C., أ./ب./ج., ١./٢./٣., ア/イ/ウ), kunci jawaban di akhir dokumen (Kunci Jawaban / Answer Key / مفتاح الإجابة / 答案), maupun tanda bintang/bold. ' +
      'Selalu pertahankan HTML tabel DATA soal (<table>, <thead>, <tbody>, <tr>, <th>, <td>), tag gambar (<img src="__CBT_IMG_...">) baik pada pertanyaanHtml MAUPUN di dalam elemen array opsi[], serta <b>/<strong>/<i>/<sub>/<sup>. ' +
      'Jika input berupa GAMBAR/FOTO/SCAN dan terdapat gambar/diagram/ilustrasi/grafik baik pada bagian soal maupun di dalam pilihan jawaban A–E, deteksi koordinat bounding box [ymin, xmin, ymax, xmax] (skala 0–1000) pada stemImageBoxes dan optionImageBoxes agar sistem otomatis memotong gambar ke masing-masing soal/opsi! ' +
      'Opsi jawaban WAJIB bersih tanpa awalan (hapus A./B./أ./ب./1./Ａ.) dan dipetakan berurutan menjadi opsi[0]=A, opsi[1]=B, opsi[2]=C, opsi[3]=D, opsi[4]=E. Konversikan huruf kunci non-Latin ke huruf indeks kanonik A..E (misal أ→A, ب→B, ج→C, د→D, هـ→E), atau ["Benar"]/["Salah"] untuk tipe True-False/Benar-Salah/صواب-خطأ/Vrai-Faux. Tulis pembahasan dalam bahasa yang sama dengan bahasa soal.';

    const allExtracted: ParsedQuestionDraft[] = [];
    let primaryModelUsed = 'gemini-3.1-flash-lite';
    let partialWarning: string | undefined;
    const isHybridSinglePage = chunks.length === 1 && validImages.length > 0 && validImages.length <= 2;
    const totalBatches = isHybridSinglePage
      ? 1
      : chunks.length + validImages.length;

    // Hybrid mode: when a PDF page or mixed paste provides BOTH extracted text AND page image(s) together
    if (isHybridSinglePage) {
      const imageParts = validImages.map((img) => ({
        inlineData: { mimeType: img.mimeType, data: img.data },
      }));
      const hybridPrompt = {
        parts: [
          ...imageParts,
          {
            text: `Ekstrak seluruh butir soal ujian dalam bahasa & aksara asli dokumen (Mata Pelajaran: ${mataPelajaran}) dari kombinasi teks dokumen dan gambar halaman terlampir secara lengkap, tidak duplikat, dan presisi.
Aturan wajib:
1. Pertahankan BAHASA ASLI dokumen (Indonesia, Inggris, Arab berharakat, CJK, Eropa, atau campuran) tanpa menerjemahkannya; gunakan dir="rtl" pada <p dir="rtl"> untuk teks Arab/RTL.
2. Gunakan gambar halaman sebagai acuan visual (tata letak 2 kolom, tabel, rumus pecahan, grafik, atau aksara non-Latin), dan gunakan teks dokumen di bawah untuk akurasi ejaan.
3. Rekonstruksi tabel data soal ke HTML <table><thead>...<tbody>...</table>. Pertahankan gambar inline (<img src="__CBT_IMG_...">) di pertanyaanHtml MAUPUN di dalam opsi[] serta <sub>/<sup>.
4. DETEKSI GAMBAR PADA SOAL & PILIHAN JAWABAN: Jika pada gambar halaman terdapat diagram/ilustrasi/foto/bangun datar/grafik di bagian soal, isi stemImageBoxes (array koordinat [ymin, xmin, ymax, xmax] 0-1000) dan sisipkan <img src="__CBT_VIS_STEM_0__"> di pertanyaanHtml. Jika gambar terdapat pada pilihan jawaban (A/B/C/D/E), isi optionImageBoxes ({ optionIndex: 0..4, box: [ymin, xmin, ymax, xmax] }) dan sisipkan <img src="__CBT_VIS_OPT_0__"> (sesuai optionIndex) ke opsi[optionIndex] tanpa prefix A./B.! Jangan crop paragraf teks biasa.
5. Pisahkan tiap soal menjadi objek terpisah, bersihkan opsi dari prefix apa pun (A./B./C./أ./ب./1.), petakan berurutan opsi[0]=A..opsi[4]=E, klasifikasikan tipe secara akurat ("PG", "PG_KOMPLEKS", "BENAR_SALAH", "ESAI").
6. ${
              autoSolveMissingKeys
                ? 'Ekstrak kunci jawaban jika tertera (ubah penanda non-Latin seperti أ/ب/ج/د ke indeks kanonik A/B/C/D atau True/صحيح→Benar, False/خطأ→Salah), atau analisis soal secara cermat untuk mengisi kunciJawaban yang tepat beserta pembahasan 1 kalimat dalam bahasa soal dan tingkat kesulitan.'
                : 'Ekstrak kunci jawaban jika tertulis di dokumen atau gambar dan petakan tepat ke huruf indeks A..E atau Benar/Salah.'
            }

Teks Dokumen Pendukung:
${chunks[0]}`,
          },
        ],
      };

      const { response, modelUsed } = await callGeminiWithResilience(ai, {
        contents: hybridPrompt,
        systemInstruction,
        jsonSchema: QUESTION_ARRAY_SCHEMA,
        preferMinimalLite: true,
      });
      primaryModelUsed = modelUsed;
      const parsedRaw = extractBalancedJsonArray(response.text ?? '[]');
      allExtracted.push(...normalizeAiQuestions(parsedRaw, mergedAssets));
    } else {
      // 1. Parse text/HTML/spreadsheet/document chunks
      if (chunks.length > 0) {
        for (let i = 0; i < chunks.length; i++) {
          if (i > 0) await sleep(120);
          const chunkText = chunks[i];
          const promptText = `Ekstrak seluruh butir soal ujian dalam bahasa & aksara asli sumber (Mata Pelajaran: ${mataPelajaran}, Bagian ${i + 1} dari ${chunks.length}) dari konten berikut.

Aturan wajib:
1. Pertahankan 100% BAHASA & AKSARA ASLI soal dan opsi (Indonesia, Inggris, Arab berharakat, Jawa/Sunda, Mandarin/Jepang/Korea, Eropa, dll) — JANGAN diterjemahkan! Gunakan <p dir="rtl"> untuk paragraf Arab/RTL.
2. Deteksi soal dalam format & bahasa apa saja: bernomor (1., (1), 1), Soal 1, Question 1, ١., 第1题), TIDAK bernomor/paragraf terpisah, tabel spreadsheet/Excel/HTML berbahasa apa pun, daftar Word <ol>/<li>, opsi vertikal maupun sebaris ("A. ... B. ...", "أ. ... ب. ..."), hingga format Benar/Salah (True/False, صواب/خطأ, Vrai/Faux) atau Esai/Uraian.
3. Pertahankan seluruh tag HTML tabel DATA soal (<table>...</table>), gambar (<img src="__CBT_IMG_...">) baik di dalam pertanyaanHtml MAUPUN di dalam opsi[] jika opsi mengandung gambar/tabel, bacaan stimulus, daftar pernyataan di badan soal, harakat Arab, serta <sub>/<sup>! JANGAN ubah placeholder __CBT_IMG_N__.
4. Jika ada tabel tata letak khusus opsi atau kolom spreadsheet opsi, ekstrak menjadi array opsi bersih (tanpa huruf/angka awalan A./B./أ./ب./1., namun TETAP pertahankan <img src="__CBT_IMG_..."> atau <sub>/<sup> di dalam opsi) dan hapus opsi tersebut dari pertanyaanHtml.
5. Jika ada bagian Kunci Jawaban di akhir dokumen (Kunci Jawaban / Answer Key / مفتاح الإجابة / 答案) atau kolom Kunci pada tabel, cocokkan ke soal terkait dan JANGAN jadikan bagian Kunci sebagai soal terpisah.
6. Klasifikasikan tipe secara akurat: "PG" (1 jawaban benar), "PG_KOMPLEKS" (>1 jawaban benar), "BENAR_SALAH" (opsi ["Benar", "Salah"]), atau "ESAI".
7. ${
            autoSolveMissingKeys
              ? 'Ekstrak kunci jawaban jika tertulis dan petakan ke indeks kanonik A..E (atau Benar/Salah); JIKA dokumen belum mencantumkan kunci jawaban, analisis soalnya secara cerdas dan isikan kunciJawaban (huruf indeks yang tepat) beserta pembahasan singkat 1 kalimat dalam bahasa yang sama dengan soal!'
              : 'Ekstrak kunci jawaban sesuai teks sumber dan petakan tepat ke huruf indeks A..E (opsi[0]=A, opsi[1]=B, dst).'
          }
8. Isikan tingkat kesulitan ("Mudah" | "Sedang" | "Sulit") dan pembahasan 1 kalimat ringkas dalam bahasa soal.

Konten Sumber:
${chunkText}`;

          try {
            const { response, modelUsed } = await callGeminiWithResilience(ai, {
              contents: promptText,
              systemInstruction,
              jsonSchema: QUESTION_ARRAY_SCHEMA,
              preferMinimalLite: true,
            });
            primaryModelUsed = modelUsed;
            const parsedRaw = extractBalancedJsonArray(response.text ?? '[]');
            allExtracted.push(...normalizeAiQuestions(parsedRaw, mergedAssets));
          } catch (chunkErr) {
            if (allExtracted.length > 0) {
              partialWarning = `Sebagian dokumen berhenti di bagian ${i + 1}/${chunks.length}: ${formatGeminiErrorMessage(chunkErr).message}`;
              break;
            }
            throw chunkErr;
          }
        }
      }

      // 2. Parse multimodal Vision images (photo/screenshot/scanned PDF pages) 1 image per call for speed & reliability
      if (validImages.length > 0 && !partialWarning) {
        for (let i = 0; i < validImages.length; i++) {
          if (i > 0 || chunks.length > 0) await sleep(120);
          const img = validImages[i];
          const visionPrompt = {
            parts: [
              {
                inlineData: {
                  mimeType: img.mimeType,
                  data: img.data,
                },
              },
              {
                text: `Baca dan ekstrak seluruh butir soal ujian dalam bahasa & aksara asli gambar (Mata Pelajaran: ${mataPelajaran}) dari gambar / foto / halaman scan terlampir secara lengkap dan presisi dalam format apa pun yang terlihat pada gambar.
Aturan:
1. Pertahankan BAHASA ASLI soal & opsi (Arab berharakat, Inggris, Mandarin, Jepang, Korea, Eropa, Indonesia, atau daerah) — JANGAN diterjemahkan! Gunakan <p dir="rtl"> untuk teks Arab/RTL.
2. Jika terdapat tabel pada gambar, rekonstruksi menjadi tag HTML <table><thead>...<tbody>...</table> yang rapi di dalam pertanyaanHtml.
3. DETEKSI GAMBAR PADA SOAL & PILIHAN JAWABAN (WAJIB):
   - Jika terdapat gambar, diagram, grafik, ilustrasi, bangun geometri, rangkaian listrik, peta, atau gambar alat pada BAGIAN PERTANYAAN soal: masukkan koordinat ketat [ymin, xmin, ymax, xmax] (skala 0–1000) gambar tersebut ke stemImageBoxes dan sisipkan <img src="__CBT_VIS_STEM_0__"> (indeks 0, 1, dst) pada posisi yang sesuai di pertanyaanHtml.
   - Jika terdapat gambar, diagram, grafik, simbol visual, atau foto di dalam PILIHAN JAWABAN (opsi A/B/C/D/E): masukkan { optionIndex: 0..4, box: [ymin, xmin, ymax, xmax] } (0=A, 1=B, dst; koordinat tepat melingkupi gambar opsi tanpa teks huruf "A."/"B." jika terpisah) ke optionImageBoxes dan sisipkan <img src="__CBT_VIS_OPT_0__"> (sesuai optionIndex) di opsi[optionIndex] bersama keterangan teksnya bila ada.
   - Jangan mengisi stemImageBoxes/optionImageBoxes untuk teks paragraf biasa tanpa gambar/diagram.
4. Pertahankan aksara non-Latin, harakat, rumus, pecahan, pangkat (<sup>/<sub>), dan tanda baca secara akurat.
5. Pisahkan setiap butir soal (meski 2 kolom, bertabel, tulisan tangan, atau ketikan), bersihkan opsi dari prefix (A./B./أ./ب./1.) dan petakan berurutan ke opsi[0]=A..opsi[4]=E, deteksi tipe (PG, PG_KOMPLEKS, BENAR_SALAH, ESAI).
6. ${
                  autoSolveMissingKeys
                    ? 'Jika kunci jawaban tidak tertulis pada gambar, kerjakan soal secara teliti untuk mengisi kunciJawaban terbaik (huruf indeks kanonik A..E atau Benar/Salah) beserta pembahasan 1 kalimat dalam bahasa soal dan tingkat kesulitan.'
                    : 'Ekstrak kunci jawaban jika tertera pada gambar dan petakan tepat ke huruf indeks A..E atau Benar/Salah.'
                }`,
              },
            ],
          };

          try {
            const { response, modelUsed } = await callGeminiWithResilience(ai, {
              contents: visionPrompt,
              systemInstruction,
              jsonSchema: QUESTION_ARRAY_SCHEMA,
              preferMinimalLite: true,
            });
            primaryModelUsed = modelUsed;
            const parsedRaw = extractBalancedJsonArray(response.text ?? '[]');
            allExtracted.push(...normalizeAiQuestions(parsedRaw, mergedAssets));
          } catch (visionErr) {
            if (allExtracted.length > 0) {
              partialWarning = `Ekstraksi gambar berhenti di gambar ke-${i + 1}: ${formatGeminiErrorMessage(visionErr).message}`;
              break;
            }
            throw visionErr;
          }
        }
      }
    }

    // Store tokenized placeholder form in cache when assets came from client so cache stays light & reusable
    const cacheQuestions =
      Object.keys(mergedAssets).length > 0
        ? allExtracted.map((q) => {
            let html = q.pertanyaanHtml;
            let tokenizedOpsi = Array.isArray(q.opsi) ? [...q.opsi] : [];
            for (const [tok, uri] of Object.entries(mergedAssets)) {
              html = html.split(uri).join(tok);
              tokenizedOpsi = tokenizedOpsi.map((o) => o.split(uri).join(tok));
            }
            return { ...q, pertanyaanHtml: html, opsi: tokenizedOpsi };
          })
        : allExtracted;

    if (!partialWarning && cacheQuestions.length > 0) {
      setCachedAiResponse(cacheKey, {
        questions: cacheQuestions,
        modelUsed: primaryModelUsed,
        chunksProcessed: totalBatches,
      });
    }

    res.json({
      questions: allExtracted,
      modelUsed: primaryModelUsed,
      chunksProcessed: totalBatches,
      ...(partialWarning ? { warning: partialWarning } : {}),
    });
  } catch (err) {
    const { status, code, message } = formatGeminiErrorMessage(err);
    const logFn = status === 504 ? console.warn : console.error;
    logFn('Gemini parse-questions error:', err instanceof Error ? err.message : err);
    res.status(status).json({ error: message, code });
  }
});

// Server-side AI Automatic Question Generator for Teachers & Super Admin
app.post('/api/gemini/generate-questions', async (req, res) => {
  req.setTimeout?.(95_000);
  res.setTimeout?.(95_000);
  if (!enforceAiRateLimit(req, res, teacherAiRateLimiter)) return;
  try {
    const {
      topik,
      mataPelajaran = 'Umum',
      kelas = 'VIII',
      jumlah = 5,
      tipe = 'CAMPURAN',
      kesulitan = 'Campuran',
      sertakanTabel = true,
    } = req.body as {
      topik?: string;
      mataPelajaran?: string;
      kelas?: string;
      jumlah?: number;
      tipe?: string;
      kesulitan?: string;
      sertakanTabel?: boolean;
    };

    if (!topik || !topik.trim()) {
      res.status(400).json({ error: 'Topik, materi, atau teks bacaan tidak boleh kosong.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'GEMINI_API_KEY belum terkonfigurasi di Settings > Secrets.',
      });
      return;
    }

    const count = Math.min(20, Math.max(1, Number(jumlah) || 5));
    const tipeInstruction =
      tipe === 'CAMPURAN'
        ? 'Campuran proporsional antara PG (Pilihan Ganda 4 opsi), PG_KOMPLEKS (lebih dari 1 jawaban benar), BENAR_SALAH, dan ESAI.'
        : `Semua soal bertipe "${tipe}".`;

    const promptText = `Buatlah tepat ${count} butir soal ujian CBT berkualitas tinggi untuk Madrasah Tsanawiyah (MTs Nurul Hijrah).

Spesifikasi:
- Mata Pelajaran: ${mataPelajaran}
- Sasaran Kelas: ${kelas}
- Topik / Kompetensi / Materi Sumber: ${topik.trim()}
- Distribusi Tipe Soal: ${tipeInstruction}
- Tingkat Kesulitan: ${kesulitan}
- Stimulus Tabel / Bacaan: ${
      sertakanTabel
        ? 'Sertakan minimal 1–2 soal berbasis stimulus teks bacaan kontekstual atau tabel HTML (<table>...</table>) yang relevan dan mendidik.'
        : 'Gunakan kalimat soal yang lugas dan jelas.'
    }

Aturan Penulisan Wajib:
1. Gunakan bahasa yang sesuai dengan mata pelajaran dan topik input (misalnya Bahasa Inggris jika topik/mapel Bahasa Inggris, Bahasa Arab berharakat dengan <p dir="rtl"> jika topik/mapel Bahasa Arab, Bahasa Jawa/daerah atau bahasa lain jika diminta, serta Bahasa Indonesia baku untuk mapel umum). Untuk mata pelajaran keagamaan/Arab, sertakan kutipan ayat/hadis/istilah Arab berharakat yang benar bila relevan.
2. Opsi jawaban PG/PG_KOMPLEKS berisi 4 pilihan (atau 5 bila perlu) yang masuk akal, setara panjangnya, dan TIDAK mengandung awalan "A. ", "B. ", "أ. ", atau angka.
3. Pastikan kunciJawaban 100% akurat secara keilmuan: ["A"]..["D"] untuk PG, ["A","C"] untuk PG_KOMPLEKS, ["Benar"] atau ["Salah"] untuk BENAR_SALAH, dan rubrik jawaban lengkap untuk ESAI.
4. Sertakan pembahasan ringkas (dalam bahasa yang sama dengan soal) dan tingkat kesulitan ("Mudah", "Sedang", atau "Sulit") di setiap soal.`;

    const { response, modelUsed } = await callGeminiWithResilience(ai, {
      contents: promptText,
      systemInstruction:
        'Anda adalah tim penyusun soal asesmen multibahasa & AKMI/Madrasah profesional yang ahli menyusun soal kontekstual, HOTS, akurat secara konsep dalam bahasa apa pun yang diminta, dan rapi dalam format HTML CBT.',
      jsonSchema: QUESTION_ARRAY_SCHEMA,
    });

    const parsedRaw = extractBalancedJsonArray(response.text ?? '[]');
    const questions = normalizeAiQuestions(parsedRaw);

    res.json({ questions, modelUsed });
  } catch (err) {
    console.error('Gemini generate-questions error:', err);
    const { status, message } = formatGeminiErrorMessage(err);
    res.status(status).json({ error: message });
  }
});

// Server-side AI Question Enhancer (Verify/Auto-Solve Keys, Upgrade to HOTS, or Polish Formatting)
app.post('/api/gemini/enhance-questions', async (req, res) => {
  req.setTimeout?.(95_000);
  res.setTimeout?.(95_000);
  if (!enforceAiRateLimit(req, res, teacherAiRateLimiter)) return;
  try {
    const {
      questions = [],
      action = 'solve_keys',
      mataPelajaran = 'Umum',
    } = req.body as {
      questions?: ParsedQuestionDraft[];
      action?: 'solve_keys' | 'upgrade_hots' | 'fix_formatting';
      mataPelajaran?: string;
    };

    if (!Array.isArray(questions) || questions.length === 0) {
      res.status(400).json({ error: 'Tidak ada daftar soal untuk disempurnakan AI.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'GEMINI_API_KEY belum terkonfigurasi di Settings > Secrets.',
      });
      return;
    }

    const enhanceCacheKey = makeAiCacheKey('enhance', { action, mataPelajaran, questions });
    const cachedEnhance = getCachedAiResponse<{ questions: ParsedQuestionDraft[]; modelUsed: string }>(enhanceCacheKey);
    if (cachedEnhance) {
      res.json({ ...cachedEnhance, cached: true });
      return;
    }

    const actionPromptMap = {
      solve_keys:
        'Periksa ulang kebenaran ilmiah setiap soal, perbaiki atau lengkapi kunciJawaban jika salah/kurang tepat, tentukan kesulitan (Mudah/Sedang/Sulit), dan tambahkan pembahasan singkat dalam bahasa asli masing-masing soal. JANGAN menerjemahkan soal atau mengubah gambar (<img src="__CBT_IMG_...">) serta dir="rtl".',
      upgrade_hots:
        'Tingkatkan kualitas soal-soal berikut menjadi soal berbasis penalaran / HOTS (Higher Order Thinking Skills) dengan stimulus kontekstual atau studi kasus yang menarik DALAM BAHASA ASLI MASING-MASING SOAL (boleh menambah tabel HTML jika memperkuat analisis), sambil tetap menjaga topik inti, aksara/bahasa asli, gambar (<img src="__CBT_IMG_...">), tipe soal, kunciJawaban yang valid, dan pembahasan dalam bahasa soal.',
      fix_formatting:
        'Rapikan ejaan, tata bahasa, harakat/diakritik, dan tanda baca SESUAI BAHASA ASLI masing-masing soal (DILARANG menerjemahkan soal Inggris/Arab/daerah/CJK ke bahasa Indonesia!), rapikan format HTML (<sub>/<sup>/<table>/dir="rtl"), bersihkan opsi dari prefix ganda, dan pastikan kunciJawaban konsisten dengan tipe soal tanpa menghilangkan gambar (<img src="__CBT_IMG_...">).',
    };

    const chunkSize = 6;
    const enhancedAll: ParsedQuestionDraft[] = [];
    let lastModelUsed = '';
    let partialWarning: string | undefined;

    for (let offset = 0; offset < questions.length; offset += chunkSize) {
      if (offset > 0) await sleep(150);
      const slice = questions.slice(offset, offset + chunkSize);
      const combinedAssets: Record<string, string> = {};
      let imgCounter = 0;
      const remapFragment = (rawFragment: string): string => {
        const { cleanedHtml, assets } = tokenizeDataImages(rawFragment || '');
        let remapped = stripHtmlBoilerplateForAi(cleanedHtml);
        for (const [oldTok, uri] of Object.entries(assets)) {
          const newTok = `__CBT_IMG_${imgCounter++}__`;
          combinedAssets[newTok] = uri;
          remapped = remapped.split(oldTok).join(newTok);
        }
        return remapped;
      };
      const sanitizedForAi = slice.map((q, idx) => ({
        index: offset + idx + 1,
        tipe: q.tipe,
        pertanyaanHtml: remapFragment(q.pertanyaanHtml || ''),
        opsi: Array.isArray(q.opsi) ? q.opsi.map((opt) => remapFragment(opt || '')) : [],
        kunciJawaban: q.kunciJawaban,
        bobot: q.bobot,
      }));

      const promptText = `Mata Pelajaran: ${mataPelajaran}
Tugas Penyempurnaan AI: ${actionPromptMap[action] || actionPromptMap.solve_keys}

Daftar Soal Input (JSON):
${JSON.stringify(sanitizedForAi)}`;

      try {
        const { response, modelUsed } = await callGeminiWithResilience(ai, {
          contents: promptText,
          systemInstruction:
            'Anda adalah editor ahli bank soal CBT multibahasa. Pertahankan bahasa dan aksara asli setiap soal (jangan diterjemahkan), kembalikan seluruh soal dengan urutan yang sama dalam format JSON terstruktur, menjaga semua tag <img src="__CBT_IMG_..."> dan atribut dir="rtl" secara utuh.',
          jsonSchema: QUESTION_ARRAY_SCHEMA,
        });

        lastModelUsed = modelUsed;
        const parsedRaw = extractBalancedJsonArray(response.text ?? '[]');
        const normalizedSlice = normalizeAiQuestions(parsedRaw, combinedAssets);
        if (normalizedSlice.length > 0) {
          enhancedAll.push(...normalizedSlice);
          if (normalizedSlice.length < slice.length) {
            enhancedAll.push(...slice.slice(normalizedSlice.length));
          }
        } else {
          enhancedAll.push(...slice);
        }
      } catch (batchErr) {
        if (enhancedAll.length > 0) {
          enhancedAll.push(...questions.slice(offset));
          partialWarning = `Sebagian soal disempurnakan hingga nomor ${offset}: ${formatGeminiErrorMessage(batchErr).message}`;
          break;
        }
        throw batchErr;
      }
    }

    const responsePayload = {
      questions: enhancedAll,
      modelUsed: lastModelUsed,
      ...(partialWarning ? { warning: partialWarning } : {}),
    };
    if (!partialWarning && enhancedAll.length > 0) {
      setCachedAiResponse(enhanceCacheKey, responsePayload);
    }
    res.json(responsePayload);
  } catch (err) {
    console.error('Gemini enhance-questions error:', err instanceof Error ? err.message : err);
    const { status, message } = formatGeminiErrorMessage(err);
    res.status(status).json({ error: message });
  }
});

// Server-side AI Essay Auto-Grading Assistant for Teachers & Super Admin
app.post('/api/gemini/suggest-essay-score', async (req, res) => {
  if (!enforceAiRateLimit(req, res, teacherAiRateLimiter)) return;
  try {
    const { mataPelajaran = 'Umum', items = [] } = req.body as {
      mataPelajaran?: string;
      items?: Array<{
        questionHtml: string;
        rubric?: string;
        studentAnswer: string;
        bobot?: number;
      }>;
    };

    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Tidak ada jawaban esai untuk dinilai.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Layanan AI belum tersedia di server.',
      });
      return;
    }

    const cleanedItems = items.map((it, i) => ({
      nomor: i + 1,
      soal: stripHtmlBoilerplateForAi(it.questionHtml || '').replace(/<[^>]+>/g, ' ').trim(),
      pedomanKunci: it.rubric || '(Tidak ada pedoman tertulis, nilai berdasarkan ketepatan konsep)',
      jawabanSiswa: it.studentAnswer || '(Kosong / tidak dijawab)',
      bobot: it.bobot || 20,
    }));

    const cacheKey = makeAiCacheKey('essay-grade', { mataPelajaran, cleanedItems });
    const cached = getCachedAiResponse<{ suggestedPercent: number; reason: string }>(cacheKey);
    if (cached) {
      res.json({ ...cached, cached: true });
      return;
    }

    const { response } = await callGeminiWithResilience(ai, {
      contents: `Nilai jawaban esai siswa berikut untuk mata pelajaran ${mataPelajaran}.
Berikan skor persentase keseluruhan (0 sampai 100) yang adil, objektif, dan proporsional terhadap bobot masing-masing soal, serta alasan evaluasi ringkas (1–2 kalimat) untuk guru.

Data Jawaban Esai:
${JSON.stringify(cleanedItems)}`,
      systemInstruction:
        'Anda adalah guru madrasah senior yang objektif dan bijaksana dalam mengoreksi jawaban esai siswa.',
      jsonSchema: {
        type: Type.OBJECT,
        properties: {
          suggestedPercent: {
            type: Type.NUMBER,
            description: 'Skor persentase keseluruhan 0 sampai 100 (bilangan bulat)',
          },
          reason: {
            type: Type.STRING,
            description: 'Alasan evaluasi ringkas dalam 1–2 kalimat bahasa Indonesia',
          },
        },
        required: ['suggestedPercent', 'reason'],
      },
    });

    const parsed = extractBalancedJsonObject(response.text ?? '{}') || {};
    const safePercent = Math.max(0, Math.min(100, Math.round(Number(parsed.suggestedPercent) || 0)));
    const resultPayload = {
      suggestedPercent: safePercent,
      reason: String(parsed.reason || 'Evaluasi disarankan berdasarkan kesesuaian dengan konsep inti soal.'),
    };
    setCachedAiResponse(cacheKey, resultPayload);
    res.json(resultPayload);
  } catch (err) {
    console.error('Gemini suggest-essay-score error:', err instanceof Error ? err.message : err);
    const { status, message } = formatGeminiErrorMessage(err);
    res.status(status).json({ error: message });
  }
});

const QUESTION_ANALYSIS_SCHEMA: Schema = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING, description: 'ID unik soal persis seperti pada input' },
      kualitas: { type: Type.STRING, description: 'Salah satu dari: Baik, Perlu Revisi, Kritis' },
      levelKognitif: { type: Type.STRING, description: 'Salah satu dari: LOTS (C1-C2), MOTS (C3), HOTS (C4-C6)' },
      validitasKunci: { type: Type.STRING, description: 'Salah satu dari: Valid, Meragukan, Perlu Cek' },
      catatanAnalisis: { type: Type.STRING, description: 'Evaluasi singkat ketepatan kunci, kejelasan kalimat, dan kualitas pengecoh (1-2 kalimat)' },
      saranPerbaikan: { type: Type.STRING, description: 'Rekomendasi perbaikan konkret dan praktis untuk guru (1 kalimat)' },
    },
    required: ['id', 'kualitas', 'levelKognitif', 'validitasKunci', 'catatanAnalisis', 'saranPerbaikan'],
  },
};

// Server-side Free-Tier AI Pedagogical Question Item Analyzer
app.post('/api/gemini/analyze-questions', async (req, res) => {
  req.setTimeout?.(95_000);
  res.setTimeout?.(95_000);
  if (!enforceAiRateLimit(req, res, teacherAiRateLimiter)) return;
  try {
    const { mataPelajaran = 'Umum', items = [] } = req.body as {
      mataPelajaran?: string;
      items?: Array<{
        id: string;
        nomor?: number;
        tipe: string;
        pertanyaanHtml: string;
        opsi: string[];
        kunciJawaban: string[];
        bobot?: number;
        stats?: {
          totalResponden?: number;
          correctPercent?: number | null;
          tingkatKesukaranP?: number | null;
          dayaPembedaD?: number | null;
        };
      }>;
    };

    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Tidak ada butir soal untuk dianalisis.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'GEMINI_API_KEY belum terkonfigurasi di Settings > Secrets. Analisis Psikometrik & Kualitas Lokal tetap aktif gratis tanpa API key.',
      });
      return;
    }

    const compactItems = items.map((it, idx) => {
      const { cleanedHtml } = tokenizeDataImages(it.pertanyaanHtml || '');
      const cleanQuestion = stripHtmlBoilerplateForAi(cleanedHtml).slice(0, 1200);
      return {
        id: String(it.id),
        nomor: it.nomor ?? idx + 1,
        tipe: it.tipe,
        pertanyaan: cleanQuestion,
        opsi: Array.isArray(it.opsi) ? it.opsi : [],
        kunciJawaban: Array.isArray(it.kunciJawaban) ? it.kunciJawaban : [],
        ...(it.stats && (it.stats.totalResponden ?? 0) > 0 ? { statistikSiswa: it.stats } : {}),
      };
    });

    const analyzeCacheKey = makeAiCacheKey('analyze', { mataPelajaran, compactItems });
    const cachedAnalyze = getCachedAiResponse<{
      reviews: Array<Record<string, string>>;
      modelUsed: string;
    }>(analyzeCacheKey);
    if (cachedAnalyze) {
      res.json({ ...cachedAnalyze, cached: true });
      return;
    }

    const batches = chunkArray(compactItems, 10);
    const allReviews: Array<Record<string, string>> = [];
    let lastModelUsed = 'gemini-3.1-flash-lite';
    let partialWarning: string | undefined;

    for (let bIdx = 0; bIdx < batches.length; bIdx++) {
      if (bIdx > 0) await sleep(150);
      const batch = batches[bIdx];
      const promptText = `Analisis kualitas pedagogis & validitas kunci jawaban untuk butir soal Mata Pelajaran ${mataPelajaran} (dalam bahasa & aksara apa pun) berikut.
Jika tersedia "statistikSiswa" (persentase benar, tingkat kesukaran P, daya pembeda D), pertimbangkan temuan empiris tersebut saat menilai apakah kunci jawaban tepat atau pengecoh kurang berfungsi.

Daftar Soal:
${JSON.stringify(batch)}`;

      try {
        const { response, modelUsed } = await callGeminiWithResilience(ai, {
          contents: promptText,
          systemInstruction:
            'Anda adalah pakar evaluasi pendidikan & penelaah butir soal multibahasa (Indonesia, Inggris, Arab, daerah, CJK, Eropa). Berikan analisis ringkas, akurat secara keilmuan, jujur terhadap kunci jawaban, dan kembalikan JSON array sesuai schema.',
          jsonSchema: QUESTION_ANALYSIS_SCHEMA,
        });
        lastModelUsed = modelUsed;
        const parsed = extractBalancedJsonArray(response.text ?? '[]');
        for (const row of parsed) {
          if (!row || typeof row !== 'object') continue;
          const r = row as Record<string, unknown>;
          const id = String(r.id || '').trim();
          if (!id) continue;
          const rawQual = String(r.kualitas || '');
          const kualitas = rawQual.includes('Kritis')
            ? 'Kritis'
            : rawQual.includes('Revisi')
              ? 'Perlu Revisi'
              : 'Baik';
          const rawCog = String(r.levelKognitif || '');
          const levelKognitif = rawCog.includes('HOTS')
            ? 'HOTS (C4-C6)'
            : rawCog.includes('MOTS')
              ? 'MOTS (C3)'
              : 'LOTS (C1-C2)';
          const rawVal = String(r.validitasKunci || '');
          const validitasKunci = rawVal.includes('Cek')
            ? 'Perlu Cek'
            : rawVal.includes('Meragukan')
              ? 'Meragukan'
              : 'Valid';
          allReviews.push({
            id,
            kualitas,
            levelKognitif,
            validitasKunci,
            catatanAnalisis: String(r.catatanAnalisis || 'Analisis selesai.').trim(),
            saranPerbaikan: String(r.saranPerbaikan || 'Pertahankan kualitas soal.').trim(),
          });
        }
      } catch (batchErr) {
        if (allReviews.length > 0) {
          partialWarning = `Sebagian analisis AI berhenti pada kelompok soal ke-${bIdx + 1}: ${formatGeminiErrorMessage(batchErr).message}`;
          break;
        }
        throw batchErr;
      }
    }

    const payload = {
      reviews: allReviews,
      modelUsed: lastModelUsed,
      ...(partialWarning ? { warning: partialWarning } : {}),
    };
    if (!partialWarning && allReviews.length > 0) {
      setCachedAiResponse(analyzeCacheKey, payload);
    }
    res.json(payload);
  } catch (err) {
    console.error('Gemini analyze-questions error:', err instanceof Error ? err.message : err);
    const { status, message } = formatGeminiErrorMessage(err);
    res.status(status).json({ error: message });
  }
});

// Server-side Interactive Teacher Guide Assistant using @google/genai (with resilience & cache)
app.post('/api/gemini/tutor', async (req, res) => {
  if (!enforceAiRateLimit(req, res, petAiRateLimiter)) return;
  try {
    const { message, history } = req.body as {
      message?: string;
      history?: Array<{ role: 'user' | 'model'; text: string }>;
    };

    if (!message || !message.trim()) {
      res.status(400).json({ error: 'Pertanyaan tidak boleh kosong.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Layanan AI server sedang tidak aktif. Gunakan panduan langkah cepat bawaan.',
      });
      return;
    }

    const trimmedMsg = message.trim().slice(0, 1500);
    const tutorCacheKey = makeAiCacheKey('tutor', { trimmedMsg });
    if (!history || history.length <= 2) {
      const cachedReply = getCachedAiResponse<{ reply: string }>(tutorCacheKey);
      if (cachedReply) {
        res.json({ ...cachedReply, cached: true });
        return;
      }
    }

    const contextPrompt = (Array.isArray(history) ? history : [])
      .slice(-6)
      .map((h) => `${h.role === 'user' ? 'Guru' : 'Asisten'}: ${String(h.text || '').slice(0, 800)}`)
      .join('\n');

    const { response } = await callGeminiWithResilience(
      ai,
      {
        contents: contextPrompt ? `${contextPrompt}\nGuru: ${trimmedMsg}` : trimmedMsg,
      systemInstruction: `Anda adalah "Asisten AI CBT MTs Nurul Hijrah", mentor yang sangat ramah, sabar, dan jelas untuk guru madrasah pemula.
Jawab pertanyaan seputar cara menggunakan aplikasi CBT MTs Nurul Hijrah:
1. Menu "Data Modul / Bank Soal": membuat soal Pilihan Ganda (A-E), Pilihan Ganda Kompleks (banyak jawaban benar), Benar/Salah, dan Esai, serta tombol merah "Kosongkan Bank Soal" yang aman karena jadwal tes menyimpan snapshot soal sendiri.
2. Menu "Import Soal AI": mendukung upload .docx (Word + tabel & gambar), .pdf (teks maupun scan foto), gambar/screenshot soal (.png/.jpg), copy-paste Word, serta generator soal otomatis dari topik dengan kunci jawaban & pembahasan AI.
3. Menu "Data Tes / Jadwal Ujian": pilih soal dari bank soal, tentukan kelas & durasi, aktifkan tes, lalu bagikan Token Ujian (6 karakter) kepada siswa.
4. Menu "Live Monitoring Ujian": pantau video & audio siswa secara langsung seperti Zoom (default bisu agar tidak tabrakan, klik Unmute untuk dengar satu siswa, Spotlight untuk perbesar, dan Kirim Peringatan untuk bunyikan alarm di layar siswa).
5. Menu "Hasil Tes & Koreksi Esai": lihat nilai PG otomatis, gunakan "Saran Nilai Esai AI" atau input manual nilai Esai, tinjau riwayat pelanggaran keluar aplikasi, dan ekspor ke Excel/PDF.
Gunakan bahasa Indonesia yang sopan, terstruktur dengan poin bernomor singkat, dan mudah diikuti guru pemula.`,
      },
      'interactive'
    );

    const reply = response.text || 'Maaf, tidak ada jawaban yang dihasilkan.';
    if (!history || history.length <= 2) {
      setCachedAiResponse(tutorCacheKey, { reply });
    }
    res.json({ reply });
  } catch (err) {
    console.error('Gemini tutor error:', err);
    const { status, message } = formatGeminiErrorMessage(err);
    res.status(status).json({ error: message });
  }
});

const PET_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'switch_portal',
    description: 'Pindahkan halaman pengguna ke portal siswa, guru, atau admin.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        role: {
          type: Type.STRING,
          description: 'Portal tujuan: siswa, guru, atau admin',
        },
      },
      required: ['role'],
    },
  },
  {
    name: 'navigate_tab',
    description:
      'Buka tab atau menu spesifik di Portal Guru (analitik, bank-soal, import, jadwal, monitoring, hasil) atau Portal Admin (ringkasan, mapel, kelas, guru, bank-jadwal, ai-import, monitoring, rekap).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tab: {
          type: Type.STRING,
          description: 'ID tab tujuan sesuai portal aktif',
        },
      },
      required: ['tab'],
    },
  },
  {
    name: 'change_pet_character',
    description:
      'Ubah bentuk hewan peliharaan virtual asisten menjadi Kucing (cat), Burung Hantu (owl), Gajah Mini (elephant), atau Rubah/Anjing (fox).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        pet: {
          type: Type.STRING,
          description: 'Salah satu dari: cat, owl, elephant, fox',
        },
      },
      required: ['pet'],
    },
  },
  {
    name: 'set_pet_visibility',
    description: 'Sembunyikan atau tampilkan asisten hewan peliharaan mengambang di layar.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        visible: {
          type: Type.BOOLEAN,
          description: 'false untuk menyembunyikan pet, true untuk menampilkan kembali',
        },
      },
      required: ['visible'],
    },
  },
  {
    name: 'open_qr_install',
    description: 'Buka jendela Kode QR untuk install aplikasi PWA di HP siswa atau guru.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'open_create_question',
    description: 'Buka formulir modal Tambah Soal Baru secara langsung di Data Modul / Bank Soal.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'export_exam_results',
    description: 'Ekspor rekap nilai ujian siswa ke file Excel (.xlsx) sekarang juga.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mataPelajaran: {
          type: Type.STRING,
          description: 'Opsional: filter nama mata pelajaran tertentu',
        },
      },
    },
  },
  {
    name: 'export_google_sheets',
    description: 'Buka jendela impor/sinkronisasi rekap nilai ujian siswa langsung ke Google Sheets.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mataPelajaran: {
          type: Type.STRING,
          description: 'Opsional: filter nama mata pelajaran tertentu',
        },
      },
    },
  },
  {
    name: 'create_subject',
    description: 'Tambahkan mata pelajaran baru ke sistem sekolah (khusus Admin yang sudah login).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        nama: { type: Type.STRING, description: 'Nama mata pelajaran baru' },
        kode: { type: Type.STRING, description: 'Kode singkat mapel, misal MTK atau BIN' },
      },
      required: ['nama', 'kode'],
    },
  },
  {
    name: 'create_class',
    description: 'Tambahkan rombongan belajar / kelas baru (khusus Admin yang sudah login).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        nama: { type: Type.STRING, description: 'Nama kelas, misal VII C atau IX Unggulan' },
        tingkat: { type: Type.STRING, description: 'Tingkat kelas, misal VII, VIII, atau IX' },
      },
      required: ['nama', 'tingkat'],
    },
  },
  {
    name: 'toggle_exam_schedule',
    description: 'Aktifkan atau nonaktifkan jadwal ujian berdasarkan nama mapel, judul ujian, atau token.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Nama mapel, judul ujian, atau token' },
        aktif: { type: Type.BOOLEAN, description: 'true untuk membuka jadwal, false untuk menutup' },
      },
      required: ['query'],
    },
  },
  {
    name: 'prefill_student_entry',
    description: 'Bantu isikan kolom formulir masuk ujian siswa (nama, kelas, mata pelajaran, atau token).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        namaSiswa: { type: Type.STRING, description: 'Nama lengkap siswa' },
        kelas: { type: Type.STRING, description: 'Kelas siswa, misal VII, VIII, IX' },
        mataPelajaran: { type: Type.STRING, description: 'Mata pelajaran ujian' },
        token: { type: Type.STRING, description: 'Token ujian jika diberikan pengguna' },
      },
    },
  },
  {
    name: 'generate_and_save_questions',
    description:
      'Buatkan butir soal ujian CBT berkualitas secara otomatis berdasarkan topik & mata pelajaran, lalu simpan ke Bank Soal bila Guru/Admin sedang login.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mataPelajaran: { type: Type.STRING, description: 'Nama mata pelajaran' },
        topik: { type: Type.STRING, description: 'Topik atau materi soal yang diminta' },
        jumlah: { type: Type.NUMBER, description: 'Jumlah butir soal (1 sampai 10)' },
        tipe: {
          type: Type.STRING,
          description: 'Tipe soal: PG, PG_KOMPLEKS, BENAR_SALAH, ESAI, atau CAMPURAN',
        },
        kesulitan: { type: Type.STRING, description: 'Mudah, Sedang, Sulit, atau Campuran' },
      },
      required: ['mataPelajaran', 'topik'],
    },
  },
  {
    name: 'run_pet_trick',
    description: 'Jalankan animasi lucu pada karakter hewan peliharaan (lompat senang, tidur, hujan hati/bintang, atau menari).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        trick: {
          type: Type.STRING,
          description: 'Salah satu dari: jump, sleep, hearts, dance',
        },
      },
      required: ['trick'],
    },
  },
];

// Universal AI Virtual Pet Assistant endpoint supporting free-form Q&A + live app command execution
app.post('/api/gemini/pet-assistant', async (req, res) => {
  if (!enforceAiRateLimit(req, res, petAiRateLimiter)) return;
  try {
    const {
      message,
      history = [],
      petType = 'cat',
      appContext,
    } = req.body as {
      message?: string;
      history?: Array<{ role: 'user' | 'model'; text: string }>;
      petType?: PetCharacterId;
      appContext?: Partial<PetAppContextSummary>;
    };

    if (!message || !message.trim()) {
      res.status(400).json({ error: 'Pesan untuk asisten hewan tidak boleh kosong.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'GEMINI_API_KEY belum terkonfigurasi di Settings > Secrets.',
      });
      return;
    }

    const activePet: PetCharacterId = isValidPetId(petType) ? petType : 'cat';
    const systemInstruction = buildPetSystemInstruction(activePet, appContext);
    const trimmedMsg = message.trim().slice(0, 1500);

    const conversationParts = [
      ...(Array.isArray(history) ? history.slice(-8) : []).map((h) => ({
        role: h.role === 'model' ? ('model' as const) : ('user' as const),
        parts: [{ text: String(h.text || '').slice(0, 800) }],
      })),
      { role: 'user' as const, parts: [{ text: trimmedMsg }] },
    ];

    const { response: turn1, modelUsed } = await callGeminiWithResilience(
      ai,
      {
        contents: conversationParts,
        systemInstruction,
        tools: [{ functionDeclarations: PET_FUNCTION_DECLARATIONS }],
      },
      'interactive'
    );

    const rawCalls = turn1.functionCalls || [];
    const clientActions: PetClientAction[] = normalizePetActions(
      rawCalls.map((fc) => ({
        name: fc.name,
        args: (fc.args || {}) as Record<string, unknown>,
      }))
    );

    const toolExecutionSummary: Array<{ id?: string; name: string; result: string }> = [];

    // Execute server-side question generation if AI invoked `generate_and_save_questions`
    for (const fc of rawCalls) {
      if (fc.name !== 'generate_and_save_questions') continue;
      if (appContext?.isExamLocked) {
        toolExecutionSummary.push({
          id: fc.id,
          name: fc.name,
          result: 'Ditolak karena siswa sedang berada di mode ujian aktif terkunci.',
        });
        continue;
      }
      const args = (fc.args || {}) as Record<string, unknown>;
      const targetSubject = String(
        args.mataPelajaran || appContext?.teacherSubject || appContext?.subjects?.[0] || 'Umum'
      ).trim();
      const topik = String(args.topik || trimmedMsg).trim();
      const jumlah = Math.min(10, Math.max(1, Number(args.jumlah) || 3));
      const tipe = String(args.tipe || 'PG').toUpperCase();
      const kesulitan = String(args.kesulitan || 'Sedang');

      const genPrompt = `Buatlah tepat ${jumlah} butir soal CBT MTs Nurul Hijrah.
Mata Pelajaran: ${targetSubject}
Topik: ${topik}
Tipe: ${tipe === 'CAMPURAN' ? 'Campuran PG, PG_KOMPLEKS, BENAR_SALAH, dan ESAI' : tipe}
Kesulitan: ${kesulitan}
Pastikan opsi bersih tanpa huruf A./B./C., kunciJawaban akurat, dan sertakan pembahasan ringkas.`;

      const { response: genRes } = await callGeminiWithResilience(ai, {
        contents: genPrompt,
        systemInstruction:
          'Anda adalah penyusun soal madrasah profesional. Hasilkan JSON array soal CBT berkualitas tinggi.',
        jsonSchema: QUESTION_ARRAY_SCHEMA,
      });

      const parsedRaw = extractBalancedJsonArray(genRes.text ?? '[]');
      const generated = normalizeAiQuestions(parsedRaw).map((q) => ({
        tipe: q.tipe,
        pertanyaanHtml: q.pertanyaanHtml,
        opsi: q.opsi,
        kunciJawaban: q.kunciJawaban,
        bobot: q.bobot || 10,
      }));

      if (generated.length > 0) {
        clientActions.push({
          type: 'save_generated_questions',
          mataPelajaran: targetSubject,
          questions: generated,
        });
        toolExecutionSummary.push({
          id: fc.id,
          name: fc.name,
          result: `Berhasil membuat ${generated.length} soal ${targetSubject} tentang "${topik}" dan mengirimnya ke aplikasi.`,
        });
      } else {
        toolExecutionSummary.push({
          id: fc.id,
          name: fc.name,
          result: 'Gagal memproduksi daftar soal dari topik tersebut.',
        });
      }
    }

    for (const fc of rawCalls) {
      if (!fc.name || fc.name === 'generate_and_save_questions') continue;
      toolExecutionSummary.push({
        id: fc.id,
        name: fc.name,
        result: `Perintah ${fc.name} telah diteruskan untuk dieksekusi di layar aplikasi.`,
      });
    }

    let replyText = (turn1.text || '').trim();

    const ranServerQuestionGen = rawCalls.some((fc) => fc.name === 'generate_and_save_questions');
    if (!replyText && rawCalls.length > 0) {
      if (ranServerQuestionGen) {
        const prevContent = turn1.candidates?.[0]?.content;
        if (prevContent) {
          try {
            const { response: turn2 } = await callGeminiWithResilience(
              ai,
              {
                contents: [
                  ...conversationParts,
                  prevContent,
                  {
                    role: 'user',
                    parts: toolExecutionSummary.map((item) => ({
                      functionResponse: {
                        ...(item.id ? { id: item.id } : {}),
                        name: item.name,
                        response: { result: item.result },
                      },
                    })),
                  },
                ],
                systemInstruction,
                tools: [{ functionDeclarations: PET_FUNCTION_DECLARATIONS }],
              },
              'interactive'
            );
            replyText = (turn2.text || '').trim();
          } catch {
            replyText = toolExecutionSummary.map((s) => s.result).join(' ');
          }
        }
      }
      if (!replyText) {
        replyText =
          clientActions.length > 0
            ? 'Siap! Perintahmu sudah langsung dijalankan di layar aplikasi.'
            : toolExecutionSummary.map((s) => s.result).join(' ');
      }
    }

    if (!replyText) {
      replyText =
        clientActions.length > 0
          ? 'Siap! Perintahmu sudah langsung dijalankan.'
          : 'Maaf, coba ulangi pertanyaan atau perintahmu dengan kalimat lain ya!';
    }

    res.json({
      reply: replyText,
      actions: clientActions,
      modelUsed,
    });
  } catch (err) {
    console.error('Gemini pet-assistant error:', err instanceof Error ? err.message : err);
    const { status, message } = formatGeminiErrorMessage(err);
    res.status(status).json({ error: message });
  }
});

// Guarantee unknown /api/* requests always receive JSON 404 instead of falling through to Vite SPA HTML
app.all('/api/*', (req, res) => {
  res.status(404).json({
    error: `Endpoint API tidak ditemukan: ${req.method} ${req.path}`,
    code: 'API_ROUTE_NOT_FOUND',
  });
});

// Always return clean JSON errors (never HTML) for /api/* middleware failures like 413 Payload Too Large
app.use('/api', (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const e = err as { status?: number; statusCode?: number; type?: string; message?: string };
  const status = e?.status || e?.statusCode || (e?.type === 'entity.too.large' ? 413 : 500);
  const message =
    status === 413
      ? 'Ukuran dokumen atau gambar terlalu besar untuk sekali kirim. Kirim bertahap per bagian.'
      : e?.message || 'Terjadi kesalahan pada server API.';
  res.status(status).json({ error: message, code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'API_ERROR' });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    // Serve a clean no-WebSocket /@vite/client module when HMR is disabled so the browser
    // never attempts failing ws://...:24678 HMR connections behind proxies or iframes.
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(`
const sheetsMap = new Map();
export class ErrorOverlay {}
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (!url || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
`);
    });

    const vitePromise = createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    app.use((req, res, next) => {
      const p = req.path;
      if (p === '/sw.js') {
        // In dev mode, serve a self-unregistering cleanup SW so devices stuck on old 2020/legacy SWs
        // automatically unregister & purge stale caches instead of receiving mismatched dist/sw.js builds.
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.send(`
self.addEventListener('install', function () {
  self.skipWaiting();
});
self.addEventListener('activate', function (event) {
  event.waitUntil(
    Promise.resolve()
      .then(function () {
        return caches.keys().then(function (keys) {
          return Promise.all(
            keys.map(function (k) {
              return k === 'google-fonts-cache' ? Promise.resolve(false) : caches.delete(k);
            })
          );
        });
      })
      .then(function () {
        return self.registration.unregister();
      })
      .then(function () {
        return self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      })
      .then(function (clients) {
        clients.forEach(function (client) {
          client.postMessage({ type: 'FORCE_CLIENT_RELOAD' });
        });
      })
  );
});
`);
        return;
      }
      if (p === '/manifest.webmanifest') {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate');
      } else if (p === '/' || p === '/index.html') {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else if (p === '/dev-sw.js' || p === '/version.json') {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
      vitePromise
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      const noStoreFiles = new Set([
        '/',
        '/index.html',
        '/manifest.webmanifest',
        '/sw.js',
        '/registerSW.js',
        '/version.json',
      ]);
      app.get(['/', '/index.html'], (_req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(path.join(distPath, 'index.html'), { etag: false, lastModified: false });
      });
      app.use(
        express.static(distPath, {
          setHeaders: (res, filePath) => {
            const rel = `/${path.relative(distPath, filePath).replace(/\\/g, '/')}`;
            if (rel === '/manifest.webmanifest') {
              res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            }
            if (noStoreFiles.has(rel) || rel.endsWith('.html')) {
              res.setHeader(
                'Cache-Control',
                'no-store, no-cache, must-revalidate, max-age=0, proxy-revalidate'
              );
              res.setHeader('Pragma', 'no-cache');
              res.setHeader('Expires', '0');
            } else if (rel.startsWith('/assets/')) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
          },
        })
      );
      app.get('*', (req, res) => {
        if (
          req.path.startsWith('/assets/') ||
          /\.(js|mjs|css|map|woff2?|png|svg|ico)$/i.test(req.path)
        ) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(404).end();
          return;
        }
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(path.join(distPath, 'index.html'), { etag: false, lastModified: false });
      });
    } else {
      console.error(`[Server] Peringatan: direktori produksi "${distPath}" tidak ditemukan. Jalankan "npm run build" terlebih dahulu.`);
      app.get('*', (_req, res) => {
        res.status(503).send('Aplikasi belum dibuild untuk produksi. Jalankan npm run build.');
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CBT MTs Nurul Hijrah server running on http://localhost:${PORT}`);
  });
}

startServer();
