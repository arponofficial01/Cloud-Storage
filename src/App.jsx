import React, { useState, lazy, Suspense } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { StorageProvider, useStorage } from './context/StorageContext';

import { Sidebar } from './components/Sidebar';
import { Navbar } from './components/Navbar';
import { Breadcrumbs } from './components/Breadcrumbs';
import { FileGrid } from './components/FileGrid';
import { FileList } from './components/FileList';
import { AuthLandingPage } from './components/AuthLandingPage';

import { UploadModal } from './components/UploadModal';
import { NewFolderModal } from './components/NewFolderModal';
import { FilePreviewModal } from './components/FilePreviewModal';
import { ShareModal } from './components/ShareModal';
import { AuthModal } from './components/AuthModal';

import { CommandPalette } from './components/CommandPalette';
import { ActivityLogDrawer } from './components/ActivityLogDrawer';
import { MediaPlayerBar } from './components/MediaPlayerBar';
import { BatchActionBar } from './components/BatchActionBar';
import { GridContextMenu } from './components/GridContextMenu';
import { VaultPasscodeModal } from './components/VaultPasscodeModal';
import { AiCopilotDrawer } from './components/AiCopilotDrawer';

import { ToastContainer } from './components/Toast';
import { MoveToFolderModal } from './components/MoveToFolderModal';
import { ConfirmDialogModal } from './components/ConfirmDialogModal';
import { ZipExtractModal } from './components/ZipExtractModal';
import { MobileBottomBar } from './components/MobileBottomBar';
import { TransferDock } from './components/TransferDock';

import { UploadCloud, Loader2, FolderInput, HardDrive } from 'lucide-react';
import { getCachedThumbUrlAsync } from './utils/thumbnailCache';

// Lazy-loaded heavy modules and studios
const ConverterStudioPage = lazy(() => import('./components/ConverterStudioPage').then(m => ({ default: m.ConverterStudioPage })));
const ProfilePage = lazy(() => import('./components/ProfilePage').then(m => ({ default: m.ProfilePage })));
const AdminPanelPage = lazy(() => import('./components/AdminPanelPage').then(m => ({ default: m.AdminPanelPage })));
const SharedFilePage = lazy(() => import('./components/SharedFilePage').then(m => ({ default: m.SharedFilePage })));
const StorageAnalyticsModal = lazy(() => import('./components/StorageAnalyticsModal').then(m => ({ default: m.StorageAnalyticsModal })));
const SubscriptionModal = lazy(() => import('./components/SubscriptionModal').then(m => ({ default: m.SubscriptionModal })));
const WindowsDriveModal = lazy(() => import('./components/WindowsDriveModal').then(m => ({ default: m.WindowsDriveModal })));

