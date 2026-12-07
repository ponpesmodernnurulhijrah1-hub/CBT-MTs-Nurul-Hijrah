import type { QuestionType } from '../types/cbt';
import { getOptionLetter } from './examLogic';
import { detectCognitiveLevel } from './questionAnalysis';
import {
  MULTILINGUAL_EXPLANATION_LABEL_PATTERN,
  MULTILINGUAL_KEY_LABEL_PATTERN,
  MULTILINGUAL_OPTION_LETTER_CLASS,
  MULTILINGUAL_QUESTION_PREFIX_WORDS,
  MULTILINGUAL_TYPE_LABEL_PATTERN,
  MULTILINGUAL_WEIGHT_LABEL_PATTERN,
  classifyMultilingualBoolean,
  detectMultilingualTabularHeaderColumns,
  extractMultilingualOptionLetters,
  isMultilingualBooleanOptionPair,
  isPredominantlyRtl,
  normalizeMultilingualQuestionType,
  normalizeOptionMarkerToLatin,
  normalizeUnicodeDigits,
  stripMultilingualOptionPrefix,
} from './multilingualQuestionHelpers.ts';

export interface VisionOptionImageBox {
  optionIndex: number;
  box: [number, number, number, number];
}

export interface VisionImageCrops {
  stem?: Array<[number, number, number, number]>;
  options?: VisionOptionImageBox[];
}

export interface ParsedQuestionDraft {
  tipe: QuestionType;
  pertanyaanHtml: string;
  opsi: string[];
  kunciJawaban: string[];
  bobot: number;
  pembahasan?: string;
  kesulitan?: 'Mudah' | 'Sedang' | 'Sulit';
  visionImageCrops?: VisionImageCrops;
}

interface ConsolidatedAnswerInfo {
  rawKey: string;
  pembahasan?: string;
}

/**
 * Parses RFC-4180 CSV/TSV text (auto-detecting `,`, `;`, or `\t` delimiter and stripping UTF-8 BOM)
 * into a 2D array of trimmed cells, including quoted multiline fields and `""` escapes.
 */
