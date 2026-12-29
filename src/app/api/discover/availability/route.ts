import { NextResponse, type NextRequest } from "next/server";
import { resolveRequestAuth } from "@/lib/server/auth";
import { checkMediaAvailability } from "@/lib/server/discover";
import { consumeRateLimit } from "@/lib/server/login-limit";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = resolveRequestAuth(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Oturum açmanız gerekmektedir." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const limit = consumeRateLimit(`discover:avail:${auth.user.id}`, 30, 60_000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Çok sık istek yapıldı. Biraz sonra tekrar dene." },
      {
        status: 429,
        headers: { ...NO_STORE_HEADERS, "Retry-After": String(limit.retryAfterSeconds) },
      }
    );
  }

  const params = request.nextUrl.searchParams;
  const title = params.get("title")?.trim() ?? "";
  if (!title) {
    return NextResponse.json(
      { error: "Başlık gereklidir." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const mediaType = params.get("mediaType") === "tv" ? "tv" : "movie";
  const rawYear = Number(params.get("year") ?? "");
  const year = Number.isInteger(rawYear) && rawYear >= 1880 && rawYear <= 2100 ? rawYear : null;
  const rawTmdbId = Number(params.get("tmdbId") ?? "");
  const tmdbId = Number.isInteger(rawTmdbId) && rawTmdbId > 0 ? rawTmdbId : null;
  const rawArchiveId = params.get("archiveId")?.trim() || null;
  const archiveId = rawArchiveId && /^[A-Za-z0-9._-]{1,120}$/.test(rawArchiveId) ? rawArchiveId : null;

  const availability = await checkMediaAvailability({
    title,
    year,
    mediaType,
    tmdbId,
    archiveId,
  });

  if (auth.user.awaiting_approval && availability.archiveStream) {
    availability.archiveStream = null;
  }

  return NextResponse.json(availability, { status: 200, headers: NO_STORE_HEADERS });
}
