import React, { useState } from 'react';
import { useStorage } from '../context/StorageContext';
import {
  ChevronRight,
  Folder,
  Home,
  CheckSquare,
  ArrowLeft,
  Star,
  Trash2,
  FileText,
  Image as ImageIcon,
  Video,
  Music,
  Code2,
  Archive,
  FolderPlus,
  FilePlus
} from 'lucide-react';

export function Breadcrumbs() {
  const {
    folderPath,
    currentFolderId,
    navigateToFolder,
    moveItemsToFolder,
    activeCategory,
    displayedFolders,
    displayedFiles,
    selectedItems,
    selectAllDisplayedItems,
    emptyTrash,
    files,
    folders,
    setIsNewFolderOpen,
    requestConfirm,
    sortBy,
    setSortBy,
    sortOrder,
    setSortOrder
  } = useStorage();

  const [dropCrumbKey, setDropCrumbKey] = useState(null);
  const totalItems = displayedFolders.length + displayedFiles.length;

  const isVaultDrag = (e) => Array.from(e.dataTransfer?.types || []).includes('application/json');
  const crumbDropProps = (key, targetId) => (
    activeCategory === 'trash'
      ? {}
      : {
          onDragOver: (e) => {
            if (!isVaultDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (dropCrumbKey !== key) setDropCrumbKey(key);
          },
          onDragLeave: () => setDropCrumbKey(prev => (prev === key ? null : prev)),
          onDrop: async (e) => {
            if (!isVaultDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            setDropCrumbKey(null);
            try {
              const data = JSON.parse(e.dataTransfer.getData('application/json') || '{}');
              if (data.type === 'vault-items' && Array.isArray(data.itemIds)) {
                await moveItemsToFolder(data.itemIds, targetId ?? null);
              }
            } catch {
              // ignore
            }
          }
        }
  );

  const categoryMeta = {
    all: null,
    starred: {
      title: 'Starred',
      subtitle: 'Favorite files and folders',
      icon: <Star size={16} fill="#f59e0b" color="#f59e0b" />
    },
    trash: {
      title: 'Trash',
      subtitle: currentFolderId ? 'Inspecting trashed folder contents (click any file to preview)' : 'Items in trash (click any folder or file to preview)',
      icon: <Trash2 size={16} color="var(--accent-rose)" />
    },
    document: {
      title: 'Documents',
      subtitle: 'PDFs, Word documents, notes and spreadsheets',
      icon: <FileText size={16} color="var(--accent-emerald)" />
    },
    image: {
      title: 'Photos & Media',
      subtitle: 'Images, graphics and screenshots',
      icon: <ImageIcon size={16} color="var(--accent-primary)" />
    },
    video: {
      title: 'Videos',
      subtitle: 'Video recordings and media clips',
      icon: <Video size={16} color="var(--accent-rose)" />
    },
    audio: {
      title: 'Audio',
      subtitle: 'Voice notes, tracks and music',
      icon: <Music size={16} color="var(--accent-amber)" />
    },
    code: {
      title: 'Code',
      subtitle: 'Development scripts and configuration',
      icon: <Code2 size={16} color="var(--accent-secondary)" />
    },
    archive: {
      title: 'Archives',
      subtitle: 'ZIP, RAR, 7-Zip and compressed packages',
      icon: <Archive size={16} color="var(--accent-amber)" />
    }
  };

  const parentFolderItem = (folderPath || []).length > 1 ? folderPath[folderPath.length - 2] : null;
  const currentCategory = categoryMeta[activeCategory];
  const isInsideSubfolder = Boolean(currentFolderId);

  const handleEmptyTrash = () => {
    const trashedCount =
      (folders || []).filter(fd => fd.inTrash).length +
      (files || []).filter(f => f.inTrash).length;
    if (trashedCount === 0) return;
    requestConfirm({
      title: 'Empty Trash Permanently',
      message: `Are you sure you want to permanently delete all ${trashedCount} item(s) in Trash (including nested contents)? This action cannot be undone.`,
      confirmText: 'Empty Trash',
      danger: true,
      onConfirm: async () => {
        await emptyTrash();
      }
    });
  };

  const mobileCategories = [
    { key: 'all', label: 'All Files' },
    { key: 'document', label: 'Documents' },
    { key: 'image', label: 'Photos' },
    { key: 'video', label: 'Videos' },
    { key: 'audio', label: 'Audio' },
    { key: 'code', label: 'Code' },
    { key: 'archive', label: 'Archives' },
    { key: 'starred', label: 'Starred' },
    { key: 'trash', label: 'Trash' },
    { key: 'converter', label: 'Converter' }
  ];

  return (
    <>
      {/* Mobile-Only Horizontal Category Filter Strip (Replaces Hamburger Drawer) */}
      <div className="mobile-category-strip">
        {mobileCategories.map(cat => {
          const active = activeCategory === cat.key;
          return (
            <button
              key={cat.key}
              type="button"
              onClick={() => navigateToFolder(null, 'My Vault', cat.key)}
              style={{
                padding: '5px 11px',
                borderRadius: '6px',
                fontSize: '0.73rem',
                fontWeight: active ? 600 : 500,
                background: active ? 'var(--bg-surface-hover)' : 'var(--bg-surface)',
                border: active ? '1px solid var(--border-strong)' : '1px solid var(--border-subtle)',
                color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                flexShrink: 0
              }}
            >
              {cat.label}
            </button>
          );
        })}
      </div>

      <div
        className="breadcrumbs-bar"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          marginBottom: '16px',
          paddingBottom: '12px',
          borderBottom: '1px solid var(--border-subtle)',
          flexWrap: 'wrap'
        }}
      >
        {/* Left Trail & Category Context */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flexWrap: 'wrap' }}>
          {isInsideSubfolder && (
            <button
              className={`btn btn-secondary crumb-drop-target ${dropCrumbKey === 'crumb-back' ? 'is-drop-over' : ''}`}
              onClick={() =>
                navigateToFolder(
                  parentFolderItem ? parentFolderItem.id : null,
                  parentFolderItem ? parentFolderItem.name : 'My Vault',
                  activeCategory
                )
              }
              style={{ padding: '5px 10px', borderRadius: '7px', fontSize: '0.78rem', fontWeight: 600, gap: '4px' }}
              title="Go back one folder level"
              {...crumbDropProps('crumb-back', parentFolderItem ? parentFolderItem.id : null)}
            >
              <ArrowLeft size={13} />
              <span>Back</span>
            </button>
          )}

          {currentCategory ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <div
                onClick={() => isInsideSubfolder && navigateToFolder(null, currentCategory.title, activeCategory)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  cursor: isInsideSubfolder ? 'pointer' : 'default'
                }}
              >
                <div style={{
                  width: '32px',
                  height: '32px',
                  borderRadius: '7px',
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0
                }}>
                  {currentCategory.icon}
                </div>
                <div>
                  <div style={{ fontSize: '0.96rem', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.2 }}>
                    {currentCategory.title}
                  </div>
                  <div className="breadcrumbs-subtitle" style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    {currentCategory.subtitle}
                  </div>
                </div>
              </div>

              {/* If inside a folder while in a Category or Trash view, show the exact folder trail */}
              {isInsideSubfolder && (folderPath || []).length > 1 && (
                <nav style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', marginLeft: '4px' }}>
                  {(folderPath || []).slice(1).map((item, idx, arr) => {
                    const isLast = idx === arr.length - 1;
                    const key = `crumb-${item.id ?? 'root'}`;
                    return (
                      <React.Fragment key={item.id || idx}>
                        <ChevronRight size={13} color="var(--text-muted)" />
                        <button
                          className={`crumb-drop-target ${dropCrumbKey === key ? 'is-drop-over' : ''}`}
                          onClick={() => navigateToFolder(item.id, item.name, activeCategory)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            background: isLast ? 'var(--bg-surface)' : 'transparent',
                            border: isLast ? '1px solid var(--border-subtle)' : 'none',
                            padding: '4px 9px',
                            borderRadius: '6px',
                            color: isLast ? 'var(--text-primary)' : 'var(--text-secondary)',
                            fontWeight: isLast ? 600 : 500,
                            fontSize: '0.82rem',
                            cursor: 'pointer'
                          }}
                          {...crumbDropProps(key, item.id ?? null)}
                        >
                          <Folder size={13} color="var(--accent-primary)" />
                          <span>{item.name}</span>
                        </button>
                      </React.Fragment>
                    );
                  })}
                </nav>
              )}
            </div>
          ) : (
            <nav style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
              {(folderPath || []).map((item, index) => {
                const isLast = index === (folderPath || []).length - 1;
                const key = `crumb-${item.id ?? 'root'}`;
                return (
                  <React.Fragment key={index}>
                    {index > 0 && <ChevronRight size={13} color="var(--text-muted)" />}
                    <button
                      className={`crumb-drop-target ${dropCrumbKey === key ? 'is-drop-over' : ''}`}
                      onClick={() => navigateToFolder(item.id, item.name, 'all')}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        background: isLast ? 'var(--bg-surface)' : 'transparent',
                        border: isLast ? '1px solid var(--border-subtle)' : 'none',
                        padding: '4px 8px',
                        borderRadius: '6px',
                        color: isLast ? 'var(--text-primary)' : 'var(--text-secondary)',
                        fontWeight: isLast ? 600 : 500,
                        fontSize: '0.84rem',
                        cursor: 'pointer',
                        transition: 'all 0.15s ease'
                      }}
                      {...crumbDropProps(key, item.id ?? null)}
                    >
                      {index === 0 ? <Home size={13} color="var(--text-muted)" /> : <Folder size={13} color="var(--accent-primary)" />}
                      <span>{item.name}</span>
                    </button>
                  </React.Fragment>
                );
              })}
            </nav>
          )}
        </div>

        {/* Right Controls: Quick Sort, New Folder/File, Empty Trash, Select All & Counter */}
        <div className="breadcrumbs-actions" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
          {totalItems > 0 && (
            <div className="vault-toolbar desktop-only">
              {[
                { key: 'name', label: 'Name' },
                { key: 'date', label: 'Newest' },
                { key: 'size', label: 'Size' }
              ].map(s => {
                const active = sortBy === s.key;
                return (
                  <button
                    key={s.key}
                    type="button"
                    className={`vault-tool-btn ${active ? 'is-active' : ''}`}
                    onClick={() => {
                      if (active) {
                        setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc');
                      } else {
                        setSortBy(s.key);
                        setSortOrder(s.key === 'name' ? 'asc' : 'desc');
                      }
                    }}
                    title={`Sort by ${s.label}`}
                  >
                    {s.label}{active ? (sortOrder === 'asc' ? ' ↑' : ' ↓') : ''}
                  </button>
                );
              })}
            </div>
          )}

          {((activeCategory !== 'trash' && activeCategory !== 'starred') || totalItems > 0) && (
            <div className="vault-toolbar">
              {activeCategory !== 'trash' && activeCategory !== 'starred' && (
                <>
                  <button
                    type="button"
                    className="vault-tool-btn desktop-only"
                    onClick={() => setIsNewFolderOpen('folder')}
                    title="Create a new folder"
                  >
                    <FolderPlus size={13} />
                    <span>New Folder</span>
                  </button>
                  <div className="vault-tool-divider desktop-only" />
                  <button
                    type="button"
                    className="vault-tool-btn desktop-only"
                    onClick={() => setIsNewFolderOpen('file')}
                    title="Create a new document"
                  >
                    <FilePlus size={13} />
                    <span>New Document</span>
                  </button>
                </>
              )}

              {activeCategory === 'trash' && totalItems > 0 && (
                <button
                  type="button"
                  className="vault-tool-btn is-danger"
                  onClick={handleEmptyTrash}
                >
                  <Trash2 size={13} />
                  <span>Empty Trash</span>
                </button>
              )}

              {totalItems > 0 && (
                <>
                  {(activeCategory !== 'trash' && activeCategory !== 'starred' ? (
                    <div className="vault-tool-divider desktop-only" />
                  ) : activeCategory === 'trash' ? (
                    <div className="vault-tool-divider" />
                  ) : null)}
                  <button
                    type="button"
                    className={`vault-tool-btn ${selectedItems.length > 0 ? 'is-accent' : ''}`}
                    onClick={selectAllDisplayedItems}
                  >
                    <CheckSquare size={13} />
                    <span>{selectedItems.length >= totalItems && totalItems > 0 ? 'Deselect All' : `Select All (${totalItems})`}</span>
                  </button>
                </>
              )}
            </div>
          )}

          <div className="vault-count-chip">
            <span>{totalItems} item{totalItems !== 1 ? 's' : ''}</span>
          </div>
        </div>
      </div>
    </>
  );
}
