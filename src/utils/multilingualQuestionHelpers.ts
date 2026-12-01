import type { QuestionType } from '../types/cbt';
import { getOptionLetter } from './examLogic.ts';

const ARABIC_INDIC_ZERO = 0x0660;
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0;
const FULLWIDTH_ZERO = 0xff10;

/**
 * Converts Arabic-Indic (`٠-٩`), Persian (`۰-۹`), and Fullwidth (`０-９`) numerals to ASCII `0-9`.
 */
export function normalizeUnicodeDigits(text: string): string {
  return String(text || '').replace(/[\u0660-\u0669\u06f0-\u06f9\uff10-\uff19]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= ARABIC_INDIC_ZERO && code <= ARABIC_INDIC_ZERO + 9) {
      return String(code - ARABIC_INDIC_ZERO);
    }
    if (code >= EXTENDED_ARABIC_INDIC_ZERO && code <= EXTENDED_ARABIC_INDIC_ZERO + 9) {
      return String(code - EXTENDED_ARABIC_INDIC_ZERO);
    }
    if (code >= FULLWIDTH_ZERO && code <= FULLWIDTH_ZERO + 9) {
      return String(code - FULLWIDTH_ZERO);
    }
    return ch;
  });
}

const RTL_SCRIPT_REGEX = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_CHAR_GLOBAL_REGEX = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LTR_ALPHA_GLOBAL_REGEX = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g;

export function containsRtlScript(text: string): boolean {
  return RTL_SCRIPT_REGEX.test(String(text || ''));
}

export function isPredominantlyRtl(text: string): boolean {
  const plain = String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ');
  const rtlMatches = plain.match(RTL_CHAR_GLOBAL_REGEX)?.length ?? 0;
  if (rtlMatches === 0) return false;
  const ltrMatches = plain.match(LTR_ALPHA_GLOBAL_REGEX)?.length ?? 0;
  return rtlMatches >= ltrMatches;
}

/**
 * Character class covering option bullet markers across Latin, Fullwidth Latin, Circled Latin,
 * Arabic Abjadi (أ/ا/إ/آ, ب, ج, د, ه/هـ/ھ/ة), Katakana (ア-オ), Greek (Α-Ε), and Cyrillic (А-Д).
 */
export const MULTILINGUAL_OPTION_LETTER_CLASS =
  '(?:[A-Ea-eＡ-Ｅａ-ｅⒶ-Ⓔⓐ-ⓔأإآابجدهھةア-オΑ-Εα-εА-Д]|هـ)';

export const MULTILINGUAL_QUESTION_PREFIX_WORDS =
  '(?:Soal|Pertanyaan|Question|Questions|Item|No\\.?|Nomor|Number|Numéro|Pregunta|Frage|Soru|Pitakonan|سؤال|السؤال|رقم)';

export const MULTILINGUAL_KEY_LABEL_PATTERN =
  '(?:Kunci\\s*(?:Jawaban)?|Kunci|KJ|Jawaban(?:\\s+Benar)?|Answer\\s*Key|Correct\\s*Answer|Answer|Key|Ans|Solution|Respuesta(?:\\s+Correcta)?|Clé|Réponse|Lösung|Antwort|Cevap(?:\\s+Anahtarı)?|Wangsulan|الإجابة(?:\\s+(?:الصحيحة|النموذجية))?|الجواب(?:\\s+الصحيح)?|المفتاح|答案|正确答案|正解|解答|答え)';

export const MULTILINGUAL_EXPLANATION_LABEL_PATTERN =
  '(?:Pembahasan|Penjelasan|Solusi|Ulasan|Explanation|Rationale|Reason|Explicación|Explication|Erklärung|Açıklama|الشرح|التفسير|التوضيح|التعليل|解析|解説|説明|해설)';

export const MULTILINGUAL_TYPE_LABEL_PATTERN =
  '(?:Tipe(?:\\s+Soal)?|Jenis(?:\\s+Soal)?|Question\\s*Type|Type|Tipo|Typ|النوع|نوع\\s+السؤال|题型|問題形式|유형)';

export const MULTILINGUAL_WEIGHT_LABEL_PATTERN =
  '(?:Bobot(?:\\s+Nilai)?|Skor|Poin|Nilai|Weight|Points?|Score|Marks?|Peso|Punkte|Puan|الدرجة|الوزن|النقاط|分值|配点|점수)';

