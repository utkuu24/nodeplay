"use client";

import { useState } from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import type { JfUser, LanguageMode } from "@/lib/jellyfin/types";

const OPTIONS: { mode: LanguageMode; title: string; text: string }[] = [
  { mode: "dub", title: "Türkçe dublaj", text: "Dublaj yoksa özgün ses, varsa Türkçe altyazıyla açılır." },
  { mode: "original", title: "Orijinal ses + Türkçe altyazı", text: "Dosyada yalnızca dublaj varsa dublajla açılır." },
  { mode: "auto", title: "Dosyadaki gibi", text: "Dosyanın varsayılan sesi ve altyazısı kullanılır." },
];

export function LanguagePreference({ user }: { user: JfUser }) {
  const { refresh } = useAuth();
  const saved = user.Configuration?.LanguageMode ?? "auto";
  const [pending, setPending] = useState<LanguageMode | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = async (mode: LanguageMode) => {
    setPending(mode);
    setError(null);
    try {
      const response = await fetch(`/api/users/${encodeURIComponent(user.Id)}/preferences`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ languageMode: mode }),
      });
      if (!response.ok) throw new Error();
      await refresh();
    } catch {
      setError("Tercih kaydedilemedi. Tekrar dene.");
    } finally {
      setPending(null);
    }
  };

  return (
    <fieldset disabled={pending !== null}>
      <legend className="sr-only">Filmler hangi dilde başlasın?</legend>
      <div className="space-y-2">
        {OPTIONS.map(({ mode, title, text }) => (
          <label
            key={mode}
            className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 has-checked:border-accent has-checked:bg-accent/10"
          >
            <input
              type="radio"
              name="language-mode"
              checked={(pending ?? saved) === mode}
              onChange={() => void choose(mode)}
              className="mt-0.5 size-5 shrink-0 accent-accent"
            />
            <span>
              <span className="block text-sm font-medium">{title}</span>
              <span className="mt-0.5 block text-xs text-muted">{text}</span>
            </span>
          </label>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm text-bronze">
          {error}
        </p>
      )}
    </fieldset>
  );
}
