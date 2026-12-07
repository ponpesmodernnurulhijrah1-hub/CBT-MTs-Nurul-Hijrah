import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenizeDataImages,
  restoreDataImages,
  stripHtmlBoilerplateForAi,
  parseGeminiRetryDelayMs,
  chunkHtmlForAi,
  extractBalancedJsonArray,
  extractBalancedJsonObject,
  chunkArray,
  safeParseResponseJson,
  formatClientFetchError,
  fetchJsonWithRetry,
  hasMeaningfulHtmlContent,
  sanitizeHtmlImport,
  stripRtfToPlainText,
  formatSpreadsheetRowsToHtml,
  normalizeAiQuestions,
  parseNormalizedBoundingBox,
  clampVisionCropPixelRect,
  cleanVisionPlaceholdersFromDrafts,
} from './aiQuestionUtils';

test('tokenizeDataImages & restoreDataImages preserve embedded Word base64 images cleanly', () => {
  const html =
    '<p>1. Perhatikan gambar berikut:</p><p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA" alt="diagram"></p><p>A. Satu</p>';

  const { cleanedHtml, assets } = tokenizeDataImages(html);
  assert.ok(cleanedHtml.includes('__CBT_IMG_0__'));
  assert.ok(!cleanedHtml.includes('iVBORw0KGgo'));
  assert.equal(Object.keys(assets).length, 1);

  const restored = restoreDataImages(cleanedHtml, assets);
  assert.equal(restored, html);
});

test('stripHtmlBoilerplateForAi removes Word bloat while keeping tables, formatting, and image placeholders', () => {
  const bloated =
    '<!--StartFragment--><p class="MsoNormal" style="margin-bottom:0cm;line-height:normal"><span lang="EN-US" style="font-size:12pt">1. Nilai dari <b>x<sup>2</sup></b> adalah...</span><o:p></o:p></p>' +
    '<table class="MsoTableGrid" border="1" style="border-collapse:collapse"><tr><td width="100" colspan="2">Data <img src="__CBT_IMG_0__" alt="grafik"></td></tr></table><!--EndFragment-->';

  const clean = stripHtmlBoilerplateForAi(bloated);
  assert.ok(!clean.includes('MsoNormal'));
  assert.ok(!clean.includes('style='));
  assert.ok(!clean.includes('<span'));
  assert.ok(!clean.includes('<o:p>'));
  assert.ok(clean.includes('<b>x<sup>2</sup></b>'));
  assert.ok(clean.includes('<table><tr><td colspan="2">Data <img src="__CBT_IMG_0__" alt="grafik"></td></tr></table>'));
});

test('parseGeminiRetryDelayMs extracts long daily quota backoff and transient backoff', () => {
  const quotaErr = new Error(
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"61971s"}]}}'
  );
  const dailyDelay = parseGeminiRetryDelayMs(quotaErr);
  assert.equal(dailyDelay, 12 * 60 * 60 * 1000);

  const perDayTextErr = new Error('GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded');
  assert.equal(parseGeminiRetryDelayMs(perDayTextErr), 60 * 60 * 1000);

  const transientErr = new Error('503 UNAVAILABLE');
  assert.equal(parseGeminiRetryDelayMs(transientErr), 60_000);
});

test('chunkHtmlForAi splits large documents without breaking inside HTML tables', () => {
  const bigTable = `<table><tr><td>${'X'.repeat(500)}</td></tr></table>`;
  const doc = Array.from({ length: 12 }, (_, i) => `<p>${i + 1}. Soal nomor ${i + 1}</p>\n${bigTable}`).join('\n');

  const chunks = chunkHtmlForAi(doc, 1600);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const openTables = (chunk.match(/<table/gi) || []).length;
    const closeTables = (chunk.match(/<\/table>/gi) || []).length;
    assert.equal(openTables, closeTables, 'Table tags must never be split across chunks');
  }
});

test('extractBalancedJsonArray handles fenced markdown and wrapped objects', () => {
  const fenced = '```json\n[{"tipe":"PG","pertanyaanHtml":"<p>Tes</p>"}]\n```';
  assert.equal(extractBalancedJsonArray(fenced).length, 1);

  const wrapped = '{"questions":[{"tipe":"ESAI","pertanyaanHtml":"<p>Jelaskan!</p>"}]}';
  assert.equal(extractBalancedJsonArray(wrapped).length, 1);
});

