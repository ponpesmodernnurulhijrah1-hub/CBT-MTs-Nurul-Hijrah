import type { QuestionType } from '../types/cbt';
import { getOptionLetter } from './examLogic';
import { parseCsvTextToRows } from './questionParser';

export type ValidationSeverity = 'error' | 'warning';

export type ValidationField =
  | 'struktur'
  | 'header'
  | 'kolom'
  | 'nomor'
  | 'pertanyaan'
  | 'tipe'
  | 'opsi'
  | 'kunci'
  | 'bobot';

export interface ImportValidationIssue {
  id: string;
  severity: ValidationSeverity;
  lineNumber: number;
  endLineNumber?: number;
  questionNumber?: number;
  sheetName?: string;
  field: ValidationField;
  message: string;
  snippet?: string;
}

export interface ImportValidationReport {
  isValid: boolean;
  formatKind: 'csv' | 'spreadsheet' | 'docx' | 'text' | 'empty';
  totalDetectedQuestions: number;
  errorCount: number;
  warningCount: number;
  issues: ImportValidationIssue[];
  summary: string;
}

export interface IndexedTableRow {
  lineNumber: number;
  cells: string[];
}

export interface CsvParseWithLinesResult {
  delimiter: ',' | ';' | '\t';
  rows: IndexedTableRow[];
  unclosedQuoteLine: number | null;
}

interface IndexedTextLine {
  lineNumber: number;
  text: string;
}

interface TabularColumnMap {
  headerRowIdx: number;
  noCol: number;
  pertanyaanCol: number;
  tipeCol: number;
  opsiCols: number[]; // A..E
  kunciCol: number;
  bobotCol: number;
  pembahasanCol: number;
}

function normalizeHeaderCell(val: string): string {
  return String(val || '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTabularType(rawType: string): QuestionType | null {
  const upper = String(rawType || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\/-]+/g, '_');
  if (!upper) return null;
  if (upper === 'PG_KOMPLEKS' || upper === 'PGK' || upper === 'PILIHAN_GANDA_KOMPLEKS') {
    return 'PG_KOMPLEKS';
  }
  if (
    upper === 'BENAR_SALAH' ||
    upper === 'BS' ||
    upper === 'B_S' ||
    upper === 'TRUE_FALSE' ||
    upper === 'BENAR_/_SALAH' ||
    upper === 'BENAR' ||
    upper === 'SALAH'
  ) {
    return 'BENAR_SALAH';
  }
  if (upper === 'ESAI' || upper === 'ESSAY' || upper === 'URAIAN') {
    return 'ESAI';
  }
  if (upper === 'PG' || upper === 'PILIHAN_GANDA') {
    return 'PG';
  }
  return null;
}

function extractKeyLettersStrict(rawKey: string): {
  letters: string[];
  invalidTokens: string[];
} {
  const cleaned = String(rawKey || '').trim();
  if (!cleaned) return { letters: [], invalidTokens: [] };

  // Split by comma, semicolon, slash, pipe, ampersand, whitespace, or "dan"
  const rawTokens = cleaned
    .split(/[,;/|&\s]+|\bdan\b/i)
    .map((t) => t.replace(/^[\(\[]+|[\)\]\.]+$/g, '').trim())
    .filter(Boolean);

  const letters: string[] = [];
  const invalidTokens: string[] = [];

  for (const tok of rawTokens) {
    // Allow standalone A-E or "Opsi A" / "Pilihan B"
    const optMatch = tok.match(/^(?:opsi|pilihan)?\s*([A-Za-z])$/i);
    if (optMatch) {
      const upper = optMatch[1].toUpperCase();
      if (/^[A-E]$/.test(upper)) {
        if (!letters.includes(upper)) letters.push(upper);
      } else {
        invalidTokens.push(tok);
      }
      continue;
    }

    // Compact multi-letter like "AC" or "ABC"
    if (/^[A-Ea-e]{2,5}$/.test(tok)) {
      for (const ch of tok.toUpperCase()) {
        if (!letters.includes(ch)) letters.push(ch);
      }
      continue;
    }

    invalidTokens.push(tok);
  }

  return { letters, invalidTokens };
}

