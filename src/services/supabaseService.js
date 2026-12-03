// Supabase Service — uses official @supabase/supabase-js client for
// authenticated REST calls and Realtime subscriptions.
// Binary Blobs stay in IndexedDB; this service handles metadata only.

import { supabase } from '../lib/supabaseClient';

const withTimeout = (promise, ms = 4000) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), ms))
  ]);

const buildSupabaseFileRow = (fileRecord) => {
  let encodedStoragePath = fileRecord.storagePath || null;
  if (fileRecord.telegramFileId) {
    const hasPackMeta =
      Number.isFinite(fileRecord.packOffset) &&
      Number.isFinite(fileRecord.packLength) &&
      fileRecord.packLength >= 0;
    const hasRichMeta = Boolean(
      hasPackMeta ||
      (fileRecord.isChunked && Array.isArray(fileRecord.parts)) ||
      fileRecord.isEncrypted ||
      fileRecord.originalName ||
      fileRecord.originalMime ||
      fileRecord.sha256
    );
    encodedStoragePath = hasRichMeta
      ? JSON.stringify({
          tg: fileRecord.telegramFileId,
          msg: fileRecord.telegramMessageId || null,
          ...(hasPackMeta ? { off: fileRecord.packOffset, len: fileRecord.packLength } : {}),
          ...(fileRecord.isChunked && Array.isArray(fileRecord.parts) ? { parts: fileRecord.parts } : {}),
          ...(fileRecord.isEncrypted
            ? {
                enc: true,
                origName: fileRecord.originalName || null,
                origMime: fileRecord.originalMime || null
              }
            : {}),
          ...(fileRecord.sha256 ? { sha256: fileRecord.sha256 } : {})
        })
      : `tg:${fileRecord.telegramFileId}`;
  }

  return {
    id:           fileRecord.id,
    user_id:      fileRecord.userId,
    folder_id:    fileRecord.folderId  || null,
    name:         fileRecord.name,
    type:         fileRecord.type,
    category:     fileRecord.category,
    size:         fileRecord.size      || 0,
    storage_path: encodedStoragePath,
    starred:      fileRecord.starred   || false,
    in_trash:     fileRecord.inTrash   || false,
    created_at:   fileRecord.createdAt,
    updated_at:   fileRecord.updatedAt,
    tags:         fileRecord.tags      || []
  };
};

const buildSupabaseFolderRow = (folderRecord) => ({
  id:         folderRecord.id,
  user_id:    folderRecord.userId,
  parent_id:  folderRecord.parentId  || null,
  name:       folderRecord.name,
  color:      `${folderRecord.color || '#6366f1'}|${folderRecord.category || 'all'}`,
  starred:    folderRecord.starred   || false,
  in_trash:   folderRecord.inTrash   || false,
  created_at: folderRecord.createdAt,
  updated_at: folderRecord.updatedAt
});

// ── File Metadata Sync (Includes Telegram Cloud fileId/parts inside storage_path for cross-device sync) ──
export async function syncFileToSupabase(fileRecord) {
  if (!fileRecord || !fileRecord.id || !fileRecord.userId) return;
  try {
    const { error } = await withTimeout(
      supabase.from('vault_files').upsert(buildSupabaseFileRow(fileRecord), { onConflict: 'id' }),
      4000
    );

    if (error) {
      console.warn('[Supabase] syncFile error:', error.message);
      return false;
    }
    return true;
  } catch {
    // Offline or timed out - safe to ignore
    return false;
  }
}

export async function syncFilesBulkToSupabase(fileRecords) {
  const valid = (Array.isArray(fileRecords) ? fileRecords : []).filter(r => r && r.id && r.userId);
  if (valid.length === 0) return true;
  let allOk = true;
  const BATCH = 100;
  for (let i = 0; i < valid.length; i += BATCH) {
    const rows = valid.slice(i, i + BATCH).map(buildSupabaseFileRow);
    try {
      const { error } = await withTimeout(
        supabase.from('vault_files').upsert(rows, { onConflict: 'id' }),
        8000
      );
      if (error) {
        console.warn('[Supabase] bulkSyncFiles error:', error.message);
        allOk = false;
      }
    } catch {
      allOk = false;
    }
  }
  return allOk;
}

