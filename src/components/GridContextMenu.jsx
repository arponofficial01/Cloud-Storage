import React, { useLayoutEffect, useEffect, useRef, useState } from 'react';
import { useStorage } from '../context/StorageContext';
import {
  FolderPlus,
  FilePlus,
  UploadCloud,
  FolderInput,
  Archive,
  Trash2,
  X,
  CheckSquare,
  ArrowUpDown,
  LayoutGrid,
  List,
  RefreshCw,
  HardDrive,
  RotateCcw,
  Download,
  Copy
} from 'lucide-react';

export function GridContextMenu({ position, onClose }) {
  const {
    activeCategory,
    selectedItems,
    displayedFolders,
    displayedFiles,
    setIsNewFolderOpen,
    setIsUploadOpen,
    setIsDriveModalOpen,
    setMoveModalTarget,
    zipSelectedFiles,
    downloadItemsAsZip,
    exportItemsToWindowsFolder,
    copyItemsToWindowsClipboard,
    batchMoveToTrash,
    batchRestoreFromTrash,
    batchDeletePermanently,
    clearSelection,
    selectAllDisplayedItems,
    sortBy,
    setSortBy,
    sortOrder,
    setSortOrder,
    viewMode,
    setViewMode,
    reloadVault,
    requestConfirm
  } = useStorage();

  const menuRef = useRef(null);
  const [coords, setCoords] = useState(null);

  useLayoutEffect(() => {
    if (!position) {
      setCoords(null);
      return;
    }
    const { x, y } = position;
    const el = menuRef.current;
    if (!el) {
      setCoords({ left: x, top: y });
      return;
    }
    const rect = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    const top = y + rect.height > window.innerHeight - 8
      ? Math.max(8, y - rect.height)
      : Math.max(8, y);
    setCoords({ left, top });
  }, [position, activeCategory, selectedItems.length, viewMode, sortBy, sortOrder]);

  useEffect(() => {
    if (!position) return undefined;

    const handleMouseDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        onClose();
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    const handleDismiss = () => onClose();

    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('blur', handleDismiss);
    return () => {
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('blur', handleDismiss);
    };
  }, [position, onClose]);

  if (!position) return null;

  const isTrashView = activeCategory === 'trash';
  const isStarredView = activeCategory === 'starred';
  const allDisplayedIds = [...displayedFolders, ...displayedFiles].map(i => i.id);
  const totalDisplayed = allDisplayedIds.length;
  const allSelected = totalDisplayed > 0 && allDisplayedIds.every(id => selectedItems.includes(id));

  const runAction = (fn) => {
    if (typeof fn === 'function') fn();
    onClose();
  };

  const handleSortClick = (key) => {
    if (sortBy === key) {
      setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(key);
      setSortOrder(key === 'name' ? 'asc' : 'desc');
    }
    onClose();
  };

  return (
    <div
      ref={menuRef}
      className="vault-context-menu"
      style={{
        left: coords ? coords.left : position.x,
        top: coords ? coords.top : position.y
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {!isTrashView ? (
        <>
          {!isStarredView && (
            <>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => setIsNewFolderOpen('folder'))}
              >
                <FolderPlus size={14} color="var(--accent-primary)" />
                <span>New Folder</span>
              </button>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => setIsNewFolderOpen('file'))}
              >
                <FilePlus size={14} color="var(--accent-emerald)" />
                <span>New Document</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => setIsUploadOpen(true))}
          >
            <UploadCloud size={14} color="var(--accent-primary)" />
            <span>Upload Files…</span>
          </button>

          {selectedItems.length > 0 && (
            <>
              <div className="vault-context-sep" />
              <div className="vault-context-label">{selectedItems.length} selected</div>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => downloadItemsAsZip(selectedItems))}
              >
                <Download size={14} color="var(--accent-primary)" />
                <span>Download (.ZIP)</span>
              </button>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => { onClose(); exportItemsToWindowsFolder(selectedItems, { moveAfter: false }); }}
              >
                <HardDrive size={14} color="var(--accent-emerald)" />
                <span>Save to Windows Folder…</span>
              </button>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => copyItemsToWindowsClipboard(selectedItems))}
              >
                <Copy size={14} />
                <span>Copy to Windows (Ctrl+V)</span>
              </button>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => setMoveModalTarget(selectedItems))}
              >
                <FolderInput size={14} />
                <span>Move to…</span>
              </button>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => zipSelectedFiles())}
              >
                <Archive size={14} />
                <span>Compress to ZIP</span>
              </button>
              <button
                type="button"
                className="vault-context-item is-danger"
                onClick={() => runAction(() => batchMoveToTrash())}
              >
                <Trash2 size={14} />
                <span>Move to Trash</span>
              </button>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => clearSelection())}
              >
                <X size={14} />
                <span>Clear Selection</span>
              </button>
            </>
          )}

          <div className="vault-context-sep" />
          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => selectAllDisplayedItems())}
          >
            <CheckSquare size={14} />
            <span>{allSelected ? 'Deselect All' : 'Select All'}</span>
          </button>

          <div className="vault-context-sep" />
          <div className="vault-context-label">Sort by</div>
          {[
            { key: 'name', label: 'Name' },
            { key: 'date', label: 'Newest' },
            { key: 'size', label: 'Size' }
          ].map(item => (
            <button
              key={item.key}
              type="button"
              className="vault-context-item"
              onClick={() => handleSortClick(item.key)}
            >
              <ArrowUpDown size={14} />
              <span>{item.label}</span>
              {sortBy === item.key && (
                <span className="ctx-check">{sortOrder === 'asc' ? '↑' : '↓'}</span>
              )}
            </button>
          ))}

          <div className="vault-context-sep" />
          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => setViewMode(viewMode === 'grid' ? 'list' : 'grid'))}
          >
            {viewMode === 'grid' ? <List size={14} /> : <LayoutGrid size={14} />}
            <span>{viewMode === 'grid' ? 'Switch to List View' : 'Switch to Grid View'}</span>
          </button>
          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => reloadVault())}
          >
            <RefreshCw size={14} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => setIsDriveModalOpen(true))}
          >
            <HardDrive size={14} color="var(--accent-emerald)" />
            <span>Mount Z: Drive</span>
          </button>
        </>
      ) : (
        <>
          {selectedItems.length > 0 && (
            <>
              <button
                type="button"
                className="vault-context-item"
                onClick={() => runAction(() => batchRestoreFromTrash())}
              >
                <RotateCcw size={14} color="var(--accent-emerald)" />
                <span>Restore Selected</span>
              </button>
              <button
                type="button"
                className="vault-context-item is-danger"
                onClick={() =>
                  runAction(() =>
                    requestConfirm({
                      title: 'Delete Selected Items Permanently',
                      message: `Are you sure you want to permanently delete ${selectedItems.length} selected item(s)? This action cannot be undone.`,
                      confirmText: 'Delete Permanently',
                      danger: true,
                      onConfirm: () => batchDeletePermanently()
                    })
                  )
                }
              >
                <Trash2 size={14} />
                <span>Delete Selected Permanently</span>
              </button>
              <div className="vault-context-sep" />
            </>
          )}

          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => selectAllDisplayedItems())}
          >
            <CheckSquare size={14} />
            <span>{allSelected ? 'Deselect All' : 'Select All'}</span>
          </button>

          {totalDisplayed > 0 && (
            <button
              type="button"
              className="vault-context-item is-danger"
              onClick={() =>
                runAction(() =>
                  requestConfirm({
                    title: 'Empty Trash Permanently',
                    message: `Are you sure you want to permanently delete all ${totalDisplayed} item(s) in Trash? This action cannot be undone.`,
                    confirmText: 'Empty Trash',
                    danger: true,
                    onConfirm: async () => {
                      await batchDeletePermanently(allDisplayedIds);
                    }
                  })
                )
              }
            >
              <Trash2 size={14} />
              <span>Empty Trash</span>
            </button>
          )}

          <div className="vault-context-sep" />
          <button
            type="button"
            className="vault-context-item"
            onClick={() => runAction(() => reloadVault())}
          >
            <RefreshCw size={14} />
            <span>Refresh</span>
          </button>
        </>
      )}
    </div>
  );
}
