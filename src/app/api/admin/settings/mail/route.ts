import type { NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import { getSetting, setSetting } from "@/lib/server/db";
import { isMailReady, MAIL_KEYS, mailSettings, sendMail } from "@/lib/server/mail";
import { setSecretSetting } from "@/lib/server/secrets";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { OPEN_KEY } from "@/lib/server/signup";
import { MediaError } from "@/lib/server/transcoder";

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

const state = () => ({ ...mailSettings(), hasPassword: isMailReady(), open: getSetting(OPEN_KEY) !== "0" });

export async function GET(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  return guard.ok ? reply(state()) : guard.response;
}

export async function PUT(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody<Record<string, unknown>>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    return reply({ error: "Geçersiz istek." }, 400);
  }

  const changes: [string, string][] = [];
  for (const [field, key] of Object.entries(MAIL_KEYS)) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) {
      return reply({ error: "Geçersiz mail ayarı." }, 400);
    }
    const clean = value.trim();
    if (field === "port" && !(Number.isInteger(Number(clean)) && Number(clean) > 0 && Number(clean) < 65536)) {
      return reply({ error: "Geçersiz port." }, 400);
    }
    if (field === "from" && !/^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(clean)) {
      return reply({ error: "Gönderen adresi geçersiz." }, 400);
    }
    changes.push([key, clean]);
  }
  if (body.open !== undefined) changes.push([OPEN_KEY, body.open === true ? "1" : "0"]);
  for (const [key, value] of changes) {
    if (key === MAIL_KEYS.password) setSecretSetting(key, value);
    else setSetting(key, value);
  }

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "settings.mail_updated",
    targetType: "settings",
    details: changes.map(([k]) => k).join(", "),
  });

  if (body.testTo === undefined) return reply(state());
  if (typeof body.testTo !== "string" || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[a-z]{2,}$/i.test(body.testTo.trim())) {
    return reply({ error: "Deneme maili için geçerli bir adres yaz." }, 400);
  }
  try {
    await sendMail({
      to: body.testTo.trim(),
      subject: "NodePlay deneme maili",
      heading: "Mail gönderimi çalışıyor",
      lines: ["Bu maili gördüysen üyelik doğrulama kodları da ulaşacak. Spam klasörüne düştüyse “spam değil” olarak işaretle."],
    });
    return reply(state());
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    throw error;
  }
}