// ── Folder Metadata Sync (Encodes color|category for cross-device category preservation) ──
export async function syncFolderToSupabase(folderRecord) {
  if (!folderRecord || !folderRecord.id || !folderRecord.userId) return false;
  try {
    const { error } = await withTimeout(
      supabase.from('vault_folders').upsert(buildSupabaseFolderRow(folderRecord), { onConflict: 'id' }),
      4000
    );

    if (error) {
      console.warn('[Supabase] syncFolder error:', error.message);
      return false;
    }
    return true;
  } catch {
    // Offline or timed out - safe to ignore
    return false;
  }
}

export async function syncFoldersBulkToSupabase(folderRecords) {
  const valid = (Array.isArray(folderRecords) ? folderRecords : []).filter(r => r && r.id && r.userId);
  if (valid.length === 0) return true;
  let allOk = true;
  const BATCH = 100;
  for (let i = 0; i < valid.length; i += BATCH) {
    const rows = valid.slice(i, i + BATCH).map(buildSupabaseFolderRow);
    try {
      const { error } = await withTimeout(
        supabase.from('vault_folders').upsert(rows, { onConflict: 'id' }),
        8000
      );
      if (error) {
        console.warn('[Supabase] bulkSyncFolders error:', error.message);
        allOk = false;
      }
    } catch {
      allOk = false;
    }
  }
  return allOk;
}

// ── Activity Log Sync ─────────────────────────────────────────────────────────
export async function syncActivityLogToSupabase(logRecord) {
  try {
    const { error } = await withTimeout(
      supabase.from('activity_logs').upsert({
        id:        logRecord.id,
        user_id:   logRecord.userId,
        action:    logRecord.action,
        details:   logRecord.details,
        timestamp: logRecord.timestamp,
        status:    logRecord.status
      }, { onConflict: 'id' }),
      2000
    );

    if (error) console.warn('[Supabase] syncLog error:', error.message);
  } catch {
    // Offline or timed out - safe to ignore
  }
}

// ── Delete File ───────────────────────────────────────────────────────────────
export async function deleteFileFromSupabase(id) {
  if (!id) return false;
  try {
    const { error } = await withTimeout(
      supabase.from('vault_files').delete().eq('id', id),
      4000
    );
    if (error) {
      console.warn('[Supabase] deleteFile error:', error.message);
      return false;
    }
    return true;
  } catch {
    // Offline or timed out - safe to ignore
    return false;
  }
}

export async function deleteFilesBulkFromSupabase(ids = []) {
  const valid = (Array.isArray(ids) ? ids : []).filter(Boolean).map(String);
  if (valid.length === 0) return true;
  let allOk = true;
  const BATCH = 40;
  for (let i = 0; i < valid.length; i += BATCH) {
    const batch = valid.slice(i, i + BATCH);
    let batchOk = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { error } = await withTimeout(
          supabase.from('vault_files').delete().in('id', batch),
          15000
        );
        if (!error) {
          batchOk = true;
          break;
        }
        console.warn('[Supabase] bulkDeleteFiles error:', error.message);
      } catch {}
      if (attempt === 0) await new Promise(r => setTimeout(r, 600));
    }
    if (!batchOk) allOk = false;
  }
  return allOk;
}

// ── Delete Folder ─────────────────────────────────────────────────────────────
export async function deleteFolderFromSupabase(id) {
  if (!id) return false;
  try {
    const { error } = await withTimeout(
      supabase.from('vault_folders').delete().eq('id', id),
      4000
    );
    if (error) {
      console.warn('[Supabase] deleteFolder error:', error.message);
      return false;
    }
    return true;
  } catch {
    // Offline or timed out - safe to ignore
    return false;
  }
}

export async function deleteFoldersBulkFromSupabase(ids = []) {
  const valid = (Array.isArray(ids) ? ids : []).filter(Boolean).map(String);
  if (valid.length === 0) return true;
  let allOk = true;
  const BATCH = 40;
  for (let i = 0; i < valid.length; i += BATCH) {
    const batch = valid.slice(i, i + BATCH);
    let batchOk = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { error } = await withTimeout(
          supabase.from('vault_folders').delete().in('id', batch),
          15000
        );
        if (!error) {
          batchOk = true;
          break;
        }
        console.warn('[Supabase] bulkDeleteFolders error:', error.message);
      } catch {}
      if (attempt === 0) await new Promise(r => setTimeout(r, 600));
    }
    if (!batchOk) allOk = false;
  }
  return allOk;
}