export function parseCsvTextToRows(rawCsv: string): string[][] {
  const input = String(rawCsv || '').replace(/^\uFEFF/, '');
  if (!input.trim()) return [];

  // Auto-detect delimiter from the first up to 5 non-empty lines outside quotes
  const sampleLines = input.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
  const delimiters = [',', ';', '\t'] as const;
  let bestDelimiter = ',';
  let bestScore = -1;

  for (const delim of delimiters) {
    let counts: number[] = [];
    for (const line of sampleLines) {
      let inQuotes = false;
      let cols = 1;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (!inQuotes && ch === delim) {
          cols++;
        }
      }
      counts.push(cols);
    }
    const minCols = Math.min(...counts);
    const maxCols = Math.max(...counts);
    if (maxCols >= 2) {
      const consistencyBonus = minCols === maxCols ? 10 : 0;
      const score = maxCols + minCols + consistencyBonus;
      if (score > bestScore) {
        bestScore = score;
        bestDelimiter = delim;
      }
    }
  }

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === bestDelimiter) {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      currentRow.push(currentCell.trim());
      if (currentRow.some(Boolean)) rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else if (ch === '\n') {
      currentRow.push(currentCell.trim());
      if (currentRow.some(Boolean)) rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  currentRow.push(currentCell.trim());
  if (currentRow.some(Boolean)) rows.push(currentRow);

  return rows;
}

interface QuestionBankColumnMap {
  headerRowIdx: number;
  pertanyaanCol: number;
  tipeCol: number;
  opsiCols: number[]; // indices for A..E (-1 if absent)
  kunciCol: number;
  bobotCol: number;
  pembahasanCol: number;
}

function detectQuestionBankHeaderMap(rows: string[][]): QuestionBankColumnMap | null {
  const detected = detectMultilingualTabularHeaderColumns(rows);
  if (!detected) return null;
  const hasAnyOpsi = detected.opsiCols.some((c) => c !== -1);
  if (detected.pertanyaanCol !== -1 && (hasAnyOpsi || detected.kunciCol !== -1)) {
    return {
      headerRowIdx: detected.headerRowIdx,
      pertanyaanCol: detected.pertanyaanCol,
      tipeCol: detected.tipeCol,
      opsiCols: detected.opsiCols,
      kunciCol: detected.kunciCol,
      bobotCol: detected.bobotCol,
      pembahasanCol: detected.pembahasanCol,
    };
  }
  return null;
}

function normalizeTabularQuestionType(rawType: string): QuestionType | null {
  return normalizeMultilingualQuestionType(rawType);
}

interface ParseRowsOptions {
  allowRichCellHtml?: boolean;
}

function hasRichOptionMedia(html: string): boolean {
  return /<(?:img|table|svg|sub|sup)\b/i.test(html);
}

function cleanRichCellOrOptionFragment(rawHtml: string): string {
  let cleaned = String(rawHtml || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?(?:o:p|w:[^>\s]*|m:[^>\s]*|v:[^>\s]*|st1:[^>\s]*|xml)[^>]*>/gi, '')
    .replace(/\s+(?:style|class|lang|align|valign|bgcolor|border|cellpadding|cellspacing|width|height)=(["'])[\s\S]*?\1/gi, '')
    .replace(/\s+dir=(["'])(?:ltr|auto)\1/gi, '')
    .replace(/<\/?(?:span|font)\b[^>]*>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Unwrap single outer <p>...</p> or <div>...</div> when there are no nested block siblings
  const singleWrap = cleaned.match(/^<(p|div)\b[^>]*>([\s\S]*)<\/\1>$/i);
  if (singleWrap && !/<(?:p|div)\b/i.test(singleWrap[2])) {
    cleaned = singleWrap[2].trim();
  }
  return cleaned;
}

function extractCellValuePreservingRichMedia(rawCellHtml: string): string {
  if (hasRichOptionMedia(rawCellHtml)) {
    return cleanRichCellOrOptionFragment(rawCellHtml);
  }
  return stripTagsToText(rawCellHtml);
}

/**
 * Converts structured CSV/Excel question-bank rows (in any language) directly into
 * validated `ParsedQuestionDraft[]`.
 */
export function parseRowsToQuestionDrafts(
  rows: string[][],
  options: ParseRowsOptions = {}
): ParsedQuestionDraft[] {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const colMap = detectQuestionBankHeaderMap(rows);
  if (!colMap) return [];
  const allowRichCellHtml = Boolean(options.allowRichCellHtml);

  const drafts: ParsedQuestionDraft[] = [];

  for (let r = colMap.headerRowIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || !row.some(Boolean)) continue;

    const rawPertanyaan = String(row[colMap.pertanyaanCol] || '').trim();
    if (!rawPertanyaan) continue;

    const rawType = colMap.tipeCol !== -1 ? String(row[colMap.tipeCol] || '') : '';
    const explicitType = normalizeTabularQuestionType(rawType);
    const rawKey = colMap.kunciCol !== -1 ? String(row[colMap.kunciCol] || '').trim() : '';
    const rawBobotStr = colMap.bobotCol !== -1 ? normalizeUnicodeDigits(String(row[colMap.bobotCol] || '')).trim() : '';
    const rawBobot = rawBobotStr ? Number(rawBobotStr.replace(',', '.')) : NaN;
    const pembahasan =
      colMap.pembahasanCol !== -1 ? String(row[colMap.pembahasanCol] || '').trim() || undefined : undefined;

    const rawOpsi = colMap.opsiCols
      .map((colIdx) => (colIdx !== -1 ? String(row[colIdx] || '').trim() : ''))
      .map((opt) =>
        allowRichCellHtml && hasRichOptionMedia(opt)
          ? stripOptionMarkerFromHtml(cleanRichCellOrOptionFragment(opt))
          : stripMultilingualOptionPrefix(opt)
      )
      .filter(Boolean);

    const parsedKeyLetters = extractOptionLettersFromKey(rawKey, rawOpsi.length || 5);
    let tipe: QuestionType = explicitType || 'PG';
    if (!explicitType) {
      if (rawOpsi.length === 2 && isMultilingualBooleanOptionPair(rawOpsi)) {
        tipe = 'BENAR_SALAH';
      } else if (rawOpsi.length === 0) {
        tipe = classifyMultilingualBoolean(rawKey, false) !== null ? 'BENAR_SALAH' : 'ESAI';
      } else if (parsedKeyLetters.length > 1) {
        tipe = 'PG_KOMPLEKS';
      } else {
        tipe = 'PG';
      }
    }

    let finalOpsi = rawOpsi;
    let kunciJawaban: string[] = [];
    if (tipe === 'BENAR_SALAH') {
      finalOpsi = ['Benar', 'Salah'];
      const directBool = classifyMultilingualBoolean(rawKey, true);
      if (directBool) {
        kunciJawaban = [directBool];
      } else if (parsedKeyLetters.length === 1 && rawOpsi.length === 2) {
        const idx = parsedKeyLetters[0].charCodeAt(0) - 65;
        const optBool = classifyMultilingualBoolean(rawOpsi[idx] || '', true);
        kunciJawaban = [optBool || (parsedKeyLetters[0] === 'B' ? 'Salah' : 'Benar')];
      } else {
        kunciJawaban = ['Benar'];
      }
    } else if (tipe === 'ESAI') {
      finalOpsi = [];
      kunciJawaban = rawKey ? [rawKey] : [];
    } else if (tipe === 'PG_KOMPLEKS') {
      kunciJawaban =
        parsedKeyLetters.length >= 2
          ? parsedKeyLetters
          : parsedKeyLetters.length === 1 && finalOpsi.length >= 2
            ? [parsedKeyLetters[0], parsedKeyLetters[0] === 'A' ? 'B' : 'A']
            : finalOpsi.length >= 2
              ? ['A', 'B']
              : ['A'];
    } else {
      kunciJawaban = parsedKeyLetters.length > 0 ? [parsedKeyLetters[0]] : ['A'];
    }

    let pertanyaanHtml: string;
    if (allowRichCellHtml && hasRichOptionMedia(rawPertanyaan)) {
      const cleanedStem = cleanRichCellOrOptionFragment(rawPertanyaan);
      pertanyaanHtml = /^<(?:p|div|table)\b/i.test(cleanedStem)
        ? cleanedStem
        : `<p${isPredominantlyRtl(cleanedStem) ? ' dir="rtl"' : ''}>${cleanedStem}</p>`;
    } else {
      const pertanyaanLines = rawPertanyaan
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => `<p${isPredominantlyRtl(line) ? ' dir="rtl"' : ''}>${escapeHtml(line)}</p>`)
        .join('\n');
      pertanyaanHtml =
        pertanyaanLines ||
        `<p${isPredominantlyRtl(rawPertanyaan) ? ' dir="rtl"' : ''}>${escapeHtml(rawPertanyaan)}</p>`;
    }
    const bobot =
      Number.isFinite(rawBobot) && rawBobot >= 1 && rawBobot <= 100
        ? Math.round(rawBobot)
        : tipe === 'ESAI'
          ? 20
          : tipe === 'PG_KOMPLEKS'
            ? 15
            : 10;

    const cognitive = detectCognitiveLevel(pertanyaanHtml, tipe);
    const kesulitan: 'Mudah' | 'Sedang' | 'Sulit' =
      cognitive === 'HOTS (C4-C6)' ? 'Sulit' : cognitive === 'MOTS (C3)' ? 'Sedang' : 'Mudah';

    drafts.push({
      tipe,
      pertanyaanHtml,
      opsi: finalOpsi,
      kunciJawaban,
      bobot,
      kesulitan,
      ...(pembahasan ? { pembahasan } : {}),
    });
  }

  return drafts;
}

function parseQuestionBankTablesFromHtml(html: string): ParsedQuestionDraft[] {
  const tableMatches = Array.from(html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi));
  if (tableMatches.length === 0) return [];

  const collected: ParsedQuestionDraft[] = [];
  for (const tblMatch of tableMatches) {
    const trMatches = Array.from(tblMatch[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
    if (trMatches.length < 2) continue;
    const rows = trMatches.map((tr) =>
      Array.from(tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)).map((cell) =>
        extractCellValuePreservingRichMedia(cell[1])
      )
    );
    const parsedFromTable = parseRowsToQuestionDrafts(rows, { allowRichCellHtml: true });
    if (parsedFromTable.length > 0) {
      collected.push(...parsedFromTable);
    }
  }
  return collected;
}

/**
 * Mem-parse HTML dari Microsoft Word / Mammoth / Google Docs / PDF / CSV / Excel / Teks biasa
 * menjadi butir soal terstruktur 100% gratis tanpa batas kuota API, sambil mempertahankan
 * tag <table>, <img>, <b>, <i>, aksara Arab, bacaan stimulus lintas nomor, serta
 * daftar kunci jawaban terpisah di bagian akhir dokumen.
 */
export function parseRichHtmlQuestions(rawInput: string): ParsedQuestionDraft[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  const hasHtmlTags = /<(table|p|div|br|img|ol|ul|tr|td|strong|b|li)\b/i.test(trimmed);

  // Fast-path #1: Structured CSV/Excel HTML table exported/uploaded via Spreadsheet import
  if (hasHtmlTags && /<table\b/i.test(trimmed)) {
    const tableBankDrafts = parseQuestionBankTablesFromHtml(trimmed);
    if (tableBankDrafts.length > 0) {
      return tableBankDrafts;
    }
  }

  // Fast-path #2: Raw CSV / TSV text pasted directly
  if (!hasHtmlTags) {
    const csvRows = parseCsvTextToRows(trimmed);
    const csvBankDrafts = parseRowsToQuestionDrafts(csvRows);
    if (csvBankDrafts.length > 0) {
      return csvBankDrafts;
    }
  }

  let html = trimmed;
  if (!hasHtmlTags) {
    html = trimmed
      .split(/\r?\n/)
      .map((line) => {
        const cleanLine = line.trim();
        if (!cleanLine) return '';
        return `<p${isPredominantlyRtl(cleanLine) ? ' dir="rtl"' : ''}>${escapeHtml(cleanLine)}</p>`;
      })
      .filter(Boolean)
      .join('\n');
  }

  // 1. Expand Word/Mammoth <ol>/<li> and nested <ol type="a"> option lists
  html = convertOrderedListsToNumberedBlocks(html);

  // 2. Extract and strip consolidated answer key sections at the bottom of the document (any language)
  const { cleanedHtml, answerMap } = extractConsolidatedAnswerKeys(html);

  // 3. Extract shared reading passages ("untuk soal nomor X sampai Y", "Read the text for questions 1-3", etc.)
  const { htmlWithoutStandaloneStimuli, stimulusMap } = buildStimulusMap(cleanedHtml);

  // 4. Split blocks by numbered question markers outside tables & merge inner numbered statements
  const rawSegments = splitOutsideTables(htmlWithoutStandaloneStimuli);
  const mergedSegments = mergeInnerStatementSegments(rawSegments);

  const qNumRegex = new RegExp(
    `^\\s*(?:<(?:p|div|strong|b|h[1-6])[^>]*>\\s*)*(?:\\(?([0-9٠-٩۰-۹０-９]{1,3})[\\.\\)\\u3001\\uFF0E]|(?:${MULTILINGUAL_QUESTION_PREFIX_WORDS})\\s*([0-9٠-٩۰-۹０-９]{1,3})|第([0-9٠-٩۰-۹０-９]{1,3})题|問([0-9٠-٩۰-۹０-９]{1,3}))`,
    'iu'
  );
  const keyPresenceRegex = new RegExp(`${MULTILINGUAL_KEY_LABEL_PATTERN}\\s*[:=：]`, 'iu');
  const hasAnyLaterNumberedSegment = mergedSegments.slice(1).some((s) => qNumRegex.test(s));

  const drafts: ParsedQuestionDraft[] = [];

  for (let i = 0; i < mergedSegments.length; i++) {
    const seg = mergedSegments[i];
    const qNumMatch = seg.match(qNumRegex);

    // Skip document cover title / instruction preamble before question 1 when later segments are numbered
    if (i === 0 && !qNumMatch && hasAnyLaterNumberedSegment) {
      const segPlain = stripTagsToText(seg);
      const hasOptions = segmentContainsOptions(seg, segPlain);
      const hasKeyLine = keyPresenceRegex.test(segPlain);
      if (!hasOptions && !hasKeyLine) {
        continue;
      }
    }

    const rawMatchedNum = qNumMatch
      ? qNumMatch[1] || qNumMatch[2] || qNumMatch[3] || qNumMatch[4] || ''
      : '';
    const parsedNum = rawMatchedNum ? Number(normalizeUnicodeDigits(rawMatchedNum)) : NaN;
    const qNum = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : drafts.length + 1;

    const consolidated = answerMap.get(qNum);
    const sharedStimulus = stimulusMap.get(qNum);

    const parsed = parseSingleQuestionSegment(seg, consolidated, sharedStimulus);
    if (parsed) {
      drafts.push(parsed);
    }
  }

  return drafts;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripTagsToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(?:p|div|li|tr|h[1-6]|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Finds top-level <ol>...</ol> lists and expands them into explicit numbered `<p>1. ...</p>`
 * blocks, converting nested `<ol type="a|A">` or 2-5 item nested lists into `<p>A. ...</p>`.
 */
function convertOrderedListsToNumberedBlocks(html: string): string {
  if (!/<ol\b/i.test(html)) return html;

  let result = '';
  let cursor = 0;
  const openTagRegex = /<ol\b([^>]*)>/gi;

  while (cursor < html.length) {
    openTagRegex.lastIndex = cursor;
    const match = openTagRegex.exec(html);
    if (!match) {
      result += html.slice(cursor);
      break;
    }

    const startIdx = match.index;
    result += html.slice(cursor, startIdx);

    const endIdx = findMatchingCloseTag(html, startIdx, 'ol');
    if (endIdx === -1) {
      result += html.slice(startIdx);
      break;
    }

    const attrs = match[1] || '';
    const innerHtml = html.slice(startIdx + match[0].length, endIdx - '</ol>'.length);
    const isLettered =
      /type\s*=\s*["']?[aA]["']?/i.test(attrs) ||
      /lower-alpha|upper-alpha|arabic-indic|abjadi/i.test(attrs) && /alpha/i.test(attrs);
    const items = extractDirectListItems(innerHtml);

    if (items.length === 0) {
      cursor = endIdx;
      continue;
    }

    if (isLettered && items.length <= 5) {
      result += items
        .map((itemHtml, idx) => prependLabelToBlock(`${getOptionLetter(idx)}. `, convertOrderedListsToNumberedBlocks(itemHtml)))
        .join('\n');
    } else {
      const startMatch = attrs.match(/start\s*=\s*["']?(\d+)["']?/i);
      let qNum = startMatch ? Number(startMatch[1]) : 1;
      const renderedItems: string[] = [];

      for (const itemHtml of items) {
        const expandedItem = expandNestedOptionListsInsideItem(itemHtml);
        const alreadyNumbered = /^\s*(?:<[^>]+>\s*)*[0-9٠-٩۰-۹０-９]{1,3}[\.\)\u3001\uFF0E]\s+/.test(expandedItem);
        renderedItems.push(alreadyNumbered ? expandedItem : prependLabelToBlock(`${qNum}. `, expandedItem));
        qNum++;
      }
      result += renderedItems.join('\n');
    }

    cursor = endIdx;
  }

  return result;
}

function expandNestedOptionListsInsideItem(itemHtml: string): string {
  // Replace nested <ol> or <ul> that look like options (2-5 items) with sibling <p>A. ...</p> blocks
  return itemHtml.replace(/<(ol|ul)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (full, _tag, attrs: string, inner: string) => {
    const subItems = extractDirectListItems(inner);
    const isLettered =
      /type\s*=\s*["']?[aA]["']?/i.test(attrs) || /alpha|latin/i.test(attrs);
    if (subItems.length >= 2 && subItems.length <= 5 && (isLettered || subItems.length >= 3)) {
      return (
        '\n' +
        subItems
          .map((sub, idx) => prependLabelToBlock(`${getOptionLetter(idx)}. `, sub))
          .join('\n')
      );
    }
    if (subItems.length > 0) {
      return (
        '\n' +
        subItems
          .map((sub, idx) => prependLabelToBlock(`${idx + 1}. `, sub))
          .join('\n')
      );
    }
    return full;
  });
}

function prependLabelToBlock(label: string, blockHtml: string): string {
  const trimmed = blockHtml.trim();
  const openBlockMatch = trimmed.match(/^<(p|div)\b([^>]*)>([\s\S]*)$/i);
  if (openBlockMatch) {
    const [, tag, attrs, rest] = openBlockMatch;
    return `<${tag}${attrs}>${label}${rest}`;
  }
  const firstBlockIdx = trimmed.search(/<(?:p|div|table)\b/i);
  if (firstBlockIdx > 0) {
    const prefix = trimmed.slice(0, firstBlockIdx).trim();
    const rest = trimmed.slice(firstBlockIdx).trim();
    return `<p>${label}${prefix}</p>\n${rest}`;
  }
  return `<p>${label}${trimmed}</p>`;
}

function findMatchingCloseTag(html: string, openIndex: number, tagName: string): number {
  const tagRegex = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, 'gi');
  tagRegex.lastIndex = openIndex;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRegex.exec(html)) !== null) {
    if (m[1]) {
      depth--;
      if (depth === 0) return m.index + m[0].length;
    } else {
      depth++;
    }
  }
  return -1;
}

function extractDirectListItems(listInnerHtml: string): string[] {
  const items: string[] = [];
  let cursor = 0;
  const liOpenRegex = /<li\b[^>]*>/gi;

  while (cursor < listInnerHtml.length) {
    liOpenRegex.lastIndex = cursor;
    const match = liOpenRegex.exec(listInnerHtml);
    if (!match) break;

    const liStart = match.index;
    const liEnd = findMatchingCloseTag(listInnerHtml, liStart, 'li');
    if (liEnd === -1) break;

    const content = listInnerHtml
      .slice(liStart + match[0].length, liEnd - '</li>'.length)
      .trim();
    if (content) items.push(content);
    cursor = liEnd;
  }

  return items;
}

/**
 * Extracts consolidated "Kunci Jawaban" sections (tables or lists) at the bottom of documents
 * and strips that trailing block so it isn't mistakenly parsed as an Esai question.
 */
function extractConsolidatedAnswerKeys(html: string): {
  cleanedHtml: string;
  answerMap: Map<number, ConsolidatedAnswerInfo>;
} {
  const answerMap = new Map<number, ConsolidatedAnswerInfo>();
  const headingRegex =
    /(?:<(?!\/)[^>]+>\s*)*(?:KUNCI\s+JAWABAN(?:\s+LENGKAP)?|PEMBAHASAN\s*(?:&amp;|&|DAN)\s*KUNCI|LEMBAR\s+KUNCI|DAFTAR\s+KUNCI|ANSWER\s+KEYS?|MARKING\s+SCHEME|CORRIG[ÉE]|CLAVE\s+DE\s+RESPUESTAS|L[ÖO]SUNGEN|CEVAP\s+ANAHTARI|مفتاح\s+الإجاب(?:ة|ات)|الإجابات\s+(?:الصحيحة|النموذجية)|الحلول|参考答案|解答|正答)/giu;

  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = headingRegex.exec(html)) !== null) {
    // Only treat as consolidated section if it sits in the back half of document
    if (m.index >= Math.floor(html.length * 0.25)) {
      lastMatch = m;
    }
  }

  if (!lastMatch) {
    return { cleanedHtml: html, answerMap };
  }

  // Check whether this heading is a genuine standalone consolidated section vs an inline Esai key
  const blockStart = findBlockBoundaryStart(html, lastMatch.index);
  const trailingSlice = html.slice(blockStart);
  const trailingPlain = stripTagsToText(trailingSlice);
  const firstTrailingLine = trailingPlain.split(/\r?\n/)[0]?.trim() || '';
  const headingHasInlinePayload = new RegExp(
    `^${MULTILINGUAL_KEY_LABEL_PATTERN}\\s*[:=：]\\s*\\S+`,
    'iu'
  ).test(firstTrailingLine);

  const keyEntries = parseConsolidatedKeyText(trailingPlain);
  if (keyEntries.size < 2) {
    return { cleanedHtml: html, answerMap };
  }

  if (headingHasInlinePayload) {
    const shortObjectiveKeysCount = Array.from(keyEntries.values()).filter((v) => {
      const k = v.rawKey.trim();
      if (classifyMultilingualBoolean(k, false) !== null) return true;
      const { letters, invalidTokens } = extractMultilingualOptionLetters(k, 5);
      return letters.length > 0 && invalidTokens.length === 0;
    }).length;
    if (shortObjectiveKeysCount < 2) {
      return { cleanedHtml: html, answerMap };
    }
  }

  for (const [num, info] of keyEntries.entries()) {
    answerMap.set(num, info);
  }

  return {
    cleanedHtml: html.slice(0, blockStart).trim(),
    answerMap,
  };
}

function findBlockBoundaryStart(html: string, idx: number): number {
  const before = html.slice(0, idx);
  const pIdx = before.lastIndexOf('<p');
  const divIdx = before.lastIndexOf('<div');
  const hIdx = Math.max(before.lastIndexOf('<h1'), before.lastIndexOf('<h2'), before.lastIndexOf('<h3'), before.lastIndexOf('<h4'));
  const brIdx = before.lastIndexOf('<br');
  const candidate = Math.max(pIdx, divIdx, hIdx, brIdx);
  if (candidate === -1 || idx - candidate >= 60) return idx;
  const between = before.slice(candidate);
  if (/<\/(?:p|div|h[1-6]|li|tr|table)>/i.test(between)) {
    return idx;
  }
  return candidate;
}

function parseConsolidatedKeyText(plainText: string): Map<number, ConsolidatedAnswerInfo> {
  const map = new Map<number, ConsolidatedAnswerInfo>();
  const normalizedDigits = normalizeUnicodeDigits(plainText);
  // Support entries like "1. B", "1) A, C", "1. B (penjelasan...)", "2. Benar", "No 3: D", "١. ب"
  const normalized = normalizedDigits
    .replace(/\r?\n/g, ' | ')
    .replace(new RegExp(`\\s+(?=(?:(?:${MULTILINGUAL_QUESTION_PREFIX_WORDS})\\s*)?\\d{1,3}[.):：-])`, 'giu'), ' | ');
  const parts = normalized.split('|').map((s) => s.trim()).filter(Boolean);

  for (const part of parts) {
    const m = part.match(
      new RegExp(`^(?:(?:${MULTILINGUAL_QUESTION_PREFIX_WORDS})\\s*)?(\\d{1,3})\\s*[.):：-]\\s*(.+)$`, 'iu')
    );
    if (!m) continue;
    const num = Number(m[1]);
    let rest = m[2].trim();
    let pembahasan: string | undefined;

    const parenMatch = rest.match(/^(.+?)\s*\(([^)]{4,})\)\s*$/);
    if (parenMatch) {
      rest = parenMatch[1].trim();
      pembahasan = parenMatch[2].trim();
    } else {
      const dashMatch = rest.match(
        new RegExp(
          `^(${MULTILINGUAL_OPTION_LETTER_CLASS}(?:\\s*[,/&،、]\\s*${MULTILINGUAL_OPTION_LETTER_CLASS})*|Benar|Salah|True|False|Vrai|Faux|Verdadero|Falso|Richtig|Falsch|صحيح|صح|صواب|خطأ)\\s*[-–:]\\s+(.{5,})$`,
          'iu'
        )
      );
      if (dashMatch) {
        rest = dashMatch[1].trim();
        pembahasan = dashMatch[2].trim();
      }
    }

    if (num > 0 && rest) {
      map.set(num, { rawKey: rest, pembahasan });
    }
  }

  return map;
}

/**
 * Extracts shared reading stimulus blocks in any language (Indonesian, English, Arabic, etc.)
 * and maps them to every referenced question number.
 */
function buildStimulusMap(html: string): {
  htmlWithoutStandaloneStimuli: string;
  stimulusMap: Map<number, string>;
} {
  const stimulusMap = new Map<number, string>();
  const rangeRegex =
    /(<(?:p|div|blockquote|h[1-6])[^>]*>[^]*?(?:(?:(?:bacaan|wacana|teks|stimul(?:us|i)|perhatikan\s+(?:teks|tabel|paragraf))[^]*?untuk\s+soal\s+(?:nomor|no\.?)\s*([0-9٠-٩]{1,3})\s*(?:s\.?d\.?|sampai(?:\s+dengan)?|hingga|-|–)\s*([0-9٠-٩]{1,3}))|(?:(?:read\s+the\s+(?:passage|text|dialogue|story|table|article)|passage|text)\s+[^]*?(?:for|to\s+answer)\s+questions?\s*(?:no\.?|numbers?)?\s*([0-9٠-٩]{1,3})\s*(?:to|through|until|-|–)\s*([0-9٠-٩]{1,3}))|(?:questions?\s*([0-9٠-٩]{1,3})\s*(?:to|through|-|–)\s*([0-9٠-٩]{1,3})\s+refer\s+to)|(?:(?:اقرأ\s+(?:النص|الفقرة|القطعة|الحوار)|النص\s+التالي)[^]*?(?:للأسئلة|للسؤالين)\s*(?:من\s*(?:رقم\s*)?)?([0-9٠-٩]{1,3})\s*(?:إلى|حتى|-|–)\s*([0-9٠-٩]{1,3})))[^]*?<\/(?:p|div|blockquote|h[1-6])>)/giu;

  const qMarkerWithNumPattern = `(?:(?:${MULTILINGUAL_QUESTION_PREFIX_WORDS})\\s*[0-9٠-٩۰-۹０-９]{1,3}[.):：]?|\\(?[0-9٠-٩۰-۹０-９]{1,3}[.)\\u3001\\uFF0E]|第[0-9٠-٩۰-۹０-９]{1,3}题|問[0-9٠-٩۰-۹０-９]{1,3})`;
  const firstQPattern = new RegExp(`(?:^|<p[^>]*>|<div[^>]*>|\\n)\\s*${qMarkerWithNumPattern}\\s+`, 'iu');
  const firstQuestionIdx = html.search(firstQPattern);
  let working = html;
  let match: RegExpExecArray | null;

  const matches: Array<{ start: number; end: number; from: number; to: number; content: string }> = [];
  while ((match = rangeRegex.exec(html)) !== null) {
    const start = match.index;
    const rawFrom = match[2] || match[4] || match[6] || match[8] || '';
    const rawTo = match[3] || match[5] || match[7] || match[9] || '';
    const from = Number(normalizeUnicodeDigits(rawFrom));
    const to = Number(normalizeUnicodeDigits(rawTo));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 25) continue;

    const afterHeaderStart = match.index + match[0].length;
    const afterHeader = html.slice(afterHeaderStart);
    const nextQMatch = afterHeader.match(
      new RegExp(`(?:^|\\n|<(?:p|div|strong|b)[^>]*>)\\s*${qMarkerWithNumPattern}\\s+`, 'iu')
    );
    const bodyEndOffset =
      nextQMatch && nextQMatch.index !== undefined
        ? afterHeaderStart + nextQMatch.index
        : afterHeaderStart;

    const fullStimulus = html.slice(start, bodyEndOffset).trim();
    if (firstQuestionIdx === -1 || start <= firstQuestionIdx) {
      matches.push({ start, end: bodyEndOffset, from, to, content: fullStimulus });
    }
  }

  for (let i = matches.length - 1; i >= 0; i--) {
    const item = matches[i];
    for (let n = item.from; n <= item.to; n++) {
      const existing = stimulusMap.get(n);
      stimulusMap.set(n, existing ? `${existing}\n${item.content}` : item.content);
    }
    working = working.slice(0, item.start) + '\n' + working.slice(item.end);
  }

  return {
    htmlWithoutStandaloneStimuli: working.trim(),
    stimulusMap,
  };
}

function splitOutsideTables(html: string): string[] {
  const tables: string[] = [];
  const withPlaceholders = html.replace(/<table[\s\S]*?<\/table>/gi, (match) => {
    const idx = tables.length;
    tables.push(match);
    return `__TABLE_PLACEHOLDER_${idx}__`;
  });

  const qMarkerPattern = `(?:\\(?[0-9٠-٩۰-۹０-９]{1,3}[\\.\\)\\u3001\\uFF0E]|(?:${MULTILINGUAL_QUESTION_PREFIX_WORDS})\\s*[0-9٠-٩۰-۹０-９]{1,3}[\\.\\):：]?|第[0-9٠-٩۰-۹０-９]{1,3}题|問[0-9٠-٩۰-۹０-９]{1,3})`;
  const splitRegex = new RegExp(
    `(<p[^>]*>|<div[^>]*>|<br\\s*\\/?>|\\n)\\s*(${qMarkerPattern}\\s+)`,
    'giu'
  );
  const startSplitRegex = new RegExp(`^(\\s*${qMarkerPattern}\\s+)`, 'iu');

  const normalized = withPlaceholders
    .replace(splitRegex, (_m, openTag: string, marker: string) =>
      openTag.startsWith('<p') || openTag.startsWith('<div')
        ? `\n<<<Q_SPLIT>>>${openTag}${marker}`
        : `\n<<<Q_SPLIT>>>${marker}`
    )
    .replace(startSplitRegex, '<<<Q_SPLIT>>>$1');

  const rawChunks = normalized
    .split('<<<Q_SPLIT>>>')
    .map((c) => c.trim())
    .filter(Boolean);

  const chunks = rawChunks.length > 0 ? rawChunks : [withPlaceholders];

  return chunks.map((chunk) =>
    chunk.replace(/__TABLE_PLACEHOLDER_(\d+)__/g, (_m, idx) => tables[Number(idx)] || '')
  );
}

/**
 * Merges inner numbered statement items (`1. ... 2. ... 3. ...` inside a question stem before
 * options appear) back into their parent question segment instead of splitting them into false Esai items.
 */
function mergeInnerStatementSegments(segments: string[]): string[] {
  if (segments.length <= 1) return segments;

  const result: string[] = [];
  let expectedSubNum: number | null = null;
  const subNumRegex = /^\s*(?:<(?:p|div)[^>]*>\s*)*\(?([0-9٠-٩۰-۹０-９]{1,3})[\.\)\u3001\uFF0E]/u;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const numMatch = seg.match(subNumRegex);
    const segNum = numMatch ? Number(normalizeUnicodeDigits(numMatch[1])) : null;
    const plain = stripTagsToText(seg);
    const hasOptions = segmentContainsOptions(seg, plain);
    const introForSublist =
      /\b(?:pernyataan|ciri-ciri|langkah-langkah|faktor|komponen|peristiwa|urutan|hal-hal|statements?|steps?|factors?|characteristics?)\b[\s\S]{0,60}[:：]\s*$/iu.test(
        plain
      ) ||
      /(?:perhatikan|amati|simak)\s+(?:pernyataan|langkah|data|daftar)[\s\S]{0,80}(?:berikut|di\s+bawah)\s*[:!]?\s*$/i.test(
        plain
      ) ||
      /(?:consider|read|observe)\s+the\s+(?:following\s+)?(?:statements?|items?|steps?)[\s\S]{0,60}[:!]?\s*$/i.test(
        plain
      ) ||
      /(?:لاحظ|اقرأ|تأمل)\s+(?:العبارات|الجمل|النقاط)\s+(?:الآتية|التالية)[\s\S]{0,40}[:：!]?\s*$/u.test(
        plain
      );

    if (expectedSubNum !== null && segNum === expectedSubNum && result.length > 0) {
      result[result.length - 1] += '\n' + seg;
      if (hasOptions) {
        expectedSubNum = null;
      } else {
        expectedSubNum++;
      }
      continue;
    }

    expectedSubNum = null;
    result.push(seg);

    if (!hasOptions && introForSublist && i + 1 < segments.length) {
      const nextNumMatch = segments[i + 1].match(subNumRegex);
      if (nextNumMatch && Number(normalizeUnicodeDigits(nextNumMatch[1])) === 1) {
        expectedSubNum = 1;
      }
    }
  }

  return result;
}

const OPTION_MARKER_SEPARATOR = '(?:\\s*[.)\\]:-]\\s+|\\s*[\\u3001\\uFF0E\\uFF09]\\s*)';

const LINE_OPTION_PREFIX_REGEX = new RegExp(
  `^\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})${OPTION_MARKER_SEPARATOR}(.+)$`,
  'u'
);

const HTML_OPTION_MARKER_PREFIX_REGEX = new RegExp(
  `^((?:\\s|<\\/?(?:p|div|strong|b|em|i|u|span)\\b[^>]*>)*)\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})(?:\\s*[.)\\]:-]|\\s*[\\u3001\\uFF0E\\uFF09])(?:\\s|&nbsp;)*([\\s\\S]*)$`,
  'iu'
);

const STANDALONE_OPTION_LABEL_BLOCK_REGEX = new RegExp(
  `<(p|div|li)\\b[^>]*>\\s*(?:<(?:strong|b|em|i|u|span)\\b[^>]*>\\s*)*\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})\\s*[.):\\u3001\\uFF0E-]?\\s*(?:<\\/(?:strong|b|em|i|u|span)>\\s*)*<\\/\\1>\\s*<(p|div)\\b[^>]*>([\\s\\S]*?)<\\/\\3>`,
  'giu'
);

function stripOptionMarkerFromHtml(rawHtml: string): string {
  const m = String(rawHtml || '').match(HTML_OPTION_MARKER_PREFIX_REGEX);
  if (!m) {
    return stripMultilingualOptionPrefix(rawHtml);
  }
  let rest = (m[3] || '').trim();
  // Drop orphaned closing inline emphasis tag at the start (e.g., from "<strong>A.</strong> <img ...>")
  rest = rest.replace(/^(?:\s*<\/(?:strong|b|em|i|u|span)>\s*)+/i, '').trim();
  rest = cleanRichCellOrOptionFragment(rest);
  return rest;
}

function mergeSeparatedOptionLabelAndMediaBlocks(html: string): string {
  if (!/<img\b|<table\b|<svg\b/i.test(html)) return html;
  return html.replace(
    STANDALONE_OPTION_LABEL_BLOCK_REGEX,
    (_full, openTag: string, letter: string, _nextTag: string, nextInner: string) => {
      if (/<(?:img|table|svg)\b/i.test(nextInner)) {
        return `<${openTag}>${letter}. ${nextInner}</${openTag}>`;
      }
      return _full;
    }
  );
}

const LINE_OPTION_STRIP_BLOCK_REGEX = new RegExp(
  `<(p|div|li)[^>]*>\\s*(?:<(?:strong|b|em|i|u|span)\\b[^>]*>\\s*)*\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}${OPTION_MARKER_SEPARATOR}(?:(?!<\\/?\\1\\b)[\\s\\S])*?<\\/\\1>`,
  'giu'
);

const LINE_OPTION_STRIP_IMAGE_BLOCK_REGEX = new RegExp(
  `<(p|div|li)[^>]*>\\s*(?:<(?:strong|b|em|i|u|span)\\b[^>]*>\\s*)*\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}[.):\\u3001\\uFF0E-]?\\s*(?:<\\/(?:strong|b|em|i|u|span)>\\s*)*(?:(?!<\\/?\\1\\b)[\\s\\S])*?<(?:img|table|svg)\\b(?:(?!<\\/?\\1\\b)[\\s\\S])*?<\\/\\1>`,
  'giu'
);

const LINE_OPTION_STRIP_TEXT_REGEX = new RegExp(
  `(?:^|\\n|<br\\s*\\/?>)\\s*\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}${OPTION_MARKER_SEPARATOR}[^\\n<]+`,
  'giu'
);

function segmentContainsOptions(segmentHtml: string, plain: string): boolean {
  const multilineOptRegex = new RegExp(
    `^\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}${OPTION_MARKER_SEPARATOR}`,
    'imu'
  );
  if (multilineOptRegex.test(plain)) return true;
  if (
    new RegExp(`<td[^>]*>\\s*(?:<(?:strong|b|span)[^>]*>\\s*)*\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}[.):\\u3001\\uFF0E\\s-]`, 'iu').test(
      segmentHtml
    )
  ) {
    return true;
  }
  if (
    /<(?:img|table|svg)\b/i.test(segmentHtml) &&
    new RegExp(
      `(?:^|\\n|<br\\s*\\/?>|<(?:p|div|li|td)[^>]*>)\\s*(?:<(?:strong|b|span)[^>]*>\\s*)*\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}[.):\\u3001\\uFF0E-]`,
      'imu'
    ).test(segmentHtml)
  ) {
    return true;
  }
  if (extractInlineOptionsFromLine(plain).length >= 2) return true;
  return false;
}

/**
 * Extracts options placed inside 2-column or grid layout `<table>`s (without harming real data tables)
 * across Latin, Arabic (`أ/ب/ج/د/هـ`), Fullwidth, CJK, etc., preserving any embedded <img> or rich formatting.
 */
function extractOptionsFromLayoutTables(segmentHtml: string): {
  htmlWithoutOptionTables: string;
  tableOptions: string[];
} {
  const tableOptions: string[] = [];
  const tableRegex = /<table[\s\S]*?<\/table>/gi;
  const cellOptRegex = new RegExp(
    `^\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})${OPTION_MARKER_SEPARATOR}(.+)$`,
    'iu'
  );
  const cellMarkerWithRichRegex = new RegExp(
    `^\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})[.)\\]:\\u3001\\uFF0E-]?(?:\\s+([\\s\\S]*))?$`,
    'iu'
  );
  const pairCellLetterRegex = new RegExp(
    `^\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})[.)\\]:\\u3001\\uFF0E-]?$`,
    'iu'
  );

  const htmlWithoutOptionTables = segmentHtml.replace(tableRegex, (tableHtml) => {
    const rawCells = Array.from(tableHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)).map((m) => ({
      raw: m[1],
      plain: stripTagsToText(m[1]).replace(/\s+/g, ' ').trim(),
      hasRich: hasRichOptionMedia(m[1]),
    }));
    if (rawCells.length < 2) return tableHtml;

    // Pattern 1: cells start with "A. ...", "أ. ...", or "A. <img ...>"
    const labeledCells: Array<{ letter: string; text: string }> = [];
    for (const cell of rawCells) {
      if (cell.hasRich) {
        const plainMarker = cell.plain.match(cellMarkerWithRichRegex);
        const latin = plainMarker ? normalizeOptionMarkerToLatin(plainMarker[1], false) : null;
        if (latin) {
          const strippedHtml = stripOptionMarkerFromHtml(cell.raw);
          if (strippedHtml && (hasRichOptionMedia(strippedHtml) || stripTagsToText(strippedHtml).length > 0)) {
            labeledCells.push({ letter: latin, text: strippedHtml });
          }
        }
        continue;
      }
      const m = cell.plain.match(cellOptRegex);
      if (m) {
        const latin = normalizeOptionMarkerToLatin(m[1], false);
        if (latin) labeledCells.push({ letter: latin, text: m[2].trim() });
      }
    }
    if (labeledCells.length >= 2 && labeledCells.some((c) => c.letter === 'A') && labeledCells.some((c) => c.letter === 'B')) {
      labeledCells.sort((a, b) => a.letter.charCodeAt(0) - b.letter.charCodeAt(0));
      tableOptions.push(...labeledCells.map((c) => c.text));
      return '';
    }

    // Pattern 2: row-based key/value option table `<tr><td>A</td><td>Text or <img ...></td></tr>`
    const rows = Array.from(tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
    const rowPairs: Array<{ letter: string; text: string }> = [];
    let isAllOptionRows = rows.length >= 2 && rows.length <= 5;
    for (const row of rows) {
      const rowRawCells = Array.from(row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)).map((m) => ({
        raw: m[1],
        plain: stripTagsToText(m[1]).replace(/\s+/g, ' ').trim(),
        hasRich: hasRichOptionMedia(m[1]),
      }));
      if (rowRawCells.length !== 2) {
        isAllOptionRows = false;
        break;
      }
      const letterMatch = rowRawCells[0].plain.match(pairCellLetterRegex);
      const latin = letterMatch ? normalizeOptionMarkerToLatin(letterMatch[1], false) : null;
      const optionValue = rowRawCells[1].hasRich
        ? cleanRichCellOrOptionFragment(rowRawCells[1].raw)
        : rowRawCells[1].plain;
      if (!latin || !optionValue) {
        isAllOptionRows = false;
        break;
      }
      rowPairs.push({ letter: latin, text: optionValue });
    }
    if (isAllOptionRows && rowPairs.length >= 2) {
      rowPairs.sort((a, b) => a.letter.charCodeAt(0) - b.letter.charCodeAt(0));
      tableOptions.push(...rowPairs.map((c) => c.text));
      return '';
    }

    return tableHtml;
  });

  return { htmlWithoutOptionTables, tableOptions };
}

/**
 * Extracts multiple inline options placed on a single line in any script, e.g.:
 * `A. 10   B. 20   C. 30   D. 40` or `أ. كتاب   ب. قلم   ج. دفتر   د. حقيبة`.
 */
function extractInlineOptionsFromLine(line: string): string[] {
  const inlineRegex = new RegExp(
    `(?:^|\\s)(?:\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})${OPTION_MARKER_SEPARATOR}|([Ⓐ-Ⓔⓐ-ⓔ])\\s+)`,
    'gu'
  );
  const matches = Array.from(line.matchAll(inlineRegex));
  if (matches.length < 2) return [];

  const mappedLetters = matches.map((m) => normalizeOptionMarkerToLatin(m[1] || m[2] || '', false));
  if (mappedLetters[0] !== 'A' || mappedLetters[1] !== 'B') return [];

  const extracted: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const startIdx = (matches[i].index ?? 0) + matches[i][0].length;
    const endIdx = i + 1 < matches.length ? (matches[i + 1].index ?? line.length) : line.length;
    const val = line.slice(startIdx, endIdx).trim();
    if (val) extracted.push(val);
  }
  return extracted.length >= 2 ? extracted : [];
}

function extractInlineOptionsFromHtmlFragment(fragmentHtml: string): string[] {
  const inlineRegex = new RegExp(
    `(?:^|\\s|>)(?:\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})[.)\\]:\\u3001\\uFF0E-]|([Ⓐ-Ⓔⓐ-ⓔ]))(?:\\s|&nbsp;)+`,
    'gu'
  );
  const matches = Array.from(fragmentHtml.matchAll(inlineRegex));
  if (matches.length < 2) return [];

  const mappedLetters = matches.map((m) => normalizeOptionMarkerToLatin(m[1] || m[2] || '', false));
  if (mappedLetters[0] !== 'A' || mappedLetters[1] !== 'B') return [];

  const extracted: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const startIdx = (matches[i].index ?? 0) + matches[i][0].length;
    const endIdx = i + 1 < matches.length ? (matches[i + 1].index ?? fragmentHtml.length) : fragmentHtml.length;
    const rawSlice = fragmentHtml.slice(startIdx, endIdx).trim();
    const cleaned = hasRichOptionMedia(rawSlice)
      ? cleanRichCellOrOptionFragment(rawSlice)
      : stripTagsToText(rawSlice);
    if (cleaned) extracted.push(cleaned);
  }
  return extracted.length >= 2 ? extracted : [];
}

