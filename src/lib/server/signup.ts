import crypto from "node:crypto";
import { hashPassword } from "@/lib/server/auth";
import { getDb, getSetting, type UserRow } from "@/lib/server/db";
import { consumeRateLimit } from "@/lib/server/login-limit";
import { isMailReady, sendMail } from "@/lib/server/mail";
import { MIN_USER_PASSWORD_LENGTH, validatePasswordPolicy } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

export const MIN_PASSWORD_LENGTH = MIN_USER_PASSWORD_LENGTH;
export const OPEN_KEY = "registration_open";
const CODE_VALID_MS = 15 * 60_000;
const SIGNUP_KEPT_MS = 24 * 60 * 60_000;
const RESEND_WAIT_MS = 60_000;
const MAX_ATTEMPTS = 5;
const MAX_SENDS = 4;

const HOUR = 60 * 60_000;
const LIMITS = {
  address: { max: 5, windowMs: HOUR },
  email: { max: 4, windowMs: HOUR },
  everyone: { max: 80, windowMs: 24 * HOUR },
};

const NAME_RE = /^[\p{L}\p{M}]+(?:[ '’-][\p{L}\p{M}]+)*$/u;
const USERNAME_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N}._-]{1,30})[\p{L}\p{N}]$/u;
const EMAIL_RE = /^[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

interface SignupRow {
  id: string;
  first_name: string;
  last_name: string;
  username: string;
  email: string;
  password_hash: string;
  code_hash: string;
  code_expires_at: string;
  attempts: number;
  sends: number;
  sent_at: string;
  created_at: string;
}

export function takeAttempt(kind: keyof typeof LIMITS, key: string): void {
  const { max, windowMs } = LIMITS[kind];
  const result = consumeRateLimit(`signup:${kind}:${key}`, max, windowMs);
  if (!result.allowed) {
    throw new MediaError(429, "Çok fazla deneme yapıldı. Bir süre sonra tekrar dene.");
  }
}

export function isRegistrationOpen(): boolean {
  return isMailReady() && getSetting(OPEN_KEY) !== "0";
}

function requireOpen(): void {
  if (!isRegistrationOpen()) throw new MediaError(403, "Yeni üyelik şu an kapalı.");
}

const text = (value: unknown) => (typeof value === "string" ? value.trim().normalize("NFC") : "");

const usernameTaken = (username: string) =>
  getDb().prepare("SELECT 1 FROM users WHERE LOWER(username) = LOWER(?)").get(username) !== undefined;

export const codeHash = (id: string, code: string) => crypto.createHash("sha256").update(`${id} ${code}`).digest("hex");

export function matchesCode(id: string, code: unknown, hash: string): boolean {
  const given = Buffer.from(codeHash(id, text(code).replace(/\s/g, "")));
  const expected = Buffer.from(hash);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export function normalizeEmail(value: unknown): string | null {
  const email = text(value).toLowerCase();
  return email.length <= 200 && EMAIL_RE.test(email) ? email : null;
}

function publicSignup(row: Pick<SignupRow, "id" | "email" | "sends">) {
  return { signupId: row.id, email: row.email, resendSeconds: row.sends < MAX_SENDS ? RESEND_WAIT_MS / 1000 : null };
}

export async function startSignup(input: Record<string, unknown>, address: string) {
  requireOpen();
  takeAttempt("address", address);

  const firstName = text(input.firstName);
  const lastName = text(input.lastName);
  const username = text(input.username);
  const email = normalizeEmail(input.email);
  if (firstName.length > 40 || !NAME_RE.test(firstName)) throw new MediaError(400, "Adını yalnızca harflerle yaz.");
  if (lastName.length > 40 || !NAME_RE.test(lastName)) throw new MediaError(400, "Soyadını yalnızca harflerle yaz.");
  if (!USERNAME_RE.test(username)) {
    throw new MediaError(400, "Kullanıcı adı 3–32 karakter olmalı; harf, rakam, nokta, tire ve alt çizgi kullanabilirsin.");
  }
  if (!email) throw new MediaError(400, "Geçerli bir e-posta adresi yaz.");

  const pwCheck = validatePasswordPolicy(input.password, "user", username);
  if (!pwCheck.ok) throw new MediaError(400, pwCheck.error);
  if (pwCheck.password !== input.passwordRepeat) throw new MediaError(400, "Şifreler birbiriyle eşleşmiyor.");

  const db = getDb();
  db.prepare("DELETE FROM signups WHERE created_at < ?").run(new Date(Date.now() - SIGNUP_KEPT_MS).toISOString());
  const now = new Date().toISOString();
  const id = crypto.randomBytes(24).toString("hex");
  const row: SignupRow = {
    id,
    first_name: firstName,
    last_name: lastName,
    username,
    email,
    password_hash: hashPassword(pwCheck.password),
    code_hash: "",
    code_expires_at: now,
    attempts: 0,
    sends: 0,
    sent_at: now,
    created_at: now,
  };
  db.prepare(
    `INSERT INTO signups (id, first_name, last_name, username, email, password_hash, code_hash,
                          code_expires_at, attempts, sends, sent_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.first_name, row.last_name, row.username, row.email, row.password_hash, row.code_hash,
    row.code_expires_at, row.attempts, row.sends, row.sent_at, row.created_at,
  );
  try {
    return publicSignup(await sendCode(row));
  } catch (error) {
    db.prepare("DELETE FROM signups WHERE id = ?").run(row.id);
    throw error;
  }
}

async function sendCode(row: SignupRow): Promise<SignupRow> {
  takeAttempt("email", row.email);
  takeAttempt("everyone", "");
  const db = getDb();
  const next = { ...row, sends: row.sends + 1 };
  const owner = db.prepare("SELECT username FROM users WHERE email = ?").get(row.email) as { username: string } | undefined;
  const now = Date.now();
  const code = owner ? null : String(crypto.randomInt(1_000_000)).padStart(6, "0");
  db.prepare(
    "UPDATE signups SET code_hash = ?, code_expires_at = ?, attempts = 0, sends = ?, sent_at = ? WHERE id = ?",
  ).run(
    code ? codeHash(row.id, code) : "",
    new Date(now + CODE_VALID_MS).toISOString(),
    next.sends,
    new Date(now).toISOString(),
    row.id,
  );
  if (code) {
    await sendMail({
      to: row.email,
      subject: `${code} NodePlay doğrulama kodun`,
      heading: `Merhaba ${row.first_name}, kodun hazır`,
      code,
      lines: [
        "Üyeliğini tamamlamak için bu kodu NodePlay'e yaz. Kod 15 dakika geçerli.",
        "Bu üyeliği sen istemediysen maili yok sayabilirsin.",
      ],
    });
  } else {
    await sendMail({
      to: row.email,
      subject: "Zaten bir NodePlay hesabın var",
      heading: "Zaten üyesin",
      lines: [
        `Bu e-posta adresiyle yeniden üye olunmak istendi, ama adres "${owner?.username}" hesabına bağlı. O kullanıcı adıyla giriş yapabilirsin.`,
        "Şifreni hatırlamıyorsan giriş ekranındaki “Şifremi unuttum”u kullan. Bunu sen yapmadıysan maili yok sayabilirsin.",
      ],
    });
  }
  return next;
}

function requireSignup(id: unknown): SignupRow {
  const row =
    typeof id === "string"
      ? (getDb().prepare("SELECT * FROM signups WHERE id = ?").get(id) as unknown as SignupRow | undefined)
      : undefined;
  if (!row || Date.parse(row.created_at) < Date.now() - SIGNUP_KEPT_MS) {
    throw new MediaError(410, "Üyelik isteğinin süresi doldu. Formu yeniden doldur.");
  }
  return row;
}

export async function resendCode(id: unknown) {
  requireOpen();
  const row = requireSignup(id);
  if (row.sends >= MAX_SENDS) throw new MediaError(429, "Bu istek için daha fazla kod gönderilemiyor. Formu yeniden doldur.");
  if (Date.now() - Date.parse(row.sent_at) < RESEND_WAIT_MS) {
    throw new MediaError(429, "Yeni kod istemek için biraz bekle.");
  }
  return publicSignup(await sendCode(row));
}

export function completeSignup(id: unknown, code: unknown): UserRow {
  requireOpen();
  const row = requireSignup(id);
  const db = getDb();
  if (row.attempts >= MAX_ATTEMPTS) throw new MediaError(429, "Çok fazla yanlış kod girildi. Yeni kod iste.");
  if (Date.parse(row.code_expires_at) < Date.now()) throw new MediaError(410, "Kodun süresi doldu. Yeni kod iste.");
  if (!matchesCode(row.id, code, row.code_hash)) {
    db.prepare("UPDATE signups SET attempts = attempts + 1 WHERE id = ?").run(row.id);
    throw new MediaError(400, "Kod yanlış. Maildeki 6 haneyi kontrol et.");
  }
  if (usernameTaken(row.username)) {
    db.prepare("DELETE FROM signups WHERE id = ?").run(row.id);
    throw new MediaError(409, "Bu kullanıcı adı alınmış. Formu başka bir kullanıcı adıyla yeniden doldur.");
  }

  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, is_disabled, first_name, last_name, email,
                          awaiting_approval, created_at, updated_at)
       VALUES (?, ?, ?, 'user', 0, ?, ?, ?, '1', ?, ?)`,
    ).run(
      userId, row.username, row.password_hash, row.first_name, row.last_name, row.email,
      now, now,
    );
    db.prepare("DELETE FROM signups WHERE email = ?").run(row.email);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    if (/UNIQUE/.test(String(error))) throw new MediaError(409, "Bu kullanıcı adı ya da e-posta bu sırada kaydoldu.");
    throw error;
  }
  return db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as unknown as UserRow;
}
