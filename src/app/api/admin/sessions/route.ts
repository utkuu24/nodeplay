import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin, revokeSessionById } from "@/lib/server/auth";
import { getDb, type SessionRow, type UserRole } from "@/lib/server/db";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

interface ActiveSessionRow extends SessionRow {
  username: string;
  role: UserRole;
}

interface RevokeSessionBody {
  id?: unknown;
  sessionId?: unknown;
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
         s.id,
         s.user_id,
         s.device_id,
         s.device_name,
         s.created_at,
         s.expires_at,
         s.last_seen_at,
         u.username,
         u.role
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.expires_at > ?
       ORDER BY s.last_seen_at DESC`
    )
    .all(nowIso) as unknown as ActiveSessionRow[];

  return NextResponse.json(
    {
      sessions: rows.map((row) => {
        const isCurrent = row.id === guard.auth.session.id;
        return {
          id: row.id,
          userId: row.user_id,
          username: row.username,
          role: row.role,
          deviceId: row.device_id,
          deviceName: row.device_name,
          isCurrent,
          current: isCurrent,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          lastSeenAt: row.last_seen_at,
        };
      }),
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  let sessionId =
    request.nextUrl.searchParams.get("id")?.trim() ||
    request.nextUrl.searchParams.get("sessionId")?.trim() ||
    "";

  if (!sessionId) {
    try {
      const body = await readJsonBody<RevokeSessionBody>(request, MAX_AUTH_BODY_BYTES, {
        allowEmpty: true,
      });
      const rawId = body.id ?? body.sessionId;
      if (typeof rawId === "string") {
        sessionId = rawId.trim();
      }
    } catch (error) {
      if (error instanceof MediaError) {
        return NextResponse.json(
          { error: error.message },
          { status: error.status, headers: NO_STORE_HEADERS }
        );
      }
    }
  }

  if (!sessionId) {
    return NextResponse.json(
      { error: "İptal edilecek oturum kimliği gereklidir." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = revokeSessionById(sessionId);
  if (!result.revoked) {
    return NextResponse.json(
      { error: "Oturum bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "session.revoked",
    targetType: "session",
    targetId: sessionId,
    targetLabel: result.username ?? result.userId ?? sessionId,
  });

  return NextResponse.json(
    { revoked: true, id: sessionId },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
