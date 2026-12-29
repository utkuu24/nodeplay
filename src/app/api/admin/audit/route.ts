import { NextResponse, type NextRequest } from "next/server";
import { listAuditLogs } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "100");
  const limit = Number.isFinite(limitParam) ? limitParam : 100;
  return NextResponse.json(
    { logs: listAuditLogs(limit) },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
