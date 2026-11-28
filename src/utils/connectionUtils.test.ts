import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ConnectionTimeoutError,
  checkGeminiEndpointStatus,
  computeRetryDelayMs,
  deriveConnectionBannerState,
  detectQuestionSourceFormat,
  extractQuestionsWithGemini,
  fetchAiJsonWithRetry,
  formatAiConnectionError,
  retryLazyImport,
  withTimeout,
} from './connectionUtils';

test('withTimeout resolves fast promises and rejects stalled promises within limit', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 500, 'timeout');
  assert.equal(fast, 'ok');

  await assert.rejects(
    () =>
      withTimeout(
        new Promise((resolve) => setTimeout(() => resolve('late'), 500)),
        60,
        'Koneksi habis'
      ),
    (err: unknown) => err instanceof ConnectionTimeoutError && err.message === 'Koneksi habis'
  );
});

test('computeRetryDelayMs scales exponentially with strict upper bound', () => {
  assert.equal(computeRetryDelayMs(1, 1500, 8000), 1500);
  assert.equal(computeRetryDelayMs(2, 1500, 8000), 3000);
  assert.equal(computeRetryDelayMs(3, 1500, 8000), 6000);
  assert.equal(computeRetryDelayMs(4, 1500, 8000), 8000);
});

test('deriveConnectionBannerState hides banner when connected or fast-connecting and surfaces recovery controls on slow/error states', () => {
  const fastConnecting = deriveConnectionBannerState({
    phase: 'connecting',
    attempt: 0,
    maxAttempts: 3,
    hasConfirmedCloudSync: false,
    slowConnectingElapsed: false,
  });
  assert.equal(fastConnecting.visible, false);

  const slowConnecting = deriveConnectionBannerState({
    phase: 'connecting',
    attempt: 0,
    maxAttempts: 3,
    hasConfirmedCloudSync: false,
    slowConnectingElapsed: true,
  });
  assert.equal(slowConnecting.visible, true);
  assert.equal(slowConnecting.tone, 'info');
  assert.equal(slowConnecting.showRetryButton, true);

  const retrying = deriveConnectionBannerState({
    phase: 'retrying',
    attempt: 2,
    maxAttempts: 3,
    hasConfirmedCloudSync: false,
    slowConnectingElapsed: true,
  });
  assert.equal(retrying.visible, true);
  assert.equal(retrying.tone, 'warning');
  assert.match(retrying.title, /2\/3/);

  const error = deriveConnectionBannerState({
    phase: 'error',
    attempt: 3,
    maxAttempts: 3,
    errorMessage: 'Timeout Firestore',
    hasConfirmedCloudSync: false,
    slowConnectingElapsed: true,
  });
  assert.equal(error.visible, true);
  assert.equal(error.tone, 'error');
  assert.equal(error.detail, 'Timeout Firestore');
  assert.equal(error.showRetryButton, true);

  const connected = deriveConnectionBannerState({
    phase: 'connected',
    attempt: 0,
    maxAttempts: 3,
    hasConfirmedCloudSync: true,
    slowConnectingElapsed: true,
  });
  assert.equal(connected.visible, false);
});

test('retryLazyImport recovers transient dynamic import failure once', async () => {
  let calls = 0;
  const mod = await retryLazyImport(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error('Chunk fetch failed');
      return { loaded: true };
    },
    1,
    10
  );
  assert.equal(calls, 2);
  assert.deepEqual(mod, { loaded: true });
});