function extractBlockOrLineOptions(bodyHtml: string): {
  options: string[];
  bodyWithoutOptions: string;
} {
  // Guard real data tables in the stem so we never misread tabular stem cells as line options
  const stemTables: string[] = [];
  const guardedHtml = bodyHtml.replace(/<table[\s\S]*?<\/table>/gi, (tbl) => {
    const idx = stemTables.length;
    stemTables.push(tbl);
    return `\n__OPT_TBL_${idx}__\n`;
  });

  // Extract top-level blocks (<p>, <div>, <li>) OR fallback plain segments separated by newlines / <br>
  const blockRegex = /<(p|div|li)\b[^>]*>((?:(?!<\/?\1\b)[\s\S])*)<\/\1>/gi;
  const blocks = Array.from(guardedHtml.matchAll(blockRegex));
  const richBlockOptions: string[] = [];
  const consumedBlocks: string[] = [];

  if (blocks.length > 0 && /<(?:img|table|svg|sub|sup)\b/i.test(guardedHtml)) {
    for (const blk of blocks) {
      const fullBlock = blk[0];
      const innerHtml = blk[2];
      const plain = stripTagsToText(innerHtml);
      const blockHasRich = hasRichOptionMedia(innerHtml);

      if (blockHasRich) {
        const inlineRich = extractInlineOptionsFromHtmlFragment(innerHtml);
        if (inlineRich.length >= 2) {
          richBlockOptions.push(...inlineRich);
          consumedBlocks.push(fullBlock);
          continue;
        }
        const m = innerHtml.match(HTML_OPTION_MARKER_PREFIX_REGEX);
        if (m && normalizeOptionMarkerToLatin(m[2], false)) {
          const val = stripOptionMarkerFromHtml(innerHtml);
          if (val && (hasRichOptionMedia(val) || stripTagsToText(val).length > 0)) {
            richBlockOptions.push(val);
            consumedBlocks.push(fullBlock);
          }
        }
        continue;
      }

      const inlinePlain = extractInlineOptionsFromLine(plain);
      if (inlinePlain.length >= 2) {
        richBlockOptions.push(...inlinePlain);
        consumedBlocks.push(fullBlock);
        continue;
      }
      const mPlain = plain.match(LINE_OPTION_PREFIX_REGEX);
      if (mPlain && normalizeOptionMarkerToLatin(mPlain[1], false)) {
        richBlockOptions.push(mPlain[2].trim());
        consumedBlocks.push(fullBlock);
      }
    }
  }

  if (richBlockOptions.length >= 2) {
    let remaining = guardedHtml;
    for (const blockStr of consumedBlocks) {
      remaining = remaining.replace(blockStr, '');
    }
    remaining = remaining.replace(/__OPT_TBL_(\d+)__/g, (_m, idx) => stemTables[Number(idx)] || '');
    return { options: richBlockOptions, bodyWithoutOptions: remaining };
  }

  // Fallback to plain line-by-line extraction (handles plain text, <br>-separated options, and inline options)
  const plainForLines = stripTagsToText(guardedHtml);
  const lines = plainForLines
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lineOptions: string[] = [];

  for (const line of lines) {
    const inlineOpts = extractInlineOptionsFromLine(line);
    if (inlineOpts.length >= 2) {
      lineOptions.push(...inlineOpts);
      continue;
    }
    const m = line.match(LINE_OPTION_PREFIX_REGEX);
    if (m && normalizeOptionMarkerToLatin(m[1], false)) {
      lineOptions.push(m[2].trim());
    }
  }

  let nextHtml = bodyHtml;
  if (lineOptions.length >= 2) {
    nextHtml = bodyHtml
      .replace(LINE_OPTION_STRIP_BLOCK_REGEX, '')
      .replace(LINE_OPTION_STRIP_IMAGE_BLOCK_REGEX, '')
      .replace(LINE_OPTION_STRIP_TEXT_REGEX, '');
  }

  return { options: lineOptions, bodyWithoutOptions: nextHtml };
}

