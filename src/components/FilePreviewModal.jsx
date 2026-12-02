import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { useStorage } from '../context/StorageContext';
import { formatBytes } from '../utils/planQuotas';
import {
  getDocumentKind,
  loadPdfJs,
  parseDocxBlob,
  parseLegacyWordBlob,
  parseSpreadsheetBlob,
  parsePptxBlob,
  parseZipArchiveBlob,
  inspectBinaryBlob
} from '../utils/documentParser';

const MediaEditorModal = lazy(() => import('./MediaEditorModal').then(m => ({ default: m.MediaEditorModal })));
const DocumentEditorModal = lazy(() => import('./DocumentEditorModal').then(m => ({ default: m.DocumentEditorModal })));

import {
  X,
  Download,
  Share2,
  Maximize2,
  Minimize2,
  Sliders,
  RotateCw,
  Sun,
  Contrast,
  RefreshCw,
  Pencil,
  ExternalLink,
  RotateCcw,
  FileText,
  Table,
  Loader2,
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Presentation,
  Archive,
  Folder,
  FolderOutput,
  File,
  ShieldCheck
} from 'lucide-react';

/**
 * Universal HiDPI Canvas PDF Viewer powered by pdfjs-dist (works seamlessly on Desktop & Mobile!)
 */
export function PdfCanvasViewer({ blob, fileName, objectUrl, onOpenTab, onDownload }) {
  const [pdfDoc, setPdfDoc] = useState(null);
  const [numPages, setNumPages] = useState(0);
  const [visibleLimit, setVisibleLimit] = useState(20);
  const [zoom, setZoom] = useState(1.15);
  const [loading, setLoading] = useState(true);
  const [pdfError, setPdfError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc = null;

    if (!(blob instanceof Blob)) {
      setPdfDoc(null);
      setNumPages(0);
      setLoading(false);
      return;
    }

    setLoading(true);
    setPdfError(false);
    setVisibleLimit(20);

    (async () => {
      try {
        const pdfjsLib = await loadPdfJs();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (cancelled) return;
        const task = pdfjsLib.getDocument({ data: bytes });
        loadedDoc = await task.promise;
        if (cancelled) {
          loadedDoc.destroy().catch(() => {});
          return;
        }
        setPdfDoc(loadedDoc);
        setNumPages(loadedDoc.numPages || 1);
      } catch {
        if (!cancelled) setPdfError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (loadedDoc && typeof loadedDoc.destroy === 'function') {
        loadedDoc.destroy().catch(() => {});
      }
    };
  }, [blob]);

  if (loading) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', width: '100%', height: '100%', color: 'var(--text-muted)' }}>
        <Loader2 size={28} className="spin" color="var(--accent-primary)" />
        <span style={{ fontSize: '0.82rem' }}>Rendering PDF pages...</span>
      </div>
    );
  }

  if (pdfError || !pdfDoc) {
    if (objectUrl) {
      return (
        <iframe
          src={objectUrl}
          title={fileName}
          style={{ width: '100%', height: '100%', border: 'none', background: '#ffffff' }}
        />
      );
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px', padding: '32px', textAlign: 'center', color: 'var(--text-muted)' }}>
        <FileText size={36} color="#ef4444" />
        <div style={{ fontSize: '0.88rem', color: 'var(--text-primary)', fontWeight: 600 }}>Unable to render PDF inline</div>
        {onDownload && (
          <button className="btn btn-primary" onClick={onDownload} style={{ fontSize: '0.8rem' }}>
            <Download size={14} /> Download PDF
          </button>
        )}
      </div>
    );
  }

  const pagesToRender = Math.min(numPages, visibleLimit);

  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: '#14151a' }}>
      {/* PDF Toolbar */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '8px 14px',
        background: 'var(--bg-surface)',
        borderBottom: '1px solid var(--border-subtle)',
        flexWrap: 'wrap',
        flexShrink: 0
      }}>
        <span style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
          {numPages} page{numPages !== 1 ? 's' : ''}
        </span>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setZoom(z => Math.max(0.6, +(z - 0.15).toFixed(2)))}
            title="Zoom Out"
            style={{ height: '28px', width: '28px', padding: 0, borderRadius: '6px' }}
          >
            <ZoomOut size={13} />
          </button>
          <span style={{ fontSize: '0.74rem', fontWeight: 600, minWidth: '44px', textAlign: 'center', color: 'var(--text-primary)' }}>
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setZoom(z => Math.min(2.2, +(z + 0.15).toFixed(2)))}
            title="Zoom In"
            style={{ height: '28px', width: '28px', padding: 0, borderRadius: '6px' }}
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setZoom(1.15)}
            style={{ height: '28px', padding: '0 8px', fontSize: '0.72rem', borderRadius: '6px' }}
          >
            Reset
          </button>
          {objectUrl && onOpenTab && (
            <button
              type="button"
              className="btn btn-secondary desktop-only"
              onClick={onOpenTab}
              style={{ height: '28px', padding: '0 9px', fontSize: '0.72rem', borderRadius: '6px', gap: '4px' }}
            >
              <ExternalLink size={12} /> Native View
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Rendered Pages */}
      <div style={{
        flex: 1,
        overflow: 'auto',
        padding: '18px 12px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: '14px'
      }}>
        {Array.from({ length: pagesToRender }, (_, i) => i + 1).map(pageNo => (
          <PdfPageCanvas key={pageNo} pdfDoc={pdfDoc} pageNumber={pageNo} zoom={zoom} />
        ))}

        {numPages > pagesToRender && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setVisibleLimit(l => l + 20)}
            style={{ fontSize: '0.78rem', padding: '8px 18px', borderRadius: '7px' }}
          >
            Load More Pages ({numPages - pagesToRender} remaining)
          </button>
        )}
      </div>
    </div>
  );
}

