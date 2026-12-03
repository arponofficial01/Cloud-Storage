import React, { useState, useEffect } from 'react';
import {
  ShieldCheck,
  X,
  Check,
  HardDrive,
  Lock,
  ArrowLeft,
  Loader2,
  CheckCircle2,
  Smartphone,
  Copy,
  Clock,
  AlertCircle
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useStorage } from '../context/StorageContext';
import { STORAGE_PLANS, BKASH_MERCHANT_NUMBER, getPlanQuota, formatBytes } from '../utils/planQuotas';
import { supabase, isLiveSupabase } from '../lib/supabaseClient';

export function SubscriptionModal({ isOpen, onClose }) {
  const { user, updateUserProfile } = useAuth();
  const { storageStats, addToast } = useStorage();

  const [checkoutPlan, setCheckoutPlan] = useState(null);
  const [senderBkash, setSenderBkash] = useState('');
  const [trxId, setTrxId] = useState('');
  const [copiedNumber, setCopiedNumber] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [paymentSuccess, setPaymentSuccess] = useState(false);
  const [formError, setFormError] = useState('');
  const [recentRequests, setRecentRequests] = useState([]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    const loadRecentRequests = async () => {
      const mergedMap = new Map();
      try {
        const txRaw = localStorage.getItem('storagebank_bkash_transactions');
        const txList = txRaw ? JSON.parse(txRaw) : [];
        if (Array.isArray(txList)) {
          for (const tx of txList) {
            const belongsToUser =
              (user?.id && tx.userId === user.id) ||
              (user?.email && tx.userEmail === user.email) ||
              (!user?.id && tx.userId === 'local');
            if (belongsToUser && tx?.id) {
              mergedMap.set(tx.id, tx);
            }
          }
        }
      } catch {
        // Ignore storage read errors
      }

      if (isLiveSupabase && user?.id) {
        try {
          const { data } = await supabase
            .from('activity_logs')
            .select('id, details, status, timestamp')
            .eq('action', 'BKASH_REQUEST')
            .eq('user_id', user.id)
            .order('timestamp', { ascending: false })
            .limit(6);

          if (!cancelled && Array.isArray(data)) {
            for (const row of data) {
              try {
                const parsed = typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {});
                const txObj = {
                  ...parsed,
                  id: row.id,
                  status: row.status || parsed.status || 'pending',
                  timestamp: parsed.timestamp || row.timestamp
                };
                mergedMap.set(row.id, txObj);
              } catch {
                // Skip malformed log row
              }
            }
          }
        } catch {
          // Offline or unauthenticated
        }
      }

      if (!cancelled) {
        const sorted = Array.from(mergedMap.values())
          .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
          .slice(0, 3);
        setRecentRequests(sorted);
      }
    };

    loadRecentRequests();
    return () => {
      cancelled = true;
    };
  }, [isOpen, paymentSuccess, user?.id, user?.email]);

  if (!isOpen) return null;

  const currentPlanObj = getPlanQuota(user?.plan);
  const usedBytes = storageStats?.totalBytes || 0;
  const quotaBytes = currentPlanObj.webQuotaBytes;
  const usagePercent = Math.min(100, Math.max(0.01, (usedBytes / quotaBytes) * 100)).toFixed(2);

  const handleDowngradeToFree = async () => {
    const res = await updateUserProfile({ plan: STORAGE_PLANS.FREE.displayName });
    if (res.success) {
      if (addToast) addToast('Storage plan set to Free Tier (10 TB).', 'info');
    }
  };

  const handleStartCheckout = (targetPlan) => {
    setCheckoutPlan(targetPlan);
    setSenderBkash('');
    setTrxId('');
    setFormError('');
    setPaymentSuccess(false);
  };

  const handleCopyBkash = () => {
    navigator.clipboard.writeText(BKASH_MERCHANT_NUMBER.replace(/-/g, ''));
    setCopiedNumber(true);
    if (addToast) addToast('Copied bKash number to clipboard', 'info');
    setTimeout(() => setCopiedNumber(false), 2000);
  };

  const handleProcessBkashPayment = async (e) => {
    e.preventDefault();
    if (!checkoutPlan) return;

    const cleanPhone = senderBkash.replace(/\D/g, '');
    if (cleanPhone.length < 11) {
      setFormError('Please enter a valid 11-digit bKash mobile number (e.g. 017XXXXXXXX).');
      return;
    }
    if (trxId.trim().length < 6) {
      setFormError('Please enter a valid bKash Transaction ID (TrxID).');
      return;
    }

    setFormError('');
    setIsProcessing(true);

    const txRecord = {
      id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      userId: user?.id || 'local',
      userName: user?.username || 'Vault User',
      userEmail: user?.email || 'user@storagebank.vault',
      plan: checkoutPlan.displayName,
      amount: checkoutPlan.priceLabel || `৳${checkoutPlan.priceBDT} BDT`,
      senderBkash: cleanPhone,
      trxId: trxId.trim().toUpperCase(),
      status: 'pending',
      timestamp: new Date().toISOString()
    };

    try {
      const txRaw = localStorage.getItem('storagebank_bkash_transactions');
      const txList = txRaw ? JSON.parse(txRaw) : [];
      txList.unshift(txRecord);
      localStorage.setItem('storagebank_bkash_transactions', JSON.stringify(txList.slice(0, 50)));
    } catch {}

    // Persist cross-device to Supabase so Admin Console on any PC/phone immediately sees the pending TrxID
    if (isLiveSupabase) {
      try {
        await supabase.from('activity_logs').upsert({
          id: txRecord.id,
          user_id: txRecord.userId,
          action: 'BKASH_REQUEST',
          details: JSON.stringify(txRecord),
          timestamp: txRecord.timestamp,
          status: 'pending'
        }, { onConflict: 'id' });
      } catch (err) {
        console.warn('[bKash Sync] Cloud queue warning:', err);
      }
    }

    await new Promise(r => setTimeout(r, 400));

    setIsProcessing(false);
    setPaymentSuccess(true);
    if (addToast) {
      addToast(`bKash TrxID ${trxId.toUpperCase()} submitted for Admin verification.`, 'info');
    }
    setTimeout(() => {
      setCheckoutPlan(null);
      setPaymentSuccess(false);
    }, 2400);
  };

  const planList = [STORAGE_PLANS.FREE, STORAGE_PLANS.PRO, STORAGE_PLANS.ULTRA];

  return (
    <div className="modal-overlay" style={{ zIndex: 4000 }} onClick={onClose}>
      <div
        className="modal-content"
        onClick={e => e.stopPropagation()}
        style={{
          maxWidth: checkoutPlan ? '500px' : '780px',
          width: '95vw',
          maxHeight: '92vh',
          overflowY: 'auto',
          padding: '24px',
          borderRadius: '12px',
          position: 'relative',
          background: 'var(--bg-modal)',
          border: '1px solid var(--border-subtle)',
          transition: 'all 0.2s ease'
        }}
      >
        <button
          className="btn btn-ghost btn-icon"
          onClick={onClose}
          style={{ position: 'absolute', top: '16px', right: '16px', padding: '4px' }}
        >
          <X size={16} />
        </button>

        {/* ── BKASH CHECKOUT PAYMENT VIEW ──────────────────────────────── */}
        {checkoutPlan ? (
          <div>
            <button
              className="btn btn-ghost"
              onClick={() => { setCheckoutPlan(null); setPaymentSuccess(false); }}
              style={{ padding: '4px 8px', fontSize: '0.78rem', gap: '6px', marginBottom: '14px', borderRadius: '6px' }}
            >
              <ArrowLeft size={13} />
              <span>Back to Plans</span>
            </button>

            {/* bKash Header Banner (Matte Obsidian + Subtle Rose Accent) */}
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              padding: '14px 16px',
              borderRadius: '10px',
              background: 'var(--bg-surface)',
              border: '1px solid rgba(225, 29, 72, 0.28)',
              marginBottom: '16px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{
                  width: '42px',
                  height: '42px',
                  borderRadius: '9px',
                  background: 'rgba(225, 29, 72, 0.12)',
                  border: '1px solid rgba(225, 29, 72, 0.3)',
                  color: 'var(--accent-rose)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontWeight: 800,
                  fontSize: '0.78rem',
                  flexShrink: 0
                }}>
                  bKash
                </div>
                <div>
                  <h3 style={{ fontSize: '1.02rem', fontWeight: 700, margin: 0, color: 'var(--text-primary)' }}>
                    bKash Payment &bull; {checkoutPlan.name}
                  </h3>
                  <p style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', margin: '2px 0 0 0' }}>
                    {checkoutPlan.quotaGB >= 1024 ? `${checkoutPlan.quotaGB / 1024} TB` : `${checkoutPlan.quotaGB} GB`} Cloud Storage &bull; <strong>{checkoutPlan.price}</strong>
                  </p>
                </div>
              </div>
              <span style={{
                fontSize: '0.88rem',
                fontWeight: 700,
                color: 'var(--accent-rose)',
                background: 'var(--bg-input)',
                padding: '4px 10px',
                borderRadius: '6px',
                border: '1px solid rgba(225, 29, 72, 0.28)'
              }}>
                ৳{checkoutPlan.priceBDT}
              </span>
            </div>

            {/* 3-Step Visual Progress Strip */}
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, 1fr)',
              gap: '8px',
              marginBottom: '14px'
            }}>
              {[
                { num: '1', label: `Send to ${BKASH_MERCHANT_NUMBER}`, active: !paymentSuccess },
                { num: '2', label: 'Submit TrxID', active: Boolean(trxId.trim()) || paymentSuccess },
                { num: '3', label: 'Admin Approves', active: paymentSuccess }
              ].map((step) => (
                <div
                  key={step.num}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '7px',
                    padding: '7px 9px',
                    borderRadius: '8px',
                    background: step.active ? 'rgba(225, 29, 72, 0.08)' : 'var(--bg-surface)',
                    border: step.active ? '1px solid rgba(225, 29, 72, 0.25)' : '1px solid var(--border-subtle)',
                    fontSize: '0.7rem',
                    fontWeight: 600,
                    color: step.active ? 'var(--text-primary)' : 'var(--text-muted)'
                  }}
                >
                  <span style={{
                    width: '18px',
                    height: '18px',
                    borderRadius: '50%',
                    background: step.active ? 'var(--accent-rose)' : 'var(--bg-input)',
                    color: step.active ? '#ffffff' : 'var(--text-muted)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '0.65rem',
                    fontWeight: 800,
                    flexShrink: 0
                  }}>
                    {step.num}
                  </span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {step.label}
                  </span>
                </div>
              ))}
            </div>

            {paymentSuccess ? (
              <div style={{
                background: 'rgba(16, 185, 129, 0.1)',
                border: '1px solid rgba(16, 185, 129, 0.3)',
                padding: '24px',
                borderRadius: '9px',
                textAlign: 'center',
                color: 'var(--accent-emerald)'
              }}>
                <CheckCircle2 size={36} style={{ margin: '0 auto 10px auto', display: 'block' }} />
                <h4 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>bKash TrxID Submitted for Verification</h4>
                <p style={{ fontSize: '0.82rem', margin: '6px 0 0 0', opacity: 0.9 }}>
                  TrxID <strong>{trxId.toUpperCase()}</strong> has been queued for Admin approval. Your quota will upgrade to {checkoutPlan.displayName} upon verification.
                </p>
              </div>
            ) : (
              <form onSubmit={handleProcessBkashPayment} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {/* bKash Number Card */}
                <div style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '9px',
                  padding: '14px'
                }}>
                  <div style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '6px' }}>
                    STEP 1: SEND MONEY / PAYMENT TO BKASH NUMBER
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Smartphone size={16} color="var(--accent-rose)" />
                      <span style={{ fontSize: '1.1rem', fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '0.03em', fontFamily: 'monospace' }}>
                        {BKASH_MERCHANT_NUMBER}
                      </span>
                      <span style={{
                        fontSize: '0.66rem',
                        padding: '2px 6px',
                        borderRadius: '4px',
                        background: 'rgba(225, 29, 72, 0.1)',
                        color: 'var(--accent-rose)',
                        border: '1px solid rgba(225, 29, 72, 0.25)',
                        fontWeight: 600
                      }}>
                        Personal / Payment
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleCopyBkash}
                      style={{ padding: '5px 10px', fontSize: '0.74rem', borderRadius: '6px', gap: '5px' }}
                    >
                      {copiedNumber ? <Check size={12} color="var(--accent-emerald)" /> : <Copy size={12} />}
                      <span>{copiedNumber ? 'Copied' : 'Copy Number'}</span>
                    </button>
                  </div>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '8px', lineHeight: 1.5 }}>
                    Open your <strong>bKash App</strong> or dial <strong>*247#</strong> &rarr; Send <strong>৳{checkoutPlan.priceBDT} BDT</strong> to <strong>{BKASH_MERCHANT_NUMBER}</strong> &rarr; Enter your bKash number and Transaction ID below.
                  </div>
                </div>

                {formError && (
                  <div style={{
                    padding: '9px 12px',
                    borderRadius: '7px',
                    background: 'rgba(244, 63, 94, 0.1)',
                    border: '1px solid rgba(244, 63, 94, 0.25)',
                    color: 'var(--accent-rose)',
                    fontSize: '0.78rem'
                  }}>
                    {formError}
                  </div>
                )}

                <div>
                  <label style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-muted)', display: 'block', marginBottom: '5px' }}>
                    YOUR BKASH ACCOUNT NUMBER
                  </label>
                  <input
                    type="tel"
                    className="input-text"
                    placeholder="e.g. 017XXXXXXXX"
                    value={senderBkash}
                    onChange={e => setSenderBkash(e.target.value)}
                    required
                    style={{ width: '100%', padding: '9px 12px', fontSize: '0.86rem', borderRadius: '7px' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-muted)', display: 'block', marginBottom: '5px' }}>
                    BKASH TRANSACTION ID (TrxID)
                  </label>
                  <input
                    type="text"
                    className="input-text"
                    placeholder="e.g. BKS94M2X7Q"
                    value={trxId}
                    onChange={e => setTrxId(e.target.value.toUpperCase())}
                    required
                    style={{ width: '100%', padding: '9px 12px', fontSize: '0.86rem', borderRadius: '7px', fontFamily: 'monospace', letterSpacing: '0.05em' }}
                  />
                </div>

                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isProcessing}
                  style={{
                    width: '100%',
                    padding: '10px',
                    fontSize: '0.86rem',
                    fontWeight: 700,
                    borderRadius: '7px',
                    marginTop: '4px',
                    justifyContent: 'center',
                    gap: '6px'
                  }}
                >
                  {isProcessing ? (
                    <><Loader2 size={16} className="spin" /> <span>Verifying bKash TrxID...</span></>
                  ) : (
                    <><Lock size={14} /> <span>Verify ৳{checkoutPlan.priceBDT} bKash Payment &amp; Activate</span></>
                  )}
                </button>
              </form>
            )}
          </div>
        ) : (
          /* ── TIERS OVERVIEW ────────────────────────────────────────── */
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '18px' }}>
              <div style={{
                width: '40px', height: '40px', borderRadius: '9px',
                background: 'var(--bg-surface)', color: 'var(--accent-primary)',
                border: '1px solid var(--border-subtle)',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                <HardDrive size={20} />
              </div>
              <div>
                <h3 style={{ fontSize: '1.1rem', fontWeight: 700, margin: 0, color: 'var(--text-primary)' }}>
                  Storage Quotas &amp; Subscription Plans (BDT)
                </h3>
                <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '2px 0 0 0' }}>
                  All accounts include 10 TB free storage. Upgrade anytime via instant bKash payment.
                </p>
              </div>
            </div>

            {/* Active Storage Quota Bar */}
            <div style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '9px',
              padding: '16px',
              marginBottom: '20px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  Web Vault Storage Usage
                </span>
                <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                  {formatBytes(usedBytes)} of {formatBytes(quotaBytes)} Web &bull; {currentPlanObj.pcQuotaLabel} PC Drive ({usagePercent}%)
                </span>
              </div>
              <div style={{
                height: '7px',
                borderRadius: '999px',
                background: 'var(--bg-input)',
                border: '1px solid var(--border-subtle)',
                overflow: 'hidden'
              }}>
                <div style={{
                  height: '100%',
                  width: `${Math.max(1, usagePercent)}%`,
                  borderRadius: '999px',
                  background: 'var(--accent-primary)',
                  transition: 'width 0.3s ease'
                }} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '10px', fontSize: '0.74rem', color: 'var(--text-muted)', flexWrap: 'wrap', gap: '8px' }}>
                <span>Active Tier: <strong style={{ color: 'var(--text-primary)' }}>{currentPlanObj.displayName}</strong></span>
                <span>bKash Merchant / Payment: <strong style={{ color: 'var(--text-primary)', fontFamily: 'monospace' }}>{BKASH_MERCHANT_NUMBER}</strong></span>
                <span>Files Stored: <strong style={{ color: 'var(--text-primary)' }}>{storageStats?.totalFiles || 0}</strong></span>
              </div>
            </div>

            {/* 3 Tier Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '20px' }}>
              {planList.map(plan => {
                const isActive = currentPlanObj.id === plan.id;
                const isFree = plan.id === 'free';

                return (
                  <div
                    key={plan.id}
                    style={{
                      background: isActive ? 'var(--bg-surface-hover)' : 'var(--bg-surface)',
                      border: isActive ? '2px solid var(--accent-primary)' : '1px solid var(--border-subtle)',
                      borderRadius: '10px',
                      padding: '16px',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      position: 'relative'
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                        <span style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                          {plan.name}
                        </span>
                        <span style={{
                          fontSize: '0.62rem',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          background: isActive ? 'var(--accent-primary)' : 'var(--bg-input)',
                          color: isActive ? '#ffffff' : 'var(--text-muted)',
                          border: '1px solid var(--border-subtle)',
                          fontWeight: 700
                        }}>
                          {plan.badge}
                        </span>
                      </div>

                      <div style={{ fontSize: '1.3rem', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '2px' }}>
                        {plan.quotaGB >= 1024 ? `${plan.quotaGB / 1024} TB` : `${plan.quotaGB} GB`}
                      </div>
                      <div style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--accent-primary)', marginBottom: '4px' }}>
                        {plan.splitLabel}
                      </div>
                      <div style={{ fontSize: '0.82rem', fontWeight: 700, color: isFree ? 'var(--accent-emerald)' : 'var(--accent-secondary)', marginBottom: '14px' }}>
                        {plan.price}
                      </div>

                      <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
                        {plan.features.map((feat, fIdx) => (
                          <li key={fIdx} style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', lineHeight: 1.35 }}>
                            <Check size={13} color="var(--accent-emerald)" style={{ flexShrink: 0, marginTop: '2px' }} />
                            <span>{feat}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {isActive ? (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled
                        style={{
                          marginTop: '16px',
                          width: '100%',
                          fontSize: '0.8rem',
                          padding: '8px',
                          justifyContent: 'center',
                          fontWeight: 600,
                          opacity: 0.8
                        }}
                      >
                        Active Plan
                      </button>
                    ) : isFree ? (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={handleDowngradeToFree}
                        style={{
                          marginTop: '16px',
                          width: '100%',
                          fontSize: '0.8rem',
                          padding: '8px',
                          justifyContent: 'center',
                          fontWeight: 600
                        }}
                      >
                        Switch to Free (10 TB)
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => handleStartCheckout(plan)}
                        style={{
                          marginTop: '16px',
                          width: '100%',
                          fontSize: '0.8rem',
                          padding: '8px',
                          justifyContent: 'center',
                          fontWeight: 600,
                          gap: '6px'
                        }}
                      >
                        <Smartphone size={13} />
                        <span>Pay with bKash ({plan.price.split(' ')[0]})</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Live Recent bKash Requests Strip */}
            {recentRequests.length > 0 && (
              <div style={{
                marginBottom: '16px',
                padding: '12px 14px',
                borderRadius: '9px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)'
              }}>
                <div style={{
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: 'var(--text-muted)',
                  marginBottom: '8px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between'
                }}>
                  <span>Your Recent bKash Requests</span>
                  <span style={{ fontSize: '0.68rem', fontWeight: 500 }}>Auto-syncs with Admin approval</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {recentRequests.map((req) => {
                    const st = String(req.status || 'pending').toLowerCase();
                    const isApproved = st === 'approved';
                    const isRejected = st === 'rejected';
                    const badgeColor = isApproved
                      ? 'var(--accent-emerald)'
                      : isRejected
                        ? 'var(--accent-rose)'
                        : '#f59e0b';
                    const badgeBg = isApproved
                      ? 'rgba(16, 185, 129, 0.12)'
                      : isRejected
                        ? 'rgba(244, 63, 94, 0.12)'
                        : 'rgba(245, 158, 11, 0.12)';
                    const badgeLabel = isApproved ? 'Approved' : isRejected ? 'Rejected' : 'Pending Verification';

                    return (
                      <div
                        key={req.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          flexWrap: 'wrap',
                          padding: '7px 10px',
                          borderRadius: '7px',
                          background: 'var(--bg-input)',
                          fontSize: '0.76rem'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{req.plan}</span>
                          <span style={{ color: 'var(--text-muted)', fontFamily: 'monospace', fontSize: '0.72rem' }}>
                            TrxID: {req.trxId}
                          </span>
                          {req.amount && (
                            <span style={{ color: 'var(--text-secondary)', fontSize: '0.72rem' }}>
                              ({req.amount})
                            </span>
                          )}
                        </div>
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '0.68rem',
                          fontWeight: 700,
                          color: badgeColor,
                          background: badgeBg,
                          border: `1px solid ${badgeBg}`
                        }}>
                          {isApproved ? <CheckCircle2 size={11} /> : isRejected ? <AlertCircle size={11} /> : <Clock size={11} />}
                          <span>{badgeLabel}</span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px',
              fontSize: '0.74rem',
              color: 'var(--text-muted)',
              paddingTop: '12px',
              borderTop: '1px solid var(--border-subtle)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <ShieldCheck size={14} color="var(--accent-emerald)" />
                <span>Free Tier (10 TB) is active by default. Pro (৳199/mo) &amp; Ultra (৳499/mo) activate via bKash verification.</span>
              </div>
              <span style={{ color: 'var(--text-secondary)', fontWeight: 600, fontFamily: 'monospace' }}>bKash: {BKASH_MERCHANT_NUMBER}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
