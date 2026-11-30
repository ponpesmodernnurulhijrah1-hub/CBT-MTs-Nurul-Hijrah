import type { Question, QuestionType } from '../types/cbt';
import { getOptionLetter } from './examLogic';
import type { ParsedQuestionDraft } from './questionParser';

export interface QuestionTemplateItem {
  tipe: QuestionType;
  pertanyaanHtml: string;
  opsi: string[];
  kunciJawaban: string[];
  bobot: number;
  pembahasan?: string;
}

export const SAMPLE_TEMPLATE_QUESTIONS: QuestionTemplateItem[] = [
  {
    tipe: 'PG',
    pertanyaanHtml:
      '<p>Bacalah kutipan teks berikut dengan saksama! Setiap pagi sebelum bel masuk berbunyi, siswa MTs Nurul Hijrah membaca Asmaul Husna bersama di halaman madrasah. Nilai karakter utama yang tercermin dari kegiatan tersebut adalah...</p>',
    opsi: [
      'Persaingan antar kelas',
      'Kedisiplinan dan pembiasaan religius',
      'Kemandirian berbelanja di kantin',
      'Ketangkasan berolahraga pagi',
    ],
    kunciJawaban: ['B'],
    bobot: 10,
    pembahasan:
      'Kegiatan rutin membaca Asmaul Husna sebelum bel masuk melatih kedisiplinan sekaligus pembiasaan nilai religius.',
  },
  {
    tipe: 'PG_KOMPLEKS',
    pertanyaanHtml:
      '<p>Manakah pernyataan yang merupakan contoh perilaku amanah dan jujur di lingkungan madrasah? (Pilih lebih dari satu jawaban benar)</p>',
    opsi: [
      'Mengembalikan barang teman yang ditemukan kepada pemilik atau guru piket',
      'Menyalin jawaban teman saat ujian berlangsung agar nilai tinggi',
      'Mengerjakan soal ujian sesuai kemampuan diri sendiri dengan tertib',
      'Menyampaikan pesan guru kepada orang tua sesuai isi sebenarnya',
    ],
    kunciJawaban: ['A', 'C', 'D'],
    bobot: 15,
    pembahasan:
      'Mengembalikan barang temuan, mengerjakan ujian secara jujur, dan menyampaikan pesan apa adanya adalah wujud amanah dan kejujuran.',
  },
  {
    tipe: 'BENAR_SALAH',
    pertanyaanHtml:
      '<p>Pernyataan: Dalam bilangan bulat, hasil perkalian dua bilangan negatif selalu menghasilkan bilangan positif.</p>',
    opsi: ['Benar', 'Salah'],
    kunciJawaban: ['Benar'],
    bobot: 10,
    pembahasan:
      'Sesuai aturan operasi bilangan bulat, bilangan negatif dikalikan bilangan negatif menghasilkan bilangan positif.',
  },
  {
    tipe: 'ESAI',
    pertanyaanHtml:
      '<p>Jelaskan secara singkat 2 manfaat menjaga kebersihan lingkungan kelas bagi kenyamanan belajar siswa!</p>',
    opsi: [],
    kunciJawaban: [
      '1) Suasana belajar menjadi lebih nyaman, fokus, dan sehat; 2) Mengurangi risiko penyakit dan menumbuhkan rasa tanggung jawab bersama.',
    ],
    bobot: 20,
    pembahasan:
      'Lingkungan yang bersih mendukung kesehatan, konsentrasi belajar, serta membiasakan budaya gotong royong.',
  },
];

