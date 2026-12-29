import { NextResponse, type NextRequest } from "next/server";

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;
const MAX_JF_JSON_BYTES = 256 * 1024;
const MAX_API_JSON_BYTES = 64 * 1024;
const AVATAR_PATH_RE = /^\/api\/users\/[^/]+\/avatar$/i;

function expectedHost(request: NextRequest): string {
  const pinned = process.env.NODEPLAY_PUBLIC_HOST?.trim().toLowerCase();
  if (pinned) return pinned;
  return (request.headers.get("host")?.trim() || request.nextUrl.host).toLowerCase();
}

function hostFromUrl(raw: string): string | null {
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return null;
  }
}

function isCsrfAllowed(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const host = expectedHost(request);
  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    const originHost = hostFromUrl(origin);
    return originHost !== null && originHost === host;
  }

  const referer = request.headers.get("referer")?.trim();
  if (referer) {
    const refererHost = hostFromUrl(referer);
    return refererHost !== null && refererHost === host;
  }

  const hasSessionCookie = Boolean(request.cookies.get("np_token")?.value);
  if (hasSessionCookie) {
    return fetchSite === "same-origin" || fetchSite === "none";
  }

  return true;
}

function maxBodyBytesFor(pathname: string): number {
  if (AVATAR_PATH_RE.test(pathname)) return MAX_AVATAR_BYTES;
  if (pathname.startsWith("/api/jf/")) return MAX_JF_JSON_BYTES;
  return MAX_API_JSON_BYTES;
}

function buildStrictCsp(nonce: string): string {
  const isDev = process.env.NODE_ENV === "development";
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://image.tmdb.org https://m.media-amazon.com https://ia.media-imdb.com https://static.tvmaze.com https://upload.wikimedia.org https://archive.org https://*.archive.org https://i.ytimg.com",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob: https://archive.org https://*.archive.org",
    "worker-src 'self' blob:",
    "frame-src https://www.youtube-nocookie.com https://www.youtube.com",
  ].join("; ");
}

export function proxy(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith("/api/") && STATE_CHANGING_METHODS.has(request.method)) {
    if (!isCsrfAllowed(request)) {
      return NextResponse.json(
        { error: "İstek kaynağı doğrulaması başarısız." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const contentLength = request.headers.get("content-length");
    if (contentLength !== null) {
      const declared = Number(contentLength);
      const limit = maxBodyBytesFor(pathname);
      if (Number.isFinite(declared) && declared > limit) {
        return NextResponse.json(
          { error: "İstek gövdesi izin verilen sınırı aşıyor." },
          { status: 413, headers: { "Cache-Control": "no-store" } }
        );
      }
    }
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildStrictCsp(nonce);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });
  response.headers.set("Content-Security-Policy", csp);

  if (process.env.NODE_ENV === "production" && process.env.NODEPLAY_DISABLE_HSTS !== "1") {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|icons/|manifest.json|sw.js).*)",
  ],
};
