"use client";

import {
  Ban,
  CalendarPlus,
  ChevronRight,
  CircleCheck,
  FolderPlus,
  Globe,
  KeyRound,
  Link2,
  LoaderCircle,
  MonitorSmartphone,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import { AppShell, ErrorNotice, PageHeader } from "@/components/layout/AppShell";
import { useAsync } from "@/components/media/useAsync";
import { Avatar } from "@/components/profile/Avatar";
import { languageLabel } from "@/components/media/media-utils";

const TABS = [
  { key: "users", label: "Üyeler" },
  { key: "libraries", label: "Kütüphaneler" },
  { key: "requests", label: "İstekler & Çevrimiçi" },
  { key: "settings", label: "Ayarlar & Oturumlar" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

export default function AdminPage() {
  return (
    <AppShell active="admin">
      <AdminGate />
    </AppShell>
  );
}

function AdminGate() {
  const { user } = useAuth();
  const [tab, setTab] = useState<TabKey>("users");

  if (!user?.Policy?.IsAdministrator) {
    return (
      <div className="px-page flex min-h-[70dvh] flex-col items-center justify-center gap-4 text-center">
        <ShieldAlert className="size-10 text-bronze" />
        <h1 className="text-xl font-semibold">Bu sayfaya erişimin yok</h1>
        <p className="max-w-sm text-sm text-muted">Yönetim paneli yalnızca yönetici hesaplarına açık (403).</p>
        <Link href="/" className="rounded-full bg-cream px-6 py-3 text-sm font-semibold text-ink">
          Ana sayfaya dön
        </Link>
      </div>
    );
  }

  return (
    <>
      <PageHeader title="Yönetim" subtitle="Üyeler, kütüphaneler, istekler ve güvenlik" />
      <div className="px-page">
        <div role="tablist" aria-label="Yönetim bölümleri" className="grid max-w-2xl grid-cols-2 gap-1 rounded-2xl border border-line bg-surface p-1 sm:grid-cols-4">
          {TABS.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className="min-h-11 rounded-xl px-2 py-2 text-xs font-semibold text-muted transition-colors aria-selected:bg-elevated aria-selected:text-cream sm:text-sm"
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" className="px-page max-w-5xl pt-4">
        {tab === "users" ? (
          <UsersTab currentUserId={user.Id} />
        ) : tab === "libraries" ? (
          <LibrariesTab />
        ) : tab === "requests" ? (
          <RequestsAndOnlineTab />
        ) : (
          <SettingsTab />
        )}
      </div>
    </>
  );
}

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function api(url: string, method = "GET", body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "include",
      cache: "no-store",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Sunucuya ulaşılamadı. Bağlantını kontrol et.", 0);
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const fallback =
      response.status === 401
        ? "Oturumun kapanmış. Sayfayı yenileyip tekrar giriş yap."
        : response.status === 403
          ? "Bu işlem için yetkin yok."
          : "İşlem tamamlanamadı. Tekrar dene.";
    throw new ApiError((data as { error?: string } | null)?.error ?? fallback, response.status);
  }
  return data;
}

const message = (error: unknown) => (error instanceof Error ? error.message : "İşlem tamamlanamadı.");

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

interface AdminUser {
  id: string;
  username: string;
  isAdmin: boolean;
  disabled: boolean;
  expiresAt: string | null;
  note: string | null;
  avatarTag: string | null;
  fullName: string | null;
  email: string | null;
  awaitingApproval: boolean;
  activeSessions: number;
}

const timeOf = (value: string | null) => (value ? new Date(value).getTime() : null);

const DAY = 86_400_000;

const DURATIONS = [
  { key: "7d", label: "7 Gün", days: 7 },
  { key: "1m", label: "1 Ay", months: 1 },
  { key: "3m", label: "3 Ay", months: 3 },
  { key: "1y", label: "1 Yıl", months: 12 },
  { key: "unlimited", label: "Süresiz" },
  { key: "custom", label: "Özel Tarih" },
] as const;

type DurationKey = (typeof DURATIONS)[number]["key"];

function addDuration(from: number, key: DurationKey): string | null {
  const preset = DURATIONS.find((d) => d.key === key);
  const date = new Date(from);
  if (preset && "days" in preset) date.setDate(date.getDate() + preset.days);
  else if (preset && "months" in preset) {
    const day = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() + preset.months);
    date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
  } else return null;
  return date.toISOString();
}

const dateInputValue = (time: number) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const formatDate = (time: number) => new Date(time).toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric" });

function membership(user: AdminUser, now: number) {
  const expires = timeOf(user.expiresAt);
  const expired = expires !== null && expires <= now;
  let remaining = "Süresiz";
  if (expires !== null) {
    const diff = expires - now;
    if (diff <= 0) remaining = -diff < DAY ? "Bugün doldu" : `${Math.floor(-diff / DAY)} gün önce doldu`;
    else remaining = diff < DAY ? `${Math.ceil(diff / 3_600_000)} saat kaldı` : `${Math.ceil(diff / DAY)} gün kaldı`;
  }
  const status = user.disabled ? "Askıda" : user.awaitingApproval ? "Onay Bekliyor" : expired ? "Süresi Dolmuş" : "Aktif";
  return { status, remaining, expires };
}

type SheetState =
  | { kind: "create" }
  | { kind: "activity" | "approve" | "email" | "extend" | "password" | "photo" | "delete"; user: AdminUser }
  | null;

function UsersTab({ currentUserId }: { currentUserId: string }) {
  const users = useAsync("admin-users", async () => ({
    list: ((await api("/api/admin/users")) as { users: AdminUser[] }).users,
    loadedAt: Date.now(),
  }));
  const { refresh } = useAuth();
  const [sheet, setSheet] = useState<SheetState>(null);
  const toggle = useAction();

  const done = () => {
    setSheet(null);
    users.reload();
  };

  const setSuspended = async (user: AdminUser) => {
    const ok = await toggle.run(() =>
      api(`/api/admin/users/${encodeURIComponent(user.id)}`, "PATCH", { disabled: !user.disabled }),
    );
    if (ok) users.reload();
  };

  return (
    <div className="space-y-3 pb-20 md:pb-0">
      <div className="hidden justify-end md:flex">
        <Button onClick={() => setSheet({ kind: "create" })}>
          <UserPlus className="size-4" />
          Yeni Üye Ekle
        </Button>
      </div>

      {users.error && <ErrorNotice message={users.error} onRetry={users.reload} />}
      {toggle.error && <Alert>{toggle.error}</Alert>}
      {!users.data && users.loading && <Loading />}
      {users.data?.list.length === 0 && <Empty>Henüz üye yok.</Empty>}

      <ul className="grid gap-3 lg:grid-cols-2">
        {users.data?.list.map((user) => {
          const info = membership(user, users.data!.loadedAt);
          const self = user.id === currentUserId;
          return (
            <li key={user.id} className="rounded-2xl border border-line bg-surface p-4">
              <button
                type="button"
                onClick={() => setSheet({ kind: "activity", user })}
                aria-label={`${user.username}: bağlantı ve izleme geçmişi`}
                className="flex w-full items-center gap-3 text-left"
              >
                <Avatar userId={user.id} name={user.username} tag={user.avatarTag} className="size-11" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold">
                    {user.username}
                    {self && <span className="ml-2 text-xs font-normal text-muted">(sen)</span>}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    <Badge tone={user.isAdmin ? "bronze" : "muted"}>{user.isAdmin ? "Yönetici" : "Üye"}</Badge>
                    <Badge tone={info.status === "Aktif" ? "blue" : info.status === "Askıda" ? "muted" : "bronze"}>
                      {info.status}
                    </Badge>
                  </div>
                </div>
                <ChevronRight className="size-5 shrink-0 text-muted" />
              </button>

              <p className="mt-3 text-sm">
                {info.remaining}
                {info.expires !== null && <span className="text-muted"> · {formatDate(info.expires)}</span>}
              </p>
              <p className="text-sm text-muted">{user.activeSessions} aktif oturum</p>
              {(user.fullName || user.email) && (
                <p className="mt-1 text-sm break-words text-muted">{[user.fullName, user.email].filter(Boolean).join(" · ")}</p>
              )}
              <button
                type="button"
                onClick={() => setSheet({ kind: "email", user })}
                className="block py-2 text-sm font-medium text-accent-soft"
              >
                {user.email ? "E-postayı değiştir" : "E-posta ekle"}
              </button>
              {user.awaitingApproval && (
                <div className="mt-3">
                  <Button full onClick={() => setSheet({ kind: "approve", user })}>
                    <CircleCheck className="size-4" />
                    Üyeliği Onayla
                  </Button>
                </div>
              )}
              {user.note && <p className="mt-1 text-sm break-words text-muted">{user.note}</p>}
              {user.avatarTag && (
                <button
                  type="button"
                  onClick={() => setSheet({ kind: "photo", user })}
                  className="py-2 text-sm font-medium text-accent-soft"
                >
                  Fotoğrafı kaldır
                </button>
              )}

              <div className="mt-3 grid grid-cols-4 gap-2">
                <Action icon={<CalendarPlus />} label="Süre Uzat" disabled={self} onClick={() => setSheet({ kind: "extend", user })} />
                <Action
                  icon={user.disabled ? <CircleCheck /> : <Ban />}
                  label={user.disabled ? "Aktifleştir" : "Askıya Al"}
                  disabled={self || toggle.busy}
                  onClick={() => void setSuspended(user)}
                />
                <Action icon={<KeyRound />} label="Şifre" onClick={() => setSheet({ kind: "password", user })} />
                <Action icon={<Trash2 />} label="Sil" disabled={self} onClick={() => setSheet({ kind: "delete", user })} />
              </div>
            </li>
          );
        })}
      </ul>

      <div className="fixed inset-x-4 bottom-[calc(var(--tabbar-height)+var(--safe-bottom)+var(--player-height,0px)+0.75rem)] z-30 md:hidden">
        <Button full onClick={() => setSheet({ kind: "create" })}>
          <UserPlus className="size-4" />
          Yeni Üye Ekle
        </Button>
      </div>

      {sheet?.kind === "activity" && <ActivitySheet user={sheet.user} onClose={() => setSheet(null)} />}
      {sheet?.kind === "create" && <CreateUserSheet onClose={() => setSheet(null)} onDone={done} />}
      {sheet?.kind === "approve" && (
        <ApproveSheet user={sheet.user} now={users.data?.loadedAt ?? 0} onClose={() => setSheet(null)} onDone={done} />
      )}
      {sheet?.kind === "extend" && (
        <ExtendSheet user={sheet.user} now={users.data?.loadedAt ?? 0} onClose={() => setSheet(null)} onDone={done} />
      )}
      {sheet?.kind === "email" && <EmailSheet user={sheet.user} onClose={() => setSheet(null)} onDone={done} />}
      {sheet?.kind === "password" && <PasswordSheet user={sheet.user} onClose={() => setSheet(null)} onDone={done} />}
      {sheet?.kind === "photo" && (
        <RemovePhotoSheet
          user={sheet.user}
          onClose={() => setSheet(null)}
          onDone={() => {
            done();
            if (sheet.user.id === currentUserId) void refresh();
          }}
        />
      )}
      {sheet?.kind === "delete" && <DeleteUserSheet user={sheet.user} onClose={() => setSheet(null)} onDone={done} />}
    </div>
  );
}

interface UserActivity {
  connection: { ip: string | null; device: string | null; connectedAt: string | null };
  historyDays: number;
  history: {
    id: number;
    title: string;
    startedAt: string;
    endedAt: string;
    positionTicks: number;
    runtimeTicks: number;
    device: string | null;
  }[];
}

const formatTime = (time: Date) => time.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
const formatDay = (time: Date) => time.toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric" });

function formatPeriod(from: string, to: string) {
  const start = new Date(from);
  const end = new Date(to);
  const text = `${formatDay(start)}, ${formatTime(start)}`;
  return formatTime(start) === formatTime(end) ? text : `${text} – ${formatTime(end)}`;
}

function formatPosition(ticks: number) {
  const seconds = Math.floor(ticks / 10_000_000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

function ActivitySheet({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const activity = useAsync(
    `admin-activity-${user.id}`,
    async () => (await api(`/api/admin/users/${encodeURIComponent(user.id)}`)) as UserActivity,
  );
  const connection = activity.data?.connection;

  return (
    <Sheet title={user.username} onClose={onClose}>
      {activity.error && <ErrorNotice message={activity.error} onRetry={activity.reload} />}
      {!activity.data && activity.loading && <Loading />}
      {connection && (
        <dl className="space-y-2 rounded-2xl bg-elevated p-4 text-sm">
          {[
            ["Son IP adresi", connection.ip],
            ["Cihaz", connection.device],
            ["Son bağlantı", connection.connectedAt && formatPeriod(connection.connectedAt, connection.connectedAt)],
          ].map(([label, value]) => (
            <div key={label} className="flex items-start justify-between gap-4">
              <dt className="shrink-0 text-muted">{label}</dt>
              <dd className="min-w-0 text-right break-all select-text">{value ?? "Henüz kayıt yok"}</dd>
            </div>
          ))}
        </dl>
      )}
      {activity.data && (
        <>
          <h3 className="mt-5 font-semibold">İzleme geçmişi</h3>
          <p className="text-xs text-muted">Son {activity.data.historyDays} gün</p>
          {activity.data.history.length === 0 && <p className="mt-3 text-sm text-muted">Henüz bir şey izlememiş.</p>}
          <ul className="mt-1 divide-y divide-line">
            {activity.data.history.map((entry) => {
              const percent =
                entry.runtimeTicks > 0
                  ? Math.min(100, Math.round((entry.positionTicks / entry.runtimeTicks) * 100))
                  : null;
              const finished = percent !== null && percent >= 90;
              return (
                <li key={entry.id} className="py-3">
                  <p className="text-sm font-semibold break-words">{entry.title}</p>
                  <p className="mt-0.5 text-xs text-muted">
                    {formatPeriod(entry.startedAt, entry.endedAt)}
                    {entry.device && ` · ${entry.device}`}
                  </p>
                  {percent !== null && (
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-elevated">
                      <div className="h-full bg-accent" style={{ width: `${finished ? 100 : percent}%` }} />
                    </div>
                  )}
                  <p className="mt-1.5 text-xs">
                    {finished
                      ? "Bitirdi"
                      : entry.positionTicks === 0
                        ? "Başında bıraktı"
                        : `${formatPosition(entry.positionTicks)}${
                            percent === null ? "" : ` / ${formatPosition(entry.runtimeTicks)} · %${percent}`
                          }`}
                  </p>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Sheet>
  );
}

interface SheetProps {
  onClose: () => void;
  onDone: () => void;
}

function CreateUserSheet({ onClose, onDone }: SheetProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
  const [duration, setDuration] = useState<DurationKey>("1m");
  const [customDate, setCustomDate] = useState("");
  const [note, setNote] = useState("");
  const [today] = useState(() => dateInputValue(Date.now()));
  const action = useAction();
  const minPassword = role === "admin" ? 12 : 8;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await action.run(() =>
      api("/api/admin/users", "POST", {
        username: username.trim(),
        password,
        role,
        ...(role === "admin" ? { adminPassword } : {}),
        expiresAt: duration === "custom" ? new Date(`${customDate}T23:59:59`).toISOString() : addDuration(Date.now(), duration),
        note: note.trim() || null,
      }),
    );
    if (ok) onDone();
  };

  return (
    <Sheet title="Yeni Üye Ekle" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field
          label="Kullanıcı Adı"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
        />
        <Field
          label="Şifre"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          minLength={minPassword}
          placeholder={`En az ${minPassword} karakter`}
          required
        />
        <Pills
          label="Rol"
          value={role}
          onChange={setRole}
          options={[
            { key: "user", label: "Üye" },
            { key: "admin", label: "Yönetici" },
          ]}
        />
        {role === "admin" && (
          <Field
            label="Onay için kendi yönetici şifren"
            type="password"
            value={adminPassword}
            onChange={(e) => setAdminPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        )}
        <Pills label="Üyelik Süresi" value={duration} onChange={setDuration} options={DURATIONS} />
        {duration === "custom" && (
          <Field label="Bitiş Tarihi" type="date" min={today} value={customDate} onChange={(e) => setCustomDate(e.target.value)} required />
        )}
        <Field label="Not (isteğe bağlı)" value={note} onChange={(e) => setNote(e.target.value)} />
        {action.error && <Alert>{action.error}</Alert>}
        <Button full type="submit" busy={action.busy} disabled={!username.trim()}>
          Üyeyi Oluştur
        </Button>
      </form>
    </Sheet>
  );
}

const EXTENSIONS = [
  { key: "7d", label: "+7 gün" },
  { key: "1m", label: "+1 ay" },
  { key: "3m", label: "+3 ay" },
  { key: "unlimited", label: "Süresiz" },
] as const;

function ExtendSheet({ user, now, onClose, onDone }: SheetProps & { user: AdminUser; now: number }) {
  const [choice, setChoice] = useState<(typeof EXTENSIONS)[number]["key"]>("1m");
  const action = useAction();
  const current = timeOf(user.expiresAt);
  const next = addDuration(Math.max(now, current ?? 0), choice);

  const submit = async () => {
    const ok = await action.run(() => api(`/api/admin/users/${encodeURIComponent(user.id)}`, "PATCH", { expiresAt: next }));
    if (ok) onDone();
  };

  return (
    <Sheet title={`Süre Uzat · ${user.username}`} onClose={onClose}>
      <div className="space-y-4">
        {current === null && (
          <Alert>Bu üyelik şu an süresiz. Bir süre seçersen bitiş tarihi bugünden itibaren hesaplanır.</Alert>
        )}
        <Pills label="Eklenecek süre" value={choice} onChange={setChoice} options={EXTENSIONS} />
        <p className="text-sm text-muted">
          Yeni bitiş: <span className="text-cream">{next ? formatDate(new Date(next).getTime()) : "Süresiz"}</span>
        </p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full busy={action.busy} onClick={() => void submit()}>
          Onayla
        </Button>
      </div>
    </Sheet>
  );
}

function ApproveSheet({ user, now, onClose, onDone }: SheetProps & { user: AdminUser; now: number }) {
  const [choice, setChoice] = useState<(typeof EXTENSIONS)[number]["key"]>("1m");
  const action = useAction();
  const next = addDuration(now, choice);

  const submit = async () => {
    const ok = await action.run(() =>
      api(`/api/admin/users/${encodeURIComponent(user.id)}`, "PATCH", { approved: true, expiresAt: next }),
    );
    if (ok) onDone();
  };

  return (
    <Sheet title={`Üyeliği Onayla · ${user.username}`} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm break-words text-muted">
          {[user.fullName, user.email].filter(Boolean).join(" · ")}
        </p>
        <Pills label="Üyelik süresi" value={choice} onChange={setChoice} options={EXTENSIONS} />
        <p className="text-sm text-muted">
          Bitiş: <span className="text-cream">{next ? formatDate(new Date(next).getTime()) : "Süresiz"}</span>
        </p>
        <p className="text-xs text-muted">Onaylayınca izlemeye başlayabilir. İstemiyorsan pencereyi kapatıp üyeyi sil.</p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full busy={action.busy} onClick={() => void submit()}>
          Onayla
        </Button>
      </div>
    </Sheet>
  );
}

function EmailSheet({ user, onClose, onDone }: SheetProps & { user: AdminUser }) {
  const [email, setEmail] = useState(user.email ?? "");
  const action = useAction();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await action.run(() =>
      api(`/api/admin/users/${encodeURIComponent(user.id)}`, "PATCH", { email: email.trim() || null }),
    );
    if (ok) onDone();
  };

  return (
    <Sheet title={`E-posta · ${user.username}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field
          label="E-posta adresi"
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
        <p className="text-xs leading-relaxed text-muted">
          “Şifremi unuttum” kodu bu adrese gider; adresin sahibi hesabı açabilir, doğru yazdığından emin ol.
          {user.isAdmin && " Yeni üyelik bildirimleri de buraya gelir."}
        </p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full type="submit" busy={action.busy}>
          Kaydet
        </Button>
      </form>
    </Sheet>
  );
}

function PasswordSheet({ user, onClose, onDone }: SheetProps & { user: AdminUser }) {
  const [password, setPassword] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const action = useAction();
  const minPassword = user.isAdmin ? 12 : 8;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await action.run(() =>
      api(`/api/admin/users/${encodeURIComponent(user.id)}`, "PATCH", {
        password,
        ...(user.isAdmin ? { adminPassword } : {}),
      }),
    );
    if (ok) onDone();
  };

  return (
    <Sheet title={`Şifre · ${user.username}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field
          label="Yeni şifre"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          minLength={minPassword}
          placeholder={`En az ${minPassword} karakter`}
          required
        />
        {user.isAdmin && (
          <Field
            label="Onay için kendi yönetici şifren"
            type="password"
            value={adminPassword}
            onChange={(e) => setAdminPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        )}
        <p className="text-xs text-muted">Şifre değişince bu hesabın diğer aktif oturumları kapatılır.</p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full type="submit" busy={action.busy}>
          Şifreyi Kaydet
        </Button>
      </form>
    </Sheet>
  );
}

function RemovePhotoSheet({ user, onClose, onDone }: SheetProps & { user: AdminUser }) {
  const action = useAction();
  const remove = async () => {
    const ok = await action.run(() => api(`/api/users/${encodeURIComponent(user.id)}/avatar`, "DELETE"));
    if (ok) onDone();
  };
  return (
    <Sheet title="Fotoğrafı kaldır" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm">
          <strong>{user.username}</strong> üyesinin profil fotoğrafı silinecek. Üye isterse yenisini yükleyebilir.
        </p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full tone="bronze" busy={action.busy} onClick={() => void remove()}>
          Evet, kaldır
        </Button>
        <Button full tone="ghost" onClick={onClose}>
          Vazgeç
        </Button>
      </div>
    </Sheet>
  );
}

function DeleteUserSheet({ user, onClose, onDone }: SheetProps & { user: AdminUser }) {
  const action = useAction();
  const remove = async () => {
    const ok = await action.run(() => api(`/api/admin/users/${encodeURIComponent(user.id)}`, "DELETE"));
    if (ok) onDone();
  };
  return (
    <Sheet title="Üyeyi sil" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm">
          <strong>{user.username}</strong> kalıcı olarak silinecek. Bu işlem geri alınamaz.
        </p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full tone="bronze" busy={action.busy} onClick={() => void remove()}>
          Evet, sil
        </Button>
        <Button full tone="ghost" onClick={onClose}>
          Vazgeç
        </Button>
      </div>
    </Sheet>
  );
}

const LIBRARY_TYPES = [
  { key: "movies", label: "Filmler" },
  { key: "tvshows", label: "Diziler" },
  { key: "music", label: "Müzik" },
] as const;

interface AdminLibrary {
  id: string;
  name: string;
  type: (typeof LIBRARY_TYPES)[number]["key"];
  paths: string[];
  itemCount: number;
  lastScannedAt: string | null;
}

interface ScanState {
  isScanning: boolean;
  progress: number;
  totalFiles: number;
  libraryName: string | null;
  currentFile: string | null;
  errors: string[];
}

function useScan(onFinished: () => void) {
  const [scan, setScan] = useState<ScanState | null>(null);
  const [watch, setWatch] = useState(0);
  const finished = useEffectEvent(onFinished);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expectFinish = watch > 0;
    const tick = async () => {
      try {
        const next = (await api("/api/admin/scan")) as ScanState;
        if (cancelled) return;
        setScan(next);
        if (next.isScanning) {
          expectFinish = true;
          timer = setTimeout(tick, 1500);
        } else if (expectFinish) finished();
      } catch {
        if (!cancelled && expectFinish) timer = setTimeout(tick, 5000);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [watch]);

  return { scan, recheck: () => setWatch((v) => v + 1) };
}

function LibrariesTab() {
  const libraries = useAsync(
    "admin-libraries",
    async () => ((await api("/api/admin/libraries")) as { libraries: AdminLibrary[] }).libraries,
  );
  const { scan, recheck } = useScan(libraries.reload);
  const start = useAction();
  const [deleting, setDeleting] = useState<AdminLibrary | null>(null);
  const running = scan?.isScanning ?? false;
  const progress = scan?.totalFiles ? scan.progress : null;
  const scanError = start.error ?? (running ? null : scan?.errors[0]);

  const startScan = async () => {
    if (await start.run(() => api("/api/admin/scan", "POST", {}))) recheck();
  };

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <div className="space-y-3">
        <div className="rounded-2xl border border-line bg-surface p-4">
          <Button full onClick={() => void startScan()} busy={start.busy} disabled={running}>
            <RefreshCw className={`size-4 ${running ? "animate-spin" : ""}`} />
            {running ? "Taranıyor…" : "Tüm Kütüphaneleri Tara"}
          </Button>
          <div role="status" className="text-sm text-muted">
            {running && (
              <div className="mt-3 space-y-2">
                <div
                  role="progressbar"
                  aria-label="Tarama ilerlemesi"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress ?? undefined}
                  className="h-2 overflow-hidden rounded-full bg-elevated"
                >
                  <div
                    className={`h-full rounded-full bg-accent transition-[width] ${progress === null ? "w-1/3 animate-pulse" : ""}`}
                    style={progress === null ? undefined : { width: `${progress}%` }}
                  />
                </div>
                <p className="break-all">
                  {progress !== null && `%${progress} · `}
                  {[scan?.libraryName, scan?.currentFile].filter(Boolean).join(" · ")}
                </p>
              </div>
            )}
          </div>
          {scanError && <Alert className="mt-3">{scanError}</Alert>}
        </div>

        {libraries.error && <ErrorNotice message={libraries.error} onRetry={libraries.reload} />}
        {!libraries.data && libraries.loading && <Loading />}
        {libraries.data?.length === 0 && <Empty>Henüz kütüphane yok. İlkini yandaki formdan ekle.</Empty>}

        <ul className="space-y-3">
          {libraries.data?.map((library) => {
            const scanned = timeOf(library.lastScannedAt);
            return (
              <li key={library.id} className="rounded-2xl border border-line bg-surface p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{library.name}</p>
                    <p className="text-sm text-muted">
                      {LIBRARY_TYPES.find((t) => t.key === library.type)?.label} · {library.itemCount} içerik
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDeleting(library)}
                    aria-label={`${library.name} kütüphanesini sil`}
                    className="flex size-11 shrink-0 items-center justify-center rounded-full border border-line-strong text-bronze"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
                <ul className="mt-2 space-y-1 font-mono text-xs break-all text-muted">
                  {library.paths.map((path) => <li key={path}>{path}</li>)}
                </ul>
                <p className="mt-2 text-xs text-muted">
                  Son tarama: {scanned === null ? "Henüz taranmadı" : new Date(scanned).toLocaleString("tr-TR")}
                </p>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="space-y-4">
        <AddLibraryForm
          onAdded={() => {
            libraries.reload();
            recheck();
          }}
        />
        <LanguageCorrection />
        <MergeFilms />
      </div>

      {deleting && (
        <DeleteLibrarySheet
          library={deleting}
          onClose={() => setDeleting(null)}
          onDone={() => {
            setDeleting(null);
            libraries.reload();
          }}
        />
      )}
    </div>
  );
}

interface LanguageEntry {
  id: string;
  title: string;
  year: number | null;
  fileCount: number;
  stated: (string | null)[];
  corrected: string | null;
}

interface LanguageData {
  items: (LanguageEntry & { seasons: LanguageEntry[] })[];
  languages: string[];
}

const loadLanguages = async () => (await api("/api/admin/languages")) as LanguageData;

function LanguageCorrection() {
  const { data, error, loading, reload } = useAsync("admin-languages", loadLanguages);
  const [showAll, setShowAll] = useState(false);
  const action = useAction();

  const isMissing = (item: LanguageData["items"][number]) => {
    const parts = item.seasons.length ? item.seasons : [item];
    return !item.corrected && parts.some((part) => !part.corrected && part.stated.includes(null));
  };
  const missing = data?.items.filter(isMissing) ?? [];
  const visible = showAll ? (data?.items ?? []) : missing;

  const change = async (id: string, language: string) => {
    if (await action.run(() => api("/api/admin/languages", "PUT", { id, language: language || null }))) reload();
  };

  const row = (entry: LanguageEntry, inherited = false) => {
    const stated = entry.stated.map((code) => (code ? languageLabel(code) : "belirtilmemiş")).join(", ") || "belirtilmemiş";
    return (
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium break-words">{entry.title}</p>
          <p className="text-xs text-muted">
            {[entry.year, entry.fileCount > 1 ? `${entry.fileCount} bölüm` : null, `dosyada: ${stated}`].filter(Boolean).join(" · ")}
          </p>
        </div>
        <select
          aria-label={`${entry.title} ses dili`}
          value={entry.corrected ?? ""}
          disabled={action.busy}
          onChange={(event) => void change(entry.id, event.target.value)}
          className="h-11 w-36 shrink-0 rounded-xl border border-line bg-ink px-2 text-base text-cream outline-none focus:border-accent disabled:opacity-50 sm:text-sm"
        >
          <option value="">{inherited ? "Diziyle aynı" : "Otomatik"}</option>
          {data?.languages.map((code) => (
            <option key={code} value={code}>
              {code === "tr" ? "Türkçe dublaj" : languageLabel(code)}
            </option>
          ))}
        </select>
      </div>
    );
  };

  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Ses Dili Düzeltme</h2>
      <p className="mt-1 text-xs text-muted">
        Etiketler ve dil tercihi bu bilgiyi kullanır. Dosyaya dokunulmaz. Bir dizide yapılan seçim bütün bölümlerine uygulanır.
      </p>
      {error && <ErrorNotice message={error} onRetry={reload} />}
      {action.error && <Alert className="mt-3">{action.error}</Alert>}
      {!data && loading && <Loading />}
      {data && (
        <>
          <p role="status" className="mt-3 text-sm text-muted">
            {missing.length ? `Dili bilinmeyen ${missing.length} içerik var.` : "Dili bilinmeyen içerik yok."}
          </p>
          <ul className="mt-1 max-h-[32rem] divide-y divide-line overflow-y-auto">
            {visible.map((item) => (
              <li key={item.id} className="py-3">
                {row(item)}
                {item.seasons.length > 1 && (
                  <details className="mt-1">
                    <summary className="cursor-pointer py-2 text-sm font-medium text-accent-soft">Sezon sezon ayarla</summary>
                    <ul className="space-y-3 border-l border-line pt-1 pl-3">
                      {item.seasons.map((season) => <li key={season.id}>{row(season, item.corrected !== null)}</li>)}
                    </ul>
                  </details>
                )}
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setShowAll(!showAll)} className="mt-2 min-h-11 text-sm font-medium text-accent-soft">
            {showAll ? "Yalnızca bilinmeyenleri göster" : "Bütün içerikleri göster"}
          </button>
        </>
      )}
    </section>
  );
}

interface MergeFilm {
  id: string;
  title: string;
  year: number | null;
  file: string;
  languages: (string | null)[];
  minutes: number;
}

interface MergeData {
  films: MergeFilm[];
  languages: string[];
  reviews: { id: string; targetId: string; title: string; dubFile: string }[];
  job: {
    kind: "compare" | "merge";
    state: "running" | "done" | "failed";
    step: string;
    progress: number | null;
    error: string | null;
    targetId: string;
    dubId: string;
    result: { verdict: "match" | "different" | "unclear"; offset: number; speed: number } | null;
  } | null;
}

const SELECT =
  "mt-1.5 h-12 w-full rounded-xl border border-line bg-ink px-3 text-base text-cream outline-none focus:border-accent disabled:opacity-50 sm:text-sm";

function MergeFilms() {
  const { data, error, loading, reload } = useAsync("admin-merges", async () => (await api("/api/admin/merges")) as MergeData);
  const action = useAction();
  const [targetId, setTargetId] = useState("");
  const [dubId, setDubId] = useState("");
  const [language, setLanguage] = useState("");
  const [shift, setShift] = useState("0");
  const [confirming, setConfirming] = useState<string | null>(null);

  const job = data?.job ?? null;
  const running = job?.state === "running";
  const poll = useEffectEvent(reload);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => poll(), 1500);
    return () => clearInterval(timer);
  }, [running]);

  const send = async (body: Record<string, unknown>) => {
    setConfirming(null);
    const ok = await action.run(() => api("/api/admin/merges", "POST", body));
    reload();
    return ok;
  };

  const target = targetId || (job?.targetId ?? "");
  const dub = dubId || (job?.dubId ?? "");
  const forThisPair = job !== null && job.targetId === target && job.dubId === dub;
  const result = forThisPair ? job.result : null;
  const stated = data?.films.find((film) => film.id === target)?.languages[0] ?? null;
  const originalLanguage = language || (stated && data?.languages.includes(stated) ? stated : "en");
  const merged = job?.kind === "merge" && job.state === "done";
  const seconds = Number(shift.replace(",", "."));
  const shiftValid = Number.isFinite(seconds) && Math.abs(seconds) <= 30;

  const option = (film: MergeFilm) => {
    const spoken = film.languages.map((code) => (code ? languageLabel(code) : "dili bilinmiyor")).join(" + ");
    return (
      <option key={film.id} value={film.id}>
        {[film.title, film.year, spoken, `${film.minutes} dk`].filter(Boolean).join(" · ")}
      </option>
    );
  };
  const fileOf = (id: string) => data?.films.find((film) => film.id === id)?.file;

  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Dublaj Birleştir</h2>
      <p className="mt-1 text-xs text-muted">
        Aynı filmin dublajlı ve orijinal dosyası varsa, Türkçe ses orijinal filme ikinci ses olarak eklenir. Görüntü değişmez.
      </p>
      {error && <ErrorNotice message={error} onRetry={reload} />}
      {!data && loading && <Loading />}

      {data?.reviews.map((review) => (
        <div key={review.id} className="mt-4 rounded-2xl border border-bronze/40 p-4">
          <p className="text-sm font-semibold break-words">{review.title} birleştirildi</p>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            Filmi aç, ses menüsünden Türkçeyi seç; başından, ortasından ve sonundan biraz izle. Ses oturuyorsa onayla.
          </p>
          <Link href={`/item/${review.targetId}`} className="inline-flex min-h-11 items-center text-sm font-medium text-accent-soft">
            Filmi aç
          </Link>
          {confirming === review.id ? (
            <div className="space-y-3">
              <p className="text-sm break-words">
                Orijinalin yedeği ve <strong>{review.dubFile}</strong> kalıcı olarak silinecek. Birleşen film kalır.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <Button tone="bronze" busy={action.busy} onClick={() => void send({ action: "confirm", id: review.id })}>
                  Evet, sil
                </Button>
                <Button tone="ghost" onClick={() => setConfirming(null)}>Vazgeç</Button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Button disabled={running} onClick={() => setConfirming(review.id)}>Onayla</Button>
              <Button tone="ghost" busy={action.busy} disabled={running} onClick={() => void send({ action: "undo", id: review.id })}>
                Geri al
              </Button>
            </div>
          )}
        </div>
      ))}

      {data && (
        <div className="mt-4 space-y-4">
          {(
            [
              ["Orijinal film (görüntüsü kalır)", target, setTargetId, dub],
              ["Dublajlı film (sesi alınır)", dub, setDubId, target],
            ] as const
          ).map(([label, value, change, other]) => (
            <label key={label} className="block text-sm font-medium text-muted">
              {label}
              <select value={value} disabled={running} onChange={(event) => change(event.target.value)} className={SELECT}>
                <option value="">Seç…</option>
                {data.films.filter((film) => film.id !== other).map(option)}
              </select>
              {value && <span className="mt-1 block text-xs font-normal break-all">{fileOf(value)}</span>}
            </label>
          ))}

          {running && job && (
            <div role="status" className="space-y-2 text-sm text-muted">
              <p>{job.step}…{job.progress !== null && ` %${job.progress}`}</p>
              <div className="h-2 overflow-hidden rounded-full bg-elevated">
                <div
                  className={`h-full rounded-full bg-accent transition-[width] ${job.progress === null ? "w-1/3 animate-pulse" : ""}`}
                  style={job.progress === null ? undefined : { width: `${job.progress}%` }}
                />
              </div>
              <button type="button" onClick={() => void send({ action: "cancel" })} className="min-h-11 font-medium text-accent-soft">
                İptal et
              </button>
            </div>
          )}

          {action.error && <Alert>{action.error}</Alert>}
          {forThisPair && job.state === "failed" && !action.error && <Alert>{job.error}</Alert>}

          {!running && result && !merged && (
            <div role="status" className="rounded-xl bg-elevated p-4 text-sm">
              {result.verdict === "match" ? (
                <>
                  <p className="font-semibold">Sesler uyuşuyor</p>
                  <p className="mt-1 text-xs text-muted">
                    {Math.abs(result.offset) < 0.02
                      ? "Kayma yok."
                      : `Dublaj ${Math.abs(result.offset).toFixed(2)} saniye ${result.offset > 0 ? "geç" : "erken"} başlıyor, düzeltilecek.`}
                    {result.speed !== 1 && " Hız farkı da düzeltilecek."}
                  </p>
                </>
              ) : result.verdict === "different" ? (
                <>
                  <p className="font-semibold">Bu iki dosya birleştirilemez</p>
                  <p className="mt-1 text-xs text-muted">
                    Kurguları farklı: bir yerinde sahne eksik ya da fazla, ses oradan sonra kayar. Başka bir sürüm gerekiyor.
                  </p>
                </>
              ) : (
                <>
                  <p className="font-semibold">Sesler eşleştirilemedi</p>
                  <p className="mt-1 text-xs text-muted">
                    Büyük olasılıkla aynı film ya da aynı sürüm değil. Eminsen birleştirip dinleyebilirsin; otomatik düzeltme yapılmaz.
                  </p>
                </>
              )}
            </div>
          )}

          {!running && result && !merged && result.verdict !== "different" && (
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-sm font-medium text-muted">
                Orijinal sesin dili
                <select value={originalLanguage} onChange={(event) => setLanguage(event.target.value)} className={SELECT}>
                  {data.languages.filter((code) => code !== "tr").map((code) => (
                    <option key={code} value={code}>{languageLabel(code)}</option>
                  ))}
                </select>
              </label>
              <label className="block text-sm font-medium text-muted">
                Dublajı geciktir (sn)
                <input value={shift} onChange={(event) => setShift(event.target.value)} inputMode="text" className={SELECT} />
              </label>
              <p className="col-span-2 text-xs text-muted">
                Gecikmeyi 0 bırak; yalnızca sonuçta ses kayıyorsa değiştir. Türkçe ses erken geliyorsa artı, geç geliyorsa eksi yaz.
              </p>
            </div>
          )}

          {!running &&
            (result && !merged && result.verdict !== "different" ? (
              <Button
                full
                busy={action.busy}
                disabled={!shiftValid}
                onClick={() => void send({ action: "merge", targetId: target, dubId: dub, originalLanguage, shift: seconds })}
              >
                Birleştir
              </Button>
            ) : (
              <Button full busy={action.busy} disabled={!target || !dub} onClick={() => void send({ action: "compare", targetId: target, dubId: dub })}>
                Karşılaştır
              </Button>
            ))}
        </div>
      )}
    </section>
  );
}

function AddLibraryForm({ onAdded }: { onAdded: () => void }) {
  const [name, setName] = useState("");
  const [type, setType] = useState<(typeof LIBRARY_TYPES)[number]["key"]>("movies");
  const [paths, setPaths] = useState("");
  const action = useAction();
  const list = paths
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await action.run(() => api("/api/admin/libraries", "POST", { name: name.trim(), type, paths: list }));
    if (!ok) return;
    setName("");
    setPaths("");
    onAdded();
  };

  return (
    <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-5">
      <h2 className="flex items-center gap-2 font-semibold">
        <FolderPlus className="size-4 text-bronze" />
        Kütüphane Ekle
      </h2>
      <Field label="Ad" value={name} onChange={(e) => setName(e.target.value)} required />
      <Pills label="Tür" value={type} onChange={setType} options={LIBRARY_TYPES} />
      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-muted">Klasör Yolları (her satıra bir tane)</span>
        <textarea
          value={paths}
          onChange={(e) => setPaths(e.target.value)}
          rows={3}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="/media/Movies"
          required
          className={`${INPUT} font-mono`}
        />
      </label>
      {action.error && <Alert>{action.error}</Alert>}
      <Button full type="submit" busy={action.busy} disabled={!name.trim() || list.length === 0}>
        Kütüphaneyi Ekle
      </Button>
    </form>
  );
}

function DeleteLibrarySheet({ library, onClose, onDone }: SheetProps & { library: AdminLibrary }) {
  const action = useAction();
  const remove = async () => {
    const ok = await action.run(() => api(`/api/admin/libraries/${encodeURIComponent(library.id)}`, "DELETE"));
    if (ok) onDone();
  };
  return (
    <Sheet title="Kütüphaneyi sil" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm">
          <strong>{library.name}</strong> NodePlay&apos;den kaldırılacak. Diskteki dosyaların silinmez.
        </p>
        {action.error && <Alert>{action.error}</Alert>}
        <Button full tone="bronze" busy={action.busy} onClick={() => void remove()}>
          Evet, kaldır
        </Button>
        <Button full tone="ghost" onClick={onClose}>
          Vazgeç
        </Button>
      </div>
    </Sheet>
  );
}

interface AdminMediaRequest {
  id: string;
  mediaType: "movie" | "tv";
  title: string;
  year: number | null;
  status: "pending" | "added" | "rejected";
  voteCount: number;
  requesters: string[];
  updatedAt: string;
}

interface OnlineMediaItem {
  id: string;
  title: string;
  year: number | null;
  sourceKind: "youtube" | "archive";
  sourceUrl: string;
  externalId: string;
  createdAt: string;
}

function RequestsAndOnlineTab() {
  const requests = useAsync(
    "admin-requests",
    async () => ((await api("/api/admin/requests")) as { requests: AdminMediaRequest[] }).requests,
  );
  const online = useAsync(
    "admin-online",
    async () => ((await api("/api/admin/online")) as { items: OnlineMediaItem[] }).items,
  );
  const [prefill, setPrefill] = useState<{ requestId: string; title: string; year: string } | null>(null);
  const action = useAction();

  const setStatus = async (id: string, status: "pending" | "added" | "rejected") => {
    const ok = await action.run(() => api(`/api/admin/requests/${encodeURIComponent(id)}`, "PATCH", { status }));
    if (ok) requests.reload();
  };

  const removeRequest = async (id: string) => {
    const ok = await action.run(() => api(`/api/admin/requests/${encodeURIComponent(id)}`, "DELETE"));
    if (ok) requests.reload();
  };

  const removeOnline = async (id: string) => {
    const ok = await action.run(() => api(`/api/admin/online/${encodeURIComponent(id)}`, "DELETE"));
    if (ok) online.reload();
  };

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <section className="space-y-4 rounded-2xl border border-line bg-surface p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-semibold">Üye İstekleri</h2>
          <button type="button" onClick={requests.reload} className="py-2 text-sm font-medium text-accent-soft">
            Yenile
          </button>
        </div>
        {requests.error && <ErrorNotice message={requests.error} onRetry={requests.reload} />}
        {action.error && <Alert>{action.error}</Alert>}
        {!requests.data && requests.loading && <Loading />}
        {requests.data?.length === 0 && <Empty>Henüz üye isteği yok.</Empty>}
        <ul className="divide-y divide-line">
          {requests.data?.map((req) => (
            <li key={req.id} className="space-y-2 py-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">
                    {req.title}
                    {req.year ? <span className="ml-1.5 font-normal text-muted">({req.year})</span> : null}
                  </p>
                  <p className="text-xs text-muted">
                    {req.mediaType === "tv" ? "Dizi" : "Film"} · {req.voteCount} istek
                    {req.requesters.length > 0 ? ` (${req.requesters.join(", ")})` : ""}
                  </p>
                </div>
                <Badge tone={req.status === "added" ? "blue" : req.status === "pending" ? "bronze" : "muted"}>
                  {req.status === "added" ? "Eklendi" : req.status === "pending" ? "Bekliyor" : "Reddedildi"}
                </Badge>
              </div>
              <div className="flex flex-wrap gap-2">
                {req.status !== "added" && (
                  <button
                    type="button"
                    disabled={action.busy}
                    onClick={() => void setStatus(req.id, "added")}
                    className="rounded-full border border-accent/40 px-3 py-1.5 text-xs font-semibold text-accent-soft hover:bg-accent/10"
                  >
                    Eklendi
                  </button>
                )}
                {req.status === "pending" && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setPrefill({ requestId: req.id, title: req.title, year: req.year ? String(req.year) : "" })
                      }
                      className="rounded-full border border-line-strong px-3 py-1.5 text-xs font-semibold hover:bg-elevated"
                    >
                      Bağlantıyla Ekle
                    </button>
                    <button
                      type="button"
                      disabled={action.busy}
                      onClick={() => void setStatus(req.id, "rejected")}
                      className="rounded-full border border-line-strong px-3 py-1.5 text-xs font-semibold text-muted hover:text-cream"
                    >
                      Reddet
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => void removeRequest(req.id)}
                  className="rounded-full border border-line px-3 py-1.5 text-xs text-muted hover:text-bronze"
                >
                  Sil
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <div className="space-y-4">
        <AddOnlineMovieForm
          key={prefill?.requestId ?? "blank"}
          prefill={prefill}
          onClearPrefill={() => setPrefill(null)}
          onAdded={() => {
            setPrefill(null);
            online.reload();
            requests.reload();
          }}
        />

        <section className="space-y-3 rounded-2xl border border-line bg-surface p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 font-semibold">
              <Globe className="size-4 text-bronze" />
              Çevrimiçi Filmler
            </h2>
            <button type="button" onClick={online.reload} className="py-2 text-sm font-medium text-accent-soft">
              Yenile
            </button>
          </div>
          {online.error && <ErrorNotice message={online.error} onRetry={online.reload} />}
          {!online.data && online.loading && <Loading />}
          {online.data?.length === 0 && <Empty>Bağlantıyla eklenmiş film yok.</Empty>}
          <ul className="divide-y divide-line">
            {online.data?.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <Link href={`/item/${item.id}`} className="block truncate text-sm font-semibold hover:text-accent-soft">
                    {item.title}
                    {item.year ? <span className="ml-1.5 font-normal text-muted">({item.year})</span> : null}
                  </Link>
                  <p className="text-xs text-muted">
                    {item.sourceKind === "youtube" ? "YouTube" : "Internet Archive"} · Çevrimiçi
                  </p>
                </div>
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => void removeOnline(item.id)}
                  className="min-h-10 shrink-0 rounded-full border border-line-strong px-3.5 text-xs font-semibold text-muted hover:text-bronze"
                >
                  Kaldır
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

function AddOnlineMovieForm({
  prefill,
  onClearPrefill,
  onAdded,
}: {
  prefill: { requestId: string; title: string; year: string } | null;
  onClearPrefill: () => void;
  onAdded: () => void;
}) {
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState(prefill?.title ?? "");
  const [year, setYear] = useState(prefill?.year ?? "");
  const [saved, setSaved] = useState("");
  const action = useAction();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaved("");
    const ok = await action.run(() =>
      api("/api/admin/online", "POST", {
        url: url.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(year.trim() ? { year: Number(year.trim()) } : {}),
        ...(prefill?.requestId ? { requestId: prefill.requestId } : {}),
      }),
    );
    if (!ok) return;
    setUrl("");
    setTitle("");
    setYear("");
    setSaved("Film kütüphaneye “Çevrimiçi” etiketiyle eklendi.");
    onAdded();
  };

  return (
    <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold">
          <Link2 className="size-4 text-bronze" />
          Bağlantıyla Film Ekle
        </h2>
        {prefill && (
          <button type="button" onClick={onClearPrefill} className="text-xs text-muted hover:text-cream">
            İstek bağını temizle
          </button>
        )}
      </div>
      <p className="text-xs leading-relaxed text-muted">
        Yalnızca yasal <strong>YouTube</strong> veya <strong>Internet Archive</strong> (`archive.org/details/...`)
        bağlantıları kabul edilir. Eklenen filmler kütüphanede “Çevrimiçi” rozetiyle görünür.
      </p>
      <Field
        label="YouTube veya Internet Archive bağlantısı"
        type="url"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://archive.org/details/... veya https://youtu.be/..."
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        required
      />
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2">
          <Field
            label="Film adı (isteğe bağlı)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Boş bırakırsan otomatik alınır"
          />
        </div>
        <Field
          label="Yıl"
          inputMode="numeric"
          value={year}
          onChange={(e) => setYear(e.target.value)}
          placeholder="2024"
        />
      </div>
      {action.error && <Alert>{action.error}</Alert>}
      <Button full type="submit" busy={action.busy} disabled={!url.trim()}>
        Kütüphaneye Ekle
      </Button>
      <p role="status" className="text-sm text-accent-soft">
        {saved}
      </p>
    </form>
  );
}

interface ServerSettings {
  serverName: string;
  hasTmdbApiKey: boolean;
}

const loadSettings = async () => (await api("/api/admin/settings")) as ServerSettings;

function SettingsTab() {
  const settings = useAsync("admin-settings", loadSettings);
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      {settings.data ? (
        <SettingsForm initial={settings.data} onChanged={settings.reload} />
      ) : settings.error ? (
        <ErrorNotice message={settings.error} onRetry={settings.reload} />
      ) : (
        <Loading />
      )}
      <MailSettings />
      <OpenSubtitlesSettings />
      <Sessions />
      <AuditLogs />
    </div>
  );
}

function SettingsForm({ initial, onChanged }: { initial: ServerSettings; onChanged: () => void }) {
  const [serverName, setServerName] = useState(initial.serverName);
  const [tmdbKey, setTmdbKey] = useState("");
  const [saved, setSaved] = useState(false);
  const action = useAction();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const ok = await action.run(() =>
      api("/api/admin/settings", "PUT", {
        serverName: serverName.trim(),
        ...(tmdbKey.trim() ? { tmdbApiKey: tmdbKey.trim() } : {}),
      }),
    );
    if (ok) {
      setTmdbKey("");
      setSaved(true);
      onChanged();
    }
  };

  const clearTmdb = async () => {
    setSaved(false);
    const ok = await action.run(() => api("/api/admin/settings", "PUT", { clearTmdbApiKey: true }));
    if (ok) {
      setTmdbKey("");
      setSaved(true);
      onChanged();
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Sunucu Ayarları</h2>
      <Field label="Sunucu Adı" value={serverName} onChange={(e) => setServerName(e.target.value)} required />
      <Field
        label="TMDB API Anahtarı (isteğe bağlı)"
        type="password"
        value={tmdbKey}
        onChange={(e) => setTmdbKey(e.target.value)}
        placeholder={initial.hasTmdbApiKey ? "Kayıtlı (değiştirmek için yaz)" : "Afiş, bilgi ve platformlar için"}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
      <p className="text-xs text-muted">
        Anahtar şifreli saklanır ve geri okunmaz. Girersen afişler ve aramadaki “Nerede izlenir?” platformları otomatik gelir.
      </p>
      {action.error && <Alert>{action.error}</Alert>}
      <Button full type="submit" busy={action.busy} disabled={!serverName.trim()}>
        Kaydet
      </Button>
      {initial.hasTmdbApiKey && (
        <Button full tone="ghost" busy={action.busy} onClick={() => void clearTmdb()}>
          TMDB Anahtarını Kaldır
        </Button>
      )}
      <p role="status" className="text-sm text-accent-soft">
        {saved ? "Ayarlar kaydedildi." : ""}
      </p>
    </form>
  );
}

interface OpenSubtitlesState {
  username: string;
  hasApiKey: boolean;
  hasPassword: boolean;
}

const OPENSUBTITLES_URL = "/api/admin/settings/opensubtitles";
const loadOpenSubtitles = async () => (await api(OPENSUBTITLES_URL)) as OpenSubtitlesState;

function OpenSubtitlesSettings() {
  const { data, error, reload } = useAsync("admin-opensubtitles", loadOpenSubtitles);
  if (data) return <OpenSubtitlesForm key={data.username} initial={data} onChanged={reload} />;
  return error ? <ErrorNotice message={error} onRetry={reload} /> : <Loading />;
}

function OpenSubtitlesForm({ initial, onChanged }: { initial: OpenSubtitlesState; onChanged: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [username, setUsername] = useState(initial.username);
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const action = useAction();
  const complete = (apiKey.trim() || initial.hasApiKey) && username.trim() && (password || initial.hasPassword);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setResult(null);
    const ok = await action.run(async () => {
      const { dailyLimit } = (await api(OPENSUBTITLES_URL, "PUT", {
        username,
        ...(apiKey.trim() ? { apiKey } : {}),
        ...(password ? { password } : {}),
      })) as { dailyLimit: number | null };
      setResult(`Bağlantı çalışıyor.${dailyLimit ? ` Günlük indirme hakkı: ${dailyLimit}.` : ""}`);
    });
    if (ok) {
      setApiKey("");
      setPassword("");
    }
    onChanged();
  };

  const plain = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;
  return (
    <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Altyazı Arama (OpenSubtitles)</h2>
      <p className="text-xs text-muted">
        opensubtitles.com üzerinde ücretsiz hesap aç, profilindeki “API Consumers” bölümünden bir anahtar oluştur. Oynatıcıdaki
        “Altyazı bul” bu hesabı kullanır.
      </p>
      <Field
        label="API anahtarı"
        type="password"
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        placeholder={initial.hasApiKey ? "Kayıtlı (değiştirmek için yaz)" : ""}
        autoComplete="off"
        {...plain}
      />
      <Field
        label="Kullanıcı adı (e-posta değil)"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        autoComplete="off"
        {...plain}
      />
      <Field
        label="Parola"
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder={initial.hasPassword ? "Kayıtlı (değiştirmek için yaz)" : ""}
        autoComplete="new-password"
        {...plain}
      />
      {action.error && <Alert>{action.error}</Alert>}
      <Button full type="submit" busy={action.busy} disabled={!complete}>
        Kaydet ve Dene
      </Button>
      <p role="status" className="text-sm text-accent-soft">
        {result ?? ""}
      </p>
    </form>
  );
}

interface MailState {
  host: string;
  port: string;
  username: string;
  from: string;
  hasPassword: boolean;
  open: boolean;
}

function MailSettings() {
  const { data, error, reload } = useAsync("admin-mail", async () => (await api("/api/admin/settings/mail")) as MailState);
  if (data) return <MailForm initial={data} onChanged={reload} />;
  return error ? <ErrorNotice message={error} onRetry={reload} /> : <Loading />;
}

function MailForm({ initial, onChanged }: { initial: MailState; onChanged: () => void }) {
  const [form, setForm] = useState({ host: initial.host, port: initial.port, username: initial.username, from: initial.from });
  const [password, setPassword] = useState("");
  const [testTo, setTestTo] = useState("");
  const [open, setOpen] = useState(initial.open);
  const [result, setResult] = useState("");
  const action = useAction();
  const plain = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false, autoComplete: "off" } as const;
  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }),
    required: true,
    ...plain,
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setResult("");
    const ok = await action.run(() =>
      api("/api/admin/settings/mail", "PUT", {
        ...form,
        open,
        ...(password.trim() ? { password } : {}),
        ...(testTo.trim() ? { testTo } : {}),
      }),
    );
    if (ok) {
      setPassword("");
      setResult(testTo.trim() ? "Kaydedildi, deneme maili gönderildi. Gelen kutuna bak." : "Kaydedildi.");
    }
    onChanged();
  };

  return (
    <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Üye Olma ve Mail</h2>
      <p className="text-xs text-muted">
        {initial.hasPassword
          ? "Mail anahtarı kayıtlı."
          : "Giriş ekranındaki “Üye ol” bağlantısı, mail anahtarı kaydedilince görünür."}
      </p>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} className="size-4 accent-accent" />
        Yeni üyelik isteklerini kabul et
      </label>
      <Field
        label="Mail servisi API anahtarı"
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder={initial.hasPassword ? "Kayıtlı (değiştirmek için yaz)" : ""}
        {...plain}
      />
      <Field label="Gönderen adresi" type="email" {...field("from")} />
      <details>
        <summary className="cursor-pointer py-2 text-sm font-medium text-accent-soft">Sunucu ayarları</summary>
        <div className="space-y-4 pt-2">
          <Field label="SMTP sunucusu" {...field("host")} />
          <Field label="Port" inputMode="numeric" {...field("port")} />
          <Field label="SMTP kullanıcı adı" {...field("username")} />
        </div>
      </details>
      <Field
        label="Deneme maili gönderilecek adres (isteğe bağlı)"
        type="email"
        value={testTo}
        onChange={(e) => setTestTo(e.target.value)}
        {...plain}
      />
      {action.error && <Alert>{action.error}</Alert>}
      <Button full type="submit" busy={action.busy}>
        Kaydet
      </Button>
      <p role="status" className="text-sm text-accent-soft">{result}</p>
    </form>
  );
}

interface AuditLogItem {
  id: number;
  createdAt: string;
  actorUsername: string | null;
  action: string;
  targetLabel: string | null;
  ip: string | null;
  details: string | null;
}

const AUDIT_LABELS: Record<string, string> = {
  "login.failed": "Hatalı giriş",
  "login.admin_success": "Yönetici girişi",
  "admin.stepup_failed": "Hatalı yönetici onayı",
  "user.created": "Üye oluşturuldu",
  "user.updated": "Üye güncellendi",
  "user.password_changed": "Üye şifresi değişti",
  "user.password_reset": "Şifre sıfırlandı",
  "user.role_changed": "Üye rolü değişti",
  "user.deleted": "Üye silindi",
  "session.revoked": "Oturum kapatıldı",
  "settings.updated": "Sunucu ayarları değişti",
  "settings.mail_updated": "Mail ayarları değişti",
  "settings.opensubtitles_updated": "OpenSubtitles ayarları değişti",
  "library.created": "Kütüphane eklendi",
  "library.deleted": "Kütüphane silindi",
  "online_media.created": "Çevrimiçi film eklendi",
  "online_media.deleted": "Çevrimiçi film silindi",
  "request.updated": "Film isteği güncellendi",
  "request.deleted": "Film isteği silindi",
};

function AuditLogs() {
  const logs = useAsync(
    "admin-audit",
    async () => ((await api("/api/admin/audit?limit=40")) as { logs: AuditLogItem[] }).logs,
  );

  return (
    <section className="rounded-2xl border border-line bg-surface p-5 lg:col-span-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 font-semibold">
          <ShieldCheck className="size-4 text-bronze" />
          Güvenlik ve İşlem Kayıtları
        </h2>
        <button type="button" onClick={logs.reload} className="py-2 text-sm font-medium text-accent-soft">
          Yenile
        </button>
      </div>
      {logs.error && <ErrorNotice message={logs.error} onRetry={logs.reload} />}
      {!logs.data && logs.loading && <Loading />}
      {logs.data?.length === 0 && <p className="mt-3 text-sm text-muted">Henüz kayıt yok.</p>}
      <ul className="mt-2 max-h-80 divide-y divide-line overflow-y-auto">
        {logs.data?.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2.5 text-xs">
            <div className="min-w-0">
              <span className="font-semibold text-cream">{AUDIT_LABELS[entry.action] ?? entry.action}</span>
              {entry.actorUsername && <span className="text-muted"> · {entry.actorUsername}</span>}
              {entry.targetLabel && <span className="text-accent-soft"> → {entry.targetLabel}</span>}
              {entry.details && <span className="text-muted"> ({entry.details})</span>}
            </div>
            <span className="shrink-0 text-muted tabular-nums">
              {entry.ip ? `${entry.ip} · ` : ""}
              {new Date(entry.createdAt).toLocaleString("tr-TR")}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface AdminSession {
  id: string;
  username: string;
  deviceName: string | null;
  lastSeenAt: string;
  current: boolean;
}

function Sessions() {
  const sessions = useAsync(
    "admin-sessions",
    async () => ((await api("/api/admin/sessions")) as { sessions: AdminSession[] }).sessions,
  );
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const action = useAction();

  const revoke = async (id: string) => {
    const ok = await action.run(() => api(`/api/admin/sessions?id=${encodeURIComponent(id)}`, "DELETE"));
    setConfirmId(null);
    if (ok) sessions.reload();
  };

  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 font-semibold">
          <MonitorSmartphone className="size-4 text-bronze" />
          Aktif Oturumlar
        </h2>
        <button type="button" onClick={sessions.reload} className="py-2 text-sm font-medium text-accent-soft">
          Yenile
        </button>
      </div>
      {sessions.error && <ErrorNotice message={sessions.error} onRetry={sessions.reload} />}
      {action.error && <Alert className="mt-3">{action.error}</Alert>}
      {!sessions.data && sessions.loading && <Loading />}
      {sessions.data?.length === 0 && <p className="mt-3 text-sm text-muted">Aktif oturum yok.</p>}
      <ul className="mt-2 divide-y divide-line">
        {sessions.data?.map((session) => {
          return (
            <li key={session.id} className="flex items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{session.username}</p>
                <p className="truncate text-sm text-muted">{session.deviceName || "Bilinmeyen cihaz"}</p>
                <p className="text-xs text-muted">
                  Son görülme: {new Date(session.lastSeenAt).toLocaleString("tr-TR")}
                </p>
              </div>
              {session.current ? (
                <Badge tone="blue">Bu cihaz</Badge>
              ) : (
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => (confirmId === session.id ? void revoke(session.id) : setConfirmId(session.id))}
                  onBlur={() => setConfirmId(null)}
                  className={`min-h-11 shrink-0 rounded-full border px-4 text-xs font-semibold disabled:opacity-50 ${
                    confirmId === session.id ? "border-bronze bg-bronze text-ink" : "border-line-strong"
                  }`}
                >
                  {confirmId === session.id ? "Emin misin?" : "Oturumu Kapat"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const INPUT =
  "w-full rounded-xl border border-line bg-ink px-4 py-3 outline-none transition-colors placeholder:text-muted/60 focus:border-accent";

function Field({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-muted">{label}</span>
      <input {...props} className={INPUT} />
    </label>
  );
}

function Pills<K extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: K;
  onChange: (value: K) => void;
  options: ReadonlyArray<{ key: K; label: string }>;
}) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium text-muted">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <button
            key={option.key}
            type="button"
            aria-pressed={value === option.key}
            onClick={() => onChange(option.key)}
            className="min-h-11 rounded-full border border-line-strong px-4 text-sm font-medium text-muted aria-pressed:border-accent aria-pressed:bg-accent/15 aria-pressed:text-cream"
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

const BUTTON_TONES = {
  cream: "bg-cream text-ink shadow-lg shadow-black/40 md:shadow-none",
  bronze: "bg-bronze text-ink",
  ghost: "border border-line-strong text-cream",
};

function Button({
  children,
  onClick,
  type = "button",
  tone = "cream",
  full = false,
  busy = false,
  disabled = false,
}: {
  children: ReactNode;
  onClick?: () => void;
  type?: "button" | "submit";
  tone?: keyof typeof BUTTON_TONES;
  full?: boolean;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={busy || disabled}
      className={`flex min-h-12 items-center justify-center gap-2 rounded-full px-6 text-sm font-semibold disabled:opacity-50 ${BUTTON_TONES[tone]} ${full ? "w-full" : ""}`}
    >
      {busy && <LoaderCircle className="size-4 animate-spin" />}
      {children}
    </button>
  );
}

function Action({ icon, label, disabled, onClick }: { icon: ReactNode; label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-14 flex-col items-center justify-center gap-1 rounded-xl bg-elevated px-1 text-[11px] font-medium disabled:opacity-35 [&>svg]:size-4 [&>svg]:text-accent-soft"
    >
      {icon}
      {label}
    </button>
  );
}

function Badge({ tone, children }: { tone: "blue" | "bronze" | "muted"; children: ReactNode }) {
  const tones = {
    blue: "border-accent/40 text-accent-soft",
    bronze: "border-bronze/40 text-bronze",
    muted: "border-line-strong text-muted",
  };
  return <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-medium ${tones[tone]}`}>{children}</span>;
}

function Alert({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <p role="alert" className={`rounded-lg border border-bronze/30 px-3 py-2 text-sm text-bronze ${className}`}>
      {children}
    </p>
  );
}

function Loading() {
  return (
    <div role="status" aria-label="Yükleniyor" className="skeleton h-28 w-full rounded-2xl" />
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-2xl border border-dashed border-line-strong p-6 text-center text-sm text-muted">{children}</p>;
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="mx-auto mt-auto mb-0 max-h-[90dvh] w-full max-w-full overflow-y-auto rounded-t-3xl border border-line-strong bg-surface text-cream backdrop:bg-black/70 md:my-auto md:max-w-md md:rounded-3xl"
    >
      <div className="p-5 pb-[calc(var(--safe-bottom)+1.25rem)]">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="min-w-0 truncate text-lg font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Kapat" className="flex size-11 shrink-0 items-center justify-center rounded-full bg-elevated">
            <X className="size-4" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
