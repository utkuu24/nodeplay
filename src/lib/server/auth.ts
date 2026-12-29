import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { COOKIE_TOKEN } from "@/lib/auth/session";
import type { JfUser } from "@/lib/jellyfin/types";
import { recordAudit } from "@/lib/server/audit";
import { clientIp } from "@/lib/server/client-ip";
import {
  getDb,
  isUserExpired,
  toJfUser,
  type SessionRow,
  type UserRow,
} from "@/lib/server/db";
import {
  clearStepupFailures,
  loginClientKey,
  recordStepupFailure,
  stepupCooldownSeconds,
} from "@/lib/server/login-limit";

const SALT_BYTES = 16;
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 90;
export const SESSION_IDLE_TTL_MS = 1000 * 60 * 60 * 24 * 30;
export const SESSION_EPHEMERAL_TTL_MS = 1000 * 60 * 60 * 24;

export const DURATION_PRESETS = [
  "7d",
  "1m",
  "3m",
  "1y",
  "unlimited",
  "custom",
] as const;

export type DurationPreset = (typeof DURATION_PRESETS)[number];

export interface CreatedSession extends SessionRow {
  rawToken: string;
}

export interface TokenValidationResult {
  user: UserRow;
  session: SessionRow;
  expired?: boolean;
  disabled?: boolean;
}

export interface RequestTokenCandidate {
  token: string;
  source: "cookie";
}

export interface ResolvedRequestAuth {
  user: UserRow;
  jfUser: JfUser;
  session: SessionRow;
  token: string;
  source: "cookie";
}

export interface ResolvedRequestAuthDetailed extends ResolvedRequestAuth {
  expired?: boolean;
  disabled?: boolean;
}

export type AdminAuthGuardResult =
  | { ok: true; auth: ResolvedRequestAuth }
  | { ok: false; response: NextResponse };

export type StepUpResult =
  | { ok: true }
  | { ok: false; response: NextResponse };

interface SessionWithUserRow extends SessionRow {
  u_id: string;
  u_username: string;
  u_password_hash: string;
  u_role: UserRow["role"];
  u_is_disabled: number;
  u_expires_at: string | null;
  u_note: string | null;
  u_avatar_tag: string | null;
  u_language_mode: string | null;
  u_first_name: string | null;
  u_last_name: string | null;
  u_email: string | null;
  u_awaiting_approval: string | null;
  u_created_at: string;
  u_updated_at: string;
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES).toString("hex");
  const derived = crypto
    .scryptSync(password, salt, KEY_LENGTH, SCRYPT_OPTIONS)
    .toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const sepIndex = storedHash.indexOf(":");
  if (sepIndex <= 0) {
    return false;
  }

  const salt = storedHash.slice(0, sepIndex);
  const expectedHex = storedHash.slice(sepIndex + 1);
  if (
    !salt ||
    !expectedHex ||
    expectedHex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(expectedHex)
  ) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (expectedBuf.length === 0) {
    return false;
  }

  const actualBuf = crypto.scryptSync(
    password,
    salt,
    expectedBuf.length,
    SCRYPT_OPTIONS
  );
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function dummyPasswordCheck(password: string): void {
  crypto.scryptSync(
    password,
    "00000000000000000000000000000000",
    KEY_LENGTH,
    SCRYPT_OPTIONS
  );
}

