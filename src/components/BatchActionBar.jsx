import React, { useState } from 'react';
import { useStorage } from '../context/StorageContext';
import {
  Trash2,
  X,
  RotateCcw,
  Star,
  Archive,
  FolderInput,
  Download,
  Share2,
  Eye,
  Folder,
  Layers,
  Loader2,
  Copy,
  HardDrive
} from 'lucide-react';

export function BatchActionBar() {
  const {
    selectedItems,
    clearSelection,
    batchMoveToTrash,
    batchDeletePermanently,
    batchRestoreFromTrash,
    zipSelectedFiles,
    setMoveModalTarget,
    activeCategory,
    files,
    folders,
    toggleStar,
    setActivePreview,
    setActiveShare,
    navigateToFolder,
    downloadFile,
    downloadFolderAsZip,
    downloadItemsAsZip,
    exportItemsToWindowsFolder,
    copyItemsToWindowsClipboard,
    requestConfirm,
    ensureFileBlob,
    uploadFiles,
    currentFolderId,
    addToast
  } = useStorage();

  const [mergingPdfs, setMergingPdfs] = useState(false);

  if (selectedItems.length === 0) return null;

  const isTrashView = activeCategory === 'trash';
  const isSingle = selectedItems.length === 1;

  // Single item lookup
  const singleFile = isSingle ? files.find(f => f.id === selectedItems[0]) : null;
  const singleFolder = isSingle && !singleFile ? folders.find(f => f.id === selectedItems[0]) : null;
  const singleItem = singleFile || singleFolder;
  const isSingleFolder = Boolean(singleFolder);

  // Detect if every selected item is a PDF file (enables instant multi-PDF merge)
  const selectedPdfFiles = (!isTrashView && selectedItems.length >= 2)
    ? selectedItems
      .map(id => files.find(f => f.id === id))
      .filter(f => f && (f.type === 'application/pdf' || f.name?.toLowerCase().endsWith('.pdf')))
    : [];
  const canMergeSelectedPdfs = selectedPdfFiles.length >= 2 && selectedPdfFiles.length === selectedItems.length;

  const handleMergeSelectedPdfs = async () => {
    if (!canMergeSelectedPdfs || mergingPdfs) return;
    setMergingPdfs(true);
    try {
      const { PDFDocument } = await import('pdf-lib');
      const mergedPdf = await PDFDocument.create();
      let totalPages = 0;

      for (const pdfFile of selectedPdfFiles) {
        let blob = pdfFile.blob instanceof Blob ? pdfFile.blob : null;
        if (!blob && typeof ensureFileBlob === 'function') {
          blob = await ensureFileBlob(pdfFile);
        }
        if (!(blob instanceof Blob)) {
          throw new Error(`Could not load "${pdfFile.name}" from cloud vault`);
        }
        const bytes = await blob.arrayBuffer();
        const srcPdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const copied = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
        copied.forEach(p => mergedPdf.addPage(p));
        totalPages += copied.length;
      }

      const mergedBytes = await mergedPdf.save();
      const firstBase = selectedPdfFiles[0].name.replace(/\.pdf$/i, '').slice(0, 32);
      const outName = `${firstBase}_merged_${selectedPdfFiles.length}files.pdf`;
      const outFile = new File([mergedBytes], outName, { type: 'application/pdf' });

      await uploadFiles([outFile], currentFolderId);
      clearSelection();
      if (addToast) {
        addToast(`Merged ${selectedPdfFiles.length} PDFs (${totalPages} pages) into "${outName}"`, 'success');
      }
    } catch (err) {
      if (addToast) addToast(`PDF merge failed: ${err.message}`, 'error');
    } finally {
      setMergingPdfs(false);
    }
  };

  const handleDownloadSingle = () => {
    if (downloadFile) {
      downloadFile(singleFile);
    } else if (singleFile?.blob) {
      const url = URL.createObjectURL(singleFile.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = singleFile.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  return (
    <div
      className="batch-action-bar"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        maxWidth: '92vw',
        flexWrap: 'nowrap'
      }}
    >
      {/* Selected Counter */}
      <div className="batch-count">
        <span className="batch-count-badge">{selectedItems.length}</span>
        <span className="desktop-only">selected</span>
      </div>

      <div className="vault-tool-divider" />

      {/* Action Buttons */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '2px', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {!isTrashView ? (
          <>
            {/* If exactly 1 file/folder selected */}
            {isSingle && singleItem && (
              <>
                {!isSingleFolder && (
                  <>
                    <button
                      className="vault-tool-btn"
                      onClick={() => setActivePreview(singleFile)}
                      title="Preview file"
                    >
                      <Eye size={13} />
                      <span className="desktop-only">Preview</span>
                    </button>

                    <button
                      className="vault-tool-btn"
                      onClick={handleDownloadSingle}
                      title="Download file"
                    >
                      <Download size={13} />
                      <span className="desktop-only">Download</span>
                    </button>

                    <button
                      className="vault-tool-btn"
                      onClick={() => copyItemsToWindowsClipboard([singleFile.id])}
                      title="Copy to Windows Clipboard (then Ctrl+V in Explorer)"
                    >
                      <Copy size={13} />
                      <span className="desktop-only">Copy to PC</span>
                    </button>

                    <button
                      className="vault-tool-btn"
                      onClick={() => setActiveShare(singleFile)}
                      title="Share link"
                    >
                      <Share2 size={13} />
                      <span className="desktop-only">Share</span>
                    </button>
                  </>
                )}

                {isSingleFolder && (
                  <>
                    <button
                      className="vault-tool-btn"
                      onClick={() => {
                        navigateToFolder(singleFolder.id, singleFolder.name);
                        clearSelection();
                      }}
                      title="Open folder"
                    >
                      <Folder size={13} />
                      <span>Open</span>
                    </button>

                    <button
                      className="vault-tool-btn"
                      onClick={() => downloadFolderAsZip(singleFolder)}
                      title="Download entire folder with all files as .ZIP"
                    >
                      <Download size={13} />
                      <span className="desktop-only">Download (.ZIP)</span>
                    </button>

                    <button
                      className="vault-tool-btn"
                      onClick={() => exportItemsToWindowsFolder([singleFolder.id], { moveAfter: false })}
                      title="Save full folder directly onto Windows"
                    >
                      <HardDrive size={13} />
                      <span className="desktop-only">Save to PC</span>
                    </button>

                    <button
                      className="vault-tool-btn"
                      onClick={() => copyItemsToWindowsClipboard([singleFolder.id])}
                      title="Copy full folder to Windows Clipboard (press Ctrl+V in Explorer)"
                    >
                      <Copy size={13} />
                      <span className="desktop-only">Copy to PC</span>
                    </button>
                  </>
                )}

                <button
                  className="vault-tool-btn is-icon"
                  onClick={() => toggleStar(singleItem.id, isSingleFolder)}
                  style={{ color: singleItem.starred ? '#f59e0b' : undefined }}
                  title={singleItem.starred ? 'Remove Star' : 'Add Star'}
                >
                  <Star size={13} fill={singleItem.starred ? '#f59e0b' : 'none'} />
                </button>
              </>
            )}

            {/* If multiple items selected */}
            {!isSingle && (
              <>
                <button
                  className="vault-tool-btn"
                  onClick={() => downloadItemsAsZip(selectedItems)}
                  title="Download all selected files & folders as .ZIP"
                >
                  <Download size={13} />
                  <span>Download (.ZIP)</span>
                </button>

                <button
                  className="vault-tool-btn"
                  onClick={() => exportItemsToWindowsFolder(selectedItems, { moveAfter: false })}
                  title="Save selected items directly to a Windows folder"
                >
                  <HardDrive size={13} />
                  <span className="desktop-only">Save to PC</span>
                </button>

                <button
                  className="vault-tool-btn"
                  onClick={() => copyItemsToWindowsClipboard(selectedItems)}
                  title="Copy selected items to Windows Clipboard (Ctrl+V in Explorer)"
                >
                  <Copy size={13} />
                  <span className="desktop-only">Copy to PC</span>
                </button>

                <button
                  className="vault-tool-btn"
                  onClick={() => zipSelectedFiles()}
                  title="Save selected items into a new .ZIP inside your Vault"
                >
                  <Archive size={13} />
                  <span className="desktop-only">Zip in Vault</span>
                </button>
              </>
            )}

            {canMergeSelectedPdfs && (
              <button
                className="vault-tool-btn"
                onClick={handleMergeSelectedPdfs}
                disabled={mergingPdfs}
                title={`Merge ${selectedPdfFiles.length} selected PDFs into one document`}
                style={{ color: '#ef4444', fontWeight: 600 }}
              >
                {mergingPdfs ? <Loader2 size={13} className="spin" /> : <Layers size={13} />}
                <span>{mergingPdfs ? 'Merging...' : 'Merge PDFs'}</span>
              </button>
            )}

            {/* Common: Move to folder */}
            <button
              className="vault-tool-btn"
              onClick={() => setMoveModalTarget(selectedItems)}
              title="Move items to another folder"
            >
              <FolderInput size={13} />
              <span>Move</span>
            </button>

            {/* Common: Move to trash */}
            <button
              className="vault-tool-btn is-danger"
              onClick={() => batchMoveToTrash()}
              title="Move to trash"
            >
              <Trash2 size={13} />
              <span>Trash</span>
            </button>
          </>
        ) : (
          /* Trash View Actions */
          <>
            {isSingle && singleFile && (
              <button
                className="vault-tool-btn"
                onClick={() => setActivePreview(singleFile)}
                title="Preview file in Trash"
              >
                <Eye size={13} />
                <span>Preview</span>
              </button>
            )}

            {isSingle && singleFolder && (
              <button
                className="vault-tool-btn"
                onClick={() => {
                  navigateToFolder(singleFolder.id, singleFolder.name, 'trash');
                  clearSelection();
                }}
                title="Preview folder contents in Trash"
              >
                <Folder size={13} />
                <span>Preview Folder</span>
              </button>
            )}

            <button
              className="vault-tool-btn"
              onClick={() => batchRestoreFromTrash()}
              title="Restore to vault"
            >
              <RotateCcw size={13} />
              <span>Restore</span>
            </button>

            <button
              className="vault-tool-btn is-danger"
              onClick={() =>
                requestConfirm({
                  title: 'Delete Selected Items Permanently',
                  message: `Are you sure you want to permanently delete ${selectedItems.length} selected item(s)? This action cannot be undone.`,
                  confirmText: 'Delete Permanently',
                  danger: true,
                  onConfirm: () => batchDeletePermanently()
                })
              }
              title="Delete permanently"
            >
              <Trash2 size={13} />
              <span>Delete Permanently</span>
            </button>
          </>
        )}

        <div className="vault-tool-divider" />

        <button
          className="vault-tool-btn is-icon"
          onClick={clearSelection}
          title="Clear Selection"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
