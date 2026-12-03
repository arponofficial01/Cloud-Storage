import React, { useState, useEffect, useMemo, useCallback, lazy, Suspense } from 'react';
import { useStorage } from '../context/StorageContext';
import { RenameModal } from './RenameModal';
import { ItemMenu } from './ItemMenu';
import { getFileColorStyle } from '../utils/fileTypeStyles';
import {
  renderPdfPageToDataUrl,
  parseDocxBlob,
  parseLegacyWordBlob,
  parseSpreadsheetBlob,
  parsePptxBlob,
  parseZipArchiveBlob
} from '../utils/documentParser';
import {
  getCachedThumbUrlSync,
  getCachedThumbUrlAsync,
  generateAndCacheThumb
} from '../utils/thumbnailCache';

const MediaEditorModal = lazy(() => import('./MediaEditorModal').then(m => ({ default: m.MediaEditorModal })));
const DocumentEditorModal = lazy(() => import('./DocumentEditorModal').then(m => ({ default: m.DocumentEditorModal })));
import {
  Folder,
  FolderPlus,
  FilePlus,
  FileText,
  Image as ImageIcon,
  Star,
  MoreVertical,
  Play,
  Check,
  File,
  Search,
  UploadCloud,
  HardDrive,
  ArrowUpRight,
  Loader2
} from 'lucide-react';

// Lightweight in-memory card preview cache keyed by id:size:updatedAt
const cardPreviewCache = new Map();

function getServerThumbUrl(file) {
  if (typeof window === 'undefined') return null;
  if (/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname)) return null;
  if (!file || file.category !== 'image' || file.blob instanceof Blob) return null;
  if (!file.isChunked && file.telegramFileId) {
    const rangeQs =
      Number.isFinite(file.packOffset) && Number.isFinite(file.packLength) && file.packLength > 0
        ? `&start=${file.packOffset}&end=${file.packOffset + file.packLength - 1}`
        : '';
    return `/api/telegram-file?fileId=${encodeURIComponent(file.telegramFileId)}${rangeQs}&thumb=1&w=380`;
  }
  if (file.isChunked && Array.isArray(file.parts) && file.parts.length > 0 && file.parts.length <= 8) {
    const partIds = [...file.parts]
      .sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0))
      .map(p => p?.fileId)
      .filter(Boolean);
    if (partIds.length > 0) {
      return `/api/telegram-file?fileIds=${encodeURIComponent(partIds.join(','))}&thumb=1&w=380`;
    }
  }
  return null;
}

// Bounded CPU decode queue (max 2 concurrent) so folders with 100+ PDFs/DOCXs/ZIPs stay 60 FPS
const cardDecodeQueue = [];
let activeCardDecodes = 0;
function enqueueCardDecodeTask(taskFn) {
  return new Promise((resolve, reject) => {
    cardDecodeQueue.push({ taskFn, resolve, reject });
    const pump = () => {
      while (activeCardDecodes < 2 && cardDecodeQueue.length > 0) {
        const next = cardDecodeQueue.shift();
        activeCardDecodes++;
        Promise.resolve()
          .then(next.taskFn)
          .then(next.resolve, next.reject)
          .finally(() => {
            activeCardDecodes = Math.max(0, activeCardDecodes - 1);
            setTimeout(pump, 0);
          });
      }
    };
    pump();
  });
}

