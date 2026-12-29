"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AuthProvider, useAuth } from "@/components/auth/AuthProvider";
import { AudioPlayerBar } from "@/components/player/AudioPlayerBar";
import type { JfItem } from "@/lib/jellyfin/types";

interface AudioPlayerContextValue {
  track: JfItem | null;
  play: (track: JfItem, queue?: JfItem[]) => void;
  stop: () => void;
}

const AudioPlayerContext = createContext<AudioPlayerContextValue | null>(null);

export function useAudioPlayer(): AudioPlayerContextValue {
  const context = useContext(AudioPlayerContext);
  if (!context) throw new Error("useAudioPlayer, Providers içinde kullanılmalı.");
  return context;
}

function AudioPlayerProvider({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const [track, setTrack] = useState<JfItem | null>(null);
  const [queue, setQueue] = useState<JfItem[]>([]);

  const play = useCallback((next: JfItem, nextQueue?: JfItem[]) => {
    setTrack(next);
    setQueue(nextQueue?.length ? nextQueue : [next]);
  }, []);
  const stop = useCallback(() => {
    setTrack(null);
    setQueue([]);
  }, []);

  if (status === "unauthenticated" && track) stop();

  const value = useMemo(() => ({ track, play, stop }), [track, play, stop]);

  return (
    <AudioPlayerContext.Provider value={value}>
      <div className="contents" data-player={track ? "open" : undefined}>
        {children}
        {track && (
          <AudioPlayerBar
            track={track}
            queue={queue}
            onSelectTrack={setTrack}
            onClose={stop}
            className="fixed inset-x-0 bottom-[calc(var(--tabbar-height)+var(--safe-bottom))] z-40 md:bottom-0 md:left-60 md:pb-(--safe-bottom)"
          />
        )}
      </div>
    </AudioPlayerContext.Provider>
  );
}

export function Providers({ children }: { children: ReactNode }) {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }, []);

  return (
    <AuthProvider>
      <AudioPlayerProvider>{children}</AudioPlayerProvider>
    </AuthProvider>
  );
}
