import { getImageUrl } from "@/lib/jellyfin/client";
import type { JfItem } from "@/lib/jellyfin/types";

const TICKS_PER_MINUTE = 600_000_000;

export function formatRuntime(ticks?: number | null): string | null {
  if (!ticks) return null;
  const minutes = Math.round(ticks / TICKS_PER_MINUTE);
  if (minutes < 1) return null;
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} sa ${minutes % 60} dk` : `${minutes} dk`;
}

export function episodeCode(item: JfItem): string | null {
  if (item.Type !== "Episode" || item.IndexNumber == null) return null;
  return item.ParentIndexNumber != null
    ? `S${item.ParentIndexNumber} · B${item.IndexNumber}`
    : `Bölüm ${item.IndexNumber}`;
}

export function itemHref(item: JfItem): string {
  return item.Type === "CollectionFolder" || item.Type === "UserView" ? `/library/${item.Id}` : `/item/${item.Id}`;
}

export function itemSubtitle(item: JfItem): string | null {
  switch (item.Type) {
    case "Episode":
      return [episodeCode(item), item.Name].filter(Boolean).join(" — ");
    case "MusicAlbum":
    case "Audio":
      return (item as JfItem & { AlbumArtist?: string }).AlbumArtist ?? null;
    case "Person":
      return "Kişi";
    case "MusicArtist":
      return "Sanatçı";
    default:
      return item.ProductionYear ? String(item.ProductionYear) : null;
  }
}

export function posterUrl(item: JfItem, maxWidth = 400): string | null {
  if (item.Type === "Episode" && item.SeriesId && item.SeriesPrimaryImageTag) {
    return getImageUrl(item.SeriesId, "Primary", maxWidth, item.SeriesPrimaryImageTag);
  }
  if (item.ImageTags?.Primary) return getImageUrl(item.Id, "Primary", maxWidth, item.ImageTags.Primary);
  const albumItem = item as JfItem & { AlbumId?: string; AlbumPrimaryImageTag?: string };
  if (albumItem.AlbumId && albumItem.AlbumPrimaryImageTag) {
    return getImageUrl(albumItem.AlbumId, "Primary", maxWidth, albumItem.AlbumPrimaryImageTag);
  }
  if (item.ParentPrimaryImageItemId && item.ParentPrimaryImageTag) {
    return getImageUrl(item.ParentPrimaryImageItemId, "Primary", maxWidth, item.ParentPrimaryImageTag);
  }
  return null;
}

export function backdropUrl(item: JfItem, maxWidth = 1600): string | null {
  if (item.BackdropImageTags?.length) return getImageUrl(item.Id, "Backdrop", maxWidth, item.BackdropImageTags[0]);
  if (item.ParentBackdropItemId && item.ParentBackdropImageTags?.length) {
    return getImageUrl(item.ParentBackdropItemId, "Backdrop", maxWidth, item.ParentBackdropImageTags[0]);
  }
  return null;
}

export function landscapeUrl(item: JfItem, maxWidth = 640): string | null {
  if (item.Type === "Episode" && item.ImageTags?.Primary) {
    return getImageUrl(item.Id, "Primary", maxWidth, item.ImageTags.Primary);
  }
  if (item.ImageTags?.Thumb) return getImageUrl(item.Id, "Thumb", maxWidth, item.ImageTags.Thumb);
  return backdropUrl(item, maxWidth) ?? posterUrl(item, maxWidth);
}

export function errorMessage(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  if (status === 401) return "Oturumun doğrulanamadı. Sayfayı yenile ya da yeniden giriş yap.";
  if (status === 403) return "Bu işlem için yetkin yok.";
  if (status === 404) return "Aradığın içerik bulunamadı.";
  return "Veriler alınamadı. Sunucu bağlantısını kontrol et.";
}

const languageNames = new Intl.DisplayNames("tr", { type: "language" });

export function languageLabel(code: string): string {
  try {
    const name = languageNames.of(code) ?? code;
    return name.charAt(0).toLocaleUpperCase("tr") + name.slice(1);
  } catch {
    return code;
  }
}
