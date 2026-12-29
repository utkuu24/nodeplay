import { NextResponse, type NextRequest } from "next/server";
import {
  clearServerSessionCookies,
  getServerSessionCookies,
} from "@/lib/auth/session";
import type { AuthLogoutResponse } from "@/lib/jellyfin/types";
import { extractRequestTokens, revokeSession } from "@/lib/server/auth";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const serverCookies = await getServerSessionCookies();
  const tokens = new Set<string>();

  if (serverCookies.token) {
    tokens.add(serverCookies.token);
  }
  for (const candidate of extractRequestTokens(request)) {
    tokens.add(candidate.token);
  }

  for (const token of tokens) {
    revokeSession(token);
  }

  await clearServerSessionCookies(request);

  const payload: AuthLogoutResponse = {
    authenticated: false,
    loggedOut: true,
  };

  return NextResponse.json(payload, {
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}
