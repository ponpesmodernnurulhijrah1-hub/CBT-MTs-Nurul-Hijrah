import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRichHtmlQuestions } from './questionParser';

test('parseRichHtmlQuestions preserves Word tables and images while detecting question types', () => {
  const wordHtml = `
    <p>1. Perhatikan tabel hasil panen berikut!</p>
    <table><tr><th>Tahun</th><th>Ton</th></tr><tr><td>2025</td><td>120</td></tr></table>
    <p>A. 100 ton</p>
    <p>B. 120 ton</p>
    <p>C. 150 ton</p>
    <p>D. 200 ton</p>
    <p>Kunci: B</p>

    <p>2. Manakah yang termasuk rukun wudhu? (PG Kompleks)</p>
    <p>A. Membasuh wajah</p>
    <p>B. Berkumur-kumur</p>
    <p>C. Membasuh kedua tangan sampai siku</p>
    <p>D. Membaca doa setelah wudhu</p>
    <p>Kunci: A, C</p>

    <p>3. Shalat Subuh berjumlah 2 rakaat. (Benar/Salah)</p>
    <p>Kunci: Benar</p>

    <p>4. Jelaskan hikmah berpuasa di bulan Ramadhan! (Esai)</p>
  `;

  const parsed = parseRichHtmlQuestions(wordHtml);
  assert.equal(parsed.length, 4);

  assert.equal(parsed[0].tipe, 'PG');
  assert.ok(parsed[0].pertanyaanHtml.includes('<table>'));
  assert.equal(parsed[0].opsi.length, 4);
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);

  assert.equal(parsed[1].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(parsed[1].kunciJawaban, ['A', 'C']);

  assert.equal(parsed[2].tipe, 'BENAR_SALAH');
  assert.deepEqual(parsed[2].opsi, ['Benar', 'Salah']);
  assert.deepEqual(parsed[2].kunciJawaban, ['Benar']);

  assert.equal(parsed[3].tipe, 'ESAI');
});

test('parseRichHtmlQuestions preserves question body when options sit inside nested div containers', () => {
  const nestedHtml = `
    <div>
      <p>1. Berapakah hasil dari 6 x 7?</p>
      <div class="options-wrapper">
        <div>A. 36</div>
        <div>B. 42</div>
        <div>C. 48</div>
        <div>D. 54</div>
      </div>
      <p>Kunci: B</p>
    </div>
  `;

  const parsed = parseRichHtmlQuestions(nestedHtml);
  assert.equal(parsed.length, 1);
  assert.ok(parsed[0].pertanyaanHtml.includes('Berapakah hasil dari 6 x 7'));
  assert.deepEqual(parsed[0].opsi, ['36', '42', '48', '54']);
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);
});

test('parseRichHtmlQuestions handles Word <ol>/<li> lists, inner numbered statements, option tables, inline options, shared stimuli, and consolidated bottom answer keys', () => {
  const complexHtml = `
    <p><strong>Bacaan untuk soal nomor 1 sampai 2:</strong></p>
    <p>Air merupakan kebutuhan pokok seluruh makhluk hidup di bumi.</p>

    <ol>
      <li>
        Apa fungsi utama air bagi tumbuhan dalam teks di atas?
        <ol type="a">
          <li>Sumber energi listrik</li>
          <li>Bahan proses fotosintesis</li>
          <li>Pembentuk batu karang</li>
          <li>Penghenti pertumbuhan akar</li>
        </ol>
      </li>
    </ol>

    <p>(2) Perhatikan pernyataan berikut:</p>
    <p>1. Menghemat penggunaan air bersih.</p>
    <p>2. Membuang limbah plastik ke sungai.</p>
    <p>3. Menanam pohon di daerah resapan.</p>
    <p>Tindakan yang benar adalah...</p>
    <table>
      <tr><td>A. 1 dan 2</td><td>B. 2 dan 3</td></tr>
      <tr><td>C. 1 dan 3</td><td>D. Semua benar</td></tr>
    </table>

    <p>3. Hasil dari 8 x 7 adalah...</p>
    <p>a. 54   b. 56   c. 63   d. 64</p>

    <p><strong>KUNCI JAWABAN</strong></p>
    <p>1. B (Air digunakan dalam proses fotosintesis)</p>
    <p>2. C</p>
    <p>3. B</p>
  `;

  const parsed = parseRichHtmlQuestions(complexHtml);
  assert.equal(parsed.length, 3);

  // Q1: Shared stimulus + nested <ol type="a"> options + consolidated key + pembahasan
  assert.ok(parsed[0].pertanyaanHtml.includes('kebutuhan pokok'));
  assert.equal(parsed[0].opsi.length, 4);
  assert.equal(parsed[0].opsi[1], 'Bahan proses fotosintesis');
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);
  assert.equal(parsed[0].pembahasan, 'Air digunakan dalam proses fotosintesis');

  // Q2: Shared stimulus + inner numbered statements merged + 2-column option layout table extracted
  assert.ok(parsed[1].pertanyaanHtml.includes('kebutuhan pokok'));
  assert.ok(parsed[1].pertanyaanHtml.includes('Menanam pohon di daerah resapan'));
  assert.ok(!parsed[1].pertanyaanHtml.includes('<table>'));
  assert.deepEqual(parsed[1].opsi, ['1 dan 2', '2 dan 3', '1 dan 3', 'Semua benar']);
  assert.deepEqual(parsed[1].kunciJawaban, ['C']);

  // Q3: Inline lowercase options + consolidated key
  assert.deepEqual(parsed[2].opsi, ['54', '56', '63', '64']);
  assert.deepEqual(parsed[2].kunciJawaban, ['B']);
});

