import type { JfMediaStream } from '@/lib/jellyfin/types';

export interface SubtitleResult {
  fileId: number;
  name: string;
  title: string | null;
  downloads: number;
  fps: number | null;
  hearingImpaired: boolean;
  forced: boolean;
  translated: boolean;
}

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, credentials: 'include', cache: 'no-store' });
  } catch (reason) {
    if (reason instanceof DOMException && reason.name === 'AbortError') throw reason;
    throw new Error('Sunucuya ulaşılamadı.');
  }
  const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? 'Beklenmeyen bir hata oluştu.');
  return body;
}

const urlOf = (itemId: string) => `/api/subtitles/${encodeURIComponent(itemId)}`;

export function searchSubtitles(itemId: string, language: string, query: string, signal: AbortSignal) {
  const params = new URLSearchParams({ language, ...(query ? { query } : {}) });
  return send<{ query: string; results: SubtitleResult[] }>(`${urlOf(itemId)}?${params}`, { signal });
}

export function addSubtitle(itemId: string, language: string, result: SubtitleResult) {
  const { fileId, forced, hearingImpaired } = result;
  return send<{ index: number; remaining: number | null; subtitles: JfMediaStream[] }>(urlOf(itemId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId, language, forced, hearingImpaired }),
  });
}

export function removeSubtitle(itemId: string, index: number) {
  return send<{ subtitles: JfMediaStream[] }>(`${urlOf(itemId)}?index=${index}`, { method: 'DELETE' });
}

const STORAGE_KEY = 'nodeplay:subtitles';
const MAX_REMEMBERED = 200;

export interface SubtitleMemory {
  choice?: string;
  delays?: Record<string, number>;
}

function readAll(): [string, SubtitleMemory][] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(stored) ? (stored as [string, SubtitleMemory][]) : [];
  } catch {
    return [];
  }
}

export function readSubtitleMemory(itemId: string): SubtitleMemory {
  return readAll().find(([id]) => id === itemId)?.[1] ?? {};
}

export function storeSubtitleMemory(itemId: string, memory: SubtitleMemory) {
  const others = readAll().filter(([id]) => id !== itemId);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([[itemId, memory], ...others].slice(0, MAX_REMEMBERED)));
  } catch {
    // Storage blocked: the choice just is not remembered.
  }
}
