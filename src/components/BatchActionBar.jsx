import React from 'react';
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
  Folder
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
    requestConfirm
  } = useStorage();

  if (selectedItems.length === 0) return null;

  const isTrashView = activeCategory === 'trash';
  const isSingle = selectedItems.length === 1;

  // Single item lookup
  const singleFile = isSingle ? files.find(f => f.id === selectedItems[0]) : null;
  const singleFolder = isSingle && !singleFile ? folders.find(f => f.id === selectedItems[0]) : null;
  const singleItem = singleFile || singleFolder;
  const isSingleFolder = Boolean(singleFolder);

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
                      onClick={() => setActiveShare(singleFile)}
                      title="Share link"
                    >
                      <Share2 size={13} />
                      <span className="desktop-only">Share</span>
                    </button>
                  </>
                )}

                {isSingleFolder && (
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
              <button
                className="vault-tool-btn"
                onClick={() => zipSelectedFiles()}
                title="Compress selected into .ZIP"
              >
                <Archive size={13} />
                <span>Zip (.ZIP)</span>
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
