"use client";

import Link from "next/link";
import { House, LibraryBig, Search, Settings, Shield, UserX, WifiOff } from "lucide-react";
import type { ReactNode } from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import { Avatar } from "@/components/profile/Avatar";

export type NavKey = "home" | "library" | "search" | "settings" | "admin";

const NAV = [
  { key: "home", href: "/", label: "Ana Sayfa", icon: House },
  { key: "library", href: "/library", label: "Kütüphane", icon: LibraryBig },
  { key: "search", href: "/search", label: "Ara", icon: Search },
  { key: "settings", href: "/settings", label: "Ayarlar", icon: Settings },
] as const;

const ADMIN_NAV = { key: "admin", href: "/admin", label: "Yönetim", icon: Shield } as const;

export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`flex items-center gap-2.5 ${className}`}>
      <img src="/favicon.svg" alt="" width={32} height={32} className="rounded-lg ring-1 ring-line-strong" />
      <span className="text-lg font-semibold tracking-tight">NodePlay</span>
    </span>
  );
}

export function AppShell({ active, children }: { active?: NavKey; children: ReactNode }) {
  const { status, user, refresh, logout } = useAuth();
  const nav = user?.Policy?.IsAdministrator ? [...NAV, ADMIN_NAV] : NAV;

  return (
    <div className="min-h-dvh">
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 top-0 z-30 h-(--safe-top) bg-ink/70 backdrop-blur-md"
      />

      <aside className="fixed inset-y-0 left-0 z-20 hidden w-60 flex-col border-r border-line bg-surface pt-[calc(var(--safe-top)+1.5rem)] pb-[calc(var(--safe-bottom)+1.5rem)] pr-4 pl-[max(1rem,var(--safe-left))] md:flex">
        <Link href="/" className="mb-10 px-2">
          <Logo />
        </Link>
        <nav aria-label="Ana menü" className="flex flex-col gap-1">
          {nav.map(({ key, href, label, icon: Icon }) => (
            <Link
              key={key}
              href={href}
              aria-current={active === key ? "page" : undefined}
              className="flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium text-muted transition-colors hover:bg-elevated hover:text-cream aria-[current=page]:bg-elevated aria-[current=page]:text-cream"
            >
              <Icon className={`size-5 ${active === key ? "text-accent-soft" : ""}`} />
              {label}
            </Link>
          ))}
        </nav>
        {user && (
          <Link href="/settings" className="mt-auto flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-elevated">
            <Avatar userId={user.Id} name={user.Name} tag={user.PrimaryImageTag} className="size-8 text-sm" />
            <span className="truncate text-sm">{user.Name}</span>
          </Link>
        )}
      </aside>

      <main className="pb-[calc(var(--tabbar-height)+var(--safe-bottom)+var(--player-height,0px)+2rem)] md:pb-[calc(var(--player-height,0px)+3rem)] md:pl-60">
        {status === "authenticated" ? (
          <>
            {user?.Policy?.EnableMediaPlayback === false && (
              <p
                role="status"
                className="fixed inset-x-4 bottom-[calc(var(--tabbar-height)+var(--safe-bottom)+0.75rem)] z-30 rounded-2xl border border-bronze/40 bg-surface px-4 py-3 text-center text-sm shadow-lg shadow-black/40 md:bottom-6 md:left-64"
              >
                <strong className="text-bronze">Üyeliğin onay bekliyor.</strong> İçeriklere göz atabilirsin; izleme, yönetici onayından sonra açılır.
              </p>
            )}
            {children}
          </>
        ) : status === "offline" ? (
          <div className="px-page flex min-h-[70dvh] flex-col items-center justify-center gap-4 text-center">
            <WifiOff className="size-10 text-bronze" />
            <h1 className="text-xl font-semibold">Sunucuya ulaşılamıyor</h1>
            <p className="max-w-sm text-sm leading-relaxed text-muted">
              Oturumun korunuyor. NodePlay sunucusunun açık olduğundan ve ağ bağlantından emin olup tekrar dene.
            </p>
            <button
              type="button"
              onClick={() => void refresh()}
              className="rounded-full bg-cream px-6 py-3 text-sm font-semibold text-ink"
            >
              Tekrar dene
            </button>
          </div>
        ) : status === "expired" || status === "disabled" ? (
          <div className="px-page flex min-h-[70dvh] flex-col items-center justify-center gap-4 text-center">
            <UserX className="size-10 text-bronze" />
            <h1 className="text-xl font-semibold">
              {status === "expired" ? "Üyeliğinin süresi doldu" : "Hesabın askıya alındı"}
            </h1>
            <p className="max-w-sm text-sm leading-relaxed text-muted">
              {status === "expired"
                ? "Yöneticiden üyeliğini uzatmasını iste, ardından tekrar giriş yap."
                : "Hesabını yeniden açtırmak için yöneticiye ulaş, ardından tekrar giriş yap."}
            </p>
            <button
              type="button"
              onClick={() => void logout()}
              className="rounded-full bg-cream px-6 py-3 text-sm font-semibold text-ink"
            >
              Giriş ekranına dön
            </button>
          </div>
        ) : (
          <PageSkeleton />
        )}
      </main>

      <nav
        aria-label="Ana menü"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/95 pr-(--safe-right) pb-(--safe-bottom) pl-(--safe-left) backdrop-blur-xl md:hidden"
      >
        <ul className="grid h-(--tabbar-height) auto-cols-fr grid-flow-col">
          {nav.map(({ key, href, label, icon: Icon }) => (
            <li key={key}>
              <Link
                href={href}
                aria-current={active === key ? "page" : undefined}
                className="flex h-full flex-col items-center justify-center gap-1 text-[11px] font-medium text-muted aria-[current=page]:text-cream"
              >
                <Icon className={`size-5.5 ${active === key ? "text-accent-soft" : ""}`} />
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

export function PageSkeleton() {
  return (
    <div role="status" aria-label="Yükleniyor" className="px-page space-y-6 pt-[calc(var(--safe-top)+1.5rem)]">
      <div className="skeleton h-8 w-48 rounded-lg" />
      <div className="skeleton h-56 w-full rounded-2xl md:h-80" />
      <div className="flex gap-3 overflow-hidden">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="skeleton aspect-2/3 w-32 shrink-0 rounded-xl md:w-40" />
        ))}
      </div>
    </div>
  );
}

export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <header className="px-page flex flex-wrap items-end justify-between gap-3 pt-[calc(var(--safe-top)+1.5rem)] pb-5 md:pt-[calc(var(--safe-top)+2.5rem)]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {children}
    </header>
  );
}

export function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="px-page py-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-bronze/30 bg-surface p-4 text-sm">
        <span>{message}</span>
        {onRetry && (
          <button type="button" onClick={onRetry} className="rounded-full border border-line-strong px-4 py-2 font-medium">
            Tekrar dene
          </button>
        )}
      </div>
    </div>
  );
}
