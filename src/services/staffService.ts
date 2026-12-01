import type { Role, Staff } from "@prisma/client";
import { prisma } from "../db";
import { audit } from "../audit";
import { ALL_PERMISSIONS, getStaffByTelegramId, requirePermission, type Permission } from "../permissions";

export class StaffError extends Error {}

export async function addStaff(actorTgId: bigint | number, p: { telegramId: bigint; name: string; role: Role; username?: string | null }) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "staff.manage");
  // Kurucu rolünü yalnızca kurucu verebilir
  if (p.role === "KURUCU" && actor.role !== "KURUCU") throw new StaffError("Kurucu rolünü yalnızca Kurucu verebilir.");
  const s = await prisma().staff.upsert({
    where: { telegramId: p.telegramId },
    create: { telegramId: p.telegramId, name: p.name, role: p.role, username: p.username ?? null },
    update: { name: p.name, role: p.role, active: true, removedAt: null, username: p.username ?? null },
  });
  await audit(actor, "staff.add", "Staff", s.id, { role: p.role });
  return s;
}

export async function removeStaff(actorTgId: bigint | number, staffId: number) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "staff.manage");
  const target = await prisma().staff.findUnique({ where: { id: staffId } });
  if (!target || !target.active) throw new StaffError("Personel bulunamadı.");
  if (target.id === actor.id) throw new StaffError("Kendinizi çıkaramazsınız.");
  if (target.role === "KURUCU" && actor.role !== "KURUCU") throw new StaffError("Kurucu çıkarılamaz.");
  await prisma().$transaction(async (tx) => {
    await tx.staff.update({ where: { id: staffId }, data: { active: false, removedAt: new Date(), activeTicketId: null } });
    await audit(actor, "staff.remove", "Staff", staffId, {}, tx);
  });
  // Sahipsiz kalan açık ticket'lar yöneticinin devretmesi için işaretli kalır (ownerId duruyor); sayıyı döndür
  const orphaned = await prisma().ticket.count({
    where: { ownerId: staffId, status: { in: ["SAHIPLENILDI", "CEVAP_BEKLENIYOR", "ISLEMDE"] } },
  });
  return { target, orphaned };
}

export async function setRolePermission(actorTgId: bigint | number, role: Role, permission: Permission, enabled: boolean) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "role.manage");
  if (!ALL_PERMISSIONS.includes(permission)) throw new StaffError("Geçersiz izin.");
  if (role === "KURUCU") throw new StaffError("Kurucu rolünün izinleri değiştirilemez.");
  if (enabled) await prisma().rolePermission.upsert({ where: { role_permission: { role, permission } }, create: { role, permission }, update: {} });
  else await prisma().rolePermission.deleteMany({ where: { role, permission } });
  await audit(actor, "role.permission", "Role", role, { permission, enabled });
}

export async function permissionMatrix() {
  const rows = await prisma().rolePermission.findMany();
  const m: Record<string, string[]> = {};
  for (const r of rows) (m[r.role] ??= []).push(r.permission);
  return m;
}

// ───── Görev / İzin / Başvuru ─────

export async function createTask(actorTgId: bigint | number, assigneeId: number, title: string, dueAt?: Date | null) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "task.manage");
  const t = await prisma().task.create({ data: { title, assigneeId, createdById: actor.id, dueAt: dueAt ?? null } });
  await audit(actor, "task.create", "Task", t.id, { assigneeId });
  return t;
}

export async function completeTask(staff: Staff, taskId: number) {
  const t = await prisma().task.findUnique({ where: { id: taskId } });
  if (!t || t.assigneeId !== staff.id) throw new StaffError("Bu görev size ait değil.");
  await prisma().task.update({ where: { id: taskId }, data: { status: "TAMAMLANDI", doneAt: new Date() } });
  await audit(staff, "task.done", "Task", taskId);
}

export async function requestLeave(staff: Staff, from: Date, to: Date, reason: string) {
  if (to < from) throw new StaffError("Bitiş tarihi başlangıçtan önce olamaz.");
  const l = await prisma().leaveRequest.create({ data: { staffId: staff.id, fromDate: from, toDate: to, reason } });
  await audit(staff, "leave.request", "LeaveRequest", l.id);
  return l;
}

