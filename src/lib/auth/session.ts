import type { AuthMeResponse } from "@/lib/jellyfin/types";

export const COOKIE_TOKEN = "np_token";
export const COOKIE_USER_ID = "np_user_id";
export const COOKIE_DEVICE_ID = "np_device_id";
export const COOKIE_USERNAME = "np_username";
export const CLIENT_DEVICE_COOKIE = "np_client_device_id";

export const RESTORE_DEVICE_HEADER = "X-NodePlay-Device-Id";

export const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 90;

export const JELLYFIN_CLIENT_NAME = "NodePlay";
export const JELLYFIN_CLIENT_VERSION = "1.0.0";
export const JELLYFIN_DEFAULT_DEVICE = "iPhone/Web";

const LS_DEVICE_ID_KEY = "nodeplay_device_id";
const LEGACY_LS_SESSION_KEY = "nodeplay_session_mirror";

const IDB_NAME = "nodeplay_auth_db";
const IDB_VERSION = 1;
const IDB_STORE = "kv";
const IDB_DEVICE_ID_KEY = "device_id";
const LEGACY_IDB_SESSION_KEY = "session";

export interface ServerSessionCookies {
  token: string | null;
  userId: string | null;
  deviceId: string | null;
  username: string | null;
}

export interface SessionCookieOptions {
  httpOnly: true;
  sameSite: "lax";
  path: "/";
  maxAge?: number;
  secure: boolean;
}

export type RequestProtocolHint = Pick<Request, "headers" | "url">;

export function isSecureRequest(
  request?: RequestProtocolHint | null
): boolean {
  if (process.env.NODEPLAY_FORCE_SECURE_COOKIE === "1") {
    return true;
  }
  if (!request) {
    return false;
  }
  if (request.url.toLowerCase().startsWith("https://")) {
    return true;
  }
  if (process.env.NODEPLAY_TRUST_PROXY === "1") {
    const forwardedProto = request.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    return forwardedProto === "https";
  }
  return false;
}

export function getSessionCookieOptions(
  maxAge: number | null = SESSION_COOKIE_MAX_AGE,
  secure: boolean = false
): SessionCookieOptions {
  const options: SessionCookieOptions = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure,
  };
  if (maxAge !== null) {
    options.maxAge = maxAge;
  }
  return options;
}

export function generateDeviceId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return `np-${globalThis.crypto.randomUUID()}`;
  }

  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
      ""
    );
    return `np-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  const rand = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
  return `np-${rand}`;
}

function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

function readBrowserCookie(name: string): string | null {
  if (!isBrowser()) return null;
  try {
    const prefix = `${encodeURIComponent(name)}=`;
    const entries = document.cookie.split(";");
    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      if (entry.startsWith(prefix)) {
        const value = decodeURIComponent(entry.slice(prefix.length)).trim();
        return value || null;
      }
    }
  } catch {
    // Ignore cookie access errors in restricted webviews.
  }
  return null;
}

function writeBrowserCookie(name: string, value: string, maxAge: number): void {
  if (!isBrowser()) return;
  try {
    const secureFlag =
      window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secureFlag}`;
  } catch {
    // Ignore cookie write errors.
  }
}

function readLocalStorage(key: string): string | null {
  if (!isBrowser()) return null;
  try {
    const value = window.localStorage.getItem(key);
    return value && value.trim().length > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // QuotaExceededError or private browsing restriction.
  }
}

function removeLocalStorage(key: string): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

