import { NextResponse, type NextRequest } from "next/server";
import { resolveRequestAuth } from "@/lib/server/auth";
import { consumeRateLimit } from "@/lib/server/login-limit";
import { listUserRequests, submitMediaRequest } from "@/lib/server/requests";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = resolveRequestAuth(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Oturum açmanız gerekmektedir." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  return NextResponse.json(
    { requests: listUserRequests(auth.user.id) },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = resolveRequestAuth(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Oturum açmanız gerekmektedir." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const limit = consumeRateLimit(`req:create:${auth.user.id}`, 10, 60 * 60_000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Saatlik istek sınırına ulaştın. Biraz sonra tekrar dene." },
      {
        status: 429,
        headers: { ...NO_STORE_HEADERS, "Retry-After": String(limit.retryAfterSeconds) },
      }
    );
  }

  try {
    const body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
    const created = submitMediaRequest({
      userId: auth.user.id,
      title: body.title,
      year: body.year,
      mediaType: body.mediaType,
      posterUrl: body.posterUrl,
      note: body.note,
    });
    return NextResponse.json(
      { request: { ...created, requesters: [] } },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      { error: "İstek kaydedilemedi." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