test('parseRichHtmlQuestions skips document title preamble and extracts explicit Tipe and Bobot lines cleanly', () => {
  const docWithCover = `
    <p><strong>FORMAT SOAL CBT MTs NURUL HIJRAH</strong></p>
    <p>Petunjuk: Edit soal di bawah lalu unggah ke Import Soal.</p>
    <p>1. Manakah yang termasuk bilangan prima?</p>
    <p>A. 2</p>
    <p>B. 4</p>
    <p>C. 5</p>
    <p>D. 9</p>
    <p>Tipe: PG_KOMPLEKS</p>
    <p>Bobot: 18</p>
    <p>Kunci Jawaban: A, C</p>
    <p>Pembahasan: Bilangan prima pada opsi adalah 2 dan 5.</p>
  `;

  const parsed = parseRichHtmlQuestions(docWithCover);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].tipe, 'PG_KOMPLEKS');
  assert.equal(parsed[0].bobot, 18);
  assert.deepEqual(parsed[0].kunciJawaban, ['A', 'C']);
  assert.ok(!parsed[0].pertanyaanHtml.includes('Tipe:'));
  assert.ok(!parsed[0].pertanyaanHtml.includes('Bobot:'));
  assert.equal(parsed[0].pembahasan, 'Bilangan prima pada opsi adalah 2 dan 5.');
});

test('parseRichHtmlQuestions extracts English exams with shared passage, True/False options, Multiple Select, and Answer Key', () => {
  const englishExam = `
    <p><strong>Read the passage for questions 1 to 2:</strong></p>
    <p>Photosynthesis converts sunlight into chemical energy inside plant chloroplasts.</p>

    <p>Question 1. Where does photosynthesis take place according to the passage?</p>
    <p>A. Mitochondria</p>
    <p>B. Chloroplasts</p>
    <p>C. Nucleus</p>
    <p>D. Ribosome</p>
    <p>Explanation: Chloroplasts contain chlorophyll for photosynthesis.</p>

    <p>Question 2. Sunlight is required for photosynthesis.</p>
    <p>A. True</p>
    <p>B. False</p>

    <p>Question 3. Which of the following are prime numbers? (Multiple Select)</p>
    <p>A. 2</p>
    <p>B. 4</p>
    <p>C. 5</p>
    <p>D. 9</p>
    <p>Answer: A and C</p>

    <p><strong>ANSWER KEY</strong></p>
    <p>1. B</p>
    <p>2. True</p>
  `;

  const parsed = parseRichHtmlQuestions(englishExam);
  assert.equal(parsed.length, 3);

  assert.equal(parsed[0].tipe, 'PG');
  assert.ok(parsed[0].pertanyaanHtml.includes('Photosynthesis converts sunlight'));
  assert.deepEqual(parsed[0].opsi, ['Mitochondria', 'Chloroplasts', 'Nucleus', 'Ribosome']);
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);
  assert.equal(parsed[0].pembahasan, 'Chloroplasts contain chlorophyll for photosynthesis.');

  assert.equal(parsed[1].tipe, 'BENAR_SALAH');
  assert.deepEqual(parsed[1].opsi, ['Benar', 'Salah']);
  assert.deepEqual(parsed[1].kunciJawaban, ['Benar']);

  assert.equal(parsed[2].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(parsed[2].kunciJawaban, ['A', 'C']);
});

