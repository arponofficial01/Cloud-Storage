/**
 * Unified Storage Quota & Subscription Tier Management for StorageBank
 * Priced in BDT (৳) with bKash payment verification.
 * Every user receives 10 TB free storage with full AES-256 client encryption.
 * Upgrades expand storage to 20 TB (Pro) or 50 TB (Ultra).
 */

export const BKASH_MERCHANT_NUMBER = '01794240669';

export const STORAGE_PLANS = {
  FREE: {
    id: 'free',
    key: 'free',
    name: 'Free Vault',
    displayName: 'Free Tier (10 TB)',
    quotaLabel: '10 TB',
    quotaGB: 10240,
    quotaBytes: 10 * 1024 * 1024 * 1024 * 1024,
    webQuotaLabel: '5 TB',
    webQuotaGB: 5120,
    webQuotaBytes: 5 * 1024 * 1024 * 1024 * 1024,
    pcQuotaLabel: '5 TB',
    pcQuotaGB: 5120,
    pcQuotaBytes: 5 * 1024 * 1024 * 1024 * 1024,
    splitLabel: '5 TB Web + 5 TB PC Drive',
    price: '৳0 / Forever',
    priceBDT: 0,
    badge: 'DEFAULT',
    features: [
      '5 TB Web Vault + 5 TB PC Cloud Drive (10 TB Total)',
      'Client-Side AES-256-GCM Encryption',
      'High-Speed Cloud Vault Sync',
      'Instant Document, PDF & Video Studio',
      'Full Drag & Drop and Category Folders',
      '1 Dedicated Native Windows Drive per PC'
    ]
  },
  PRO: {
    id: 'pro',
    key: 'pro',
    name: 'Pro Vault',
    displayName: 'Pro Tier (20 TB)',
    quotaLabel: '20 TB',
    quotaGB: 20480,
    quotaBytes: 20 * 1024 * 1024 * 1024 * 1024,
    webQuotaLabel: '10 TB',
    webQuotaGB: 10240,
    webQuotaBytes: 10 * 1024 * 1024 * 1024 * 1024,
    pcQuotaLabel: '10 TB',
    pcQuotaGB: 10240,
    pcQuotaBytes: 10 * 1024 * 1024 * 1024 * 1024,
    splitLabel: '10 TB Web + 10 TB PC Drive',
    price: '৳199 / Month',
    priceBDT: 199,
    badge: 'POPULAR',
    features: [
      '10 TB Web Vault + 10 TB PC Cloud Drive (20 TB Total)',
      'Multi-Device Web Sync & Isolated PC Drive',
      'Gemini AI Vault Copilot Assistant',
      'Priority Batch Format Conversion',
      'Unlimited Version History & Recovery',
      '1 Dedicated Native Windows Drive per PC'
    ]
  },
  ULTRA: {
    id: 'ultra',
    key: 'ultra',
    name: 'Ultra Vault',
    displayName: 'Ultra Tier (50 TB)',
    quotaLabel: '50 TB',
    quotaGB: 51200,
    quotaBytes: 50 * 1024 * 1024 * 1024 * 1024,
    webQuotaLabel: '25 TB',
    webQuotaGB: 25600,
    webQuotaBytes: 25 * 1024 * 1024 * 1024 * 1024,
    pcQuotaLabel: '25 TB',
    pcQuotaGB: 25600,
    pcQuotaBytes: 25 * 1024 * 1024 * 1024 * 1024,
    splitLabel: '25 TB Web + 25 TB PC Drive',
    price: '৳499 / Month',
    priceBDT: 499,
    badge: 'MAXIMUM',
    features: [
      '25 TB Web Vault + 25 TB PC Cloud Drive (50 TB Total)',
      'Zero-Knowledge End-to-End Encryption',
      'Dedicated High-Bandwidth CDN Stream',
      '1 Dedicated Native Windows Drive per PC',
      '24/7 Priority Support & Audit Logs',
      'Full PDF, Word & Media Production Suite'
    ]
  }
};

export function getPlanQuota(planName) {
  if (!planName) return STORAGE_PLANS.FREE;
  const p = String(planName).toLowerCase();
  if (p.includes('ultra') || p.includes('50 tb') || p.includes('enterprise')) {
    return STORAGE_PLANS.ULTRA;
  }
  if (p.includes('pro') || p.includes('20 tb') || p.includes('2 tb') || p.includes('lifetime')) {
    return STORAGE_PLANS.PRO;
  }
  return STORAGE_PLANS.FREE;
}

export function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}
