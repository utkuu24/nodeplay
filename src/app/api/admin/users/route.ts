import crypto from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import {
  computeExpiresAt,
  hashPassword,
  requireAdmin,
  verifyAdminStepUp,
} from "@/lib/server/auth";
import {
  getDb,
  isUserExpired,
  type UserRole,
  type UserRow,
} from "@/lib/server/db";
import {
  MAX_AUTH_BODY_BYTES,
  readJsonBody,
  validatePasswordPolicy,
} from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

interface UserListRow extends UserRow {
  active_session_count: number;
  last_seen_at: string | null;
}

interface CreateUserBody {
  username?: unknown;
  password?: unknown;
  role?: unknown;
  durationPreset?: unknown;
  expiresAt?: unknown;
  note?: unknown;
  adminPassword?: unknown;
}

export interface AdminUserDto {
  id: string;
  username: string;
  role: UserRole;
  isAdmin: boolean;
  isDisabled: boolean;
  disabled: boolean;
  isExpired: boolean;
  isUnlimited: boolean;
  status: "active" | "expired" | "disabled";
  expiresAt: string | null;
  daysRemaining: number | null;
  note: string | null;
  avatarTag: string | null;
  fullName: string | null;
  email: string | null;
  awaitingApproval: boolean;
  activeSessionCount: number;
  activeSessions: number;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function toAdminUserDto(row: UserListRow): AdminUserDto {
  const isDisabled = Boolean(row.is_disabled);
  const isExpired = isUserExpired(row);
  const isUnlimited = row.expires_at === null;
  const status: AdminUserDto["status"] = isDisabled
    ? "disabled"
    : isExpired
      ? "expired"
      : "active";

  let daysRemaining: number | null = null;
  if (row.expires_at) {
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isNaN(expiresMs)) {
      const diffMs = expiresMs - Date.now();
      daysRemaining = diffMs <= 0 ? 0 : Math.ceil(diffMs / 86_400_000);
    }
  }

  const sessionCount = Number(row.active_session_count ?? 0);

  return {
    id: row.id,
    username: row.username,
    role: row.role,
    isAdmin: row.role === "admin",
    isDisabled,
    disabled: isDisabled,
    isExpired,
    isUnlimited,
    status,
    expiresAt: row.expires_at,
    daysRemaining,
    note: row.note,
    avatarTag: row.avatar_tag,
    fullName: [row.first_name, row.last_name].filter(Boolean).join(" ") || null,
    email: row.email,
    awaitingApproval: Boolean(row.awaiting_approval),
    activeSessionCount: sessionCount,
    activeSessions: sessionCount,
    lastSeenAt: row.last_seen_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const db = getDb();
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT
         u.*,
         COUNT(s.id) AS active_session_count,
         MAX(s.last_seen_at) AS last_seen_at
       FROM users u
       LEFT JOIN sessions s
         ON s.user_id = u.id
        AND s.expires_at > ?
       GROUP BY u.id
       ORDER BY u.awaiting_approval IS NULL, CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, u.created_at DESC`
    )
    .all(nowIso) as unknown as UserListRow[];

  return NextResponse.json(
    { users: rows.map(toAdminUserDto) },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  let body: CreateUserBody;
  try {
    body = await readJsonBody<CreateUserBody>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      { error: "Geçersiz JSON istek gövdesi." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const username =
    typeof body.username === "string" ? body.username.trim() : "";

  if (
    username.length < 2 ||
    username.length > 64 ||
    CONTROL_CHAR_RE.test(username)
  ) {
    return NextResponse.json(
      { error: "Kullanıcı adı 2 ile 64 karakter arasında olmalıdır." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  let role: UserRole = "user";
  if (body.role !== undefined) {
    if (body.role !== "admin" && body.role !== "user") {
      return NextResponse.json(
        { error: "Rol yalnızca 'admin' veya 'user' olabilir." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    role = body.role;
  }

  const pwCheck = validatePasswordPolicy(body.password, role, username);
  if (!pwCheck.ok) {
    return NextResponse.json(
      { error: pwCheck.error },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (role === "admin") {
    const stepUp = verifyAdminStepUp(request, guard.auth.user, body.adminPassword, "user.create_admin");
    if (!stepUp.ok) return stepUp.response;
  }

  const expiryResult = computeExpiresAt({
    durationPreset: body.durationPreset,
    expiresAt: body.expiresAt,
  });
  if (!expiryResult.ok) {
    return NextResponse.json(
      { error: expiryResult.error },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  let note: string | null = null;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== "string") {
      return NextResponse.json(
        { error: "Not alanı metin olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const trimmedNote = body.note.trim();
    if (trimmedNote.length > 500) {
      return NextResponse.json(
        { error: "Not en fazla 500 karakter olabilir." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    note = trimmedNote || null;
  }

  const db = getDb();
  const duplicate = db
    .prepare("SELECT id FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1")
    .get(username);
  if (duplicate) {
    return NextResponse.json(
      { error: "Bu kullanıcı adı zaten kullanılıyor." },
      { status: 409, headers: NO_STORE_HEADERS }
    );
  }

  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const passwordHash = hashPassword(pwCheck.password);

  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, is_disabled, expires_at, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`
  ).run(
    id,
    username,
    passwordHash,
    role,
    expiryResult.expiresAt,
    note,
    nowIso,
    nowIso
  );

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "user.created",
    targetType: "user",
    targetId: id,
    targetLabel: username,
    details: `role=${role}`,
  });

  const created = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(id) as unknown as UserRow;

  return NextResponse.json(
    {
      user: toAdminUserDto({
        ...created,
        active_session_count: 0,
        last_seen_at: null,
      }),
    },
    { status: 201, headers: NO_STORE_HEADERS }
  );
}
