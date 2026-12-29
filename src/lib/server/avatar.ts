import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { getDb, getDbPath, type UserRow } from "@/lib/server/db";

const AVATAR_SIZE = 512;
const MAX_PIXELS = 50_000_000;
const ALLOWED_FORMATS = new Set(["jpeg", "png", "webp"]);

export class InvalidImageError extends Error {}

export function avatarPath(userId: string, tag: string): string {
  return path.join(path.dirname(getDbPath()), "avatars", `${userId}-${tag}.jpg`);
}

export function findAvatarTag(userId: string): string | null {
  const row = getDb().prepare("SELECT avatar_tag FROM users WHERE id = ?").get(userId) as unknown as
    | Pick<UserRow, "avatar_tag">
    | undefined;
  return row?.avatar_tag ?? null;
}

async function replaceTag(userId: string, tag: string | null): Promise<boolean> {
  const previous = findAvatarTag(userId);
  const { changes } = getDb().prepare("UPDATE users SET avatar_tag = ? WHERE id = ?").run(tag, userId);
  if (previous) await deleteAvatarFile(userId, previous);
  return Number(changes) > 0;
}

export async function deleteAvatarFile(userId: string, tag: string): Promise<void> {
  await fs.rm(avatarPath(userId, tag), { force: true }).catch((error: unknown) => {
    console.error("[NodePlay] avatar:", error);
  });
}

async function normalizeImage(data: Buffer): Promise<Buffer> {
  try {
    const image = sharp(data, { limitInputPixels: MAX_PIXELS });
    const { format } = await image.metadata();
    if (!ALLOWED_FORMATS.has(format)) throw new Error(`unsupported format: ${format}`);
    return await image
      .rotate()
      .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: "cover", position: "centre" })
      .flatten({ background: "#14161A" })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    throw new InvalidImageError("Bu dosya geçerli bir fotoğraf değil. JPEG, PNG veya WebP seç.");
  }
}

export async function saveAvatar(userId: string, data: Buffer): Promise<string | null> {
  const image = await normalizeImage(data);
  const tag = crypto.randomBytes(8).toString("hex");
  const target = avatarPath(userId, tag);
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.writeFile(target, image);
    if (await replaceTag(userId, tag)) return tag;
  } catch (error) {
    await fs.rm(target, { force: true });
    throw error;
  }
  await fs.rm(target, { force: true });
  return null;
}

export async function removeAvatar(userId: string): Promise<void> {
  await replaceTag(userId, null);
}
