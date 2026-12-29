"use client";

import { LoaderCircle, MailCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type FormEvent, type InputHTMLAttributes } from "react";
import { AUTH_FIELD, AUTH_SUBMIT, AuthError, AuthFrame, CodeInput, postAuth } from "@/components/auth/AuthForm";
import { useAuth } from "@/components/auth/AuthProvider";

const EMPTY = { firstName: "", lastName: "", username: "", email: "", password: "", passwordRepeat: "" };

interface Signup {
  signupId: string;
  email: string;
  resendSeconds: number | null;
}

const request = (body: Record<string, unknown>) => postAuth<Signup>("/api/auth/register", body);

export default function RegisterPage() {
  const { completeSignup } = useAuth();
  const [form, setForm] = useState(EMPTY);
  const [signup, setSignup] = useState<Signup | null>(null);
  const [code, setCode] = useState("");
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  const run = async (action: () => Promise<void>) => {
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

  const sent = (next: Signup) => {
    setSignup(next);
    setCode("");
    setWait(next.resendSeconds ?? 0);
  };

  const submitForm = (event: FormEvent) => {
    event.preventDefault();
    if (form.password !== form.passwordRepeat) return setError("Şifreler birbiriyle eşleşmiyor.");
    void run(async () => sent(await request({ action: "start", ...form })));
  };

  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    if (signup) void run(() => completeSignup(signup.signupId, code));
  };

  const input = (
    name: keyof typeof EMPTY,
    label: string,
    props: InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-muted">{label}</span>
      <input
        name={name}
        value={form[name]}
        onChange={(event) => setForm({ ...form, [name]: event.target.value })}
        required
        className={AUTH_FIELD}
        {...props}
      />
    </label>
  );
  const plain = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

  return (
    <AuthFrame title={signup ? "Mailini doğrula" : "Üye ol"}>
        {signup ? (
          <form onSubmit={submitCode} className="space-y-4 rounded-2xl border border-line bg-surface p-6">
            <p className="flex items-start gap-3 text-sm leading-relaxed text-muted">
              <MailCheck className="mt-0.5 size-5 shrink-0 text-accent-soft" />
              <span className="min-w-0">
                <strong className="break-all text-cream">{signup.email}</strong> adresine 6 haneli bir kod gönderdik. Gelmediyse
                spam klasörüne de bak.
              </span>
            </p>
            <CodeInput value={code} onChange={setCode} />
            {error && <AuthError>{error}</AuthError>}
            <button type="submit" disabled={busy || code.length !== 6} className={AUTH_SUBMIT}>
              {busy && <LoaderCircle className="size-4 animate-spin" />}
              Doğrula ve giriş yap
            </button>
            <div className="flex items-center justify-between gap-3 text-sm">
              <button
                type="button"
                onClick={() => {
                  setSignup(null);
                  setError(null);
                }}
                className="min-h-11 font-medium text-muted"
              >
                Bilgileri düzelt
              </button>
              {signup.resendSeconds !== null && (
                <button
                  type="button"
                  disabled={busy || wait > 0}
                  onClick={() => void run(async () => sent(await request({ action: "resend", signupId: signup.signupId })))}
                  className="min-h-11 font-medium text-accent-soft disabled:text-muted"
                >
                  {wait > 0 ? `Yeni kod (${wait} sn)` : "Yeni kod gönder"}
                </button>
              )}
            </div>
          </form>
        ) : (
          <form onSubmit={submitForm} className="space-y-4 rounded-2xl border border-line bg-surface p-6">
            <div className="grid grid-cols-2 gap-3">
              {input("firstName", "Ad", { autoComplete: "given-name", maxLength: 40 })}
              {input("lastName", "Soyad", { autoComplete: "family-name", maxLength: 40 })}
            </div>
            {input("username", "Kullanıcı adı", { autoComplete: "username", minLength: 3, maxLength: 32, ...plain })}
            {input("email", "E-posta adresi", { type: "email", autoComplete: "email", inputMode: "email", maxLength: 200, ...plain })}
            {input("password", "Şifre (en az 8 karakter)", { type: "password", autoComplete: "new-password", minLength: 8 })}
            {input("passwordRepeat", "Şifre tekrar", { type: "password", autoComplete: "new-password", minLength: 8 })}
            <p className="text-xs leading-relaxed text-muted">
              Üye olunca içeriklere göz atabilirsin; izleme, yönetici onayından sonra açılır.
            </p>
            {error && <AuthError>{error}</AuthError>}
            <button type="submit" disabled={busy} className={AUTH_SUBMIT}>
              {busy && <LoaderCircle className="size-4 animate-spin" />}
              {busy ? "Kod gönderiliyor…" : "Üye ol"}
            </button>
          </form>
        )}

        <p className="mt-5 text-center text-sm text-muted">
          Zaten üye misin?{" "}
          <Link href="/login" className="inline-flex min-h-11 items-center font-semibold text-accent-soft">
            Giriş yap
          </Link>
        </p>
    </AuthFrame>
  );
}