const MARKER_TO_LATIN_MAP: Record<string, string> = {
  A: 'A',
  B: 'B',
  C: 'C',
  D: 'D',
  E: 'E',
  'Ａ': 'A',
  'Ｂ': 'B',
  'Ｃ': 'C',
  'Ｄ': 'D',
  'Ｅ': 'E',
  'Ⓐ': 'A',
  'Ⓑ': 'B',
  'Ⓒ': 'C',
  'Ⓓ': 'D',
  'Ⓔ': 'E',
  'ⓐ': 'A',
  'ⓑ': 'B',
  'ⓒ': 'C',
  'ⓓ': 'D',
  'ⓔ': 'E',
  // Arabic Abjadi & common variants
  'أ': 'A',
  'إ': 'A',
  'آ': 'A',
  'ا': 'A',
  'ب': 'B',
  'ج': 'C',
  'د': 'D',
  'ه': 'E',
  'هـ': 'E',
  'ھ': 'E',
  'ة': 'E',
  // Japanese Katakana (ア イ ウ エ オ)
  'ア': 'A',
  'イ': 'B',
  'ウ': 'C',
  'エ': 'D',
  'オ': 'E',
  // Greek
  'Α': 'A',
  'α': 'A',
  'Β': 'B',
  'β': 'B',
  'Γ': 'C',
  'γ': 'C',
  'Δ': 'D',
  'δ': 'D',
  'Ε': 'E',
  'ε': 'E',
  // Cyrillic (А Б В Г Д)
  'А': 'A',
  'а': 'A',
  'Б': 'B',
  'б': 'B',
  'В': 'C',
  'в': 'C',
  'Г': 'D',
  'г': 'D',
  'Д': 'E',
  'д': 'E',
};

/**
 * Normalizes an option marker across Latin, Fullwidth, Circled, Arabic (`أ ب ج د هـ`),
 * Katakana (`ア-オ`), Greek, Cyrillic, or optionally digits `1-5` into canonical `'A'..'E'`.
 */
export function normalizeOptionMarkerToLatin(
  rawMarker: string,
  allowNumeric = false
): string | null {
  let clean = normalizeUnicodeDigits(String(rawMarker || ''))
    .trim()
    .replace(/^[\(\[\s]+|[\)\]\.\-:\s\u3001\uFF0E]+$/g, '');
  if (!clean) return null;

  // Strip tatweel (U+0640) unless marker is exactly هـ
  if (clean !== 'هـ') {
    clean = clean.replace(/\u0640/g, '');
  }

  if (MARKER_TO_LATIN_MAP[clean]) return MARKER_TO_LATIN_MAP[clean];
  const upper = clean.toUpperCase();
  if (MARKER_TO_LATIN_MAP[upper]) return MARKER_TO_LATIN_MAP[upper];

  if (allowNumeric && /^[1-5]$/.test(clean)) {
    return getOptionLetter(Number(clean) - 1);
  }
  return null;
}

const OPTION_PREFIX_STRIP_REGEX = new RegExp(
  `^(?:\\(?${MULTILINGUAL_OPTION_LETTER_CLASS}\\s*[\\)\\.\\]\\-:\\u3001\\uFF0E]|\\(${MULTILINGUAL_OPTION_LETTER_CLASS}\\)|\\[${MULTILINGUAL_OPTION_LETTER_CLASS}\\]|[Ⓐ-Ⓔⓐ-ⓔ]|(?:[1-5]|[١-٥]|[۱-۵]|[１-５])\\s*[\\.\\)\\-:\\u3001\\uFF0E])\\s+`,
  'u'
);

const STANDALONE_CIRCLED_PREFIX_REGEX = /^[Ⓐ-Ⓔⓐ-ⓔ]\s*/u;

export function stripMultilingualOptionPrefix(text: string): string {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return trimmed
    .replace(OPTION_PREFIX_STRIP_REGEX, '')
    .replace(STANDALONE_CIRCLED_PREFIX_REGEX, '')
    .trim();
}

