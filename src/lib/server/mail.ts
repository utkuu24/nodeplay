import nodemailer from "nodemailer";
import { getSetting } from "@/lib/server/db";
import { getSecretSetting, hasSecretSetting } from "@/lib/server/secrets";
import { MediaError } from "@/lib/server/transcoder";

export const MAIL_KEYS = {
  host: "mail_host",
  port: "mail_port",
  username: "mail_username",
  password: "mail_password",
  from: "mail_from",
} as const;

export const MAIL_DEFAULTS = {
  host: process.env.NODEPLAY_MAIL_HOST || "smtp.resend.com",
  port: process.env.NODEPLAY_MAIL_PORT || "465",
  username: process.env.NODEPLAY_MAIL_USER || "resend",
  from: process.env.NODEPLAY_MAIL_FROM || "noreply@example.com",
};

const TIMEOUT_MS = 15_000;

export function mailSettings() {
  const read = (key: keyof typeof MAIL_DEFAULTS) => getSetting(MAIL_KEYS[key])?.trim() || MAIL_DEFAULTS[key];
  return { host: read("host"), port: read("port"), username: read("username"), from: read("from") };
}

export function isMailReady(): boolean {
  return hasSecretSetting(MAIL_KEYS.password);
}

export async function sendMail(message: { to: string; subject: string; heading: string; lines: string[]; code?: string }) {
  const password = getSecretSetting(MAIL_KEYS.password);
  if (!password) throw new MediaError(503, "Mail gönderimi henüz ayarlanmamış.");
  const { host, port, username, from } = mailSettings();
  const transport = nodemailer.createTransport({
    host,
    port: Number(port),
    secure: Number(port) === 465,
    requireTLS: process.env.NODEPLAY_MAIL_PLAINTEXT !== "1",
    auth: { user: username, pass: password },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    await transport.sendMail({
      from: { name: "NodePlay", address: from },
      to: { name: "", address: message.to },
      subject: message.subject,
      text: [message.heading, "", ...(message.code ? [message.code, ""] : []), ...message.lines].join("\n"),
      html: page(message),
    });
  } catch (error) {
    const { code, responseCode } = error as { code?: string; responseCode?: number };
    console.error("[mail]", code ?? "ERR", responseCode ?? "");
    if (code === "EAUTH") throw new MediaError(502, "Mail servisi kullanıcı adını ya da anahtarı kabul etmedi.");
    if (code === "EENVELOPE" || code === "EMESSAGE") {
      throw new MediaError(502, "Mail servisi bu gönderimi kabul etmedi. Alan adı doğrulanmış mı?");
    }
    throw new MediaError(502, "Mail şu an gönderilemiyor. Biraz sonra tekrar dene.");
  } finally {
    transport.close();
  }
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page({ heading, lines, code }: { heading: string; lines: string[]; code?: string }): string {
  const paragraphs = lines
    .map((line) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#a9acb6">${escapeHtml(line)}</p>`)
    .join("");
  return `<!doctype html><html lang="tr"><body style="margin:0;padding:32px 16px;background:#0b0c10;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif">
<div style="max-width:440px;margin:0 auto;padding:28px;background:#15171d;border:1px solid #2a2d36;border-radius:18px">
<p style="margin:0 0 20px;font-size:14px;font-weight:600;color:#c8a97e">NodePlay</p>
<h1 style="margin:0 0 16px;font-size:21px;color:#f5f0e6">${escapeHtml(heading)}</h1>
${code ? `<p style="margin:0 0 18px;padding:16px;text-align:center;font-size:32px;font-weight:700;letter-spacing:8px;color:#f5f0e6;background:#0b0c10;border-radius:12px">${code}</p>` : ""}
${paragraphs}</div></body></html>`;
}
