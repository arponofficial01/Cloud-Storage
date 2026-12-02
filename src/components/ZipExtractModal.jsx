import React, { useState, useEffect } from 'react';
import { useStorage } from '../context/StorageContext';
import { Archive, Lock, Eye, EyeOff, FolderOutput, X, AlertCircle, Loader2, ShieldCheck } from 'lucide-react';

export function ZipExtractModal() {
  const { zipExtractPrompt, closeZipExtractPrompt, confirmZipExtract } = useStorage();
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [extractLocation, setExtractLocation] = useState('subfolder'); // 'subfolder' | 'current'
  const [conflictMode, setConflictMode] = useState('replace'); // 'replace' | 'skip'
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!zipExtractPrompt) {
      setPassword('');
      setShowPass(false);
      setSubmitting(false);
      return;
    }
    setExtractLocation(zipExtractPrompt.defaultLocation || 'subfolder');
    setConflictMode(zipExtractPrompt.defaultConflictMode || 'replace');
    setSubmitting(false);
  }, [zipExtractPrompt]);

  if (!zipExtractPrompt) return null;

  const {
    fileRecord,
    zipSummary,
    subfolderName,
    conflictCount = 0,
    errorMessage = ''
  } = zipExtractPrompt;

  const isEncrypted = Boolean(zipSummary?.isEncrypted);

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (submitting) return;
    if (isEncrypted && !password) return;

    setSubmitting(true);
    try {
      await confirmZipExtract({
        password,
        extractLocation,
        conflictMode
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      style={{
        zIndex: 9600,
        background: 'rgba(3, 7, 18, 0.8)',
        backdropFilter: 'blur(10px)'
      }}
      onClick={() => !submitting && closeZipExtractPrompt()}
    >
      <div
        className="modal-content"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '450px',
          width: '92vw',
          borderRadius: '12px',
          padding: 0,
          background: 'var(--bg-modal)',
          border: '1px solid var(--border-strong)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.72)',
          overflow: 'hidden'
        }}
      >
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '14px 18px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-surface)'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <div style={{
              width: '32px',
              height: '32px',
              borderRadius: '8px',
              background: isEncrypted ? 'rgba(245, 158, 11, 0.14)' : 'rgba(99, 102, 241, 0.14)',
              border: `1px solid ${isEncrypted ? 'rgba(245, 158, 11, 0.34)' : 'rgba(99, 102, 241, 0.34)'}`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: isEncrypted ? '#f59e0b' : 'var(--accent-primary)',
              flexShrink: 0
            }}>
              {isEncrypted ? <Lock size={15} /> : <Archive size={15} />}
            </div>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ fontSize: '0.94rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {isEncrypted ? 'Enter Archive Password' : 'Extract ZIP Archive'}
              </h3>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '1px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {fileRecord?.name} • {zipSummary?.fileCount || 0} file(s)
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            disabled={submitting}
            onClick={closeZipExtractPrompt}
            style={{ width: '28px', height: '28px', padding: 0 }}
          >
            <X size={15} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {errorMessage && (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'rgba(244, 63, 94, 0.12)',
              border: '1px solid rgba(244, 63, 94, 0.32)',
              color: '#fda4af',
              fontSize: '0.8rem',
              lineHeight: 1.4
            }}>
              <AlertCircle size={15} style={{ flexShrink: 0 }} />
              <span>{errorMessage}</span>
            </div>
          )}

          {isEncrypted && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                ZIP Password ({zipSummary?.encryptedCount || zipSummary?.fileCount || 0} encrypted file(s))
              </label>
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <input
                  type={showPass ? 'text' : 'password'}
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter archive password..."
                  style={{
                    width: '100%',
                    padding: '9px 36px 9px 12px',
                    borderRadius: '8px',
                    background: 'var(--bg-input)',
                    border: '1px solid var(--border-strong)',
                    color: 'var(--text-primary)',
                    fontSize: '0.86rem',
                    outline: 'none'
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowPass(v => !v)}
                  title={showPass ? 'Hide password' : 'Show password'}
                  style={{
                    position: 'absolute',
                    right: '8px',
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--text-muted)',
                    cursor: 'pointer',
                    padding: '4px',
                    display: 'flex',
                    alignItems: 'center'
                  }}
                >
                  {showPass ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
              Extraction Destination
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setExtractLocation('subfolder')}
                style={{
                  padding: '8px 10px',
                  borderRadius: '8px',
                  fontSize: '0.76rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textAlign: 'left',
                  background: extractLocation === 'subfolder' ? 'rgba(99, 102, 241, 0.16)' : 'var(--bg-input)',
                  border: `1px solid ${extractLocation === 'subfolder' ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
                  color: 'var(--text-primary)'
                }}
              >
                New Folder
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  /{subfolderName}
                </div>
              </button>
              <button
                type="button"
                onClick={() => setExtractLocation('current')}
                style={{
                  padding: '8px 10px',
                  borderRadius: '8px',
                  fontSize: '0.76rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textAlign: 'left',
                  background: extractLocation === 'current' ? 'rgba(99, 102, 241, 0.16)' : 'var(--bg-input)',
                  border: `1px solid ${extractLocation === 'current' ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
                  color: 'var(--text-primary)'
                }}
              >
                Current Folder
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '2px' }}>
                  Extract here directly
                </div>
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <ShieldCheck size={13} color="#10b981" />
              <span>Duplicate Protection {conflictCount > 0 ? `(${conflictCount} matching item(s) found)` : '(No Duplicates)'}</span>
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setConflictMode('replace')}
                style={{
                  padding: '8px 10px',
                  borderRadius: '8px',
                  fontSize: '0.76rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textAlign: 'left',
                  background: conflictMode === 'replace' ? 'rgba(16, 185, 129, 0.14)' : 'var(--bg-input)',
                  border: `1px solid ${conflictMode === 'replace' ? '#10b981' : 'var(--border-subtle)'}`,
                  color: 'var(--text-primary)'
                }}
              >
                Overwrite Matching
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '2px' }}>
                  Updates existing cleanly
                </div>
              </button>
              <button
                type="button"
                onClick={() => setConflictMode('skip')}
                style={{
                  padding: '8px 10px',
                  borderRadius: '8px',
                  fontSize: '0.76rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textAlign: 'left',
                  background: conflictMode === 'skip' ? 'rgba(99, 102, 241, 0.16)' : 'var(--bg-input)',
                  border: `1px solid ${conflictMode === 'skip' ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
                  color: 'var(--text-primary)'
                }}
              >
                Skip Existing
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 400, marginTop: '2px' }}>
                  Keep existing files untouched
                </div>
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '4px' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={submitting}
              onClick={closeZipExtractPrompt}
              style={{ fontSize: '0.82rem', padding: '7px 14px' }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || (isEncrypted && !password)}
              style={{ fontSize: '0.82rem', padding: '7px 16px', gap: '6px' }}
            >
              {submitting ? <Loader2 size={14} className="spin" /> : <FolderOutput size={14} />}
              <span>{submitting ? 'Decrypting & Extracting...' : 'Extract Cleanly'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