export function createSession(
  userId: string,
  deviceId: string,
  deviceName?: string | null,
  options: { remember?: boolean } = {}
): CreatedSession {
  const db = getDb();
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashSessionToken(rawToken);
  const id = crypto.randomUUID();
  const now = new Date();
  const createdAt = now.toISOString();
  const ttlMs = options.remember === false ? SESSION_EPHEMERAL_TTL_MS : SESSION_TTL_MS;
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const cleanDeviceId = deviceId.trim() || "nodeplay-web";
  const cleanDeviceName =
    typeof deviceName === "string" && deviceName.trim().length > 0
      ? deviceName.trim().slice(0, 120)
      : null;

  db.prepare(
    `INSERT INTO sessions (token, id, token_hash, user_id, device_id, device_name, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    tokenHash,
    id,
    tokenHash,
    userId,
    cleanDeviceId,
    cleanDeviceName,
    createdAt,
    expiresAt,
    createdAt
  );

  return {
    id,
    token: tokenHash,
    token_hash: tokenHash,
    rawToken,
    user_id: userId,
    device_id: cleanDeviceId,
    device_name: cleanDeviceName,
    created_at: createdAt,
    expires_at: expiresAt,
    last_seen_at: createdAt,
  };
}

export function validateToken(rawToken: string): TokenValidationResult | null {
  const cleanToken = rawToken.trim();
  if (!cleanToken) {
    return null;
  }

  const tokenHash = hashSessionToken(cleanToken);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
         s.id,
         s.token,
         s.token_hash,
         s.user_id,
         s.device_id,
         s.device_name,
         s.created_at,
         s.expires_at,
         s.last_seen_at,
         u.id AS u_id,
         u.username AS u_username,
         u.password_hash AS u_password_hash,
         u.role AS u_role,
         u.is_disabled AS u_is_disabled,
         u.expires_at AS u_expires_at,
         u.note AS u_note,
         u.avatar_tag AS u_avatar_tag,
         u.language_mode AS u_language_mode,
         u.first_name AS u_first_name,
         u.last_name AS u_last_name,
         u.email AS u_email,
         u.awaiting_approval AS u_awaiting_approval,
         u.created_at AS u_created_at,
         u.updated_at AS u_updated_at
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?
       LIMIT 1`
    )
    .get(tokenHash) as unknown as SessionWithUserRow | undefined;

  if (!row) {
    return null;
  }

  const nowMs = Date.now();
  const sessionExpiresMs = Date.parse(row.expires_at);
  const createdMs = Date.parse(row.created_at);
  const lastSeenMs = Date.parse(row.last_seen_at);

  const pastAbsolute =
    (!Number.isNaN(sessionExpiresMs) && sessionExpiresMs <= nowMs) ||
    (!Number.isNaN(createdMs) && createdMs + SESSION_TTL_MS <= nowMs);
  const pastIdle =
    !Number.isNaN(lastSeenMs) && lastSeenMs + SESSION_IDLE_TTL_MS <= nowMs;

  if (pastAbsolute || pastIdle) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }

  const user: UserRow = {
    id: row.u_id,
    username: row.u_username,
    password_hash: row.u_password_hash,
    role: row.u_role,
    is_disabled: row.u_is_disabled,
    expires_at: row.u_expires_at,
    note: row.u_note,
    avatar_tag: row.u_avatar_tag,
    language_mode: row.u_language_mode,
    first_name: row.u_first_name,
    last_name: row.u_last_name,
    email: row.u_email,
    awaiting_approval: row.u_awaiting_approval,
    created_at: row.u_created_at,
    updated_at: row.u_updated_at,
  };

  const session: SessionRow = {
    id: row.id,
    token: row.token,
    token_hash: row.token_hash,
    user_id: row.user_id,
    device_id: row.device_id,
    device_name: row.device_name,
    created_at: row.created_at,
    expires_at: row.expires_at,
    last_seen_at: row.last_seen_at,
  };

  const disabled = Boolean(user.is_disabled);
  const expired = isUserExpired(user);

  if (disabled || expired) {
    return {
      user,
      session,
      ...(disabled ? { disabled: true } : {}),
      ...(expired ? { expired: true } : {}),
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(
    nowIso,
    tokenHash
  );

  return {
    user,
    session: {
      ...session,
      last_seen_at: nowIso,
    },
  };
}

export function revokeSession(rawToken: string): boolean {
  const cleanToken = rawToken.trim();
  if (!cleanToken) {
    return false;
  }
  const db = getDb();
  const result = db
    .prepare("DELETE FROM sessions WHERE token_hash = ?")
    .run(hashSessionToken(cleanToken));
  return Number(result.changes) > 0;
}

export function revokeSessionById(sessionId: string): { revoked: boolean; username?: string; userId?: string } {
  const cleanId = sessionId.trim();
  if (!cleanId) {
    return { revoked: false };
  }
  const db = getDb();
  const row = db
    .prepare(
      `SELECT s.user_id, u.username
       FROM sessions s
       LEFT JOIN users u ON u.id = s.user_id
       WHERE s.id = ? LIMIT 1`
    )
    .get(cleanId) as unknown as { user_id: string; username: string | null } | undefined;
  const result = db.prepare("DELETE FROM sessions WHERE id = ?").run(cleanId);
  return {
    revoked: Number(result.changes) > 0,
    username: row?.username ?? undefined,
    userId: row?.user_id,
  };
}

export function revokeUserSessions(
  userId: string,
  options: { exceptSessionId?: string } = {}
): number {
  const db = getDb();
  const result = options.exceptSessionId
    ? db
        .prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?")
        .run(userId, options.exceptSessionId)
    : db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  return Number(result.changes);
}

function readCookieFromHeader(
  cookieHeader: string | null,
  name: string
): string | null {
  if (!cookieHeader) {
    return null;
  }
  const entries = cookieHeader.split(";");
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0) continue;
    const rawKey = entry.slice(0, eqIndex).trim();
    if (rawKey !== name) continue;
    const rawVal = entry.slice(eqIndex + 1).trim();
    try {
      const decoded = decodeURIComponent(rawVal).trim();
      return decoded || null;
    } catch {
      return rawVal || null;
    }
  }
  return null;
}

