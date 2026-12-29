import type { NextRequest } from "next/server";
import { resolveRequestAuth } from "@/lib/server/auth";
import { getDb } from "@/lib/server/db";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

type RouteContext = { params: Promise<{ id: string }> };

const LANGUAGE_MODES = ["auto", "dub", "original"];

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = resolveRequestAuth(request);
  if (!auth) return reply({ error: "Oturum açman gerekiyor." }, 401);
  const { id } = await context.params;
  if (auth.user.id !== id) return reply({ error: "Bu işlem için yetkin yok." }, 403);
  let body: { languageMode?: unknown };
  try {
    body = await readJsonBody<{ languageMode?: unknown }>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    return reply({ error: "Geçersiz istek." }, 400);
  }
  const mode = body.languageMode;
  if (typeof mode !== "string" || !LANGUAGE_MODES.includes(mode)) {
    return reply({ error: "Geçersiz dil tercihi." }, 400);
  }
  getDb()
    .prepare("UPDATE users SET language_mode = ? WHERE id = ?")
    .run(mode === "auto" ? null : mode, id);
  return reply({ languageMode: mode });
}