export async function emptyTrashInSupabase(userId) {
  if (!userId) return false;
  try {
    const [filesRes, foldersRes] = await Promise.all([
      withTimeout(
        supabase
          .from('vault_files')
          .delete()
          .eq('user_id', userId)
          .eq('in_trash', true)
          .not('id', 'like', 'pcdrv_%'),
        15000
      ),
      withTimeout(
        supabase
          .from('vault_folders')
          .delete()
          .eq('user_id', userId)
          .eq('in_trash', true)
          .not('id', 'like', 'pcdrv_%'),
        15000
      )
    ]);
    if (filesRes.error) console.warn('[Supabase] emptyTrash files error:', filesRes.error.message);
    if (foldersRes.error) console.warn('[Supabase] emptyTrash folders error:', foldersRes.error.message);
    return Boolean(!filesRes.error && !foldersRes.error);
  } catch (err) {
    console.warn('[Supabase] emptyTrash error:', err?.message || err);
    return false;
  }
}

// ── O(1) Row Mappers & PC Drive Namespace Isolation ──────────────────────────
export const isPcDriveRecordId = (id) => typeof id === 'string' && id.startsWith('pcdrv_');

export function mapSupabaseFileRow(item) {
  if (!item) return null;
  const rawPath = item.storage_path || null;
  let storageProvider = null;
  let telegramFileId = null;
  let telegramMessageId = null;
  let parts = null;
  let isChunked = false;
  let packOffset = null;
  let packLength = null;
  let isEncrypted = Boolean(item.name?.endsWith('.sbank.enc'));
  let originalName = null;
  let originalMime = null;
  let sha256 = null;
  let storagePath = rawPath;

  if (typeof rawPath === 'string' && rawPath.startsWith('tg:')) {
    storageProvider = 'telegram';
    telegramFileId = rawPath.slice(3);
    storagePath = null;
  } else if (typeof rawPath === 'string' && rawPath.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawPath);
      if (parsed && (parsed.tg || parsed.parts)) {
        storageProvider = 'telegram';
        telegramFileId = parsed.tg || null;
        telegramMessageId = parsed.msg || null;
        parts = Array.isArray(parsed.parts) ? parsed.parts : null;
        isChunked = Boolean(parts && parts.length > 0);
        if (Number.isFinite(parsed.off) && Number.isFinite(parsed.len) && parsed.len >= 0) {
          packOffset = parsed.off;
          packLength = parsed.len;
        }
        isEncrypted = Boolean(parsed.enc || item.name?.endsWith('.sbank.enc'));
        originalName = parsed.origName || null;
        originalMime = parsed.origMime || null;
        sha256 = parsed.sha256 || null;
        storagePath = null;
      }
    } catch {}
  }

  return {
    id:                item.id,
    userId:            item.user_id,
    folderId:          item.folder_id,
    name:              item.name,
    type:              item.type,
    category:          item.category,
    size:              item.size,
    storagePath,
    storageProvider,
    telegramFileId,
    telegramMessageId,
    parts,
    isChunked,
    packOffset,
    packLength,
    isEncrypted,
    originalName,
    originalMime,
    sha256,
    starred:           !!item.starred,
    inTrash:           !!item.in_trash,
    createdAt:         item.created_at,
    updatedAt:         item.updated_at,
    tags:              Array.isArray(item.tags) ? item.tags : [],
    syncedToCloud:     true
  };
}

export function mapSupabaseFolderRow(item) {
  if (!item) return null;
  const rawColor = item.color || '#6366f1';
  const [cleanColor, decodedCat] = rawColor.includes('|')
    ? rawColor.split('|')
    : [rawColor, 'all'];

  return {
    id:            item.id,
    userId:        item.user_id,
    parentId:      item.parent_id,
    name:          item.name,
    color:         cleanColor || '#6366f1',
    category:      decodedCat || 'all',
    starred:       !!item.starred,
    inTrash:       !!item.in_trash,
    createdAt:     item.created_at,
    updatedAt:     item.updated_at,
    syncedToCloud: true
  };
}

// ── Paginated Fetch Files for User (handles >1,000 rows without truncation) ───
export async function fetchFilesFromSupabaseWithStatus(userId) {
  if (!userId) return { ok: false, items: [] };
  const PAGE_SIZE = 1000;
  const MAX_ROWS = 50000;
  try {
    const allRows = [];
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
      const { data, error } = await withTimeout(
        supabase
          .from('vault_files')
          .select('*')
          .eq('user_id', userId)
          .not('id', 'like', 'pcdrv_%')
          .order('id', { ascending: true })
          .range(offset, offset + PAGE_SIZE - 1),
        15000
      );

      if (error || !Array.isArray(data)) {
        return { ok: false, items: [] };
      }

      allRows.push(...data);
      if (data.length < PAGE_SIZE) break;
    }

    return {
      ok: true,
      items: allRows.filter(row => row && !isPcDriveRecordId(row.id)).map(mapSupabaseFileRow)
    };
  } catch {
    return { ok: false, items: [] };
  }
}

