import { clientIp } from "@/lib/server/client-ip";
import { getDb } from "@/lib/server/db";

const RETENTION_DAYS = 180;
const MAX_ROWS = 5_000;

export interface AuditEntryInput {
  request?: Request;
  actorId?: string | null;
  actorUsername?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  details?: string | null;
}

export interface AuditLogDto {
  id: number;
  createdAt: string;
  actorId: string | null;
  actorUsername: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  targetLabel: string | null;
  ip: string | null;
  details: string | null;
}

function sanitizeText(value: string | null | undefined, max = 300): string | null {
  if (!value) return null;
  const clean = value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);
  return clean || null;
}

let writeCounter = 0;

export function recordAudit(entry: AuditEntryInput): void {
  try {
    const db = getDb();
    const now = new Date().toISOString();
    const ip = entry.request ? clientIp(entry.request) : null;
    db.prepare(
      `INSERT INTO audit_logs
         (created_at, actor_id, actor_username, action, target_type, target_id, target_label, ip, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      now,
      entry.actorId ?? null,
      sanitizeText(entry.actorUsername, 80),
      sanitizeText(entry.action, 80) ?? "unknown",
      sanitizeText(entry.targetType, 40),
      sanitizeText(entry.targetId, 120),
      sanitizeText(entry.targetLabel, 160),
      sanitizeText(ip, 45),
      sanitizeText(entry.details, 400)
    );

    writeCounter += 1;
    if (writeCounter % 50 === 0) {
      const cutoff = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString();
      db.prepare("DELETE FROM audit_logs WHERE created_at < ?").run(cutoff);
      db.prepare(
        `DELETE FROM audit_logs WHERE id NOT IN (
           SELECT id FROM audit_logs ORDER BY id DESC LIMIT ?
         )`
      ).run(MAX_ROWS);
    }
  } catch (error) {
    console.error("[audit] log write failed:", error instanceof Error ? error.message : error);
  }
}

export function listAuditLogs(limit = 100): AuditLogDto[] {
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
  const rows = getDb()
    .prepare(
      `SELECT id, created_at, actor_id, actor_username, action, target_type, target_id, target_label, ip, details
       FROM audit_logs
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit) as unknown as {
      id: number;
      created_at: string;
      actor_id: string | null;
      actor_username: string | null;
      action: string;
      target_type: string | null;
      target_id: string | null;
      target_label: string | null;
      ip: string | null;
      details: string | null;
    }[];

  return rows.map((row) => ({
    id: Number(row.id),
    createdAt: row.created_at,
    actorId: row.actor_id,
    actorUsername: row.actor_username,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    targetLabel: row.target_label,
    ip: row.ip,
    details: row.details,
  }));
}