export function extractRequestTokens(
  request: Request
): RequestTokenCandidate[] {
  const maybeNextRequest = request as Request & {
    cookies?: { get(name: string): { value: string } | undefined };
  };

  const cookieToken =
    maybeNextRequest.cookies?.get(COOKIE_TOKEN)?.value?.trim() ||
    readCookieFromHeader(request.headers.get("cookie"), COOKIE_TOKEN);

  if (!cookieToken) {
    return [];
  }

  return [{ token: cookieToken, source: "cookie" }];
}

const CONNECTION_WRITE_MS = 60_000;
const lastConnections = new Map<string, { key: string; at: number }>();

function rememberConnection(request: Request, userId: string): void {
  const ip = clientIp(request);
  if (!ip) return;
  const device = extractDeviceType(request);
  const key = `${ip} ${device}`;
  const now = Date.now();
  const last = lastConnections.get(userId);
  if (last?.key === key && now - last.at < CONNECTION_WRITE_MS) return;
  lastConnections.set(userId, { key, at: now });
  getDb()
    .prepare("UPDATE users SET last_ip = ?, last_device = ?, last_connected_at = ? WHERE id = ?")
    .run(ip, device, new Date(now).toISOString(), userId);
}

export function resolveRequestAuthDetailed(
  request: Request
): ResolvedRequestAuthDetailed | null {
  const candidates = extractRequestTokens(request);
  if (candidates.length === 0) {
    return null;
  }

  let rejectedCandidate: ResolvedRequestAuthDetailed | null = null;

  for (const candidate of candidates) {
    const result = validateToken(candidate.token);
    if (!result) {
      continue;
    }

    const detailed: ResolvedRequestAuthDetailed = {
      user: result.user,
      jfUser: toJfUser(result.user, result.session.last_seen_at),
      session: result.session,
      token: candidate.token,
      source: candidate.source,
      ...(result.disabled ? { disabled: true } : {}),
      ...(result.expired ? { expired: true } : {}),
    };

    if (!result.disabled && !result.expired) {
      rememberConnection(request, result.user.id);
      return detailed;
    }

    if (!rejectedCandidate) {
      rejectedCandidate = detailed;
    }
  }

  return rejectedCandidate;
}

export function resolveRequestAuth(
  request: Request
): ResolvedRequestAuth | null {
  const detailed = resolveRequestAuthDetailed(request);
  if (!detailed || detailed.disabled || detailed.expired) {
    return null;
  }
  return {
    user: detailed.user,
    jfUser: detailed.jfUser,
    session: detailed.session,
    token: detailed.token,
    source: detailed.source,
  };
}

export function requireAdmin(request: Request): AdminAuthGuardResult {
  const detailed = resolveRequestAuthDetailed(request);
  if (!detailed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Oturum açmanız gerekmektedir." },
        { status: 401, headers: NO_STORE_HEADERS }
      ),
    };
  }

  if (detailed.disabled) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Hesabınız askıya alınmıştır.", disabled: true },
        { status: 403, headers: NO_STORE_HEADERS }
      ),
    };
  }

  if (detailed.expired) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Üyelik süreniz dolmuştur.", expired: true },
        { status: 403, headers: NO_STORE_HEADERS }
      ),
    };
  }

  if (detailed.user.role !== "admin") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Bu işlem için yönetici yetkisi gereklidir." },
        { status: 403, headers: NO_STORE_HEADERS }
      ),
    };
  }

  return {
    ok: true,
    auth: {
      user: detailed.user,
      jfUser: detailed.jfUser,
      session: detailed.session,
      token: detailed.token,
      source: detailed.source,
    },
  };
}

