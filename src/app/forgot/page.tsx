"use client";

import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { AUTH_FIELD, AUTH_SUBMIT, AuthError, AuthFrame, CodeInput, postAuth } from "@/components/auth/AuthForm";
import { useAuth } from "@/components/auth/AuthProvider";

const URL = "/api/auth/forgot";

export default function ForgotPage() {
  const { login } = useAuth();
  const [email, setEmail] = useState("");
  const [resetId, setResetId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [passwordRepeat, setPasswordRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (event: FormEvent, action: () => Promise<void>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "İşlem tamamlanamadı.");
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    setResetId((await postAuth<{ resetId: string }>(URL, { action: "start", email })).resetId);
    setCode("");
  };

  const finish = async () => {
    if (password !== passwordRepeat) throw new Error("Şifreler birbiriyle eşleşmiyor.");
    const { username } = await postAuth<{ username: string }>(URL, { action: "finish", resetId, code, password, passwordRepeat });
    await login(username, password, true);
  };

  const newPassword = (name: string, label: string, value: string, change: (value: string) => void) => (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-muted">{label}</span>
      <input
        name={name}
        type="password"
        value={value}
        onChange={(event) => change(event.target.value)}
        autoComplete="new-password"
        minLength={8}
        required
        className={AUTH_FIELD}
      />
    </label>
  );

  return (
    <AuthFrame title={resetId ? "Yeni şifre belirle" : "Şifremi unuttum"}>
      {resetId ? (
        <form onSubmit={(event) => void run(event, finish)} className="space-y-4 rounded-2xl border border-line bg-surface p-6">
          <p className="text-sm leading-relaxed text-muted">
            <strong className="break-all text-cream">{email.trim()}</strong> bir hesaba bağlıysa 6 haneli kod gönderdik. Gelmediyse
            spam klasörüne de bak.
          </p>
          <CodeInput value={code} onChange={setCode} />
          {newPassword("password", "Yeni şifre (en az 8 karakter)", password, setPassword)}
          {newPassword("passwordRepeat", "Yeni şifre tekrar", passwordRepeat, setPasswordRepeat)}
          <p className="text-xs text-muted">Şifren değişince diğer cihazlardaki oturumların kapanır.</p>
          {error && <AuthError>{error}</AuthError>}
          <button type="submit" disabled={busy || code.length !== 6} className={AUTH_SUBMIT}>
            {busy && <LoaderCircle className="size-4 animate-spin" />}
            Şifreyi değiştir ve giriş yap
          </button>
          <button
            type="button"
            onClick={() => {
              setResetId(null);
              setError(null);
            }}
            className="min-h-11 text-sm font-medium text-accent-soft"
          >
            Yeni kod iste
          </button>
        </form>
      ) : (
        <form onSubmit={(event) => void run(event, start)} className="space-y-4 rounded-2xl border border-line bg-surface p-6">
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-muted">E-posta adresi</span>
            <input
              name="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="email"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              className={AUTH_FIELD}
            />
          </label>
          <p className="text-xs leading-relaxed text-muted">
            Hesabında e-posta yoksa yeni şifre için yöneticiye ulaş.
          </p>
          {error && <AuthError>{error}</AuthError>}
          <button type="submit" disabled={busy} className={AUTH_SUBMIT}>
            {busy && <LoaderCircle className="size-4 animate-spin" />}
            Kod gönder
          </button>
        </form>
      )}
      <p className="mt-5 text-center text-sm">
        <Link href="/login" className="inline-flex min-h-11 items-center font-semibold text-accent-soft">
          Giriş ekranına dön
        </Link>
      </p>
    </AuthFrame>
  );
}