test('parseRichHtmlQuestions extracts Arabic RTL exams with harakat, Arabic-Indic numerals, Arabic options, inline options, and keys', () => {
  const arabicExam = `
    ١. مَا عَاصِمَةُ المَمْلَكَةِ العَرَبِيَّةِ السُّعُودِيَّةِ؟
    أ. جَدَّةُ
    ب. الرِّيَاضُ
    ج. مَكَّةُ
    د. الدَّمَّامُ
    الإجابة الصحيحة: ب
    الشرح: الرياض هي العاصمة الرسمية للمملكة العربية السعودية.

    ٢. الشَّمْسُ تَشْرُقُ مِنَ المَشْرِقِ.
    أ. صحيح
    ب. خطأ
    الإجابة: أ

    ٣. اختر الأركان الصحيحة للإسلام:
    أ. الشهادتان   ب. النوم   ج. الصلاة   د. الغيبة
    النوع: متعدد الإجابات
    الإجابة: أ و ج
  `;

  const parsed = parseRichHtmlQuestions(arabicExam);
  assert.equal(parsed.length, 3);

  assert.equal(parsed[0].tipe, 'PG');
  assert.ok(parsed[0].pertanyaanHtml.includes('dir="rtl"'));
  assert.ok(parsed[0].pertanyaanHtml.includes('مَا عَاصِمَةُ'));
  assert.deepEqual(parsed[0].opsi, ['جَدَّةُ', 'الرِّيَاضُ', 'مَكَّةُ', 'الدَّمَّامُ']);
  assert.deepEqual(parsed[0].kunciJawaban, ['B']);
  assert.ok(parsed[0].pembahasan?.includes('الرياض'));

  assert.equal(parsed[1].tipe, 'BENAR_SALAH');
  assert.deepEqual(parsed[1].opsi, ['Benar', 'Salah']);
  assert.deepEqual(parsed[1].kunciJawaban, ['Benar']);

  assert.equal(parsed[2].tipe, 'PG_KOMPLEKS');
  assert.deepEqual(parsed[2].opsi, ['الشهادتان', 'النوم', 'الصلاة', 'الغيبة']);
  assert.deepEqual(parsed[2].kunciJawaban, ['A', 'C']);
});

test('parseRichHtmlQuestions handles European, Japanese/Mandarin CJK, and multilingual CSV tables', () => {
  const mixedText = `
    Pregunta 1. ¿Cuál es la capital de España?
    A. Barcelona
    B. Madrid
    C. Sevilla
    D. Valencia
    Respuesta: B
    Explicación: Madrid es la capital desde el siglo XVI.

    第2题 日本の首都はどこですか？
    Ａ．大阪
    Ｂ．京都
    Ｃ．東京
    Ｄ．札幌
    答案：C
    解説：東京は日本の首都です。
  `;

  const parsedText = parseRichHtmlQuestions(mixedText);
  assert.equal(parsedText.length, 2);
  assert.equal(parsedText[0].tipe, 'PG');
  assert.deepEqual(parsedText[0].opsi, ['Barcelona', 'Madrid', 'Sevilla', 'Valencia']);
  assert.deepEqual(parsedText[0].kunciJawaban, ['B']);
  assert.equal(parsedText[0].pembahasan, 'Madrid es la capital desde el siglo XVI.');

  assert.equal(parsedText[1].tipe, 'PG');
  assert.ok(parsedText[1].pertanyaanHtml.includes('日本の首都'));
  assert.deepEqual(parsedText[1].opsi, ['大阪', '京都', '東京', '札幌']);
  assert.deepEqual(parsedText[1].kunciJawaban, ['C']);
  assert.equal(parsedText[1].pembahasan, '東京は日本の首都です。');

  const arabicCsv = [
    'الرقم,النوع,السؤال,الخيار أ,الخيار ب,الخيار ج,الخيار د,الإجابة الصحيحة,الدرجة,الشرح',
    '١,اختيار من متعدد,كم عدد ركعات صلاة الفجر؟,ركعتان,ثلاث ركعات,أربع ركعات,خمس ركعات,أ,١٠,صلاة الفجر ركعتان.',
    '٢,صواب وخطأ,القمر كوكب مضيء بذاته,,,,,خطأ,١٠,القمر يعكس ضوء الشمس.',
  ].join('\n');

  const parsedCsv = parseRichHtmlQuestions(arabicCsv);
  assert.equal(parsedCsv.length, 2);
  assert.equal(parsedCsv[0].tipe, 'PG');
  assert.deepEqual(parsedCsv[0].kunciJawaban, ['A']);
  assert.equal(parsedCsv[0].bobot, 10);
  assert.equal(parsedCsv[1].tipe, 'BENAR_SALAH');
  assert.deepEqual(parsedCsv[1].kunciJawaban, ['Salah']);
});

