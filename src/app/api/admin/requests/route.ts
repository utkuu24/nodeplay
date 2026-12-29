import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/server/auth";
import { listAdminRequests } from "@/lib/server/requests";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;

  return NextResponse.json(
    { requests: listAdminRequests() },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