export async function fetchFilesFromSupabase(userId) {
  const res = await fetchFilesFromSupabaseWithStatus(userId);
  return res.items;
}

// ── Paginated Fetch Folders for User (handles >1,000 rows without truncation) ─
export async function fetchFoldersFromSupabaseWithStatus(userId) {
  if (!userId) return { ok: false, items: [] };
  const PAGE_SIZE = 1000;
  const MAX_ROWS = 50000;
  try {
    const allRows = [];
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
      const { data, error } = await withTimeout(
        supabase
          .from('vault_folders')
          .select('*')
          .eq('user_id', userId)
          .not('id', 'like', 'pcdrv_%')
          .order('id', { ascending: true })
          .range(offset, offset + PAGE_SIZE - 1),
        15000
      );

      if (error || !Array.isArray(data)) {
        return { ok: false, items: [] };
      }

      allRows.push(...data);
      if (data.length < PAGE_SIZE) break;
    }

    return {
      ok: true,
      items: allRows.filter(row => row && !isPcDriveRecordId(row.id)).map(mapSupabaseFolderRow)
    };
  } catch {
    return { ok: false, items: [] };
  }
}

export async function fetchFoldersFromSupabase(userId) {
  const res = await fetchFoldersFromSupabaseWithStatus(userId);
  return res.items;
}

// ── Fetch Activity Logs for User ──────────────────────────────────────────────
export async function fetchActivityLogsFromSupabase(userId) {
  if (!userId) return [];
  try {
    const { data, error } = await withTimeout(
      supabase
        .from('activity_logs')
        .select('*')
        .eq('user_id', userId)
        .neq('action', 'PC_DRIVE_STATE')
        .neq('action', 'CACHE_POLICY')
        .order('timestamp', { ascending: false })
        .limit(200),
      2000
    );

    if (error) {
      return [];
    }
    if (!Array.isArray(data)) return [];

    return data.map(item => ({
      id:        item.id,
      userId:    item.user_id,
      action:    item.action,
      details:   item.details,
      timestamp: item.timestamp,
      status:    item.status
    }));
  } catch {
    return [];
  }
}

