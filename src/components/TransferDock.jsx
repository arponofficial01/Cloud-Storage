import React, { useState, useEffect, useRef } from 'react';
import { useStorage } from '../context/StorageContext';
import { formatBytes } from '../utils/planQuotas';
import { Cloud, CheckCircle2, ChevronDown, ChevronUp, Loader2, Clock, AlertTriangle, X } from 'lucide-react';

function formatEta(sec) {
  if (!sec || sec <= 0) return '';
  if (sec < 60) return `~${sec}s left`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `~${m}m ${s}s left` : `~${m}m left`;
}

export function TransferDock() {
  const { uploadProgress, cloudSyncCount, clearTransferDock } = useStorage();
  const [minimized, setMinimized] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [justCompleted, setJustCompleted] = useState(false);
  const wasTransferringRef = useRef(false);
  const hadFailuresRef = useRef(false);

  const isActive = Boolean(uploadProgress?.active || cloudSyncCount > 0);
  const hasFailures = Boolean(
    (uploadProgress?.summary?.failedCount || uploadProgress?.failedCount || 0) > 0
  );
  hadFailuresRef.current = hasFailures;

  useEffect(() => {
    let timer = null;
    if (isActive) {
      if (!wasTransferringRef.current) {
        setDismissed(false);
      }
      wasTransferringRef.current = true;
      setJustCompleted(false);
    } else if (wasTransferringRef.current) {
      wasTransferringRef.current = false;
      setJustCompleted(true);
      timer = setTimeout(() => {
        setJustCompleted(false);
      }, hadFailuresRef.current ? 4500 : 3500);
    }
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [isActive]);

  if (dismissed || (!isActive && !justCompleted)) return null;

  const phase = uploadProgress?.phase || (isActive ? 'uploading' : 'done');
  const isLocalDownload = phase === 'downloading' || phase === 'exporting';
  const rateLimitSec = uploadProgress?.rateLimitSeconds || 0;
  const isPacing = !justCompleted && !isLocalDownload && (phase === 'pacing' || rateLimitSec > 0);
  const isStaging = !justCompleted && !isLocalDownload && phase === 'staging';

  const hasLivePct = Boolean(uploadProgress?.active) && typeof uploadProgress?.percentage === 'number';
  const rawPct = hasLivePct ? uploadProgress.percentage : 0;
  const displayPct = isActive ? Math.min(99, rawPct) : 100;
  const pct = hasLivePct
    ? Math.max(4, Math.min(99, displayPct))
    : isActive
      ? 60
      : 100;

  const summary = uploadProgress?.summary;
  const completedCount = uploadProgress?.completedFiles ?? 0;
  const totalFiles = uploadProgress?.totalFiles ?? 0;
  const fileIndex = uploadProgress?.fileIndex ?? completedCount;
  const failedCount = summary?.failedCount ?? uploadProgress?.failedCount ?? 0;
  const etaText = formatEta(uploadProgress?.etaSeconds);

  const borderColor = justCompleted
    ? failedCount > 0
      ? '1px solid rgba(245, 158, 11, 0.42)'
      : '1px solid rgba(16, 185, 129, 0.35)'
    : isPacing
      ? '1px solid rgba(245, 158, 11, 0.4)'
      : '1px solid var(--border-strong)';

  const barColor = justCompleted
    ? failedCount > 0
      ? '#f59e0b'
      : 'var(--accent-emerald)'
    : isPacing
      ? '#f59e0b'
      : 'var(--accent-primary)';

  const headerTitle = justCompleted
    ? failedCount > 0
      ? `Completed with ${failedCount} issue${failedCount === 1 ? '' : 's'}`
      : uploadProgress?.completedLabel || (isLocalDownload ? 'Ready on Windows' : 'Web Vault Synced')
    : isLocalDownload
      ? uploadProgress?.label || (phase === 'downloading' ? 'Downloading Folder...' : 'Saving to Windows...')
      : isStaging
        ? 'Preparing Web Vault...'
        : isPacing
          ? `Cloud Queue Pacing · ${rateLimitSec}s`
          : cloudSyncCount > 0
            ? `Web Vault Sync (${cloudSyncCount} stream${cloudSyncCount === 1 ? '' : 's'})`
            : 'Syncing Web Vault';

  const badgeText = isPacing
    ? `${displayPct}%`
    : hasLivePct
      ? `${displayPct}%`
      : 'Syncing';

  const rightMetricText = isPacing
    ? `Next batch in ${rateLimitSec}s${etaText ? ` · ${etaText}` : ''}`
    : uploadProgress?.speedBytesPerSec > 0
      ? `${formatBytes(uploadProgress.speedBytesPerSec)}/s${etaText ? ` · ${etaText}` : ''}`
      : etaText;

  return (
    <div
      className="transfer-dock"
      style={{
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        width: 'min(340px, calc(100vw - 24px))',
        background: 'var(--bg-modal)',
        border: borderColor,
        borderRadius: '10px',
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.48)',
        zIndex: 2200,
        overflow: 'hidden',
        animation: 'iosSpring 0.18s cubic-bezier(0.16, 1, 0.3, 1)'
      }}
    >
      {/* Header */}
      <div
        onClick={() => setMinimized(m => !m)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: '10px 12px',
          background: 'var(--bg-surface)',
          cursor: 'pointer',
          borderBottom: minimized ? 'none' : '1px solid var(--border-subtle)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          {justCompleted ? (
            failedCount > 0 ? (
              <AlertTriangle size={15} color="#f59e0b" style={{ flexShrink: 0 }} />
            ) : (
              <CheckCircle2 size={15} color="var(--accent-emerald)" style={{ flexShrink: 0 }} />
            )
          ) : isPacing ? (
            <Clock size={15} color="#f59e0b" style={{ flexShrink: 0 }} />
          ) : (
            <Loader2 size={15} color="var(--accent-primary)" className="spin" style={{ flexShrink: 0 }} />
          )}
          <span
            style={{
              fontSize: '0.78rem',
              fontWeight: 600,
              color: 'var(--text-primary)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {headerTitle}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
          {!justCompleted && (
            <span
              style={{
                fontSize: '0.7rem',
                fontWeight: 700,
                color: isPacing ? '#f59e0b' : 'var(--accent-primary)',
                fontFamily: 'monospace'
              }}
            >
              {badgeText}
            </span>
          )}
          {minimized ? <ChevronUp size={14} color="var(--text-muted)" /> : <ChevronDown size={14} color="var(--text-muted)" />}
          <button
            type="button"
            title="Dismiss transfer status"
            onClick={(e) => {
              e.stopPropagation();
              setDismissed(true);
              setJustCompleted(false);
              if (!cloudSyncCount && typeof clearTransferDock === 'function') {
                clearTransferDock();
              }
            }}
            style={{
              background: 'none',
              border: 'none',
              padding: '2px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-muted)',
              cursor: 'pointer'
            }}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {!minimized && (
        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '7px' }}>
          {justCompleted ? (
            <div style={{ fontSize: '0.73rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              {failedCount > 0 ? (
                <AlertTriangle size={13} color="#f59e0b" style={{ flexShrink: 0 }} />
              ) : (
                <Cloud size={13} color="var(--accent-emerald)" style={{ flexShrink: 0 }} />
              )}
              <span>
                {failedCount > 0
                  ? `${summary?.syncedCount ?? uploadProgress?.completedFiles ?? 0} completed · ${failedCount} issue(s)`
                  : uploadProgress?.statusNote
                    ? uploadProgress.statusNote
                    : summary?.syncedCount
                      ? `${summary.syncedCount} file(s) synced across web devices.`
                      : 'All changes synced across web devices.'}
              </span>
            </div>
          ) : (
            <>
              {/* Row 1: File counter pill + Speed / ETA or Pacing timer */}
              {totalFiles > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '0.7rem' }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      padding: '1px 6px',
                      borderRadius: '4px',
                      background: isPacing ? 'rgba(245, 158, 11, 0.12)' : 'rgba(99, 102, 241, 0.12)',
                      color: isPacing ? '#f59e0b' : 'var(--accent-primary)',
                      fontWeight: 600,
                      fontVariantNumeric: 'tabular-nums',
                      flexShrink: 0
                    }}
                  >
                    {isStaging
                      ? `Preparing ${fileIndex}/${totalFiles}`
                      : `${fileIndex} / ${totalFiles} files`}
                    {uploadProgress?.chunkLabel ? ` · ${uploadProgress.chunkLabel}` : ''}
                  </span>
                  {rightMetricText && (
                    <span
                      style={{
                        color: isPacing ? '#f59e0b' : 'var(--text-muted)',
                        fontWeight: isPacing ? 600 : 500,
                        fontVariantNumeric: 'tabular-nums',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                      }}
                    >
                      {rightMetricText}
                    </span>
                  )}
                </div>
              )}

              {/* Row 2: Active filename + Bytes loaded / total */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '0.73rem' }}>
                <span
                  style={{
                    color: 'var(--text-secondary)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                >
                  {uploadProgress?.active && uploadProgress?.fileName
                    ? uploadProgress.fileName
                    : `${cloudSyncCount} active cloud stream${cloudSyncCount === 1 ? '' : 's'}`}
                </span>
                {uploadProgress?.active && uploadProgress.totalBytes > 0 && (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.69rem', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                    {formatBytes(uploadProgress.loadedBytes)} / {formatBytes(uploadProgress.totalBytes)}
                  </span>
                )}
              </div>

              {/* Optional dynamic quota pacing or Cloud Pack telemetry */}
              {(isPacing || uploadProgress?.statusNote) && (
                <div
                  style={{
                    fontSize: '0.68rem',
                    color: isPacing ? '#f59e0b' : 'var(--text-muted)',
                    fontWeight: isPacing ? 500 : 400
                  }}
                >
                  {uploadProgress?.statusNote || `Resuming cloud upload in ${rateLimitSec}s`}
                </div>
              )}

              {/* Progress bar */}
              <div style={{ width: '100%', height: '5px', borderRadius: '999px', background: 'var(--bg-input)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${pct}%`,
                    height: '100%',
                    borderRadius: '999px',
                    background: barColor,
                    transition: 'width 0.2s ease, background-color 0.2s ease'
                  }}
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
