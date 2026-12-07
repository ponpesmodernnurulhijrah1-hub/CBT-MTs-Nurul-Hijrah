import test from 'node:test';
import assert from 'node:assert/strict';
import mammoth from 'mammoth';
import {
  buildQuestionTemplateCsv,
  buildQuestionTemplateDocxBytes,
} from './questionTemplates';
import {
  parseCsvWithLineNumbers,
  validateImportedContent,
} from './importValidation';

test('valid CSV template passes instant validation with zero errors or warnings', () => {
  const csv = buildQuestionTemplateCsv({ subject: 'Fikih' });
  const report = validateImportedContent({ rawCsvText: csv, fileName: 'Format_Fikih.csv' });

  assert.equal(report.isValid, true);
  assert.equal(report.formatKind, 'csv');
  assert.equal(report.totalDetectedQuestions, 4);
  assert.equal(report.errorCount, 0);
  assert.equal(report.warningCount, 0);
  assert.equal(report.issues.length, 0);
});

test('valid Word (.docx) template via Mammoth passes instant validation with zero errors or warnings', async () => {
  const bytes = buildQuestionTemplateDocxBytes({ subject: 'Bahasa Indonesia' });
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mammothRes = await mammoth.convertToHtml({ buffer: buf });

  const report = validateImportedContent({
    htmlOrText: mammothRes.value,
    fileName: 'Format_Bahasa_Indonesia.docx',
  });

  assert.equal(report.isValid, true);
  assert.equal(report.formatKind, 'docx');
  assert.equal(report.totalDetectedQuestions, 4);
  assert.equal(report.errorCount, 0);
  assert.equal(report.warningCount, 0);
});

test('CSV missing mandatory Pertanyaan header reports error at Baris 1', () => {
  const badCsv = [
    'Nomor;Jenis;Isi;A;B;C;D;Jawaban',
    '1;PG;Apa ibukota Indonesia?;Bandung;Jakarta;Medan;Surabaya;B',
  ].join('\n');

  const report = validateImportedContent({ rawCsvText: badCsv, fileName: 'salah_header.csv' });
  assert.equal(report.isValid, false);
  assert.equal(report.errorCount, 1);
  assert.equal(report.issues[0].lineNumber, 1);
  assert.equal(report.issues[0].field, 'header');
});

test('CSV validation pinpoints exact physical line numbers across multiline quoted cells and row errors', () => {
  const csvWithErrors = [
    'No,Tipe,Pertanyaan,Opsi A,Opsi B,Opsi C,Opsi D,Opsi E,Kunci Jawaban,Bobot,Pembahasan',
    '1,PG,"Baris pertama soal 1\nBaris lanjutan soal 1\nBaris penutup soal 1",Opsi 1,Opsi 2,Opsi 3,Opsi 4,,B,10,Pembahasan aman',
    '2,TIPE_SALAH,Soal tipe salah dengan kunci E padahal opsi cuma 4,Satu,Dua,Tiga,Empat,,E,10,',
    '3,PG,,Pil A,Pil B,Pil C,Pil D,,A,150,',
    '4,BENAR_SALAH,Air membeku pada 0 derajat Celcius,,,,,,Mungkin,10,',
    '5,PG,Soal koma tanpa tanda kutip, menyebabkan kolom berlebih,A1,B1,C1,D1,,A,10,',
  ].join('\n');

  const parsed = parseCsvWithLineNumbers(csvWithErrors);
  assert.equal(parsed.rows[0].lineNumber, 1);
  assert.equal(parsed.rows[1].lineNumber, 2); // spans lines 2..4
  assert.equal(parsed.rows[2].lineNumber, 5);
  assert.equal(parsed.rows[3].lineNumber, 6);
  assert.equal(parsed.rows[4].lineNumber, 7);
  assert.equal(parsed.rows[5].lineNumber, 8);

  const report = validateImportedContent({ rawCsvText: csvWithErrors, fileName: 'soal_rusak.csv' });
  assert.equal(report.isValid, false);

  // Line 5: invalid Tipe + out-of-range Kunci "E"
  const line5Issues = report.issues.filter((i) => i.lineNumber === 5);
  assert.ok(line5Issues.some((i) => i.field === 'tipe' && i.severity === 'error'));
  assert.ok(line5Issues.some((i) => i.field === 'kunci' && i.severity === 'error'));

  // Line 6: empty Pertanyaan + Bobot 150 (>100)
  const line6Issues = report.issues.filter((i) => i.lineNumber === 6);
  assert.ok(line6Issues.some((i) => i.field === 'pertanyaan' && i.severity === 'error'));
  assert.ok(line6Issues.some((i) => i.field === 'bobot' && i.severity === 'error'));

  // Line 7: invalid BENAR_SALAH key "Mungkin"
  const line7Issues = report.issues.filter((i) => i.lineNumber === 7);
  assert.ok(line7Issues.some((i) => i.field === 'kunci' && i.severity === 'error'));

  // Line 8: column count mismatch from unquoted comma
  const line8Issues = report.issues.filter((i) => i.lineNumber === 8);
  assert.ok(line8Issues.some((i) => i.field === 'kolom' && i.severity === 'error'));
});

