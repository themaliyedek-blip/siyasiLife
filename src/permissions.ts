import type { Role, Staff } from "@prisma/client";
import { prisma } from "./db";

/** Sistemdeki tüm izinler. Her role ayrı ayrı açılıp kapatılabilir. */
export const PERMISSIONS = {
  "ticket.view": "Ticket ve mesajlarını görüntüleme",
  "ticket.claim": "Ticket sahiplenme",
  "ticket.reply": "Sahiplendiği ticket'a cevap verme / kapatma",
  "ticket.transfer": "Ticket devretme",
  "ticket.forceclose": "Ticket'ı zorla kapatma (üst yönetim)",
  "schedule.manage": "Zamanlanmış mesaj oluşturma/düzenleme/silme",
  "broadcast.send": "Gruba mesaj / duyuru gönderme",
  "staff.manage": "Personel ekleme / çıkarma",
  "role.manage": "Rol izinlerini düzenleme",
  "report.view": "Rapor ve istatistik görme",
  "task.manage": "Görev atama",
  "leave.decide": "İzin taleplerini onaylama",
  "application.decide": "Personel başvurularını değerlendirme",
  "poll.manage": "Anket oluşturma",
  "meeting.manage": "Toplantı planlama",
  "audit.view": "İşlem kayıtlarını görme",
  "settings.manage": "Sistem ayarları (hedef grup vb.)",
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

const ALL = ALL_PERMISSIONS;
const TICKET_STAFF: Permission[] = ["ticket.view", "ticket.claim", "ticket.reply"];

export const DEFAULT_ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  KURUCU: ALL,
  YT_BASKANI: ALL.filter((p) => p !== "role.manage"),
  YT_BASKAN_YARDIMCISI: ALL.filter(
    (p) => !["role.manage", "ticket.forceclose", "staff.manage", "settings.manage"].includes(p),
  ),
  DESTEK_SORUMLUSU: [...TICKET_STAFF, "ticket.transfer", "report.view", "task.manage", "leave.decide", "application.decide"],
  DESTEK_PERSONELI: TICKET_STAFF,
  DUYURU_SORUMLUSU: ["schedule.manage", "broadcast.send", "poll.manage", "meeting.manage"],
  MODERATOR: ["ticket.view", "poll.manage"],
};

export const ROLE_LABEL: Record<Role, string> = {
  KURUCU: "Kurucu",
  YT_BASKANI: "YT Başkanı",
  YT_BASKAN_YARDIMCISI: "YT Başkan Yardımcısı",
  DESTEK_SORUMLUSU: "Destek Sorumlusu",
  DESTEK_PERSONELI: "Destek Personeli",
  DUYURU_SORUMLUSU: "Duyuru Sorumlusu",
  MODERATOR: "Moderatör",
};

/** Veritabanında hiç izin kaydı yoksa varsayılanları yazar (idempotent). */
export async function seedDefaultPermissions() {
  const db = prisma();
  if ((await db.rolePermission.count()) > 0) return;
  const rows = Object.entries(DEFAULT_ROLE_PERMISSIONS).flatMap(([role, perms]) =>
    perms.map((permission) => ({ role: role as Role, permission })),
  );
  await db.rolePermission.createMany({ data: rows, skipDuplicates: true });
}

export async function getStaffByTelegramId(tgId: bigint | number): Promise<Staff | null> {
  const s = await prisma().staff.findUnique({ where: { telegramId: BigInt(tgId) } });
  return s && s.active ? s : null;
}

/** Sunucu tarafı yetki kontrolü: her kritik işlem bunu çağırır. */
export async function hasPermission(staff: Pick<Staff, "role" | "active"> | null, perm: Permission): Promise<boolean> {
  if (!staff || !staff.active) return false;
  const row = await prisma().rolePermission.findUnique({
    where: { role_permission: { role: staff.role, permission: perm } },
  });
  return !!row;
}

export class PermissionError extends Error {
  constructor(public perm: Permission) {
    super(`Yetkiniz yok: ${perm}`);
  }
}

export async function requirePermission(staff: Staff | null, perm: Permission): Promise<Staff> {
  if (!staff || !(await hasPermission(staff, perm))) throw new PermissionError(perm);
  return staff;
}
