import type { NextRequest } from "next/server";
import { clientIp } from "@/lib/server/client-ip";
import { getDb } from "@/lib/server/db";

const LOGIN_ACCOUNT_MAX = 20;
const LOGIN_PAIR_MAX = 5;
const LOGIN_IP_MAX = 15;
const LOGIN_COOLDOWN_MS = 15 * 60 * 1000;

const STEPUP_USER_MAX = 5;
const STEPUP_IP_MAX = 10;
const STEPUP_COOLDOWN_MS = 15 * 60 * 1000;

let pruneCounter = 0;

function maybePrune(now: number): void {
  pruneCounter += 1;
  if (pruneCounter % 100 !== 0) return;
  try {
    getDb().prepare("DELETE FROM rate_limits WHERE reset_at <= ?").run(now);
  } catch {
    // Non-critical housekeeping.
  }
}

export function loginClientKey(request: NextRequest | Request): string {
  const ip = clientIp(request) ?? "direct";
  if (ip.includes(":") && !ip.includes(".")) {
    const [head, tail = ""] = ip.split("::");
    const start = head ? head.split(":") : [];
    const end = tail ? tail.split(":") : [];
    const gap = ip.includes("::") ? Math.max(0, 8 - start.length - end.length) : 0;
    return [...start, ...Array<string>(gap).fill("0"), ...end].slice(0, 4).join(":");
  }
  return ip;
}

function readBucket(bucket: string, now: number): { count: number; resetAt: number } | null {
  const row = getDb()
    .prepare("SELECT count, reset_at FROM rate_limits WHERE bucket = ? LIMIT 1")
    .get(bucket) as unknown as { count: number; reset_at: number } | undefined;
  if (!row) return null;
  if (row.reset_at <= now) {
    getDb().prepare("DELETE FROM rate_limits WHERE bucket = ?").run(bucket);
    return null;
  }
  return { count: Number(row.count), resetAt: Number(row.reset_at) };
}

function incrementBucket(bucket: string, windowMs: number, now: number): number {
  maybePrune(now);
  const db = getDb();
  const existing = readBucket(bucket, now);
  const nextCount = existing ? existing.count + 1 : 1;
  const resetAt = existing ? existing.resetAt : now + windowMs;
  db.prepare(
    `INSERT INTO rate_limits (bucket, count, reset_at)
     VALUES (?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at`
  ).run(bucket, nextCount, resetAt);
  return nextCount;
}

function incrementRollingBucket(bucket: string, windowMs: number, now: number): number {
  maybePrune(now);
  const db = getDb();
  const existing = readBucket(bucket, now);
  const nextCount = existing ? existing.count + 1 : 1;
  const resetAt = now + windowMs;
  db.prepare(
    `INSERT INTO rate_limits (bucket, count, reset_at)
     VALUES (?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at`
  ).run(bucket, nextCount, resetAt);
  return nextCount;
}

function deleteBucket(bucket: string): void {
  getDb().prepare("DELETE FROM rate_limits WHERE bucket = ?").run(bucket);
}

function cooldownFor(bucket: string, max: number, now: number): number {
  const rec = readBucket(bucket, now);
  if (!rec || rec.count < max) return 0;
  return Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
}

function normUser(username: string): string {
  return username.trim().toLowerCase().slice(0, 80);
}

export function loginCooldownSeconds(clientKey: string, username?: string, now = Date.now()): number {
  const waits = [cooldownFor(`login:ip:${clientKey}`, LOGIN_IP_MAX, now)];
  if (username) {
    const user = normUser(username);
    waits.push(
      cooldownFor(`login:acct:${user}`, LOGIN_ACCOUNT_MAX, now),
      cooldownFor(`login:pair:${clientKey}:${user}`, LOGIN_PAIR_MAX, now)
    );
  }
  return Math.max(...waits);
}

export function recordLoginFailure(clientKey: string, username?: string, now = Date.now()): void {
  incrementRollingBucket(`login:ip:${clientKey}`, LOGIN_COOLDOWN_MS, now);
  if (username) {
    const user = normUser(username);
    incrementRollingBucket(`login:acct:${user}`, LOGIN_COOLDOWN_MS, now);
    incrementRollingBucket(`login:pair:${clientKey}:${user}`, LOGIN_COOLDOWN_MS, now);
  }
}

export function clearLoginFailures(clientKey: string, username?: string): void {
  if (!username) return;
  const user = normUser(username);
  deleteBucket(`login:acct:${user}`);
  deleteBucket(`login:pair:${clientKey}:${user}`);
}

export function stepupCooldownSeconds(adminUserId: string, clientKey: string, now = Date.now()): number {
  return Math.max(
    cooldownFor(`stepup:user:${adminUserId}`, STEPUP_USER_MAX, now),
    cooldownFor(`stepup:ip:${clientKey}`, STEPUP_IP_MAX, now)
  );
}

export function recordStepupFailure(adminUserId: string, clientKey: string, now = Date.now()): void {
  incrementRollingBucket(`stepup:user:${adminUserId}`, STEPUP_COOLDOWN_MS, now);
  incrementRollingBucket(`stepup:ip:${clientKey}`, STEPUP_COOLDOWN_MS, now);
}

export function clearStepupFailures(adminUserId: string): void {
  deleteBucket(`stepup:user:${adminUserId}`);
}

export function consumeRateLimit(
  bucket: string,
  max: number,
  windowMs: number,
  now = Date.now()
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const existing = readBucket(bucket, now);
  if (existing && existing.count >= max) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  incrementBucket(bucket, windowMs, now);
  return { allowed: true };
}
