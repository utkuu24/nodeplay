import type { NextRequest } from "next/server";
import { loginClientKey } from "@/lib/server/login-limit";
import { completeReset, startReset } from "@/lib/server/password-reset";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
    if (body.action === "start") return reply(startReset(body.email, loginClientKey(request)));
    if (body.action === "finish") return reply(completeReset(body, request));
    return reply({ error: "Geçersiz istek." }, 400);
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    console.error("[forgot]", error);
    return reply({ error: "İşlem tamamlanamadı. Biraz sonra tekrar dene." }, 500);
  }
}