test('Word/Text validation pinpoints exact line numbers for missing options, invalid key, invalid type, and unnumbered text', () => {
  const unnumberedReport = validateImportedContent({
    htmlOrText: '<p>Ini hanya paragraf materi biasa tanpa nomor soal dan tanpa opsi.</p>',
    fileName: 'materi.docx',
  });
  assert.equal(unnumberedReport.isValid, false);
  assert.equal(unnumberedReport.issues[0].lineNumber, 1);
  assert.equal(unnumberedReport.issues[0].field, 'struktur');

  const brokenDoc = [
    '<p>1. Soal pilihan ganda hanya punya satu opsi.</p>', // line 1
    '<p>A. Pilihan tunggal</p>', // line 2
    '<p>Kunci Jawaban: Z</p>', // line 3
    '<p>2. Soal dengan tipe salah dan bobot negatif.</p>', // line 4
    '<p>A. Pertama</p>', // line 5
    '<p>B. Kedua</p>', // line 6
    '<p>Tipe: URAIAN_BEBAS</p>', // line 7
    '<p>Bobot: -5</p>', // line 8
    '<p>Kunci Jawaban: A</p>', // line 9
  ].join('\n');

  const report = validateImportedContent({ htmlOrText: brokenDoc, fileName: 'soal_guru.docx' });
  assert.equal(report.isValid, false);

  assert.ok(
    report.issues.some((i) => i.lineNumber === 1 && i.field === 'opsi' && i.severity === 'error'),
    'Flags Soal #1 missing option B at Baris 1'
  );
  assert.ok(
    report.issues.some((i) => i.lineNumber === 3 && i.field === 'kunci' && i.severity === 'error'),
    'Flags invalid key Z at Baris 3'
  );
  assert.ok(
    report.issues.some((i) => i.lineNumber === 7 && i.field === 'tipe' && i.severity === 'error'),
    'Flags invalid Tipe at Baris 7'
  );
  assert.ok(
    report.issues.some((i) => i.lineNumber === 8 && i.field === 'bobot' && i.severity === 'error'),
    'Flags invalid Bobot -5 at Baris 8'
  );
});

test('Word automatic <ol><li> numbered questions validate cleanly without false structure errors', () => {
  const mammothOlHtml = [
    '<ol>',
    '<li>Hasil dari 5 + 7 adalah...</li>',
    '</ol>',
    '<p>A. 10</p><p>B. 12</p><p>C. 14</p><p>D. 16</p>',
    '<p>Kunci Jawaban: B</p>',
  ].join('');

  const report = validateImportedContent({
    htmlOrText: mammothOlHtml,
    fileName: 'word_auto_number.docx',
  });

  assert.equal(report.isValid, true);
  assert.equal(report.totalDetectedQuestions, 1);
  assert.equal(report.errorCount, 0);
});

