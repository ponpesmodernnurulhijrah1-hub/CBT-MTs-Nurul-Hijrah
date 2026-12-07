import type { QuestionType } from '../types/cbt';
import type {
  ParsedQuestionDraft,
  VisionImageCrops,
  VisionOptionImageBox,
} from './questionParser';
import { getOptionLetter } from './examLogic.ts';
import {
  fetchAiJsonWithRetry,
  formatAiConnectionError,
  safeParseResponseJson as parseJsonResponse,
  type RetryAiFetchOptions,
  type RetryAiFetchResult,
} from './connectionUtils.ts';
import {
  classifyMultilingualBoolean,
  extractMultilingualOptionLetters,
  isMultilingualBooleanOptionPair,
  isPredominantlyRtl,
  normalizeMultilingualQuestionType,
  normalizeOptionMarkerToLatin,
  stripMultilingualOptionPrefix,
} from './multilingualQuestionHelpers.ts';

export interface TokenizedImagesResult {
  cleanedHtml: string;
  assets: Record<string, string>;
}

/**
 * Extracts embedded data-URL images (`<img src="data:...">`) into compact `__CBT_IMG_N__`
 * placeholders before sending HTML to AI so huge base64 strings never consume token budget
 * or get cut off mid-payload, while keeping exact image placement intact.
 */
