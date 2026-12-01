import type { Role } from "@prisma/client";
import { prisma } from "../src/db";
import { seedDefaultPermissions } from "../src/permissions";

export async function resetDb() {
  const db = prisma();
  await db.$executeRawUnsafe(
    `TRUNCATE "AuditLog","SentMessage","ScheduledMessage","TicketMessage","Ticket","Task","LeaveRequest","StaffApplication","Meeting","Reminder","Poll","UserState","Setting","TargetGroup","Staff","RolePermission" RESTART IDENTITY CASCADE`,
  );
  await seedDefaultPermissions();
}

let tg = 1000n;
export async function makeStaff(role: Role, name = role) {
  tg += 1n;
  return prisma().staff.create({ data: { telegramId: tg, name: `${name}-${tg}`, role } });
}

export async function makeTicketRow() {
  const { createTicket } = await import("../src/services/ticketService");
  return createTicket({ playerTelegramId: 555n, playerName: "Oyuncu", category: "TEKNIK_DESTEK", subject: "Giriş yapamıyorum" });
}
