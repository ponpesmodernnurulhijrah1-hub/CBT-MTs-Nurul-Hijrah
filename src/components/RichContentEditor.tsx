import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Bold,
  Italic,
  Underline,
  Table as TableIcon,
  Image as ImageIcon,
  Loader2,
  Plus,
  Minus,
  Superscript,
  Subscript,
  AlignRight,
} from 'lucide-react';
import {
  buildHtmlTableSnippet,
  compressHtmlEmbeddedImagesBrowser,
  readAndCompressImageFile,
} from '../utils/richMediaHelpers';

export interface RichContentEditorProps {
  id?: string;
  label?: string;
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  variant?: 'question' | 'compact';
  minHeightClass?: string;
  maxHeightClass?: string;
  ariaLabel?: string;
  testId?: string;
  imageMaxDim?: number;
  imageMaxDataUrlLength?: number;
  showFormattingControls?: boolean;
  onPasteImageNotify?: () => void;
}

function getClosestElement(node: Node | null, selector: string): HTMLElement | null {
  let cur: Node | null = node;
  while (cur) {
    if (cur.nodeType === Node.ELEMENT_NODE && (cur as HTMLElement).matches(selector)) {
      return cur as HTMLElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

export const RichContentEditor: React.FC<RichContentEditorProps> = ({
  id,
  label,
  value,
  onChange,
  placeholder = 'Ketik teks, sisipkan tabel, atau tempel/unggah gambar...',
  variant = 'question',
  minHeightClass,
  maxHeightClass,
  ariaLabel,
  testId,
  imageMaxDim,
  imageMaxDataUrlLength,
  showFormattingControls,
  onPasteImageNotify,
}) => {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const lastAppliedValueRef = useRef<string>(value);
  const savedRangeRef = useRef<Range | null>(null);
  const fileInputId = useId();

  const [showTablePicker, setShowTablePicker] = useState(false);
  const [tableRows, setTableRows] = useState(variant === 'compact' ? 2 : 3);
  const [tableCols, setTableCols] = useState(2);
  const [tableWithHeader, setTableWithHeader] = useState(true);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [cursorInTable, setCursorInTable] = useState(false);

  const isCompact = variant === 'compact';
  const resolvedFormatting = showFormattingControls ?? !isCompact;
  const maxDim = imageMaxDim ?? (isCompact ? 760 : 1200);
  const maxLen = imageMaxDataUrlLength ?? (isCompact ? 120_000 : 220_000);

  // Sync external value changes without clobbering active typing cursor
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    if (value !== lastAppliedValueRef.current || el.innerHTML !== value) {
      // Only overwrite DOM if value came from outside or DOM wasn't initialized yet
      if (document.activeElement !== el || value !== lastAppliedValueRef.current) {
        el.innerHTML = value || '';
        lastAppliedValueRef.current = value;
      }
    }
  }, [value]);

  const emitDomValue = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const html = el.innerHTML;
    lastAppliedValueRef.current = html;
    onChange(html);
  }, [onChange]);

  const captureSelection = useCallback(() => {
    const el = editorRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (el.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange();
      setCursorInTable(Boolean(getClosestElement(range.startContainer, 'table')));
    } else {
      setCursorInTable(false);
    }
  }, []);

  const insertHtmlAtCursor = useCallback(
    (htmlFragment: string) => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();

      const sel = window.getSelection();
      if (savedRangeRef.current && sel && el.contains(savedRangeRef.current.commonAncestorContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRangeRef.current);
      }

      try {
        if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const temp = document.createElement('div');
          temp.innerHTML = htmlFragment;
          const frag = document.createDocumentFragment();
          let lastInserted: Node | null = null;
          while (temp.firstChild) {
            lastInserted = temp.firstChild;
            frag.appendChild(lastInserted);
          }
          range.insertNode(frag);
          if (lastInserted) {
            const afterRange = document.createRange();
            afterRange.setStartAfter(lastInserted);
            afterRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(afterRange);
            savedRangeRef.current = afterRange.cloneRange();
          }
          emitDomValue();
          captureSelection();
          return;
        }
      } catch {
        // Fallback to clean append below
      }

      el.insertAdjacentHTML('beforeend', htmlFragment);
      emitDomValue();
      captureSelection();
    },
    [captureSelection, emitDomValue]
  );

  const handleInsertTable = () => {
    const snippet = buildHtmlTableSnippet({
      rows: tableRows,
      cols: tableCols,
      withHeader: tableWithHeader,
    });
    insertHtmlAtCursor(snippet);
    setShowTablePicker(false);
  };

  const handleAddTableRow = () => {
    const el = editorRef.current;
    const cell = getClosestElement(savedRangeRef.current?.startContainer ?? null, 'td, th');
    const table = cell ? getClosestElement(cell, 'table') : el?.querySelector('table');
    if (!table) return;
    const tbody = table.querySelector('tbody') || table;
    const firstRow = table.querySelector('tr');
    const colCount = firstRow ? firstRow.children.length : 2;
    const tr = document.createElement('tr');
    for (let i = 0; i < colCount; i++) {
      const td = document.createElement('td');
      td.textContent = `Data`;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
    emitDomValue();
  };

  const handleRemoveTableRow = () => {
    const cell = getClosestElement(savedRangeRef.current?.startContainer ?? null, 'td, th');
    const row = cell ? getClosestElement(cell, 'tr') : null;
    const table = row ? getClosestElement(row, 'table') : null;
    if (!row || !table) return;
    const allRows = table.querySelectorAll('tr');
    if (allRows.length <= 1) {
      table.remove();
      setCursorInTable(false);
    } else {
      row.remove();
    }
    emitDomValue();
  };

  const handleAddTableCol = () => {
    const el = editorRef.current;
    const cell = getClosestElement(savedRangeRef.current?.startContainer ?? null, 'td, th');
    const table = cell ? getClosestElement(cell, 'table') : el?.querySelector('table');
    if (!table) return;
    const rows = Array.from(table.querySelectorAll('tr'));
    rows.forEach((tr, idx) => {
      const isHeader = Boolean(tr.closest('thead')) || (idx === 0 && Boolean(tr.querySelector('th')));
      const nextCell = document.createElement(isHeader ? 'th' : 'td');
      nextCell.textContent = isHeader ? `Kolom ${tr.children.length + 1}` : 'Data';
      tr.appendChild(nextCell);
    });
    emitDomValue();
  };

  const handleRemoveTableCol = () => {
    const cell = getClosestElement(savedRangeRef.current?.startContainer ?? null, 'td, th');
    const row = cell ? getClosestElement(cell, 'tr') : null;
    const table = row ? getClosestElement(row, 'table') : null;
    if (!cell || !row || !table) return;
    const colIdx = Array.from(row.children).indexOf(cell);
    if (colIdx < 0) return;
    if (row.children.length <= 1) {
      table.remove();
      setCursorInTable(false);
    } else {
      table.querySelectorAll('tr').forEach((tr) => {
        const target = tr.children[colIdx];
        if (target) target.remove();
      });
    }
    emitDomValue();
  };

  const handleImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImageError(null);
    setUploadingImage(true);
    try {
      const compressedUrl = await readAndCompressImageFile(file, {
        maxDim,
        maxDataUrlLength: maxLen,
        quality: 0.78,
      });
      const safeAlt = file.name.replace(/["<>]/g, '').slice(0, 60) || 'Gambar';
      insertHtmlAtCursor(`<p><img src="${compressedUrl}" alt="${safeAlt}" /></p>`);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : 'Gagal menyisipkan gambar.');
    } finally {
      setUploadingImage(false);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter((item) => item.type.startsWith('image/'));

    if (imageItems.length > 0) {
      e.preventDefault();
      setImageError(null);
      setUploadingImage(true);
      try {
        for (const item of imageItems) {
          const blob = item.getAsFile();
          if (!blob) continue;
          const compressedUrl = await readAndCompressImageFile(blob, {
            maxDim,
            maxDataUrlLength: maxLen,
            quality: 0.78,
          });
          insertHtmlAtCursor(`<p><img src="${compressedUrl}" alt="Gambar tempelan" /></p>`);
        }
        onPasteImageNotify?.();
      } catch {
        setImageError('Gagal menempelkan gambar dari clipboard.');
      } finally {
        setUploadingImage(false);
      }
      return;
    }

    // Also compress any base64 images pasted inside Word/Docs HTML asynchronously after paste completes
    const pastedHtml = e.clipboardData?.getData('text/html') || '';
    if (pastedHtml.includes('data:image/')) {
      window.setTimeout(() => {
        const el = editorRef.current;
        if (!el) return;
        void compressHtmlEmbeddedImagesBrowser(el.innerHTML, {
          maxDim,
          maxDataUrlLength: maxLen,
          quality: 0.78,
        }).then((compressedHtml) => {
          if (editorRef.current && compressedHtml !== editorRef.current.innerHTML) {
            editorRef.current.innerHTML = compressedHtml;
            emitDomValue();
          }
        });
      }, 60);
    }
  };

  const applyFormatCommand = (command: string) => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    if (savedRangeRef.current) {
      const sel = window.getSelection();
      if (sel && el.contains(savedRangeRef.current.commonAncestorContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRangeRef.current);
      }
    }
    try {
      document.execCommand(command, false);
      emitDomValue();
      captureSelection();
    } catch {
      // Ignore unsupported execCommand in non-standard browsers
    }
  };

  const toggleRtlBlock = () => {
    const el = editorRef.current;
    if (!el) return;
    const isRtl = el.getAttribute('dir') === 'rtl';
    if (isRtl) {
      el.removeAttribute('dir');
    } else {
      el.setAttribute('dir', 'rtl');
    }
    el.focus();
  };

  return (
    <div className="relative space-y-1.5" data-testid={testId ? `${testId}-wrapper` : undefined}>
      {label && (
        <label
          htmlFor={id}
          className="block text-xs font-semibold text-slate-700"
        >
          {label}
        </label>
      )}
      {/* Compact or Full Rich Media Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {resolvedFormatting && (
            <div className="inline-flex items-center gap-0.5 rounded-xl border border-white/65 bg-white/55 p-0.5">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormatCommand('bold')}
                title="Tebal (Bold)"
                aria-label="Tebal"
                className="btn-press rounded-lg px-2 py-1 text-slate-700 hover:bg-white/85"
              >
                <Bold className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormatCommand('italic')}
                title="Miring (Italic)"
                aria-label="Miring"
                className="btn-press rounded-lg px-2 py-1 text-slate-700 hover:bg-white/85"
              >
                <Italic className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormatCommand('underline')}
                title="Garis Bawah"
                aria-label="Garis Bawah"
                className="btn-press rounded-lg px-2 py-1 text-slate-700 hover:bg-white/85"
              >
                <Underline className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormatCommand('superscript')}
                title="Pangkat (Superscript)"
                aria-label="Pangkat"
                className="btn-press rounded-lg px-2 py-1 text-slate-700 hover:bg-white/85"
              >
                <Superscript className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormatCommand('subscript')}
                title="Indeks Bawah (Subscript)"
                aria-label="Subscript"
                className="btn-press rounded-lg px-2 py-1 text-slate-700 hover:bg-white/85"
              >
                <Subscript className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={toggleRtlBlock}
                title="Arah Teks Kanan-ke-Kiri (Arab / RTL)"
                aria-label="Arah RTL"
                className="btn-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-white/85"
              >
                <AlignRight className="h-3.5 w-3.5" />
                <span>RTL</span>
              </button>
            </div>
          )}

          {cursorInTable && (
            <div className="inline-flex items-center gap-1 rounded-xl border border-emerald-300/70 bg-emerald-50/80 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-900">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleAddTableRow}
                aria-label="Tambah baris tabel"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:bg-white/80"
                title="Tambah Baris Tabel"
              >
                <Plus className="h-3 w-3" />
                <span>Baris</span>
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleAddTableCol}
                aria-label="Tambah kolom tabel"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:bg-white/80"
                title="Tambah Kolom Tabel"
              >
                <Plus className="h-3 w-3" />
                <span>Kolom</span>
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleRemoveTableRow}
                aria-label="Hapus baris tabel"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-red-700 hover:bg-red-100/70"
                title="Hapus Baris Aktif"
              >
                <Minus className="h-3 w-3" />
                <span>Baris</span>
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleRemoveTableCol}
                aria-label="Hapus kolom tabel"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-red-700 hover:bg-red-100/70"
                title="Hapus Kolom Aktif"
              >
                <Minus className="h-3 w-3" />
                <span>Kolom</span>
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowTablePicker((prev) => !prev)}
            data-testid={testId ? `${testId}-table-btn` : undefined}
            className={`btn-press inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              showTablePicker
                ? 'border-emerald-500 bg-emerald-600 text-white'
                : 'border-white/65 bg-white/65 text-slate-700 hover:bg-white/90'
            }`}
          >
            <TableIcon className="h-3.5 w-3.5" />
            <span>{isCompact ? 'Tabel' : 'Sisipkan Tabel'}</span>
          </button>

          <label
            htmlFor={fileInputId}
            data-testid={testId ? `${testId}-image-label` : undefined}
            className="btn-press inline-flex cursor-pointer items-center gap-1 rounded-xl border border-white/65 bg-white/65 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-white/90"
          >
            {uploadingImage ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-700" />
            ) : (
              <ImageIcon className="h-3.5 w-3.5" />
            )}
            <span>{uploadingImage ? 'Memproses...' : isCompact ? 'Gambar' : 'Sisipkan Gambar'}</span>
          </label>
          <input
            id={fileInputId}
            data-testid={testId ? `${testId}-image-input` : undefined}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={handleImageFileChange}
          />
        </div>
      </div>

      {/* Inline Custom Table Dimension Picker Popover */}
      {showTablePicker && (
        <div
          data-testid={testId ? `${testId}-table-popover` : undefined}
          className="glass-subtle rounded-2xl border border-emerald-300/70 bg-white/90 p-3 shadow-md flex flex-wrap items-end gap-3 text-xs"
        >
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Jumlah Baris
            </label>
            <input
              type="number"
              min={1}
              max={12}
              value={tableRows}
              onChange={(e) => {
                const n = Number(e.target.value);
                setTableRows(Number.isFinite(n) ? Math.max(1, Math.min(12, n)) : 2);
              }}
              aria-label="Jumlah Baris Tabel"
              className="glass-input w-20 rounded-xl px-2.5 py-1 text-xs font-mono-tabular text-slate-900"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Jumlah Kolom
            </label>
            <input
              type="number"
              min={1}
              max={8}
              value={tableCols}
              onChange={(e) => {
                const n = Number(e.target.value);
                setTableCols(Number.isFinite(n) ? Math.max(1, Math.min(8, n)) : 2);
              }}
              aria-label="Jumlah Kolom Tabel"
              className="glass-input w-20 rounded-xl px-2.5 py-1 text-xs font-mono-tabular text-slate-900"
            />
          </div>
          <label className="inline-flex items-center gap-1.5 py-1 text-[11px] font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={tableWithHeader}
              onChange={(e) => setTableWithHeader(e.target.checked)}
              className="h-3.5 w-3.5 accent-emerald-700"
            />
            <span>Baris Judul</span>
          </label>
          <div className="flex items-center gap-1.5 ml-auto">
            <button
              type="button"
              onClick={() => setShowTablePicker(false)}
              className="btn-press rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
            >
              Batal
            </button>
            <button
              type="button"
              onClick={handleInsertTable}
              data-testid={testId ? `${testId}-table-confirm-btn` : undefined}
              className="btn-press rounded-xl bg-emerald-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-800"
            >
              Sisipkan Tabel ({tableRows}&times;{tableCols})
            </button>
          </div>
        </div>
      )}

      {/* Rich ContentEditable Surface */}
      <div
        id={id}
        ref={editorRef}
        contentEditable
        dir="auto"
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel || label}
        data-testid={testId}
        data-placeholder={placeholder}
        onInput={emitDomValue}
        onKeyUp={captureSelection}
        onMouseUp={captureSelection}
        onBlur={captureSelection}
        onPaste={handlePaste}
        className={`rich-question-content ${
          isCompact ? 'rich-option-content text-sm' : 'text-sm'
        } glass-input w-full rounded-xl p-2.5 sm:p-3 text-slate-900 overflow-x-auto ${
          minHeightClass ?? (isCompact ? 'min-h-[52px]' : 'min-h-[140px]')
        } ${
          maxHeightClass ? `${maxHeightClass} overflow-y-auto` : isCompact ? 'max-h-[240px] overflow-y-auto' : ''
        }`}
      />

      {imageError && (
        <p className="text-[11px] font-medium text-red-600">{imageError}</p>
      )}
    </div>
  );
};
