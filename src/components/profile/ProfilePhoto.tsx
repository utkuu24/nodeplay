"use client";

import { Camera, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import { Avatar } from "@/components/profile/Avatar";
import type { JfUser } from "@/lib/jellyfin/types";

const SIZE = 512;

async function cropPhoto(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = SIZE;
    canvas.height = SIZE;
    const context = canvas.getContext("2d");
    if (!side || !context) throw new Error();
    context.fillStyle = "#14161A";
    context.fillRect(0, 0, SIZE, SIZE);
    context.imageSmoothingQuality = "high";
    context.drawImage(
      image,
      (image.naturalWidth - side) / 2,
      (image.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      SIZE,
      SIZE,
    );
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (!blob) throw new Error();
    return blob;
  } catch {
    throw new Error("Bu fotoğraf açılamadı. Başka bir fotoğraf dene.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function ProfilePhoto({ user }: { user: JfUser }) {
  const { refresh } = useAuth();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (method: "PUT" | "DELETE", file?: File) => {
    setBusy(true);
    setError(null);
    try {
      const body = file && (await cropPhoto(file));
      const response = await fetch(`/api/users/${encodeURIComponent(user.Id)}/avatar`, {
        method,
        credentials: "include",
        body,
      }).catch(() => {
        throw new Error("Sunucuya ulaşılamadı. Bağlantını kontrol et.");
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "Fotoğraf değiştirilemedi. Tekrar dene.");
      }
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Fotoğraf değiştirilemedi. Tekrar dene.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="flex items-center gap-4">
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          aria-label="Profil fotoğrafını değiştir"
          className="relative shrink-0 rounded-full"
        >
          <Avatar userId={user.Id} name={user.Name} tag={user.PrimaryImageTag} className="size-20 text-2xl" />
          <span className="absolute -right-0.5 -bottom-0.5 flex size-8 items-center justify-center rounded-full border border-line-strong bg-elevated text-accent-soft">
            {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Camera className="size-4" />}
          </span>
        </button>
        <div className="min-w-0">
          <p className="truncate text-lg font-semibold">{user.Name}</p>
          <p className="text-sm text-muted">{user.Policy?.IsAdministrator ? "Yönetici" : "Üye"}</p>
          <div className="flex flex-wrap gap-x-4 text-sm font-medium">
            <button
              type="button"
              disabled={busy}
              onClick={() => input.current?.click()}
              className="py-2 text-accent-soft disabled:opacity-50"
            >
              {user.PrimaryImageTag ? "Fotoğrafı değiştir" : "Fotoğraf ekle"}
            </button>
            {user.PrimaryImageTag && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void send("DELETE")}
                className="py-2 text-muted disabled:opacity-50"
              >
                Kaldır
              </button>
            )}
          </div>
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void send("PUT", file);
        }}
      />
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-bronze/30 px-3 py-2 text-sm text-bronze">
          {error}
        </p>
      )}
    </div>
  );
}
