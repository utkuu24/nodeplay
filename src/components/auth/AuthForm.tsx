import type { ReactNode } from "react";

export const AUTH_FIELD =
  "w-full rounded-xl border border-line bg-ink px-4 py-3.5 outline-none transition-colors placeholder:text-muted/60 focus:border-accent";
export const AUTH_SUBMIT =
  "flex w-full items-center justify-center gap-2 rounded-full bg-cream py-3.5 text-sm font-semibold text-ink transition disabled:opacity-50";

export async function postAuth<T>(url: string, body: Record<string, unknown>): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Sunucuya ulaşılamadı. Bağlantını kontrol et.");
  }
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "İşlem tamamlanamadı. Tekrar dene.");
  return data;
}

export function AuthFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(59,130,246,0.12),transparent_60%)] pt-[calc(var(--safe-top)+2rem)] pr-[max(1.25rem,var(--safe-right))] pb-[calc(var(--safe-bottom)+2rem)] pl-[max(1.25rem,var(--safe-left))]">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <img src="/favicon.svg" alt="" width={72} height={72} className="rounded-2xl ring-1 ring-line-strong" />
          <h1 className="mt-4 text-3xl font-semibold tracking-tight">{title}</h1>
        </div>
        {children}
      </div>
    </main>
  );
}

export function CodeInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-muted">Doğrulama kodu</span>
      <input
        name="code"
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/\D/g, "").slice(0, 6))}
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        required
        className={`${AUTH_FIELD} text-center text-2xl font-semibold tracking-[0.4em]`}
      />
    </label>
  );
}

export function AuthError({ children }: { children: string }) {
  return (
    <p role="alert" className="rounded-lg border border-bronze/30 px-3 py-2 text-sm text-bronze">
      {children}
    </p>
  );
}

export interface AuthOptions {
  open: boolean;
  canReset: boolean;
}

export async function loadAuthOptions(): Promise<AuthOptions> {
  const response = await fetch("/api/auth/register", { cache: "no-store" });
  if (!response.ok) throw new Error("Sunucuya ulaşılamadı.");
  return (await response.json()) as AuthOptions;
}
