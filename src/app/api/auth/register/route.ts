import type { NextRequest } from "next/server";
import { generateDeviceId, setServerSessionCookies } from "@/lib/auth/session";
import type { AuthLoginResponse } from "@/lib/jellyfin/types";
import { createSession, extractDeviceName } from "@/lib/server/auth";
import { toJfUser } from "@/lib/server/db";
import { loginClientKey } from "@/lib/server/login-limit";
import { isMailReady } from "@/lib/server/mail";
import { notifyNewMember } from "@/lib/server/notices";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { completeSignup, isRegistrationOpen, resendCode, startSignup } from "@/lib/server/signup";
import { MediaError } from "@/lib/server/transcoder";

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: NextRequest): Promise<Response> {
  void request.headers.get("host");
  return reply({ open: isRegistrationOpen(), canReset: isMailReady() });
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
    if (body.action === "start") return reply(await startSignup(body, loginClientKey(request)));
    if (body.action === "resend") return reply(await resendCode(body.signupId));
    if (body.action !== "verify") return reply({ error: "Geçersiz istek." }, 400);

    const user = completeSignup(body.signupId, body.code);
    notifyNewMember(user);
    const deviceId = (typeof body.deviceId === "string" && body.deviceId.trim().slice(0, 100)) || generateDeviceId();
    const session = createSession(user.id, deviceId, extractDeviceName(request));
    await setServerSessionCookies({
      accessToken: session.rawToken,
      userId: user.id,
      deviceId: session.device_id,
      username: user.username,
      request,
    });
    const payload: AuthLoginResponse = {
      authenticated: true,
      user: toJfUser(user, session.last_seen_at),
      deviceId: session.device_id,
    };
    return reply(payload, 201);
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    console.error("[register]", error);
    return reply({ error: "Üyelik tamamlanamadı. Biraz sonra tekrar dene." }, 500);
  }
}