// ── Delete Activity Logs (preserves BKASH_REQUEST & PC_DRIVE_STATE rows) ─────
export async function deleteActivityLogsFromSupabase(userId) {
  if (!userId) return false;
  try {
    const { error } = await withTimeout(
      supabase
        .from('activity_logs')
        .delete()
        .eq('user_id', userId)
        .neq('action', 'BKASH_REQUEST')
        .neq('action', 'PC_DRIVE_STATE')
        .neq('action', 'CACHE_POLICY'),
      4000
    );
    if (error) {
      console.warn('[Supabase] deleteActivityLogs error:', error.message);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ── Cross-Device Mounted PC Drive Registry (PC_DRIVE_STATE in activity_logs) ─
export async function syncDriveStateToSupabase(userId, driveRecord) {
  if (!userId || !driveRecord?.id) return false;
  try {
    const now = new Date().toISOString();
    const status = driveRecord.status === 'unmounted' ? 'unmounted' : 'mounted';
    const payload = {
      ...driveRecord,
      userId,
      status,
      updatedAt: driveRecord.updatedAt || now
    };
    const { error } = await withTimeout(
      supabase.from('activity_logs').upsert({
        id: driveRecord.id,
        user_id: userId,
        action: 'PC_DRIVE_STATE',
        details: JSON.stringify(payload),
        timestamp: payload.updatedAt,
        status
      }, { onConflict: 'id' }),
      4000
    );
    if (error) {
      console.warn('[Supabase] syncDriveState error:', error.message);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function fetchDriveStatesFromSupabase(userId) {
  if (!userId) return [];
  try {
    const { data, error } = await withTimeout(
      supabase
        .from('activity_logs')
        .select('id, details, status, timestamp')
        .eq('user_id', userId)
        .eq('action', 'PC_DRIVE_STATE')
        .order('timestamp', { ascending: false })
        .limit(50),
      4000
    );
    if (error || !Array.isArray(data)) return [];
    const results = [];
    for (const row of data) {
      try {
        const parsed = typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {});
        results.push({
          ...parsed,
          id: row.id,
          status: row.status || parsed.status || 'mounted',
          updatedAt: parsed.updatedAt || row.timestamp
        });
      } catch {}
    }
    return results;
  } catch {
    return [];
  }
}

export async function deleteDriveStateFromSupabase(driveId) {
  if (!driveId) return false;
  try {
    const { error } = await withTimeout(
      supabase.from('activity_logs').delete().eq('id', driveId),
      4000
    );
    return !error;
  } catch {
    return false;
  }
}

export async function syncCachePolicyToSupabase(userId, policy) {
  if (!userId || !policy) return false;
  try {
    const now = new Date().toISOString();
    const { error } = await withTimeout(
      supabase.from('activity_logs').upsert({
        id: `cache_policy_${userId}`,
        user_id: userId,
        action: 'CACHE_POLICY',
        details: JSON.stringify({ ...policy, updatedAt: now }),
        timestamp: now,
        status: policy.autoCleanEnabled ? 'active' : 'paused'
      }, { onConflict: 'id' }),
      4000
    );
    return !error;
  } catch {
    return false;
  }
}

export async function fetchCachePolicyFromSupabase(userId) {
  if (!userId) return null;
  try {
    const { data, error } = await withTimeout(
      supabase
        .from('activity_logs')
        .select('details')
        .eq('id', `cache_policy_${userId}`)
        .limit(1),
      4000
    );
    if (error || !Array.isArray(data) || !data[0]?.details) return null;
    return typeof data[0].details === 'string' ? JSON.parse(data[0].details) : data[0].details;
  } catch {
    return null;
  }
}

// ── Realtime Subscription via official @supabase/supabase-js channels ─────────
// Returns an unsubscribe function.
export function subscribeToSupabaseRealtime(userId, onDataChange) {
  if (!userId) return () => {};

  try {
    const channel = supabase
      .channel(`vault-realtime-${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'vault_files',   filter: `user_id=eq.${userId}` },
        onDataChange
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'vault_folders', filter: `user_id=eq.${userId}` },
        onDataChange
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'activity_logs', filter: `user_id=eq.${userId}` },
        onDataChange
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          console.log('[Supabase Realtime] ✅ Subscribed to vault changes');
        }
      });

    return () => {
      try { supabase.removeChannel(channel); } catch {}
    };
  } catch {
    return () => {};
  }
}

// ── Realtime Subscription for User Profile (Instant avatar/theme/plan/suspend sync) ─
export function subscribeToProfileRealtime(userId, onProfileChange) {
  if (!userId) return () => {};

  try {
    const channel = supabase
      .channel(`profile-realtime-${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'profiles', filter: `id=eq.${userId}` },
        onProfileChange
      )
      .subscribe();

    return () => {
      try { supabase.removeChannel(channel); } catch {}
    };
  } catch {
    return () => {};
  }
}

// ── Real Cloud Binary Storage (vault-files bucket) ───────────────────────────
export async function uploadFileBlobToSupabase(userId, fileId, fileName, blob) {
  if (!blob || !userId) return null;
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storagePath = `${userId}/${fileId}_${safeName}`;
  try {
    const { data, error } = await supabase.storage
      .from('vault-files')
      .upload(storagePath, blob, {
        upsert: true,
        contentType: blob.type || 'application/octet-stream'
      });
    if (error) {
      console.warn('[Supabase Storage] Upload error:', error.message);
      return null;
    }
    return data?.path || storagePath;
  } catch (err) {
    console.warn('[Supabase Storage] Upload exception:', err);
    return null;
  }
}

export async function downloadFileBlobFromSupabase(storagePath) {
  if (!storagePath) return null;
  try {
    const { data, error } = await supabase.storage
      .from('vault-files')
      .download(storagePath);
    if (error || !data) {
      console.warn('[Supabase Storage] Download error:', error?.message);
      return null;
    }
    return data; // Returns binary Blob directly
  } catch (err) {
    console.warn('[Supabase Storage] Download exception:', err);
    return null;
  }
}

export async function getFileSignedUrlFromSupabase(storagePath, expiresIn = 3600) {
  if (!storagePath) return null;
  try {
    const { data, error } = await supabase.storage
      .from('vault-files')
      .createSignedUrl(storagePath, expiresIn);
    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  } catch {
    return null;
  }
}

export async function deleteFileBlobFromSupabase(storagePath) {
  if (!storagePath) return;
  try {
    await supabase.storage.from('vault-files').remove([storagePath]);
  } catch {}
}

