import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/server/auth";
import { getDb } from "@/lib/server/db";
import { getScanStatus, startScan } from "@/lib/server/scanner";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  return Response.json(getScanStatus(), { headers: NO_STORE });
}

export async function POST(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  let libraryId = request.nextUrl.searchParams.get("libraryId")?.trim() || undefined;
  try {
    const body = await readJsonBody<{ libraryId?: unknown }>(request, MAX_AUTH_BODY_BYTES, {
      allowEmpty: true,
    });
    if (typeof body.libraryId === "string" && body.libraryId.trim()) {
      libraryId = body.libraryId.trim();
    }
  } catch (error) {
    if (error instanceof MediaError) {
      return Response.json({ error: error.message }, { status: error.status, headers: NO_STORE });
    }
    return Response.json({ error: "Geçersiz istek gövdesi." }, { status: 400, headers: NO_STORE });
  }

  if (libraryId && !getDb().prepare("SELECT 1 FROM libraries WHERE id = ?").get(libraryId)) {
    return Response.json({ error: "Kütüphane bulunamadı." }, { status: 404, headers: NO_STORE });
  }
  return Response.json(startScan(libraryId), { status: 202, headers: NO_STORE });
}