test('extractBalancedJsonObject safely parses fenced or noisy JSON object responses', () => {
  const noisy = 'Berikut hasil:\n```json\n{"suggestedPercent": 85, "reason": "Tepat sekali."}\n```\nSemoga membantu.';
  const obj = extractBalancedJsonObject(noisy);
  assert.deepEqual(obj, { suggestedPercent: 85, reason: 'Tepat sekali.' });
  assert.equal(extractBalancedJsonObject('invalid text'), null);
});

test('chunkArray & safeParseResponseJson handle batching and non-JSON proxy errors gracefully', async () => {
  assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);

  const htmlErrorResponse = new Response('<html>504 Gateway Time-out</html>', {
    status: 504,
    headers: { 'Content-Type': 'text/html' },
  });
  const parsedHtml = await safeParseResponseJson<{ error?: string }>(htmlErrorResponse);
  assert.equal(parsedHtml.data, null);
  assert.ok(parsedHtml.rawText.includes('504'));

  const msg = formatClientFetchError(null, 413);
  assert.ok(msg.toLowerCase().includes('terlalu besar'));
});

test('normalizeAiQuestions strips option prefixes, normalizes keys, and restores images', () => {
  const raw = [
    {
      tipe: 'Pilihan Ganda',
      pertanyaanHtml: '<p>Amati grafik <img src="__CBT_IMG_0__"></p>',
      opsi: ['A. 10', 'B. 20', 'C. 30', 'D. 40'],
      kunciJawaban: ['B. 20'],
      kesulitan: 'Sedang',
      pembahasan: 'Nilai pada sumbu Y menunjukkan 20.',
    },
    {
      tipe: 'PG Kompleks',
      pertanyaanHtml: '<p>Pilih bilangan genap</p>',
      opsi: ['A. 2', 'B. 3', 'C. 4', 'D. 5'],
      kunciJawaban: 'A, C',
    },
    {
      tipe: 'Benar/Salah',
      pertanyaanHtml: 'Air mendidih pada 100C.',
      opsi: [],
      kunciJawaban: ['Benar'],
    },
  ];

  const normalized = normalizeAiQuestions(raw, {
    __CBT_IMG_0__: 'data:image/png;base64,ABC123',
  });

  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].tipe, 'PG');
  assert.ok(normalized[0].pertanyaanHtml.includes('data:image/png;base64,ABC123'));
  assert.deepEqual(normalized[0].opsi, ['10', '20', '30', '40']);
  assert.deepEqual(normalized[0].kunciJawaban, ['B']);
  assert.equal(normalized[0].kesulitan, 'Sedang');
  assert.equal(normalized[0].pembahasan, 'Nilai pada sumbu Y menunjukkan 20.');

  assert.equal(normalized[1].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(normalized[1].kunciJawaban, ['A', 'C']);

  assert.equal(normalized[2].tipe, 'BENAR_SALAH');
  assert.deepEqual(normalized[2].opsi, ['Benar', 'Salah']);
  assert.deepEqual(normalized[2].kunciJawaban, ['Benar']);
});

test('extractBalancedJsonArray salvages complete objects from truncated JSON array responses', () => {
  const truncated = `[
    {"tipe":"PG","pertanyaanHtml":"<p>1 + 1 = ?</p>","opsi":["1","2","3","4"],"kunciJawaban":["B"]},
    {"tipe":"ESAI","pertanyaanHtml":"<p>Jelaskan mad thabi'i!</p>","opsi":[],"kunciJawaban":["Panjang 2 harakat"]},
    {"tipe":"PG","pertanyaanHtml":"<p>Potongan tidak selesai`;

  const salvaged = extractBalancedJsonArray(truncated);
  assert.equal(salvaged.length, 2);
  const normalized = normalizeAiQuestions(salvaged);
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0].kunciJawaban, ['B']);
  assert.equal(normalized[1].tipe, 'ESAI');
});

