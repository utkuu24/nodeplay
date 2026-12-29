import crypto from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  generateDeviceId,
  getServerSessionCookies,
  RESTORE_DEVICE_HEADER,
  setServerSessionCookies,
} from "@/lib/auth/session";
import { recordAudit } from "@/lib/server/audit";
import {
  createSession,
  extractDeviceName,
  hashPassword,
} from "@/lib/server/auth";
import {
  getDb,
  getServerInfo,
  hasAnyAdmin,
  setSetting,
  toJfUser,
  type UserRow,
} from "@/lib/server/db";
import {
  MAX_AUTH_BODY_BYTES,
  readJsonBody,
  validatePasswordPolicy,
} from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

interface SetupRequestBody {
  username?: unknown;
  password?: unknown;
  serverName?: unknown;
  deviceId?: unknown;
  deviceName?: unknown;
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (hasAnyAdmin()) {
    return NextResponse.json(
      { authenticated: false, error: "Kurulum zaten tamamlanmış." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  let body: SetupRequestBody;
  try {
    body = await readJsonBody<SetupRequestBody>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json(
        { authenticated: false, error: error.message },
        { status: error.status, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      { authenticated: false, error: "Geçersiz JSON istek gövdesi." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const username =
    typeof body.username === "string" ? body.username.trim() : "";
  const serverName =
    typeof body.serverName === "string" ? body.serverName.trim() : "";

  if (
    username.length < 2 ||
    username.length > 64 ||
    CONTROL_CHAR_RE.test(username)
  ) {
    return NextResponse.json(
      {
        authenticated: false,
        error: "Kullanıcı adı 2 ile 64 karakter arasında olmalıdır.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const passwordCheck = validatePasswordPolicy(body.password, "admin", username);
  if (!passwordCheck.ok) {
    return NextResponse.json(
      { authenticated: false, error: passwordCheck.error },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (serverName.length > 100 || CONTROL_CHAR_RE.test(serverName)) {
    return NextResponse.json(
      {
        authenticated: false,
        error: "Sunucu adı en fazla 100 karakter olabilir.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const passwordHash = hashPassword(passwordCheck.password);
  const nowIso = new Date().toISOString();
  const userId = crypto.randomUUID();
  const db = getDb();

  let createdUser: UserRow;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (hasAnyAdmin()) {
      db.exec("ROLLBACK");
      return NextResponse.json(
        { authenticated: false, error: "Kurulum zaten tamamlanmış." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const existing = db
      .prepare("SELECT id FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1")
      .get(username);
    if (existing) {
      db.exec("ROLLBACK");
      return NextResponse.json(
        { authenticated: false, error: "Bu kullanıcı adı zaten kullanılıyor." },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, is_disabled, expires_at, note, created_at, updated_at)
       VALUES (?, ?, ?, 'admin', 0, NULL, NULL, ?, ?)`
    ).run(userId, username, passwordHash, nowIso, nowIso);

    if (serverName) {
      setSetting("server_name", serverName);
    }

    createdUser = db
      .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
      .get(userId) as unknown as UserRow;

    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure when transaction is already closed.
    }
    throw error;
  }

  const existingCookies = await getServerSessionCookies();
  const requestedDeviceId =
    typeof body.deviceId === "string" ? body.deviceId.trim().slice(0, 100) : "";
  const headerDeviceId =
    request.headers.get(RESTORE_DEVICE_HEADER)?.trim().slice(0, 100) || "";
  const deviceId =
    requestedDeviceId ||
    existingCookies.deviceId ||
    headerDeviceId ||
    generateDeviceId();

  const requestedDeviceName =
    typeof body.deviceName === "string" ? body.deviceName.trim().slice(0, 120) : "";
  const deviceName = requestedDeviceName || extractDeviceName(request);

  const session = createSession(createdUser.id, deviceId, deviceName);

  recordAudit({
    request,
    actorId: createdUser.id,
    actorUsername: createdUser.username,
    action: "setup.completed",
  });

  await setServerSessionCookies({
    accessToken: session.rawToken,
    userId: createdUser.id,
    deviceId: session.device_id,
    username: createdUser.username,
    request,
  });

  return NextResponse.json(
    {
      authenticated: true,
      needsSetup: false,
      user: toJfUser(createdUser, session.last_seen_at),
      deviceId: session.device_id,
      serverInfo: getServerInfo(),
    },
    { status: 201, headers: NO_STORE_HEADERS }
  );
}
