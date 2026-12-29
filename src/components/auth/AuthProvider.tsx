"use client";

import { usePathname, useRouter } from "next/navigation";
import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  clearLegacySessionMirror,
  fetchAuthMe,
  getOrCreateDeviceId,
} from "@/lib/auth/session";
import type { AuthMeResponse, JfPublicSystemInfo, JfUser } from "@/lib/jellyfin/types";

export type AuthStatus =
  | "loading"
  | "authenticated"
  | "unauthenticated"
  | "offline"
  /** Sunucuda henüz hiç hesap yok; ilk kurulum gerekiyor. */
  | "needsSetup"
  /** Oturum tanınıyor ama üyelik süresi dolmuş. */
  | "expired"
  /** Oturum tanınıyor ama hesap askıda. */
  | "disabled";

interface AuthState {
  status: AuthStatus;
  user: JfUser | null;
  serverInfo: JfPublicSystemInfo | null;
}

interface AuthContextValue extends AuthState {
  login: (username: string, password: string, remember: boolean) => Promise<void>;
  completeSignup: (signupId: string, code: string) => Promise<void>;
  setup: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const EPHEMERAL_KEY = "nodeplay_ephemeral";
const ALIVE_KEY = "nodeplay_alive";
const NEXT_KEY = "nodeplay_next";
const PUBLIC_PAGES = ["/login", "/register", "/forgot"];

type AccountFlags = { needsSetup?: boolean; expired?: boolean; disabled?: boolean };
type SessionPayload = { user: JfUser; deviceId: string };

const BLOCKED_MESSAGES = {
  expired: "Üyeliğinin süresi dolmuş. Uzatmak için yöneticiye ulaş.",
  disabled: "Hesabın askıya alınmış. Yöneticiye ulaş.",
} as const;

const AuthContext = createContext<AuthContextValue | null>(null);

function storage(kind: "localStorage" | "sessionStorage") {
  return {
    get(key: string) {
      try {
        return window[kind].getItem(key);
      } catch {
        return null;
      }
    },
    set(key: string, value: string | null) {
      try {
        if (value === null) window[kind].removeItem(key);
        else window[kind].setItem(key, value);
      } catch {
        // Gizli mod / kota: kalıcılık olmadan devam et.
      }
    },
  };
}

async function endSession() {
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
  } finally {
    await clearLegacySessionMirror();
    storage("localStorage").set(EPHEMERAL_KEY, null);
  }
}

async function postJson(url: string, body: unknown): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Sunucuya ulaşılamadı. Bağlantını kontrol et.");
  }
}

