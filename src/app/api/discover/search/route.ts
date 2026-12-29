import { NextResponse, type NextRequest } from "next/server";
import { resolveRequestAuth } from "@/lib/server/auth";
import { searchMissingMedia } from "@/lib/server/discover";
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

  const limit = consumeRateLimit(`discover:search:${auth.user.id}`, 30, 60_000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Çok sık arama yapıldı. Biraz sonra tekrar dene." },
      {
        status: 429,
        headers: { ...NO_STORE_HEADERS, "Retry-After": String(limit.retryAfterSeconds) },
      }
    );
  }

  const q = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (q.length < 2) {
    return NextResponse.json({ items: [] }, { status: 200, headers: NO_STORE_HEADERS });
  }

  const items = await searchMissingMedia(q, auth.user.id);
  return NextResponse.json({ items }, { status: 200, headers: NO_STORE_HEADERS });
}
