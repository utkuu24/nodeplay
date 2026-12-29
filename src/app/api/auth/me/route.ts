import { NextResponse, type NextRequest } from "next/server";
import {
  clearServerSessionCookies,
  generateDeviceId,
  getServerSessionCookies,
  RESTORE_DEVICE_HEADER,
} from "@/lib/auth/session";
import type { JfPublicSystemInfo, JfUser } from "@/lib/jellyfin/types";
import { validateToken } from "@/lib/server/auth";
import {
  getPublicServerInfo,
  getServerInfo,
  hasAnyAdmin,
  toJfUser,
} from "@/lib/server/db";
import { migratePlaintextSecrets } from "@/lib/server/secrets";
import { ensureWatcherStarted } from "@/lib/server/watcher";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

type StandaloneAuthMeResponse =
  | {
      authenticated: true;
      needsSetup: false;
      user: JfUser;
      deviceId: string;
      serverInfo: JfPublicSystemInfo;
    }
  | {
      authenticated: false;
      needsSetup: boolean;
      expired?: boolean;
      disabled?: boolean;
      serverInfo: JfPublicSystemInfo;
    };

export async function GET(request: NextRequest): Promise<NextResponse> {
  ensureWatcherStarted();
  migratePlaintextSecrets();

  const serverCookies = await getServerSessionCookies();
  const needsSetup = !hasAnyAdmin();
  const publicInfo = getPublicServerInfo();

  const headerDeviceId =
    request.headers.get(RESTORE_DEVICE_HEADER)?.trim() || null;
  const fallbackDeviceId =
    serverCookies.deviceId || headerDeviceId || generateDeviceId();

  if (!serverCookies.token) {
    const payload: StandaloneAuthMeResponse = {
      authenticated: false,
      needsSetup,
      serverInfo: publicInfo,
    };
    return NextResponse.json(payload, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  }

  const result = validateToken(serverCookies.token);
  if (!result) {
    await clearServerSessionCookies(request);
    const payload: StandaloneAuthMeResponse = {
      authenticated: false,
      needsSetup,
      serverInfo: publicInfo,
    };
    return NextResponse.json(payload, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  }

  if (result.disabled || result.expired) {
    await clearServerSessionCookies(request);
    const payload: StandaloneAuthMeResponse = {
      authenticated: false,
      needsSetup,
      ...(result.disabled ? { disabled: true } : {}),
      ...(result.expired ? { expired: true } : {}),
      serverInfo: publicInfo,
    };
    return NextResponse.json(payload, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  }

  const effectiveDeviceId = result.session.device_id || fallbackDeviceId;
  const jfUser = toJfUser(result.user, result.session.last_seen_at);

  const payload: StandaloneAuthMeResponse = {
    authenticated: true,
    needsSetup: false,
    user: jfUser,
    deviceId: effectiveDeviceId,
    serverInfo: getServerInfo(),
  };

  return NextResponse.json(payload, {
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}