export function tokenizeDataImages(html: string): TokenizedImagesResult {
  const assets: Record<string, string> = {};
  let counter = 0;

  const cleanedHtml = html.replace(
    /<img([^>]*?)\ssrc=(?:(["'])(data:image\/[^"']+)\2|(data:image\/[^\s>]+))([^>]*)>/gi,
    (_full, before: string, quote: string | undefined, quotedUri: string | undefined, unquotedUri: string | undefined, after: string) => {
      const dataUri = quotedUri || unquotedUri || '';
      const q = quote || '"';
      const token = `__CBT_IMG_${counter++}__`;
      assets[token] = dataUri;
      return `<img${before} src=${q}${token}${q}${after}>`;
    }
  );

  return { cleanedHtml, assets };
}

/**
 * Restores `__CBT_IMG_N__` placeholders back into their original base64 data URIs.
 */
export function restoreDataImages(html: string, assets: Record<string, string>): string {
  if (!html) return html;
  let restored = html;
  for (const [token, dataUri] of Object.entries(assets)) {
    if (!token) continue;
    restored = restored.split(token).join(dataUri);
  }
  return restored;
}

/**
 * Strips heavy Microsoft Word / Google Docs inline boilerplate (style, class, lang, mso XML,
 * empty span wrappers, comments) while strictly preserving structural HTML (`<table>`, `<img>`,
 * `__CBT_IMG_N__`, `<b>`, `<strong>`, `<i>`, `<em>`, `<u>`, `<sub>`, `<sup>`, `<p>`, `<br>`, lists).
 */
export function stripHtmlBoilerplateForAi(html: string): string {
  if (!html) return '';
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?(?:o:p|w:[^>\s]*|m:[^>\s]*|v:[^>\s]*|st1:[^>\s]*|xml)[^>]*>/gi, '')
    .replace(/\s+(?:style|class|lang|align|valign|bgcolor|border|cellpadding|cellspacing|width|height)=(["'])[\s\S]*?\1/gi, '')
    .replace(/\s+dir=(["'])(?:ltr|auto)\1/gi, '')
    .replace(/<\/?span[^>]*>/gi, '')
    .replace(/<\/?font[^>]*>/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Parses upstream Gemini error messages (including RetryInfo `"retryDelay":"61971s"` or `PerDay`
 * quota markers) to determine a smart circuit-breaker backoff duration in milliseconds.
 */
export function parseGeminiRetryDelayMs(err: unknown): number {
  const raw = err instanceof Error ? err.message : String(err || '');
  const upper = raw.toUpperCase();

  // Check explicit JSON retryDelay e.g. "retryDelay":"61971s"
  const retryDelayMatch = raw.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryDelayMatch) {
    const secs = Number(retryDelayMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(secs * 1000, 12 * 60 * 60 * 1000);
    }
  }

  // Check human readable "Please retry in 17h12m51s"
  const humanHourMatch = raw.match(/retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (humanHourMatch && (humanHourMatch[1] || humanHourMatch[2] || humanHourMatch[3])) {
    const hours = Number(humanHourMatch[1] || 0);
    const mins = Number(humanHourMatch[2] || 0);
    const secs = Number(humanHourMatch[3] || 0);
    const totalMs = (hours * 3600 + mins * 60 + secs) * 1000;
    if (totalMs > 0) {
      return Math.min(totalMs, 12 * 60 * 60 * 1000);
    }
  }

  // Daily Free Tier quota exhausted without explicit seconds -> back off for 1 hour
  if (upper.includes('PERDAY') || upper.includes('GENERATEREQUESTSPERDAY') || upper.includes('PER DAY')) {
    return 60 * 60 * 1000;
  }

  // Transient rate limit / high demand / timeout -> 60s backoff
  return 60_000;
}

/**
 * Splits large HTML/text documents into safe chunks at block boundaries without ever
 * splitting inside a `<table>...</table>` element.
 */
export function chunkHtmlForAi(html: string, maxChunkChars = 4500): string[] {
  const trimmed = html.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkChars) return [trimmed];

  // Temporarily guard tables so we never split mid-table
  const tables: string[] = [];
  const guarded = trimmed.replace(/<table[\s\S]*?<\/table>/gi, (m) => {
    const idx = tables.length;
    tables.push(m);
    return `\n__AI_TBL_${idx}__\n`;
  });

  // Split by block boundaries or newlines
  const blocks = guarded
    .split(/(?<=<\/(?:p|div|li|blockquote|h[1-6])>)|\r?\n+/gi)
    .map((b) => b.trim())
    .filter(Boolean);

  const restoreTables = (text: string) =>
    text.replace(/__AI_TBL_(\d+)__/g, (_m, idx) => tables[Number(idx)] || '');

  const chunks: string[] = [];
  let current = '';

  for (const rawBlock of blocks) {
    const block = restoreTables(rawBlock);
    if (!current) {
      current = block;
      continue;
    }
    if (current.length + 1 + block.length <= maxChunkChars) {
      current += '\n' + block;
    } else {
      chunks.push(current);
      current = block;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Recovers complete JSON `{...}` objects from a truncated JSON array `[...` when AI output
 * stops mid-stream due to output token limits.
 */
function salvageObjectsFromTruncatedArray(raw: string): unknown[] {
  const arrStart = raw.indexOf('[');
  if (arrStart === -1) return [];

  const recovered: unknown[] = [];
  let inString = false;
  let escaped = false;
  let objDepth = 0;
  let objStart = -1;

  for (let i = arrStart + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (objDepth === 0) objStart = i;
      objDepth++;
    } else if (ch === '}' && objDepth > 0) {
      objDepth--;
      if (objDepth === 0 && objStart !== -1) {
        const candidate = raw.slice(objStart, i + 1);
        try {
          const parsed = JSON.parse(candidate) as unknown;
          if (parsed && typeof parsed === 'object') {
            recovered.push(parsed);
          }
        } catch {
          // Skip malformed object slice
        }
        objStart = -1;
      }
    }
  }

  return recovered;
}

/**
 * Parses JSON text from Gemini even if wrapped in markdown fences, `{ questions: [...] }`,
 * or truncated mid-array.
 */
export function extractBalancedJsonArray(rawText: string): unknown[] {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) return [];

  try {
    const direct = JSON.parse(cleaned) as unknown;
    if (Array.isArray(direct)) return direct;
    if (
      direct &&
      typeof direct === 'object' &&
      Array.isArray((direct as { questions?: unknown[] }).questions)
    ) {
      return (direct as { questions: unknown[] }).questions;
    }
  } catch {
    // Attempt bracket slice or truncated object salvage fallback
  }

  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const sliced = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
      if (Array.isArray(sliced)) return sliced;
    } catch {
      // Fall through to object salvage
    }
  }

  return salvageObjectsFromTruncatedArray(cleaned);
}

/**
 * Safely parses a single JSON object from Gemini even if wrapped in markdown fences
 * or accompanied by leading/trailing prose.
 */
export function extractBalancedJsonObject(rawText: string): Record<string, unknown> | null {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) return null;

  try {
    const direct = JSON.parse(cleaned) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Attempt brace slice fallback
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const sliced = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Splits an array into fixed-size batches for resilient client/server AI processing.
 */
export function chunkArray<T>(items: T[], size: number): T[][] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const safeSize = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    out.push(items.slice(i, i + safeSize));
  }
  return out;
}

/**
 * Safely reads a Fetch API Response without crashing with SyntaxError when upstream proxies
 * return HTML (e.g. 413 Payload Too Large, 502 Bad Gateway, 504 Timeout).
 */
export async function safeParseResponseJson<T>(
  res: Response
): Promise<{ data: T | null; rawText: string }> {
  const parsed = await parseJsonResponse<T>(res);
  return { data: parsed.data, rawText: parsed.rawText };
}

/**
 * Formats HTTP/network/timeout failures into clear Indonesian user guidance.
 */
export function formatClientFetchError(
  err: unknown,
  status?: number,
  serverMessage?: string
): string {
  return formatAiConnectionError(err, status, serverMessage);
}

export type RetryFetchOptions = RetryAiFetchOptions;
export type RetryFetchResult<T> = RetryAiFetchResult<T>;

/**
 * Executes a JSON fetch request with bounded timeout and automatic exponential-backoff retries
 * for transient network hiccups, timeouts, and 502/503/504/429 responses.
 */
export function fetchJsonWithRetry<T>(
  opts: RetryFetchOptions
): Promise<RetryFetchResult<T>> {
  return fetchAiJsonWithRetry<T>(opts);
}

/**
 * Checks whether an HTML editor string contains meaningful visible text or media tags
 * (ignoring empty `<br>`, `&nbsp;`, or empty `<p></p>` placeholders).
 */
export function hasMeaningfulHtmlContent(html: string): boolean {
  if (!html) return false;
  if (/<img\b|<table\b|<svg\b/i.test(html)) return true;
  const plain = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .trim();
  return plain.length > 0;
}

/**
 * Escapes plain text safely before wrapping inside HTML tags.
 */
export function escapePlainTextForHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Sanitizes imported `.html`/`.htm` files by removing head/script/style blocks while
 * preserving structural exam tags (`<table>`, `<img>`, lists, headings, formatting).
 */
export function sanitizeHtmlImport(rawHtml: string): string {
  if (!rawHtml) return '';
  const bodyMatch = rawHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const body = bodyMatch ? bodyMatch[1] : rawHtml;
  return body
    .replace(/<(head|script|style|noscript|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

/**
 * Converts basic RTF documents (`.rtf` exported from MS Word / WordPad / LibreOffice)
 * into clean plain text while preserving line breaks and basic Unicode escapes.
 */
export function stripRtfToPlainText(rtf: string): string {
  if (!rtf) return '';
  let text = rtf;
  // Decode RTF unicode escapes \uN?
  text = text.replace(/\\u(-?\d+)\??/g, (_m, code) => {
    const n = Number(code);
    const charCode = n < 0 ? 65536 + n : n;
    return Number.isFinite(charCode) ? String.fromCharCode(charCode) : '';
  });
  // Decode hex escapes \'hh
  text = text.replace(/\\'([0-9a-fA-F]{2})/g, (_m, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  // Drop header/metadata destinations while leaving a space boundary
  text = text.replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|object|header|footer|fldinst)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/gi, ' ');
  // Convert paragraph/line/tab control words and strip remaining RTF control words
  text = text
    .replace(/\\(?:par|line)\b ?/g, '\n')
    .replace(/\\tab\b ?/g, '\t')
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

/**
 * Converts parsed spreadsheet rows (Excel / CSV / TSV / ODS) into structured readable lines
 * or HTML table blocks so AI accurately extracts any tabular or columnar question bank.
 */
export function formatSpreadsheetRowsToHtml(rows: unknown[][], sheetName?: string): string {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const nonEmptyRows = rows
    .map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '').trim()) : []))
    .filter((row) => row.some(Boolean));
  if (nonEmptyRows.length === 0) return '';

  const maxCols = Math.max(...nonEmptyRows.map((r) => r.length));
  const titleHtml = sheetName ? `<p><strong>Sheet: ${escapePlainTextForHtml(sheetName)}</strong></p>\n` : '';

  if (maxCols <= 1) {
    return (
      titleHtml +
      nonEmptyRows
        .map((r) => `<p>${escapePlainTextForHtml(r[0] || '')}</p>`)
        .join('\n')
    );
  }

  const trs = nonEmptyRows
    .map((row) => {
      const tds = Array.from({ length: maxCols }, (_, i) => {
        const val = row[i] || '';
        return `<td>${escapePlainTextForHtml(val)}</td>`;
      }).join('');
      return `<tr>${tds}</tr>`;
    })
    .join('\n');

  return `${titleHtml}<table><tbody>\n${trs}\n</tbody></table>`;
}

function normalizeQuestionType(
  rawType: unknown,
  opsi: string[],
  rawKeys: string[]
): QuestionType {
  const mapped = normalizeMultilingualQuestionType(String(rawType || ''));
  if (mapped) {
    if (mapped === 'PG' && rawKeys.length > 1) return 'PG_KOMPLEKS';
    return mapped;
  }

  if (opsi.length === 2 && isMultilingualBooleanOptionPair(opsi)) {
    return 'BENAR_SALAH';
  }

  if (opsi.length === 0) {
    const joined = rawKeys.join(' ').trim();
    if (classifyMultilingualBoolean(joined, false) !== null) return 'BENAR_SALAH';
    return 'ESAI';
  }
  if (rawKeys.length > 1) return 'PG_KOMPLEKS';
  return 'PG';
}

function cleanOptionText(rawOpt: unknown): string {
  const trimmed = String(rawOpt || '').trim();
  if (!trimmed) return '';
  // If option contains tables, images, or multiple block elements, preserve the HTML structure cleanly
  if (/<(?:table|img|svg|ul|ol|figure)\b/i.test(trimmed)) {
    return stripMultilingualOptionPrefix(trimmed);
  }
  const singleBlockMatch = trimmed.match(/^<(p|div|span)[^>]*>([\s\S]*)<\/\1>$/i);
  const unwrapped =
    singleBlockMatch && !/<\/(?:p|div)>/i.test(singleBlockMatch[2])
      ? singleBlockMatch[2].trim()
      : trimmed;
  return stripMultilingualOptionPrefix(unwrapped);
}

function expandKeyTokens(rawInput: unknown): string[] {
  const rawList: string[] = Array.isArray(rawInput)
    ? rawInput.map((k) => String(k || '').trim()).filter(Boolean)
    : typeof rawInput === 'string' && rawInput.trim()
      ? rawInput
          .split(/(?:[,;/&|،、]|\s+(?:dan|and|or|et|y|o|und|ve|و|أو)\s+)+/iu)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  return rawList;
}

function normalizeKeys(
  rawKeysInput: unknown,
  tipe: QuestionType,
  opsi: string[]
): string[] {
  const expanded = expandKeyTokens(rawKeysInput);
  const opsiCount = opsi.length;

  if (tipe === 'BENAR_SALAH') {
    const joined = expanded.join(' ').trim();
    const boolVal = classifyMultilingualBoolean(joined, true);
    if (boolVal) return [boolVal];
    const parsedLetters = extractMultilingualOptionLetters(joined, 2).letters;
    if (parsedLetters.length === 1) {
      return [parsedLetters[0] === 'B' ? 'Salah' : 'Benar'];
    }
    return ['Benar'];
  }

  if (tipe === 'ESAI') {
    return expanded;
  }

  const maxOpts = opsiCount > 0 ? Math.min(5, opsiCount) : 5;
  const maxIdx = Math.max(0, maxOpts - 1);
  const validRange = 'ABCDE'.slice(0, maxIdx + 1);

  const letters: string[] = [];
  for (const entry of expanded) {
    const { letters: extracted } = extractMultilingualOptionLetters(entry, maxOpts);
    if (extracted.length > 0) {
      for (const l of extracted) {
        if (!letters.includes(l)) letters.push(l);
      }
      continue;
    }

    // Match option text directly if AI returned full answer text instead of letter A-E
    const cleanEntry = entry.toLowerCase().replace(/\s+/g, ' ').trim();
    if (cleanEntry && opsi.length > 0) {
      const matchedIdx = opsi.findIndex((o) => {
        const cleanOpt = o.replace(/<[^>]+>/g, ' ').toLowerCase().replace(/\s+/g, ' ').trim();
        return cleanOpt === cleanEntry || (cleanEntry.length >= 2 && cleanOpt.includes(cleanEntry));
      });
      if (matchedIdx >= 0 && matchedIdx < validRange.length) {
        const letter = validRange[matchedIdx];
        if (!letters.includes(letter)) letters.push(letter);
      }
    }
  }

  const uniqueLetters = Array.from(new Set(letters));
  if (tipe === 'PG_KOMPLEKS') {
    if (uniqueLetters.length >= 2) return uniqueLetters;
    if (uniqueLetters.length === 1 && maxIdx >= 1) {
      return [uniqueLetters[0], uniqueLetters[0] === 'A' ? 'B' : 'A'];
    }
    return maxIdx >= 1 ? ['A', 'B'] : ['A'];
  }
  return uniqueLetters.length > 0 ? [uniqueLetters[0]] : ['A'];
}

function normalizeDifficulty(raw: unknown): 'Mudah' | 'Sedang' | 'Sulit' | undefined {
  const val = String(raw || '').trim().toLowerCase();
  if (
    val.includes('mudah') ||
    val === 'easy' ||
    val.includes('سهل') ||
    val === 'facile' ||
    val === 'fácil' ||
    val === 'leicht' ||
    val === 'kolay' ||
    val.includes('简单') ||
    val.includes('易')
  ) {
    return 'Mudah';
  }
  if (
    val.includes('sulit') ||
    val.includes('hots') ||
    val === 'hard' ||
    val === 'difficult' ||
    val.includes('صعب') ||
    val === 'difficile' ||
    val === 'difícil' ||
    val === 'schwer' ||
    val === 'zor' ||
    val.includes('难') ||
    val.includes('難')
  ) {
    return 'Sulit';
  }
  if (
    val.includes('sedang') ||
    val === 'medium' ||
    val === 'moderate' ||
    val.includes('متوسط') ||
    val === 'moyen' ||
    val === 'medio' ||
    val === 'mittel' ||
    val === 'orta' ||
    val.includes('中等') ||
    val.includes('普通')
  ) {
    return 'Sedang';
  }
  return undefined;
}

export function parseNormalizedBoundingBox(
  raw: unknown
): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const nums = raw.slice(0, 4).map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const ymin = Math.max(0, Math.min(1000, Math.min(nums[0], nums[2])));
  const ymax = Math.max(0, Math.min(1000, Math.max(nums[0], nums[2])));
  const xmin = Math.max(0, Math.min(1000, Math.min(nums[1], nums[3])));
  const xmax = Math.max(0, Math.min(1000, Math.max(nums[1], nums[3])));
  if (ymax - ymin < 8 || xmax - xmin < 8) return null;
  return [ymin, xmin, ymax, xmax];
}

export function clampVisionCropPixelRect(
  box: [number, number, number, number],
  naturalWidth: number,
  naturalHeight: number,
  padRatio = 0.015
): { sx: number; sy: number; sw: number; sh: number } {
  const safeW = Math.max(1, Math.round(naturalWidth));
  const safeH = Math.max(1, Math.round(naturalHeight));
  const [ymin, xmin, ymax, xmax] = box;
  const normH = Math.max(8, ymax - ymin);
  const normW = Math.max(8, xmax - xmin);
  const padY = Math.round((normH / 1000) * safeH * padRatio + safeH * 0.004);
  const padX = Math.round((normW / 1000) * safeW * padRatio + safeW * 0.004);

  const sx = Math.max(0, Math.floor((xmin / 1000) * safeW) - padX);
  const sy = Math.max(0, Math.floor((ymin / 1000) * safeH) - padY);
  const ex = Math.min(safeW, Math.ceil((xmax / 1000) * safeW) + padX);
  const ey = Math.min(safeH, Math.ceil((ymax / 1000) * safeH) + padY);

  return {
    sx,
    sy,
    sw: Math.max(1, ex - sx),
    sh: Math.max(1, ey - sy),
  };
}

export function stripUnresolvedVisionPlaceholders(html: string): string {
  if (!html) return '';
  return html
    .replace(/<p[^>]*>\s*<img\b[^>]*__CBT_VIS_(?:STEM|OPT)_[^>]*>\s*<\/p>/gi, '')
    .replace(/<img\b[^>]*__CBT_VIS_(?:STEM|OPT)_[^>]*>/gi, '')
    .replace(/__CBT_VIS_(?:STEM|OPT)_\d+(?:_\d+)?__/g, '')
    .trim();
}

export function cleanVisionPlaceholdersFromDrafts(
  drafts: ParsedQuestionDraft[]
): ParsedQuestionDraft[] {
  return drafts.map((d) => {
    const cleanStem = stripUnresolvedVisionPlaceholders(d.pertanyaanHtml);
    const cleanOpsi = Array.isArray(d.opsi)
      ? d.opsi.map((o) => stripUnresolvedVisionPlaceholders(o))
      : [];
    const next: ParsedQuestionDraft = {
      tipe: d.tipe,
      pertanyaanHtml: cleanStem || '<p>(Soal bergambar)</p>',
      opsi: cleanOpsi,
      kunciJawaban: d.kunciJawaban,
      bobot: d.bobot,
      ...(d.pembahasan ? { pembahasan: d.pembahasan } : {}),
      ...(d.kesulitan ? { kesulitan: d.kesulitan } : {}),
    };
    return next;
  });
}

function normalizeStemImageBoxes(raw: unknown): Array<[number, number, number, number]> {
  if (!Array.isArray(raw)) return [];
  const boxes: Array<[number, number, number, number]> = [];
  for (const entry of raw) {
    const parsed = parseNormalizedBoundingBox(entry);
    if (parsed) boxes.push(parsed);
  }
  return boxes;
}

function normalizeOptionImageBoxes(raw: unknown): VisionOptionImageBox[] {
  if (!Array.isArray(raw)) return [];
  const out: VisionOptionImageBox[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    let optIdx = Number(rec.optionIndex);
    if (!Number.isInteger(optIdx) || optIdx < 0 || optIdx > 4) {
      const latin = normalizeOptionMarkerToLatin(String(rec.optionIndex ?? ''), true);
      if (!latin) continue;
      optIdx = latin.charCodeAt(0) - 65;
    }
    if (optIdx < 0 || optIdx > 4) continue;
    const box = parseNormalizedBoundingBox(rec.box);
    if (!box) continue;
    out.push({ optionIndex: optIdx, box });
  }
  return out;
}

/**
 * Normalizes AI-returned question objects into strict CBT `ParsedQuestionDraft` items,
 * restoring any tokenized data-URL images along the way while preserving source language and RTL direction,
 * and preserving normalized Vision bounding-box crops for question stems and options A–E.
 */
export function normalizeAiQuestions(
  rawItems: unknown[],
  assets: Record<string, string> = {}
): ParsedQuestionDraft[] {
  if (!Array.isArray(rawItems)) return [];

  const results: ParsedQuestionDraft[] = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;

    const stemBoxes = normalizeStemImageBoxes(obj.stemImageBoxes);
    const optionBoxes = normalizeOptionImageBoxes(obj.optionImageBoxes);

    const rawBody = String(obj.pertanyaanHtml || obj.pertanyaan || '').trim();
    if (!rawBody && stemBoxes.length === 0) continue;

    let restoredBody = restoreDataImages(rawBody, assets);
    for (let k = 0; k < stemBoxes.length; k++) {
      const token = `__CBT_VIS_STEM_${k}__`;
      if (!restoredBody.includes(token)) {
        const imgTag = `<p><img src="${token}" alt="Gambar Soal ${k + 1}" /></p>`;
        restoredBody = restoredBody ? `${restoredBody}\n${imgTag}` : imgTag;
      }
    }

    let pertanyaanHtml: string;
    if (/<[a-z][\s\S]*>/i.test(restoredBody)) {
      pertanyaanHtml =
        isPredominantlyRtl(restoredBody) && !/dir=["']rtl["']/i.test(restoredBody)
          ? `<div dir="rtl">${restoredBody}</div>`
          : restoredBody;
    } else {
      pertanyaanHtml = `<p${isPredominantlyRtl(restoredBody) ? ' dir="rtl"' : ''}>${restoredBody}</p>`;
    }

    const rawArray = Array.isArray(obj.opsi) ? obj.opsi : [];
    const maxOptBoxIdx =
      optionBoxes.length > 0 ? Math.max(...optionBoxes.map((b) => b.optionIndex)) : -1;
    const slotCount = Math.min(5, Math.max(rawArray.length, maxOptBoxIdx + 1));
    const alignedOpsi: string[] = [];

    for (let oi = 0; oi < slotCount; oi++) {
      let optHtml = cleanOptionText(restoreDataImages(String(rawArray[oi] ?? ''), assets));
      const matchingBoxes = optionBoxes.filter((b) => b.optionIndex === oi);
      if (matchingBoxes.length > 0) {
        const token = `__CBT_VIS_OPT_${oi}__`;
        if (!optHtml.includes(token)) {
          const imgTag = `<img src="${token}" alt="Gambar Pilihan ${getOptionLetter(oi)}" />`;
          optHtml = optHtml ? `${optHtml} ${imgTag}` : imgTag;
        }
      }
      alignedOpsi.push(optHtml);
    }

    // Trim only trailing empty slots so option index alignment stays exact (even if an earlier option is image-only)
    while (alignedOpsi.length > 0 && !alignedOpsi[alignedOpsi.length - 1]) {
      alignedOpsi.pop();
    }
    const rawOpsiList = alignedOpsi.filter((o, i) => Boolean(o) || i < slotCount - 1).map((o) => o || '');
    const cleanedNonEmptyOpsi = rawOpsiList.every(Boolean)
      ? rawOpsiList
      : rawOpsiList.filter((o) => Boolean(o));

    const rawKeyStrings = expandKeyTokens(obj.kunciJawaban);
    const tipe = normalizeQuestionType(obj.tipe, cleanedNonEmptyOpsi, rawKeyStrings);
    const opsi =
      tipe === 'BENAR_SALAH'
        ? ['Benar', 'Salah']
        : tipe === 'ESAI'
          ? []
          : cleanedNonEmptyOpsi;
    const kunciJawaban = normalizeKeys(obj.kunciJawaban, tipe, opsi);
    const bobotNum = Number(obj.bobot);
    const bobot =
      Number.isFinite(bobotNum) && bobotNum > 0
        ? Math.round(bobotNum)
        : tipe === 'ESAI'
          ? 20
          : 10;

    const pembahasan =
      typeof obj.pembahasan === 'string' && obj.pembahasan.trim()
        ? obj.pembahasan.trim()
        : undefined;
    const kesulitan = normalizeDifficulty(obj.kesulitan);

    const visionImageCrops: VisionImageCrops | undefined =
      stemBoxes.length > 0 || (optionBoxes.length > 0 && (tipe === 'PG' || tipe === 'PG_KOMPLEKS'))
        ? {
            ...(stemBoxes.length > 0 ? { stem: stemBoxes } : {}),
            ...(optionBoxes.length > 0 && (tipe === 'PG' || tipe === 'PG_KOMPLEKS')
              ? { options: optionBoxes }
              : {}),
          }
        : undefined;

    results.push({
      tipe,
      pertanyaanHtml,
      opsi,
      kunciJawaban,
      bobot,
      ...(pembahasan ? { pembahasan } : {}),
      ...(kesulitan ? { kesulitan } : {}),
      ...(visionImageCrops ? { visionImageCrops } : {}),
    });
  }

  return results;
}