function truncateSnippet(text: string, maxLen = 90): string | undefined {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/**
 * Parses CSV/TSV text while preserving the exact 1-based physical starting line number
 * of every row (accurate even across quoted multiline questions) and detecting unclosed quotes.
 */
export function parseCsvWithLineNumbers(rawCsv: string): CsvParseWithLinesResult {
  const input = String(rawCsv || '').replace(/^\uFEFF/, '');
  if (!input.trim()) {
    return { delimiter: ',', rows: [], unclosedQuoteLine: null };
  }

  // Detect delimiter from first 5 non-empty lines
  const sampleLines = input.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
  const delimiters: Array<',' | ';' | '\t'> = [',', ';', '\t'];
  let bestDelimiter: ',' | ';' | '\t' = ',';
  let bestScore = -1;

  for (const delim of delimiters) {
    const counts: number[] = [];
    for (const line of sampleLines) {
      let inQ = false;
      let cols = 1;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQ && line[i + 1] === '"') {
            i++;
          } else {
            inQ = !inQ;
          }
        } else if (!inQ && ch === delim) {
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

  const rows: IndexedTableRow[] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;
  let currentLine = 1;
  let rowStartLine = 1;
  let quoteStartLine: number | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
          quoteStartLine = null;
        }
      } else {
        if (ch === '\r') {
          if (input[i + 1] === '\n') i++;
          currentLine++;
          currentCell += '\n';
        } else if (ch === '\n') {
          currentLine++;
          currentCell += '\n';
        } else {
          currentCell += ch;
        }
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      quoteStartLine = currentLine;
    } else if (ch === bestDelimiter) {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      currentRow.push(currentCell.trim());
      if (currentRow.some(Boolean)) {
        rows.push({ lineNumber: rowStartLine, cells: currentRow });
      }
      currentLine++;
      rowStartLine = currentLine;
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  currentRow.push(currentCell.trim());
  if (currentRow.some(Boolean)) {
    rows.push({ lineNumber: rowStartLine, cells: currentRow });
  }

  return {
    delimiter: bestDelimiter,
    rows,
    unclosedQuoteLine: inQuotes ? quoteStartLine ?? rowStartLine : null,
  };
}

function detectTabularHeaderColumns(rows: IndexedTableRow[]): TabularColumnMap | null {
  const maxHeaderSearch = Math.min(rows.length, 4);
  for (let r = 0; r < maxHeaderSearch; r++) {
    const cells = rows[r].cells.map(normalizeHeaderCell);
    if (cells.length < 2) continue;

    let noCol = -1;
    let pertanyaanCol = -1;
    let tipeCol = -1;
    let kunciCol = -1;
    let bobotCol = -1;
    let pembahasanCol = -1;
    const opsiCols = [-1, -1, -1, -1, -1];

    cells.forEach((cell, idx) => {
      if (!cell) return;
      if (noCol === -1 && /^(?:no|nomor|no\.?)$/i.test(cell)) {
        noCol = idx;
      } else if (
        pertanyaanCol === -1 &&
        /^(?:pertanyaan|soal|butir\s+soal|teks\s+soal|question|isi\s+soal)$/i.test(cell)
      ) {
        pertanyaanCol = idx;
      } else if (tipeCol === -1 && /^(?:tipe|tipe\s+soal|jenis|jenis\s+soal|type)$/i.test(cell)) {
        tipeCol = idx;
      } else if (
        kunciCol === -1 &&
        /^(?:kunci|kunci\s+jawaban|jawaban|jawaban\s+benar|answer(?:\s+key)?|key)$/i.test(cell)
      ) {
        kunciCol = idx;
      } else if (bobotCol === -1 && /^(?:bobot|bobot\s+nilai|skor|poin|score|weight)$/i.test(cell)) {
        bobotCol = idx;
      } else if (
        pembahasanCol === -1 &&
        /^(?:pembahasan|penjelasan|keterangan|explanation)$/i.test(cell)
      ) {
        pembahasanCol = idx;
      } else {
        const optMatch = cell.match(/^(?:opsi|pilihan|jawaban|option)?\s*([a-e])$/i);
        if (optMatch) {
          const optIdx = optMatch[1].toUpperCase().charCodeAt(0) - 65;
          if (optIdx >= 0 && optIdx < 5 && opsiCols[optIdx] === -1) {
            opsiCols[optIdx] = idx;
          }
        }
      }
    });

    if (pertanyaanCol !== -1) {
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

export function validateTabularRows(
  indexedRows: IndexedTableRow[],
  options?: { formatKind?: 'csv' | 'spreadsheet'; sheetName?: string; unclosedQuoteLine?: number | null }
): ImportValidationReport {
  const formatKind = options?.formatKind ?? 'spreadsheet';
  const sheetName = options?.sheetName;
  const issues: ImportValidationIssue[] = [];
  let issueSeq = 1;
  const pushIssue = (issue: Omit<ImportValidationIssue, 'id' | 'sheetName'>) => {
    issues.push({
      id: `val-${issueSeq++}`,
      ...(sheetName ? { sheetName } : {}),
      ...issue,
    });
  };

  if (options?.unclosedQuoteLine) {
    pushIssue({
      severity: 'error',
      lineNumber: options.unclosedQuoteLine,
      field: 'struktur',
      message: `Tanda kutip ganda (") tidak ditutup mulai Baris ${options.unclosedQuoteLine}, sehingga kolom pada baris berikutnya berisiko bergeser.`,
    });
  }

  if (indexedRows.length === 0) {
    pushIssue({
      severity: 'error',
      lineNumber: 1,
      field: 'struktur',
      message:
        'File tabel kosong atau tidak memiliki data soal. Unduh template CSV (.csv) lalu isi minimal 1 baris soal.',
    });
    return finalizeReport(formatKind, 0, issues);
  }

  const colMap = detectTabularHeaderColumns(indexedRows);
  if (!colMap) {
    const firstRow = indexedRows[0];
    const looksUnsplitCsv = formatKind === 'csv' && firstRow.cells.length <= 1;
    pushIssue({
      severity: 'error',
      lineNumber: firstRow.lineNumber,
      field: 'header',
      message: looksUnsplitCsv
        ? 'Kolom CSV gagal terpisah (terbaca hanya 1 kolom). Pastikan pemisah antar kolom konsisten menggunakan koma (,) atau titik koma (;), serta header memakai: No, Tipe, Pertanyaan, Opsi A, Opsi B, Opsi C, Opsi D, Opsi E, Kunci Jawaban, Bobot, Pembahasan.'
        : 'Kolom wajib "Pertanyaan" tidak ditemukan di baris header. Gunakan header template standar: No, Tipe, Pertanyaan, Opsi A, Opsi B, Opsi C, Opsi D, Opsi E, Kunci Jawaban, Bobot, Pembahasan.',
      snippet: truncateSnippet(firstRow.cells.join(' | ')),
    });
    return finalizeReport(formatKind, 0, issues);
  }

  const headerRow = indexedRows[colMap.headerRowIdx];
  const headerLine = headerRow.lineNumber;
  const headerColCount = headerRow.cells.length;
  const hasAnyOpsiCol = colMap.opsiCols.some((c) => c !== -1);

  if (!hasAnyOpsiCol && colMap.kunciCol === -1) {
    pushIssue({
      severity: 'error',
      lineNumber: headerLine,
      field: 'header',
      message:
        'Baris header tidak memiliki kolom opsi (Opsi A..D) maupun kolom "Kunci Jawaban". Sesuaikan header dengan template CSV.',
      snippet: truncateSnippet(headerRow.cells.join(' | ')),
    });
    return finalizeReport(formatKind, 0, issues);
  }

  if (colMap.kunciCol === -1) {
    pushIssue({
      severity: 'warning',
      lineNumber: headerLine,
      field: 'header',
      message:
        'Kolom "Kunci Jawaban" belum ada di baris header. Tambahkan kolom "Kunci Jawaban" agar kunci soal terbaca otomatis.',
    });
  }

  const dataRows = indexedRows.slice(colMap.headerRowIdx + 1);
  if (dataRows.length === 0) {
    pushIssue({
      severity: 'error',
      lineNumber: headerLine,
      field: 'struktur',
      message:
        'Header template sudah benar, namun belum ada satu pun baris soal di bawah baris header.',
    });
    return finalizeReport(formatKind, 0, issues);
  }

  const seenQuestionNumbers = new Set<number>();
  let totalQuestions = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const { lineNumber, cells } = dataRows[i];
    if (!cells.some(Boolean)) continue;

    totalQuestions++;
    const rawNo = colMap.noCol !== -1 ? String(cells[colMap.noCol] || '').trim() : '';
    const parsedNo = /^\d+$/.test(rawNo) ? Number(rawNo) : undefined;
    const questionNumber = parsedNo ?? totalQuestions;

    if (parsedNo !== undefined) {
      if (seenQuestionNumbers.has(parsedNo)) {
        pushIssue({
          severity: 'warning',
          lineNumber,
          questionNumber,
          field: 'nomor',
          message: `Nomor soal #${parsedNo} duplikat dengan baris sebelumnya.`,
        });
      }
      seenQuestionNumbers.add(parsedNo);
    }

    // Column count checks
    const requiredMinCols = Math.max(colMap.pertanyaanCol + 1, colMap.kunciCol + 1);
    if (cells.length > headerColCount) {
      pushIssue({
        severity: 'error',
        lineNumber,
        questionNumber,
        field: 'kolom',
        message: `Jumlah kolom berlebih (${cells.length} kolom, sedangkan header ${headerColCount} kolom). Jika teks soal atau opsi mengandung tanda koma/titik koma, apit isi sel dengan tanda kutip "...".`,
        snippet: truncateSnippet(cells.join(' | ')),
      });
    } else if (cells.length < requiredMinCols) {
      pushIssue({
        severity: 'error',
        lineNumber,
        questionNumber,
        field: 'kolom',
        message: `Jumlah kolom tidak lengkap (${cells.length} kolom, minimal ${requiredMinCols} kolom agar mencapai kolom Kunci Jawaban).`,
        snippet: truncateSnippet(cells.join(' | ')),
      });
    }

    const rawPertanyaan = String(cells[colMap.pertanyaanCol] || '').trim();
    if (!rawPertanyaan) {
      pushIssue({
        severity: 'error',
        lineNumber,
        questionNumber,
        field: 'pertanyaan',
        message: `Kolom "Pertanyaan" kosong pada Soal #${questionNumber}.`,
        snippet: truncateSnippet(cells.join(' | ')),
      });
    }

    const rawType = colMap.tipeCol !== -1 ? String(cells[colMap.tipeCol] || '').trim() : '';
    let explicitType: QuestionType | null = null;
    if (colMap.tipeCol !== -1 && rawType) {
      explicitType = normalizeTabularType(rawType);
      if (!explicitType) {
        pushIssue({
          severity: 'error',
          lineNumber,
          questionNumber,
          field: 'tipe',
          message: `Nilai Tipe "${rawType}" tidak dikenali. Gunakan salah satu: PG, PG_KOMPLEKS, BENAR_SALAH, atau ESAI.`,
          snippet: rawType,
        });
      }
    }

    // Validate Bobot
    if (colMap.bobotCol !== -1) {
      const rawBobot = String(cells[colMap.bobotCol] || '').trim();
      if (rawBobot) {
        const numericBobot = Number(rawBobot.replace(',', '.'));
        if (!Number.isFinite(numericBobot) || numericBobot < 1 || numericBobot > 100) {
          pushIssue({
            severity: 'error',
            lineNumber,
            questionNumber,
            field: 'bobot',
            message: `Nilai Bobot "${rawBobot}" harus berupa angka antara 1 sampai 100.`,
            snippet: rawBobot,
          });
        }
      }
    }

    const optionSlots = colMap.opsiCols.map((colIdx) =>
      colIdx !== -1 ? String(cells[colIdx] || '').trim() : ''
    );
    const filledIndices = optionSlots
      .map((val, idx) => (val ? idx : -1))
      .filter((idx) => idx >= 0);
    const filledLetters = filledIndices.map((idx) => getOptionLetter(idx));

    const rawKey = colMap.kunciCol !== -1 ? String(cells[colMap.kunciCol] || '').trim() : '';
    const { letters: keyLetters, invalidTokens } = extractKeyLettersStrict(rawKey);

    let effectiveType: QuestionType | null = explicitType;
    if (!effectiveType) {
      if (filledIndices.length === 0) {
        effectiveType = /^(?:benar|salah|true|false)$/i.test(rawKey) ? 'BENAR_SALAH' : 'ESAI';
      } else if (keyLetters.length > 1) {
        effectiveType = 'PG_KOMPLEKS';
      } else {
        effectiveType = 'PG';
      }
    }

    if (effectiveType === 'PG' || effectiveType === 'PG_KOMPLEKS') {
      if (filledIndices.length < 2) {
        pushIssue({
          severity: 'error',
          lineNumber,
          questionNumber,
          field: 'opsi',
          message: `Soal tipe ${effectiveType} minimal harus memiliki 2 pilihan jawaban terisi (Opsi A dan Opsi B).`,
          snippet: truncateSnippet(rawPertanyaan),
        });
      } else {
        const maxFilledIdx = filledIndices[filledIndices.length - 1];
        for (let idx = 0; idx < maxFilledIdx; idx++) {
          if (!optionSlots[idx]) {
            pushIssue({
              severity: 'warning',
              lineNumber,
              questionNumber,
              field: 'opsi',
              message: `Opsi ${getOptionLetter(idx)} kosong padahal Opsi ${getOptionLetter(maxFilledIdx)} terisi — rapikan agar urutan huruf opsi berurutan.`,
            });
            break;
          }
        }
      }

      if (colMap.kunciCol !== -1) {
        if (!rawKey) {
          pushIssue({
            severity: 'error',
            lineNumber,
            questionNumber,
            field: 'kunci',
            message: `Kolom "Kunci Jawaban" masih kosong (isi dengan ${
              effectiveType === 'PG_KOMPLEKS' ? 'huruf pilihan benar, misal: A, C' : 'satu huruf pilihan benar, misal: B'
            }).`,
            snippet: truncateSnippet(rawPertanyaan),
          });
        } else {
          const outOfRange = keyLetters.filter((l) => !filledLetters.includes(l));
          if (invalidTokens.length > 0 || outOfRange.length > 0 || keyLetters.length === 0) {
            const availLabel = filledLetters.length > 0 ? filledLetters.join(', ') : 'A–D (belum diisi)';
            pushIssue({
              severity: 'error',
              lineNumber,
              questionNumber,
              field: 'kunci',
              message: `Kunci Jawaban "${rawKey}" tidak sesuai dengan opsi yang tersedia (${availLabel}).`,
              snippet: rawKey,
            });
          } else if (effectiveType === 'PG' && keyLetters.length > 1) {
            pushIssue({
              severity: 'warning',
              lineNumber,
              questionNumber,
              field: 'kunci',
              message: `Soal bertipe PG memiliki ${keyLetters.length} kunci (${keyLetters.join(', ')}). Ubah kolom Tipe menjadi PG_KOMPLEKS jika jawaban benar lebih dari satu.`,
            });
          } else if (effectiveType === 'PG_KOMPLEKS' && keyLetters.length < 2) {
            pushIssue({
              severity: 'warning',
              lineNumber,
              questionNumber,
              field: 'kunci',
              message: `Soal bertipe PG_KOMPLEKS idealnya memiliki minimal 2 kunci jawaban benar (saat ini hanya "${keyLetters[0]}").`,
            });
          }
        }
      }
    } else if (effectiveType === 'BENAR_SALAH') {
      if (colMap.kunciCol !== -1) {
        if (!rawKey) {
          pushIssue({
            severity: 'error',
            lineNumber,
            questionNumber,
            field: 'kunci',
            message: `Kolom "Kunci Jawaban" tipe BENAR_SALAH masih kosong. Isi dengan "Benar" atau "Salah".`,
          });
        } else if (!/^(?:benar|salah|true|false|b|s)$/i.test(rawKey)) {
          pushIssue({
            severity: 'error',
            lineNumber,
            questionNumber,
            field: 'kunci',
            message: `Kunci Jawaban "${rawKey}" tidak valid untuk tipe BENAR_SALAH. Gunakan "Benar" atau "Salah".`,
            snippet: rawKey,
          });
        }
      }
    } else if (effectiveType === 'ESAI') {
      if (colMap.kunciCol !== -1 && !rawKey) {
        pushIssue({
          severity: 'warning',
          lineNumber,
          questionNumber,
          field: 'kunci',
          message: `Kunci Jawaban / Rubrik ESAI pada Soal #${questionNumber} masih kosong (opsional, bisa diisi Smart AI).`,
        });
      }
    }
  }

  return finalizeReport(formatKind, totalQuestions, issues);
}

function decodeHtmlEntities(text: string): string {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function normalizeHtmlWithOrderedListsToLines(html: string): IndexedTextLine[] {
  const raw = String(html || '');
  if (!raw.trim()) return [];

  const hasHtmlTags = /<(?:table|p|div|br|img|ol|ul|tr|td|th|strong|b|em|i|li|h[1-6])\b/i.test(raw);
  if (!hasHtmlTags) {
    return raw
      .split(/\r?\n/)
      .map((line, idx) => ({ lineNumber: idx + 1, text: line.trim() }))
      .filter((entry) => entry.text.length > 0);
  }

  // Flatten top-level <ol> lists from Mammoth Word numbering into "1. ...", nested <ol type="a"> into "A. ..."
  let prepared = raw;
  prepared = prepared.replace(/<ol\b([^>]*)>([\s\S]*?)<\/ol>/gi, (_match, attrs: string, inner: string) => {
    const isAlpha = /type\s*=\s*["']?[aAiI]["']?/i.test(attrs);
    let idx = 0;
    return inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_li, body: string) => {
      const cleanBody = body.trim();
      if (/^(?:\d{1,3}[\.\)]|[A-Ea-e][\.\)])\s/.test(cleanBody.replace(/<[^>]+>/g, '').trim())) {
        return `<p>${cleanBody}</p>`;
      }
      const prefix = isAlpha ? `${getOptionLetter(idx)}. ` : `${idx + 1}. `;
      idx++;
      return `<p>${prefix}${cleanBody}</p>`;
    });
  });

  // Replace block boundaries and <br> with newlines while keeping <table> readable
  const withBreaks = prepared
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' ')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeHtmlEntities(withBreaks).replace(/\r\n/g, '\n');
  const rawLines = decoded.split('\n');
  const lines: IndexedTextLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = rawLines[i].replace(/[ \t]+/g, ' ').trim();
    if (cleaned) {
      lines.push({ lineNumber: i + 1, text: cleaned });
    }
  }

  // Re-index consecutively starting at 1 if huge blank gaps came from HTML formatting tags
  // while preserving visual paragraph order shown in the preview editor
  return lines.map((entry, idx) => ({
    lineNumber: idx + 1,
    text: entry.text,
  }));
}

