export interface TableSnippetOptions {
  rows: number;
  cols: number;
  withHeader?: boolean;
}

/**
 * Generates clean, responsive semantic HTML table markup for questions and answer choices.
 */
export function buildHtmlTableSnippet(options: TableSnippetOptions): string {
  const rawRows = Number.isFinite(options.rows) ? options.rows : 2;
  const rawCols = Number.isFinite(options.cols) ? options.cols : 2;
  const rows = Math.max(1, Math.min(12, Math.floor(rawRows)));
  const cols = Math.max(1, Math.min(8, Math.floor(rawCols)));
  const withHeader = options.withHeader !== false && rows >= 2;

  const headerCells = Array.from({ length: cols }, (_, cIdx) => `<th>Kolom ${cIdx + 1}</th>`).join('');
  const theadHtml = withHeader ? `<thead><tr>${headerCells}</tr></thead>` : '';
  const bodyRowCount = withHeader ? rows - 1 : rows;

  const bodyRows = Array.from({ length: bodyRowCount }, (_, rIdx) => {
    const rowCells = Array.from(
      { length: cols },
      (__, cIdx) => `<td>Data ${rIdx + 1}.${cIdx + 1}</td>`
    ).join('');
    return `<tr>${rowCells}</tr>`;
  }).join('');

  return `<table>${theadHtml}<tbody>${bodyRows}</tbody></table><p><br></p>`;
}

/**
 * Returns true if an HTML snippet contains visible text OR visual rich media (`<img>`, `<table>`, `<svg>`).
 * Prevents image-only or table-only answer options from being treated as blank.
 */
export function hasRichMediaOrText(html: string | null | undefined): boolean {
  if (!html) return false;
  const raw = String(html);
  if (/<(?:img|table|svg)\b/i.test(raw)) {
    if (/<img\b[^>]*\bsrc\s*=\s*["']?[^"'\s>]+/i.test(raw)) return true;
    if (/<table\b/i.test(raw)) return true;
    if (/<svg\b/i.test(raw)) return true;
  }
  const plain = raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u200B/g, '')
    .trim();
  return plain.length > 0;
}

/**
 * Sanitizes rich HTML authored in question/answer editors so scripts, event handlers,
 * and dangerous URIs are stripped while keeping tables, images, formatting, and RTL intact.
 */
export function sanitizeRichHtmlForStorage(html: string | null | undefined): string {
  if (!html) return '';
  let clean = String(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<\/?(?:iframe|object|embed|form|input|button|textarea|select|meta|link)[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, ' $1="#"')
    .replace(/\s+data-gramm(?:_editor)?=["'][^"']*["']/gi, '')
    .trim();

  if (!hasRichMediaOrText(clean)) {
    return '';
  }
  return clean;
}

/**
 * Converts rich HTML (which may contain tables/images) into readable plain text for search,
 * CSV/Excel exports, and single-line summaries.
 */
export function extractPlainTextFromHtml(html: string | null | undefined): string {
  if (!html) return '';
  const raw = String(html);
  const withPlaceholders = raw
    .replace(/<img\b[^>]*>/gi, ' [Gambar] ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|th|td|h[1-6]|table)>/gi, ' ');
  const stripped = withPlaceholders
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return stripped;
}

/**
 * Wraps plain text or preserves rich HTML safely for rendering inside a rich-content container.
 */
export function formatRichOptionOrAnswerHtml(raw: string | null | undefined): string {
  const sanitized = sanitizeRichHtmlForStorage(raw);
  if (!sanitized) return '';
  if (/<[a-z][\s\S]*>/i.test(sanitized)) {
    return sanitized;
  }
  return sanitized
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, '<br />');
}

export interface CompressRichImageOptions {
  maxDim?: number;
  maxDataUrlLength?: number;
  quality?: number;
}

/**
 * Compresses image data URLs using an offscreen Canvas so embedded question/option images
 * stay crisp while staying well below Firestore's 950 KB document ceiling.
 */
export function compressImageDataUrlBrowser(
  dataUrl: string,
  fallbackMime = 'image/jpeg',
  opts: CompressRichImageOptions = {}
): Promise<{ mimeType: string; data: string; previewUrl: string }> {
  const targetMaxDim = opts.maxDim ?? 1200;
  const targetMaxLength = opts.maxDataUrlLength ?? 220_000;
  const targetQuality = opts.quality ?? 0.78;

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    return Promise.resolve({
      mimeType: match?.[1] || fallbackMime,
      data: match?.[2] || '',
      previewUrl: dataUrl,
    });
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const natW = img.naturalWidth || img.width;
      const natH = img.naturalHeight || img.height;
      if (natW <= targetMaxDim && natH <= targetMaxDim && dataUrl.length <= targetMaxLength) {
        const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        resolve({
          mimeType: match?.[1] || fallbackMime || 'image/jpeg',
          data: match?.[2] || '',
          previewUrl: dataUrl,
        });
        return;
      }

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        resolve({
          mimeType: match?.[1] || fallbackMime || 'image/jpeg',
          data: match?.[2] || '',
          previewUrl: dataUrl,
        });
        return;
      }

      let curMaxDim = targetMaxDim;
      let curQuality = targetQuality;
      let bestUrl = '';

      for (let pass = 0; pass < 3; pass++) {
        const scale = Math.min(1, curMaxDim / Math.max(natW, natH));
        const width = Math.max(1, Math.round(natW * scale));
        const height = Math.max(1, Math.round(natH * scale));
        canvas.width = width;
        canvas.height = height;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        bestUrl = canvas.toDataURL('image/jpeg', curQuality);
        if (bestUrl.length <= targetMaxLength) break;
        curMaxDim = Math.max(540, Math.round(curMaxDim * 0.75));
        curQuality = Math.max(0.45, curQuality - 0.14);
      }

      const base64 = bestUrl.split(',')[1] || '';
      resolve({
        mimeType: 'image/jpeg',
        data: base64,
        previewUrl: bestUrl || dataUrl,
      });
    };
    img.onerror = () => {
      const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      resolve({
        mimeType: match?.[1] || fallbackMime || 'image/png',
        data: match?.[2] || '',
        previewUrl: dataUrl,
      });
    };
    img.src = dataUrl;
  });
}

