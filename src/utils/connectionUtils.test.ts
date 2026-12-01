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
  resetPreferredAiOriginForTesting,
  resolveAiEndpointUrls,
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

test('fetchAiJsonWithRetry fails over immediately on 404 to public backend origins and remembers working origin', async () => {
  resetPreferredAiOriginForTesting();
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'https://cbt-mas-nurul-hijrah.web.app' },
  };

  try {
    const visited: Array<{ url: string; credentials?: RequestCredentials }> = [];
    const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      visited.push({ url: u, credentials: init?.credentials });
      if (u.startsWith('https://cbt-mas-nurul-hijrah.web.app')) {
        return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      }
      return new Response(
        JSON.stringify({ questions: [{ tipe: 'PG', pertanyaanHtml: '<p>2+2?</p>', opsi: ['3', '4'], kunciJawaban: ['B'] }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const first = await fetchAiJsonWithRetry<{ questions: unknown[] }>({
      url: '/api/gemini/parse-questions',
      init: { method: 'POST', body: '{}' },
      extraOrigins: ['https://ais-pre-shared.run.app'],
      maxRetries: 1,
      baseDelayMs: 5,
      fetchImpl: mockFetch,
    });

    assert.equal(first.ok, true);
    assert.equal(visited.length, 2);
    assert.equal(visited[0].url, 'https://cbt-mas-nurul-hijrah.web.app/api/gemini/parse-questions');
    assert.equal(visited[0].credentials, 'same-origin');
    assert.equal(visited[1].url, 'https://ais-pre-shared.run.app/api/gemini/parse-questions');
    assert.equal(visited[1].credentials, 'omit');

    // Subsequent call prioritizes the proven working origin without wasting a 404 round-trip
    const secondVisited: string[] = [];
    const second = await fetchAiJsonWithRetry<{ questions: unknown[] }>({
      url: '/api/gemini/generate-questions',
      init: { method: 'POST', body: '{}' },
      fetchImpl: (async (url: RequestInfo | URL) => {
        secondVisited.push(String(url));
        return new Response(JSON.stringify({ questions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    assert.equal(second.ok, true);
    assert.equal(secondVisited[0], 'https://ais-pre-shared.run.app/api/gemini/generate-questions');

    const urls = resolveAiEndpointUrls('/api/gemini/status', ['https://custom-api.example.com/']);
    assert.equal(urls[0], 'https://ais-pre-shared.run.app/api/gemini/status');
    assert.ok(urls.includes('https://cbt-mas-nurul-hijrah.web.app/api/gemini/status'));
    assert.ok(urls.includes('https://custom-api.example.com/api/gemini/status'));
  } finally {
    resetPreferredAiOriginForTesting();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test('fetchAiJsonWithRetry does not mask later network failure with earlier 404 and supports ?ai_api= query origin', async () => {
  resetPreferredAiOriginForTesting();
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const storageMap = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };
  (globalThis as { window?: unknown }).window = {
    location: {
      origin: 'https://static-host.example.com',
      search: '?ai_api=https%3A%2F%2Fcustom-backend.example.com%2Fpath',
    },
  };

  try {
    const urls = resolveAiEndpointUrls('/api/gemini/parse-questions');
    assert.equal(urls[0], 'https://static-host.example.com/api/gemini/parse-questions');
    assert.ok(urls.includes('https://custom-backend.example.com/api/gemini/parse-questions'));
    assert.equal(storageMap.get('cbt_ai_api_base'), 'https://custom-backend.example.com');

    const failRes = await fetchAiJsonWithRetry({
      url: '/api/gemini/parse-questions',
      init: { method: 'POST', body: '{}' },
      maxRetries: 0,
      baseDelayMs: 5,
      fetchImpl: (async (url: RequestInfo | URL) => {
        if (String(url).startsWith('https://static-host.example.com')) {
          return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
        }
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, 0);
    assert.doesNotMatch(failRes.errorMessage || '', /HTTP 404/);
    assert.match(failRes.errorMessage || '', /Koneksi jaringan/i);
  } finally {
    resetPreferredAiOriginForTesting();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  }
});

test('extractQuestionsWithGemini respects retryOn504: false so adaptive chunk splitting triggers without redundant 504 retries', async () => {
  let calls = 0;
  const result = await extractQuestionsWithGemini(
    {
      content: '<p>1. Soal panjang...</p>',
      mataPelajaran: 'Bahasa Indonesia',
    },
    {
      maxRetries: 2,
      baseDelayMs: 5,
      retryOn504: false,
      fetchImpl: (async () => {
        calls += 1;
        return new Response(
          JSON.stringify({ code: 'TIMEOUT', error: 'Proses AI melebihi batas waktu.' }),
          { status: 504, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    }
  );

  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.status, 504);
  assert.equal(result.wasTimeoutOrNetwork, true);
});