export function verifyAdminStepUp(
  request: Request,
  adminUser: UserRow,
  adminPassword: unknown,
  actionName: string
): StepUpResult {
  const clientKey = loginClientKey(request);
  const wait = stepupCooldownSeconds(adminUser.id, clientKey);
  if (wait > 0) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: `Çok fazla hatalı doğrulama denemesi. ${Math.ceil(wait / 60)} dakika sonra tekrar dene.`,
        },
        {
          status: 429,
          headers: { ...NO_STORE_HEADERS, "Retry-After": String(wait) },
        }
      ),
    };
  }

  if (
    typeof adminPassword !== "string" ||
    adminPassword.length === 0 ||
    adminPassword.length > 256 ||
    !verifyPassword(adminPassword, adminUser.password_hash)
  ) {
    recordStepupFailure(adminUser.id, clientKey);
    recordAudit({
      request,
      actorId: adminUser.id,
      actorUsername: adminUser.username,
      action: "admin.stepup_failed",
      details: actionName,
    });
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Kendi yönetici şifren yanlış." },
        { status: 400, headers: NO_STORE_HEADERS }
      ),
    };
  }

  clearStepupFailures(adminUser.id);
  return { ok: true };
}

export function extractDeviceType(request: Request): string {
  return extractDeviceName(request).split(" · ")[0];
}

export function extractDeviceName(request: Request): string {
  const ua = request.headers.get("user-agent") || "";
  if (!ua) {
    return "Web Tarayıcı";
  }

  let os = "Bilinmeyen Cihaz";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "macOS";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
  else if (/Firefox/i.test(ua)) browser = "Firefox";
  else if (/CriOS|Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Safari/i.test(ua)) browser = "Safari";

  return browser ? `${os} · ${browser}` : os;
}

function addUtcMonths(base: Date, months: number): Date {
  const year = base.getUTCFullYear();
  const monthIndex = base.getUTCMonth() + months;
  const day = base.getUTCDate();
  const result = new Date(
    Date.UTC(
      year,
      monthIndex,
      1,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds()
    )
  );
  const maxDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)
  ).getUTCDate();
  result.setUTCDate(Math.min(day, maxDay));
  return result;
}

function parseCustomExpiry(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = DATE_ONLY_RE.test(trimmed)
    ? `${trimmed}T23:59:59.999Z`
    : trimmed;
  const timestamp = Date.parse(normalized);
  if (Number.isNaN(timestamp)) {
    return null;
  }
  return new Date(timestamp).toISOString();
}

export function computeExpiresAt(input: {
  durationPreset?: unknown;
  expiresAt?: unknown;
}):
  | { ok: true; provided: boolean; expiresAt: string | null }
  | { ok: false; error: string } {
  const hasPreset =
    input.durationPreset !== undefined && input.durationPreset !== null && input.durationPreset !== "";
  const hasExpiresAt = input.expiresAt !== undefined;

  if (!hasPreset && !hasExpiresAt) {
    return { ok: true, provided: false, expiresAt: null };
  }

  if (hasPreset) {
    if (
      typeof input.durationPreset !== "string" ||
      !(DURATION_PRESETS as readonly string[]).includes(input.durationPreset)
    ) {
      return {
        ok: false,
        error:
          "Geçersiz süre seçeneği. İzin verilenler: 7d, 1m, 3m, 1y, unlimited, custom.",
      };
    }

    const preset = input.durationPreset as DurationPreset;
    const now = new Date();

    switch (preset) {
      case "7d":
        return {
          ok: true,
          provided: true,
          expiresAt: new Date(
            now.getTime() + 7 * 24 * 60 * 60 * 1000
          ).toISOString(),
        };
      case "1m":
        return {
          ok: true,
          provided: true,
          expiresAt: addUtcMonths(now, 1).toISOString(),
        };
      case "3m":
        return {
          ok: true,
          provided: true,
          expiresAt: addUtcMonths(now, 3).toISOString(),
        };
      case "1y":
        return {
          ok: true,
          provided: true,
          expiresAt: addUtcMonths(now, 12).toISOString(),
        };
      case "unlimited":
        return { ok: true, provided: true, expiresAt: null };
      case "custom": {
        const parsed = parseCustomExpiry(input.expiresAt);
        if (!parsed) {
          return {
            ok: false,
            error:
              "Özel süre için geçerli bir bitiş tarihi (expiresAt) gereklidir.",
          };
        }
        return { ok: true, provided: true, expiresAt: parsed };
      }
    }
  }

  if (input.expiresAt === null || input.expiresAt === "") {
    return { ok: true, provided: true, expiresAt: null };
  }

  const parsed = parseCustomExpiry(input.expiresAt);
  if (!parsed) {
    return {
      ok: false,
      error: "Geçersiz bitiş tarihi (expiresAt) formatı.",
    };
  }
  return { ok: true, provided: true, expiresAt: parsed };
}
