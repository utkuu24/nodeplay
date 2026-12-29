import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import { addOnlineMovie, listOnlineMedia } from "@/lib/server/online-media";
import { updateRequestStatus } from "@/lib/server/requests";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  return NextResponse.json(
    { items: listOnlineMedia() },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  try {
    const body = await readJsonBody<{
      url?: unknown;
      title?: unknown;
      year?: unknown;
      overview?: unknown;
      requestId?: unknown;
    }>(request, MAX_AUTH_BODY_BYTES);

    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url || url.length > 500) {
      return NextResponse.json(
        { error: "Geçerli bir YouTube veya Internet Archive bağlantısı yaz." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawYear =
      body.year !== undefined && body.year !== null && body.year !== ""
        ? Number(body.year)
        : null;
    const year =
      rawYear !== null && Number.isInteger(rawYear) && rawYear >= 1880 && rawYear <= 2100
        ? rawYear
        : null;

    const item = await addOnlineMovie({
      url,
      title: typeof body.title === "string" ? body.title : null,
      year,
      overview: typeof body.overview === "string" ? body.overview : null,
    });

    if (typeof body.requestId === "string" && body.requestId.trim()) {
      updateRequestStatus(body.requestId.trim(), "added");
    }

    recordAudit({
      request,
      actorId: guard.auth.user.id,
      actorUsername: guard.auth.user.username,
      action: "online_media.created",
      targetType: "media_item",
      targetId: item.id,
      targetLabel: item.title,
      details: `${item.sourceKind}:${item.externalId}`,
    });

    return NextResponse.json(
      { item },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[admin/online]", error);
    return NextResponse.json(
      { error: "Çevrimiçi film eklenemedi." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
