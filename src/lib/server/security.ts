import { MediaError } from "@/lib/server/transcoder";

export const MAX_AUTH_BODY_BYTES = 64 * 1024;
export const MAX_JSON_BODY_BYTES = 256 * 1024;

export const MIN_USER_PASSWORD_LENGTH = 8;
export const MIN_ADMIN_PASSWORD_LENGTH = 12;

const COMMON_WEAK_PASSWORDS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "123456789012",
  "12341234",
  "11111111",
  "00000000",
  "87654321",
  "987654321",
  "password",
  "password1",
  "password123",
  "password1234",
  "qwerty123",
  "qwerty1234",
  "qwertyui",
  "qwertyuiop",
  "asdfghjk",
  "asdfghjkl",
  "zxcvbnm1",
  "admin123",
  "admin1234",
  "admin12345",
  "admin123456",
  "administrator",
  "nodeplay",
  "nodeplay123",
  "nodeplay1234",
  "welcome1",
  "welcome123",
  "letmein1",
  "letmein123",
  "iloveyou",
  "sunshine",
  "football",
  "baseball",
  "superman",
  "istanbul",
  "istanbul123",
  "fenerbahce",
  "galatasaray",
  "besiktas",
  "turkiye1",
  "turkiye123",
  "sifre123",
  "sifre1234",
  "parola123",
  "parola1234",
  "abc12345",
  "abcd1234",
  "a1b2c3d4",
  "passw0rd",
  "p@ssw0rd",
  "changeme",
  "test1234",
  "1q2w3e4r",
  "1qaz2wsx",
  "q1w2e3r4",
]);

const COMMON_WEAK_ROOTS = new Set([
  "password",
  "passwrd",
  "pass",
  "passwd",
  "qwerty",
  "qwertyui",
  "qwertyuiop",
  "asdf",
  "asdfgh",
  "asdfghjk",
  "asdfghjkl",
  "zxcvbn",
  "zxcvbnm",
  "admin",
  "administrator",
  "yonetici",
  "nodeplay",
  "welcome",
  "letmein",
  "iloveyou",
  "sunshine",
  "football",
  "baseball",
  "superman",
  "istanbul",
  "fenerbahce",
  "galatasaray",
  "besiktas",
  "turkiye",
  "sifre",
  "parola",
  "abc",
  "abcd",
  "abcde",
  "abcdef",
  "changeme",
  "test",
  "deneme",
  "user",
  "guest",
  "login",
]);

const SEQUENTIAL_PATTERNS = [
  "0123456789",
  "1234567890",
  "9876543210",
  "abcdefghijklmnopqrstuvwxyz",
  "qwertyuiopasdfghjklzxcvbnm",
];
export async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = MAX_AUTH_BODY_BYTES,
  options: { allowEmpty?: boolean } = {}
): Promise<T> {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new MediaError(413, "İstek gövdesi izin verilen sınırı aşıyor.");
    }
  }

  if (!request.body) {
    if (options.allowEmpty) return {} as T;
    throw new MediaError(400, "Geçersiz JSON istek gövdesi.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new MediaError(413, "İstek gövdesi izin verilen sınırı aşıyor.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    if (options.allowEmpty) return {} as T;
    throw new MediaError(400, "Geçersiz JSON istek gövdesi.");
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new MediaError(400, "Geçersiz JSON istek gövdesi.");
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError(400, "Geçersiz JSON istek gövdesi.");
  }
}

export function validatePasswordPolicy(
  password: unknown,
  role: "admin" | "user",
  username?: string | null
): { ok: true; password: string } | { ok: false; error: string } {
  const minLen = role === "admin" ? MIN_ADMIN_PASSWORD_LENGTH : MIN_USER_PASSWORD_LENGTH;

  if (typeof password !== "string" || password.length < minLen || password.length > 256) {
    return {
      ok: false,
      error:
        role === "admin"
          ? `Yönetici şifresi en az ${MIN_ADMIN_PASSWORD_LENGTH} karakter olmalıdır.`
          : `Şifre en az ${MIN_USER_PASSWORD_LENGTH} karakter olmalıdır.`,
    };
  }

  const normalized = password.trim().toLowerCase();
  const pureLetters = normalized.replace(/[^a-z]/g, "");
  const leetLetters = normalized
    .replace(/@/g, "a")
    .replace(/0/g, "o")
    .replace(/3/g, "e")
    .replace(/\$/g, "s")
    .replace(/[^a-z]/g, "");
  const alnumOnly = normalized.replace(/[^a-z0-9]/g, "");

  if (
    COMMON_WEAK_PASSWORDS.has(normalized) ||
    COMMON_WEAK_PASSWORDS.has(alnumOnly) ||
    (pureLetters.length > 0 && COMMON_WEAK_ROOTS.has(pureLetters)) ||
    (leetLetters.length > 0 && COMMON_WEAK_ROOTS.has(leetLetters)) ||
    (alnumOnly.length >= 6 && SEQUENTIAL_PATTERNS.some((seq) => seq.includes(alnumOnly)))
  ) {
    return {
      ok: false,
      error: "Bu şifre çok yaygın ve kolay tahmin edilebilir. Daha güçlü bir şifre seç.",
    };
  }

  if (/^(.)\1+$/.test(password)) {
    return {
      ok: false,
      error: "Şifre aynı karakterin tekrarından oluşamaz.",
    };
  }

  if (username && username.trim().length >= 3) {
    const lowerUser = username.trim().toLowerCase();
    if (normalized === lowerUser || alnumOnly === lowerUser.replace(/[^a-z0-9]/g, "")) {
      return {
        ok: false,
        error: "Şifre kullanıcı adıyla aynı olamaz.",
      };
    }
  }

  return { ok: true, password };
}
