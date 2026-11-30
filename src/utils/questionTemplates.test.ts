import test from 'node:test';
import assert from 'node:assert/strict';
import mammoth from 'mammoth';
import {
  SAMPLE_TEMPLATE_QUESTIONS,
  buildQuestionTemplateCsv,
  buildQuestionTemplateDocxBytes,
} from './questionTemplates';
import { formatSpreadsheetRowsToHtml } from './aiQuestionUtils';
import { parseCsvTextToRows, parseRichHtmlQuestions } from './questionParser';

test('CSV question format template round-trips all question types and answer keys directly', () => {
  const csv = buildQuestionTemplateCsv({ subject: 'Bahasa Indonesia' });
  assert.ok(csv.startsWith('\uFEFF'), 'CSV includes UTF-8 BOM for Microsoft Excel');

  // 1. Direct raw CSV paste round-trip
  const directDrafts = parseRichHtmlQuestions(csv);
  assert.equal(directDrafts.length, SAMPLE_TEMPLATE_QUESTIONS.length);
  assert.equal(directDrafts[0].tipe, 'PG');
  assert.deepEqual(directDrafts[0].kunciJawaban, ['B']);
  assert.equal(directDrafts[0].bobot, 10);

  assert.equal(directDrafts[1].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(directDrafts[1].kunciJawaban, ['A', 'C', 'D']);
  assert.equal(directDrafts[1].bobot, 15);

  assert.equal(directDrafts[2].tipe, 'BENAR_SALAH');
  assert.deepEqual(directDrafts[2].kunciJawaban, ['Benar']);

  assert.equal(directDrafts[3].tipe, 'ESAI');
  assert.equal(directDrafts[3].bobot, 20);
  assert.ok(directDrafts[3].kunciJawaban[0].includes('Suasana belajar'));

  // 2. Upload flow (parseCsvTextToRows -> formatSpreadsheetRowsToHtml -> parseRichHtmlQuestions)
  const rows = parseCsvTextToRows(csv);
  const htmlTable = formatSpreadsheetRowsToHtml(rows);
  const uploadDrafts = parseRichHtmlQuestions(htmlTable);
  assert.equal(uploadDrafts.length, SAMPLE_TEMPLATE_QUESTIONS.length);
  assert.deepEqual(uploadDrafts[0].kunciJawaban, ['B']);
  assert.deepEqual(uploadDrafts[1].kunciJawaban, ['A', 'C', 'D']);
  assert.deepEqual(uploadDrafts[2].kunciJawaban, ['Benar']);
  assert.equal(uploadDrafts[3].tipe, 'ESAI');
});

test('Indonesian Excel semicolon (;) CSV exports parse accurately across all columns', () => {
  const semicolonCsv = [
    'No;Tipe;Pertanyaan;Opsi A;Opsi B;Opsi C;Opsi D;Opsi E;Kunci Jawaban;Bobot;Pembahasan',
    '1;PG;"Ibu kota Indonesia; saat ini?";Bandung;Jakarta;Surabaya;Medan;;B;10;"Jakarta masih menjadi ibu kota administratif"',
    '2;BENAR_SALAH;"Air mendidih pada 100 derajat Celcius pada tekanan 1 atm.";;;;;;Benar;10;Sesuai sifat fisika air',
  ].join('\r\n');

  const rows = parseCsvTextToRows(semicolonCsv);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].length, 11);

  const drafts = parseRichHtmlQuestions(formatSpreadsheetRowsToHtml(rows));
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].tipe, 'PG');
  assert.ok(drafts[0].pertanyaanHtml.includes('Ibu kota Indonesia; saat ini?'));
  assert.deepEqual(drafts[0].opsi, ['Bandung', 'Jakarta', 'Surabaya', 'Medan']);
  assert.deepEqual(drafts[0].kunciJawaban, ['B']);
  assert.equal(drafts[1].tipe, 'BENAR_SALAH');
  assert.deepEqual(drafts[1].kunciJawaban, ['Benar']);
});

test('Word (.docx) question template builds valid OOXML ZIP readable by Mammoth and parses back cleanly', async () => {
  const docxBytes = buildQuestionTemplateDocxBytes({ subject: 'Fikih Kelas VIII' });
  assert.equal(docxBytes[0], 0x50); // 'P'
  assert.equal(docxBytes[1], 0x4b); // 'K'

  const nodeBuffer = Buffer.from(docxBytes.buffer, docxBytes.byteOffset, docxBytes.byteLength);
  const mammothResult = await mammoth.convertToHtml({ buffer: nodeBuffer });
  assert.ok(mammothResult.value.includes('FORMAT SOAL CBT MTs NURUL HIJRAH'));

  const parsed = parseRichHtmlQuestions(mammothResult.value);
  assert.equal(parsed.length, SAMPLE_TEMPLATE_QUESTIONS.length);

  assert.equal(parsed[0].tipe, 'PG');
  assert.equal(parsed[0].opsi.length, 4);
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);
  assert.equal(parsed[0].bobot, 10);
  assert.ok(parsed[0].pembahasan?.includes('Asmaul Husna'));

  assert.equal(parsed[1].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(parsed[1].kunciJawaban, ['A', 'C', 'D']);
  assert.equal(parsed[1].bobot, 15);

  assert.equal(parsed[2].tipe, 'BENAR_SALAH');
  assert.deepEqual(parsed[2].opsi, ['Benar', 'Salah']);
  assert.deepEqual(parsed[2].kunciJawaban, ['Benar']);

  assert.equal(parsed[3].tipe, 'ESAI');
  assert.equal(parsed[3].bobot, 20);
  assert.ok(parsed[3].kunciJawaban[0].includes('Suasana belajar'));
});

test('Word (.docx) Bank Soal export preserves embedded question HTML tables through Mammoth round-trip', async () => {
  const tableQuestion = {
    tipe: 'PG' as const,
    pertanyaanHtml:
      '<p>Perhatikan tabel data berikut!</p><table><tr><th>Tahun</th><th>Jumlah</th></tr><tr><td>2025</td><td>150</td></tr></table><p>Berapa jumlah tahun 2025?</p>',
    opsi: ['100', '150', '200', '250'],
    kunciJawaban: ['B'],
    bobot: 12,
  };

  const docxBytes = buildQuestionTemplateDocxBytes({
    subject: 'Matematika',
    questions: [tableQuestion],
  });
  const nodeBuffer = Buffer.from(docxBytes.buffer, docxBytes.byteOffset, docxBytes.byteLength);
  const mammothResult = await mammoth.convertToHtml({ buffer: nodeBuffer });
  const parsed = parseRichHtmlQuestions(mammothResult.value);

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].tipe, 'PG');
  assert.ok(parsed[0].pertanyaanHtml.includes('<table>'));
  assert.ok(parsed[0].pertanyaanHtml.includes('150'));
  assert.deepEqual(parsed[0].opsi, ['100', '150', '200', '250']);
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);
  assert.equal(parsed[0].bobot, 12);
});