function extractBankTablesFromHtml(html: string): IndexedTableRow[][] {
  const tableMatches = Array.from(String(html || '').matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi));
  const bankTables: IndexedTableRow[][] = [];

  for (const tblMatch of tableMatches) {
    const trMatches = Array.from(tblMatch[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
    if (trMatches.length < 2) continue;

    const rows: IndexedTableRow[] = trMatches.map((tr, rIdx) => {
      const cells = Array.from(tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)).map((cell) =>
        decodeHtmlEntities(cell[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim()
      );
      return { lineNumber: rIdx + 1, cells };
    });

    if (detectTabularHeaderColumns(rows)) {
      bankTables.push(rows);
    }
  }

  return bankTables;
}

const QUESTION_START_REGEX =
  /^(?:(?:soal\s*(?:no\.?|nomor)?\s*)(\d{1,3})(?:\s*[\.\)\:\-])?|(\d{1,3})\s*[\.\)])(?:\s+(.*))?$/i;
const OPTION_LINE_REGEX = /^\(?([A-Ea-e])[\.\)\]]\s*(.*)$/;
const TIPE_LINE_REGEX = /^tipe(?:\s+soal)?\s*[:=]\s*(.*)$/i;
const BOBOT_LINE_REGEX = /^bobot(?:\s+nilai)?\s*[:=]\s*(.*)$/i;
const KEY_LINE_REGEX = /^(?:kunci\s*jawaban|kunci|jawaban(?:\s+benar)?)\s*[:=]\s*(.*)$/i;
const PEMBAHASAN_LINE_REGEX = /^(?:pembahasan|penjelasan)\s*[:=]\s*(.*)$/i;

