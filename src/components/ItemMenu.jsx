import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useStorage } from '../context/StorageContext';
import { useAuth } from '../context/AuthContext';
import { inferMimeType } from '../services/dbService';
import { encryptBlobAes256, decryptBlobAes256, recordSecurityEvent } from '../utils/securityEngine';
import {
  Folder,
  Eye,
  Sliders,
  Download,
  Share2,
  Edit3,
  Trash2,
  RotateCcw,
  FolderInput,
  FolderOutput,
  FileText,
  Lock,
  Unlock,
  Copy,
  HardDrive
} from 'lucide-react';

export function ItemMenu({
  item,
  isFolder,
  onClose,
  onRename,
  onEditMedia,
  onEditDoc,
  onDownload,
  onPreview,
  onShare,
  onOpenFolder,
  flipUp = false
}) {
  const {
    moveToTrash,
    restoreFromTrash,
    deletePermanently,
    unzipFile,
    setMoveModalTarget,
    requestConfirm,
    ensureFileBlob,
    replaceFile,
    downloadFolderAsZip,
    exportItemsToWindowsFolder,
    copyItemsToWindowsClipboard,
    addToast
  } = useStorage();
  const { user } = useAuth();
  const menuRef = useRef(null);
  const anchorRef = useRef(null);
  const [coords, setCoords] = useState(null);

  const isEncryptedFile = !isFolder && (item?.isEncrypted || item?.name?.endsWith('.sbank.enc'));

  const handleToggleEncryption = async () => {
    onClose();
    try {
      // Derive stable per-account key so changing a 4-digit PIN never permanently bricks encrypted files
      const stableSecret = user?.id || user?.email || 'storagebank-zero-trust-key';
      let blob = item.blob;
      if (!(blob instanceof Blob) && typeof ensureFileBlob === 'function') {
        blob = await ensureFileBlob(item);
      }
      if (!(blob instanceof Blob)) {
        addToast('File payload not ready for encryption yet.', 'error');
        return;
      }

      if (isEncryptedFile) {
        const origName = item.originalName || item.name.replace(/\.sbank\.enc$/i, '');
        const origMime = inferMimeType(origName, item.originalMime || '');
        let decryptedBlob = null;
        try {
          decryptedBlob = await decryptBlobAes256(blob, stableSecret, origMime);
        } catch (primaryErr) {
          if (user?.pin) {
            decryptedBlob = await decryptBlobAes256(blob, user.pin, origMime);
          } else {
            throw primaryErr;
          }
        }
        await replaceFile(item.id, decryptedBlob, {
          name: origName,
          type: origMime,
          isEncrypted: false
        });
        recordSecurityEvent('AES-256 File Decrypted', `Decrypted "${origName}" in vault`, 'success');
        addToast(`Decrypted "${origName}" (AES-256-GCM)`, 'success');
      } else {
        const encryptedBlob = await encryptBlobAes256(blob, stableSecret);
        const encName = item.name.endsWith('.sbank.enc') ? item.name : `${item.name}.sbank.enc`;
        await replaceFile(item.id, encryptedBlob, {
          name: encName,
          originalName: item.name,
          originalMime: item.type || blob.type || 'application/octet-stream',
          type: 'application/octet-stream',
          isEncrypted: true
        });
        recordSecurityEvent('AES-256 File Encrypted', `Encrypted "${item.name}" with AES-256-GCM`, 'success');
        addToast(`Encrypted "${item.name}" with AES-256-GCM`, 'success');
      }
    } catch (err) {
      addToast(err?.message || 'AES-256 encryption operation failed', 'error');
    }
  };

  useLayoutEffect(() => {
    if (!item || !anchorRef.current || !menuRef.current) return;
    const rect = anchorRef.current.getBoundingClientRect();
    const menuRect = menuRef.current.getBoundingClientRect();
    const menuWidth = menuRect?.width || 184;
    const menuHeight = menuRect?.height || 220;

    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const shouldFlipUp = flipUp || (rect.bottom + menuHeight + 12 > window.innerHeight && rect.top - menuHeight - 8 > 8);
    const top = shouldFlipUp
      ? Math.max(8, rect.top - menuHeight - 4)
      : Math.max(8, Math.min(window.innerHeight - menuHeight - 8, rect.bottom + 4));

    setCoords({ top, left });
  }, [item, isFolder, flipUp]);

  useEffect(() => {
    const handleGlobalClick = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        onClose();
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    const handleScroll = (e) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      onClose();
    };
    const handleResize = () => onClose();

    window.addEventListener('click', handleGlobalClick);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [onClose]);

  if (!item) return null;

  const isMedia = item.category === 'image' || item.category === 'video';
  const isNonEditableBinary = /\.(exe|msi|dll|bin|dmg|pkg|apk|ipa|iso|img|so|dylib|deb|rpm|pdf|zip|rar|7z|tar|gz|bz2|xz)$/i.test(item.name || '');
  const isDocOrCode = !isFolder && !isNonEditableBinary && (item.category === 'document' || item.category === 'code');
  const isZip = !isFolder && /\.(zip|jar|epub)$/i.test(item.name || '');

  const btnStyle = {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '6px 10px',
    fontSize: '0.78rem',
    borderRadius: '5px',
    border: 'none',
    background: 'transparent',
    color: 'var(--text-secondary)',
    cursor: 'pointer',
    textAlign: 'left',
    transition: 'all 0.12s ease'
  };

  return (
    <>
      <span ref={anchorRef} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} />
      {typeof document !== 'undefined' && createPortal(
        <>
          <div
            className="vault-item-menu-backdrop"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
          />
          <div
            ref={menuRef}
            className="vault-item-menu"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              top: coords ? `${coords.top}px` : '-9999px',
              left: coords ? `${coords.left}px` : '-9999px',
              visibility: coords ? 'visible' : 'hidden',
              width: '214px',
              maxHeight: 'calc(100vh - 16px)',
              overflowY: 'auto',
              background: 'var(--bg-modal)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '7px',
              boxShadow: '0 12px 32px rgba(0, 0, 0, 0.55), 0 0 0 1px var(--border-subtle)',
              padding: '5px',
              zIndex: 2900,
              display: 'flex',
              flexDirection: 'column',
              gap: '1px'
            }}
          >
            <div className="vault-item-menu-title">
              <span>{item.name}</span>
            </div>
            {!item.inTrash ? (
              <>
                {isFolder && onOpenFolder && (
                  <button
                    style={{ ...btnStyle, color: 'var(--text-primary)', fontWeight: 600 }}
                    onClick={() => { onOpenFolder(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Folder size={13} color="var(--accent-primary)" />
                    <span>Open Folder</span>
                  </button>
                )}

                {isFolder && (
                  <>
                    <button
                      style={btnStyle}
                      onClick={() => { downloadFolderAsZip(item); onClose(); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <Download size={13} color="var(--accent-primary)" />
                      <span>Download Folder (.ZIP)</span>
                    </button>

                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); exportItemsToWindowsFolder([item.id], { moveAfter: false }); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <HardDrive size={13} color="var(--accent-emerald)" />
                      <span>Save Folder to PC…</span>
                    </button>

                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); copyItemsToWindowsClipboard([item.id]); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <Copy size={13} />
                      <span>Copy to Windows (Ctrl+V)</span>
                    </button>

                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); exportItemsToWindowsFolder([item.id], { moveAfter: true }); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <FolderOutput size={13} />
                      <span>Move to Windows…</span>
                    </button>
                  </>
                )}

                {!isFolder && onPreview && (
                  <button
                    style={{ ...btnStyle, color: 'var(--text-primary)', fontWeight: 600 }}
                    onClick={() => { onPreview(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Eye size={13} color="var(--accent-primary)" />
                    <span>Preview &amp; Open</span>
                  </button>
                )}

                {!isFolder && isDocOrCode && (onEditDoc || onPreview) && (
                  <button
                    style={btnStyle}
                    onClick={() => { (onEditDoc || onPreview)(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <FileText size={13} />
                    <span>Edit Document</span>
                  </button>
                )}

                {!isFolder && isMedia && onEditMedia && (
                  <button
                    style={btnStyle}
                    onClick={() => { onEditMedia(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Sliders size={13} />
                    <span>Edit Media</span>
                  </button>
                )}

                {!isFolder && onDownload && (
                  <button
                    style={btnStyle}
                    onClick={() => { onDownload(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Download size={13} />
                    <span>Download</span>
                  </button>
                )}

                {!isFolder && (
                  <>
                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); copyItemsToWindowsClipboard([item.id]); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <Copy size={13} />
                      <span>Copy to Windows (Ctrl+V)</span>
                    </button>

                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); exportItemsToWindowsFolder([item.id], { moveAfter: true }); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <FolderOutput size={13} />
                      <span>Save / Move to PC…</span>
                    </button>
                  </>
                )}

                {!isFolder && onShare && (
                  <button
                    style={btnStyle}
                    onClick={() => { onShare(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Share2 size={13} />
                    <span>Share Link</span>
                  </button>
                )}

                {isZip && (
                  <button
                    style={btnStyle}
                    onClick={() => { unzipFile(item); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <FolderOutput size={13} />
                    <span>Extract (.ZIP)</span>
                  </button>
                )}

                <button
                  style={btnStyle}
                  onClick={() => { setMoveModalTarget([item.id]); onClose(); }}
                  onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                  onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                >
                  <FolderInput size={13} />
                  <span>Move to...</span>
                </button>

                <button
                  style={btnStyle}
                  onClick={() => { onRename(); onClose(); }}
                  onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                  onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                >
                  <Edit3 size={13} />
                  <span>Rename</span>
                </button>

                {!isFolder && (
                  <button
                    style={{ ...btnStyle, color: isEncryptedFile ? 'var(--accent-emerald)' : 'var(--accent-primary)' }}
                    onClick={handleToggleEncryption}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    {isEncryptedFile ? <Unlock size={13} /> : <Lock size={13} />}
                    <span>{isEncryptedFile ? 'Decrypt (AES-256)' : 'Encrypt (AES-256)'}</span>
                  </button>
                )}

                <div style={{ height: '1px', background: 'var(--border-subtle)', margin: '3px 0' }} />

                <button
                  style={{ ...btnStyle, color: 'var(--accent-rose)' }}
                  onClick={() => { moveToTrash(item.id, isFolder); onClose(); }}
                  onMouseEnter={(e) => e.currentTarget.style.background = 'rgba(244, 63, 94, 0.1)'}
                  onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                >
                  <Trash2 size={13} />
                  <span>Move to Trash</span>
                </button>
              </>
            ) : (
              <>
                {isFolder && onOpenFolder && (
                  <button
                    style={{ ...btnStyle, color: 'var(--text-primary)', fontWeight: 600 }}
                    onClick={() => { onOpenFolder(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Folder size={13} color="var(--accent-primary)" />
                    <span>Preview Folder</span>
                  </button>
                )}

                {!isFolder && onPreview && (
                  <button
                    style={{ ...btnStyle, color: 'var(--text-primary)', fontWeight: 600 }}
                    onClick={() => { onPreview(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Eye size={13} color="var(--accent-primary)" />
                    <span>Preview File</span>
                  </button>
                )}

                {!isFolder && onDownload && (
                  <button
                    style={btnStyle}
                    onClick={() => { onDownload(); onClose(); }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <Download size={13} />
                    <span>Download</span>
                  </button>
                )}

                {!isFolder && (
                  <>
                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); copyItemsToWindowsClipboard([item.id]); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <Copy size={13} />
                      <span>Copy to Windows (Ctrl+V)</span>
                    </button>

                    <button
                      style={btnStyle}
                      onClick={() => { onClose(); exportItemsToWindowsFolder([item.id], { moveAfter: true }); }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <FolderOutput size={13} />
                      <span>Save / Move to PC…</span>
                    </button>
                  </>
                )}

                <div style={{ height: '1px', background: 'var(--border-subtle)', margin: '3px 0' }} />

                <button
                  style={{ ...btnStyle, color: 'var(--accent-emerald)' }}
                  onClick={() => { restoreFromTrash(item.id, isFolder); onClose(); }}
                  onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-surface-hover)'}
                  onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                >
                  <RotateCcw size={13} />
                  <span>Restore</span>
                </button>

                <button
                  style={{ ...btnStyle, color: 'var(--accent-rose)' }}
                  onClick={() => {
                    onClose();
                    requestConfirm({
                      title: 'Delete Permanently',
                      message: `Are you sure you want to permanently delete "${item.name}"? This item cannot be recovered.`,
                      confirmText: 'Delete Permanently',
                      danger: true,
                      onConfirm: () => deletePermanently(item.id, isFolder)
                    });
                  }}
                  onMouseEnter={(e) => e.currentTarget.style.background = 'rgba(244, 63, 94, 0.1)'}
                  onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                >
                  <Trash2 size={13} />
                  <span>Delete Permanently</span>
                </button>
              </>
            )}
          </div>
        </>,
        document.body
      )}
    </>
  );
}

export default ItemMenu;
