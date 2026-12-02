import React, { useState, useMemo, useEffect } from 'react';
import JSZip from 'jszip';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { useStorage } from '../context/StorageContext';
import { saveConvertedBlob, getConvertedBlob, getAllConvertedBlobs, deleteConvertedBlob } from '../services/dbService';
import { getFileColorStyle } from '../utils/fileTypeStyles';
import {
  parseDocxBlob,
  parseLegacyWordBlob,
  parseSpreadsheetBlob,
  parsePptxBlob,
  extractPdfDetails
} from '../utils/documentParser';
import {
  RefreshCw,
  Upload,
  HardDrive,
  Download,
  Trash2,
  Search,
  FileText,
  Check,
  X,
  Eye,
  SlidersHorizontal,
  CheckCircle2,
  FileType,
  Layers,
  ArrowUp,
  ArrowDown,
  Plus,
  Loader2,
  GripVertical
} from 'lucide-react';

// ── Persist converted session history across refreshes ────────────────────────
const LS_KEY = 'converter_session_history';
function loadSession() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return [];
    return JSON.parse(raw).map(i => ({ ...i, fileObj: null }));
  } catch {
    return [];
  }
}

function saveSession(items) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(items.map(i => ({ ...i, fileObj: null }))));
  } catch {
    // quota exceeded — ignore
  }
}

// ── Target Formats Definition (with distinct per-type color tokens) ─────────────
const FORMATS = [
  { key: 'pdf',  label: 'PDF Document',    ext: '.pdf',  category: 'document', color: '#ef4444', bg: 'rgba(239, 68, 68, 0.14)',  border: 'rgba(239, 68, 68, 0.42)',  desc: 'Standard Portable Document with real pagination' },
  { key: 'docx', label: 'Word Document',   ext: '.docx', category: 'document', color: '#3b82f6', bg: 'rgba(59, 130, 246, 0.14)', border: 'rgba(59, 130, 246, 0.42)', desc: 'Valid Microsoft Word OpenXML (.docx) package' },
  { key: 'html', label: 'HTML Web Page',   ext: '.html', category: 'document', color: '#f97316', bg: 'rgba(249, 115, 22, 0.14)', border: 'rgba(249, 115, 22, 0.42)', desc: 'Clean semantic web page with styling' },
  { key: 'md',   label: 'Markdown',        ext: '.md',   category: 'document', color: '#8b5cf6', bg: 'rgba(139, 92, 246, 0.14)', border: 'rgba(139, 92, 246, 0.42)', desc: 'Lightweight formatted markdown file' },
  { key: 'txt',  label: 'Plain Text',      ext: '.txt',  category: 'document', color: '#0ea5e9', bg: 'rgba(14, 165, 233, 0.14)', border: 'rgba(14, 165, 233, 0.42)', desc: 'Unformatted UTF-8 raw text' },
  { key: 'png',  label: 'PNG Image',       ext: '.png',  category: 'image',    color: '#10b981', bg: 'rgba(16, 185, 129, 0.14)', border: 'rgba(16, 185, 129, 0.42)', desc: 'Lossless transparent raster image' },
  { key: 'jpeg', label: 'JPEG Image',      ext: '.jpg',  category: 'image',    color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.14)', border: 'rgba(245, 158, 11, 0.42)', desc: 'Compressed photo format with custom quality' },
  { key: 'webp', label: 'WebP Image',      ext: '.webp', category: 'image',    color: '#06b6d4', bg: 'rgba(6, 182, 212, 0.14)',  border: 'rgba(6, 182, 212, 0.42)',  desc: 'Modern web image with optimal compression' },
  { key: 'json', label: 'JSON Data',       ext: '.json', category: 'data',     color: '#ec4899', bg: 'rgba(236, 72, 153, 0.14)', border: 'rgba(236, 72, 153, 0.42)', desc: 'Structured JSON array with indentation' },
  { key: 'csv',  label: 'CSV Spreadsheet', ext: '.csv',  category: 'data',     color: '#14b8a6', bg: 'rgba(20, 184, 166, 0.14)', border: 'rgba(20, 184, 166, 0.42)', desc: 'Comma-separated spreadsheet table' }
];

const MIME_MAP = {
  pdf:  'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  html: 'text/html',
  txt:  'text/plain',
  md:   'text/markdown',
  json: 'application/json',
  csv:  'text/csv',
  png:  'image/png',
  jpeg: 'image/jpeg',
  jpg:  'image/jpeg',
  webp: 'image/webp'
};

function formatSize(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

// ── REAL CONVERSION FUNCTIONS ──────────────────────────────────────────────────

// 1. Image → PDF via PDFDocument (Embeds real PNG/JPEG into real PDF page)
async function convertImageToPdf(blob, baseName, options = {}) {
  const pdfDoc = await PDFDocument.create();
  let img;

  if (blob.type === 'image/png') {
    const pngBytes = await blob.arrayBuffer();
    img = await pdfDoc.embedPng(pngBytes);
  } else {
    // Render to canvas to produce standard JPEG bytes
    const canvas = document.createElement('canvas');
    const imageObj = new Image();
    const url = URL.createObjectURL(blob);
    await new Promise((resolve, reject) => {
      imageObj.onload = resolve;
      imageObj.onerror = reject;
      imageObj.src = url;
    });
    canvas.width = imageObj.naturalWidth;
    canvas.height = imageObj.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(imageObj, 0, 0);
    URL.revokeObjectURL(url);
    const jpegBlob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', options.quality ? options.quality / 100 : 0.92));
    const jpgBytes = await jpegBlob.arrayBuffer();
    img = await pdfDoc.embedJpg(jpgBytes);
  }

  const orientation = options.orientation || 'portrait';
  const isA4 = options.pageSize !== 'letter';
  let pageWidth = orientation === 'landscape' ? (isA4 ? 841.89 : 792) : (isA4 ? 595.28 : 612);
  let pageHeight = orientation === 'landscape' ? (isA4 ? 595.28 : 612) : (isA4 ? 841.89 : 792);

  if (options.pageSize === 'fit') {
    pageWidth = img.width;
    pageHeight = img.height;
  }

  const page = pdfDoc.addPage([pageWidth, pageHeight]);
  const margin = options.pageSize === 'fit' ? 0 : 36;
  const availW = pageWidth - margin * 2;
  const availH = pageHeight - margin * 2;
  const scale = Math.min(availW / img.width, availH / img.height, 1);
  const drawW = img.width * scale;
  const drawH = img.height * scale;
  const posX = (pageWidth - drawW) / 2;
  const posY = (pageHeight - drawH) / 2;

  page.drawImage(img, { x: posX, y: posY, width: drawW, height: drawH });
  const pdfBytes = await pdfDoc.save();
  return new Blob([pdfBytes], { type: 'application/pdf' });
}

// 2. Text / Markdown / Code / JSON → Real Multi-page PDF
async function convertTextToPdf(baseName, text, options = {}) {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const monoFont = await pdfDoc.embedFont(StandardFonts.Courier);

  const orientation = options.orientation || 'portrait';
  const isA4 = options.pageSize !== 'letter';
  const pageWidth = orientation === 'landscape' ? (isA4 ? 841.89 : 792) : (isA4 ? 595.28 : 612);
  const pageHeight = orientation === 'landscape' ? (isA4 ? 595.28 : 612) : (isA4 ? 841.89 : 792);

  const margin = 48;
  const fontSize = 10;
  const lineHeight = 14;
  const maxLineChars = Math.floor((pageWidth - margin * 2) / 6);

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;
  let pageNum = 1;

  const sanitizePdfText = (s = '') => String(s).replace(/[^\x20-\x7E\n\r\t]/g, ' ');
  const safeBaseName = sanitizePdfText(baseName).trim() || 'Document';

  const drawHeader = () => {
    if (options.includeHeader !== false) {
      page.drawText(safeBaseName, { x: margin, y: pageHeight - 30, size: 9, font: boldFont, color: rgb(0.35, 0.35, 0.45) });
      page.drawLine({
        start: { x: margin, y: pageHeight - 34 },
        end: { x: pageWidth - margin, y: pageHeight - 34 },
        thickness: 0.5,
        color: rgb(0.8, 0.8, 0.85)
      });
    }
  };

  const drawFooter = () => {
    page.drawText(`Page ${pageNum}`, { x: pageWidth / 2 - 16, y: 24, size: 8, font, color: rgb(0.5, 0.5, 0.5) });
  };

  drawHeader();

  // Title Header on Page 1
  page.drawText(safeBaseName, { x: margin, y, size: 16, font: boldFont, color: rgb(0.1, 0.1, 0.15) });
  y -= 26;

  const rawLines = sanitizePdfText(text || '').split(/\r?\n/);
  for (const rawLine of rawLines) {
    const words = rawLine.split(' ');
    let currentLine = '';

    for (const word of words) {
      if ((currentLine + ' ' + word).trim().length <= maxLineChars) {
        currentLine = (currentLine + ' ' + word).trim();
      } else {
        if (y < margin + 25) {
          drawFooter();
          pageNum++;
          page = pdfDoc.addPage([pageWidth, pageHeight]);
          drawHeader();
          y = pageHeight - margin - 20;
        }
        page.drawText(currentLine || ' ', { x: margin, y, size: fontSize, font: monoFont, color: rgb(0.18, 0.18, 0.22) });
        y -= lineHeight;
        currentLine = word;
      }
    }

    if (currentLine.length > 0 || rawLine === '') {
      if (y < margin + 25) {
        drawFooter();
        pageNum++;
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        drawHeader();
        y = pageHeight - margin - 20;
      }
      page.drawText(currentLine || ' ', { x: margin, y, size: fontSize, font: monoFont, color: rgb(0.18, 0.18, 0.22) });
      y -= lineHeight;
    }
  }

  drawFooter();
  const pdfBytes = await pdfDoc.save();
  return new Blob([pdfBytes], { type: 'application/pdf' });
}

// 3. Text / Markdown / Code → Real Valid OpenXML DOCX Package
async function generateRealDocx(baseName, text) {
  const zip = new JSZip();

  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);

  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);

  const lines = (text || '').split('\n');
  const paragraphs = lines.map(line => {
    const clean = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const isHeader = line.startsWith('# ') || line.startsWith('## ');
    const sz = line.startsWith('# ') ? '32' : line.startsWith('## ') ? '26' : '22';
    const bold = isHeader ? '<w:b/>' : '';
    const textContent = clean.replace(/^#+\s*/, '') || ' ';
    return `<w:p>
      <w:pPr><w:rPr>${bold}<w:sz w:val="${sz}"/></w:rPr></w:pPr>
      <w:r><w:rPr>${bold}<w:sz w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${textContent}</w:t></w:r>
    </w:p>`;
  }).join('');

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:jc w:val="center"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>${baseName}</w:t></w:r>
    </w:p>
    <w:p><w:r><w:t> </w:t></w:r></w:p>
    ${paragraphs}
    <w:p><w:r><w:t> </w:t></w:r></w:p>
    <w:p>
      <w:pPr><w:rPr><w:i/><w:color w:val="888888"/><w:sz w:val="18"/></w:rPr></w:pPr>
      <w:r><w:rPr><w:i/><w:color w:val="888888"/><w:sz w:val="18"/></w:rPr><w:t>Converted by StorageBank Format Studio &bull; ${new Date().toLocaleDateString()}</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  zip.file('word/document.xml', docXml);
  return await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  });
}