/**
 * Classifies multilingual True/False strings into canonical CBT `'Benar'` or `'Salah'`.
 * Set `allowSingleLetter = true` only when the question type is already known to be `BENAR_SALAH`,
 * so single MCQ letters like `"B"` or `"S"` never misclassify general questions as True/False.
 */
export function classifyMultilingualBoolean(
  value: string,
  allowSingleLetter = false
): 'Benar' | 'Salah' | null {
  const clean = String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[\u064B-\u065F\u0670]/g, '') // Strip Arabic diacritics/harakat for comparison
    .replace(/[.\-_()[\]{}:：!！?؟،,。]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!clean) return null;

  const trueWords = new Set([
    'benar',
    'true',
    'betul',
    'tepat',
    'sesuai',
    'vrai',
    'verdadero',
    'verdad',
    'richtig',
    'wahr',
    'dogru',
    'doğru',
    'leres',
    'bener',
    'صحيح',
    'صح',
    'صواب',
    'حقيقي',
    'نعم',
    '对',
    '對',
    '正确',
    '正確',
    '正',
    '○',
    '〇',
    '◯',
    '참',
  ]);

  const falseWords = new Set([
    'salah',
    'false',
    'keliru',
    'tidak tepat',
    'tidak sesuai',
    'faux',
    'falso',
    'falsch',
    'yanlis',
    'yanlış',
    'kliru',
    'lepat',
    'خطأ',
    'خطا',
    'غلط',
    'خاطئ',
    'لا',
    '错',
    '錯',
    '错误',
    '錯誤',
    '誤',
    '×',
    '✕',
    '✗',
    '거짓',
  ]);

  if (trueWords.has(clean)) return 'Benar';
  if (falseWords.has(clean)) return 'Salah';

  if (allowSingleLetter) {
    if (clean === 'b' || clean === 't' || clean === 'v' || clean === 'r' || clean === 'y' || clean === 'ص') {
      return 'Benar';
    }
    if (clean === 's' || clean === 'f' || clean === 'x' || clean === 'خ' || clean === 'غ') {
      return 'Salah';
    }
  }

  return null;
}

export function isMultilingualBooleanOptionPair(options: string[]): boolean {
  if (!Array.isArray(options) || options.length !== 2) return false;
  const first = classifyMultilingualBoolean(options[0], false);
  const second = classifyMultilingualBoolean(options[1], false);
  return first !== null && second !== null && first !== second;
}

/**
 * Normalizes multilingual question type labels to canonical CBT `QuestionType`.
 */
