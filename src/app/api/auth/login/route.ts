import { NextResponse, type NextRequest } from "next/server";
import {
  generateDeviceId,
  getServerSessionCookies,
  RESTORE_DEVICE_HEADER,
  setServerSessionCookies,
} from "@/lib/auth/session";
import type { AuthLoginResponse } from "@/lib/jellyfin/types";
import { recordAudit } from "@/lib/server/audit";
import {
  createSession,
  dummyPasswordCheck,
  extractDeviceName,
  verifyPassword,
} from "@/lib/server/auth";
import { getDb, isUserExpired, toJfUser, type UserRow } from "@/lib/server/db";
import {
  clearLoginFailures,
  loginClientKey,
  loginCooldownSeconds,
  recordLoginFailure,
} from "@/lib/server/login-limit";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

interface LoginRequestBody {
  username?: unknown;
  password?: unknown;
  deviceId?: unknown;
  deviceName?: unknown;
  remember?: unknown;
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: LoginRequestBody;
  try {
    body = await readJsonBody<LoginRequestBody>(request, MAX_AUTH_BODY_BYTES);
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
    typeof body.username === "string" ? body.username.trim().slice(0, 80) : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!username) {
    return NextResponse.json(
      { authenticated: false, error: "Kullanıcı adı gereklidir." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (!password || password.length > 256) {
    return NextResponse.json(
      { authenticated: false, error: "Şifre gereklidir." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const clientKey = loginClientKey(request);
  const cooldown = loginCooldownSeconds(clientKey, username);
  if (cooldown > 0) {
    return NextResponse.json(
      {
        authenticated: false,
        error: `Çok fazla hatalı deneme. ${Math.ceil(cooldown / 60)} dakika sonra tekrar dene.`,
      },
      {
        status: 429,
        headers: { ...NO_STORE_HEADERS, "Retry-After": String(cooldown) },
      }
    );
  }

  const db = getDb();
  const user = db
    .prepare("SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1")
    .get(username) as unknown as UserRow | undefined;

  if (!user) {
    dummyPasswordCheck(password);
    recordLoginFailure(clientKey, username);
    recordAudit({
      request,
      action: "login.failed",
      targetType: "user",
      targetLabel: username,
      details: "unknown_user",
    });
    return NextResponse.json(
      { authenticated: false, error: "Kullanıcı adı veya şifre hatalı." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  if (!verifyPassword(password, user.password_hash)) {
    recordLoginFailure(clientKey, user.username);
    recordAudit({
      request,
      action: "login.failed",
      targetType: "user",
      targetId: user.id,
      targetLabel: user.username,
      details: user.role === "admin" ? "admin_wrong_password" : "wrong_password",
    });
    return NextResponse.json(
      { authenticated: false, error: "Kullanıcı adı veya şifre hatalı." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  clearLoginFailures(clientKey, user.username);

  if (user.is_disabled !== 0) {
    return NextResponse.json(
      {
        authenticated: false,
        disabled: true,
        error: "Hesabınız askıya alınmıştır.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  if (isUserExpired(user)) {
    return NextResponse.json(
      {
        authenticated: false,
        expired: true,
        error: "Üyelik süreniz dolmuştur.",
      },
      { status: 403, headers: NO_STORE_HEADERS }
    );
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
  const remember = body.remember !== false;

  const session = createSession(user.id, deviceId, deviceName, { remember });

  if (user.role === "admin") {
    recordAudit({
      request,
      actorId: user.id,
      actorUsername: user.username,
      action: "login.admin_success",
      details: deviceName,
    });
  }

  await setServerSessionCookies({
    accessToken: session.rawToken,
    userId: user.id,
    deviceId: session.device_id,
    username: user.username,
    remember,
    request,
  });

  const payload: AuthLoginResponse = {
    authenticated: true,
    user: toJfUser(user, session.last_seen_at),
    deviceId: session.device_id,
  };

  return NextResponse.json(payload, {
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}