test('normalizeAiQuestions restores images inside options, handles dan/compact keys, and matches option text keys', () => {
  const raw = [
    {
      tipe: 'PG',
      pertanyaanHtml: '<p>Pilih grafik sinus:</p>',
      opsi: ['(A) <img src="__CBT_IMG_0__">', 'B. Salah 1', 'C. Salah 2', 'D. Salah 3'],
      kunciJawaban: ['E'], // out of range for 4 options -> should clamp safely to ['A']
    },
    {
      tipe: 'PG_KOMPLEKS',
      pertanyaanHtml: '<p>Pilih 2 bilangan prima:</p>',
      opsi: ['2', '4', '5', '9'],
      kunciJawaban: 'A dan C',
    },
    {
      tipe: 'PG',
      pertanyaanHtml: '<p>Ibu kota Indonesia?</p>',
      opsi: ['Bandung', 'Jakarta', 'Surabaya', 'Medan'],
      kunciJawaban: ['Jakarta'], // option text instead of letter B
    },
  ];

  const normalized = normalizeAiQuestions(raw, {
    __CBT_IMG_0__: 'data:image/png;base64,GRAPH1',
  });
  assert.equal(normalized.length, 3);
  assert.ok(normalized[0].opsi[0].includes('data:image/png;base64,GRAPH1'));
  assert.ok(!normalized[0].opsi[0].startsWith('(A)'));
  assert.deepEqual(normalized[0].kunciJawaban, ['A']);
  assert.deepEqual(normalized[1].kunciJawaban, ['A', 'C']);
  assert.deepEqual(normalized[2].kunciJawaban, ['B']);
});

