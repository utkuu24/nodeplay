import type { NextRequest } from "next/server";
import { resolveRequestAuth, type ResolvedRequestAuth } from "@/lib/server/auth";
import { consumeRateLimit } from "@/lib/server/login-limit";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import {
  addSubtitle,
  findSubtitles,
  publicSubtitles,
  removeSubtitle,
  SUBTITLE_LANGUAGES,
} from "@/lib/server/subtitles";
import { MediaError } from "@/lib/server/transcoder";

type RouteContext = { params: Promise<{ id: string }> };

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function withAuth(handler: (request: NextRequest, auth: ResolvedRequestAuth, id: string) => Promise<Response>) {
  return async (request: NextRequest, context: RouteContext): Promise<Response> => {
    const auth = resolveRequestAuth(request);
    if (!auth) return reply({ error: "Oturum açman gerekiyor." }, 401);
    if (auth.user.awaiting_approval) return reply({ error: "Üyeliğin onay bekliyor." }, 403);
    const { id } = await context.params;
    try {
      return await handler(request, auth, id);
    } catch (error) {
      if (error instanceof MediaError) return reply({ error: error.message }, error.status);
      console.error("[NodePlay] subtitles:", error);
      return reply({ error: "Beklenmeyen bir sunucu hatası oluştu." }, 500);
    }
  };
}

function readLanguage(value: unknown): string {
  if (typeof value !== "string" || !SUBTITLE_LANGUAGES.includes(value)) {
    throw new MediaError(400, "Geçersiz altyazı dili.");
  }
  return value;
}

export const GET = withAuth(async (request, auth, id) => {
  const limit = consumeRateLimit(`sub:search:${auth.user.id}`, 20, 10 * 60_000);
  if (!limit.allowed) {
    throw new MediaError(429, "Çok sık altyazı araması yapıldı. Birkaç dakika sonra tekrar dene.");
  }
  const params = request.nextUrl.searchParams;
  const query = params.get("query")?.trim().slice(0, 200) || null;
  return reply(await findSubtitles(id, readLanguage(params.get("language") ?? "tr"), query));
});

export const POST = withAuth(async (request, auth, id) => {
  const limit = consumeRateLimit(`sub:dl:${auth.user.id}`, 10, 60 * 60_000);
  if (!limit.allowed) {
    throw new MediaError(429, "Saatlik altyazı indirme sınırına ulaştın. Biraz sonra tekrar dene.");
  }
  const body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
  const fileId = body.fileId;
  if (typeof fileId !== "number" || !Number.isSafeInteger(fileId) || fileId <= 0) {
    throw new MediaError(400, "Geçersiz altyazı.");
  }
  const { index, remaining } = await addSubtitle(id, auth.user, {
    fileId,
    language: readLanguage(body.language),
    forced: body.forced === true,
    hearingImpaired: body.hearingImpaired === true,
  });
  return reply({ index, remaining, subtitles: publicSubtitles(id, auth.user) });
});

export const DELETE = withAuth(async (request, auth, id) => {
  const index = Number(request.nextUrl.searchParams.get("index") ?? NaN);
  if (!Number.isInteger(index)) throw new MediaError(400, "Geçersiz altyazı.");
  await removeSubtitle(id, auth.user, index);
  return reply({ subtitles: publicSubtitles(id, auth.user) });
});
