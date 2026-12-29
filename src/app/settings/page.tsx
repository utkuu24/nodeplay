"use client";

import { ChevronRight, Languages, LogOut, Server, Share, Shield, ShieldCheck, Smartphone, SquarePlus } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import { AppShell, PageHeader } from "@/components/layout/AppShell";
import { useAsync } from "@/components/media/useAsync";
import { ProfilePhoto } from "@/components/profile/ProfilePhoto";
import { LanguagePreference } from "@/components/profile/LanguagePreference";
import { getOrCreateDeviceId } from "@/lib/auth/session";
import { getSystemInfo } from "@/lib/jellyfin/client";

export default function SettingsPage() {
  return (
    <AppShell active="settings">
      <PageHeader title="Ayarlar" />
      <Settings />
    </AppShell>
  );
}

async function loadDevice() {
  const deviceId = await getOrCreateDeviceId();
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  let remembered = true;
  try {
    remembered = window.localStorage.getItem("nodeplay_ephemeral") !== "1";
  } catch {
    remembered = true;
  }
  return { deviceId, remembered, standalone };
}

function Settings() {
  const { user, logout } = useAuth();
  const server = useAsync("server", getSystemInfo);
  const device = useAsync("device", loadDevice);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const isAdmin = user?.Policy?.IsAdministrator ?? false;
  const online = Boolean(server.data) && !server.error;

  return (
    <div className="px-page grid max-w-5xl gap-4 lg:grid-cols-2">
      {isAdmin && (
        <Link
          href="/admin"
          className="flex items-center gap-4 rounded-2xl border border-bronze/40 bg-surface p-5 transition-colors hover:bg-elevated lg:col-span-2"
        >
          <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-bronze/10 text-bronze">
            <Shield className="size-6" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-semibold">Yönetim Panelini Aç</span>
            <span className="mt-0.5 block text-sm text-muted">Üyeler, kütüphaneler, tarama ve sunucu ayarları</span>
          </span>
          <ChevronRight className="size-5 shrink-0 text-muted" />
        </Link>
      )}

      <Card title="Profil">
        {user && <ProfilePhoto user={user} />}
      </Card>

      <Card title="Dil Tercihi" icon={<Languages className="size-4" />}>
        {user && <LanguagePreference user={user} />}
      </Card>

      <Card title="NodePlay Sunucusu" icon={<Server className="size-4" />}>
        <dl className="space-y-2 text-sm">
          <Row label="Durum">
            <span className="flex items-center gap-2">
              <span className={`size-2 rounded-full ${online ? "bg-accent-soft" : server.loading ? "bg-muted" : "bg-bronze"}`} />
              {server.loading && !server.data ? "Denetleniyor…" : online ? "Çevrimiçi" : "Ulaşılamıyor"}
            </span>
          </Row>
          <Row label="Ad">{server.data?.ServerName ?? "—"}</Row>
          <Row label="Sürüm">{server.data?.Version ?? "—"}</Row>
        </dl>
        <button type="button" onClick={server.reload} className="mt-3 py-1 text-sm font-medium text-accent-soft">
          Yeniden denetle
        </button>
      </Card>

      <Card title="Oturum ve Cihaz" icon={<ShieldCheck className="size-4" />}>
        <dl className="space-y-2 text-sm">
          <Row label="Kalıcı oturum">
            {device.data ? (device.data.remembered ? "Açık — hatırlanıyorsun" : "Kapalı") : "…"}
          </Row>
          <Row label="Çalışma şekli">
            {device.data ? (device.data.standalone ? "Ana ekran uygulaması" : "Tarayıcı") : "…"}
          </Row>
          <Row label="Cihaz kimliği">
            <span className="font-mono text-xs break-all select-all">{device.data?.deviceId ?? "…"}</span>
          </Row>
        </dl>
        <p className="mt-3 text-xs leading-relaxed text-muted">
          Son bağlandığın IP adresini, cihaz türünü ve son 90 günde izlediklerini yönetici görebilir.
        </p>
      </Card>

      {!device.data?.standalone && (
        <Card title="iPhone'da Ana Ekrana Ekle" icon={<Smartphone className="size-4" />}>
          <ol className="space-y-3 text-sm">
            <Step number={1}>NodePlay&apos;i Safari&apos;de aç.</Step>
            <Step number={2}>
              Alttaki <Share className="mx-1 inline size-4 text-accent-soft" aria-hidden /> Paylaş düğmesine dokun.
            </Step>
            <Step number={3}>
              <SquarePlus className="mr-1 inline size-4 text-accent-soft" aria-hidden />
              “Ana Ekrana Ekle”yi seç ve “Ekle”ye dokun.
            </Step>
          </ol>
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Uygulama tam ekran açılır. İlk açılışta giriş istenirse bir kez giriş yapman yeterli.
          </p>
        </Card>
      )}

      <Card title="Hesap">
        {confirmLogout ? (
          <div className="space-y-3">
            <p className="text-sm">Bu cihazdaki oturum kapatılacak. Emin misin?</p>
            <div className="flex gap-3">
              <button
                type="button"
                disabled={leaving}
                onClick={() => {
                  setLeaving(true);
                  void logout().finally(() => {
                    setLeaving(false);
                    setConfirmLogout(false);
                  });
                }}
                className="flex-1 rounded-full bg-bronze px-5 py-3 text-sm font-semibold text-ink disabled:opacity-50"
              >
                Evet, çıkış yap
              </button>
              <button
                type="button"
                onClick={() => setConfirmLogout(false)}
                className="flex-1 rounded-full border border-line-strong px-5 py-3 text-sm font-medium"
              >
                Vazgeç
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmLogout(true)}
            className="flex w-full items-center justify-center gap-2 rounded-full border border-bronze/50 px-6 py-3 text-sm font-semibold text-bronze sm:w-auto"
          >
            <LogOut className="size-4" />
            Çıkış Yap
          </button>
        )}
      </Card>
    </div>
  );
}

function Card({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold text-muted">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 text-right">{children}</dd>
    </div>
  );
}

function Step({ number, children }: { number: number; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-elevated text-xs font-semibold text-bronze">
        {number}
      </span>
      <span>{children}</span>
    </li>
  );
}
