import { createClient } from '@supabase/supabase-js';

const DEFAULT_SUPABASE_URL = 'https://nshouyvazixvyvxdbvwc.supabase.co';
const DEFAULT_SUPABASE_KEY = 'sb_publishable_i6WOKuVsV76wfEa6okBagg_xzEMzBrD';

export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || import.meta.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL;
export const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || import.meta.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_KEY;

const rawUrl = SUPABASE_URL;
const rawKey = SUPABASE_ANON_KEY;

// Detect if a legitimate custom Supabase project is configured
export const isLiveSupabase = Boolean(
  rawUrl &&
  !rawUrl.includes('hbecbsxdagfcmlrruoxc') &&
  !rawUrl.includes('tevidnouvazxndgzlvsl') &&
  !rawUrl.includes('example.supabase.co') &&
  !rawUrl.includes('your-project') &&
  rawKey &&
  (rawKey.startsWith('ey') || rawKey.startsWith('sb_publishable_') || rawKey.length > 20)
);

// If live credentials are provided, use official Supabase client.
// Otherwise, use a safe local client stub to eliminate all ERR_NAME_NOT_RESOLVED network errors.
export const supabase = isLiveSupabase
  ? createClient(rawUrl, rawKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    })
  : {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
        signInWithPassword: async () => ({
          data: { user: null },
          error: { message: 'Cloud Supabase instance not connected. Operating in Local Vault mode.' }
        }),
        signUp: async () => ({
          data: { user: null },
          error: { message: 'Cloud Supabase instance not connected. Operating in Local Vault mode.' }
        }),
        signOut: async () => ({ error: null }),
        updateUser: async () => ({ error: null })
      },
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
            limit: () => ({
              order: () => Promise.resolve({ data: [], error: null })
            })
          })
        }),
        upsert: async () => ({ error: null }),
        delete: () => ({ eq: async () => ({ error: null }) }),
        update: () => ({ eq: async () => ({ error: null }) })
      }),
      channel: () => ({
        on: function() { return this; },
        subscribe: (cb) => { if (cb) cb('SUBSCRIBED'); return this; }
      }),
      removeChannel: () => {},
      storage: {
        from: () => ({
          upload: async () => ({ data: null, error: { message: 'Local Vault Mode' } }),
          download: async () => ({ data: null, error: { message: 'Local Vault Mode' } }),
          createSignedUrl: async () => ({ data: null, error: { message: 'Local Vault Mode' } }),
          remove: async () => ({ data: null, error: null })
        })
      }
    };
