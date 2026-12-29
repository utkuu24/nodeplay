import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import { deleteRequest, updateRequestStatus, type RequestStatus } from "@/lib/server/requests";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const VALID_STATUSES: ReadonlySet<string> = new Set(["pending", "added", "rejected"]);

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(
  request: NextRequest,
  context: RouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  const { id } = await context.params;
  let body: { status?: unknown; adminNote?: unknown };
  try {
    body = await readJsonBody<{ status?: unknown; adminNote?: unknown }>(
      request,
      MAX_AUTH_BODY_BYTES
    );
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      { error: "Geçersiz istek gövdesi." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (typeof body.status !== "string" || !VALID_STATUSES.has(body.status)) {
    return NextResponse.json(
      { error: "Geçersiz istek durumu." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const updated = updateRequestStatus(
    id,
    body.status as RequestStatus,
    typeof body.adminNote === "string" ? body.adminNote : null
  );
  if (!updated) {
    return NextResponse.json(
      { error: "İstek bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "request.updated",
    targetType: "media_request",
    targetId: id,
    targetLabel: updated.title,
    details: `status=${updated.status}`,
  });

  return NextResponse.json(
    { request: updated },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function DELETE(
  request: NextRequest,
  context: RouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  const { id } = await context.params;
  const result = deleteRequest(id);
  if (!result.deleted) {
    return NextResponse.json(
      { error: "İstek bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "request.deleted",
    targetType: "media_request",
    targetId: id,
    targetLabel: result.title ?? id,
  });

  return NextResponse.json(
    { deleted: true, id },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
