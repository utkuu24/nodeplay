import crypto from "node:crypto";
import { recordAudit } from "@/lib/server/audit";
import { hashPassword, revokeUserSessions } from "@/lib/server/auth";
import { getDb, type UserRole } from "@/lib/server/db";
import { isMailReady, sendMail } from "@/lib/server/mail";
import { validatePasswordPolicy } from "@/lib/server/security";
import { codeHash, matchesCode, normalizeEmail, takeAttempt } from "@/lib/server/signup";
import { MediaError } from "@/lib/server/transcoder";

const CODE_VALID_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5;

interface ResetRow {
  id: string;
  user_id: string | null;
  code_hash: string;
  attempts: number;
  created_at: string;
}

export function startReset(emailInput: unknown, address: string): { resetId: string } {
  if (!isMailReady()) throw new MediaError(503, "Şifre yenileme şu an kapalı. Yöneticiye ulaş.");
  takeAttempt("address", `reset ${address}`);
  const email = normalizeEmail(emailInput);
  if (!email) throw new MediaError(400, "Geçerli bir e-posta adresi yaz.");
  takeAttempt("email", `reset ${email}`);

  const db = getDb();
  const now = Date.now();
  db.prepare("DELETE FROM password_resets WHERE created_at < ?").run(new Date(now - CODE_VALID_MS).toISOString());
  const user = db.prepare("SELECT id, username FROM users WHERE email = ?").get(email) as
    | { id: string; username: string }
    | undefined;
  if (user) takeAttempt("everyone", "");

  const id = crypto.randomBytes(24).toString("hex");
  const code = String(crypto.randomInt(1_000_000)).padStart(6, "0");
  if (user) db.prepare("DELETE FROM password_resets WHERE user_id = ?").run(user.id);
  db.prepare("INSERT INTO password_resets (id, user_id, code_hash, attempts, created_at) VALUES (?, ?, ?, 0, ?)").run(
    id, user?.id ?? null, user ? codeHash(id, code) : "", new Date(now).toISOString(),
  );
  if (user) {
    sendMail({
      to: email,
      subject: `${code} NodePlay şifre yenileme kodun`,
      heading: "Şifreni yenile",
      code,
      lines: [
        `"${user.username}" hesabına yeni şifre belirlemek için bu kodu NodePlay'e yaz. Kod 15 dakika geçerli.`,
        "Bunu sen istemediysen maili yok say; şifren değişmez. Kodu kimseyle paylaşma.",
      ],
    }).catch((error: unknown) => console.error("[reset]", error instanceof Error ? error.message : error));
  }
  return { resetId: id };
}

export function completeReset(input: Record<string, unknown>, request?: Request): { username: string } {
  const db = getDb();
  const row =
    typeof input.resetId === "string"
      ? (db.prepare("SELECT * FROM password_resets WHERE id = ?").get(input.resetId) as unknown as ResetRow | undefined)
      : undefined;
  if (!row || Date.parse(row.created_at) < Date.now() - CODE_VALID_MS) {
    throw new MediaError(410, "Kodun süresi doldu. Yeni kod iste.");
  }
  if (row.attempts >= MAX_ATTEMPTS) throw new MediaError(429, "Çok fazla yanlış kod girildi. Yeni kod iste.");
  if (!row.user_id || !matchesCode(row.id, input.code, row.code_hash)) {
    db.prepare("UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?").run(row.id);
    throw new MediaError(400, "Kod yanlış. Maildeki 6 haneyi kontrol et.");
  }

  const target = db.prepare("SELECT username, role FROM users WHERE id = ?").get(row.user_id) as {
    username: string;
    role: UserRole;
  };
  const pwCheck = validatePasswordPolicy(input.password, target.role, target.username);
  if (!pwCheck.ok) throw new MediaError(400, pwCheck.error);
  if (pwCheck.password !== input.passwordRepeat) throw new MediaError(400, "Şifreler birbiriyle eşleşmiyor.");

  db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(
    hashPassword(pwCheck.password),
    new Date().toISOString(),
    row.user_id,
  );
  db.prepare("DELETE FROM password_resets WHERE user_id = ?").run(row.user_id);
  revokeUserSessions(row.user_id);
  recordAudit({
    request,
    actorId: row.user_id,
    actorUsername: target.username,
    action: "user.password_reset",
    targetType: "user",
    targetId: row.user_id,
    targetLabel: target.username,
  });
  return { username: target.username };
}