test('fetchJsonWithRetry automatically retries transient network/503 errors and succeeds', async () => {
  let calls = 0;
  const mockFetch = (async () => {
    calls += 1;
    if (calls === 1) {
      throw new TypeError('Failed to fetch');
    }
    if (calls === 2) {
      return new Response(JSON.stringify({ error: 'Busy' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ questions: [{ tipe: 'PG' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const result = await fetchJsonWithRetry<{ questions: unknown[] }>({
    url: '/api/gemini/parse-questions',
    init: { method: 'POST', body: '{}' },
    maxRetries: 2,
    baseDelayMs: 5,
    fetchImpl: mockFetch,
  });

  assert.equal(calls, 3);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.data?.questions.length, 1);
});

test('universal format helpers sanitize HTML, decode RTF, detect empty editor HTML, and format spreadsheets', () => {
  assert.equal(hasMeaningfulHtmlContent('<p><br></p>&nbsp;'), false);
  assert.equal(hasMeaningfulHtmlContent('<p><img src="data:image/png;base64,AAA"></p>'), true);

  const sanitized = sanitizeHtmlImport(
    '<html><head><style>body{color:red}</style></head><body><script>alert(1)</script><p>1. Soal HTML</p><table><tr><td>A</td></tr></table></body></html>'
  );
  assert.ok(!sanitized.includes('<script'));
  assert.ok(!sanitized.includes('<style'));
  assert.ok(sanitized.includes('<p>1. Soal HTML</p>'));
  assert.ok(sanitized.includes('<table><tr><td>A</td></tr></table>'));

  const rtf = '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}1. Hasil 2+2?\\par A. 3\\par B. 4\\par}';
  const plainFromRtf = stripRtfToPlainText(rtf);
  assert.ok(plainFromRtf.includes('1. Hasil 2+2?'));
  assert.ok(plainFromRtf.includes('B. 4'));
  assert.ok(!plainFromRtf.includes('fonttbl'));

  const tableHtml = formatSpreadsheetRowsToHtml(
    [
      ['Pertanyaan', 'Opsi A', 'Opsi B', 'Kunci'],
      ['1 + 1 = ?', '1', '2', 'B'],
    ],
    'Matematika'
  );
  assert.ok(tableHtml.includes('Sheet: Matematika'));
  assert.ok(tableHtml.includes('<table><tbody>'));
  assert.ok(tableHtml.includes('<td>1 + 1 = ?</td>'));
});

test('stripHtmlBoilerplateForAi and normalizeAiQuestions preserve Arabic RTL, harakat, Japanese/European scripts, and non-Latin keys', () => {
  const rtlHtml = '<p dir="rtl" class="MsoNormal" style="text-align:right"><span>مَا اسْمُكَ؟</span></p>';
  const stripped = stripHtmlBoilerplateForAi(rtlHtml);
  assert.ok(stripped.includes('dir="rtl"'));
  assert.ok(!stripped.includes('MsoNormal'));
  assert.ok(!stripped.includes('style='));

  const normalized = normalizeAiQuestions([
    {
      tipe: 'اختيار من متعدد',
      pertanyaanHtml: 'مَا مَعْنَى كَلِمَةِ «الكِتَابُ»؟',
      opsi: ['أ. القلم', 'ب. الكتاب', 'ج. المكتب', 'د. الباب'],
      kunciJawaban: ['ب'],
      kesulitan: 'سهل',
      pembahasan: 'المعنى الصحيح هو الكتاب.',
    },
    {
      tipe: 'True/False',
      pertanyaanHtml: '<p>Water boils at 100°C at sea level.</p>',
      opsi: ['True', 'False'],
      kunciJawaban: ['True'],
      kesulitan: 'Easy',
    },
    {
      tipe: 'Multiple Select',
      pertanyaanHtml: '<p>Select the European capitals:</p>',
      opsi: ['(A) Paris', '(B) Sydney', '(C) Berlin', '(D) Toronto'],
      kunciJawaban: 'A and C',
      kesulitan: 'Medium',
    },
  ]);

  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].tipe, 'PG');
  assert.ok(normalized[0].pertanyaanHtml.includes('dir="rtl"'));
  assert.deepEqual(normalized[0].opsi, ['القلم', 'الكتاب', 'المكتب', 'الباب']);
  assert.deepEqual(normalized[0].kunciJawaban, ['B']);
  assert.equal(normalized[0].kesulitan, 'Mudah');

  assert.equal(normalized[1].tipe, 'BENAR_SALAH');
  assert.deepEqual(normalized[1].opsi, ['Benar', 'Salah']);
  assert.deepEqual(normalized[1].kunciJawaban, ['Benar']);
  assert.equal(normalized[1].kesulitan, 'Mudah');

  assert.equal(normalized[2].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(normalized[2].opsi, ['Paris', 'Sydney', 'Berlin', 'Toronto']);
  assert.deepEqual(normalized[2].kunciJawaban, ['A', 'C']);
  assert.equal(normalized[2].kesulitan, 'Sedang');
});

test('normalizeAiQuestions attaches Vision stemImageBoxes & optionImageBoxes including image-only options and computes safe pixel crops', () => {
  assert.deepEqual(parseNormalizedBoundingBox([400, 300, 120, 80]), [120, 80, 400, 300]);
  assert.equal(parseNormalizedBoundingBox([100, 100, 102, 200]), null); // too small/thin

  const rect = clampVisionCropPixelRect([100, 200, 500, 600], 1000, 800, 0.015);
  assert.ok(rect.sx >= 0 && rect.sy >= 0);
  assert.ok(rect.sx + rect.sw <= 1000 && rect.sy + rect.sh <= 800);
  assert.ok(rect.sw > 390 && rect.sh > 310);

  const visionRaw = [
    {
      tipe: 'PG',
      pertanyaanHtml: '<p>Perhatikan bangun berikut dan pilih jaring-jaring kubus yang tepat!</p>',
      opsi: ['', 'Gambar B', '', ''],
      kunciJawaban: ['C'],
      stemImageBoxes: [[120, 150, 380, 520]],
      optionImageBoxes: [
        { optionIndex: 0, box: [460, 80, 620, 260] },
        { optionIndex: 1, box: [460, 300, 620, 480] },
        { optionIndex: 2, box: [650, 80, 810, 260] },
        { optionIndex: 3, box: [650, 300, 810, 480] },
      ],
    },
  ];

  const normalized = normalizeAiQuestions(visionRaw);
  assert.equal(normalized.length, 1);
  assert.ok(normalized[0].pertanyaanHtml.includes('__CBT_VIS_STEM_0__'));
  assert.equal(normalized[0].opsi.length, 4);
  assert.ok(normalized[0].opsi[0].includes('__CBT_VIS_OPT_0__'));
  assert.ok(normalized[0].opsi[1].includes('Gambar B'));
  assert.ok(normalized[0].opsi[1].includes('__CBT_VIS_OPT_1__'));
  assert.ok(normalized[0].opsi[2].includes('__CBT_VIS_OPT_2__'));
  assert.ok(normalized[0].opsi[3].includes('__CBT_VIS_OPT_3__'));
  assert.equal(normalized[0].visionImageCrops?.stem?.length, 1);
  assert.equal(normalized[0].visionImageCrops?.options?.length, 4);

  const cleaned = cleanVisionPlaceholdersFromDrafts(normalized);
  assert.equal(cleaned[0].visionImageCrops, undefined);
  assert.ok(!cleaned[0].pertanyaanHtml.includes('__CBT_VIS_STEM_0__'));
  assert.ok(!cleaned[0].opsi[0].includes('__CBT_VIS_OPT_0__'));
});