function PdfPageCanvas({ pdfDoc, pageNumber, zoom }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let renderTask = null;

    (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const containerMax = typeof window !== 'undefined' ? Math.min(window.innerWidth - 36, 900) : 820;
        const baseViewport = page.getViewport({ scale: 1 });
        const fitScale = baseViewport.width > 0 ? Math.min(zoom, (containerMax / baseViewport.width) * zoom) : zoom;
        const cssViewport = page.getViewport({ scale: Math.max(0.5, fitScale) });
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const renderViewport = page.getViewport({ scale: Math.max(0.5, fitScale) * dpr });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${Math.floor(cssViewport.width)}px`;
        canvas.style.height = `${Math.floor(cssViewport.height)}px`;

        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        renderTask = page.render({ canvasContext: ctx, viewport: renderViewport });
        await renderTask.promise;
      } catch {
        // Cancelled or partial render — ignore cleanly
      }
    })();

    return () => {
      cancelled = true;
      if (renderTask && typeof renderTask.cancel === 'function') {
        try { renderTask.cancel(); } catch {}
      }
    };
  }, [pdfDoc, pageNumber, zoom]);

  return (
    <div style={{
      background: '#ffffff',
      borderRadius: '6px',
      boxShadow: '0 8px 28px rgba(0,0,0,0.45)',
      overflow: 'hidden',
      position: 'relative',
      flexShrink: 0
    }}>
      <canvas ref={canvasRef} style={{ display: 'block' }} />
      <div style={{
        position: 'absolute',
        bottom: '8px',
        right: '10px',
        background: 'rgba(9, 9, 11, 0.72)',
        color: '#ffffff',
        fontSize: '0.66rem',
        fontWeight: 600,
        padding: '2px 7px',
        borderRadius: '4px'
      }}>
        Page {pageNumber}
      </div>
    </div>
  );
}

export function FilePreviewModal() {
  const {
    activePreview,
    setActivePreview,
    setActiveShare,
    setActiveCategory,
    downloadFile,
    ensureFileBlob,
    restoreFromTrash,
    unzipFile,
    displayedFiles
  } = useStorage();

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMediaEditorOpen, setIsMediaEditorOpen] = useState(false);
  const [isDocEditorOpen, setIsDocEditorOpen] = useState(false);
  const [touchStartX, setTouchStartX] = useState(null);

  const currentIndex = Array.isArray(displayedFiles) && activePreview
    ? displayedFiles.findIndex(f => f.id === activePreview.id)
    : -1;
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && Array.isArray(displayedFiles) && currentIndex < displayedFiles.length - 1;

  const handlePrev = () => {
    if (hasPrev) setActivePreview(displayedFiles[currentIndex - 1]);
  };

  const handleNext = () => {
    if (hasNext) setActivePreview(displayedFiles[currentIndex + 1]);
  };

  // Image Filter Controls
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [rotation, setRotation] = useState(0);
  const [showFilterBar, setShowFilterBar] = useState(false);

  const [previewBlob, setPreviewBlob] = useState(null);
  const [objectUrl, setObjectUrl] = useState(null);
  const [textContent, setTextContent] = useState('');
  const [docHtml, setDocHtml] = useState('');
  const [sheets, setSheets] = useState([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [pptxSlides, setPptxSlides] = useState([]);
  const [activeSlideIdx, setActiveSlideIdx] = useState(0);
  const [zipInfo, setZipInfo] = useState(null);
  const [binaryInfo, setBinaryInfo] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const activePreviewRef = useRef(activePreview);
  activePreviewRef.current = activePreview;

  useEffect(() => {
    let cancelled = false;
    let currentUrl = null;
    const targetFile = activePreviewRef.current;

    if (!targetFile) {
      setPreviewBlob(null);
      setObjectUrl(null);
      setTextContent('');
      setDocHtml('');
      setSheets([]);
      setActiveSheetIdx(0);
      setPptxSlides([]);
      setActiveSlideIdx(0);
      setZipInfo(null);
      setBinaryInfo(null);
      setBrightness(100);
      setContrast(100);
      setRotation(0);
      setShowFilterBar(false);
      setLoadingPreview(false);
      return;
    }

    const loadPreviewData = async () => {
      setLoadingPreview(true);
      setPreviewBlob(null);
      setObjectUrl(null);
      setDocHtml('');
      setSheets([]);
      setActiveSheetIdx(0);
      setPptxSlides([]);
      setActiveSlideIdx(0);
      setZipInfo(null);
      setBinaryInfo(null);
      setTextContent('');

      let blob = targetFile.blob;
      if (!(blob instanceof Blob) && typeof ensureFileBlob === 'function') {
        blob = await ensureFileBlob(targetFile);
      }

      if (cancelled) return;

      const kind = getDocumentKind(targetFile);
      const ext = (targetFile.name?.split('.').pop() || '').toLowerCase();

      if (blob instanceof Blob) {
        const effectiveBlob =
          kind === 'pdf' && blob.type !== 'application/pdf'
            ? new Blob([blob], { type: 'application/pdf' })
            : blob;

        currentUrl = URL.createObjectURL(effectiveBlob);
        setPreviewBlob(effectiveBlob);
        setObjectUrl(currentUrl);

        if (kind === 'docx') {
          const parsed = await parseDocxBlob(blob);
          if (!cancelled) {
            setDocHtml(parsed.html);
            setTextContent(parsed.text);
          }
        } else if (kind === 'legacy-word') {
          const parsed = await parseLegacyWordBlob(blob, ext);
          if (!cancelled) {
            setDocHtml(parsed.html);
            setTextContent(parsed.text);
          }
        } else if (kind === 'xlsx' || kind === 'csv') {
          const parsed = await parseSpreadsheetBlob(blob, ext);
          if (!cancelled) {
            const parsedSheets = Array.isArray(parsed.sheets) && parsed.sheets.length > 0
              ? parsed.sheets
              : [{ name: 'Sheet 1', rows: parsed.rows || [] }];
            setSheets(parsedSheets);
            setActiveSheetIdx(0);
            setTextContent(parsed.csvText || '');
          }
        } else if (kind === 'pptx') {
          const parsed = await parsePptxBlob(blob, ext);
          if (!cancelled) {
            setPptxSlides(parsed.slides || []);
            setActiveSlideIdx(0);
            setTextContent(parsed.text || '');
          }
        } else if (kind === 'archive') {
          const parsed = await parseZipArchiveBlob(blob);
          if (!cancelled) {
            setZipInfo(parsed);
          }
        } else if (kind === 'binary' || (kind === 'other' && !['image', 'video', 'audio'].includes(targetFile.category))) {
          const inspected = await inspectBinaryBlob(blob, targetFile.name);
          if (!cancelled) {
            setBinaryInfo(inspected);
          }
        } else if (['markdown', 'html', 'json', 'code', 'text'].includes(kind)) {
          try {
            const txt = await blob.slice(0, 2 * 1024 * 1024).text();
            if (!cancelled) setTextContent(txt);
          } catch {}
        }
      } else if (typeof targetFile.content === 'string') {
        setTextContent(targetFile.content);
      }

      if (!cancelled) setLoadingPreview(false);
    };

    loadPreviewData();

    return () => {
      cancelled = true;
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [activePreview?.id, ensureFileBlob]);

  // Keyboard Navigation (ArrowLeft / ArrowRight / Escape)
  useEffect(() => {
    if (!activePreview || isMediaEditorOpen || isDocEditorOpen) return;
    const onKeyDown = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'ArrowLeft' && hasPrev) {
        e.preventDefault();
        setActivePreview(displayedFiles[currentIndex - 1]);
      } else if (e.key === 'ArrowRight' && hasNext) {
        e.preventDefault();
        setActivePreview(displayedFiles[currentIndex + 1]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setActivePreview(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePreview, isMediaEditorOpen, isDocEditorOpen, hasPrev, hasNext, currentIndex, displayedFiles, setActivePreview]);

  if (!activePreview) return null;

  const kind = getDocumentKind(activePreview);
  const isMedia = activePreview.category === 'image' || activePreview.category === 'video' || activePreview.category === 'audio';
  const isPdf = !isMedia && kind === 'pdf';
  const isWord = !isMedia && (kind === 'docx' || kind === 'legacy-word');
  const isSheet = !isMedia && (kind === 'xlsx' || kind === 'csv');
  const isPptx = !isMedia && kind === 'pptx';
  const isArchive = !isMedia && kind === 'archive';
  const isBinaryOrOther = !isMedia && (kind === 'binary' || kind === 'other');
  const isMarkdown = !isMedia && kind === 'markdown';
  const isHtml = !isMedia && kind === 'html';
  const isEditableDoc = !isMedia && ['pdf', 'docx', 'legacy-word', 'xlsx', 'csv', 'markdown', 'html', 'json', 'code', 'text'].includes(kind);
  const isEditableMedia = activePreview.category === 'image' || activePreview.category === 'video';
  const isMediaLightbox = activePreview.category === 'image' || activePreview.category === 'video';

  const currentSheetRows = sheets[activeSheetIdx]?.rows || [];
  const currentSlide = pptxSlides[activeSlideIdx] || null;

  const handleDownload = () => {
    if (downloadFile) {
      downloadFile(activePreview);
    } else if (objectUrl) {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = activePreview.name;
      a.click();
    }
  };

  const handleOpenInNewTab = () => {
    if (objectUrl) {
      window.open(objectUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const handleOpenConverterPage = () => {
    setActivePreview(null);
    setActiveCategory('converter');
  };

  const handleOpenEdit = () => {
    if (isEditableMedia) {
      setIsMediaEditorOpen(true);
    } else {
      setIsDocEditorOpen(true);
    }
  };

  const handleRestore = async () => {
    if (restoreFromTrash) {
      await restoreFromTrash(activePreview.id, false);
      setActivePreview(prev => (prev ? { ...prev, inTrash: false } : null));
    }
  };

  return (
    <div
      className="modal-overlay"
      style={{
        padding: isFullscreen ? '0' : '20px',
        background: 'rgba(0, 0, 0, 0.78)',
        backdropFilter: 'blur(8px)',
        zIndex: 2000
      }}
      onClick={() => setActivePreview(null)}
    >
      <div
        className="preview-modal-shell"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: isFullscreen ? '100vw' : '94vw',
          maxWidth: isFullscreen ? '100vw' : '1220px',
          height: isFullscreen ? '100vh' : '90vh',
          background: 'var(--bg-modal)',
          borderRadius: isFullscreen ? '0' : '10px',
          border: isFullscreen ? 'none' : '1px solid var(--border-subtle)',
          boxShadow: '0 25px 60px rgba(0, 0, 0, 0.55)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden'
        }}
      >
        {/* Top Control Bar */}
        <div
          className="preview-modal-header"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 16px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-surface)',
            flexShrink: 0,
            gap: '12px',
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: '1 1 200px' }}>
            {/* Compact Header Prev/Next Buttons for Documents (never overlap content!) */}
            {!isMediaLightbox && (hasPrev || hasNext) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '2px', flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  disabled={!hasPrev}
                  onClick={handlePrev}
                  title="Previous File"
                  style={{ height: '26px', width: '26px', padding: 0, opacity: hasPrev ? 1 : 0.35 }}
                >
                  <ChevronLeft size={15} />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  disabled={!hasNext}
                  onClick={handleNext}
                  title="Next File"
                  style={{ height: '26px', width: '26px', padding: 0, opacity: hasNext ? 1 : 0.35 }}
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            )}

            <span style={{
              fontSize: '0.68rem',
              fontWeight: 700,
              textTransform: 'uppercase',
              color: isPdf ? '#ef4444' : isWord ? '#3b82f6' : isSheet ? '#10b981' : isPptx ? '#f97316' : 'var(--accent-primary)',
              background: 'var(--bg-input)',
              padding: '2px 7px',
              borderRadius: '4px',
              border: '1px solid var(--border-subtle)',
              flexShrink: 0
            }}>
              {isMedia ? activePreview.category.toUpperCase() : kind.toUpperCase()}
            </span>
            <h3 style={{
              fontSize: '0.88rem',
              fontWeight: 600,
              color: 'var(--text-primary)',
              margin: 0,
              textOverflow: 'ellipsis',
              overflow: 'hidden',
              whiteSpace: 'nowrap'
            }}>
              {activePreview.name}
            </h3>
            {currentIndex >= 0 && Array.isArray(displayedFiles) && displayedFiles.length > 1 && (
              <span style={{
                fontSize: '0.68rem',
                fontWeight: 600,
                padding: '2px 7px',
                borderRadius: '999px',
                background: 'var(--bg-input)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-muted)',
                fontVariantNumeric: 'tabular-nums',
                flexShrink: 0
              }}>
                {currentIndex + 1} / {displayedFiles.length}
              </span>
            )}
            {activePreview.inTrash && (
              <span style={{
                fontSize: '0.66rem',
                fontWeight: 600,
                padding: '2px 7px',
                borderRadius: '4px',
                background: 'rgba(244, 63, 94, 0.14)',
                color: 'var(--accent-rose)',
                border: '1px solid rgba(244, 63, 94, 0.3)',
                flexShrink: 0
              }}>
                In Trash
              </span>
            )}
          </div>

          <div className="preview-modal-actions" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
            {activePreview.inTrash && (
              <button
                className="btn btn-secondary"
                onClick={handleRestore}
                title="Restore file from Trash"
                style={{ fontSize: '0.76rem', padding: '4px 10px', gap: '5px', height: '30px', borderRadius: '6px', color: 'var(--accent-emerald)' }}
              >
                <RotateCcw size={12} />
                <span>Restore</span>
              </button>
            )}

            {objectUrl && (isPdf || activePreview.category === 'image') && (
              <button
                className="btn btn-ghost"
                onClick={handleOpenInNewTab}
                title="Open in new browser tab"
                style={{ fontSize: '0.76rem', padding: '4px 9px', gap: '5px', height: '30px', borderRadius: '6px' }}
              >
                <ExternalLink size={13} />
                <span className="desktop-only">Open Tab</span>
              </button>
            )}

            <button
              className="btn btn-ghost btn-icon"
              onClick={handleOpenConverterPage}
              title="Convert format"
              style={{ padding: '6px', height: '30px', width: '30px' }}
            >
              <RefreshCw size={14} color="var(--text-secondary)" />
            </button>

            {isMediaLightbox && (
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setShowFilterBar(prev => !prev)}
                title="Adjust visual filters"
                style={{ padding: '6px', height: '30px', width: '30px', background: showFilterBar ? 'var(--bg-surface-hover)' : 'transparent' }}
              >
                <Sliders size={14} color="var(--text-secondary)" />
              </button>
            )}

            {(isEditableMedia || isEditableDoc) && (
              <button
                className="btn btn-primary"
                onClick={handleOpenEdit}
                title="Open Editor Tools"
                style={{ fontSize: '0.78rem', padding: '4px 12px', gap: '5px', height: '30px', borderRadius: '6px' }}
              >
                <Pencil size={12} />
                <span>
                  {activePreview.category === 'video'
                    ? 'Edit Video'
                    : activePreview.category === 'image'
                    ? 'Edit Image'
                    : isPdf
                    ? 'Edit PDF'
                    : isWord
                    ? 'Edit Word Doc'
                    : isSheet
                    ? 'Edit Sheet'
                    : 'Edit'}
                </span>
              </button>
            )}

            <button
              className="btn btn-ghost btn-icon"
              onClick={handleDownload}
              title="Download"
              style={{ padding: '6px', height: '30px', width: '30px' }}
            >
              <Download size={14} color="var(--text-secondary)" />
            </button>

            {!activePreview.inTrash && (
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setActiveShare(activePreview)}
                title="Share Link"
                style={{ padding: '6px', height: '30px', width: '30px' }}
              >
                <Share2 size={14} color="var(--text-secondary)" />
              </button>
            )}

            <button
              className="btn btn-ghost btn-icon"
              onClick={() => setIsFullscreen(prev => !prev)}
              title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              style={{ padding: '6px', height: '30px', width: '30px' }}
            >
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>

            <div style={{ width: '1px', height: '16px', background: 'var(--border-subtle)', margin: '0 2px' }} />

            <button
              className="btn btn-ghost btn-icon"
              onClick={() => setActivePreview(null)}
              style={{ padding: '6px', height: '30px', width: '30px' }}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Filter Adjustment Bar */}
        {showFilterBar && isMediaLightbox && (
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '20px',
            padding: '8px 16px',
            background: 'var(--bg-input)',
            borderBottom: '1px solid var(--border-subtle)',
            fontSize: '0.76rem',
            color: 'var(--text-secondary)',
            flexWrap: 'wrap'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Sun size={13} />
              <span>Brightness</span>
              <input type="range" min="50" max="150" value={brightness} onChange={(e) => setBrightness(e.target.value)} style={{ width: '90px' }} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Contrast size={13} />
              <span>Contrast</span>
              <input type="range" min="50" max="150" value={contrast} onChange={(e) => setContrast(e.target.value)} style={{ width: '90px' }} />
            </div>
            <button
              className="btn btn-ghost"
              onClick={() => setRotation(r => (r + 90) % 360)}
              style={{ fontSize: '0.75rem', padding: '4px 8px', gap: '5px' }}
            >
              <RotateCw size={12} />
              <span>Rotate</span>
            </button>
          </div>
        )}

        {/* Main Canvas */}
        <div
          onTouchStart={(e) => setTouchStartX(e.touches[0]?.clientX ?? null)}
          onTouchEnd={(e) => {
            if (touchStartX === null) return;
            const endX = e.changedTouches[0]?.clientX ?? touchStartX;
            const diff = touchStartX - endX;
            if (Math.abs(diff) > 60) {
              if (diff > 0 && hasNext) handleNext();
              else if (diff < 0 && hasPrev) handlePrev();
            }
            setTouchStartX(null);
          }}
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: (isMediaLightbox || isPdf) ? '0' : '16px',
            background: isMediaLightbox ? '#090a0f' : 'var(--bg-secondary)',
            overflow: 'auto',
            minHeight: 0,
            position: 'relative'
          }}
        >
          {/* Floating Arrows strictly for full-bleed Image/Video Lightboxes */}
          {isMediaLightbox && hasPrev && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); handlePrev(); }}
              title="Previous File (Left Arrow)"
              style={{
                position: 'absolute',
                left: '14px',
                top: '50%',
                transform: 'translateY(-50%)',
                zIndex: 30,
                width: '38px',
                height: '38px',
                borderRadius: '8px',
                background: 'rgba(13, 15, 18, 0.78)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                boxShadow: '0 6px 18px rgba(0,0,0,0.45)'
              }}
            >
              <ChevronLeft size={18} />
            </button>
          )}

          {isMediaLightbox && hasNext && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); handleNext(); }}
              title="Next File (Right Arrow)"
              style={{
                position: 'absolute',
                right: '14px',
                top: '50%',
                transform: 'translateY(-50%)',
                zIndex: 30,
                width: '38px',
                height: '38px',
                borderRadius: '8px',
                background: 'rgba(13, 15, 18, 0.78)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                boxShadow: '0 6px 18px rgba(0,0,0,0.45)'
              }}
            >
              <ChevronRight size={18} />
            </button>
          )}

          {loadingPreview ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px', color: 'var(--text-muted)' }}>
              <Loader2 size={28} className="spin" color="var(--accent-primary)" />
              <span style={{ fontSize: '0.82rem' }}>Fetching cloud preview...</span>
            </div>
          ) : activePreview.category === 'image' && objectUrl ? (
            <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
              <img
                src={objectUrl}
                alt={activePreview.name}
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  filter: `brightness(${brightness}%) contrast(${contrast}%)`,
                  transform: `rotate(${rotation}deg)`,
                  transition: 'transform 0.2s ease',
                  display: 'block',
                  border: 'none'
                }}
              />
            </div>
          ) : activePreview.category === 'video' && objectUrl ? (
            <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', background: '#090a0f' }}>
              <video
                src={objectUrl}
                controls
                autoPlay
                playsInline
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  filter: `brightness(${brightness}%) contrast(${contrast}%)`,
                  transform: `rotate(${rotation}deg)`,
                  transition: 'transform 0.2s ease',
                  display: 'block',
                  border: 'none',
                  outline: 'none'
                }}
              />
            </div>
          ) : activePreview.category === 'audio' && objectUrl ? (
            <div style={{ textAlign: 'center', padding: '30px' }}>
              <audio src={objectUrl} controls autoPlay style={{ width: '320px', maxWidth: '100%' }} />
            </div>
          ) : isPdf && (previewBlob || objectUrl) ? (
            <PdfCanvasViewer
              blob={previewBlob}
              fileName={activePreview.name}
              objectUrl={objectUrl}
              onOpenTab={handleOpenInNewTab}
              onDownload={handleDownload}
            />
          ) : isWord ? (
            /* Word Document (.docx / .doc / .rtf / .odt) Formatted Paper Sheet View */
            <div style={{
              width: '100%',
              height: '100%',
              overflowY: 'auto',
              display: 'flex',
              justifyContent: 'center',
              padding: '12px'
            }}>
              <div style={{
                width: '100%',
                maxWidth: '820px',
                minHeight: '100%',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                borderRadius: '8px',
                padding: '32px 38px',
                color: 'var(--text-primary)',
                boxShadow: '0 8px 24px rgba(0, 0, 0, 0.25)',
                height: 'fit-content'
              }}>
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingBottom: '14px',
                  marginBottom: '20px',
                  borderBottom: '1px solid var(--border-subtle)',
                  flexWrap: 'wrap',
                  gap: '8px'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <FileText size={16} color="#3b82f6" />
                    <span style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                      Word Document View
                    </span>
                  </div>
                  <button
                    className="btn btn-secondary"
                    onClick={handleOpenEdit}
                    style={{ fontSize: '0.74rem', padding: '4px 10px', borderRadius: '6px', gap: '5px' }}
                  >
                    <Pencil size={12} />
                    <span>Open in Word Editor</span>
                  </button>
                </div>
                <div
                  style={{ fontSize: '0.94rem', lineHeight: 1.7 }}
                  dangerouslySetInnerHTML={{
                    __html: docHtml || `<p style="color:var(--text-muted)">Empty or cloud-pending document. Click "Open in Word Editor" to write content.</p>`
                  }}
                />
              </div>
            </div>
          ) : isSheet ? (
            /* Multi-Sheet Spreadsheet (.xlsx / .xls / .ods / .csv / .tsv) Interactive Table Grid */
            <div style={{
              width: '100%',
              height: '100%',
              overflow: 'hidden',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              display: 'flex',
              flexDirection: 'column'
            }}>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '10px 14px',
                borderBottom: '1px solid var(--border-subtle)',
                background: 'var(--bg-input)',
                flexWrap: 'wrap',
                gap: '8px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                  <Table size={14} color="#10b981" />
                  <span>Spreadsheet Grid ({currentSheetRows.length} rows)</span>
                </div>
                <button
                  className="btn btn-secondary"
                  onClick={handleOpenEdit}
                  style={{ fontSize: '0.74rem', padding: '4px 10px', borderRadius: '6px', gap: '5px' }}
                >
                  <Pencil size={12} />
                  <span>Edit Cells</span>
                </button>
              </div>

              {/* Multi-Sheet Switcher Tabs */}
              {sheets.length > 1 && (
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '6px 12px',
                  borderBottom: '1px solid var(--border-subtle)',
                  background: 'var(--bg-secondary)',
                  overflowX: 'auto'
                }}>
                  {sheets.map((sh, sIdx) => (
                    <button
                      key={sIdx}
                      type="button"
                      onClick={() => setActiveSheetIdx(sIdx)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: '5px',
                        fontSize: '0.73rem',
                        fontWeight: activeSheetIdx === sIdx ? 600 : 500,
                        border: activeSheetIdx === sIdx ? '1px solid var(--border-strong)' : '1px solid var(--border-subtle)',
                        background: activeSheetIdx === sIdx ? 'var(--bg-surface-hover)' : 'transparent',
                        color: activeSheetIdx === sIdx ? 'var(--text-primary)' : 'var(--text-muted)',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {sh.name}
                    </button>
                  ))}
                </div>
              )}

              <div style={{ flex: 1, overflow: 'auto' }}>
                {currentSheetRows.length > 0 ? (
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                    <thead>
                      <tr style={{ background: 'var(--bg-secondary)', position: 'sticky', top: 0 }}>
                        <th style={{ padding: '8px 10px', border: '1px solid var(--border-subtle)', color: 'var(--text-muted)', width: '42px', textAlign: 'center' }}>#</th>
                        {currentSheetRows[0].map((col, cIdx) => (
                          <th key={cIdx} style={{ padding: '8px 12px', border: '1px solid var(--border-subtle)', textAlign: 'left', color: 'var(--text-primary)', fontWeight: 600 }}>
                            {col || `Column ${cIdx + 1}`}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {currentSheetRows.slice(1).map((row, rIdx) => (
                        <tr key={rIdx}>
                          <td style={{ padding: '6px 10px', border: '1px solid var(--border-subtle)', color: 'var(--text-muted)', textAlign: 'center', background: 'var(--bg-input)' }}>
                            {rIdx + 1}
                          </td>
                          {currentSheetRows[0].map((_, cIdx) => (
                            <td key={cIdx} style={{ padding: '6px 12px', border: '1px solid var(--border-subtle)', color: 'var(--text-secondary)' }}>
                              {row[cIdx] ?? ''}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div style={{ padding: '24px', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
                    No rows found. Click &ldquo;Edit Sheet&rdquo; to add rows and columns.
                  </div>
                )}
              </div>
            </div>
          ) : isPptx ? (
            /* PowerPoint Slide Deck (.pptx / .odp / .ppt) Viewer */
            <div style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              overflow: 'hidden'
            }}>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '10px 14px',
                background: 'var(--bg-input)',
                borderBottom: '1px solid var(--border-subtle)'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                  <Presentation size={15} color="#f97316" />
                  <span>Presentation Deck ({pptxSlides.length} slide{pptxSlides.length !== 1 ? 's' : ''})</span>
                </div>
                {pptxSlides.length > 1 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={activeSlideIdx <= 0}
                      onClick={() => setActiveSlideIdx(i => Math.max(0, i - 1))}
                      style={{ height: '28px', padding: '0 8px', fontSize: '0.74rem' }}
                    >
                      <ChevronLeft size={13} /> Prev
                    </button>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-primary)', fontWeight: 600 }}>
                      {activeSlideIdx + 1} / {pptxSlides.length}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={activeSlideIdx >= pptxSlides.length - 1}
                      onClick={() => setActiveSlideIdx(i => Math.min(pptxSlides.length - 1, i + 1))}
                      style={{ height: '28px', padding: '0 8px', fontSize: '0.74rem' }}
                    >
                      Next <ChevronRight size={13} />
                    </button>
                  </div>
                )}
              </div>

              <div style={{ flex: 1, overflow: 'auto', padding: '20px', display: 'flex', justifyContent: 'center', alignItems: 'flex-start' }}>
                {currentSlide ? (
                  <div style={{
                    width: '100%',
                    maxWidth: '820px',
                    minHeight: '420px',
                    background: 'var(--bg-secondary)',
                    border: '1px solid var(--border-strong)',
                    borderRadius: '10px',
                    padding: '32px 36px',
                    boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)'
                  }}>
                    <div style={{ fontSize: '0.68rem', fontWeight: 700, color: '#f97316', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '10px' }}>
                      Slide {currentSlide.number}
                    </div>
                    <h2 style={{ fontSize: '1.35rem', fontWeight: 700, color: 'var(--text-primary)', margin: '0 0 18px 0', lineHeight: 1.3 }}>
                      {currentSlide.title}
                    </h2>
                    {currentSlide.bullets?.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '18px' }}>
                        {currentSlide.bullets.map((b, bIdx) => (
                          <div key={bIdx} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '0.94rem', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                            <span style={{ color: '#f97316', fontWeight: 700 }}>&bull;</span>
                            <span>{b}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {currentSlide.tables?.map((tbl, tIdx) => (
                      <div key={tIdx} style={{ overflowX: 'auto', marginTop: '14px' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                          <tbody>
                            {tbl.map((r, rIdx) => (
                              <tr key={rIdx}>
                                {r.map((cell, cIdx) => (
                                  <td key={cIdx} style={{ padding: '7px 10px', border: '1px solid var(--border-subtle)', color: 'var(--text-primary)' }}>
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                    {currentSlide.images?.length > 0 && (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginTop: '16px' }}>
                        {currentSlide.images.map((src, imIdx) => (
                          <img key={imIdx} src={src} alt={`Slide ${currentSlide.number} graphic`} style={{ width: '100%', maxHeight: '240px', objectFit: 'contain', borderRadius: '6px', background: 'var(--bg-input)' }} />
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                    Could not extract slides from this presentation. Use Download above to open locally.
                  </div>
                )}
              </div>
            </div>
          ) : isArchive ? (
            /* ZIP Archive Contents Inspector */
            <div style={{
              width: '100%',
              height: '100%',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden'
            }}>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '12px 16px',
                background: 'var(--bg-input)',
                borderBottom: '1px solid var(--border-subtle)',
                flexWrap: 'wrap',
                gap: '10px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  <Archive size={16} color="#eab308" />
                  <span>
                    {zipInfo
                      ? `${zipInfo.fileCount} file(s), ${zipInfo.folderCount} folder(s) • ${formatBytes(zipInfo.totalUncompressedBytes)} uncompressed${zipInfo.isEncrypted ? ` • 🔒 Password Protected (${zipInfo.encryptedCount})` : ''}`
                      : 'Archive Package'}
                  </span>
                </div>
                {unzipFile && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={async () => {
                      await unzipFile(activePreview);
                      setActivePreview(null);
                    }}
                    style={{ fontSize: '0.76rem', padding: '5px 12px', borderRadius: '6px', gap: '6px' }}
                  >
                    <FolderOutput size={13} />
                    <span>Extract All to Vault</span>
                  </button>
                )}
              </div>

              <div style={{ flex: 1, overflow: 'auto', padding: '12px' }}>
                {zipInfo && zipInfo.entries.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    {zipInfo.entries.slice(0, 250).map((entry, idx) => (
                      <div
                        key={idx}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          padding: '7px 10px',
                          borderRadius: '6px',
                          background: 'var(--bg-secondary)',
                          border: '1px solid var(--border-subtle)',
                          fontSize: '0.78rem'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                          {entry.dir ? <Folder size={14} color="var(--accent-primary)" /> : <File size={14} color="var(--text-muted)" />}
                          <span style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {entry.path}
                          </span>
                        </div>
                        {!entry.dir && (
                          <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem', flexShrink: 0 }}>
                            {formatBytes(entry.uncompressedSize)}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
                    No archive entries could be listed. Click Download to save locally.
                  </div>
                )}
              </div>
            </div>
          ) : isBinaryOrOther ? (
            /* Binary / Non-Text File Inspector Card */
            <div style={{
              maxWidth: '480px',
              width: '100%',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '10px',
              padding: '28px 24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              textAlign: 'center'
            }}>
              <div style={{
                width: '48px',
                height: '48px',
                borderRadius: '10px',
                background: 'var(--bg-input)',
                border: '1px solid var(--border-strong)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                margin: '0 auto',
                color: 'var(--accent-primary)'
              }}>
                <ShieldCheck size={22} />
              </div>
              <div>
                <h4 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, color: 'var(--text-primary)', wordBreak: 'break-word' }}>
                  {activePreview.name}
                </h4>
                <p style={{ margin: '6px 0 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {binaryInfo?.detectedFormat || 'Binary Package'} &bull; Inline browser text rendering is disabled for binary executables/compressed formats.
                </p>
              </div>

              <div style={{
                background: 'var(--bg-input)',
                border: '1px solid var(--border-subtle)',
                borderRadius: '8px',
                padding: '12px 14px',
                textAlign: 'left',
                fontSize: '0.75rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                color: 'var(--text-secondary)'
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-muted)' }}>Size</span>
                  <strong style={{ color: 'var(--text-primary)' }}>{formatBytes(activePreview.size || 0)}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-muted)' }}>Detected Format</span>
                  <strong style={{ color: 'var(--text-primary)' }}>{binaryInfo?.detectedFormat || activePreview.type || 'Binary'}</strong>
                </div>
                {binaryInfo?.signatureHex && (
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--text-muted)' }}>Magic Header</span>
                    <code style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{binaryInfo.signatureHex}</code>
                  </div>
                )}
                {activePreview.sha256 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                    <span style={{ color: 'var(--text-muted)' }}>SHA-256</span>
                    <code style={{ fontFamily: 'monospace', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {activePreview.sha256.slice(0, 18)}...
                    </code>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
                <button type="button" className="btn btn-primary" onClick={handleDownload} style={{ flex: 1, justifyContent: 'center' }}>
                  <Download size={14} /> Download File
                </button>
                {!activePreview.inTrash && (
                  <button type="button" className="btn btn-secondary" onClick={() => setActiveShare(activePreview)}>
                    <Share2 size={14} /> Share
                  </button>
                )}
              </div>
            </div>
          ) : isHtml ? (
            <div style={{
              width: '100%',
              height: '100%',
              background: '#ffffff',
              borderRadius: '8px',
              overflow: 'hidden',
              border: '1px solid var(--border-subtle)'
            }}>
              <iframe
                title={activePreview.name}
                srcDoc={textContent}
                sandbox="allow-scripts"
                style={{ width: '100%', height: '100%', border: 'none' }}
              />
            </div>
          ) : isMarkdown ? (
            <div style={{
              width: '100%',
              height: '100%',
              overflowY: 'auto',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              padding: '28px 36px',
              color: 'var(--text-primary)',
              lineHeight: 1.7
            }}>
              <div style={{ maxWidth: '760px', margin: '0 auto' }}>
                {(textContent || '').split('\n').map((line, idx) => {
                  if (line.startsWith('# ')) return <h1 key={idx} style={{ fontSize: '1.5rem', fontWeight: 700, margin: '14px 0 8px 0' }}>{line.slice(2)}</h1>;
                  if (line.startsWith('## ')) return <h2 key={idx} style={{ fontSize: '1.22rem', fontWeight: 600, margin: '12px 0 6px 0' }}>{line.slice(3)}</h2>;
                  if (line.startsWith('### ')) return <h3 key={idx} style={{ fontSize: '1.05rem', fontWeight: 600, margin: '10px 0 4px 0' }}>{line.slice(4)}</h3>;
                  if (line.startsWith('- ') || line.startsWith('* ')) return <div key={idx} style={{ marginLeft: '14px', marginBottom: '4px' }}>&bull; {line.slice(2)}</div>;
                  if (!line.trim()) return <div key={idx} style={{ height: '10px' }} />;
                  return <p key={idx} style={{ margin: '0 0 8px 0' }}>{line}</p>;
                })}
              </div>
            </div>
          ) : (
            <pre style={{
              width: '100%',
              height: '100%',
              padding: '18px',
              background: 'var(--bg-surface)',
              color: 'var(--text-primary)',
              fontFamily: 'var(--font-mono, monospace)',
              fontSize: '0.84rem',
              lineHeight: '1.6',
              overflow: 'auto',
              borderRadius: '7px',
              border: '1px solid var(--border-subtle)',
              margin: 0,
              whiteSpace: 'pre-wrap'
            }}>
              {textContent || (objectUrl ? '(Empty text file)' : 'Cloud binary payload unavailable for this record. Try syncing or re-uploading.')}
            </pre>
          )}
        </div>

        {/* Lazy Loaded Studio Editors */}
        <Suspense fallback={null}>
          {isMediaEditorOpen && (
            <MediaEditorModal
              file={activePreview}
              isOpen={isMediaEditorOpen}
              onClose={() => setIsMediaEditorOpen(false)}
            />
          )}

          {isDocEditorOpen && (
            <DocumentEditorModal
              file={activePreview}
              isOpen={isDocEditorOpen}
              onClose={() => setIsDocEditorOpen(false)}
            />
          )}
        </Suspense>
      </div>
    </div>
  );
}