export function validateDocumentLines(
  lines: IndexedTextLine[],
  formatKind: 'docx' | 'text',
  hasAttachedImages = false
): ImportValidationReport {
  const issues: ImportValidationIssue[] = [];
  let issueSeq = 1;
  const pushIssue = (issue: Omit<ImportValidationIssue, 'id'>) => {
    issues.push({ id: `val-${issueSeq++}`, ...issue });
  };

  if (lines.length === 0) {
    if (hasAttachedImages) {
      return finalizeReport(formatKind, 0, []);
    }
    pushIssue({
      severity: 'error',
      lineNumber: 1,
      field: 'struktur',
      message:
        'Dokumen atau area teks masih kosong. Unggah file (.docx, .csv, .xlsx, .pdf, foto) atau tempel teks soal.',
    });
    return finalizeReport(formatKind, 0, issues);
  }

  // Detect optional consolidated answer key block in the back half of the document
  const consolidatedKeyNums = new Set<number>();
  let keySectionStartLineIdx = -1;
  for (let i = Math.floor(lines.length * 0.45); i < lines.length; i++) {
    if (/^(?:kunci\s*jawaban(?:\s+lengkap)?|lembar\s+kunci|daftar\s+kunci)\s*[:\-]?\s*$/i.test(lines[i].text)) {
      keySectionStartLineIdx = i;
      break;
    }
  }
  const bodyLines = keySectionStartLineIdx !== -1 ? lines.slice(0, keySectionStartLineIdx) : lines;
  if (keySectionStartLineIdx !== -1) {
    for (let i = keySectionStartLineIdx + 1; i < lines.length; i++) {
      const m = lines[i].text.match(/^(\d{1,3})\s*[\.\)\:\-]\s*\S+/);
      if (m) consolidatedKeyNums.add(Number(m[1]));
    }
  }

  interface DocBlock {
    questionNumber: number;
    startLine: number;
    stemLines: IndexedTextLine[];
    optionLines: Array<{ letter: string; text: string; lineNumber: number }>;
    tipeLine?: { value: string; lineNumber: number };
    bobotLine?: { value: string; lineNumber: number };
    keyLine?: { value: string; lineNumber: number };
    pembahasanLine?: { value: string; lineNumber: number };
  }

  const blocks: DocBlock[] = [];
  let currentBlock: DocBlock | null = null;
  let insideEssayRubric = false;

  for (const line of bodyLines) {
    const qMatch = line.text.match(QUESTION_START_REGEX);
    if (qMatch && !insideEssayRubric) {
      const num = Number(qMatch[1] ?? qMatch[2]);
      const rest = (qMatch[3] || '').trim();
      if (num >= 1 && num <= 250) {
        if (currentBlock) blocks.push(currentBlock);
        currentBlock = {
          questionNumber: num,
          startLine: line.lineNumber,
          stemLines: rest ? [{ lineNumber: line.lineNumber, text: rest }] : [],
          optionLines: [],
        };
        insideEssayRubric = false;
        continue;
      }
    }

    if (!currentBlock) continue;

    const tipeM = line.text.match(TIPE_LINE_REGEX);
    if (tipeM) {
      currentBlock.tipeLine = { value: tipeM[1].trim(), lineNumber: line.lineNumber };
      continue;
    }

    const bobotM = line.text.match(BOBOT_LINE_REGEX);
    if (bobotM) {
      currentBlock.bobotLine = { value: bobotM[1].trim(), lineNumber: line.lineNumber };
      continue;
    }

    const keyM = line.text.match(KEY_LINE_REGEX);
    if (keyM) {
      currentBlock.keyLine = { value: keyM[1].trim(), lineNumber: line.lineNumber };
      if (currentBlock.tipeLine && normalizeTabularType(currentBlock.tipeLine.value) === 'ESAI') {
        insideEssayRubric = true;
      }
      continue;
    }

    const pembM = line.text.match(PEMBAHASAN_LINE_REGEX);
    if (pembM) {
      currentBlock.pembahasanLine = { value: pembM[1].trim(), lineNumber: line.lineNumber };
      insideEssayRubric = false;
      continue;
    }

    const optM = line.text.match(OPTION_LINE_REGEX);
    if (optM && !currentBlock.keyLine) {
      currentBlock.optionLines.push({
        letter: optM[1].toUpperCase(),
        text: optM[2].trim(),
        lineNumber: line.lineNumber,
      });
      continue;
    }

    if (!currentBlock.keyLine && currentBlock.optionLines.length === 0) {
      currentBlock.stemLines.push(line);
    }
  }
  if (currentBlock) blocks.push(currentBlock);

  if (blocks.length === 0) {
    if (hasAttachedImages) {
      return finalizeReport(formatKind, 0, []);
    }
    pushIssue({
      severity: 'error',
      lineNumber: lines[0].lineNumber,
      field: 'struktur',
      message:
        'Tidak ditemukan butir soal bernomor (seperti "1. Pertanyaan...") maupun tabel format template. Gunakan penomoran soal 1., 2., ... atau unduh template Word (.docx) / CSV (.csv).',
      snippet: truncateSnippet(lines[0].text),
    });
    return finalizeReport(formatKind, 0, issues);
  }

  const anyTemplateMetadata = blocks.some((b) => Boolean(b.tipeLine || b.keyLine || b.bobotLine));
  let prevNum: number | null = null;

  for (const block of blocks) {
    const qNum = block.questionNumber;
    if (prevNum !== null && qNum !== prevNum + 1) {
      if (qNum <= prevNum) {
        pushIssue({
          severity: 'warning',
          lineNumber: block.startLine,
          questionNumber: qNum,
          field: 'nomor',
          message: `Nomor soal #${qNum} tidak berurutan setelah Soal #${prevNum} (periksa penomoran ganda atau salah ketik).`,
        });
      } else {
        pushIssue({
          severity: 'warning',
          lineNumber: block.startLine,
          questionNumber: qNum,
          field: 'nomor',
          message: `Nomor soal melompat dari #${prevNum} ke #${qNum} (nomor #${prevNum + 1} terlewat atau belum diberi nomor).`,
        });
      }
    }
    prevNum = qNum;

    if (block.stemLines.length === 0) {
      pushIssue({
        severity: 'error',
        lineNumber: block.startLine,
        questionNumber: qNum,
        field: 'pertanyaan',
        message: `Teks pertanyaan untuk Soal #${qNum} masih kosong.`,
      });
    }

    let explicitType: QuestionType | null = null;
    if (block.tipeLine) {
      explicitType = normalizeTabularType(block.tipeLine.value);
      if (!explicitType) {
        pushIssue({
          severity: 'error',
          lineNumber: block.tipeLine.lineNumber,
          questionNumber: qNum,
          field: 'tipe',
          message: `Nilai Tipe "${block.tipeLine.value || '(kosong)'}" tidak dikenali. Gunakan: PG, PG_KOMPLEKS, BENAR_SALAH, atau ESAI.`,
          snippet: `Tipe: ${block.tipeLine.value}`,
        });
      }
    }

    if (block.bobotLine) {
      const bVal = block.bobotLine.value;
      const bNum = Number(bVal.replace(',', '.'));
      if (!bVal || !Number.isFinite(bNum) || bNum < 1 || bNum > 100) {
        pushIssue({
          severity: 'error',
          lineNumber: block.bobotLine.lineNumber,
          questionNumber: qNum,
          field: 'bobot',
          message: `Nilai Bobot "${bVal || '(kosong)'}" harus berupa angka 1–100.`,
          snippet: `Bobot: ${bVal}`,
        });
      }
    }

    // Check option text & sequence
    const seenLetters: string[] = [];
    for (let oi = 0; oi < block.optionLines.length; oi++) {
      const opt = block.optionLines[oi];
      const expectedLetter = getOptionLetter(oi);
      if (!seenLetters.includes(opt.letter)) seenLetters.push(opt.letter);

      if (!opt.text) {
        pushIssue({
          severity: 'error',
          lineNumber: opt.lineNumber,
          questionNumber: qNum,
          field: 'opsi',
          message: `Isi pilihan opsi "${opt.letter}." pada Soal #${qNum} masih kosong.`,
          snippet: `${opt.letter}.`,
        });
      }

      if (opt.letter !== expectedLetter && oi === seenLetters.length - 1) {
        pushIssue({
          severity: 'warning',
          lineNumber: opt.lineNumber,
          questionNumber: qNum,
          field: 'opsi',
          message: `Urutan opsi melompat ke "${opt.letter}." pada Soal #${qNum} (seharusnya "${expectedLetter}.").`,
          snippet: truncateSnippet(`${opt.letter}. ${opt.text}`),
        });
      }
    }

    const isBenarSalahByOpts =
      seenLetters.length === 2 &&
      block.optionLines.some((o) => /^benar$/i.test(o.text)) &&
      block.optionLines.some((o) => /^salah$/i.test(o.text));

    let effectiveType: QuestionType | null = explicitType;
    if (!effectiveType) {
      if (isBenarSalahByOpts) {
        effectiveType = 'BENAR_SALAH';
      } else if (block.optionLines.length > 0) {
        const keyInfo = block.keyLine ? extractKeyLettersStrict(block.keyLine.value) : null;
        effectiveType = keyInfo && keyInfo.letters.length > 1 ? 'PG_KOMPLEKS' : 'PG';
      } else {
        effectiveType = 'ESAI';
      }
    }

    if (effectiveType === 'PG' || effectiveType === 'PG_KOMPLEKS') {
      if (block.optionLines.length < 2) {
        pushIssue({
          severity: 'error',
          lineNumber: block.startLine,
          questionNumber: qNum,
          field: 'opsi',
          message: `Soal #${qNum} (${effectiveType}) minimal harus memiliki 2 pilihan jawaban (A dan B), ditemukan ${block.optionLines.length}.`,
        });
      }

      if (block.keyLine) {
        const rawKey = block.keyLine.value;
        if (!rawKey) {
          pushIssue({
            severity: 'error',
            lineNumber: block.keyLine.lineNumber,
            questionNumber: qNum,
            field: 'kunci',
            message: `Baris "Kunci Jawaban:" untuk Soal #${qNum} masih kosong.`,
            snippet: 'Kunci Jawaban:',
          });
        } else {
          const { letters, invalidTokens } = extractKeyLettersStrict(rawKey);
          const outOfRange = letters.filter((l) => !seenLetters.includes(l));
          if (invalidTokens.length > 0 || outOfRange.length > 0 || letters.length === 0) {
            const avail = seenLetters.length > 0 ? seenLetters.join(', ') : 'belum ada opsi A–E';
            pushIssue({
              severity: 'error',
              lineNumber: block.keyLine.lineNumber,
              questionNumber: qNum,
              field: 'kunci',
              message: `Kunci Jawaban "${rawKey}" pada Soal #${qNum} tidak cocok dengan opsi yang ada (${avail}).`,
              snippet: `Kunci Jawaban: ${rawKey}`,
            });
          } else if (effectiveType === 'PG' && letters.length > 1) {
            pushIssue({
              severity: 'warning',
              lineNumber: block.keyLine.lineNumber,
              questionNumber: qNum,
              field: 'kunci',
              message: `Soal #${qNum} bertipe PG memiliki ${letters.length} kunci (${letters.join(', ')}). Gunakan "Tipe: PG_KOMPLEKS" jika jawaban benar lebih dari satu.`,
            });
          } else if (effectiveType === 'PG_KOMPLEKS' && letters.length < 2) {
            pushIssue({
              severity: 'warning',
              lineNumber: block.keyLine.lineNumber,
              questionNumber: qNum,
              field: 'kunci',
              message: `Soal #${qNum} bertipe PG_KOMPLEKS idealnya memiliki minimal 2 kunci jawaban benar (contoh: A, C).`,
            });
          }
        }
      } else if (!consolidatedKeyNums.has(qNum)) {
        pushIssue({
          severity: anyTemplateMetadata ? 'error' : 'warning',
          lineNumber: block.startLine,
          questionNumber: qNum,
          field: 'kunci',
          message: anyTemplateMetadata
            ? `Soal #${qNum} belum mencantumkan baris "Kunci Jawaban:".`
            : `Soal #${qNum} belum memiliki Kunci Jawaban (tambahkan "Kunci Jawaban: ..." atau aktifkan Auto-isi Kunci AI).`,
        });
      }
    } else if (effectiveType === 'BENAR_SALAH') {
      if (block.keyLine) {
        const rawKey = block.keyLine.value;
        if (!rawKey) {
          pushIssue({
            severity: 'error',
            lineNumber: block.keyLine.lineNumber,
            questionNumber: qNum,
            field: 'kunci',
            message: `Baris "Kunci Jawaban:" untuk Soal #${qNum} (BENAR_SALAH) masih kosong. Isi dengan "Benar" atau "Salah".`,
          });
        } else if (!/^(?:benar|salah|true|false|b|s)$/i.test(rawKey)) {
          pushIssue({
            severity: 'error',
            lineNumber: block.keyLine.lineNumber,
            questionNumber: qNum,
            field: 'kunci',
            message: `Kunci Jawaban "${rawKey}" pada Soal #${qNum} tidak valid untuk BENAR_SALAH. Gunakan "Benar" atau "Salah".`,
            snippet: `Kunci Jawaban: ${rawKey}`,
          });
        }
      } else if (!consolidatedKeyNums.has(qNum)) {
        pushIssue({
          severity: anyTemplateMetadata ? 'error' : 'warning',
          lineNumber: block.startLine,
          questionNumber: qNum,
          field: 'kunci',
          message: `Soal #${qNum} (BENAR_SALAH) belum mencantumkan "Kunci Jawaban: Benar" atau "Salah".`,
        });
      }
    } else if (effectiveType === 'ESAI') {
      if (block.keyLine && !block.keyLine.value) {
        pushIssue({
          severity: 'warning',
          lineNumber: block.keyLine.lineNumber,
          questionNumber: qNum,
          field: 'kunci',
          message: `Baris "Kunci Jawaban:" pada Soal ESAI #${qNum} kosong (boleh diisi rubrik jawaban singkat).`,
        });
      } else if (!block.keyLine && !consolidatedKeyNums.has(qNum)) {
        pushIssue({
          severity: 'warning',
          lineNumber: block.startLine,
          questionNumber: qNum,
          field: 'kunci',
          message: `Soal ESAI #${qNum} belum menyertakan Kunci Jawaban / Rubrik penilaian.`,
        });
      }
    }
  }

  return finalizeReport(formatKind, blocks.length, issues);
}

