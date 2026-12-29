import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import {
  DEFAULT_SERVER_NAME,
  getSetting,
  setSetting,
} from "@/lib/server/db";
import { hasSecretSetting, setSecretSetting } from "@/lib/server/secrets";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

interface UpdateSettingsBody {
  server_name?: unknown;
  tmdb_api_key?: unknown;
  serverName?: unknown;
  tmdbApiKey?: unknown;
  clearTmdbApiKey?: unknown;
}

function readSettingsPayload() {
  const serverName = getSetting("server_name")?.trim() || DEFAULT_SERVER_NAME;
  return {
    server_name: serverName,
    serverName,
    hasTmdbApiKey: hasSecretSetting("tmdb_api_key"),
  };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  return NextResponse.json(readSettingsPayload(), {
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  let body: UpdateSettingsBody;
  try {
    body = await readJsonBody<UpdateSettingsBody>(request, MAX_AUTH_BODY_BYTES);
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

  const rawServerName =
    body.server_name !== undefined ? body.server_name : body.serverName;
  const rawTmdbApiKey =
    body.tmdb_api_key !== undefined ? body.tmdb_api_key : body.tmdbApiKey;

  const updatedFields: string[] = [];

  if (rawServerName !== undefined) {
    if (typeof rawServerName !== "string") {
      return NextResponse.json(
        { error: "server_name metin olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const trimmedName = rawServerName.trim();
    if (
      trimmedName.length < 1 ||
      trimmedName.length > 100 ||
      CONTROL_CHAR_RE.test(trimmedName)
    ) {
      return NextResponse.json(
        { error: "Sunucu adı 1 ile 100 karakter arasında olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    setSetting("server_name", trimmedName);
    updatedFields.push("server_name");
  }

  if (body.clearTmdbApiKey === true || rawTmdbApiKey === null) {
    setSecretSetting("tmdb_api_key", "");
    updatedFields.push("tmdb_api_key:cleared");
  } else if (rawTmdbApiKey !== undefined) {
    if (typeof rawTmdbApiKey !== "string") {
      return NextResponse.json(
        { error: "tmdb_api_key metin olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const trimmedKey = rawTmdbApiKey.trim();
    if (trimmedKey.length > 256 || CONTROL_CHAR_RE.test(trimmedKey)) {
      return NextResponse.json(
        { error: "Geçersiz TMDB API anahtarı." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (trimmedKey.length > 0) {
      setSecretSetting("tmdb_api_key", trimmedKey);
      updatedFields.push("tmdb_api_key:updated");
    }
  }

  if (updatedFields.length > 0) {
    recordAudit({
      request,
      actorId: guard.auth.user.id,
      actorUsername: guard.auth.user.username,
      action: "settings.updated",
      targetType: "settings",
      details: updatedFields.join(", "),
    });
  }

  return NextResponse.json(readSettingsPayload(), {
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}