export async function decideLeave(actorTgId: bigint | number, id: number, approve: boolean) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "leave.decide");
  const res = await prisma().leaveRequest.updateMany({
    where: { id, status: "BEKLIYOR" },
    data: { status: approve ? "ONAYLANDI" : "REDDEDILDI", decidedBy: actor.id, decidedAt: new Date() },
  });
  if (res.count !== 1) throw new StaffError("Talep bulunamadı veya zaten karara bağlanmış.");
  await audit(actor, approve ? "leave.approve" : "leave.reject", "LeaveRequest", id);
  return prisma().leaveRequest.findUniqueOrThrow({ where: { id }, include: { staff: true } });
}

export async function submitApplication(p: { telegramId: bigint; username?: string | null; name: string; text: string }) {
  const pending = await prisma().staffApplication.findFirst({ where: { telegramId: p.telegramId, status: "BEKLIYOR" } });
  if (pending) throw new StaffError("Bekleyen bir başvurunuz zaten var.");
  const a = await prisma().staffApplication.create({ data: { ...p, username: p.username ?? null } });
  await audit(null, "application.submit", "StaffApplication", a.id, { by: String(p.telegramId) });
  return a;
}

export async function decideApplication(actorTgId: bigint | number, id: number, approve: boolean) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "application.decide");
  const res = await prisma().staffApplication.updateMany({
    where: { id, status: "BEKLIYOR" },
    data: { status: approve ? "ONAYLANDI" : "REDDEDILDI", decidedBy: actor.id, decidedAt: new Date() },
  });
  if (res.count !== 1) throw new StaffError("Başvuru bulunamadı veya zaten karara bağlanmış.");
  await audit(actor, approve ? "application.approve" : "application.reject", "StaffApplication", id);
  return prisma().staffApplication.findUniqueOrThrow({ where: { id } });
}

export async function createMeeting(actorTgId: bigint | number, title: string, startsAt: Date, chatId: bigint | null) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "meeting.manage");
  const m = await prisma().meeting.create({ data: { title, startsAt, chatId, createdById: actor.id } });
  // Otomatik hatırlatmalar: 1 gün ve 1 saat önce + başlangıçta
  if (chatId) {
    const offsets: [number, string][] = [[86_400_000, "yarın"], [3_600_000, "1 saat sonra"], [0, "şimdi başlıyor"]];
    for (const [off, label] of offsets) {
      const runAt = new Date(startsAt.getTime() - off);
      if (runAt > new Date()) await prisma().reminder.create({ data: { chatId, runAt, text: `📅 Toplantı ${label}: ${title}` } });
    }
  }
  await audit(actor, "meeting.create", "Meeting", m.id, { title });
  return m;
}

// ───── Raporlar ─────

export async function staffPerformance(since: Date) {
  const db = prisma();
  const staff = await db.staff.findMany({ where: { active: true } });
  const out = [];
  for (const s of staff) {
    const [claimed, closed, replies, solved] = await Promise.all([
      db.auditLog.count({ where: { actorId: s.id, action: "ticket.claim", createdAt: { gte: since } } }),
      db.auditLog.count({ where: { actorId: s.id, action: "ticket.close", createdAt: { gte: since } } }),
      db.auditLog.count({ where: { actorId: s.id, action: "ticket.reply", createdAt: { gte: since } } }),
      db.ticket.findMany({
        where: { ownerId: s.id, status: { in: ["COZULDU", "KAPATILDI"] }, closedAt: { gte: since }, claimedAt: { not: null } },
        select: { claimedAt: true, closedAt: true },
      }),
    ]);
    const durations = solved.filter((t) => t.closedAt && t.claimedAt).map((t) => t.closedAt!.getTime() - t.claimedAt!.getTime());
    const avgMin = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length / 60000) : null;
    out.push({ staffId: s.id, name: s.name, role: s.role, claimed, replies, closed, avgResolveMinutes: avgMin });
  }
  return out.sort((a, b) => b.closed - a.closed);
}

export async function pendingReport() {
  const db = prisma();
  const [unclaimed, waitingStaff, leaves, applications, tasks, schedules] = await Promise.all([
    db.ticket.count({ where: { status: "YENI" } }),
    db.ticket.count({ where: { status: "ISLEMDE" } }),
    db.leaveRequest.count({ where: { status: "BEKLIYOR" } }),
    db.staffApplication.count({ where: { status: "BEKLIYOR" } }),
    db.task.count({ where: { status: "ACIK" } }),
    db.scheduledMessage.count({ where: { status: "ACTIVE" } }),
  ]);
  return { unclaimedTickets: unclaimed, ticketsWaitingForStaff: waitingStaff, pendingLeaves: leaves, pendingApplications: applications, openTasks: tasks, activeSchedules: schedules };
}