function parseSingleQuestionSegment(
  segmentHtml: string,
  consolidated?: ConsolidatedAnswerInfo,
  sharedStimulusHtml?: string
): ParsedQuestionDraft | null {
  const normalizedSegmentHtml = mergeSeparatedOptionLabelAndMediaBlocks(segmentHtml);
  const plain = stripTagsToText(normalizedSegmentHtml);
  if ((!plain || plain.length < 2) && !/<(?:img|table|svg)\b/i.test(normalizedSegmentHtml)) {
    return null;
  }

  // Skip stray heading-only blocks in any language (e.g. "PILIHAN GANDA", "SECTION A", "القسم الأول")
  if (
    /^(?:bagian\s+[IVX\d]+|section\s+[A-ZIVX\d]+|part\s+[A-ZIVX\d]+|pilihan\s+ganda(?:\s+kompleks)?|multiple\s+choice(?:\s+questions?)?|true\s*(?:or|\/)\s*false|soal\s+(?:essai|esai|uraian)|essay\s+(?:questions?|section)|petunjuk\s+umum|instructions?|directions?|القسم\s+(?:الأول|الثاني|الثالث)|اختيار\s+من\s+متعدد|الأسئلة\s+المقالية)\b/iu.test(
      plain
    ) &&
    plain.length < 80 &&
    !segmentContainsOptions(normalizedSegmentHtml, plain)
  ) {
    return null;
  }

  let explicitKeyRaw = consolidated?.rawKey || '';
  const keyMatch = plain.match(new RegExp(`${MULTILINGUAL_KEY_LABEL_PATTERN}\\s*[:=：]\\s*([^\\n]+)`, 'iu'));
  if (keyMatch) {
    explicitKeyRaw = keyMatch[1].trim();
  }

  let pembahasan = consolidated?.pembahasan;
  const pembMatch = plain.match(
    new RegExp(`${MULTILINGUAL_EXPLANATION_LABEL_PATTERN}\\s*[:=：]\\s*([^\\n]+)`, 'iu')
  );
  if (pembMatch) {
    pembahasan = pembMatch[1].trim();
  }

  let explicitType: QuestionType | null = null;
  const tipeLineMatch = plain.match(new RegExp(`${MULTILINGUAL_TYPE_LABEL_PATTERN}\\s*[:=：]\\s*([^\\n]+)`, 'iu'));
  if (tipeLineMatch) {
    explicitType = normalizeTabularQuestionType(tipeLineMatch[1]);
  }
  if (!explicitType) {
    if (/(?:PG[\s_-]*Kompleks|Pilihan\s*Ganda\s*Kompleks|Multiple[\s_-]*Select|Multi[\s_-]*Select)/i.test(plain)) {
      explicitType = 'PG_KOMPLEKS';
    } else if (
      /(?:Benar[\s_\/-]*Salah|True[\s_\/-]*False|Vrai[\s_\/-]*Faux|Verdadero[\s_\/-]*Falso|Richtig[\s_\/-]*Falsch|Do[gğ]ru[\s_\/-]*Yanl[ıi][sş]|صح(?:يح)?[\s_\/-]*خطأ|صواب[\s_\/-]*خطأ)/iu.test(
        plain
      )
    ) {
      explicitType = 'BENAR_SALAH';
    } else if (/(?:\(\s*(?:Esai|Essay|Uraian|Open\s*Ended|Short\s*Answer|مقالي)\s*\))/iu.test(plain)) {
      explicitType = 'ESAI';
    }
  }

  const bobotMatch = normalizeUnicodeDigits(plain).match(
    new RegExp(`${MULTILINGUAL_WEIGHT_LABEL_PATTERN}\\s*[:=：]\\s*(\\d{1,3})\\b`, 'iu')
  );
  const explicitBobot = bobotMatch
    ? Math.max(1, Math.min(100, Number(bobotMatch[1])))
    : null;

  // Strip leading question marker: "1. ", "(1) ", "1) ", "Soal 1: ", "Question 1.", "١. ", "第1题"
  const leadQStripRegex = new RegExp(
    `^(\\s*(?:<(?:p|div|strong|b|h[1-6])[^>]*>\\s*)*)(?:(?:${MULTILINGUAL_QUESTION_PREFIX_WORDS})\\s*[0-9٠-٩۰-۹０-９]{1,3}[\\.\\):：]?|\\(?[0-9٠-٩۰-۹０-９]{1,3}[\\.\\)\\u3001\\uFF0E]|第[0-9٠-٩۰-۹０-９]{1,3}题|問[0-9٠-٩۰-۹０-９]{1,3})\\s*`,
    'iu'
  );
  let bodyHtml = normalizedSegmentHtml.replace(leadQStripRegex, '$1');

  // Strip Key / Explanation / Type / Weight metadata lines from body HTML
  const metaLabelsPattern = `(?:${MULTILINGUAL_KEY_LABEL_PATTERN}|${MULTILINGUAL_TYPE_LABEL_PATTERN}|${MULTILINGUAL_WEIGHT_LABEL_PATTERN}|${MULTILINGUAL_EXPLANATION_LABEL_PATTERN})`;
  bodyHtml = bodyHtml
    .replace(
      new RegExp(
        `<(p|div|li)\\b[^>]*>\\s*(?:<(?:strong|b|em|i|u|span)\\b[^>]*>\\s*)*${metaLabelsPattern}\\s*[:=：][\\s\\S]*?<\\/\\1>`,
        'giu'
      ),
      ''
    )
    .replace(new RegExp(`${metaLabelsPattern}\\s*[:=：][^\\n<]+`, 'giu'), '');

  // Extract options from layout tables first (if present)
  const { htmlWithoutOptionTables, tableOptions } = extractOptionsFromLayoutTables(bodyHtml);
  bodyHtml = htmlWithoutOptionTables;

  // Extract block/line options in any script while preserving any embedded <img> or formatting
  const { options: lineOrBlockOptions, bodyWithoutOptions } = extractBlockOrLineOptions(bodyHtml);

  const opsi = tableOptions.length >= 2 ? tableOptions : lineOrBlockOptions;
  if (lineOrBlockOptions.length >= 2 && tableOptions.length < 2) {
    bodyHtml = bodyWithoutOptions;
  }

  // Classify QuestionType & keys
  const parsedKeyLetters = extractOptionLettersFromKey(explicitKeyRaw, opsi.length || 5);
  let tipe: QuestionType = explicitType || 'PG';
  if (!explicitType) {
    if (opsi.length === 2 && isMultilingualBooleanOptionPair(opsi)) {
      tipe = 'BENAR_SALAH';
    } else if (opsi.length === 0) {
      if (classifyMultilingualBoolean(explicitKeyRaw, false) !== null) {
        tipe = 'BENAR_SALAH';
      } else {
        tipe = 'ESAI';
      }
    } else if (parsedKeyLetters.length > 1) {
      tipe = 'PG_KOMPLEKS';
    } else {
      tipe = 'PG';
    }
  }

  let finalOpsi = opsi;
  let kunciJawaban: string[] = [];

  if (tipe === 'BENAR_SALAH') {
    finalOpsi = ['Benar', 'Salah'];
    const directBool = classifyMultilingualBoolean(explicitKeyRaw, true);
    if (directBool) {
      kunciJawaban = [directBool];
    } else if (parsedKeyLetters.length === 1 && opsi.length === 2) {
      const idx = parsedKeyLetters[0].charCodeAt(0) - 65;
      const mappedOpt = classifyMultilingualBoolean(opsi[idx] || '', true);
      kunciJawaban = [mappedOpt || (parsedKeyLetters[0] === 'B' ? 'Salah' : 'Benar')];
    } else {
      kunciJawaban = ['Benar'];
    }
  } else if (tipe === 'ESAI') {
    finalOpsi = [];
    kunciJawaban = explicitKeyRaw ? [explicitKeyRaw] : [];
  } else if (tipe === 'PG_KOMPLEKS') {
    kunciJawaban =
      parsedKeyLetters.length >= 2
        ? parsedKeyLetters
        : parsedKeyLetters.length === 1 && finalOpsi.length >= 2
          ? [parsedKeyLetters[0], parsedKeyLetters[0] === 'A' ? 'B' : 'A']
          : finalOpsi.length >= 2
            ? ['A', 'B']
            : ['A'];
  } else {
    kunciJawaban = parsedKeyLetters.length > 0 ? [parsedKeyLetters[0]] : ['A'];
  }

  const trimmedBody = bodyHtml
    .replace(/<(strong|b|em|i|u|span)\b[^>]*>\s*(?:&nbsp;|\s|<br\s*\/?>)*<\/\1>/gi, '')
    .replace(/<(p|div)\b[^>]*>\s*(?:&nbsp;|\s|<br\s*\/?>)*<\/\1>/gi, '')
    .trim();
  const rtlFallbackAttr = isPredominantlyRtl(plain) ? ' dir="rtl"' : '';
  const stemHtml = trimmedBody || `<p${rtlFallbackAttr}>${escapeHtml(plain)}</p>`;
  const combinedHtml = sharedStimulusHtml
    ? `${sharedStimulusHtml}\n${stemHtml}`
    : stemHtml;
  const finalPertanyaanHtml = /<[a-z][\s\S]*>/i.test(combinedHtml)
    ? combinedHtml
    : `<p${isPredominantlyRtl(combinedHtml) ? ' dir="rtl"' : ''}>${escapeHtml(combinedHtml)}</p>`;

  const cognitive = detectCognitiveLevel(finalPertanyaanHtml, tipe);
  const kesulitan: 'Mudah' | 'Sedang' | 'Sulit' =
    cognitive === 'HOTS (C4-C6)' ? 'Sulit' : cognitive === 'MOTS (C3)' ? 'Sedang' : 'Mudah';

  return {
    tipe,
    pertanyaanHtml: finalPertanyaanHtml,
    opsi: finalOpsi,
    kunciJawaban,
    bobot: explicitBobot ?? (tipe === 'ESAI' ? 20 : tipe === 'PG_KOMPLEKS' ? 15 : 10),
    kesulitan,
    ...(pembahasan ? { pembahasan } : {}),
  };
}

function extractOptionLettersFromKey(rawKey: string, maxOptionCount: number): string[] {
  return extractMultilingualOptionLetters(rawKey, maxOptionCount).letters;
}
