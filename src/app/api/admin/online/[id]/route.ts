import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import { deleteOnlineMedia } from "@/lib/server/online-media";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

type RouteContext = { params: Promise<{ id: string }> };

export async function DELETE(
  request: NextRequest,
  context: RouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  const { id } = await context.params;
  const result = deleteOnlineMedia(id);
  if (!result.deleted) {
    return NextResponse.json(
      { error: "Çevrimiçi içerik bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "online_media.deleted",
    targetType: "media_item",
    targetId: id,
    targetLabel: result.title ?? id,
  });

  return NextResponse.json(
    { deleted: true, id },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
