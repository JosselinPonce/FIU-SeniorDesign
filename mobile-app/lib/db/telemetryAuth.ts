import 'react-native-url-polyfill/auto';
import { createClient, type Session } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';
import { AppState } from 'react-native';

const url = process.env.EXPO_PUBLIC_TELEMETRY_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_TELEMETRY_SUPABASE_PUBLISHABLE_KEY;
const askUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const normalize = (endpoint: string | undefined) => endpoint?.replace(/\/$/, '').toLowerCase();

export const telemetryProject = url && /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url) &&
  key?.startsWith('sb_publishable_') && normalize(url) !== normalize(askUrl) ? { url, key } : null;
const storageKey = 'drivesense-telemetry-auth-v1';
const storage = {
  getItem: (name: string) => SecureStore.getItemAsync(name),
  setItem: (name: string, value: string) => SecureStore.setItemAsync(name, value, {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  }),
  removeItem: (name: string) => SecureStore.deleteItemAsync(name),
};
const client = telemetryProject
  ? createClient(telemetryProject.url, telemetryProject.key, { auth: { storageKey, storage, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } })
  : null;

type Credential = { userId: string; token: string; revision: number; expiresAt: number };
let current: Credential | null = null;
let revision = 0;
let enrolling = false;
const listeners = new Set<() => void>();

function publish(session: Session | null) {
  const valid = session?.user.app_metadata?.telemetry_enrolled === true && session.user.is_anonymous !== true
    && session.user.role === 'authenticated' && session.expires_at && session.access_token;
  if (!valid && !current) return;
  if (valid && session && current?.token === session.access_token && current.userId === session.user.id) return;
  revision++;
  current = valid && session ? {
    userId: session.user.id, token: session.access_token, revision, expiresAt: Number(session.expires_at) * 1000,
  } : null;
  listeners.forEach(listener => listener());
}

client?.auth.onAuthStateChange((_event, session) => { publish(session); });
if (client) {
  if (AppState.currentState === 'active') client.auth.startAutoRefresh();
  AppState.addEventListener('change', state => {
    if (state === 'active') {
      client.auth.startAutoRefresh();
      const previous = revision;
      void client.auth.getSession().then(({ data, error }) => {
        if (previous === revision && !enrolling) publish(error ? null : data.session);
      }).catch(() => {});
    } else client.auth.stopAutoRefresh();
  });
}

export const telemetryAuth = {
  cachedCredential() {
    return AppState.currentState === 'active' && current && current.expiresAt > Date.now() + 5000 ? current : null;
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    listener();
    return () => { listeners.delete(listener); };
  },
  async enroll(email: string, code: string) {
    if (!client || enrolling || AppState.currentState !== 'active' ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6,10}$/.test(code)) return false;
    enrolling = true;
    try {
      const { data, error } = await client.auth.verifyOtp({ email, token: code, type: 'email' });
      if (error || !data.session) return false;
      publish(data.session);
      if (!telemetryAuth.cachedCredential()) {
        await client.auth.signOut({ scope: 'local' });
        return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      enrolling = false;
    }
  },
};
