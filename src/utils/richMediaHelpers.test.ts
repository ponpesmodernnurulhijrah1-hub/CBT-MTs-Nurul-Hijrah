import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHtmlTableSnippet,
  extractPlainTextFromHtml,
  formatRichOptionOrAnswerHtml,
  hasRichMediaOrText,
  sanitizeRichHtmlForStorage,
} from './richMediaHelpers';

test('buildHtmlTableSnippet generates valid bounded rows/cols with optional header', () => {
  const withHeader = buildHtmlTableSnippet({ rows: 3, cols: 4, withHeader: true });
  assert.ok(withHeader.includes('<thead><tr><th>Kolom 1</th>'));
  assert.ok(withHeader.includes('<th>Kolom 4</th>'));
  assert.equal((withHeader.match(/<tr>/g) || []).length, 3);
  assert.ok(withHeader.endsWith('<p><br></p>'));

  const bodyOnly = buildHtmlTableSnippet({ rows: 2, cols: 2, withHeader: false });
  assert.equal(bodyOnly.includes('<thead>'), false);
  assert.equal((bodyOnly.match(/<tr>/g) || []).length, 2);

  // Clamps out-of-range inputs safely
  const clamped = buildHtmlTableSnippet({ rows: 99, cols: 0, withHeader: true });
  assert.equal((clamped.match(/<tr>/g) || []).length, 12);
  assert.equal((clamped.match(/<th>/g) || []).length, 1);
});

test('hasRichMediaOrText treats image-only and table-only HTML as non-empty and rejects blank tags', () => {
  assert.equal(hasRichMediaOrText('<p><br></p>'), false);
  assert.equal(hasRichMediaOrText('<div> &nbsp; </div>'), false);
  assert.equal(hasRichMediaOrText(''), false);

  assert.equal(hasRichMediaOrText('<img src="data:image/png;base64,AAA=" alt="grafik" />'), true);
  assert.equal(hasRichMediaOrText('<table><tbody><tr><td>A</td></tr></tbody></table>'), true);
  assert.equal(hasRichMediaOrText('<p>Jawaban benar</p>'), true);
});

test('sanitizeRichHtmlForStorage strips scripts/handlers while preserving tables, images, and RTL', () => {
  const dirty =
    '<p dir="rtl" onclick="alert(1)">مرحبا</p><script>evil()</script><table><tr><td><img src="data:image/png;base64,ABC" onerror="hack()"></td></tr></table>';
  const clean = sanitizeRichHtmlForStorage(dirty);
  assert.equal(clean.includes('<script'), false);
  assert.equal(clean.includes('onclick'), false);
  assert.equal(clean.includes('onerror'), false);
  assert.ok(clean.includes('dir="rtl"'));
  assert.ok(clean.includes('<table>'));
  assert.ok(clean.includes('<img src="data:image/png;base64,ABC"'));

  assert.equal(sanitizeRichHtmlForStorage('<p><br></p>'), '');
});

test('extractPlainTextFromHtml and formatRichOptionOrAnswerHtml format rich and plain strings safely', () => {
  const imgOnly = '<p><img src="data:image/png;base64,AAA=" /></p>';
  assert.equal(extractPlainTextFromHtml(imgOnly), '[Gambar]');

  const tbl = '<table><tr><th>Nama</th><th>Nilai</th></tr><tr><td>Ali</td><td>90</td></tr></table>';
  assert.equal(extractPlainTextFromHtml(tbl), 'Nama Nilai Ali 90');

  assert.equal(formatRichOptionOrAnswerHtml('A < B & C'), 'A &lt; B &amp; C');
  assert.ok(formatRichOptionOrAnswerHtml(tbl).includes('<table>'));
});
