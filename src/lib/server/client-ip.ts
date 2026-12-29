import net from "node:net";

export function isTrustedProxy(): boolean {
  return process.env.NODEPLAY_TRUST_PROXY === "1";
}

function parseValidIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^::ffff:(?=\d+\.)/i, "");
  if (!trimmed || trimmed.length > 45) return null;
  return net.isIP(trimmed) !== 0 ? trimmed : null;
}

export function clientIp(request: Request): string | null {
  if (!isTrustedProxy()) {
    return "direct";
  }

  const cfIp = parseValidIp(request.headers.get("cf-connecting-ip"));
  if (cfIp) return cfIp;

  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const parsed = parseValidIp(parts[i]);
      if (parsed) return parsed;
    }
  }

  return "local";
}