function sanitizeFilenamePart(raw?: string): string {
  const cleaned = String(raw || 'Umum')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'Umum';
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function htmlToReadablePlainText(html: string): string {
  const withBreaks = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' ')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  return decodeBasicHtmlEntities(withBreaks)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function escapeCsvField(value: unknown): string {
  const str = String(value ?? '');
  if (/[",\r\n;]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toTemplateItems(questions?: Array<Question | ParsedQuestionDraft | QuestionTemplateItem>): QuestionTemplateItem[] {
  if (Array.isArray(questions) && questions.length > 0) {
    return questions.map((q) => ({
      tipe: q.tipe,
      pertanyaanHtml: q.pertanyaanHtml,
      opsi: Array.isArray(q.opsi) ? q.opsi : [],
      kunciJawaban: Array.isArray(q.kunciJawaban) ? q.kunciJawaban : [],
      bobot: q.bobot || (q.tipe === 'ESAI' ? 20 : q.tipe === 'PG_KOMPLEKS' ? 15 : 10),
      pembahasan: 'pembahasan' in q ? q.pembahasan : undefined,
    }));
  }
  return SAMPLE_TEMPLATE_QUESTIONS;
}

/**
 * Generates a UTF-8 BOM CSV string whose columns are directly recognized by Smart AI
 * and Deteksi Cerdas Lokal (`No,Tipe,Pertanyaan,Opsi A..E,Kunci Jawaban,Bobot,Pembahasan`).
 */
export function buildQuestionTemplateCsv(opts?: {
  subject?: string;
  questions?: Array<Question | ParsedQuestionDraft | QuestionTemplateItem>;
}): string {
  const items = toTemplateItems(opts?.questions);
  const headers = [
    'No',
    'Tipe',
    'Pertanyaan',
    'Opsi A',
    'Opsi B',
    'Opsi C',
    'Opsi D',
    'Opsi E',
    'Kunci Jawaban',
    'Bobot',
    'Pembahasan',
  ];

  const rows: string[] = [headers.map(escapeCsvField).join(',')];

  items.forEach((item, idx) => {
    const isObjective = item.tipe === 'PG' || item.tipe === 'PG_KOMPLEKS';
    const optCells = [0, 1, 2, 3, 4].map((i) =>
      isObjective ? htmlToReadablePlainText(item.opsi[i] || '') : ''
    );
    const keyText =
      item.tipe === 'BENAR_SALAH'
        ? item.kunciJawaban[0] === 'Salah'
          ? 'Salah'
          : 'Benar'
        : item.kunciJawaban.join(', ');

    const row = [
      idx + 1,
      item.tipe,
      htmlToReadablePlainText(item.pertanyaanHtml),
      ...optCells,
      keyText,
      item.bobot,
      item.pembahasan ? item.pembahasan.trim() : '',
    ];
    rows.push(row.map(escapeCsvField).join(','));
  });

  return '\uFEFF' + rows.join('\r\n');
}

function escapeXml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractSimpleHtmlTables(html: string): {
  segments: Array<{ type: 'text'; text: string } | { type: 'table'; rows: string[][] }>;
} {
  const segments: Array<{ type: 'text'; text: string } | { type: 'table'; rows: string[][] }> = [];
  const tableRegex = /<table[\s\S]*?<\/table>/gi;
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = tableRegex.exec(html)) !== null) {
    const before = html.slice(lastIndex, m.index);
    const beforeText = htmlToReadablePlainText(before);
    if (beforeText) {
      segments.push({ type: 'text', text: beforeText });
    }

    const trMatches = Array.from(m[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi));
    const rows: string[][] = [];
    for (const tr of trMatches) {
      const cells = Array.from(tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)).map((c) =>
        htmlToReadablePlainText(c[1])
      );
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length > 0) {
      segments.push({ type: 'table', rows });
    }
    lastIndex = m.index + m[0].length;
  }

  const tail = htmlToReadablePlainText(html.slice(lastIndex));
  if (tail) {
    segments.push({ type: 'text', text: tail });
  }

  return { segments };
}

