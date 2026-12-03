import React, { useState, useEffect, useRef } from 'react';
import { useStorage } from '../context/StorageContext';
import { formatBytes } from '../utils/planQuotas';
import { Cloud, CheckCircle2, ChevronDown, ChevronUp, Loader2, X } from 'lucide-react';

export function TransferDock() {
  const { uploadProgress, cloudSyncCount, clearTransferDock } = useStorage();
  const [minimized, setMinimized] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [justCompleted, setJustCompleted] = useState(false);
  const wasTransferringRef = useRef(false);

  const isActive = Boolean(uploadProgress?.active || cloudSyncCount > 0);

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
      }, 2800);
    }
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [isActive]);

  if (dismissed || (!isActive && !justCompleted)) return null;

  const hasLivePct = Boolean(uploadProgress?.active) && typeof uploadProgress?.percentage === 'number';
  const rawPct = hasLivePct ? uploadProgress.percentage : 0;
  const displayPct = isActive && cloudSyncCount > 0 ? Math.min(99, rawPct) : rawPct;
  const pct = hasLivePct
    ? Math.max(4, Math.min(99, displayPct))
    : isActive
    ? 60
    : 100;

  return (
    <div
      className="transfer-dock"
      style={{
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        width: '310px',
        background: 'var(--bg-modal)',
        border: justCompleted ? '1px solid rgba(16, 185, 129, 0.35)' : '1px solid var(--border-strong)',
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
            <CheckCircle2 size={15} color="var(--accent-emerald)" style={{ flexShrink: 0 }} />
          ) : (
            <Loader2 size={15} color="var(--accent-primary)" className="spin" style={{ flexShrink: 0 }} />
          )}
          <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {justCompleted
              ? 'Synced across all devices'
              : cloudSyncCount > 0
              ? `Cloud Syncing (${cloudSyncCount} active)`
              : 'Uploading to Vault'}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
          {!justCompleted && (
            <span style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--accent-primary)', fontFamily: 'monospace' }}>
              {hasLivePct ? `${displayPct}%` : 'Syncing'}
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
        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {justCompleted ? (
            <div style={{ fontSize: '0.73rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Cloud size={13} color="var(--accent-emerald)" />
              <span>All changes committed to Cloud Vault.</span>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '0.73rem' }}>
                <span style={{ color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {uploadProgress?.active && uploadProgress?.fileName
                    ? uploadProgress.fileName
                    : `${cloudSyncCount} background cloud stream${cloudSyncCount !== 1 ? 's' : ''}`}
                </span>
                {uploadProgress?.active && uploadProgress.totalBytes > 0 && (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.69rem', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                    {formatBytes(uploadProgress.loadedBytes)} / {formatBytes(uploadProgress.totalBytes)}
                    {uploadProgress?.speedBytesPerSec > 0 && !uploadProgress?.statusNote
                      ? ` · ${formatBytes(uploadProgress.speedBytesPerSec)}/s`
                      : ''}
                  </span>
                )}
              </div>
              {uploadProgress?.active && uploadProgress?.statusNote && (
                <div style={{ fontSize: '0.69rem', color: '#f59e0b', fontWeight: 500 }}>
                  {uploadProgress.statusNote}
                </div>
              )}
              <div style={{ width: '100%', height: '5px', borderRadius: '999px', background: 'var(--bg-input)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${pct}%`,
                    height: '100%',
                    borderRadius: '999px',
                    background: 'var(--accent-primary)',
                    transition: 'width 0.2s ease'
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
