"use client";

import { Eye, EyeOff, LoaderCircle, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useAuth } from "@/components/auth/AuthProvider";

const FIELD =
  "w-full rounded-xl border border-line bg-ink px-4 py-3.5 outline-none transition-colors placeholder:text-muted/60 focus:border-accent";
const MIN_PASSWORD = 12;

export default function SetupPage() {
  const { status, setup } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length < MIN_PASSWORD) return setError(`Şifre en az ${MIN_PASSWORD} karakter olmalı.`);
    if (password !== confirm) return setError("Şifreler birbiriyle eşleşmiyor.");
    setBusy(true);
    setError(null);
    try {
      await setup(username.trim(), password);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Kurulum tamamlanamadı.");
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(59,130,246,0.12),transparent_60%)] pt-[calc(var(--safe-top)+2rem)] pr-[max(1.25rem,var(--safe-right))] pb-[calc(var(--safe-bottom)+2rem)] pl-[max(1.25rem,var(--safe-left))]">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <img src="/favicon.svg" alt="" width={72} height={72} className="rounded-2xl ring-1 ring-line-strong" />
          <h1 className="mt-4 text-3xl font-semibold tracking-tight">NodePlay&apos;e hoş geldin</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Başlamak için yönetici hesabını oluştur. Üyeleri ve kütüphaneleri bu hesapla yöneteceksin.
          </p>
        </div>

        {status !== "needsSetup" ? (
          <p role="status" className="flex items-center justify-center gap-2 text-sm text-muted">
            {status === "offline" ? (
              "Sunucuya ulaşılamıyor. Bağlantı gelince kurulum devam edecek."
            ) : (
              <>
                <LoaderCircle className="size-4 animate-spin" />
                Kontrol ediliyor…
              </>
            )}
          </p>
        ) : (
          <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-6">
            <p className="flex items-center gap-2 text-sm font-semibold text-bronze">
              <ShieldCheck className="size-4" />
              Yönetici hesabı
            </p>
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
                  name="new-password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  placeholder={`En az ${MIN_PASSWORD} karakter`}
                  required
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
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-muted">Şifre (tekrar)</span>
              <input
                name="confirm-password"
                type={showPassword ? "text" : "password"}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
                required
                className={FIELD}
              />
            </label>

            {error && (
              <p role="alert" className="rounded-lg border border-bronze/30 px-3 py-2 text-sm text-bronze">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={busy || !username.trim()}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-cream py-3.5 text-sm font-semibold text-ink transition disabled:opacity-50"
            >
              {busy && <LoaderCircle className="size-4 animate-spin" />}
              {busy ? "Hesap oluşturuluyor…" : "Kurulumu Tamamla"}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
