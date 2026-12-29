import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDbPath, getSetting, setSetting } from "@/lib/server/db";

const PREFIX = "enc:v1:";
const KEY_FILENAME = "settings.key";

export const SECRET_SETTING_KEYS = [
  "mail_password",
  "opensubtitles_api_key",
  "opensubtitles_password",
  "tmdb_api_key",
] as const;

export function getKeyDir(): string {
  const configured = process.env.NODEPLAY_KEY_DIR?.trim();
  if (configured) return configured;
  return path.join(/* turbopackIgnore: true */ path.dirname(getDbPath()), "keys");
}

function ensureKeyDir(): string {
  const dir = getKeyDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
  return dir;
}

function loadOrCreateSettingsKey(): Buffer {
  const file = path.join(ensureKeyDir(), KEY_FILENAME);
  if (fs.existsSync(file)) {
    const key = fs.readFileSync(file);
    if (key.length === 32) return key;
  }
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Ignore.
  }
  return fresh;
}

function encryptSecret(name: string, plaintext: string): string {
  const key = loadOrCreateSettingsKey();
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(name, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64");
}

function decryptSecret(name: string, stored: string): string {
  const file = path.join(getKeyDir(), KEY_FILENAME);
  if (!fs.existsSync(file)) return "";
  try {
    const key = fs.readFileSync(file);
    const bytes = Buffer.from(stored.slice(PREFIX.length), "base64");
    if (bytes.length < 28) return "";
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(name, "utf8"));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function setSecretSetting(key: string, value: string): void {
  if (!value) {
    setSetting(key, "");
    return;
  }
  setSetting(key, encryptSecret(key, value));
}

export function getSecretSetting(key: string): string {
  const raw = getSetting(key);
  if (!raw) return "";
  if (raw.startsWith(PREFIX)) {
    return decryptSecret(key, raw);
  }
  try {
    setSetting(key, encryptSecret(key, raw));
  } catch {
    // If key dir isn't writable (e.g. read-only test), still return value.
  }
  return raw;
}

export function hasSecretSetting(key: string): boolean {
  return getSecretSetting(key).length > 0;
}

export function migratePlaintextSecrets(): void {
  for (const key of SECRET_SETTING_KEYS) {
    void getSecretSetting(key);
  }
}