test('detectQuestionSourceFormat classifies PDF, DOCX, images, spreadsheets, HTML, RTF, and hybrid payloads', () => {
  const pdf = detectQuestionSourceFormat({
    fileName: 'UTS-Fikih.PDF',
    mimeType: 'application/pdf',
    imageCount: 2,
  });
  assert.equal(pdf.format, 'pdf');
  assert.equal(pdf.recommendedPipeline, 'vision');

  const pdfMimeOnly = detectQuestionSourceFormat({
    fileName: 'upload-blob',
    mimeType: 'application/pdf',
    content: '<p>Teks halaman 1</p>',
    imageCount: 1,
  });
  assert.equal(pdfMimeOnly.format, 'pdf');
  assert.equal(pdfMimeOnly.recommendedPipeline, 'hybrid');

  const docx = detectQuestionSourceFormat({
    fileName: 'Soal-Matematika.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(docx.format, 'docx');
  assert.equal(docx.recommendedPipeline, 'text');

  const img = detectQuestionSourceFormat({
    fileName: 'foto-lks.jpeg',
    mimeType: 'image/jpeg',
    imageCount: 1,
  });
  assert.equal(img.format, 'image');
  assert.equal(img.supportsAiVision, true);

  const excel = detectQuestionSourceFormat({ fileName: 'bank_soal.xlsx' });
  assert.equal(excel.format, 'spreadsheet');

  const rtf = detectQuestionSourceFormat({ content: '{\\rtf1\\ansi 1. Soal RTF}' });
  assert.equal(rtf.format, 'rtf');

  const hybrid = detectQuestionSourceFormat({
    content: '<p>Perhatikan teks berikut</p>',
    imageCount: 1,
  });
  assert.equal(hybrid.format, 'hybrid_text_image');

  assert.equal(detectQuestionSourceFormat({ fileName: 'soal.html', mimeType: 'text/html' }).format, 'html');
  assert.equal(detectQuestionSourceFormat({ fileName: 'soal.json' }).format, 'json');
  assert.equal(detectQuestionSourceFormat({ fileName: 'soal.md' }).format, 'markdown');
});

test('fetchAiJsonWithRetry & extractQuestionsWithGemini recover from HTML proxy fallback and send format metadata', async () => {
  let calls = 0;
  let capturedBody: Record<string, unknown> = {};
  let capturedCredentials: RequestCredentials | undefined;

  const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    capturedCredentials = init?.credentials;
    if (typeof init?.body === 'string') {
      capturedBody = JSON.parse(init.body) as Record<string, unknown>;
    }
    if (calls === 1) {
      return new Response('<!doctype html><html><body>SPA Fallback</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    return new Response(
      JSON.stringify({
        questions: [{ tipe: 'PG', pertanyaanHtml: '<p>1+1?</p>', opsi: ['1', '2'], kunciJawaban: ['B'] }],
        modelUsed: 'gemini-3.1-flash-lite',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const result = await extractQuestionsWithGemini(
    {
      content: '',
      images: [{ mimeType: 'image/jpeg', data: 'AAAA' }],
      mataPelajaran: 'Matematika',
      fileName: 'scan-ujian.pdf',
      mimeType: 'application/pdf',
    },
    {
      maxRetries: 2,
      baseDelayMs: 5,
      fetchImpl: mockFetch,
    }
  );

  assert.equal(calls, 2);
  assert.equal(capturedCredentials, 'same-origin');
  assert.equal(capturedBody.sourceFormat, 'pdf');
  assert.equal(result.ok, true);
  assert.equal(result.data?.questions?.length, 1);

  const htmlFailure = await fetchAiJsonWithRetry({
    url: '/api/gemini/parse-questions',
    init: { method: 'POST', body: '{}' },
    maxRetries: 0,
    fetchImpl: (async () =>
      new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      })) as typeof fetch,
  });
  assert.equal(htmlFailure.ok, false);
  assert.equal(htmlFailure.wasHtmlFallback, true);
  assert.match(htmlFailure.errorMessage || '', /HTML|502/);

  const timeoutMsg = formatAiConnectionError(new ConnectionTimeoutError('timeout'));
  assert.match(timeoutMsg, /batas waktu/i);
});

test('checkGeminiEndpointStatus parses live status response cleanly', async () => {
  const status = await checkGeminiEndpointStatus(
    (async () =>
      new Response(
        JSON.stringify({ configured: true, liteReady: true, hydrogenReady: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch
  );
  assert.deepEqual(status, {
    reachable: true,
    configured: true,
    liteReady: true,
    hydrogenReady: true,
    statusCode: 200,
  });
});