// 4. Image ↔ Image (PNG, JPEG, WEBP) via Canvas
async function convertImageToImage(blob, targetFormat, options = {}) {
  const quality = options.quality ? options.quality / 100 : 0.92;
  const mime = (targetFormat === 'jpeg' || targetFormat === 'jpg')
    ? 'image/jpeg'
    : targetFormat === 'webp'
    ? 'image/webp'
    : 'image/png';

  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (mime === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      canvas.toBlob(b => {
        if (b) resolve(b);
        else reject(new Error('Canvas export failed'));
      }, mime, quality);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to load source image'));
    };
    img.src = url;
  });
}

// 5. JSON ↔ CSV Converters
function convertJsonToCsv(jsonText, delimiter = ',') {
  const parsed = JSON.parse(jsonText);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) return 'empty';

  const headers = Array.from(new Set(items.flatMap(obj => typeof obj === 'object' && obj !== null ? Object.keys(obj) : ['value'])));
  const escapeCell = val => {
    if (val === null || val === undefined) return '';
    const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
    if (str.includes(delimiter) || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = [
    headers.map(escapeCell).join(delimiter),
    ...items.map(row => {
      if (typeof row !== 'object' || row === null) return escapeCell(row);
      return headers.map(h => escapeCell(row[h])).join(delimiter);
    })
  ];
  return rows.join('\n');
}

function convertCsvToJson(csvText, delimiter = ',') {
  const lines = csvText.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return '[]';
  const headers = lines[0].split(delimiter).map(h => h.trim().replace(/^"|"$/g, ''));
  const rows = lines.slice(1).map(line => {
    const values = [];
    let insideQuotes = false;
    let curr = '';
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        insideQuotes = !insideQuotes;
      } else if (char === delimiter && !insideQuotes) {
        values.push(curr.trim());
        curr = '';
      } else {
        curr += char;
      }
    }
    values.push(curr.trim());
    const obj = {};
    headers.forEach((h, i) => {
      let val = values[i] || '';
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/""/g, '"');
      if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
      else if (val === 'true') val = true;
      else if (val === 'false') val = false;
      obj[h] = val;
    });
    return obj;
  });
  return JSON.stringify(rows, null, 2);
}

