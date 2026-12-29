import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/server/auth";
import {
  cancelJob,
  confirmMerge,
  getMergeStatus,
  startComparison,
  startMerge,
  undoMerge,
} from "@/lib/server/merge";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  return reply(await getMergeStatus());
}

export async function POST(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  try {
    const body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
    switch (body.action) {
      case "compare":
        await startComparison(body.targetId, body.dubId);
        break;
      case "merge":
        await startMerge({
          targetId: body.targetId,
          dubId: body.dubId,
          originalLanguage: body.originalLanguage,
          shift: body.shift,
        });
        break;
      case "cancel":
        cancelJob();
        break;
      case "confirm":
        await confirmMerge(body.id);
        break;
      case "undo":
        await undoMerge(body.id);
        break;
      default:
        return reply({ error: "Geçersiz istek." }, 400);
    }
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    console.error("[merge]", error);
    return reply({ error: "İşlem tamamlanamadı." }, 500);
  }
  return reply(await getMergeStatus());
}
