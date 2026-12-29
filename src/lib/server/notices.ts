import { getDb, type UserRow } from "@/lib/server/db";
import { isMailReady, sendMail } from "@/lib/server/mail";

function send(message: Parameters<typeof sendMail>[0]): void {
  if (!isMailReady()) return;
  sendMail(message).catch((error: unknown) => console.error("[notice]", error instanceof Error ? error.message : error));
}

export function notifyNewMember(user: UserRow): void {
  const admins = getDb()
    .prepare("SELECT email FROM users WHERE role = 'admin' AND is_disabled = 0 AND email IS NOT NULL")
    .all() as unknown as { email: string }[];
  for (const { email } of admins) {
    send({
      to: email,
      subject: `Yeni üyelik isteği: ${user.username}`,
      heading: "Yeni bir üye onay bekliyor",
      lines: [
        `${user.first_name} ${user.last_name} (${user.username}, ${user.email}) üye oldu.`,
        "Onaylamak için NodePlay'de Yönetim → Üyeler bölümünü aç.",
      ],
    });
  }
}

export function notifyApproved(user: UserRow): void {
  if (!user.email) return;
  const until = user.expires_at
    ? `Üyeliğin ${new Date(user.expires_at).toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Istanbul" })} tarihine kadar geçerli.`
    : "Üyeliğin süresiz.";
  send({
    to: user.email,
    subject: "NodePlay üyeliğin onaylandı",
    heading: "Üyeliğin onaylandı",
    lines: ["Artık izlemeye başlayabilirsin. NodePlay açıksa bir kez kapatıp yeniden aç.", until],
  });
}