// 6. Markdown → Semantic HTML
function convertMarkdownToHtml(baseName, mdText) {
  const safeText = mdText || '';
  const lines = safeText.split('\n');
  const bodyHtml = lines.map(line => {
    if (line.startsWith('# ')) return `<h1>${line.slice(2)}</h1>`;
    if (line.startsWith('## ')) return `<h2>${line.slice(3)}</h2>`;
    if (line.startsWith('### ')) return `<h3>${line.slice(4)}</h3>`;
    if (line.startsWith('- ') || line.startsWith('* ')) return `<li>${line.slice(2)}</li>`;
    if (line.startsWith('> ')) return `<blockquote>${line.slice(2)}</blockquote>`;
    if (line.startsWith('```')) return line.replace(/```[a-z]*/g, '');
    if (!line.trim()) return '<br/>';
    return `<p>${line.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>').replace(/\*(.*?)\*/g, '<em>$1</em>')}</p>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${baseName}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.6; max-width: 800px; margin: 40px auto; padding: 0 20px; color: #1e293b; background: #ffffff; }
    h1, h2, h3 { color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }
    blockquote { border-left: 4px solid #6366f1; padding-left: 14px; margin: 16px 0; color: #64748b; font-style: italic; }
    code, pre { font-family: monospace; background: #f1f5f9; padding: 2px 6px; border-radius: 4px; }
    footer { margin-top: 40px; padding-top: 14px; border-top: 1px solid #e2e8f0; font-size: 0.8rem; color: #94a3b8; }
  </style>
</head>
<body>
  ${bodyHtml}
  <footer>Converted by StorageBank Format Studio &bull; ${new Date().toLocaleDateString()}</footer>
</body>
</html>`;
}

// ── MAIN COMPONENT ─────────────────────────────────────────────────────────────
export function ConverterStudioPage() {
  const { files, uploadFiles, addToast, logActivity, ensureFileBlob } = useStorage();

  const [studioMode, setStudioMode] = useState('convert'); // 'convert' | 'merge'
  const [selectedFile, setSelectedFile] = useState(null);
  const [targetFormat, setTargetFormat] = useState('pdf');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [converting, setConverting] = useState(false);
  const [vaultSearch, setVaultSearch] = useState('');
  const [previewItem, setPreviewItem] = useState(null);
  const [lastConvertedItem, setLastConvertedItem] = useState(null);

  // PDF Merge Studio State
  const [mergeQueue, setMergeQueue] = useState([]);
  const [mergeSearch, setMergeSearch] = useState('');
  const [mergeFileName, setMergeFileName] = useState('Merged_Document.pdf');
  const [mergeSaveToVault, setMergeSaveToVault] = useState(true);
  const [merging, setMerging] = useState(false);
  const [draggedMergeIdx, setDraggedMergeIdx] = useState(null);

  // Conversion Options State
  const [pdfOrientation, setPdfOrientation] = useState('portrait');
  const [pdfPageSize, setPdfPageSize] = useState('a4');
  const [pdfIncludeHeader, setPdfIncludeHeader] = useState(true);
  const [imageQuality, setImageQuality] = useState(90);
  const [csvDelimiter, setCsvDelimiter] = useState(',');
  const [jsonPretty, setJsonPretty] = useState(true);

  const activeFormatMeta = useMemo(
    () => FORMATS.find(f => f.key === targetFormat) || FORMATS[0],
    [targetFormat]
  );

  // Session items
  const [sessionItems, setSessionItems] = useState(loadSession);

  useEffect(() => {
    saveSession(sessionItems);
  }, [sessionItems]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const stored = await getAllConvertedBlobs();
      if (cancelled || stored.length === 0) return;
      const blobMap = {};
      stored.forEach(entry => {
        if (entry?.id && entry?.file) blobMap[entry.id] = entry.file;
      });
      setSessionItems(prev => prev.map(item =>
        blobMap[item.id] ? { ...item, fileObj: blobMap[item.id] } : item
      ));
    })();
    return () => { cancelled = true; };
  }, []);

  const vaultFiles = useMemo(() => files.filter(f => {
    if (f.inTrash) return false;
    return f.name.toLowerCase().includes(vaultSearch.toLowerCase());
  }), [files, vaultSearch]);

  const pdfVaultFiles = useMemo(() => files.filter(f => {
    if (f.inTrash) return false;
    const isPdf = f.type === 'application/pdf' || f.name?.toLowerCase().endsWith('.pdf');
    if (!isPdf) return false;
    return f.name.toLowerCase().includes(mergeSearch.toLowerCase());
  }), [files, mergeSearch]);

  const mergeStats = useMemo(() => ({
    totalPages: mergeQueue.reduce((sum, item) => sum + (item.pageCount || 0), 0),
    totalBytes: mergeQueue.reduce((sum, item) => sum + (item.size || 0), 0)
  }), [mergeQueue]);

  const filteredFormats = useMemo(() => {
    if (categoryFilter === 'all') return FORMATS;
    return FORMATS.filter(f => f.category === categoryFilter);
  }, [categoryFilter]);

  const detectAndPatchPageCount = async (queueId, sourceItem) => {
    try {
      let blob = sourceItem.blob instanceof Blob ? sourceItem.blob : null;
      if (!blob && sourceItem.vaultFile && typeof ensureFileBlob === 'function') {
        blob = await ensureFileBlob(sourceItem.vaultFile);
      }
      if (!(blob instanceof Blob)) return;
      const bytes = await blob.arrayBuffer();
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
      const count = doc.getPageCount();
      setMergeQueue(prev => prev.map(it =>
        it.queueId === queueId ? { ...it, blob, pageCount: count, pageError: false } : it
      ));
    } catch {
      setMergeQueue(prev => prev.map(it =>
        it.queueId === queueId ? { ...it, pageCount: it.pageCount ?? 0, pageError: true } : it
      ));
    }
  };

  const toggleVaultPdfInMerge = (f) => {
    const existing = mergeQueue.find(it => it.sourceId === f.id);
    if (existing) {
      setMergeQueue(prev => prev.filter(it => it.queueId !== existing.queueId));
      return;
    }
    const queueId = `mq-${f.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const entry = {
      queueId,
      sourceId: f.id,
      name: f.name,
      size: f.size || 0,
      blob: f.blob instanceof Blob ? f.blob : null,
      vaultFile: f,
      pageCount: null,
      pageError: false
    };
    setMergeQueue(prev => [...prev, entry]);
    detectAndPatchPageCount(queueId, entry);
  };

  const handleAddLocalPdfs = (e) => {
    const picked = Array.from(e.target.files || []);
    if (picked.length === 0) return;
    const validPdfs = picked.filter(f => f.type === 'application/pdf' || f.name?.toLowerCase().endsWith('.pdf'));
    if (validPdfs.length === 0) {
      addToast('Please choose valid .pdf files to merge.', 'warning');
      e.target.value = '';
      return;
    }
    const entries = validPdfs.map((f, idx) => ({
      queueId: `mq-local-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      sourceId: null,
      name: f.name,
      size: f.size || 0,
      blob: f,
      vaultFile: null,
      pageCount: null,
      pageError: false
    }));
    setMergeQueue(prev => [...prev, ...entries]);
    entries.forEach(entry => detectAndPatchPageCount(entry.queueId, entry));
    e.target.value = '';
  };

  const moveMergeItem = (idx, delta) => {
    const target = idx + delta;
    if (target < 0 || target >= mergeQueue.length) return;
    setMergeQueue(prev => {
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const reorderMergeItem = (fromIdx, toIdx) => {
    if (fromIdx === null || toIdx === null || fromIdx === toIdx) return;
    setMergeQueue(prev => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const removeMergeItem = (queueId) => {
    setMergeQueue(prev => prev.filter(it => it.queueId !== queueId));
  };

  const executePdfMerge = async () => {
    if (mergeQueue.length < 2 || merging) return;
    setMerging(true);
    try {
      const mergedPdf = await PDFDocument.create();
      let totalPages = 0;

      for (const item of mergeQueue) {
        let blob = item.blob instanceof Blob ? item.blob : null;
        if (!blob && item.vaultFile && typeof ensureFileBlob === 'function') {
          blob = await ensureFileBlob(item.vaultFile);
        }
        if (!(blob instanceof Blob)) {
          throw new Error(`Could not load "${item.name}" from cloud vault.`);
        }
        const bytes = await blob.arrayBuffer();
        const srcPdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const copied = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
        copied.forEach(page => mergedPdf.addPage(page));
        totalPages += copied.length;
      }

      const mergedBytes = await mergedPdf.save();
      const rawName = (mergeFileName || 'Merged_Document.pdf').trim() || 'Merged_Document.pdf';
      const cleanName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
      const outBlob = new Blob([mergedBytes], { type: 'application/pdf' });
      const fileObj = new File([outBlob], cleanName, { type: 'application/pdf' });
      const itemId = `merge-${Date.now()}`;

      await saveConvertedBlob(itemId, fileObj);

      let savedVault = false;
      if (mergeSaveToVault) {
        await uploadFiles([
          {
            name: cleanName,
            type: 'application/pdf',
            blob: fileObj,
            size: fileObj.size,
            tags: ['Merged PDF']
          }
        ], null);
        savedVault = true;
      }

      const newItem = {
        id: itemId,
        originalName: `Merged ${mergeQueue.length} PDFs (${totalPages} pages)`,
        convertedName: cleanName,
        format: 'pdf',
        size: outBlob.size,
        timestamp: new Date().toISOString(),
        fileObj,
        savedToVault: savedVault,
        fromVault: false
      };

      setSessionItems(prev => [newItem, ...prev]);
      setLastConvertedItem(newItem);
      logActivity('MERGE_PDF', `Merged ${mergeQueue.length} PDFs into ${cleanName} (${totalPages} pages)`, 'success');
      addToast(`Merged ${mergeQueue.length} PDFs (${totalPages} pages) into "${cleanName}"!`, 'success');
    } catch (err) {
      console.error('PDF merge failed:', err);
      addToast(`PDF merge error: ${err.message}`, 'error');
    } finally {
      setMerging(false);
    }
  };

  const handleSelectVaultFile = (f) => {
    setSelectedFile({
      id: f.id,
      name: f.name,
      size: f.size,
      type: f.type,
      blob: f.blob,
      content: f.content,
      telegramFileId: f.telegramFileId || null,
      parts: f.parts || null,
      isChunked: Boolean(f.isChunked),
      storagePath: f.storagePath || null,
      storageProvider: f.storageProvider || null,
      category: f.category || (f.type?.startsWith('image/') ? 'image' : 'document')
    });
    setLastConvertedItem(null);
  };

  const handleSelectLocal = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setSelectedFile({
      id: `local-${Date.now()}`,
      name: f.name,
      size: f.size,
      type: f.type,
      blob: f,
      category: f.type.startsWith('image/') ? 'image' : 'document'
    });
    setLastConvertedItem(null);
    e.target.value = '';
  };

  // ── REAL CONVERSION EXECUTION ────────────────────────────────────────────────
  const executeConversion = async () => {
    if (!selectedFile || converting) return;
    setConverting(true);

    try {
      const fmt = targetFormat.toLowerCase();
      const baseName = selectedFile.name.replace(/\.[^.]+$/, '');
      const srcExt = (selectedFile.name.split('.').pop() || '').toLowerCase();
      const newName = `${baseName}.${fmt === 'jpeg' ? 'jpg' : fmt}`;
      const mime = MIME_MAP[fmt] || 'application/octet-stream';
      let outBlob;

      let activeBlob = selectedFile.blob;
      if (!(activeBlob instanceof Blob) && typeof ensureFileBlob === 'function' && (selectedFile.telegramFileId || selectedFile.parts || selectedFile.storagePath)) {
        activeBlob = await ensureFileBlob(selectedFile);
      }

      const isSourceImage = selectedFile.category === 'image' || selectedFile.type?.startsWith('image/');
      const isTargetImage = ['png', 'jpeg', 'jpg', 'webp'].includes(fmt);

      // Extract clean readable text across Word, PDF, Spreadsheets, PowerPoint, and text/code files
      let textContent = '';
      if (!isSourceImage) {
        if (typeof selectedFile.content === 'string') {
          textContent = selectedFile.content;
        } else if (activeBlob instanceof Blob) {
          if (srcExt === 'docx') {
            const parsed = await parseDocxBlob(activeBlob);
            textContent = parsed.text || '';
          } else if (['doc', 'rtf', 'odt'].includes(srcExt)) {
            const parsed = await parseLegacyWordBlob(activeBlob, srcExt);
            textContent = parsed.text || '';
          } else if (['xlsx', 'xls', 'ods'].includes(srcExt)) {
            const parsed = await parseSpreadsheetBlob(activeBlob, srcExt);
            textContent = parsed.csvText || '';
          } else if (['pptx', 'odp', 'ppt'].includes(srcExt)) {
            const parsed = await parsePptxBlob(activeBlob, srcExt);
            textContent = parsed.text || '';
          } else if (srcExt === 'pdf') {
            const parsed = await extractPdfDetails(activeBlob);
            textContent = parsed.extractedText || '';
          } else {
            textContent = await activeBlob.text();
          }
        }
      }

      // Route to real conversion engines
      if (fmt === 'pdf') {
        if (isSourceImage && activeBlob) {
          outBlob = await convertImageToPdf(activeBlob, baseName, {
            orientation: pdfOrientation,
            pageSize: pdfPageSize,
            quality: imageQuality
          });
        } else {
          outBlob = await convertTextToPdf(baseName, textContent, {
            orientation: pdfOrientation,
            pageSize: pdfPageSize,
            includeHeader: pdfIncludeHeader
          });
        }
      } else if (fmt === 'docx') {
        outBlob = await generateRealDocx(baseName, textContent);
      } else if (isTargetImage) {
        if (isSourceImage && activeBlob) {
          outBlob = await convertImageToImage(activeBlob, fmt, { quality: imageQuality });
        } else {
          // Render text content onto canvas
          const canvas = document.createElement('canvas');
          canvas.width = 1200;
          canvas.height = 1600;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#0f1117';
          ctx.fillRect(0, 0, 1200, 1600);
          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold 36px monospace';
          ctx.fillText(baseName, 60, 80);
          ctx.font = '20px monospace';
          ctx.fillStyle = '#94a3b8';
          const lines = (textContent || '').split('\n').slice(0, 50);
          lines.forEach((l, i) => ctx.fillText(l.slice(0, 80), 60, 140 + i * 28));
          outBlob = await new Promise(res => canvas.toBlob(res, MIME_MAP[fmt], imageQuality / 100));
        }
      } else if (fmt === 'html') {
        const htmlStr = convertMarkdownToHtml(baseName, textContent);
        outBlob = new Blob([htmlStr], { type: 'text/html' });
      } else if (fmt === 'csv') {
        const csvStr = selectedFile.name.endsWith('.json')
          ? convertJsonToCsv(textContent, csvDelimiter)
          : textContent;
        outBlob = new Blob([csvStr], { type: 'text/csv' });
      } else if (fmt === 'json') {
        let jsonStr;
        if (selectedFile.name.endsWith('.csv') || srcExt === 'xlsx' || srcExt === 'xls' || textContent.includes(',')) {
          jsonStr = convertCsvToJson(textContent, csvDelimiter);
        } else {
          try {
            jsonStr = JSON.stringify(JSON.parse(textContent || '{}'), null, jsonPretty ? 2 : 0);
          } catch {
            jsonStr = JSON.stringify({ title: baseName, lines: (textContent || '').split(/\r?\n/) }, null, jsonPretty ? 2 : 0);
          }
        }
        outBlob = new Blob([jsonStr], { type: 'application/json' });
      } else if (fmt === 'md' || fmt === 'txt') {
        outBlob = new Blob([textContent], { type: MIME_MAP[fmt] });
      } else {
        outBlob = new Blob([textContent], { type: mime });
      }

      const fileObj = new File([outBlob], newName, { type: mime });
      const itemId = `conv-${Date.now()}`;

      // Persist blob to IndexedDB
      await saveConvertedBlob(itemId, fileObj);

      const newItem = {
        id: itemId,
        originalName: selectedFile.name,
        convertedName: newName,
        format: fmt,
        size: outBlob.size,
        timestamp: new Date().toISOString(),
        fileObj,
        savedToVault: false,
        fromVault: false
      };

      setSessionItems(prev => [newItem, ...prev]);
      setLastConvertedItem(newItem);
      addToast(`Converted "${selectedFile.name}" to .${fmt.toUpperCase()}`, 'success');
      logActivity('CONVERT', `Converted to ${newName}`, 'success');

    } catch (err) {
      console.error('Conversion failed:', err);
      addToast(`Conversion error: ${err.message}`, 'error');
    } finally {
      setConverting(false);
    }
  };

  const handleSaveToVault = async (item) => {
    let fileToSave = item.fileObj;
    if (!fileToSave) fileToSave = await getConvertedBlob(item.id);
    if (!fileToSave) {
      addToast('File data not found — please re-convert.', 'warning');
      return;
    }

    const blobToSave = {
      name: item.convertedName,
      type: fileToSave.type || 'application/octet-stream',
      blob: fileToSave,
      size: fileToSave.size,
      tags: ['Converted']
    };

    await uploadFiles([blobToSave], null);
    setSessionItems(prev => prev.map(c => c.id === item.id ? { ...c, savedToVault: true, fileObj: fileToSave } : c));
    if (lastConvertedItem?.id === item.id) {
      setLastConvertedItem(prev => ({ ...prev, savedToVault: true }));
    }
    addToast(`Saved "${item.convertedName}" to Vault!`, 'success');
  };

  const handleDownload = async (item) => {
    let file = item.fileObj;
    if (!file) file = await getConvertedBlob(item.id);
    if (!file) {
      addToast('File data not found — please re-convert.', 'warning');
      return;
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.convertedName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleDelete = (item) => {
    setSessionItems(prev => prev.filter(c => c.id !== item.id));
    deleteConvertedBlob(item.id);
    if (lastConvertedItem?.id === item.id) setLastConvertedItem(null);
    addToast('Removed from history.', 'info');
  };

  return (
    <div style={{ maxWidth: '1360px', margin: '0 auto', padding: '16px' }}>

      {/* Header */}
      <div className="glass-panel" style={{
        borderRadius: '10px',
        padding: '18px 24px',
        marginBottom: '20px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '12px'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          <div style={{
            width: '42px',
            height: '42px',
            borderRadius: '10px',
            background: studioMode === 'merge' ? '#ef4444' : activeFormatMeta.color,
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            transition: 'background-color 0.15s ease'
          }}>
            {studioMode === 'merge' ? <Layers size={20} /> : <RefreshCw size={20} />}
          </div>
          <div>
            <h1 style={{ fontSize: '1.2rem', fontWeight: '700', margin: 0, color: 'var(--text-primary)' }}>
              Format Converter &amp; PDF Studio
            </h1>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '2px 0 0 0' }}>
              {studioMode === 'merge'
                ? 'Combine multiple Vault or local PDF documents into a single ordered PDF.'
                : 'Real browser-native conversion with live formatting options and vault sync.'}
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          {/* Studio Mode Segmented Toggle */}
          <div style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '3px',
            background: 'var(--bg-input)',
            padding: '3px',
            borderRadius: '8px',
            border: '1px solid var(--border-subtle)'
          }}>
            <button
              type="button"
              onClick={() => setStudioMode('convert')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '6px 12px',
                borderRadius: '6px',
                border: 'none',
                cursor: 'pointer',
                fontSize: '0.78rem',
                fontWeight: 600,
                background: studioMode === 'convert' ? 'var(--accent-primary)' : 'transparent',
                color: studioMode === 'convert' ? '#ffffff' : 'var(--text-secondary)'
              }}
            >
              <RefreshCw size={13} />
              <span>Format Converter</span>
            </button>
            <button
              type="button"
              onClick={() => setStudioMode('merge')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '6px 12px',
                borderRadius: '6px',
                border: 'none',
                cursor: 'pointer',
                fontSize: '0.78rem',
                fontWeight: 600,
                background: studioMode === 'merge' ? '#ef4444' : 'transparent',
                color: studioMode === 'merge' ? '#ffffff' : 'var(--text-secondary)'
              }}
            >
              <Layers size={13} />
              <span>Merge PDFs</span>
            </button>
          </div>

          <span style={{ fontSize: '0.74rem', padding: '4px 10px', borderRadius: '20px', background: 'var(--bg-input)', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }}>
            {sessionItems.length} outputs
          </span>
        </div>
      </div>

      {studioMode === 'merge' ? (
        /* ══════════════════════════════════════════════════════════════════════ */
        /* MODE B: MULTI-PDF MERGER WORKSPACE */
        <div className="converter-main-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 340px) 1fr', gap: '20px', marginBottom: '20px' }}>
          {/* Left Column: Pick PDFs from Vault or PC */}
          <div className="glass-panel" style={{
            borderRadius: '10px',
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            maxHeight: '680px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
              <h3 style={{ fontSize: '0.88rem', fontWeight: '600', margin: 0, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <FileText size={15} color="#ef4444" /> Select PDFs to Merge
              </h3>
              <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{pdfVaultFiles.length} PDFs</span>
            </div>

            <div style={{ position: 'relative', marginBottom: '12px' }}>
              <Search size={13} style={{ position: 'absolute', left: '10px', top: '9px', color: 'var(--text-muted)' }} />
              <input
                type="text"
                className="input-text"
                placeholder="Filter vault PDFs..."
                value={mergeSearch}
                onChange={e => setMergeSearch(e.target.value)}
                style={{ paddingLeft: '32px', fontSize: '0.8rem', padding: '7px 10px 7px 32px' }}
              />
            </div>

            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {pdfVaultFiles.length === 0 ? (
                <div style={{ padding: '30px 10px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.8rem' }}>
                  No PDFs found in Vault. Add PDFs from your computer below.
                </div>
              ) : pdfVaultFiles.map(f => {
                const queuedIdx = mergeQueue.findIndex(it => it.sourceId === f.id);
                const isQueued = queuedIdx >= 0;
                return (
                  <div
                    key={f.id}
                    onClick={() => toggleVaultPdfInMerge(f)}
                    style={{
                      padding: '8px 10px',
                      borderRadius: '7px',
                      cursor: 'pointer',
                      background: isQueued ? 'rgba(239, 68, 68, 0.14)' : 'var(--bg-input)',
                      border: isQueued ? '1px solid #ef4444' : '1px solid var(--border-subtle)',
                      transition: 'var(--transition-fast)'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <span style={{
                        fontSize: '0.62rem',
                        fontWeight: '700',
                        padding: '2px 6px',
                        borderRadius: '4px',
                        background: isQueued ? '#ef4444' : 'rgba(239, 68, 68, 0.12)',
                        color: isQueued ? '#ffffff' : '#ef4444',
                        border: '1px solid rgba(239, 68, 68, 0.35)',
                        fontFamily: 'var(--font-mono)',
                        flexShrink: 0
                      }}>
                        {isQueued ? `#${queuedIdx + 1}` : 'PDF'}
                      </span>
                      <span style={{ fontWeight: '500', fontSize: '0.82rem', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {f.name}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '4px', paddingLeft: '2px' }}>
                      <span>{isQueued ? 'Click to remove' : 'Click to queue'}</span>
                      <span>{formatSize(f.size)}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle)' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => document.getElementById('__pdf_merge_local_input').click()}
                style={{ width: '100%', fontSize: '0.8rem', gap: '6px' }}
              >
                <Plus size={14} color="#ef4444" /> Add Local PDFs
              </button>
              <input
                id="__pdf_merge_local_input"
                type="file"
                accept=".pdf,application/pdf"
                multiple
                onChange={handleAddLocalPdfs}
                style={{ display: 'none' }}
              />
            </div>
          </div>

          {/* Right Column: Reorderable Queue & Merge Settings */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="glass-panel" style={{ borderRadius: '10px', padding: '18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', marginBottom: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Layers size={16} color="#ef4444" />
                  <h3 style={{ fontSize: '0.92rem', fontWeight: '600', margin: 0 }}>
                    PDF Merge Queue ({mergeQueue.length})
                  </h3>
                  {mergeQueue.length > 0 && (
                    <span style={{
                      fontSize: '0.7rem',
                      fontWeight: 600,
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: 'rgba(239, 68, 68, 0.14)',
                      color: '#ef4444',
                      border: '1px solid rgba(239, 68, 68, 0.35)'
                    }}>
                      {mergeStats.totalPages} pages &bull; {formatSize(mergeStats.totalBytes)}
                    </span>
                  )}
                </div>

                {mergeQueue.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setMergeQueue([])}
                    style={{ height: '28px', padding: '0 10px', fontSize: '0.74rem', color: 'var(--text-muted)' }}
                  >
                    Clear Queue
                  </button>
                )}
              </div>

              {mergeQueue.length === 0 ? (
                <div style={{
                  padding: '42px 20px',
                  textAlign: 'center',
                  color: 'var(--text-muted)',
                  fontSize: '0.84rem',
                  border: '1px dashed var(--border-subtle)',
                  borderRadius: '8px',
                  marginBottom: '16px'
                }}>
                  Select 2 or more PDF files from the left panel or click <strong style={{ color: 'var(--text-primary)' }}>Add Local PDFs</strong> to combine them in order.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '18px', maxHeight: '320px', overflowY: 'auto' }}>
                  {mergeQueue.map((item, idx) => (
                    <div
                      key={item.queueId}
                      draggable
                      onDragStart={() => setDraggedMergeIdx(idx)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        reorderMergeItem(draggedMergeIdx, idx);
                        setDraggedMergeIdx(null);
                      }}
                      onDragEnd={() => setDraggedMergeIdx(null)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: 'var(--bg-input)',
                        border: draggedMergeIdx === idx ? '1px solid #ef4444' : '1px solid var(--border-subtle)',
                        boxShadow: 'inset 3px 0 0 #ef4444'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                        <GripVertical size={14} color="var(--text-muted)" style={{ cursor: 'grab', flexShrink: 0 }} />
                        <span style={{
                          minWidth: '24px',
                          height: '22px',
                          padding: '0 6px',
                          borderRadius: '5px',
                          background: 'rgba(239, 68, 68, 0.14)',
                          color: '#ef4444',
                          border: '1px solid rgba(239, 68, 68, 0.35)',
                          fontSize: '0.68rem',
                          fontWeight: '700',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0
                        }}>
                          #{idx + 1}
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {item.name}
                          </div>
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                            {formatSize(item.size)} &bull;{' '}
                            {item.pageCount === null
                              ? 'Reading pages...'
                              : item.pageError
                                ? 'Encrypted / unreadable'
                                : `${item.pageCount} page${item.pageCount === 1 ? '' : 's'}`}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={idx === 0}
                          onClick={() => moveMergeItem(idx, -1)}
                          title="Move Up"
                          style={{ width: '26px', height: '26px', padding: 0 }}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={idx === mergeQueue.length - 1}
                          onClick={() => moveMergeItem(idx, 1)}
                          title="Move Down"
                          style={{ width: '26px', height: '26px', padding: 0 }}
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => removeMergeItem(item.queueId)}
                          title="Remove from queue"
                          style={{ width: '26px', height: '26px', padding: 0, color: 'var(--accent-rose)' }}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Merge Output Settings */}
              <div style={{
                background: 'var(--bg-input)',
                borderRadius: '8px',
                padding: '14px',
                border: '1px solid var(--border-subtle)',
                marginBottom: '18px',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'flex-end',
                justifyContent: 'space-between',
                gap: '14px'
              }}>
                <div style={{ flex: '1 1 240px' }}>
                  <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', display: 'block', marginBottom: '5px' }}>
                    Output PDF Filename
                  </label>
                  <input
                    type="text"
                    className="input-text"
                    value={mergeFileName}
                    onChange={e => setMergeFileName(e.target.value)}
                    placeholder="Merged_Document.pdf"
                    style={{ height: '34px', fontSize: '0.82rem', borderRadius: '6px' }}
                  />
                </div>

                <button
                  type="button"
                  onClick={() => setMergeSaveToVault(v => !v)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                    height: '34px',
                    padding: '0 12px',
                    borderRadius: '7px',
                    background: mergeSaveToVault ? 'rgba(239, 68, 68, 0.14)' : 'var(--bg-secondary)',
                    border: mergeSaveToVault ? '1px solid #ef4444' : '1px solid var(--border-subtle)',
                    color: mergeSaveToVault ? '#ef4444' : 'var(--text-secondary)',
                    fontSize: '0.75rem',
                    fontWeight: 600,
                    cursor: 'pointer'
                  }}
                >
                  <Check size={13} opacity={mergeSaveToVault ? 1 : 0.35} />
                  <span>Save directly to Cloud Vault</span>
                </button>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={executePdfMerge}
                  disabled={mergeQueue.length < 2 || merging}
                  style={{
                    padding: '9px 24px',
                    fontSize: '0.86rem',
                    fontWeight: '600',
                    borderRadius: '8px',
                    background: '#ef4444',
                    borderColor: 'rgba(239, 68, 68, 0.5)'
                  }}
                >
                  {merging ? <Loader2 size={15} className="spin" /> : <Layers size={15} />}
                  <span>
                    {merging
                      ? 'Merging PDFs...'
                      : `Merge ${mergeQueue.length} PDF${mergeQueue.length === 1 ? '' : 's'}`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : (
      /* ══════════════════════════════════════════════════════════════════════ */
      /* MODE A: FORMAT CONVERTER WORKSPACE */
      <div className="converter-main-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 340px) 1fr', gap: '20px', marginBottom: '20px' }}>

        {/* Left Column: Select File from Vault / Computer */}
        <div className="glass-panel" style={{
          borderRadius: '10px',
          padding: '16px',
          display: 'flex',
          flexDirection: 'column',
          maxHeight: '680px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <h3 style={{ fontSize: '0.88rem', fontWeight: '600', margin: 0, display: 'flex', alignItems: 'center', gap: '6px' }}>
              <FileText size={15} color="var(--accent-primary)" /> Select Source File
            </h3>
            <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{vaultFiles.length} available</span>
          </div>

          {/* Search Input */}
          <div style={{ position: 'relative', marginBottom: '12px' }}>
            <Search size={13} style={{ position: 'absolute', left: '10px', top: '9px', color: 'var(--text-muted)' }} />
            <input
              type="text"
              className="input-text"
              placeholder="Filter vault files..."
              value={vaultSearch}
              onChange={e => setVaultSearch(e.target.value)}
              style={{ paddingLeft: '32px', fontSize: '0.8rem', padding: '7px 10px 7px 32px' }}
            />
          </div>

          {/* Vault Files List */}
          <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {vaultFiles.length === 0 ? (
              <div style={{ padding: '30px 10px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.8rem' }}>
                No files matching search in vault.
              </div>
            ) : vaultFiles.map(f => {
              const isSelected = selectedFile?.id === f.id;
              const fStyle = getFileColorStyle(f);
              return (
                <div
                  key={f.id}
                  onClick={() => handleSelectVaultFile(f)}
                  style={{
                    padding: '8px 10px',
                    borderRadius: '7px',
                    cursor: 'pointer',
                    background: isSelected ? fStyle.bg : 'var(--bg-input)',
                    border: isSelected ? `1px solid ${fStyle.color}` : '1px solid var(--border-subtle)',
                    transition: 'var(--transition-fast)'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <span style={{
                      fontSize: '0.62rem',
                      fontWeight: '700',
                      padding: '2px 5px',
                      borderRadius: '4px',
                      background: fStyle.bg,
                      color: fStyle.color,
                      border: `1px solid ${fStyle.border}`,
                      fontFamily: 'var(--font-mono)',
                      flexShrink: 0
                    }}>
                      {fStyle.label}
                    </span>
                    <span style={{ fontWeight: '500', fontSize: '0.82rem', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {f.name}
                    </span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '4px', paddingLeft: '2px' }}>
                    <span>{f.category}</span>
                    <span>{formatSize(f.size)}</span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Upload From Computer */}
          <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle)' }}>
            <button
              className="btn btn-secondary"
              onClick={() => document.getElementById('__cvtr_file_input').click()}
              style={{ width: '100%', fontSize: '0.8rem', gap: '6px' }}
            >
              <Upload size={14} /> Upload Local Computer File
            </button>
            <input
              id="__cvtr_file_input"
              type="file"
              onChange={handleSelectLocal}
              style={{ display: 'none' }}
            />
          </div>
        </div>

        {/* Right Column: Converter Workspace */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>

          {/* Active Source File Card */}
          <div className="glass-panel" style={{ borderRadius: '10px', padding: '16px' }}>
            <div style={{ fontSize: '0.7rem', fontWeight: '700', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '8px' }}>
              Active Source
            </div>
            {!selectedFile ? (
              <div style={{
                padding: '24px',
                textAlign: 'center',
                color: 'var(--text-muted)',
                fontSize: '0.84rem',
                border: '1px dashed var(--border-subtle)',
                borderRadius: '8px'
              }}>
                Select a file from your Vault on the left or upload a file from your computer to begin.
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                {(() => {
                  const srcStyle = getFileColorStyle(selectedFile);
                  return (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                      <span style={{
                        fontSize: '0.7rem',
                        fontWeight: '700',
                        padding: '4px 8px',
                        borderRadius: '6px',
                        background: srcStyle.bg,
                        color: srcStyle.color,
                        border: `1px solid ${srcStyle.border}`,
                        fontFamily: 'var(--font-mono)',
                        flexShrink: 0
                      }}>
                        {srcStyle.label}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: '0.96rem', fontWeight: '700', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {selectedFile.name}
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                          {formatSize(selectedFile.size)} &bull; {selectedFile.category || 'File'}
                        </div>
                      </div>
                    </div>
                  );
                })()}

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="badge badge-indigo">Source Ready</span>
                  <button
                    className="btn btn-ghost btn-icon"
                    onClick={() => { setSelectedFile(null); setLastConvertedItem(null); }}
                    style={{ padding: '4px', height: '26px', width: '26px' }}
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Target Format Grid & Customization Options */}
          <div className="glass-panel" style={{ borderRadius: '10px', padding: '18px' }}>

            {/* Category Filter Pills */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <FileType size={16} color={activeFormatMeta.color} />
                <h3 style={{ fontSize: '0.92rem', fontWeight: '600', margin: 0 }}>Target Format</h3>
              </div>

              <div style={{ display: 'flex', gap: '4px' }}>
                {['all', 'document', 'image', 'data'].map(cat => (
                  <button
                    key={cat}
                    onClick={() => setCategoryFilter(cat)}
                    style={{
                      padding: '3px 10px',
                      borderRadius: '16px',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '0.72rem',
                      fontWeight: '600',
                      textTransform: 'capitalize',
                      background: categoryFilter === cat ? activeFormatMeta.color : 'var(--bg-input)',
                      color: categoryFilter === cat ? '#ffffff' : 'var(--text-muted)'
                    }}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            {/* Formats Grid (Per-Type Distinct Accent Colors) */}
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
              gap: '10px',
              marginBottom: '18px'
            }}>
              {filteredFormats.map(fmt => {
                const isSelected = targetFormat === fmt.key;
                return (
                  <div
                    key={fmt.key}
                    onClick={() => setTargetFormat(fmt.key)}
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      background: isSelected ? fmt.bg : 'var(--bg-input)',
                      border: isSelected ? `1.5px solid ${fmt.color}` : '1px solid var(--border-subtle)',
                      boxShadow: isSelected
                        ? `inset 4px 0 0 ${fmt.color}, 0 0 0 1px ${fmt.border}`
                        : `inset 3px 0 0 ${fmt.color}`,
                      transition: 'var(--transition-fast)'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '5px', gap: '6px' }}>
                      <span style={{ fontWeight: '700', fontSize: '0.86rem', color: 'var(--text-primary)' }}>
                        {fmt.label}
                      </span>
                      <span style={{
                        fontSize: '0.64rem',
                        fontWeight: '800',
                        padding: '2px 6px',
                        borderRadius: '4px',
                        background: fmt.bg,
                        color: fmt.color,
                        border: `1px solid ${fmt.border}`,
                        fontFamily: 'var(--font-mono)',
                        textTransform: 'uppercase'
                      }}>
                        {fmt.ext}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', lineHeight: '1.3' }}>
                      {fmt.desc}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Real Format Options Panel with Format-Specific Color Accents */}
            <div style={{
              background: 'var(--bg-input)',
              borderRadius: '8px',
              padding: '14px',
              border: `1px solid ${activeFormatMeta.border}`,
              marginBottom: '18px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.74rem', fontWeight: '700', color: 'var(--text-secondary)', textTransform: 'uppercase', marginBottom: '12px' }}>
                <SlidersHorizontal size={13} color={activeFormatMeta.color} />
                <span>Conversion Settings (<span style={{ color: activeFormatMeta.color }}>{targetFormat.toUpperCase()}</span>)</span>
              </div>

              {targetFormat === 'pdf' && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'center' }}>
                  {/* Page Size Segmented Control */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem', fontWeight: 600 }}>PAGE SIZE:</span>
                    <div style={{ display: 'flex', gap: '3px', background: 'var(--bg-secondary)', padding: '2px', borderRadius: '7px', border: '1px solid var(--border-subtle)' }}>
                      {[
                        { id: 'a4', label: 'A4 Standard' },
                        { id: 'letter', label: 'US Letter' },
                        { id: 'fit', label: 'Fit Canvas' }
                      ].map(sz => (
                        <button
                          key={sz.id}
                          type="button"
                          onClick={() => setPdfPageSize(sz.id)}
                          style={{
                            padding: '4px 10px',
                            borderRadius: '5px',
                            fontSize: '0.73rem',
                            fontWeight: 600,
                            border: 'none',
                            cursor: 'pointer',
                            background: pdfPageSize === sz.id ? activeFormatMeta.color : 'transparent',
                            color: pdfPageSize === sz.id ? '#ffffff' : 'var(--text-secondary)',
                            transition: 'var(--transition-fast)'
                          }}
                        >
                          {sz.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Orientation Segmented Control */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem', fontWeight: 600 }}>LAYOUT:</span>
                    <div style={{ display: 'flex', gap: '3px', background: 'var(--bg-secondary)', padding: '2px', borderRadius: '7px', border: '1px solid var(--border-subtle)' }}>
                      {[
                        { id: 'portrait', label: 'Portrait' },
                        { id: 'landscape', label: 'Landscape' }
                      ].map(or => (
                        <button
                          key={or.id}
                          type="button"
                          onClick={() => setPdfOrientation(or.id)}
                          style={{
                            padding: '4px 10px',
                            borderRadius: '5px',
                            fontSize: '0.73rem',
                            fontWeight: 600,
                            border: 'none',
                            cursor: 'pointer',
                            background: pdfOrientation === or.id ? activeFormatMeta.color : 'transparent',
                            color: pdfOrientation === or.id ? '#ffffff' : 'var(--text-secondary)',
                            transition: 'var(--transition-fast)'
                          }}
                        >
                          {or.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Header / Page Number Pill */}
                  <button
                    type="button"
                    onClick={() => setPdfIncludeHeader(!pdfIncludeHeader)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '4px 10px',
                      borderRadius: '7px',
                      background: pdfIncludeHeader ? activeFormatMeta.bg : 'var(--bg-secondary)',
                      border: pdfIncludeHeader ? `1px solid ${activeFormatMeta.color}` : '1px solid var(--border-subtle)',
                      color: pdfIncludeHeader ? activeFormatMeta.color : 'var(--text-secondary)',
                      fontSize: '0.73rem',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                  >
                    <Check size={12} opacity={pdfIncludeHeader ? 1 : 0.4} />
                    <span>Header &amp; Page Numbers</span>
                  </button>
                </div>
              )}

              {['jpeg', 'jpg', 'webp'].includes(targetFormat) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem', fontWeight: 600 }}>COMPRESSION QUALITY</span>
                    <span style={{ fontSize: '0.8rem', fontWeight: 700, color: activeFormatMeta.color }}>{imageQuality}%</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', gap: '3px', background: 'var(--bg-secondary)', padding: '2px', borderRadius: '7px', border: '1px solid var(--border-subtle)' }}>
                      {[
                        { q: 70, label: '70% Web' },
                        { q: 85, label: '85% Balanced' },
                        { q: 95, label: '95% High' }
                      ].map(p => (
                        <button
                          key={p.q}
                          type="button"
                          onClick={() => setImageQuality(p.q)}
                          style={{
                            padding: '4px 9px',
                            borderRadius: '5px',
                            fontSize: '0.72rem',
                            fontWeight: 600,
                            border: 'none',
                            cursor: 'pointer',
                            background: imageQuality === p.q ? activeFormatMeta.color : 'transparent',
                            color: imageQuality === p.q ? '#ffffff' : 'var(--text-secondary)'
                          }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                    <input
                      type="range"
                      min="50"
                      max="100"
                      step="5"
                      value={imageQuality}
                      onChange={e => setImageQuality(Number(e.target.value))}
                      style={{ flex: 1, minWidth: '130px', accentColor: activeFormatMeta.color, height: '4px' }}
                    />
                  </div>
                </div>
              )}

              {targetFormat === 'png' && (
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  PNG utilizes lossless 24-bit canvas encoding with alpha transparency preservation.
                </div>
              )}

              {targetFormat === 'csv' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem', fontWeight: 600 }}>DELIMITER:</span>
                  <div style={{ display: 'flex', gap: '3px', background: 'var(--bg-secondary)', padding: '2px', borderRadius: '7px', border: '1px solid var(--border-subtle)' }}>
                    {[
                      { key: ',', label: 'Comma (,)' },
                      { key: ';', label: 'Semicolon (;)' },
                      { key: '\t', label: 'Tab (\\t)' }
                    ].map(d => (
                      <button
                        key={d.key}
                        type="button"
                        onClick={() => setCsvDelimiter(d.key)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: '5px',
                          fontSize: '0.73rem',
                          fontWeight: 600,
                          border: 'none',
                          cursor: 'pointer',
                          background: csvDelimiter === d.key ? activeFormatMeta.color : 'transparent',
                          color: csvDelimiter === d.key ? '#ffffff' : 'var(--text-secondary)'
                        }}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {targetFormat === 'json' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem', fontWeight: 600 }}>FORMATTING:</span>
                  <div style={{ display: 'flex', gap: '3px', background: 'var(--bg-secondary)', padding: '2px', borderRadius: '7px', border: '1px solid var(--border-subtle)' }}>
                    {[
                      { key: true, label: 'Pretty Print (2-Space)' },
                      { key: false, label: 'Minified (1-Line)' }
                    ].map(j => (
                      <button
                        key={String(j.key)}
                        type="button"
                        onClick={() => setJsonPretty(j.key)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: '5px',
                          fontSize: '0.73rem',
                          fontWeight: 600,
                          border: 'none',
                          cursor: 'pointer',
                          background: jsonPretty === j.key ? activeFormatMeta.color : 'transparent',
                          color: jsonPretty === j.key ? '#ffffff' : 'var(--text-secondary)'
                        }}
                      >
                        {j.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {['docx', 'html', 'md', 'txt'].includes(targetFormat) && (
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {targetFormat === 'docx' && 'Generates compliant Office Open XML with bold titles and styled paragraph nodes.'}
                  {targetFormat === 'html' && 'Generates standard HTML5 document with responsive system font typography.'}
                  {['md', 'txt'].includes(targetFormat) && 'Clean plain-text conversion preserving character encodings and line breaks.'}
                </div>
              )}
            </div>

            {/* Execute Button */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                className="btn btn-primary"
                onClick={executeConversion}
                disabled={!selectedFile || converting}
                style={{
                  padding: '9px 24px',
                  fontSize: '0.86rem',
                  fontWeight: '600',
                  borderRadius: '8px',
                  background: activeFormatMeta.color,
                  borderColor: activeFormatMeta.border
                }}
              >
                {converting ? 'Converting file...' : `Convert to ${activeFormatMeta.ext.toUpperCase()}`}
              </button>
            </div>
          </div>

        </div>
      </div>
      )}

      {/* Shared Quick Action Result Bar (works for both Format Conversion & Merged PDF) */}
      {lastConvertedItem && (
        <div className="glass-panel" style={{
          borderRadius: '10px',
          padding: '14px 18px',
          marginBottom: '20px',
          border: '1px solid var(--accent-emerald)',
          background: 'rgba(16, 185, 129, 0.08)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '12px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <CheckCircle2 size={18} color="var(--accent-emerald)" />
            <div>
              <div style={{ fontWeight: '600', fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                {lastConvertedItem.convertedName}
              </div>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                Ready &bull; {formatSize(lastConvertedItem.size)} &bull; {lastConvertedItem.originalName}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              className="btn btn-primary"
              onClick={() => handleDownload(lastConvertedItem)}
              style={{ padding: '5px 12px', fontSize: '0.78rem', gap: '5px' }}
            >
              <Download size={13} /> Download
            </button>
            {!lastConvertedItem.savedToVault && (
              <button
                className="btn btn-secondary"
                onClick={() => handleSaveToVault(lastConvertedItem)}
                style={{ padding: '5px 12px', fontSize: '0.78rem', gap: '5px' }}
              >
                <HardDrive size={13} /> Save to Vault
              </button>
            )}
            <button
              className="btn btn-secondary"
              onClick={() => setPreviewItem(lastConvertedItem)}
              style={{ padding: '5px 12px', fontSize: '0.78rem', gap: '5px' }}
            >
              <Eye size={13} /> Preview
            </button>
          </div>
        </div>
      )}

      {/* History Table */}
      <div className="glass-panel" style={{ borderRadius: '10px', padding: '18px' }}>
        <h3 style={{ fontSize: '0.94rem', fontWeight: '600', marginBottom: '14px', color: 'var(--text-primary)' }}>
          Converted History ({sessionItems.length})
        </h3>

        {sessionItems.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '32px 16px', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
            No converted files yet in this session. Convert a file above to view history.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-subtle)', color: 'var(--text-muted)', textAlign: 'left' }}>
                  <th style={{ padding: '8px 12px', fontWeight: 600 }}>File Name</th>
                  <th style={{ padding: '8px 12px', fontWeight: 600 }}>Original Source</th>
                  <th style={{ padding: '8px 12px', fontWeight: 600 }}>Format</th>
                  <th style={{ padding: '8px 12px', fontWeight: 600 }}>Size</th>
                  <th style={{ padding: '8px 12px', fontWeight: 600 }}>Vault Status</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 600 }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sessionItems.map(item => {
                  const itemStyle = getFileColorStyle(item.convertedName);
                  return (
                    <tr key={item.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                      <td style={{ padding: '10px 12px', fontWeight: '600', color: 'var(--text-primary)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{
                            fontSize: '0.62rem',
                            fontWeight: '700',
                            padding: '2px 5px',
                            borderRadius: '4px',
                            background: itemStyle.bg,
                            color: itemStyle.color,
                            border: `1px solid ${itemStyle.border}`,
                            fontFamily: 'var(--font-mono)',
                            flexShrink: 0
                          }}>
                            {itemStyle.label}
                          </span>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {item.convertedName}
                          </span>
                        </div>
                      </td>
                      <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>
                        {item.originalName}
                      </td>
                      <td style={{ padding: '10px 12px' }}>
                        <span style={{
                          fontSize: '0.66rem',
                          fontWeight: '700',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          background: itemStyle.bg,
                          color: itemStyle.color,
                          border: `1px solid ${itemStyle.border}`,
                          textTransform: 'uppercase'
                        }}>
                          {item.format}
                        </span>
                      </td>
                    <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>
                      {formatSize(item.size)}
                    </td>
                    <td style={{ padding: '10px 12px' }}>
                      {item.savedToVault ? (
                        <span style={{ color: 'var(--accent-emerald)', fontSize: '0.72rem', display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <Check size={12} /> In Vault
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>Local Only</span>
                      )}
                    </td>
                    <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px' }}>
                        <button
                          className="btn btn-ghost btn-icon"
                          title="Preview"
                          onClick={() => setPreviewItem(item)}
                          style={{ padding: '4px', height: '28px', width: '28px' }}
                        >
                          <Eye size={14} />
                        </button>
                        <button
                          className="btn btn-ghost btn-icon"
                          title="Download"
                          onClick={() => handleDownload(item)}
                          style={{ padding: '4px', height: '28px', width: '28px' }}
                        >
                          <Download size={14} />
                        </button>
                        {!item.savedToVault && (
                          <button
                            className="btn btn-ghost btn-icon"
                            title="Save to Vault"
                            onClick={() => handleSaveToVault(item)}
                            style={{ padding: '4px', height: '28px', width: '28px' }}
                          >
                            <HardDrive size={14} />
                          </button>
                        )}
                        <button
                          className="btn btn-ghost btn-icon"
                          title="Delete from history"
                          onClick={() => handleDelete(item)}
                          style={{ padding: '4px', height: '28px', width: '28px', color: 'var(--accent-rose)' }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Preview Modal */}
      {previewItem && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(0,0,0,0.75)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px'
          }}
          onClick={() => setPreviewItem(null)}
        >
          <div
            className="glass-panel"
            onClick={e => e.stopPropagation()}
            style={{
              borderRadius: '10px',
              padding: '20px',
              maxWidth: '800px',
              width: '100%',
              maxHeight: '80vh',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h3 style={{ fontSize: '0.96rem', fontWeight: '700', margin: 0 }}>
                {previewItem.convertedName}
              </h3>
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setPreviewItem(null)}
                style={{ padding: '4px' }}
              >
                <X size={16} />
              </button>
            </div>

            <div style={{
              flex: 1,
              overflowY: 'auto',
              borderRadius: '6px',
              background: 'var(--bg-input)',
              padding: '12px',
              minHeight: '200px'
            }}>
              <PreviewContent item={previewItem} />
            </div>

            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                className="btn btn-primary"
                onClick={() => { handleDownload(previewItem); setPreviewItem(null); }}
                style={{ padding: '6px 14px', fontSize: '0.8rem' }}
              >
                <Download size={13} /> Download
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function PreviewContent({ item }) {
  const [content, setContent] = useState(null);

  useEffect(() => {
    if (!item?.fileObj) return;
    let createdUrl = null;
    const fmt = item.format.toLowerCase();

    if (['png', 'jpeg', 'jpg', 'webp'].includes(fmt)) {
      createdUrl = URL.createObjectURL(item.fileObj);
      setContent({ type: 'image', url: createdUrl });
    } else if (fmt === 'pdf') {
      createdUrl = URL.createObjectURL(item.fileObj);
      setContent({ type: 'pdf', url: createdUrl });
    } else {
      item.fileObj.text().then(t => setContent({ type: 'text', text: t })).catch(() => {
        setContent({ type: 'text', text: '[Binary file format — click download to view]' });
      });
    }

    return () => {
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [item]);

  if (!content) {
    return <div style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '20px' }}>Loading file...</div>;
  }

  if (content.type === 'image') {
    return (
      <img
        src={content.url}
        alt={item.convertedName}
        style={{ maxWidth: '100%', maxHeight: '400px', margin: '0 auto', display: 'block', borderRadius: '4px' }}
      />
    );
  }

  if (content.type === 'pdf') {
    return (
      <iframe
        src={content.url}
        title={item.convertedName}
        style={{ width: '100%', height: '400px', border: 'none', borderRadius: '4px' }}
      />
    );
  }

  return (
    <pre style={{
      fontSize: '0.78rem',
      color: 'var(--text-primary)',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      margin: 0,
      fontFamily: 'monospace'
    }}>
      {content.text}
    </pre>
  );
}