async function resolveSession(): Promise<AuthState> {
  const offline: AuthState = { status: "offline", user: null, serverInfo: null };
  try {
    if (storage("localStorage").get(EPHEMERAL_KEY) && !storage("sessionStorage").get(ALIVE_KEY)) {
      await endSession();
    }
    const data: AuthMeResponse & AccountFlags = await fetchAuthMe();
    const blocked = data.needsSetup ? "needsSetup" : data.expired ? "expired" : data.disabled ? "disabled" : null;
    if (blocked) return { status: blocked, user: null, serverInfo: data.serverInfo ?? null };
    if (data.authenticated) {
      return { status: "authenticated", user: data.user, serverInfo: data.serverInfo };
    }
    if (data.error) return offline;
    return { status: "unauthenticated", user: null, serverInfo: data.serverInfo ?? null };
  } catch {
    return offline;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [state, setState] = useState<AuthState>({ status: "loading", user: null, serverInfo: null });

  const refresh = useCallback(async () => {
    setState(await resolveSession());
  }, []);

  useEffect(() => {
    let cancelled = false;
    void resolveSession().then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (state.status !== "offline") return;
    const retry = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [state.status, refresh]);

  useEffect(() => {
    if (state.status !== "authenticated") return;
    const revalidate = () => {
      if (document.visibilityState !== "visible") return;
      void resolveSession().then((next) => {
        if (next.status === "offline") return;
        setState((prev) =>
          prev.status === next.status &&
          prev.user?.PrimaryImageTag === next.user?.PrimaryImageTag &&
          prev.user?.Policy?.EnableMediaPlayback === next.user?.Policy?.EnableMediaPlayback
            ? prev
            : next,
        );
      });
    };
    document.addEventListener("visibilitychange", revalidate);
    return () => document.removeEventListener("visibilitychange", revalidate);
  }, [state.status]);

  const startSession = useCallback(async (data: SessionPayload, remember: boolean) => {
    storage("localStorage").set(EPHEMERAL_KEY, remember ? null : "1");
    storage("sessionStorage").set(ALIVE_KEY, "1");
    await clearLegacySessionMirror();
    if (remember) {
      void navigator.storage?.persist?.().catch(() => false);
    }
    setState((prev) => ({ status: "authenticated", user: data.user, serverInfo: prev.serverInfo }));
  }, []);

  const login = useCallback(
    async (username: string, password: string, remember: boolean) => {
      const deviceId = await getOrCreateDeviceId();
      const response = await postJson("/api/auth/login", { username, password, deviceId, remember });
      if (!response.ok) {
        const flags = (await response.json().catch(() => ({}))) as AccountFlags & { error?: string };
        throw new Error(
          flags.expired
            ? BLOCKED_MESSAGES.expired
            : flags.disabled
              ? BLOCKED_MESSAGES.disabled
              : response.status === 401
                ? "Kullanıcı adı veya şifre hatalı."
                : response.status === 429
                  ? (flags.error ?? "Çok fazla hatalı deneme. Biraz sonra tekrar dene.")
                  : (flags.error ?? "Giriş yapılamadı. NodePlay sunucusunun açık olduğundan emin ol."),
        );
      }
      await startSession((await response.json()) as SessionPayload, remember);
    },
    [startSession],
  );

  const completeSignup = useCallback(
    async (signupId: string, code: string) => {
      const deviceId = await getOrCreateDeviceId();
      const response = await postJson("/api/auth/register", { action: "verify", signupId, code, deviceId });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "Üyelik tamamlanamadı. Tekrar dene.");
      }
      await startSession((await response.json()) as SessionPayload, true);
    },
    [startSession],
  );

  const setup = useCallback(
    async (username: string, password: string) => {
      const deviceId = await getOrCreateDeviceId();
      const response = await postJson("/api/auth/setup", { username, password, deviceId });
      if (!response.ok) {
        if (response.status === 403 || response.status === 409) {
          await refresh();
          throw new Error("Kurulum zaten tamamlanmış. Giriş ekranına yönlendiriliyorsun.");
        }
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "Hesap oluşturulamadı. Sunucu kayıtlarını kontrol et.");
      }
      const data = (await response.json().catch(() => ({}))) as Partial<SessionPayload>;
      if (data.user && data.deviceId) {
        await startSession(data as SessionPayload, true);
      } else {
        await login(username, password, true);
      }
    },
    [login, refresh, startSession],
  );

  const logout = useCallback(async () => {
    try {
      await endSession();
    } finally {
      setState((prev) => ({ status: "unauthenticated", user: null, serverInfo: prev.serverInfo }));
      router.replace("/login");
    }
  }, [router]);

  const value = useMemo(
    () => ({ ...state, login, completeSignup, setup, logout, refresh }),
    [state, login, completeSignup, setup, logout, refresh],
  );

  return (
    <AuthContext.Provider value={value}>
      <Suspense fallback={null}>
        <AuthRedirect status={state.status} isAdmin={state.user?.Policy?.IsAdministrator ?? false} />
      </Suspense>
      {children}
    </AuthContext.Provider>
  );
}

function AuthRedirect({ status, isAdmin }: { status: AuthStatus; isAdmin: boolean }) {
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    const session = storage("sessionStorage");
    if (status === "needsSetup") {
      if (pathname !== "/setup") router.replace("/setup");
    } else if (status === "unauthenticated" && !PUBLIC_PAGES.includes(pathname)) {
      session.set(NEXT_KEY, pathname === "/setup" ? null : pathname);
      router.replace("/login");
    } else if (status === "authenticated" && PUBLIC_PAGES.includes(pathname)) {
      const next = session.get(NEXT_KEY);
      session.set(NEXT_KEY, null);
      router.replace(next?.startsWith("/") && !next.startsWith("//") ? next : "/");
    } else if (pathname === "/setup" && status === "authenticated") {
      router.replace(isAdmin ? "/admin" : "/");
    } else if (pathname === "/setup" && (status === "expired" || status === "disabled")) {
      router.replace("/");
    }
  }, [status, isAdmin, pathname, router]);

  return null;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth, AuthProvider içinde kullanılmalı.");
  return context;
}