function AppContent() {
  const { user, authLoading } = useAuth();
  const { moveModalTarget, setMoveModalTarget } = useStorage();
  const params = new URLSearchParams(window.location.search);
  const shareId = params.get('share');
  const sharePass = params.get('pass');

  const {
    activeCategory,
    viewMode,
    uploadFiles,
    isSubscriptionOpen,
    setIsSubscriptionOpen,
    currentMusicTrack,
    isMusicPlaying,
    setIsMusicPlaying,
    isMusicMuted,
    isMusicLooping,
    selectedItems,
    selectAllDisplayedItems,
    clearSelection,
    batchMoveToTrash,
    batchDeletePermanently,
    copyItemsToWindowsClipboard,
    setIsCommandPaletteOpen,
    activePreview,
    initialSyncDone,
    displayedFiles,
    displayedFolders,
    files,
    folders
  } = useStorage();
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [windowDragKind, setWindowDragKind] = useState(null); // 'external' | 'internal' | null
  const [gridMenu, setGridMenu] = useState(null);
  const [isAiCopilotOpen, setIsAiCopilotOpen] = useState(false);
  const [bootState, setBootState] = useState({
    phase: 'syncing',
    progress: 18,
    label: 'Syncing your cloud vault...'
  });

  const globalAudioRef = React.useRef(null);
  const bootStartedAtRef = React.useRef(Date.now());
  const bootSettledRef = React.useRef(false);
  const displayedFilesRef = React.useRef(displayedFiles);
  displayedFilesRef.current = displayedFiles;
  const vaultItemCountRef = React.useRef(0);
  vaultItemCountRef.current = (files?.length || 0) + (folders?.length || 0) + (displayedFolders?.length || 0);

  // Adaptive safety ceiling: wait up to 5.5s if cloud items haven't arrived yet (never flash empty vault)
  React.useEffect(() => {
    if (!user?.id || shareId) {
      bootSettledRef.current = false;
      setBootState({ phase: 'syncing', progress: 18, label: 'Syncing your cloud vault...' });
      return undefined;
    }

    bootSettledRef.current = false;
    bootStartedAtRef.current = Date.now();
    setBootState({ phase: 'syncing', progress: 24, label: 'Syncing your cloud vault...' });

    let fadeTimer = null;
    const finishFromCap = () => {
      if (bootSettledRef.current) return;
      bootSettledRef.current = true;
      setBootState({ phase: 'fading', progress: 100, label: 'Vault ready' });
      fadeTimer = setTimeout(() => {
        setBootState(prev => ({ ...prev, phase: 'done', progress: 100 }));
      }, 220);
    };

    const softCapTimer = setTimeout(() => {
      if (vaultItemCountRef.current > 0) finishFromCap();
    }, 2400);
    const hardCapTimer = setTimeout(finishFromCap, 5500);

    return () => {
      clearTimeout(softCapTimer);
      clearTimeout(hardCapTimer);
      clearTimeout(fadeTimer);
    };
  }, [user?.id, shareId]);

  // Pre-warm first screen of image previews cleanly once initial cloud sync resolves
  React.useEffect(() => {
    if (!user?.id || shareId || !initialSyncDone || bootSettledRef.current) return undefined;

    let settleTimer = null;
    let capTimer = null;
    let fadeTimer = null;
    let cancelled = false;

    const finishBoot = () => {
      if (cancelled || bootSettledRef.current) return;
      bootSettledRef.current = true;
      setBootState({ phase: 'fading', progress: 100, label: 'Vault ready' });
      fadeTimer = setTimeout(() => {
        setBootState(prev => ({ ...prev, phase: 'done', progress: 100 }));
      }, 220);
    };

    const isProdOrigin =
      typeof window !== 'undefined' &&
      !/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
    const firstScreenImages = (displayedFilesRef.current || [])
      .filter(f => f?.category === 'image')
      .slice(0, 18);

    if (firstScreenImages.length === 0) {
      setBootState({ phase: 'warming', progress: 100, label: 'Vault ready' });
      settleTimer = setTimeout(finishBoot, 200);
      return () => {
        cancelled = true;
        clearTimeout(settleTimer);
        clearTimeout(fadeTimer);
      };
    }

    const target = firstScreenImages.length;
    const warmStartedAt = Date.now();
    let doneCount = 0;

    setBootState({
      phase: 'warming',
      progress: 48,
      label: `Loading previews (0/${target})...`
    });

    const onOneDone = () => {
      if (cancelled || bootSettledRef.current) return;
      doneCount += 1;
      const pct = Math.min(99, 48 + Math.round((doneCount / target) * 52));
      setBootState({
        phase: 'warming',
        progress: pct,
        label: `Loading previews (${doneCount}/${target})...`
      });
      const elapsedWarm = Date.now() - warmStartedAt;
      if (doneCount >= target || (elapsedWarm >= 450 && doneCount >= Math.ceil(target * 0.85))) {
        finishBoot();
      }
    };

    const warmCapMs = Math.max(250, Math.min(1200, 3200 - (Date.now() - bootStartedAtRef.current)));
    capTimer = setTimeout(finishBoot, warmCapMs);

    for (const f of firstScreenImages) {
      let thumbSrc = null;
      if (isProdOrigin && !(f.blob instanceof Blob)) {
        if (!f.isChunked && f.telegramFileId) {
          const rangeQs =
            Number.isFinite(f.packOffset) && Number.isFinite(f.packLength) && f.packLength > 0
              ? `&start=${f.packOffset}&end=${f.packOffset + f.packLength - 1}`
              : '';
          thumbSrc = `/api/telegram-file?fileId=${encodeURIComponent(f.telegramFileId)}${rangeQs}&thumb=1&w=380`;
        } else if (f.isChunked && Array.isArray(f.parts) && f.parts.length > 0 && f.parts.length <= 8) {
          const partIds = [...f.parts]
            .sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0))
            .map(p => p?.fileId)
            .filter(Boolean);
          if (partIds.length > 0) {
            thumbSrc = `/api/telegram-file?fileIds=${encodeURIComponent(partIds.join(','))}&thumb=1&w=380`;
          }
        }
      }
      if (thumbSrc) {
        const img = new Image();
        img.onload = onOneDone;
        img.onerror = onOneDone;
        img.src = thumbSrc;
      } else {
        getCachedThumbUrlAsync(f).then(onOneDone, onOneDone);
      }
    }

    return () => {
      cancelled = true;
      clearTimeout(settleTimer);
      clearTimeout(capTimer);
      clearTimeout(fadeTimer);
    };
  }, [initialSyncDone, user?.id, shareId]);

  React.useEffect(() => {
    const clearDrag = () => setWindowDragKind(null);
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('drop', clearDrag, true);
    return () => {
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('drop', clearDrag, true);
    };
  }, []);

  // Global Desktop Keyboard Shortcuts (Ctrl+K, Ctrl+A, Delete, Escape)
  React.useEffect(() => {
    const handleGlobalKeyDown = (e) => {
      const tag = (e.target?.tagName || '').toUpperCase();
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen(prev => !prev);
        return;
      }

      if (isEditable || activePreview) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && selectedItems.length > 0) {
        const selText = typeof window !== 'undefined' && window.getSelection ? String(window.getSelection() || '') : '';
        if (!selText.trim()) {
          e.preventDefault();
          copyItemsToWindowsClipboard(selectedItems);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (activeCategory !== 'profile' && activeCategory !== 'converter') {
          e.preventDefault();
          selectAllDisplayedItems();
        }
      } else if (e.key === 'Delete' && selectedItems.length > 0) {
        e.preventDefault();
        if (activeCategory === 'trash') {
          batchDeletePermanently();
        } else {
          batchMoveToTrash();
        }
      } else if (e.key === 'Escape' && selectedItems.length > 0) {
        clearSelection();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [
    activeCategory,
    activePreview,
    selectedItems,
    selectAllDisplayedItems,
    clearSelection,
    batchMoveToTrash,
    batchDeletePermanently,
    copyItemsToWindowsClipboard,
    setIsCommandPaletteOpen
  ]);

  // Sync background music playback globally across all views & page reloads
  React.useEffect(() => {
    const audio = globalAudioRef.current;
    if (!audio) return;

    // Restore saved playback timestamp on fresh open / refresh
    try {
      const savedTime = sessionStorage.getItem('storagebank_music_time');
      if (savedTime && !isNaN(parseFloat(savedTime)) && audio.currentTime === 0) {
        audio.currentTime = parseFloat(savedTime);
      }
    } catch { }

    if (isMusicPlaying) {
      const attemptPlay = () => {
        const promise = audio.play();
        if (promise !== undefined) {
          promise.then(() => {
            // Playing successfully without block!
          }).catch(() => {
            // Autoplay blocked by browser policy — trigger immediately on first user micro-interaction
            const unlockAudio = () => {
              if (globalAudioRef.current) {
                globalAudioRef.current.play().catch(() => { });
              }
              ['pointerdown', 'click', 'keydown', 'scroll', 'touchstart', 'mousemove'].forEach(evt => {
                window.removeEventListener(evt, unlockAudio);
                document.removeEventListener(evt, unlockAudio);
              });
            };
            ['pointerdown', 'click', 'keydown', 'scroll', 'touchstart', 'mousemove'].forEach(evt => {
              window.addEventListener(evt, unlockAudio, { once: true, passive: true });
              document.addEventListener(evt, unlockAudio, { once: true, passive: true });
            });
          });
        }
      };

      attemptPlay();
    } else {
      audio.pause();
    }
  }, [isMusicPlaying, currentMusicTrack?.url]);

  // Drag and Drop anywhere on the window (distinguishes internal vault move vs external OS file upload)
  const handleWindowDragOver = (e) => {
    e.preventDefault();
    const types = Array.from(e.dataTransfer?.types || []);
    const internal = types.includes('application/json');
    if (internal) {
      e.dataTransfer.dropEffect = 'move';
      if (windowDragKind !== 'internal') setWindowDragKind('internal');
    } else if (types.includes('Files')) {
      e.dataTransfer.dropEffect = 'copy';
      if (windowDragKind !== 'external') setWindowDragKind('external');
    }
  };

  const handleWindowDragLeave = (e) => {
    if (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
      setWindowDragKind(null);
    }
  };

  const handleWindowDrop = (e) => {
    e.preventDefault();
    const kind = windowDragKind;
    setWindowDragKind(null);
    const types = Array.from(e.dataTransfer?.types || []);
    if (kind === 'internal' || types.includes('application/json')) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      uploadFiles(e.dataTransfer.files);
    }
  };

  const handleMainContextMenu = (e) => {
    if (['converter', 'profile', 'admin'].includes(activeCategory)) return;
    if (e.target.closest('input, textarea, select, [contenteditable="true"], .vault-item-menu, .modal-overlay')) return;
    e.preventDefault();
    setGridMenu({ x: e.clientX, y: e.clientY });
  };

  const renderMainContent = () => {
    if (shareId) {
      return (
        <Suspense fallback={<div className="loading-spinner"><Loader2 size={36} className="spin" /></div>}>
          <SharedFilePage sharedFileId={shareId} requiredPasscode={sharePass} />
        </Suspense>
      );
    }

    // Show spinner while Supabase restores session from localStorage
    if (authLoading) {
      return (
        <div style={{
          minHeight: '100vh', width: '100vw',
          background: 'radial-gradient(circle at 50% 20%, #1e1b4b 0%, #030712 100%)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0
        }}>
          <Loader2 size={48} color="#6366f1" style={{ animation: 'spin 1s linear infinite' }} />
        </div>
      );
    }

    // If no user is logged in, show the ultra-premium AuthLandingPage!
    if (!user) {
      return <AuthLandingPage />;
    }

    return (
      <div
        className={`app-container${windowDragKind === 'internal' ? ' is-internal-drag' : ''}`}
        onDragOver={handleWindowDragOver}
        onDragLeave={handleWindowDragLeave}
        onDrop={handleWindowDrop}
      >
        {/* Master PIN Passcode Lock Screen Modal */}
        <VaultPasscodeModal />

        {/* Full Window Drop Overlay (External OS File Uploads Only) */}
        {windowDragKind === 'external' && (
          <div style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(99, 102, 241, 0.28)',
            backdropFilter: 'blur(16px)',
            zIndex: 9999,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            border: '4px dashed var(--accent-primary)',
            animation: 'fadeIn 0.2s ease-out'
          }}>
            <UploadCloud size={72} color="var(--accent-primary)" className="pulse" />
            <h2 style={{ fontSize: '2rem', fontWeight: '800', marginTop: '16px', color: '#ffffff' }}>
              Drop files anywhere to upload instantly
            </h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '1.05rem', marginTop: '6px' }}>
              Your files will be encrypted and stored directly in your cloud vault
            </p>
          </div>
        )}

        {windowDragKind === 'internal' && (
          <div className="internal-drag-hint">
            <FolderInput size={15} color="var(--accent-primary)" />
            <span>Drop on a folder or path to move</span>
          </div>
        )}

        {/* Left Sidebar */}
        <Sidebar
          isOpen={isMobileSidebarOpen}
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={() => setIsSidebarCollapsed(prev => !prev)}
          onCloseMobile={() => setIsMobileSidebarOpen(false)}
        />

        {/* Mobile Backdrop */}
        {isMobileSidebarOpen && (
          <div
            onClick={() => setIsMobileSidebarOpen(false)}
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              background: 'rgba(0,0,0,0.6)',
              zIndex: 400
            }}
          />
        )}

        {/* Main Content Workspace */}
        <div style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          overflow: 'hidden',
          position: 'relative',
          zIndex: 1
        }}>
          {/* Navbar */}
          <Navbar
            onToggleMobileSidebar={() => {
              if (window.innerWidth <= 768) {
                setIsMobileSidebarOpen(prev => !prev);
              } else {
                setIsSidebarCollapsed(prev => !prev);
              }
            }}
            onOpenAiCopilot={() => setIsAiCopilotOpen(true)}
            onOpenSubscription={() => setIsSubscriptionOpen(true)}
          />

          {/* Scrollable Main Area */}
          <main
            onContextMenu={handleMainContextMenu}
            style={{
              flex: 1,
              padding: '24px',
              overflowY: 'auto',
              position: 'relative'
            }}
          >
            <Suspense fallback={<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '300px' }}><Loader2 size={32} color="var(--accent-primary)" style={{ animation: 'spin 1s linear infinite' }} /></div>}>
              {activeCategory === 'converter' ? (
                <ConverterStudioPage />
              ) : activeCategory === 'profile' ? (
                <ProfilePage />
              ) : activeCategory === 'admin' ? (
                <AdminPanelPage />
              ) : (
                <>
                  <Breadcrumbs />
                  {viewMode === 'grid' ? <FileGrid /> : <FileList />}
                </>
              )}
            </Suspense>
          </main>
        </div>

        {/* Ultra-Premium Floating Modules & Modals */}
        <CommandPalette />
        <ActivityLogDrawer />
        <MediaPlayerBar />
        <BatchActionBar />
        <GridContextMenu position={gridMenu} onClose={() => setGridMenu(null)} />
        <MobileBottomBar onOpenAiCopilot={() => setIsAiCopilotOpen(true)} />
        <AiCopilotDrawer isOpen={isAiCopilotOpen} onClose={() => setIsAiCopilotOpen(false)} />

        {/* Core Modals */}
        <UploadModal />
        <NewFolderModal />
        <FilePreviewModal />
        <ShareModal />
        <AuthModal />
        {/* Lazy Loaded Studio & Utility Modals */}
        <Suspense fallback={null}>
          <StorageAnalyticsModal />
          {isSubscriptionOpen && <SubscriptionModal isOpen={isSubscriptionOpen} onClose={() => setIsSubscriptionOpen(false)} />}
          <WindowsDriveModal />
        </Suspense>
        <MoveToFolderModal isOpen={Boolean(moveModalTarget)} onClose={() => setMoveModalTarget(null)} targetItemIds={moveModalTarget} />
        <ConfirmDialogModal />
        <ZipExtractModal />
        <TransferDock />
        <ToastContainer />

        {/* Fast Vault Boot Preloader Overlay — mounts workspace underneath for instant reveal */}
        {bootState.phase !== 'done' && (
          <div
            className={`vault-boot-overlay${bootState.phase === 'fading' ? ' is-fading' : ''}`}
            role="status"
            aria-live="polite"
          >
            <div className="vault-boot-card">
              <div className="vault-boot-emblem">
                <HardDrive size={26} color="#ffffff" />
              </div>
              <div className="vault-boot-title">StorageBank Vault</div>
              <div className="vault-boot-sub">
                {bootState.label}
                {files.length > 0 ? ` • ${files.length} items indexed` : ''}
              </div>
              <div className="vault-boot-bar-track">
                <div
                  className="vault-boot-bar-fill"
                  style={{ width: `${Math.max(8, Math.min(100, bootState.progress))}%` }}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {/* Permanent Global Background Music Engine — Never Unmounts on Route / Auth State */}
      <audio
        ref={globalAudioRef}
        src={currentMusicTrack?.url}
        muted={isMusicMuted}
        loop={isMusicLooping}
        onTimeUpdate={(e) => {
          if (e.target.currentTime > 0) {
            try {
              sessionStorage.setItem('storagebank_music_time', e.target.currentTime.toString());
            } catch { }
          }
        }}
        onEnded={() => { if (!isMusicLooping) setIsMusicPlaying(false); }}
      />
      {renderMainContent()}
    </>
  );
}


export default function App() {
  return (
    <AuthProvider>
      <StorageProvider>
        <AppContent />
      </StorageProvider>
    </AuthProvider>
  );
}