test('multilingual CSV and Arabic/English document templates validate cleanly without false language errors', () => {
  const englishCsv = [
    'No,Type,Question,Option A,Option B,Option C,Option D,Answer Key,Weight,Explanation',
    '1,Multiple Choice,"What is the chemical symbol for gold?",Ag,Au,Fe,Cu,B,10,Au stands for Aurum.',
    '2,True/False,"Light travels faster than sound.",,,,,True,10,Speed of light > speed of sound.',
    '3,Multiple Select,"Pick prime numbers:",2,4,5,9,"A and C",15,2 and 5 are prime.',
  ].join('\n');

  const csvReport = validateImportedContent({ rawCsvText: englishCsv, fileName: 'english_science.csv' });
  assert.equal(csvReport.isValid, true);
  assert.equal(csvReport.totalDetectedQuestions, 3);
  assert.equal(csvReport.errorCount, 0);
  assert.equal(csvReport.warningCount, 0);

  const arabicDoc = [
    '<p dir="rtl">١. أَيْنَ تَقَعُ الكَعْبَةُ المُشَرَّفَةُ؟</p>',
    '<p dir="rtl">أ. مَكَّةُ المُكَرَّمَةُ</p>',
    '<p dir="rtl">ب. المَدِينَةُ المُنَوَّرَةُ</p>',
    '<p dir="rtl">ج. القُدْسُ</p>',
    '<p dir="rtl">د. الرِّيَاضُ</p>',
    '<p dir="rtl">الإجابة الصحيحة: أ</p>',
    '<p dir="rtl">٢. الصَّلَاةُ عِمَادُ الدِّينِ.</p>',
    '<p dir="rtl">النوع: صواب وخطأ</p>',
    '<p dir="rtl">الإجابة: صحيح</p>',
  ].join('\n');

  const docReport = validateImportedContent({ htmlOrText: arabicDoc, fileName: 'arabic_exam.docx' });
  assert.equal(docReport.isValid, true);
  assert.equal(docReport.totalDetectedQuestions, 2);
  assert.equal(docReport.errorCount, 0);
  assert.equal(docReport.warningCount, 0);

  const contentEditableHtml =
    '١. مَا عَاصِمَةُ المَمْلَكَةِ العَرَبِيَّةِ السُّعُودِيَّةِ؟<div>أ. جَدَّةُ</div><div>ب. الرِّيَاضُ</div><div>ج. مَكَّةُ</div><div>د. الدَّمَّامُ</div><div>الإجابة الصحيحة: ب</div>';
  const editableReport = validateImportedContent({ htmlOrText: contentEditableHtml });
  assert.equal(editableReport.isValid, true);
  assert.equal(editableReport.totalDetectedQuestions, 1);
  assert.equal(editableReport.errorCount, 0);
  assert.equal(editableReport.warningCount, 0);
});

test('validation recognizes embedded <img> tags in both question stems and options A-D without false empty errors', () => {
  const imageOptionsHtml = [
    '<p>1. <img src="data:image/png;base64,STEM_ONLY"></p>',
    '<p>A. <img src="data:image/png;base64,OPT_A"></p>',
    '<p>B.</p><p><img src="data:image/png;base64,OPT_B"></p>',
    '<p>C. <img src="data:image/png;base64,OPT_C"></p>',
    '<p>D. <img src="data:image/png;base64,OPT_D"></p>',
    '<p>Kunci Jawaban: B</p>',
  ].join('\n');

  const report = validateImportedContent({
    htmlOrText: imageOptionsHtml,
    fileName: 'soal_opsi_gambar.docx',
  });

  assert.equal(report.isValid, true);
  assert.equal(report.totalDetectedQuestions, 1);
  assert.equal(report.errorCount, 0);
  assert.equal(report.warningCount, 0);
});

