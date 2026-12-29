import type { NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import { getSetting, setSetting } from "@/lib/server/db";
import { checkAccount } from "@/lib/server/opensubtitles";
import { hasSecretSetting, setSecretSetting } from "@/lib/server/secrets";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const FIELDS = {
  apiKey: "opensubtitles_api_key",
  username: "opensubtitles_username",
  password: "opensubtitles_password",
} as const;

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function state() {
  return {
    username: getSetting(FIELDS.username) ?? "",
    hasApiKey: hasSecretSetting(FIELDS.apiKey),
    hasPassword: hasSecretSetting(FIELDS.password),
  };
}

export async function GET(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  return guard.ok ? reply(state()) : guard.response;
}

export async function PUT(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    return reply({ error: "Geçersiz istek." }, 400);
  }

  const changes: [string, string][] = [];
  for (const [field, key] of Object.entries(FIELDS)) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) {
      return reply({ error: "Geçersiz OpenSubtitles bilgisi." }, 400);
    }
    changes.push([key, field === "password" ? value : value.trim()]);
  }
  for (const [key, value] of changes) {
    if (key === FIELDS.apiKey || key === FIELDS.password) setSecretSetting(key, value);
    else setSetting(key, value);
  }

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "settings.opensubtitles_updated",
    targetType: "settings",
  });

  try {
    return reply({ ...state(), ...(await checkAccount()) });
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    throw error;
  }
}

export async function DELETE(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  setSecretSetting(FIELDS.apiKey, "");
  setSecretSetting(FIELDS.password, "");
  setSetting(FIELDS.username, "");
  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "settings.opensubtitles_deleted",
    targetType: "settings",
  });
  return reply(state());
}