test('parseRichHtmlQuestions preserves embedded <img> inside both question stems and options A-D across paragraph, separated-label, layout-table, and bank-table formats', () => {
  const stemImg = 'data:image/png;base64,STEM_IMG_DATA';
  const optImgs = ['A_IMG', 'B_IMG', 'C_IMG', 'D_IMG'].map(
    (id) => `data:image/png;base64,${id}`
  );

  // 1. Word paragraph options & separated label+image options
  const blockOptionsHtml = `
    <p>1. Perhatikan rangkaian listrik berikut <img src="${stemImg}" alt="rangkaian"></p>
    <p>A. <img src="${optImgs[0]}"></p>
    <p>B.</p><p><img src="${optImgs[1]}"></p>
    <p>C. Paralel <img src="${optImgs[2]}"></p>
    <p>D. <img src="${optImgs[3]}"></p>
    <p>Kunci: C</p>
  `;
  const parsedBlock = parseRichHtmlQuestions(blockOptionsHtml);
  assert.equal(parsedBlock.length, 1);
  assert.ok(parsedBlock[0].pertanyaanHtml.includes(stemImg));
  assert.equal(parsedBlock[0].opsi.length, 4);
  assert.ok(parsedBlock[0].opsi[0].includes(optImgs[0]));
  assert.ok(parsedBlock[0].opsi[1].includes(optImgs[1]));
  assert.ok(parsedBlock[0].opsi[2].includes('Paralel') && parsedBlock[0].opsi[2].includes(optImgs[2]));
  assert.ok(parsedBlock[0].opsi[3].includes(optImgs[3]));
  assert.deepEqual(parsedBlock[0].kunciJawaban, ['C']);

  // 2. Layout-table grid options & key-value row options with images
  const tableLayoutHtml = `
    <p>2. Pilih grafik fungsi kuadrat berikut:</p>
    <table>
      <tr><td>A. <img src="${optImgs[0]}"></td><td>B. <img src="${optImgs[1]}"></td></tr>
      <tr><td>C. <img src="${optImgs[2]}"></td><td>D. <img src="${optImgs[3]}"></td></tr>
    </table>
    <p>Kunci: B</p>
  `;
  const parsedTableLayout = parseRichHtmlQuestions(tableLayoutHtml);
  assert.equal(parsedTableLayout.length, 1);
  assert.ok(!parsedTableLayout[0].pertanyaanHtml.includes('<table'));
  assert.equal(parsedTableLayout[0].opsi.length, 4);
  assert.ok(parsedTableLayout[0].opsi[0].includes(optImgs[0]));
  assert.ok(parsedTableLayout[0].opsi[3].includes(optImgs[3]));

  // 3. Structured Word question bank table with images in Pertanyaan & Opsi cells
  const bankTableHtml = `
    <table>
      <tr><th>No</th><th>Pertanyaan</th><th>Opsi A</th><th>Opsi B</th><th>Opsi C</th><th>Opsi D</th><th>Kunci</th></tr>
      <tr>
        <td>1</td>
        <td>Amati bangun <img src="${stemImg}"></td>
        <td><img src="${optImgs[0]}"></td>
        <td><img src="${optImgs[1]}"></td>
        <td><img src="${optImgs[2]}"></td>
        <td><img src="${optImgs[3]}"></td>
        <td>A</td>
      </tr>
    </table>
  `;
  const parsedBankTable = parseRichHtmlQuestions(bankTableHtml);
  assert.equal(parsedBankTable.length, 1);
  assert.ok(parsedBankTable[0].pertanyaanHtml.includes(stemImg));
  assert.equal(parsedBankTable[0].opsi.length, 4);
  assert.ok(parsedBankTable[0].opsi[0].includes(optImgs[0]));
  assert.ok(parsedBankTable[0].opsi[3].includes(optImgs[3]));
  assert.deepEqual(parsedBankTable[0].kunciJawaban, ['A']);
});