export function normalizeMultilingualQuestionType(rawType: string): QuestionType | null {
  const stripped = String(rawType || '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .trim();
  if (!stripped) return null;

  const upper = stripped.toUpperCase().replace(/[\s/-]+/g, '_');

  if (
    upper === 'PG_KOMPLEKS' ||
    upper === 'PGK' ||
    upper === 'PILIHAN_GANDA_KOMPLEKS' ||
    upper === 'PG_COMPLEX' ||
    upper === 'MULTIPLE_SELECT' ||
    upper === 'MULTI_SELECT' ||
    upper === 'CHECKBOX' ||
    upper === 'CHECKBOXES' ||
    upper.includes('KOMPLEKS') ||
    /متعدد(?:ة)?\s*الإجابات|اختيارات?\s*متعددة|أكثر\s*من\s*إجابة|多选|複数選択/u.test(stripped)
  ) {
    return 'PG_KOMPLEKS';
  }

  if (
    upper === 'BENAR_SALAH' ||
    upper === 'BENAR/SALAH' ||
    upper === 'BS' ||
    upper === 'B_S' ||
    upper === 'TRUE_FALSE' ||
    upper === 'TF' ||
    upper === 'T_F' ||
    upper === 'VRAI_FAUX' ||
    upper === 'VERDADERO_FALSO' ||
    upper === 'RICHTIG_FALSCH' ||
    upper === 'DOGRU_YANLIS' ||
    upper === 'DOĞRU_YANLIŞ' ||
    /صواب\s*(?:و|أو|\/|-)\s*خطأ|صح\s*(?:و|أو|\/|-)\s*خطأ|صحيح\s*(?:و|أو|\/|-)\s*خطأ|判断|正誤|真偽|참\/거짓/u.test(
      stripped
    )
  ) {
    return 'BENAR_SALAH';
  }

  if (
    upper === 'ESAI' ||
    upper === 'ESSAY' ||
    upper === 'URAIAN' ||
    upper === 'ISIAN' ||
    upper === 'OPEN_ENDED' ||
    upper === 'SHORT_ANSWER' ||
    upper === 'SUBJECTIVE' ||
    upper === 'FREE_TEXT' ||
    upper === 'DESARROLLO' ||
    upper === 'RÉDACTION' ||
    upper === 'OFFENE_FRAGE' ||
    /مقالي|مقالية|إنشائي|إجابة\s*قصيرة|问答|簡答|記述/u.test(stripped)
  ) {
    return 'ESAI';
  }

  if (
    upper === 'PG' ||
    upper === 'PILIHAN_GANDA' ||
    upper === 'PILGAN' ||
    upper === 'MULTIPLE_CHOICE' ||
    upper === 'MCQ' ||
    upper === 'SINGLE_CHOICE' ||
    upper === 'QCM' ||
    upper === 'OPCIÓN_MÚLTIPLE' ||
    upper === 'OPCION_MULTIPLE' ||
    upper === 'SELECCIÓN_MÚLTIPLE' ||
    upper === 'MEHRFACHAUSWAHL' ||
    upper === 'ÇOKTAN_SEÇMELI' ||
    upper === 'COKTAN_SECMELI' ||
    /اختيار\s*من\s*متعدد|الاختيار\s*من\s*متعدد|单选|選択問題|객관식/u.test(stripped)
  ) {
    return 'PG';
  }

  return null;
}

/**
 * Extracts canonical option letters (`['A']..['E']`) from multilingual answer strings
 * such as `"A dan C"`, `"A and C"`, `"أ و ج"`, `"AC"`, `"Ａ、Ｃ"`, `"٢"`, etc.
 */
export function extractMultilingualOptionLetters(
  rawKey: string,
  maxOptions = 5
): { letters: string[]; invalidTokens: string[] } {
  const validCount = Math.max(1, Math.min(5, maxOptions));
  const validRange = 'ABCDE'.slice(0, validCount);

  const normalized = normalizeUnicodeDigits(String(rawKey || '')).trim();
  if (!normalized) return { letters: [], invalidTokens: [] };

  const tokens = normalized
    .split(/(?:[,;/&|+،、]|\s+(?:dan|and|or|et|y|o|und|oder|ve|و|أو)\s+)/iu)
    .map((t) => t.trim())
    .filter(Boolean);

  const letters: string[] = [];
  const invalidTokens: string[] = [];

  for (const token of tokens) {
    // Check single marker directly first
    const direct = normalizeOptionMarkerToLatin(token, true);
    if (direct) {
      if (validRange.includes(direct)) {
        if (!letters.includes(direct)) letters.push(direct);
      } else {
        invalidTokens.push(token);
      }
      continue;
    }

    // Check compact multi-letter forms like "AC", "ABC", "أج"
    const compact = token.replace(/[\s()[\].:\-]/g, '');
    if (compact.length >= 2 && compact.length <= 5) {
      const chars: string[] = [];
      let allMarkers = true;
      for (let i = 0; i < compact.length; i++) {
        // Handle Arabic 2-char هـ marker
        const slice = compact.slice(i, i + 2) === 'هـ' ? 'هـ' : compact[i];
        if (slice === 'هـ') i++;
        const mapped = normalizeOptionMarkerToLatin(slice, false);
        if (!mapped) {
          allMarkers = false;
          break;
        }
        chars.push(mapped);
      }
      if (allMarkers && chars.length >= 2) {
        for (const ch of chars) {
          if (validRange.includes(ch)) {
            if (!letters.includes(ch)) letters.push(ch);
          } else {
            invalidTokens.push(ch);
          }
        }
        continue;
      }
    }

    // Fallback: look for leading option prefix like "B. Madrid" or "ب. الرياض"
    const leadingMatch = token.match(
      new RegExp(`^\\(?(${MULTILINGUAL_OPTION_LETTER_CLASS})\\s*[\\.\\)\\]\\-:\\u3001\\uFF0E]`, 'u')
    );
    if (leadingMatch) {
      const mapped = normalizeOptionMarkerToLatin(leadingMatch[1], false);
      if (mapped && validRange.includes(mapped)) {
        if (!letters.includes(mapped)) letters.push(mapped);
        continue;
      }
    }

    invalidTokens.push(token);
  }

  return { letters, invalidTokens };
}

export interface MultilingualTabularColumnMap {
  headerRowIdx: number;
  noCol: number;
  pertanyaanCol: number;
  tipeCol: number;
  opsiCols: number[]; // indices for A..E (-1 if absent)
  kunciCol: number;
  bobotCol: number;
  pembahasanCol: number;
}

/**
 * Detects structured question bank header rows in Indonesian, English, Arabic,
 * European, regional, or CJK languages.
 */
export function detectMultilingualTabularHeaderColumns(
  rows: string[][]
): MultilingualTabularColumnMap | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const maxScan = Math.min(rows.length, 6);

  for (let r = 0; r < maxScan; r++) {
    const rawRow = rows[r] || [];
    const normCells = rawRow.map((c) =>
      normalizeUnicodeDigits(String(c || ''))
        .replace(/[\u064B-\u065F\u0670]/g, '')
        .trim()
        .toLowerCase()
        .replace(/[_\s]+/g, ' ')
    );

    const noCol = normCells.findIndex((h) =>
      /^(?:no\.?|nomor|num|number|#|الرقم|رقم|番号|题号|번호)$/i.test(h)
    );

    const pertanyaanCol = normCells.findIndex(
      (h) =>
        /(?:pertanyaan|soal|question|stem|prompt|pregunta|énoncé|frage|soru|pitakonan|السؤال|سؤال|نص\s*السؤال|问题|題目|問題|질문)/i.test(
          h
        ) && !/(?:tipe|type|jenis|نوع|题型)/i.test(h)
    );

    const tipeCol = normCells.findIndex((h) =>
      /(?:tipe|jenis|type|question type|tipo|typ|النوع|نوع\s*السؤال|题型|問題形式|유형)/i.test(h)
    );

    const kunciCol = normCells.findIndex((h) =>
      /(?:kunci|jawaban|answer|key|respuesta|réponse|clé|lösung|cevap|wangsulan|الإجابة|الجواب|المفتاح|答案|正解|정답)/i.test(
        h
      )
    );

    const bobotCol = normCells.findIndex((h) =>
      /(?:bobot|skor|poin|nilai|weight|points?|score|marks?|peso|punkte|puan|الدرجة|الوزن|النقاط|分值|配点|점수)/i.test(
        h
      )
    );

    const pembahasanCol = normCells.findIndex((h) =>
      /(?:pembahasan|penjelasan|solusi|explanation|rationale|explicación|explication|erklärung|açıklama|الشرح|التفسير|التوضيح|解析|解説|해설)/i.test(
        h
      )
    );

    const opsiCols = [
      { latin: 'a', aliases: ['a', '1', 'أ', 'ا', 'ア'] },
      { latin: 'b', aliases: ['b', '2', 'ب', 'イ'] },
      { latin: 'c', aliases: ['c', '3', 'ج', 'ウ'] },
      { latin: 'd', aliases: ['d', '4', 'د', 'エ'] },
      { latin: 'e', aliases: ['e', '5', 'ه', 'هـ', 'オ'] },
    ].map(({ latin, aliases }) =>
      normCells.findIndex((h) => {
        if (!h) return false;
        const compact = h.replace(/[()[\].:\-]/g, '').trim();
        if (aliases.includes(compact)) return true;
        return aliases.some((al) =>
          new RegExp(
            `^(?:opsi|pilihan|option|choice|opción|opcion|choix|wahl|seçenek|خيار|الخيار|اختيار|选项|選択肢|보기)\\s*${al}$`,
            'i'
          ).test(compact) || h === `${latin}`
        );
      })
    );

    const hasAnyOpsi = opsiCols.some((idx) => idx !== -1);
    if (pertanyaanCol !== -1 && (hasAnyOpsi || kunciCol !== -1)) {
      return {
        headerRowIdx: r,
        noCol,
        pertanyaanCol,
        tipeCol,
        opsiCols,
        kunciCol,
        bobotCol,
        pembahasanCol,
      };
    }
  }

  return null;
}