function buildWordParagraphXml(
  text: string,
  options?: { bold?: boolean; italic?: boolean; color?: string; fontSizeHalfPt?: number; spacingAfter?: number }
): string {
  const rPrParts: string[] = ['<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>'];
  if (options?.bold) rPrParts.push('<w:b/>');
  if (options?.italic) rPrParts.push('<w:i/>');
  if (options?.color) rPrParts.push(`<w:color w:val="${options.color}"/>`);
  if (options?.fontSizeHalfPt) rPrParts.push(`<w:sz w:val="${options.fontSizeHalfPt}"/>`);

  const spacingAfter = options?.spacingAfter ?? 80;
  const lines = String(text || '').split(/\r?\n/);
  const runs = lines
    .map((line, i) => {
      const br = i > 0 ? '<w:br/>' : '';
      return `${br}<w:r><w:rPr>${rPrParts.join('')}</w:rPr><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`;
    })
    .join('');

  return `<w:p><w:pPr><w:spacing w:before="0" w:after="${spacingAfter}"/></w:pPr>${runs}</w:p>`;
}

function buildWordTableXml(rows: string[][]): string {
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  const colWidth = Math.floor(9000 / maxCols);
  const gridCols = Array.from({ length: maxCols }, () => `<w:gridCol w:w="${colWidth}"/>`).join('');

  const trXml = rows
    .map((row, rIdx) => {
      const cells = Array.from({ length: maxCols }, (_, cIdx) => {
        const val = row[cIdx] || '';
        const shd = rIdx === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="ECFDF5"/>' : '';
        return `<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/>${shd}</w:tcPr>${buildWordParagraphXml(val, { bold: rIdx === 0, fontSizeHalfPt: 21, spacingAfter: 40 })}</w:tc>`;
      }).join('');
      return `<w:tr>${cells}</w:tr>`;
    })
    .join('');

  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/></w:tblBorders></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${trXml}</w:tbl>`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standards-compliant OOXML STORE PKZIP archive (`Uint8Array`) with UTF-8 filenames
 * and exact CRC-32 checksums, readable by MS Word, Google Docs, LibreOffice, and Mammoth.
 */
export function buildDocxZipArchive(entries: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;
  let entryCount = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = encoder.encode(name);
    const dataBytes = encoder.encode(content);
    const checksum = crc32(dataBytes);
    const size = dataBytes.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename encoding bit
    lv.setUint16(8, 0, true); // Compression method 0 = STORE
    lv.setUint16(10, 0, true); // File last mod time
    lv.setUint16(12, 0x5421, true); // File last mod date
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central file header signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // Compression 0 = STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    localChunks.push(localHeader, dataBytes);
    centralChunks.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
    entryCount += 1;
  }

  const centralSize = centralChunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // End of central dir signature
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entryCount, true);
  ev.setUint16(10, entryCount, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const archive = new Uint8Array(totalLength);
  let writePos = 0;
  for (const chunk of localChunks) {
    archive.set(chunk, writePos);
    writePos += chunk.length;
  }
  for (const chunk of centralChunks) {
    archive.set(chunk, writePos);
    writePos += chunk.length;
  }
  archive.set(eocd, writePos);
  return archive;
}

/**
 * Generates a genuine Microsoft Word `.docx` file containing ready-to-import question blocks
 * (`1. ...`, `A..E`, `Tipe:`, `Bobot:`, `Kunci Jawaban:`, `Pembahasan:`) that round-trip cleanly
 * through both Smart AI and Deteksi Cerdas Lokal.
 */
export function buildQuestionTemplateDocxBytes(opts?: {
  subject?: string;
  questions?: Array<Question | ParsedQuestionDraft | QuestionTemplateItem>;
}): Uint8Array {
  const subject = String(opts?.subject || 'Umum').trim() || 'Umum';
  const items = toTemplateItems(opts?.questions);

  const bodyParts: string[] = [
    buildWordParagraphXml(`FORMAT SOAL CBT MTs NURUL HIJRAH — ${subject.toUpperCase()}`, {
      bold: true,
      color: '065F46',
      fontSizeHalfPt: 28,
      spacingAfter: 60,
    }),
    buildWordParagraphXml(
      'Petunjuk: Edit atau tambahkan soal bernomor (1., 2., ...), opsi A-E, Tipe (PG / PG_KOMPLEKS / BENAR_SALAH / ESAI), Bobot, dan Kunci Jawaban lalu unggah file .docx ini di menu Import Soal.',
      {
        italic: true,
        color: '475569',
        fontSizeHalfPt: 20,
        spacingAfter: 180,
      }
    ),
  ];

  items.forEach((item, idx) => {
    const { segments } = extractSimpleHtmlTables(item.pertanyaanHtml);
    let wroteNumberPrefix = false;

    for (const seg of segments) {
      if (seg.type === 'table') {
        bodyParts.push(buildWordTableXml(seg.rows));
      } else {
        const text = wroteNumberPrefix ? seg.text : `${idx + 1}. ${seg.text}`;
        wroteNumberPrefix = true;
        bodyParts.push(buildWordParagraphXml(text, { fontSizeHalfPt: 22, spacingAfter: 80 }));
      }
    }

    if (!wroteNumberPrefix) {
      bodyParts.push(
        buildWordParagraphXml(`${idx + 1}. (Tulis pertanyaan di sini)`, {
          fontSizeHalfPt: 22,
          spacingAfter: 80,
        })
      );
    }

    if (item.tipe === 'PG' || item.tipe === 'PG_KOMPLEKS') {
      item.opsi.forEach((opt, oIdx) => {
        const cleanOpt = htmlToReadablePlainText(opt);
        bodyParts.push(
          buildWordParagraphXml(`${getOptionLetter(oIdx)}. ${cleanOpt}`, {
            fontSizeHalfPt: 22,
            spacingAfter: 40,
          })
        );
      });
    }

    const keyText =
      item.tipe === 'BENAR_SALAH'
        ? item.kunciJawaban[0] === 'Salah'
          ? 'Salah'
          : 'Benar'
        : item.kunciJawaban.join(', ');

    bodyParts.push(
      buildWordParagraphXml(`Tipe: ${item.tipe}`, {
        color: '334155',
        fontSizeHalfPt: 20,
        spacingAfter: 30,
      })
    );
    bodyParts.push(
      buildWordParagraphXml(`Bobot: ${item.bobot}`, {
        color: '334155',
        fontSizeHalfPt: 20,
        spacingAfter: 30,
      })
    );
    bodyParts.push(
      buildWordParagraphXml(`Kunci Jawaban: ${keyText}`, {
        bold: true,
        color: '065F46',
        fontSizeHalfPt: 21,
        spacingAfter: item.pembahasan ? 30 : 180,
      })
    );
    if (item.pembahasan) {
      bodyParts.push(
        buildWordParagraphXml(`Pembahasan: ${item.pembahasan.trim()}`, {
          italic: true,
          color: '475569',
          fontSizeHalfPt: 20,
          spacingAfter: 180,
        })
      );
    }
  });

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const documentRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr>
  </w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyParts.join('\n    ')}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  return buildDocxZipArchive({
    '[Content_Types].xml': contentTypesXml,
    '_rels/.rels': rootRelsXml,
    'word/_rels/document.xml.rels': documentRelsXml,
    'word/styles.xml': stylesXml,
    'word/document.xml': documentXml,
  });
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadQuestionTemplateCsv(
  subject?: string,
  questions?: Array<Question | ParsedQuestionDraft | QuestionTemplateItem>
): void {
  const csv = buildQuestionTemplateCsv({ subject, questions });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const prefix = questions && questions.length > 0 ? 'Bank_Soal' : 'Format_Soal';
  const fileName = `${prefix}_${sanitizeFilenamePart(subject)}.csv`;
  triggerBlobDownload(blob, fileName);
}

export function downloadQuestionTemplateDocx(
  subject?: string,
  questions?: Array<Question | ParsedQuestionDraft | QuestionTemplateItem>
): void {
  const bytes = buildQuestionTemplateDocxBytes({ subject, questions });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const prefix = questions && questions.length > 0 ? 'Bank_Soal' : 'Format_Soal';
  const fileName = `${prefix}_${sanitizeFilenamePart(subject)}.docx`;
  triggerBlobDownload(blob, fileName);
}
