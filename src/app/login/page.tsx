"use client";

import { Eye, EyeOff, LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { loadAuthOptions } from "@/components/auth/AuthForm";
import { useAuth } from "@/components/auth/AuthProvider";
import { useAsync } from "@/components/media/useAsync";
import { getPublicInfo } from "@/lib/jellyfin/client";

const FIELD =
  "w-full rounded-xl border border-line bg-ink px-4 py-3.5 outline-none transition-colors placeholder:text-muted/60 focus:border-accent";

export default function LoginPage() {
  const { status, login } = useAuth();
  const server = useAsync("server", getPublicInfo);
  const registration = useAsync("registration", loadAuthOptions);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const online = Boolean(server.data) && !server.error;
  const checking = status === "loading";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password, remember);
      setPassword("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Giriş yapılamadı.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(59,130,246,0.12),transparent_60%)] pt-[calc(var(--safe-top)+2rem)] pr-[max(1.25rem,var(--safe-right))] pb-[calc(var(--safe-bottom)+2rem)] pl-[max(1.25rem,var(--safe-left))]">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <img src="/favicon.svg" alt="" width={72} height={72} className="rounded-2xl ring-1 ring-line-strong" />
          <h1 className="mt-4 text-3xl font-semibold tracking-tight">NodePlay</h1>
        </div>

        <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-6">
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-muted">Kullanıcı adı</span>
            <input
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              className={FIELD}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-muted">Şifre</span>
            <span className="relative block">
              <input
                name="password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                className={`${FIELD} pr-12`}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? "Şifreyi gizle" : "Şifreyi göster"}
                className="absolute inset-y-0 right-0 px-4 text-muted"
              >
                {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </span>
          </label>

          <label className="flex cursor-pointer items-center gap-3 py-1 text-sm">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="size-4 accent-accent"
            />
            Beni Sürekli Hatırla
          </label>

          {error && (
            <p role="alert" className="rounded-lg border border-bronze/30 px-3 py-2 text-sm text-bronze">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={busy || checking || !username.trim()}
            className="flex w-full items-center justify-center gap-2 rounded-full bg-cream py-3.5 text-sm font-semibold text-ink transition disabled:opacity-50"
          >
            {(busy || checking) && <LoaderCircle className="size-4 animate-spin" />}
            {checking ? "Oturum denetleniyor…" : busy ? "Giriş yapılıyor…" : "Giriş Yap"}
          </button>
        </form>

        {registration.data?.canReset && (
          <p className="mt-4 text-center text-sm">
            <Link href="/forgot" className="inline-flex min-h-11 items-center font-medium text-muted">
              Şifremi unuttum
            </Link>
          </p>
        )}
        {registration.data?.open && (
          <p className="text-center text-sm text-muted">
            Hesabın yok mu?{" "}
            <Link href="/register" className="inline-flex min-h-11 items-center font-semibold text-accent-soft">
              Üye ol
            </Link>
          </p>
        )}

        <div role="status" className="mt-5 flex items-center justify-center gap-2 text-xs text-muted">
          <span className={`size-2 rounded-full ${online ? "bg-accent-soft" : server.loading ? "bg-muted" : "bg-bronze"}`} />
          {online ? (
            <span>
              {server.data?.ServerName ?? "Sunucu"} çevrimiçi
              {server.data?.Version ? ` · Jellyfin ${server.data.Version}` : ""}
            </span>
          ) : server.loading ? (
            <span>Sunucu denetleniyor…</span>
          ) : (
            <>
              <span>Sunucuya ulaşılamıyor</span>
              <button type="button" onClick={server.reload} className="font-medium text-accent-soft">
                Tekrar dene
              </button>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
