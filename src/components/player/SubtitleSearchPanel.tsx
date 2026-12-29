'use client';

import { LoaderCircle, Search, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';

import type { JfMediaStream } from '@/lib/jellyfin/types';

import { addSubtitle, searchSubtitles, type SubtitleResult } from './subtitle-search';

const LANGUAGES = [
  { id: 'tr', label: 'Türkçe' },
  { id: 'en', label: 'İngilizce' },
];

interface Outcome {
  request: object;
  results: SubtitleResult[];
  error: string | null;
}

function describe(result: SubtitleResult): string {
  return [
    `${result.downloads.toLocaleString('tr')} indirme`,
    result.fps ? `${result.fps} fps` : null,
    result.translated && 'makine çevirisi',
    result.hearingImpaired && 'işitme engelliler için',
    result.forced && 'yalnızca yabancı bölümler',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function SubtitleSearchPanel({
  itemId,
  onAdded,
  onClose,
}: {
  itemId: string;
  onAdded: (subtitles: JfMediaStream[], index: number) => void;
  onClose: () => void;
}) {
  const [request, setRequest] = useState({ language: 'tr', query: '' });
  const [text, setText] = useState<string | null>(null);
  const [searched, setSearched] = useState('');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [addError, setAddError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    searchSubtitles(itemId, request.language, request.query, controller.signal).then(
      ({ query, results }) => {
        setSearched(query);
        setOutcome({ request, results, error: null });
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        const error = reason instanceof Error ? reason.message : 'Arama yapılamadı.';
        setOutcome({ request, results: [], error });
      },
    );
    return () => controller.abort();
  }, [itemId, request]);

  const isSearching = outcome?.request !== request;
  const error = addError ?? (isSearching ? null : outcome?.error);

  const search = (change: Partial<typeof request>) => {
    setAddError(null);
    setRequest((current) => ({ ...current, ...change }));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    search({ query: (text ?? searched).trim() });
  };

  const add = async (result: SubtitleResult) => {
    setAdding(result.fileId);
    setAddError(null);
    try {
      const { subtitles, index } = await addSubtitle(itemId, request.language, result);
      onAdded(subtitles, index);
    } catch (reason) {
      setAddError(reason instanceof Error ? reason.message : 'Altyazı eklenemedi.');
    } finally {
      setAdding(null);
    }
  };

  return (
    <section
      role="dialog"
      aria-label="Altyazı bul"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
      className="absolute inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-20 mx-auto flex max-w-lg flex-col gap-3 rounded-2xl border border-[#F5F2EB]/10 bg-[#14161A] p-4 sm:top-8 sm:bottom-8"
    >
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Altyazı bul</h2>
        <button
          type="button"
          aria-label="Kapat"
          onClick={onClose}
          className="-m-2 grid size-11 place-items-center rounded-full hover:bg-[#F5F2EB]/10"
        >
          <X className="size-5" />
        </button>
      </div>

      <form onSubmit={submit} className="flex gap-2">
        <input
          type="search"
          aria-label="Film veya dizi adı"
          placeholder="Film veya dizi adı"
          value={text ?? searched}
          onChange={(event) => setText(event.target.value)}
          className="h-11 min-w-0 flex-1 rounded-lg border border-[#F5F2EB]/15 bg-[#0B0C0E] px-3 text-base outline-none select-text focus:border-[#3B82F6]"
        />
        <button
          type="submit"
          aria-label="Ara"
          className="grid size-11 shrink-0 place-items-center rounded-lg bg-[#F5F2EB] text-[#0B0C0E]"
        >
          <Search className="size-5" />
        </button>
      </form>

      <div role="group" aria-label="Altyazı dili" className="flex gap-2">
        {LANGUAGES.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={request.language === id}
            onClick={() => search({ language: id })}
            className="h-11 rounded-full border border-[#F5F2EB]/15 px-4 text-sm font-medium text-[#F5F2EB]/70 aria-pressed:border-[#3B82F6] aria-pressed:bg-[#3B82F6]/15 aria-pressed:text-[#F5F2EB]"
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-[#F5F2EB]/5 p-3 text-sm">
          {error}
        </p>
      )}

      <div role="status" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {isSearching ? (
          <p className="flex items-center gap-2 p-3 text-sm text-[#F5F2EB]/70">
            <LoaderCircle className="size-4 animate-spin" /> Aranıyor…
          </p>
        ) : outcome && !outcome.error && outcome.results.length === 0 ? (
          <p className="p-3 text-sm text-[#F5F2EB]/70">
            Sonuç çıkmadı. Özgün (İngilizce) adıyla aramayı dene.
          </p>
        ) : (
          <ul>
            {outcome?.results.map((result) => (
              <li key={result.fileId}>
                <button
                  type="button"
                  disabled={adding !== null}
                  onClick={() => void add(result)}
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-[#F5F2EB]/10 disabled:opacity-60"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm break-words">{result.name}</span>
                    <span className="mt-0.5 block text-xs text-[#F5F2EB]/60">
                      {result.title && `${result.title} · `}
                      {describe(result)}
                    </span>
                  </span>
                  {adding === result.fileId && <LoaderCircle className="size-5 shrink-0 animate-spin" />}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
