import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import {
  computeExpiresAt,
  hashPassword,
  requireAdmin,
  revokeUserSessions,
  verifyAdminStepUp,
} from "@/lib/server/auth";
import { deleteAvatarFile, findAvatarTag } from "@/lib/server/avatar";
import {
  getDb,
  isUserExpired,
  type UserRole,
  type UserRow,
} from "@/lib/server/db";
import { notifyApproved } from "@/lib/server/notices";
import {
  MAX_AUTH_BODY_BYTES,
  readJsonBody,
  validatePasswordPolicy,
} from "@/lib/server/security";
import { normalizeEmail } from "@/lib/server/signup";
import { MediaError } from "@/lib/server/transcoder";
import { HISTORY_DAYS, listViewings } from "@/lib/server/watch-history";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

type UserRouteContext = {
  params: Promise<{ id: string }>;
};

interface UpdateUserBody {
  expiresAt?: unknown;
  durationPreset?: unknown;
  isDisabled?: unknown;
  disabled?: unknown;
  password?: unknown;
  adminPassword?: unknown;
  role?: unknown;
  note?: unknown;
  approved?: unknown;
  email?: unknown;
}

interface UserWithSessionStats extends UserRow {
  active_session_count: number;
  last_seen_at: string | null;
}

function formatAdminUser(row: UserWithSessionStats) {
  const isDisabled = Boolean(row.is_disabled);
  const isExpired = isUserExpired(row);
  const isUnlimited = row.expires_at === null;
  const status = isDisabled ? "disabled" : isExpired ? "expired" : "active";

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

function countOtherActiveAdmins(excludeUserId: string): number {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM users
       WHERE role = 'admin'
         AND is_disabled = 0
         AND (expires_at IS NULL OR expires_at > ?)
         AND id != ?`
    )
    .get(nowIso, excludeUserId) as unknown as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export async function GET(
  request: NextRequest,
  context: UserRouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const { id } = await context.params;
  const user = getDb()
    .prepare(
      `SELECT last_ip AS ip, last_device AS device, last_connected_at AS connectedAt
       FROM users WHERE id = ?`
    )
    .get(id);
  if (!user) {
    return NextResponse.json(
      { error: "Kullanıcı bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  return NextResponse.json(
    { connection: user, historyDays: HISTORY_DAYS, history: listViewings(id) },
    { headers: NO_STORE_HEADERS }
  );
}

export async function PATCH(
  request: NextRequest,
  context: UserRouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const { id } = await context.params;
  const db = getDb();

  const existing = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(id) as unknown as UserRow | undefined;

  if (!existing) {
    return NextResponse.json(
      { error: "Kullanıcı bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  let body: UpdateUserBody;
  try {
    body = await readJsonBody<UpdateUserBody>(request, MAX_AUTH_BODY_BYTES);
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

  let nextRole: UserRole = existing.role;
  if (body.role !== undefined) {
    if (body.role !== "admin" && body.role !== "user") {
      return NextResponse.json(
        { error: "Rol yalnızca 'admin' veya 'user' olabilir." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    nextRole = body.role;
  }

  let nextIsDisabled = Boolean(existing.is_disabled);
  const rawDisabled =
    body.isDisabled !== undefined ? body.isDisabled : body.disabled;
  if (rawDisabled !== undefined) {
    if (typeof rawDisabled !== "boolean") {
      return NextResponse.json(
        { error: "isDisabled alanı boolean olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    nextIsDisabled = rawDisabled;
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
  const nextExpiresAt = expiryResult.provided
    ? expiryResult.expiresAt
    : existing.expires_at;

  let nextPasswordHash = existing.password_hash;
  let passwordChanged = false;
  if (
    body.password !== undefined &&
    body.password !== null &&
    body.password !== ""
  ) {
    const pwCheck = validatePasswordPolicy(body.password, nextRole, existing.username);
    if (!pwCheck.ok) {
      return NextResponse.json(
        { error: pwCheck.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    passwordChanged = true;
    nextPasswordHash = hashPassword(pwCheck.password);
  }

  const roleChanged = nextRole !== existing.role;
  const promotedToAdmin = existing.role !== "admin" && nextRole === "admin";
  if (promotedToAdmin && !passwordChanged) {
    return NextResponse.json(
      {
        error:
          "Yönetici rolüne yükseltirken en az 12 karakterlik yeni bir şifre belirlemelisin.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
  const changingAdminPassword = passwordChanged && (existing.role === "admin" || nextRole === "admin");
  if (roleChanged || changingAdminPassword) {
    const stepUp = verifyAdminStepUp(
      request,
      guard.auth.user,
      body.adminPassword,
      roleChanged ? "user.role_change" : "user.admin_password_change"
    );
    if (!stepUp.ok) return stepUp.response;
  }

  let nextEmail = existing.email;
  if (body.email !== undefined) {
    nextEmail = body.email === null || body.email === "" ? null : normalizeEmail(body.email);
    if (body.email && !nextEmail) {
      return NextResponse.json(
        { error: "Geçerli bir e-posta adresi yaz." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (nextEmail && db.prepare("SELECT 1 FROM users WHERE email = ? AND id != ?").get(nextEmail, existing.id)) {
      return NextResponse.json(
        { error: "Bu e-posta başka bir üyede kayıtlı." },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
  }

  let nextNote: string | null = existing.note;
  if (body.note !== undefined) {
    if (body.note === null) {
      nextNote = null;
    } else if (typeof body.note === "string") {
      const trimmed = body.note.trim();
      if (trimmed.length > 500) {
        return NextResponse.json(
          { error: "Not en fazla 500 karakter olabilir." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      nextNote = trimmed || null;
    } else {
      return NextResponse.json(
        { error: "Not alanı metin veya null olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
  }

  if (existing.id === guard.auth.user.id && nextIsDisabled) {
    return NextResponse.json(
      { error: "Kendi hesabınızı askıya alamazsınız." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const wasActiveAdmin =
    existing.role === "admin" &&
    existing.is_disabled === 0 &&
    !isUserExpired(existing);
  const willBeActiveAdmin =
    nextRole === "admin" &&
    !nextIsDisabled &&
    !isUserExpired({ expires_at: nextExpiresAt });

  if (wasActiveAdmin && !willBeActiveAdmin) {
    if (countOtherActiveAdmins(existing.id) === 0) {
      return NextResponse.json(
        {
          error:
            "Son aktif yönetici devre dışı bırakılamaz veya yetkisi alınamaz.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
  }

  const nowIso = new Date().toISOString();
  db.prepare(
    `UPDATE users
     SET password_hash = ?,
         role = ?,
         is_disabled = ?,
         expires_at = ?,
         note = ?,
         awaiting_approval = ?,
         email = ?,
         updated_at = ?
     WHERE id = ?`
  ).run(
    nextPasswordHash,
    nextRole,
    nextIsDisabled ? 1 : 0,
    nextExpiresAt,
    nextNote,
    body.approved === true || nextRole === "admin" ? null : existing.awaiting_approval,
    nextEmail,
    nowIso,
    existing.id
  );

  if (existing.awaiting_approval && body.approved === true) {
    notifyApproved({ ...existing, email: nextEmail, expires_at: nextExpiresAt });
  }

  if (nextIsDisabled) {
    revokeUserSessions(existing.id);
  } else if (passwordChanged || roleChanged) {
    revokeUserSessions(existing.id, {
      exceptSessionId: existing.id === guard.auth.user.id ? guard.auth.session.id : undefined,
    });
  }

  const changes: string[] = [];
  if (passwordChanged) changes.push("password");
  if (roleChanged) changes.push(`role:${existing.role}->${nextRole}`);
  if (nextIsDisabled !== Boolean(existing.is_disabled)) changes.push(nextIsDisabled ? "disabled" : "enabled");
  if (existing.awaiting_approval && body.approved === true) changes.push("approved");
  if (expiryResult.provided) changes.push("expiry");
  if (body.email !== undefined && nextEmail !== existing.email) changes.push("email");

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: passwordChanged
      ? "user.password_changed"
      : roleChanged
        ? "user.role_changed"
        : "user.updated",
    targetType: "user",
    targetId: existing.id,
    targetLabel: existing.username,
    details: changes.join(", ") || "updated",
  });

  const updated = db
    .prepare(
      `SELECT
         u.*,
         COUNT(s.id) AS active_session_count,
         MAX(s.last_seen_at) AS last_seen_at
       FROM users u
       LEFT JOIN sessions s
         ON s.user_id = u.id
        AND s.expires_at > ?
       WHERE u.id = ?
       GROUP BY u.id
       LIMIT 1`
    )
    .get(nowIso, existing.id) as unknown as UserWithSessionStats;

  return NextResponse.json(
    { user: formatAdminUser(updated) },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function DELETE(
  request: NextRequest,
  context: UserRouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const { id } = await context.params;
  const db = getDb();

  const existing = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(id) as unknown as UserRow | undefined;

  if (!existing) {
    return NextResponse.json(
      { error: "Kullanıcı bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  if (existing.id === guard.auth.user.id) {
    return NextResponse.json(
      { error: "Kendi yönetici hesabınızı silemezsiniz." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (existing.role === "admin" && countOtherActiveAdmins(existing.id) === 0) {
    return NextResponse.json(
      { error: "Son aktif yönetici hesabı silinemez." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  revokeUserSessions(existing.id);
  const avatarTag = findAvatarTag(existing.id);
  db.prepare("DELETE FROM users WHERE id = ?").run(existing.id);
  if (avatarTag) await deleteAvatarFile(existing.id, avatarTag);

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "user.deleted",
    targetType: "user",
    targetId: existing.id,
    targetLabel: existing.username,
  });

  return NextResponse.json(
    { deleted: true, id: existing.id },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