/**
 * Validates any uploaded CSV text, spreadsheet rows, Word HTML, or pasted rich/plain text
 * against MTs Nurul Hijrah's CBT question templates and produces instant line/row-level feedback.
 */
export function validateImportedContent(params: {
  rawCsvText?: string;
  spreadsheetSheets?: Array<{ sheetName?: string; rows: unknown[][] }>;
  htmlOrText?: string;
  fileName?: string | null;
  hasAttachedImages?: boolean;
}): ImportValidationReport {
  const { rawCsvText, spreadsheetSheets, htmlOrText, fileName, hasAttachedImages } = params;

  if (typeof rawCsvText === 'string') {
    const parsedCsv = parseCsvWithLineNumbers(rawCsvText);
    return validateTabularRows(parsedCsv.rows, {
      formatKind: 'csv',
      unclosedQuoteLine: parsedCsv.unclosedQuoteLine,
    });
  }

  if (Array.isArray(spreadsheetSheets) && spreadsheetSheets.length > 0) {
    const allIssues: ImportValidationIssue[] = [];
    let totalQuestions = 0;
    for (const sheet of spreadsheetSheets) {
      const indexedRows: IndexedTableRow[] = [];
      (sheet.rows || []).forEach((rawRow, rIdx) => {
        const cells = Array.isArray(rawRow) ? rawRow.map((c) => String(c ?? '').trim()) : [];
        if (cells.some(Boolean)) {
          indexedRows.push({ lineNumber: rIdx + 1, cells });
        }
      });
      const subReport = validateTabularRows(indexedRows, {
        formatKind: 'spreadsheet',
        sheetName: spreadsheetSheets.length > 1 ? sheet.sheetName : undefined,
      });
      totalQuestions += subReport.totalDetectedQuestions;
      allIssues.push(...subReport.issues);
    }
    return finalizeReport('spreadsheet', totalQuestions, allIssues);
  }

  const raw = String(htmlOrText || '').trim();
  if (!raw) {
    return finalizeReport(hasAttachedImages ? 'text' : 'empty', 0, []);
  }

  const hasHtmlTags = /<(?:table|p|div|br|img|ol|ul|tr|td|th|strong|b|em|i|li|h[1-6])\b/i.test(raw);
  if (hasHtmlTags && /<table\b/i.test(raw)) {
    const bankTables = extractBankTablesFromHtml(raw);
    if (bankTables.length > 0) {
      const allIssues: ImportValidationIssue[] = [];
      let totalQuestions = 0;
      bankTables.forEach((tblRows) => {
        const rep = validateTabularRows(tblRows, { formatKind: 'spreadsheet' });
        totalQuestions += rep.totalDetectedQuestions;
        allIssues.push(...rep.issues);
      });
      return finalizeReport('spreadsheet', totalQuestions, allIssues);
    }
  }

  // Raw CSV/TSV pasted directly into textarea/contentEditable
  if (!hasHtmlTags) {
    const csvRows = parseCsvTextToRows(raw);
    if (csvRows.length >= 2 && csvRows[0].length >= 3) {
      const parsedCsv = parseCsvWithLineNumbers(raw);
      return validateTabularRows(parsedCsv.rows, {
        formatKind: 'csv',
        unclosedQuoteLine: parsedCsv.unclosedQuoteLine,
      });
    }
  }

  const ext = String(fileName || '').split('.').pop()?.toLowerCase() || '';
  const formatKind: 'docx' | 'text' = ext === 'docx' || ext === 'doc' ? 'docx' : 'text';
  const lines = normalizeHtmlWithOrderedListsToLines(raw);
  return validateDocumentLines(lines, formatKind, Boolean(hasAttachedImages));
}

function finalizeReport(
  formatKind: ImportValidationReport['formatKind'],
  totalDetectedQuestions: number,
  issues: ImportValidationIssue[]
): ImportValidationReport {
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const isValid = errorCount === 0 && (totalDetectedQuestions > 0 || formatKind === 'empty');

  let summary = '';
  if (formatKind === 'empty') {
    summary = 'Belum ada file atau teks soal yang diunggah.';
  } else if (errorCount > 0) {
    summary = `Ditemukan ${errorCount} error format${
      warningCount > 0 ? ` dan ${warningCount} peringatan` : ''
    }. Perbaiki baris yang ditandai di bawah agar impor berjalan sempurna.`;
  } else if (warningCount > 0) {
    summary = `${totalDetectedQuestions} soal terbaca dengan ${warningCount} peringatan ringan.`;
  } else if (totalDetectedQuestions > 0) {
    summary = `Format template sesuai! ${totalDetectedQuestions} soal valid dan siap diekstrak/diimpor.`;
  } else {
    summary = 'Gambar/scan siap diproses oleh Smart AI Vision.';
  }

  return {
    isValid,
    formatKind,
    totalDetectedQuestions,
    errorCount,
    warningCount,
    issues,
    summary,
  };
}
