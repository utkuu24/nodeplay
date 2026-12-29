import type { NextRequest } from "next/server";
import { resolveRequestAuth } from "@/lib/server/auth";
import { avatarPath, findAvatarTag, InvalidImageError, removeAvatar, saveAvatar } from "@/lib/server/avatar";
import { MediaError, serveFile } from "@/lib/server/transcoder";

type RouteContext = { params: Promise<{ id: string }> };

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

const unauthorized = () => reply({ error: "Oturum açman gerekiyor." }, 401);
const forbidden = () => reply({ error: "Bu işlem için yetkin yok." }, 403);

async function readLimited(request: Request): Promise<Buffer | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPLOAD_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = resolveRequestAuth(request);
  if (!auth) return unauthorized();
  const { id } = await context.params;
  if (auth.user.id !== id && auth.user.role !== "admin") return forbidden();
  const tag = findAvatarTag(id);
  if (!tag) return reply({ error: "Fotoğraf yok." }, 404);
  const isCurrent = request.nextUrl.searchParams.get("v") === tag;
  try {
    return await serveFile(request, avatarPath(id, tag), {
      contentType: "image/jpeg",
      cacheControl: isCurrent ? "private, max-age=31536000, immutable" : "private, no-cache",
    });
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    throw error;
  }
}

export async function PUT(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = resolveRequestAuth(request);
  if (!auth) return unauthorized();
  const { id } = await context.params;
  if (auth.user.id !== id) return forbidden();
  const data = await readLimited(request);
  if (!data) return reply({ error: "Fotoğraf çok büyük (en fazla 10 MB)." }, 413);
  try {
    const avatarTag = await saveAvatar(id, data);
    return avatarTag ? reply({ avatarTag }) : reply({ error: "Kullanıcı bulunamadı." }, 404);
  } catch (error) {
    if (error instanceof InvalidImageError) return reply({ error: error.message }, 415);
    console.error("[NodePlay] avatar:", error);
    return reply({ error: "Fotoğraf kaydedilemedi." }, 500);
  }
}

export async function DELETE(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = resolveRequestAuth(request);
  if (!auth) return unauthorized();
  const { id } = await context.params;
  if (auth.user.id !== id && auth.user.role !== "admin") return forbidden();
  await removeAvatar(id);
  return reply({ avatarTag: null });
}