function openAuthDatabase(): Promise<IDBDatabase | null> {
  if (!isBrowser() || typeof window.indexedDB === "undefined") {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openAuthDatabase();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(key);
      req.onsuccess = () => {
        resolve((req.result as T | undefined) ?? null);
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onabort = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function idbSet<T>(key: string, value: T): Promise<void> {
  const db = await openAuthDatabase();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put(value, key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openAuthDatabase();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function getOrCreateDeviceId(): Promise<string> {
  if (!isBrowser()) {
    return generateDeviceId();
  }

  const fromLs = readLocalStorage(LS_DEVICE_ID_KEY);
  const fromCookie = readBrowserCookie(CLIENT_DEVICE_COOKIE);
  const fromIdb = await idbGet<string>(IDB_DEVICE_ID_KEY);

  const existing =
    fromLs ||
    (typeof fromIdb === "string" && fromIdb.trim() ? fromIdb.trim() : null) ||
    fromCookie;

  const deviceId = existing || generateDeviceId();

  if (fromLs !== deviceId) {
    writeLocalStorage(LS_DEVICE_ID_KEY, deviceId);
  }
  if (fromCookie !== deviceId) {
    writeBrowserCookie(CLIENT_DEVICE_COOKIE, deviceId, SESSION_COOKIE_MAX_AGE);
  }
  if (fromIdb !== deviceId) {
    await idbSet(IDB_DEVICE_ID_KEY, deviceId);
  }

  return deviceId;
}

export function getCachedDeviceIdSync(): string {
  if (!isBrowser()) {
    return generateDeviceId();
  }

  const existing =
    readLocalStorage(LS_DEVICE_ID_KEY) ||
    readBrowserCookie(CLIENT_DEVICE_COOKIE);
  const deviceId = existing || generateDeviceId();

  writeLocalStorage(LS_DEVICE_ID_KEY, deviceId);
  writeBrowserCookie(CLIENT_DEVICE_COOKIE, deviceId, SESSION_COOKIE_MAX_AGE);
  void idbSet(IDB_DEVICE_ID_KEY, deviceId);

  return deviceId;
}

export async function clearLegacySessionMirror(): Promise<void> {
  if (!isBrowser()) return;
  removeLocalStorage(LEGACY_LS_SESSION_KEY);
  await idbDelete(LEGACY_IDB_SESSION_KEY);
}

export async function fetchAuthMe(): Promise<AuthMeResponse> {
  const deviceId = await getOrCreateDeviceId();
  void clearLegacySessionMirror();

  const response = await fetch("/api/auth/me", {
    method: "GET",
    headers: {
      Accept: "application/json",
      [RESTORE_DEVICE_HEADER]: deviceId,
    },
    credentials: "include",
    cache: "no-store",
  });

  return (await response.json()) as AuthMeResponse;
}

type NextHeadersModule = typeof import("next/headers");

async function getServerCookieStore() {
  if (typeof window !== "undefined") {
    throw new Error(
      "Server session cookie helpers can only be invoked on the server."
    );
  }
  const moduleSpecifier = "next/headers.js";
  const mod = (await import(
    /* webpackIgnore: true */ /* turbopackIgnore: true */ moduleSpecifier
  )) as NextHeadersModule & { default?: NextHeadersModule };
  const cookiesFn = mod.cookies ?? mod.default?.cookies;
  if (typeof cookiesFn !== "function") {
    throw new Error("Unable to resolve cookies() from next/headers.");
  }
  return cookiesFn();
}

export async function getServerSessionCookies(): Promise<ServerSessionCookies> {
  const cookieStore = await getServerCookieStore();
  return {
    token: cookieStore.get(COOKIE_TOKEN)?.value?.trim() || null,
    userId: cookieStore.get(COOKIE_USER_ID)?.value?.trim() || null,
    deviceId:
      cookieStore.get(COOKIE_DEVICE_ID)?.value?.trim() ||
      cookieStore.get(CLIENT_DEVICE_COOKIE)?.value?.trim() ||
      null,
    username: cookieStore.get(COOKIE_USERNAME)?.value?.trim() || null,
  };
}

async function resolveSecureCookieFlag(
  request?: RequestProtocolHint | null
): Promise<boolean> {
  if (process.env.NODEPLAY_FORCE_SECURE_COOKIE === "1") {
    return true;
  }
  if (request) {
    return isSecureRequest(request);
  }
  if (typeof window !== "undefined") {
    return false;
  }
  if (process.env.NODEPLAY_TRUST_PROXY === "1") {
    try {
      const moduleSpecifier = "next/headers.js";
      const mod = (await import(
        /* webpackIgnore: true */ /* turbopackIgnore: true */ moduleSpecifier
      )) as NextHeadersModule & { default?: NextHeadersModule };
      const headersFn = mod.headers ?? mod.default?.headers;
      if (typeof headersFn === "function") {
        const hdrs = await headersFn();
        const forwardedProto = hdrs
          .get("x-forwarded-proto")
          ?.split(",")[0]
          ?.trim()
          .toLowerCase();
        return forwardedProto === "https";
      }
    } catch {
      // Fall back to non-secure when request headers are unavailable.
    }
  }
  return false;
}

export async function setServerSessionCookies(params: {
  accessToken: string;
  userId: string;
  deviceId: string;
  username: string;
  remember?: boolean;
  request?: RequestProtocolHint | null;
}): Promise<void> {
  const [cookieStore, secure] = await Promise.all([
    getServerCookieStore(),
    resolveSecureCookieFlag(params.request),
  ]);
  const maxAge = params.remember === false ? null : SESSION_COOKIE_MAX_AGE;
  const options = getSessionCookieOptions(maxAge, secure);

  cookieStore.set(COOKIE_TOKEN, params.accessToken, options);
  cookieStore.set(COOKIE_USER_ID, params.userId, options);
  cookieStore.set(COOKIE_DEVICE_ID, params.deviceId, options);
  cookieStore.set(COOKIE_USERNAME, params.username, options);
}

export async function clearServerSessionCookies(
  request?: RequestProtocolHint | null
): Promise<void> {
  const [cookieStore, secure] = await Promise.all([
    getServerCookieStore(),
    resolveSecureCookieFlag(request),
  ]);
  const expiredOptions = getSessionCookieOptions(0, secure);

  cookieStore.set(COOKIE_TOKEN, "", expiredOptions);
  cookieStore.set(COOKIE_USER_ID, "", expiredOptions);
  cookieStore.set(COOKIE_DEVICE_ID, "", expiredOptions);
  cookieStore.set(COOKIE_USERNAME, "", expiredOptions);
}