export function FileGrid() {
  const {
    displayedFolders,
    displayedFiles,
    files,
    folders,
    activeCategory,
    setActiveCategory,
    currentFolderId,
    folderPath,
    setIsUploadOpen,
    setIsNewFolderOpen,
    setIsDriveModalOpen,
    bridgeConnected,
    uploadFiles,
    downloadFile,
    searchQuery,
    setSearchQuery,
    selectedItems,
    toggleSelectItem,
    selectItemsRange,
    toggleStar,
    setActivePreview,
    setActiveShare,
    setActiveAudioTrack,
    navigateToFolder,
    moveItemsToFolder,
    addToast,
    ensureCardBlob,
    getFileDragDownloadInfo,
    initialSyncDone
  } = useStorage();

  const [visibleCount, setVisibleCount] = useState(48);
  const [activeMenuId, setActiveMenuId] = useState(null);
  const [renameTarget, setRenameTarget] = useState(null);
  const [editorTarget, setEditorTarget] = useState(null);
  const [docEditorTarget, setDocEditorTarget] = useState(null);
  const [isEmptyDropOver, setIsEmptyDropOver] = useState(false);
  const lastSelectedIdRef = React.useRef(null);
  const selectedItemsRef = React.useRef(selectedItems);
  selectedItemsRef.current = selectedItems;
  const loadMoreGridRef = React.useRef(null);

  const selectedItemsSet = useMemo(() => new Set(selectedItems), [selectedItems]);
  const filesToRender = useMemo(() => displayedFiles.slice(0, visibleCount), [displayedFiles, visibleCount]);
  const hasMore = displayedFiles.length > visibleCount;

  const getDragIds = useCallback((itemId) => (
    selectedItemsRef.current.includes(itemId) ? selectedItemsRef.current : [itemId]
  ), []);

  useEffect(() => {
    const el = loadMoreGridRef.current;
    if (!hasMore || !el || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some(e => e.isIntersecting)) {
          setVisibleCount(prev => prev + 48);
        }
      },
      { rootMargin: '500px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMore, visibleCount]);

  const orderedItemIds = useMemo(
    () => [...displayedFolders.map(fd => fd.id), ...filesToRender.map(fl => fl.id)],
    [displayedFolders, filesToRender]
  );

  const handleToggleSelectWithShift = useCallback((id, shiftKey) => {
    if (shiftKey && lastSelectedIdRef.current && typeof selectItemsRange === 'function') {
      const startIdx = orderedItemIds.indexOf(lastSelectedIdRef.current);
      const endIdx = orderedItemIds.indexOf(id);
      if (startIdx !== -1 && endIdx !== -1) {
        const [from, to] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
        selectItemsRange(orderedItemIds.slice(from, to + 1));
        lastSelectedIdRef.current = id;
        return;
      }
    }
    toggleSelectItem(id);
    lastSelectedIdRef.current = id;
  }, [orderedItemIds, selectItemsRange, toggleSelectItem]);

  // Single O(files + folders) pass for all folder child counts
  const folderChildCountMap = useMemo(() => {
    const counts = new Map();
    const trashMode = activeCategory === 'trash';
    for (const f of files) {
      if (!f?.folderId) continue;
      if (!trashMode && f.inTrash) continue;
      const k = String(f.folderId);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    for (const fd of folders) {
      if (!fd?.parentId) continue;
      if (!trashMode && fd.inTrash) continue;
      const k = String(fd.parentId);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    return counts;
  }, [files, folders, activeCategory]);

  // Reset window count when category or folder changes
  useEffect(() => {
    setVisibleCount(48);
  }, [activeCategory, currentFolderId]);

  // Global click outside to dismiss context menus
  useEffect(() => {
    const handleWindowClick = () => setActiveMenuId(null);
    window.addEventListener('click', handleWindowClick);
    return () => window.removeEventListener('click', handleWindowClick);
  }, []);

  const handleDownload = useCallback((file) => {
    if (downloadFile) {
      downloadFile(file);
    } else if (file?.blob) {
      const url = URL.createObjectURL(file.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }, [downloadFile]);

  const handleRenameFolder = useCallback((folder) => {
    setRenameTarget({ item: folder, isFolder: true });
  }, []);

  const handleRenameFile = useCallback((file) => {
    setRenameTarget({ item: file, isFolder: false });
  }, []);

  const handleEditMediaFile = useCallback((file) => {
    setEditorTarget(file);
  }, []);

  const handleEditDocFile = useCallback((file) => {
    setDocEditorTarget(file);
  }, []);

  const handleOpenConverter = useCallback(() => {
    setActiveCategory('converter');
  }, [setActiveCategory]);

  const handleEmptyFolderDrop = (e) => {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      uploadFiles(e.dataTransfer.files);
    }
  };

  if (displayedFolders.length === 0 && displayedFiles.length === 0) {
    if (!initialSyncDone && (!searchQuery || !searchQuery.trim())) {
      return (
        <div style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '340px',
          padding: '48px 20px',
          textAlign: 'center',
          background: 'var(--bg-surface)',
          borderRadius: 'var(--radius-lg)',
          border: '1px solid var(--border-subtle)'
        }}>
          <Loader2 size={28} color="var(--accent-primary)" className="spin" style={{ marginBottom: '12px' }} />
          <div style={{ fontSize: '0.92rem', fontWeight: 600, color: 'var(--text-primary)' }}>
            Syncing your cloud vault...
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '4px' }}>
            Loading your folders and files from Cloud Vault
          </div>
        </div>
      );
    }

    if (searchQuery && searchQuery.trim()) {
      return (
        <div style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '56px 20px',
          textAlign: 'center',
          background: 'var(--bg-surface)',
          borderRadius: 'var(--radius-lg)',
          border: '1px solid var(--border-subtle)'
        }}>
          <div style={{
            width: '54px',
            height: '54px',
            borderRadius: '50%',
            background: 'var(--bg-input)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            marginBottom: '14px',
            color: 'var(--text-muted)'
          }}>
            <Search size={24} />
          </div>
          <h3 style={{ fontSize: '1.02rem', fontWeight: 600, marginBottom: '6px', color: 'var(--text-primary)' }}>
            No matching files or folders
          </h3>
          <p style={{ fontSize: '0.84rem', color: 'var(--text-muted)', maxWidth: '360px', marginBottom: '18px' }}>
            Nothing matched &ldquo;{searchQuery.trim()}&rdquo; in this view.
          </p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setSearchQuery('')}
            style={{ padding: '8px 16px', borderRadius: '8px', fontWeight: 600, fontSize: '0.82rem' }}
          >
            Clear Search
          </button>
        </div>
      );
    }

    const isInsideFolder = currentFolderId !== null;
    const currentFolderName = isInsideFolder
      ? (folderPath || []).slice(-1)[0]?.name || 'Folder'
      : null;
    return (
      <div
        className={`vault-empty-dropzone ${isEmptyDropOver ? 'is-drag-over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!isEmptyDropOver) setIsEmptyDropOver(true);
        }}
        onDragLeave={() => setIsEmptyDropOver(false)}
        onDrop={(e) => {
          setIsEmptyDropOver(false);
          handleEmptyFolderDrop(e);
        }}
      >
        <div className="vault-empty-emblem">
          <Folder size={28} fill={isInsideFolder ? 'rgba(99,102,241,0.35)' : 'rgba(99,102,241,0.12)'} />
        </div>
        {isInsideFolder ? (
          <>
            <h3 style={{ fontSize: '1.08rem', fontWeight: 600, marginBottom: '6px', color: 'var(--text-primary)' }}>
              &ldquo;{currentFolderName}&rdquo; is ready
            </h3>
            <p style={{ fontSize: '0.84rem', color: 'var(--text-muted)', maxWidth: '380px', marginBottom: '22px' }}>
              Drag &amp; drop files anywhere here, or start with a quick action below.
            </p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <button
                className="btn btn-primary"
                onClick={() => setIsUploadOpen(true)}
                style={{ padding: '8px 18px', borderRadius: '8px', fontWeight: 600, fontSize: '0.82rem', gap: '6px' }}
              >
                <UploadCloud size={14} />
                <span>Upload into &ldquo;{currentFolderName}&rdquo;</span>
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => setIsNewFolderOpen('file')}
                style={{ padding: '8px 14px', borderRadius: '8px', fontWeight: 600, fontSize: '0.82rem', gap: '6px' }}
              >
                <FilePlus size={14} color="var(--accent-emerald)" />
                <span>New Document</span>
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => setIsNewFolderOpen('folder')}
                style={{ padding: '8px 14px', borderRadius: '8px', fontWeight: 600, fontSize: '0.82rem', gap: '6px' }}
              >
                <FolderPlus size={14} color="var(--accent-primary)" />
                <span>New Subfolder</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <h3 style={{ fontSize: '1.08rem', marginBottom: '6px', fontWeight: 600, color: 'var(--text-primary)' }}>
              {activeCategory === 'trash'
                ? 'Trash is empty'
                : activeCategory === 'starred'
                  ? 'No starred items yet'
                  : 'Your cloud vault is ready'}
            </h3>
            <p style={{ fontSize: '0.84rem', color: 'var(--text-muted)', maxWidth: '420px', marginBottom: activeCategory !== 'trash' && activeCategory !== 'starred' ? '22px' : '0' }}>
              {activeCategory === 'trash'
                ? 'Trash is completely empty.'
                : activeCategory === 'starred'
                  ? 'Star important files or folders to access them quickly here.'
                  : 'Drag and drop files anywhere, or pick a quick action below.'}
            </p>
            {activeCategory === 'all' ? (
              <div className="vault-quick-grid">
                {[
                  {
                    key: 'upload',
                    title: 'Upload Files',
                    desc: 'Fast multi-device cloud sync',
                    icon: UploadCloud,
                    color: 'var(--accent-primary)',
                    bg: 'rgba(99, 102, 241, 0.14)',
                    border: 'rgba(99, 102, 241, 0.28)',
                    onClick: () => setIsUploadOpen(true)
                  },
                  {
                    key: 'folder',
                    title: 'New Folder',
                    desc: 'Organize vault directories',
                    icon: FolderPlus,
                    color: 'var(--accent-cyan)',
                    bg: 'rgba(6, 182, 212, 0.14)',
                    border: 'rgba(6, 182, 212, 0.28)',
                    onClick: () => setIsNewFolderOpen('folder')
                  },
                  {
                    key: 'doc',
                    title: 'New Document',
                    desc: 'Notes, markdown or code',
                    icon: FilePlus,
                    color: '#f59e0b',
                    bg: 'rgba(245, 158, 11, 0.14)',
                    border: 'rgba(245, 158, 11, 0.28)',
                    onClick: () => setIsNewFolderOpen('file')
                  },
                  {
                    key: 'drive',
                    title: 'Mount Z: Drive',
                    desc: bridgeConnected ? 'Desktop drive connected' : 'Open inside Windows PC',
                    icon: HardDrive,
                    color: 'var(--accent-emerald)',
                    bg: 'rgba(16, 185, 129, 0.14)',
                    border: 'rgba(16, 185, 129, 0.28)',
                    onlineDot: Boolean(bridgeConnected),
                    onClick: () => typeof setIsDriveModalOpen === 'function' && setIsDriveModalOpen(true)
                  }
                ].map(card => {
                  const CardIcon = card.icon;
                  return (
                    <button
                      key={card.key}
                      type="button"
                      className="vault-quick-card"
                      onClick={card.onClick}
                    >
                      <div className="vault-quick-card-top">
                        <span
                          className="vault-quick-icon"
                          style={{
                            color: card.color,
                            background: card.bg,
                            border: `1px solid ${card.border}`
                          }}
                        >
                          <CardIcon size={17} />
                        </span>
                        <ArrowUpRight size={14} className="vault-quick-arrow" />
                      </div>
                      <div style={{ width: '100%' }}>
                        <div className="vault-quick-title">
                          <span>{card.title}</span>
                          {card.onlineDot && (
                            <span
                              title="Local PC Bridge Active"
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '50%',
                                background: '#10b981',
                                boxShadow: '0 0 6px #10b981',
                                flexShrink: 0
                              }}
                            />
                          )}
                        </div>
                        <span className="vault-quick-desc">{card.desc}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : activeCategory !== 'trash' && activeCategory !== 'starred' && (
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                <button
                  className="btn btn-secondary"
                  onClick={() => setIsNewFolderOpen('folder')}
                  style={{ padding: '7px 14px', borderRadius: '8px', fontWeight: 600, fontSize: '0.8rem', gap: '6px' }}
                >
                  <FolderPlus size={14} color="var(--accent-primary)" />
                  <span>New Folder</span>
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={() => setIsNewFolderOpen('file')}
                  style={{ padding: '7px 14px', borderRadius: '8px', fontWeight: 600, fontSize: '0.8rem', gap: '6px' }}
                >
                  <FilePlus size={14} color="var(--accent-emerald)" />
                  <span>New Document / File</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="vault-file-grid">
        {/* Folders */}
        {displayedFolders.map(folder => (
          <MemoizedFolderCard
            key={folder.id}
            folder={folder}
            childCount={folderChildCountMap.get(String(folder.id)) || 0}
            isSelected={selectedItemsSet.has(folder.id)}
            isMenuOpen={activeMenuId === folder.id}
            setActiveMenuId={setActiveMenuId}
            onRename={handleRenameFolder}
            onToggleSelect={handleToggleSelectWithShift}
            onToggleStar={toggleStar}
            onNavigateFolder={navigateToFolder}
            onMoveItems={moveItemsToFolder}
            onUploadFiles={uploadFiles}
            onAddToast={addToast}
            getDragIds={getDragIds}
          />
        ))}

        {/* Files */}
        {filesToRender.map(file => (
          <MemoizedFileGridCard
            key={file.id}
            file={file}
            isSelected={selectedItemsSet.has(file.id)}
            isMenuOpen={activeMenuId === file.id}
            setActiveMenuId={setActiveMenuId}
            onRename={handleRenameFile}
            onEditMedia={handleEditMediaFile}
            onEditDoc={handleEditDocFile}
            onConvert={handleOpenConverter}
            onDownload={handleDownload}
            onToggleSelect={handleToggleSelectWithShift}
            onToggleStar={toggleStar}
            onPreview={setActivePreview}
            onShare={setActiveShare}
            onPlayAudio={setActiveAudioTrack}
            onEnsureCardBlob={ensureCardBlob}
            getDragIds={getDragIds}
            getFileDragDownloadInfo={getFileDragDownloadInfo}
          />
        ))}
      </div>

      {hasMore && (
        <div ref={loadMoreGridRef} style={{ display: 'flex', justifyContent: 'center', margin: '24px 0' }}>
          <button
            className="btn btn-secondary"
            onClick={() => setVisibleCount(prev => prev + 48)}
            style={{ padding: '10px 24px', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '700' }}
          >
            Load More Files ({displayedFiles.length - visibleCount} remaining)
          </button>
        </div>
      )}

      <RenameModal
        item={renameTarget?.item}
        isFolder={renameTarget?.isFolder}
        onClose={() => setRenameTarget(null)}
      />

      {Boolean(editorTarget) && (
        <Suspense fallback={null}>
          <MediaEditorModal
            file={editorTarget}
            isOpen={Boolean(editorTarget)}
            onClose={() => setEditorTarget(null)}
          />
        </Suspense>
      )}

      {Boolean(docEditorTarget) && (
        <Suspense fallback={null}>
          <DocumentEditorModal
            file={docEditorTarget}
            isOpen={Boolean(docEditorTarget)}
            onClose={() => setDocEditorTarget(null)}
          />
        </Suspense>
      )}
    </>
  );
}

const MemoizedFolderCard = React.memo(FolderCard);
const MemoizedFileGridCard = React.memo(FileGridCard);

function FolderCard({
  folder,
  childCount,
  isSelected,
  isMenuOpen,
  setActiveMenuId,
  onRename,
  onToggleSelect,
  onToggleStar,
  onNavigateFolder,
  onMoveItems,
  onUploadFiles,
  onAddToast,
  getDragIds
}) {
  const [isDragOver, setIsDragOver] = useState(false);
  const totalContents = childCount;

  const handleCardClick = (e) => {
    e.stopPropagation();
    if (typeof onNavigateFolder === 'function') {
      onNavigateFolder(folder.id, folder.name);
    }
  };

  const handleDragStart = (e) => {
    const dragIds = getDragIds(folder.id);
    e.dataTransfer.setData('application/json', JSON.stringify({ type: 'vault-items', itemIds: dragIds }));
    e.dataTransfer.effectAllowed = 'copyMove';
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  };

  const handleDrop = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (folder.inTrash) return;

    const raw = e.dataTransfer.getData('application/json');
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (data.type === 'vault-items' && Array.isArray(data.itemIds)) {
          const moveIds = data.itemIds.filter(id => id !== folder.id);
          if (moveIds.length > 0) {
            await onMoveItems(moveIds, folder.id);
          }
          return;
        }
      } catch {
        // Fallback
      }
    }

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await onUploadFiles(e.dataTransfer.files, folder.id);
      onAddToast(`Uploaded ${e.dataTransfer.files.length} file(s) into "${folder.name}"`, 'success');
    }
  };

  const folderColor = folder.color || '#6366f1';

  return (
    <div
      className="glass-panel vault-folder-card"
      onClick={handleCardClick}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setActiveMenuId(folder.id);
      }}
      draggable={!folder.inTrash}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        borderRadius: 'var(--radius-md)',
        padding: '14px',
        position: 'relative',
        cursor: 'pointer',
        transition: 'all 0.16s ease',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        border: isDragOver
          ? '2px dashed var(--accent-emerald, #10b981)'
          : isSelected
          ? '2px solid var(--accent-primary)'
          : '1px solid var(--border-subtle)',
        background: isDragOver
          ? 'rgba(16, 185, 129, 0.12)'
          : isSelected
          ? 'rgba(99, 102, 241, 0.14)'
          : 'var(--bg-surface)',
        minHeight: '140px',
        zIndex: isMenuOpen ? 50 : 1,
        overflow: 'visible'
      }}
    >
      {/* Top Header: Select Checkbox & Actions */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
        <div
          onClick={(e) => { e.stopPropagation(); onToggleSelect(folder.id, e.shiftKey); }}
          style={{
            width: '18px',
            height: '18px',
            borderRadius: '50%',
            border: isSelected ? '2px solid var(--accent-primary)' : '2px solid var(--border-subtle)',
            background: isSelected ? 'var(--accent-primary)' : 'transparent',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer'
          }}
        >
          {isSelected && <Check size={11} color="#ffffff" />}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          {!folder.inTrash && (
            <button
              className="vault-card-action-btn"
              onClick={(e) => { e.stopPropagation(); onToggleStar(folder.id, true); }}
              style={{ background: 'none', border: 'none', color: folder.starred ? '#f59e0b' : 'var(--text-muted)', cursor: 'pointer', padding: '3px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <Star size={15} fill={folder.starred ? '#f59e0b' : 'none'} />
            </button>
          )}

          <div style={{ position: 'relative' }}>
            <button
              className="vault-card-action-btn"
              onClick={(e) => { e.stopPropagation(); setActiveMenuId(isMenuOpen ? null : folder.id); }}
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: '3px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <MoreVertical size={16} />
            </button>

            {isMenuOpen && (
              <ItemMenu
                item={folder}
                isFolder={true}
                onClose={() => setActiveMenuId(null)}
                onRename={() => onRename(folder)}
                onOpenFolder={() => onNavigateFolder(folder.id, folder.name)}
              />
            )}
          </div>
        </div>
      </div>

      {/* Prominent Clean Folder Icon */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', margin: '4px 0 10px 0' }}>
        <div style={{
          width: '46px',
          height: '46px',
          borderRadius: '12px',
          background: `${folderColor}1f`,
          color: folderColor,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: `1px solid ${folderColor}33`,
          flexShrink: 0
        }}>
          <Folder size={26} fill={folderColor} />
        </div>

        <div style={{ overflow: 'hidden' }}>
          <div style={{ fontWeight: '700', fontSize: '0.94rem', color: 'var(--text-primary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
            {folder.name}
          </div>
          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
            {totalContents} item{totalContents !== 1 ? 's' : ''} &bull; Folder
          </div>
        </div>
      </div>

      {/* Drag & Drop Feedback or Clean Footer */}
      {isDragOver && (
        <div style={{
          fontSize: '0.72rem',
          paddingTop: '6px',
          borderTop: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          color: 'var(--accent-emerald)',
          fontWeight: 600
        }}>
          <span>&darr; Drop to move inside</span>
        </div>
      )}
    </div>
  );
}

function FileGridCard({
  file,
  isSelected,
  isMenuOpen,
  setActiveMenuId,
  onRename,
  onEditMedia,
  onEditDoc,
  onConvert: _onConvert,
  onDownload,
  onToggleSelect,
  onToggleStar,
  onPreview,
  onShare,
  onPlayAudio,
  onEnsureCardBlob,
  getDragIds,
  getFileDragDownloadInfo
}) {
  const [serverThumbFailed, setServerThumbFailed] = useState(false);
  const directServerThumb = !serverThumbFailed ? getServerThumbUrl(file) : null;
  const [thumbUrl, setThumbUrl] = useState(() => getCachedThumbUrlSync(file) || getServerThumbUrl(file));
  const [isHydratingThumb, setIsHydratingThumb] = useState(false);
  const [docSnippet, setDocSnippet] = useState(null);
  const [isInView, setIsInView] = useState(false);
  const cardRef = React.useRef(null);
  const isInViewRef = React.useRef(false);

  useEffect(() => {
    setServerThumbFailed(false);
  }, [file.id, file.telegramFileId]);

  const ext = file.name?.split('.').pop()?.toLowerCase() || '';
  const fileStyle = getFileColorStyle(file);

  const isPdf = ext === 'pdf' || file.type === 'application/pdf';
  const isDoc = ['doc', 'docx', 'rtf', 'odt'].includes(ext);
  const isSheet = ['csv', 'tsv', 'xlsx', 'xls', 'ods'].includes(ext);
  const isPptx = ['ppt', 'pptx', 'odp'].includes(ext);
  const isZipArchive = ext === 'zip' || ext === 'jar' || ext === 'epub';
  const isText = ['txt', 'md', 'markdown', 'log'].includes(ext);
  const isCode = file.category === 'code' || ['js', 'jsx', 'ts', 'tsx', 'css', 'scss', 'json', 'py', 'java', 'cpp', 'c', 'h', 'php', 'sql', 'sh', 'xml', 'html', 'htm', 'yaml', 'yml'].includes(ext);

  const [pdfThumbUrl, setPdfThumbUrl] = useState(null);
  const [sheetPreviewRows, setSheetPreviewRows] = useState(null);
  const [pptMeta, setPptMeta] = useState(null);
  const [zipCountLabel, setZipCountLabel] = useState(null);
  const fileRef = React.useRef(file);
  fileRef.current = file;
  const hasInlineBlob = file.blob instanceof Blob;

  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      isInViewRef.current = true;
      setIsInView(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries.some(e => e.isIntersecting);
        isInViewRef.current = visible;
        setIsInView(visible);
      },
      { rootMargin: '300px' }
    );
    obs.observe(el);
    return () => {
      isInViewRef.current = false;
      obs.disconnect();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let fallbackObjUrl = null;
    const currentFile = fileRef.current;
    if (currentFile.category !== 'image' && currentFile.category !== 'video') {
      return undefined;
    }

    const syncHit = getCachedThumbUrlSync(currentFile);
    if (syncHit) {
      setThumbUrl(syncHit);
      setIsHydratingThumb(false);
      return undefined;
    }

    if (!(currentFile.blob instanceof Blob) && directServerThumb) {
      setThumbUrl(directServerThumb);
      setIsHydratingThumb(false);
      return undefined;
    }

    const hydrateMediaThumb = async () => {
      const l2Hit = await getCachedThumbUrlAsync(currentFile);
      if (cancelled) return;
      if (l2Hit) {
        setThumbUrl(l2Hit);
        setIsHydratingThumb(false);
        return;
      }

      if (currentFile.blob instanceof Blob) {
        setIsHydratingThumb(true);
        const generated = await generateAndCacheThumb(currentFile, currentFile.blob);
        if (cancelled) return;
        if (generated) {
          setThumbUrl(generated);
        } else {
          fallbackObjUrl = URL.createObjectURL(currentFile.blob);
          setThumbUrl(fallbackObjUrl);
        }
        setIsHydratingThumb(false);
        return;
      }

      const thumbHydrateLimit = currentFile.category === 'video' ? 16 * 1024 * 1024 : 25 * 1024 * 1024;
      if (
        isInView &&
        typeof onEnsureCardBlob === 'function' &&
        (currentFile.size || 0) <= thumbHydrateLimit &&
        (currentFile.telegramFileId || currentFile.parts || currentFile.storagePath)
      ) {
        setIsHydratingThumb(true);
        const rawBlob = await onEnsureCardBlob(currentFile, () => cancelled || !isInViewRef.current);
        if (cancelled) return;
        if (rawBlob instanceof Blob) {
          const generated = await generateAndCacheThumb(currentFile, rawBlob);
          if (cancelled) return;
          if (generated) {
            setThumbUrl(generated);
          } else if (currentFile.category === 'image') {
            fallbackObjUrl = URL.createObjectURL(rawBlob);
            setThumbUrl(fallbackObjUrl);
          }
        }
        if (!cancelled) setIsHydratingThumb(false);
      }
    };

    hydrateMediaThumb().catch(() => {
      if (!cancelled) setIsHydratingThumb(false);
    });

    return () => {
      cancelled = true;
      if (fallbackObjUrl) URL.revokeObjectURL(fallbackObjUrl);
    };
  }, [file.id, file.size, file.updatedAt, file.category, hasInlineBlob, file.telegramFileId, file.storagePath, directServerThumb, isInView, onEnsureCardBlob]);

  // Real Document Preview Hydration (PDF page 1, Word, Sheets, PPTX, ZIP, Text, Code) throttled by enqueueCardDecodeTask
  useEffect(() => {
    let cancelled = false;
    if (!isInView) return;
    if (file.category === 'image' || file.category === 'video' || file.category === 'audio') return;

    const cacheKey = `${file.id}:${file.size || 0}:${file.updatedAt || ''}`;
    const cached = cardPreviewCache.get(cacheKey);
    if (cached) {
      if (cached.pdfThumbUrl) setPdfThumbUrl(cached.pdfThumbUrl);
      if (cached.docSnippet) setDocSnippet(cached.docSnippet);
      if (cached.sheetPreviewRows) setSheetPreviewRows(cached.sheetPreviewRows);
      if (cached.pptMeta) setPptMeta(cached.pptMeta);
      if (cached.zipCountLabel) setZipCountLabel(cached.zipCountLabel);
      return;
    }

    const loadCardDocPreview = async () => {
      const currentFile = fileRef.current;
      let blob = currentFile.blob;
      const canHydrateFromCloud = (currentFile.size || 0) <= 2 * 1024 * 1024 && (currentFile.telegramFileId || currentFile.parts || currentFile.storagePath);
      if (!(blob instanceof Blob) && typeof onEnsureCardBlob === 'function' && canHydrateFromCloud && (isPdf || isDoc || isSheet || isPptx || isText || isCode || isZipArchive)) {
        if (!cancelled) setIsHydratingThumb(true);
        try {
          blob = await onEnsureCardBlob(currentFile);
        } finally {
          if (!cancelled) setIsHydratingThumb(false);
        }
      }
      if (cancelled) return;

      if (!(blob instanceof Blob)) {
        if (typeof currentFile.content === 'string') {
          const snip = currentFile.content.slice(0, 180);
          setDocSnippet(snip);
          cardPreviewCache.set(cacheKey, { docSnippet: snip });
        }
        return;
      }

      if (cardPreviewCache.size > 200) {
        const oldestKey = cardPreviewCache.keys().next().value;
        cardPreviewCache.delete(oldestKey);
      }

      if (isText || isCode) {
        const txt = await blob.slice(0, 700).text();
        if (!cancelled) {
          const snip = txt.slice(0, 180);
          setDocSnippet(snip);
          cardPreviewCache.set(cacheKey, { docSnippet: snip });
        }
        return;
      }

      await enqueueCardDecodeTask(async () => {
        if (cancelled) return;
        if (isPdf) {
          const rendered = await renderPdfPageToDataUrl(blob, 1, 0.35);
          if (!cancelled && rendered?.dataUrl) {
            setPdfThumbUrl(rendered.dataUrl);
            cardPreviewCache.set(cacheKey, { pdfThumbUrl: rendered.dataUrl });
          }
        } else if (isDoc) {
          const parsed = ext === 'docx'
            ? await parseDocxBlob(blob)
            : await parseLegacyWordBlob(blob, ext);
          if (!cancelled && parsed?.text) {
            const snip = parsed.text.replace(/\s+/g, ' ').trim().slice(0, 140);
            setDocSnippet(snip);
            cardPreviewCache.set(cacheKey, { docSnippet: snip });
          }
        } else if (isSheet) {
          const parsed = await parseSpreadsheetBlob(blob, ext);
          if (!cancelled && parsed?.rows?.length > 0) {
            const preview = parsed.rows.slice(0, 4).map(r => r.slice(0, 3));
            setSheetPreviewRows(preview);
            cardPreviewCache.set(cacheKey, { sheetPreviewRows: preview });
          }
        } else if (isPptx) {
          const parsed = await parsePptxBlob(blob, ext);
          if (!cancelled && parsed?.slides?.length > 0) {
            const meta = { title: parsed.slides[0].title, count: parsed.slides.length };
            setPptMeta(meta);
            cardPreviewCache.set(cacheKey, { pptMeta: meta });
          }
        } else if (isZipArchive) {
          const parsed = await parseZipArchiveBlob(blob);
          if (!cancelled && parsed) {
            const lbl = `${parsed.fileCount} file${parsed.fileCount !== 1 ? 's' : ''}`;
            setZipCountLabel(lbl);
            cardPreviewCache.set(cacheKey, { zipCountLabel: lbl });
          }
        }
      });
    };

    loadCardDocPreview().catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [file.id, file.size, file.updatedAt, hasInlineBlob, file.content, file.category, file.telegramFileId, file.parts, file.storagePath, isInView, isPdf, isDoc, isSheet, isPptx, isZipArchive, isText, isCode, ext, onEnsureCardBlob]);

  const handleDragStart = (e) => {
    const dragIds = getDragIds(file.id);
    e.dataTransfer.setData('application/json', JSON.stringify({ type: 'vault-items', itemIds: dragIds }));
    e.dataTransfer.effectAllowed = 'copyMove';
    if (dragIds.length === 1 && typeof getFileDragDownloadInfo === 'function') {
      const dlInfo = getFileDragDownloadInfo(file);
      if (dlInfo?.url) {
        e.dataTransfer.setData('DownloadURL', `${dlInfo.mime}:${dlInfo.name}:${dlInfo.url}`);
      }
    }
  };

  const formatSize = (bytes) => {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  // ── 1. Image & Video Card: FULL-BLEED BORDERLESS HERO WITH FLOATING CONTROLS ─
  if (file.category === 'image' || file.category === 'video') {
    const isVideoCard = file.category === 'video';
    return (
      <div
        ref={cardRef}
        className="glass-panel vault-media-card"
        onClick={() => onPreview(file)}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setActiveMenuId(file.id);
        }}
        draggable={!file.inTrash}
        onDragStart={handleDragStart}
        style={{
          borderRadius: 'var(--radius-md)',
          padding: '12px',
          position: 'relative',
          cursor: 'pointer',
          transition: 'transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          border: isSelected ? '2px solid var(--accent-primary)' : '1px solid var(--border-subtle)',
          background: isSelected ? 'rgba(99, 102, 241, 0.14)' : 'var(--bg-surface)',
          minHeight: '210px',
          zIndex: isMenuOpen ? 50 : 1,
          overflow: 'visible'
        }}
      >
        {/* Borderless Edge-to-Edge Media Hero Container */}
        <div
          className="vault-media-hero"
          style={{
            position: 'relative',
            width: 'calc(100% + 24px)',
            margin: '-12px -12px 10px -12px',
            height: '138px',
            background: '#090a0f',
            borderTopLeftRadius: 'var(--radius-md)',
            borderTopRightRadius: 'var(--radius-md)',
            overflow: 'hidden'
          }}
        >
          {thumbUrl ? (
            isVideoCard ? (
              <div style={{ position: 'relative', width: '100%', height: '100%' }}>
                <img
                  src={thumbUrl}
                  alt={file.name}
                  draggable={false}
                  decoding="async"
                  className="vault-fade-in"
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'cover',
                    display: 'block'
                  }}
                />
                <div style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  pointerEvents: 'none',
                  background: 'linear-gradient(180deg, rgba(0,0,0,0.15) 0%, rgba(0,0,0,0.35) 100%)'
                }}>
                  <div style={{
                    width: '36px',
                    height: '36px',
                    borderRadius: '50%',
                    background: 'rgba(0, 0, 0, 0.65)',
                    backdropFilter: 'blur(4px)',
                    border: '1px solid rgba(255, 255, 255, 0.25)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}>
                    <Play size={15} fill="#ffffff" color="#ffffff" style={{ marginLeft: '2px' }} />
                  </div>
                </div>
              </div>
            ) : (
              <img
                src={thumbUrl}
                alt={file.name}
                draggable={false}
                loading="lazy"
                decoding="async"
                className="vault-fade-in"
                onError={() => {
                  if (directServerThumb && thumbUrl === directServerThumb) {
                    setServerThumbFailed(true);
                    setThumbUrl(null);
                  }
                }}
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  display: 'block'
                }}
              />
            )
          ) : isHydratingThumb ? (
            <div className="vault-skeleton-shimmer" style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {isVideoCard ? (
                <Play size={28} color="var(--text-muted)" opacity={0.35} />
              ) : (
                <ImageIcon size={28} color="var(--text-muted)" opacity={0.35} />
              )}
            </div>
          ) : (
            isVideoCard ? (
              <div style={{
                width: '100%',
                height: '100%',
                background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.2) 0%, rgba(168, 85, 247, 0.14) 55%, rgba(15, 23, 42, 0.9) 100%)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px'
              }}>
                <div style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '50%',
                  background: 'rgba(99, 102, 241, 0.28)',
                  border: '1px solid rgba(129, 140, 248, 0.45)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 6px 18px rgba(0, 0, 0, 0.35)'
                }}>
                  <Play size={17} fill="#ffffff" color="#ffffff" style={{ marginLeft: '2px' }} />
                </div>
                <span style={{
                  fontSize: '0.64rem',
                  fontWeight: 700,
                  letterSpacing: '0.05em',
                  color: '#c7d2fe',
                  background: 'rgba(15, 23, 42, 0.65)',
                  border: '1px solid rgba(129, 140, 248, 0.28)',
                  padding: '2px 8px',
                  borderRadius: '999px'
                }}>
                  VIDEO &bull; {formatSize(file.size)}
                </span>
              </div>
            ) : (
              <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <ImageIcon size={32} color="var(--text-muted)" opacity={0.4} />
              </div>
            )
          )}
        </div>

        {/* Floating Controls Overlay (Sits OUTSIDE the image overflow container so menu never clips) */}
        <div style={{
          position: 'absolute',
          top: '8px',
          left: '8px',
          right: '8px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          zIndex: 10,
          pointerEvents: 'none'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', pointerEvents: 'auto' }}>
            <div
              onClick={(e) => { e.stopPropagation(); onToggleSelect(file.id, e.shiftKey); }}
              style={{
                width: '20px',
                height: '20px',
                borderRadius: '50%',
                border: isSelected ? '2px solid var(--accent-primary)' : '2px solid rgba(255,255,255,0.7)',
                background: isSelected ? 'var(--accent-primary)' : 'rgba(0,0,0,0.5)',
                backdropFilter: 'blur(4px)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer'
              }}
            >
              {isSelected && <Check size={11} color="#ffffff" />}
            </div>
            <span style={{
              fontSize: '0.62rem',
              textTransform: 'uppercase',
              fontWeight: 700,
              background: 'rgba(0,0,0,0.55)',
              backdropFilter: 'blur(4px)',
              color: fileStyle.color,
              padding: '2px 6px',
              borderRadius: '4px',
              border: `1px solid ${fileStyle.border}`
            }}>
              {fileStyle.label}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', pointerEvents: 'auto' }}>
            {!file.inTrash && (
              <button
                className="vault-card-action-btn"
                onClick={(e) => { e.stopPropagation(); onToggleStar(file.id, false); }}
                style={{
                  background: 'rgba(0,0,0,0.55)',
                  backdropFilter: 'blur(4px)',
                  border: 'none',
                  borderRadius: '50%',
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: file.starred ? '#f59e0b' : '#ffffff',
                  cursor: 'pointer'
                }}
              >
                <Star size={13} fill={file.starred ? '#f59e0b' : 'none'} />
              </button>
            )}

            <div style={{ position: 'relative' }}>
              <button
                className="vault-card-action-btn"
                onClick={(e) => { e.stopPropagation(); setActiveMenuId(isMenuOpen ? null : file.id); }}
                style={{
                  background: 'rgba(0,0,0,0.55)',
                  backdropFilter: 'blur(4px)',
                  border: 'none',
                  borderRadius: '50%',
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#ffffff',
                  cursor: 'pointer'
                }}
              >
                <MoreVertical size={13} />
              </button>

              {isMenuOpen && (
                <ItemMenu
                  item={file}
                  isFolder={false}
                  onClose={() => setActiveMenuId(null)}
                  onRename={() => onRename(file)}
                  onEditMedia={() => onEditMedia(file)}
                  onEditDoc={() => onEditDoc(file)}
                  onDownload={() => onDownload(file)}
                  onPreview={() => onPreview(file)}
                  onShare={() => onShare(file)}
                />
              )}
            </div>
          </div>
        </div>

        {/* Bottom Metadata */}
        <div>
          <div style={{ fontWeight: '600', fontSize: '0.86rem', color: 'var(--text-primary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
            {file.name}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.73rem', color: 'var(--text-muted)', marginTop: '4px' }}>
            <span>{formatSize(file.size)}</span>
            <span>{new Date(file.createdAt).toLocaleDateString()}</span>
          </div>
        </div>
      </div>
    );
  }

  // ── 2. Color-Coded Document & Code Cards ──────────────────────────────────────
  return (
    <div
      ref={cardRef}
      className="glass-panel vault-doc-card"
      onClick={() => onPreview(file)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setActiveMenuId(file.id);
      }}
      draggable={!file.inTrash}
      onDragStart={handleDragStart}
      style={{
        borderRadius: 'var(--radius-md)',
        padding: '12px 14px',
        position: 'relative',
        cursor: 'pointer',
        transition: 'transform 0.16s ease, border-color 0.16s ease',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        border: isSelected ? '2px solid var(--accent-primary)' : '1px solid var(--border-subtle)',
        background: isSelected ? 'rgba(99, 102, 241, 0.14)' : 'var(--bg-surface)',
        minHeight: '210px',
        zIndex: isMenuOpen ? 50 : 1,
        overflow: 'visible'
      }}
    >
      {/* Top Card Bar: Distinct Color-Coded Tag */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div
            onClick={(e) => { e.stopPropagation(); onToggleSelect(file.id, e.shiftKey); }}
            style={{
              width: '18px',
              height: '18px',
              borderRadius: '50%',
              border: isSelected ? '2px solid var(--accent-primary)' : '2px solid var(--border-subtle)',
              background: isSelected ? 'var(--accent-primary)' : 'transparent',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer'
            }}
          >
            {isSelected && <Check size={11} color="#ffffff" />}
          </div>
          <span style={{
            fontSize: '0.64rem',
            textTransform: 'uppercase',
            fontWeight: 700,
            padding: '2px 7px',
            borderRadius: '4px',
            background: fileStyle.bg,
            color: fileStyle.color,
            border: `1px solid ${fileStyle.border}`
          }}>
            {fileStyle.label}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          {!file.inTrash && (
            <button
              className="vault-card-action-btn"
              onClick={(e) => { e.stopPropagation(); onToggleStar(file.id, false); }}
              style={{ background: 'none', border: 'none', color: file.starred ? '#f59e0b' : 'var(--text-muted)', cursor: 'pointer', padding: '2px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <Star size={14} fill={file.starred ? '#f59e0b' : 'none'} />
            </button>
          )}

          <div style={{ position: 'relative' }}>
            <button
              className="vault-card-action-btn"
              onClick={(e) => { e.stopPropagation(); setActiveMenuId(isMenuOpen ? null : file.id); }}
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: '2px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <MoreVertical size={15} />
            </button>

            {isMenuOpen && (
              <ItemMenu
                item={file}
                isFolder={false}
                onClose={() => setActiveMenuId(null)}
                onRename={() => onRename(file)}
                onEditMedia={() => onEditMedia(file)}
                onEditDoc={() => onEditDoc(file)}
                onDownload={() => onDownload(file)}
                onPreview={() => onPreview(file)}
                onShare={() => onShare(file)}
              />
            )}
          </div>
        </div>
      </div>

      {/* Outside Preview Representation with Distinct Color Theme */}
      <div
        className="vault-doc-preview"
        style={{
          height: '105px',
          borderRadius: '7px',
          background: 'var(--bg-input)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          position: 'relative',
          marginBottom: '10px',
          border: '1px solid var(--border-subtle)'
        }}
      >
        {file.category === 'video' && thumbUrl ? (
          <div style={{ position: 'relative', width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <video src={thumbUrl} draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            <div style={{
              position: 'absolute',
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              background: 'rgba(0,0,0,0.65)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}>
              <Play size={15} fill="#ffffff" color="#ffffff" style={{ marginLeft: '2px' }} />
            </div>
          </div>
        ) : isPdf ? (
          pdfThumbUrl ? (
            <img
              src={pdfThumbUrl}
              alt={file.name}
              draggable={false}
              className="vault-fade-in"
              style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top', display: 'block', background: '#ffffff' }}
            />
          ) : isHydratingThumb ? (
            <div className="vault-skeleton-shimmer" style={{ width: '100%', height: '100%', borderRadius: '6px' }} />
          ) : (
            <div style={{
              width: '82px',
              height: '92px',
              background: 'var(--bg-surface)',
              borderRadius: '4px',
              boxShadow: '0 4px 12px rgba(0,0,0,0.25)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden'
            }}>
              <div style={{ background: '#ef4444', color: '#fff', fontSize: '0.58rem', fontWeight: 800, padding: '2px 5px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>PDF</span>
                <FileText size={9} />
              </div>
              <div style={{ padding: '6px', flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <div style={{ height: '4px', background: 'var(--text-muted)', opacity: 0.5, borderRadius: '2px', width: '85%' }} />
                <div style={{ height: '3px', background: 'var(--text-muted)', opacity: 0.3, borderRadius: '2px', width: '100%' }} />
                <div style={{ height: '3px', background: 'var(--text-muted)', opacity: 0.3, borderRadius: '2px', width: '92%' }} />
                <div style={{ height: '3px', background: 'var(--text-muted)', opacity: 0.3, borderRadius: '2px', width: '65%' }} />
              </div>
            </div>
          )
        ) : isDoc ? (
          <div style={{
            width: '100%',
            height: '100%',
            background: 'var(--bg-surface)',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            borderLeft: '3px solid #3b82f6',
            overflow: 'hidden'
          }}>
            <div style={{ fontSize: '0.58rem', fontWeight: 700, color: '#3b82f6', marginBottom: '4px', textTransform: 'uppercase', display: 'flex', justifyContent: 'space-between' }}>
              <span>{ext.toUpperCase()}</span>
              <FileText size={10} />
            </div>
            <div style={{ fontSize: '0.64rem', color: 'var(--text-secondary)', lineHeight: 1.4, overflow: 'hidden' }}>
              {docSnippet ? docSnippet : file.name}
            </div>
          </div>
        ) : isSheet ? (
          sheetPreviewRows && sheetPreviewRows.length > 0 ? (
            <div style={{ width: '100%', height: '100%', background: 'var(--bg-surface)', padding: '6px', overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.58rem', tableLayout: 'fixed' }}>
                <tbody>
                  {sheetPreviewRows.slice(0, 4).map((r, rIdx) => (
                    <tr key={rIdx} style={{ background: rIdx === 0 ? 'rgba(16, 185, 129, 0.14)' : 'transparent' }}>
                      {[0, 1, 2].map(cIdx => (
                        <td
                          key={cIdx}
                          style={{
                            border: '1px solid var(--border-subtle)',
                            padding: '2px 4px',
                            color: rIdx === 0 ? 'var(--text-primary)' : 'var(--text-muted)',
                            fontWeight: rIdx === 0 ? 600 : 400,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {r[cIdx] ?? ''}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div style={{
              width: '84px',
              height: '92px',
              background: 'var(--bg-surface)',
              borderRadius: '4px',
              boxShadow: '0 4px 12px rgba(0,0,0,0.25)',
              border: '1px solid rgba(16, 185, 129, 0.35)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden'
            }}>
              <div style={{ background: '#10b981', color: '#fff', fontSize: '0.58rem', fontWeight: 800, padding: '2px 5px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>{fileStyle.label}</span>
                <span style={{ fontSize: '0.55rem' }}>DATA</span>
              </div>
              <div style={{ padding: '4px', flex: 1, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px' }}>
                {[...Array(6)].map((_, i) => (
                  <div key={i} style={{ height: '10px', background: 'var(--bg-input)', borderRadius: '1px', opacity: 0.6 }} />
                ))}
              </div>
            </div>
          )
        ) : isPptx ? (
          <div style={{
            width: '100%',
            height: '100%',
            background: 'var(--bg-surface)',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            borderLeft: '3px solid #f97316',
            overflow: 'hidden'
          }}>
            <div style={{ fontSize: '0.58rem', fontWeight: 700, color: '#f97316', textTransform: 'uppercase' }}>
              {pptMeta ? `${pptMeta.count} SLIDE${pptMeta.count !== 1 ? 'S' : ''}` : 'PRESENTATION'}
            </div>
            <div style={{ fontSize: '0.68rem', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical' }}>
              {pptMeta?.title || file.name}
            </div>
          </div>
        ) : isCode ? (
          <div style={{
            width: '100%',
            height: '100%',
            background: '#0d1117',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            fontFamily: 'monospace',
            fontSize: '0.62rem',
            color: fileStyle.color,
            overflow: 'hidden',
            lineHeight: '1.4'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '4px', borderBottom: '1px solid #21262d', paddingBottom: '3px' }}>
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: fileStyle.color }} />
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#4b5563' }} />
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#374151' }} />
              <span style={{ marginLeft: 'auto', color: fileStyle.color, fontWeight: 700, fontSize: '0.58rem' }}>{fileStyle.label}</span>
            </div>
            <div style={{ opacity: 0.85, whiteSpace: 'pre-wrap', overflow: 'hidden' }}>
              {docSnippet ? docSnippet.slice(0, 110) : (file.size ? 'Click to preview source code...' : 'Empty source file')}
            </div>
          </div>
        ) : isText ? (
          <div style={{
            width: '100%',
            height: '100%',
            background: 'var(--bg-surface)',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            fontSize: '0.65rem',
            color: 'var(--text-secondary)',
            overflow: 'hidden',
            lineHeight: '1.4',
            borderLeft: `3px solid ${fileStyle.color}`
          }}>
            <div style={{ fontSize: '0.6rem', fontWeight: 700, color: fileStyle.color, marginBottom: '3px', textTransform: 'uppercase' }}>
              {fileStyle.label} DOCUMENT
            </div>
            <div style={{ opacity: 0.85, whiteSpace: 'pre-wrap', overflow: 'hidden' }}>
              {docSnippet ? docSnippet.slice(0, 110) : file.name}
            </div>
          </div>
        ) : file.category === 'audio' ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
            <span style={{ color: '#f59e0b', fontSize: '0.74rem', fontWeight: 600 }}>Audio Track</span>
            <button
              onClick={(e) => { e.stopPropagation(); onPlayAudio(file); }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                background: 'var(--accent-gradient)',
                border: 'none',
                color: '#ffffff',
                fontSize: '0.72rem',
                padding: '3px 9px',
                borderRadius: 'var(--radius-full)',
                cursor: 'pointer',
                fontWeight: '600'
              }}
            >
              <Play size={10} fill="#ffffff" /> Play Audio
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '5px', color: fileStyle.color }}>
            <File size={24} />
            <span style={{ fontSize: '0.68rem', fontWeight: 700 }}>{fileStyle.label}</span>
            {zipCountLabel && (
              <span style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>{zipCountLabel}</span>
            )}
          </div>
        )}
      </div>

      {/* Bottom Metadata */}
      <div>
        <div style={{ fontWeight: '600', fontSize: '0.86rem', color: 'var(--text-primary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
          {file.name}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.73rem', color: 'var(--text-muted)', marginTop: '4px' }}>
          <span>{formatSize(file.size)}</span>
          <span>{new Date(file.createdAt).toLocaleDateString()}</span>
        </div>
      </div>
    </div>
  );
}