export async function compressHtmlEmbeddedImagesBrowser(
  html: string,
  opts: CompressRichImageOptions = {}
): Promise<string> {
  if (!html || !html.includes('data:image/')) return html;
  const imgRegex = /(<img[^>]*?\ssrc=["'])(data:image\/[^"']+)(["'][^>]*>)/gi;
  const matches = Array.from(html.matchAll(imgRegex));
  if (matches.length === 0) return html;

  let updated = html;
  for (const m of matches) {
    const dataUri = m[2];
    const threshold = opts.maxDataUrlLength ?? 180_000;
    if (dataUri.length <= threshold) continue;
    try {
      const mimeMatch = dataUri.match(/^data:([^;]+);base64,/);
      const compressed = await compressImageDataUrlBrowser(
        dataUri,
        mimeMatch?.[1] || 'image/jpeg',
        opts
      );
      if (compressed.previewUrl && compressed.previewUrl.length < dataUri.length) {
        updated = updated.split(dataUri).join(compressed.previewUrl);
      }
    } catch {
      // Keep original data URI if canvas fails
    }
  }
  return updated;
}

export function readAndCompressImageFile(
  file: File,
  opts: CompressRichImageOptions = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const rawUrl = String(reader.result || '');
      if (!rawUrl.startsWith('data:image/')) {
        reject(new Error('File yang dipilih bukan gambar yang valid.'));
        return;
      }
      const compressed = await compressImageDataUrlBrowser(
        rawUrl,
        file.type || 'image/jpeg',
        opts
      );
      resolve(compressed.previewUrl);
    };
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.readAsDataURL(file);
  });
}
