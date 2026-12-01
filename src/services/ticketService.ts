import { randomUUID } from "node:crypto";
import { Prisma, type Staff, type Ticket, type TicketCategory, type TicketStatus } from "@prisma/client";
import { prisma } from "../db";
import { audit } from "../audit";
import { getStaffByTelegramId, hasPermission, type Permission } from "../permissions";

export type TicketErrorCode =
  | "NO_PERMISSION"
  | "NOT_FOUND"
  | "ALREADY_CLAIMED"
  | "NOT_OWNER"
  | "CLOSED"
  | "BAD_TARGET"
  | "BAD_STATE";

export class TicketError extends Error {
  constructor(public code: TicketErrorCode, message: string, public ownerName?: string) {
    super(message);
  }
}

export const CATEGORY_LABEL: Record<TicketCategory, string> = {
  TEKNIK_DESTEK: "Teknik destek",
  OYUN_ICI_SORUN: "Oyun içi sorun",
  OYUNCU_SIKAYETI: "Oyuncu şikâyeti",
  YETKILI_SIKAYETI: "Yetkili şikâyeti",
  ONERI: "Öneri",
  HESAP_SORUNU: "Hesap sorunu",
  DIGER: "Diğer",
};

export const STATUS_LABEL: Record<TicketStatus, string> = {
  YENI: "Yeni",
  SAHIPLENILDI: "Sahiplenildi",
  CEVAP_BEKLENIYOR: "Cevap bekleniyor",
  ISLEMDE: "İşlemde",
  COZULDU: "Çözüldü",
  KAPATILDI: "Kapatıldı",
};

const OPEN_STATUSES: TicketStatus[] = ["YENI", "SAHIPLENILDI", "CEVAP_BEKLENIYOR", "ISLEMDE"];
export const isOpen = (t: Pick<Ticket, "status">) => OPEN_STATUSES.includes(t.status);

async function staffWith(tgId: bigint | number, perm: Permission): Promise<Staff> {
  const s = await getStaffByTelegramId(tgId);
  if (!s || !(await hasPermission(s, perm))) throw new TicketError("NO_PERMISSION", "Bu işlem için yetkiniz yok.");
  return s;
}

export interface NewTicketInput {
  playerTelegramId: bigint;
  playerUsername?: string | null;
  playerName: string;
  category: TicketCategory;
  subject: string;
  text?: string | null;
  fileId?: string | null;
  fileKind?: string | null;
}

export async function createTicket(input: NewTicketInput): Promise<Ticket> {
  return prisma().$transaction(async (tx) => {
    const tmp = await tx.ticket.create({
      data: {
        publicId: `tmp-${randomUUID()}`,
        playerTelegramId: input.playerTelegramId,
        playerUsername: input.playerUsername ?? null,
        playerName: input.playerName,
        category: input.category,
        subject: input.subject.slice(0, 200),
      },
    });
    const ticket = await tx.ticket.update({
      where: { id: tmp.id },
      data: { publicId: `SL-${String(tmp.id).padStart(6, "0")}` },
    });
    await tx.ticketMessage.create({
      data: {
        ticketId: ticket.id,
        fromPlayer: true,
        text: input.text ?? input.subject,
        fileId: input.fileId ?? null,
        fileKind: input.fileKind ?? null,
      },
    });
    await audit(null, "ticket.create", "Ticket", ticket.id, { by: String(input.playerTelegramId), category: input.category }, tx);
    return ticket;
  });
}

/**
 * Sahiplenme: tek bir koşullu UPDATE ile atomik yapılır.
 * "ownerId IS NULL" koşulu sayesinde aynı anda gelen N istekten yalnızca biri satırı günceller.
 */
export async function claimTicket(staffTgId: bigint | number, ticketId: number): Promise<Ticket> {
  const staff = await staffWith(staffTgId, "ticket.claim");
  return prisma().$transaction(async (tx) => {
    const res = await tx.ticket.updateMany({
      where: { id: ticketId, ownerId: null, status: "YENI" },
      data: { ownerId: staff.id, status: "SAHIPLENILDI", claimedAt: new Date() },
    });
    const ticket = await tx.ticket.findUnique({ where: { id: ticketId }, include: { owner: true } });
    if (!ticket) throw new TicketError("NOT_FOUND", "Ticket bulunamadı.");
    if (res.count !== 1) {
      if (!isOpen(ticket)) throw new TicketError("CLOSED", "Bu ticket kapatılmış.");
      throw new TicketError("ALREADY_CLAIMED", "Bu ticket başka bir yetkili tarafından sahiplenildi.", ticket.owner?.name);
    }
    await audit(staff, "ticket.claim", "Ticket", ticketId, {}, tx);
    await tx.staff.update({ where: { id: staff.id }, data: { activeTicketId: ticketId } });
    return ticket;
  });
}

/** Mesaj içeriğini görebilenler: sahibi + devretme/zorla kapatma yetkisi olan yöneticiler. */
export async function canReadMessages(staff: Staff, ticket: Ticket): Promise<boolean> {
  if (ticket.ownerId === staff.id) return true;
  return (await hasPermission(staff, "ticket.transfer")) || (await hasPermission(staff, "ticket.forceclose"));
}

export async function readTicket(staffTgId: bigint | number, ticketId: number) {
  const staff = await staffWith(staffTgId, "ticket.view");
  const ticket = await prisma().ticket.findUnique({ where: { id: ticketId }, include: { owner: true } });
  if (!ticket) throw new TicketError("NOT_FOUND", "Ticket bulunamadı.");
  const allowed = await canReadMessages(staff, ticket);
  if (!allowed) throw new TicketError("NO_PERMISSION", "Bu ticket'ın mesajlarını görme yetkiniz yok.");
  const messages = await prisma().ticketMessage.findMany({ where: { ticketId }, orderBy: { id: "asc" }, include: { staff: true } });
  await audit(staff, "ticket.read", "Ticket", ticketId);
  return { ticket, messages };
}

async function ownedBy(staffTgId: bigint | number, ticketId: number) {
  const staff = await staffWith(staffTgId, "ticket.reply");
  const ticket = await prisma().ticket.findUnique({ where: { id: ticketId } });
  if (!ticket) throw new TicketError("NOT_FOUND", "Ticket bulunamadı.");
  if (ticket.ownerId !== staff.id) throw new TicketError("NOT_OWNER", "Bu ticket'ı yalnızca sahiplenen yetkili yönetebilir.");
  if (!isOpen(ticket) && ticket.status !== "COZULDU") throw new TicketError("CLOSED", "Bu ticket kapatılmış.");
  return { staff, ticket };
}

export interface MessageContent {
  text?: string | null;
  fileId?: string | null;
  fileKind?: string | null;
}

export async function staffReply(staffTgId: bigint | number, ticketId: number, content: MessageContent) {
  const { staff, ticket } = await ownedBy(staffTgId, ticketId);
  if (ticket.status === "COZULDU") throw new TicketError("BAD_STATE", "Çözüldü olarak işaretlenmiş ticket'a cevap verilemez.");
  await prisma().$transaction(async (tx) => {
    await tx.ticketMessage.create({ data: { ticketId, fromPlayer: false, staffId: staff.id, ...content } });
    await tx.ticket.update({ where: { id: ticketId }, data: { status: "CEVAP_BEKLENIYOR" } });
    await audit(staff, "ticket.reply", "Ticket", ticketId, {}, tx);
  });
  return ticket;
}

/** Oyuncudan gelen mesajı kaydeder; ticket "cevap bekleniyor" ise "işlemde"ye döner. */
export async function playerMessage(ticketId: number, content: MessageContent) {
  const t = await prisma().ticket.findUnique({ where: { id: ticketId } });
  if (!t) throw new TicketError("NOT_FOUND", "Ticket bulunamadı.");
  if (!isOpen(t)) throw new TicketError("CLOSED", "Ticket kapalı.");
  await prisma().$transaction(async (tx) => {
    await tx.ticketMessage.create({ data: { ticketId, fromPlayer: true, ...content } });
    if (t.status === "CEVAP_BEKLENIYOR") await tx.ticket.update({ where: { id: ticketId }, data: { status: "ISLEMDE" } });
    else await tx.ticket.update({ where: { id: ticketId }, data: { updatedAt: new Date() } });
  });
  return t;
}

export async function setStatus(staffTgId: bigint | number, ticketId: number, status: "ISLEMDE" | "COZULDU") {
  const { staff, ticket } = await ownedBy(staffTgId, ticketId);
  await prisma().$transaction(async (tx) => {
    await tx.ticket.update({ where: { id: ticketId }, data: { status } });
    await audit(staff, "ticket.status", "Ticket", ticketId, { from: ticket.status, to: status }, tx);
  });
  return ticket;
}

export async function closeTicket(staffTgId: bigint | number, ticketId: number) {
  const { staff, ticket } = await ownedBy(staffTgId, ticketId);
  await prisma().$transaction(async (tx) => {
    await tx.ticket.update({ where: { id: ticketId }, data: { status: "KAPATILDI", closedAt: new Date() } });
    await tx.staff.updateMany({ where: { activeTicketId: ticketId }, data: { activeTicketId: null } });
    await audit(staff, "ticket.close", "Ticket", ticketId, {}, tx);
  });
  return ticket;
}

export async function transferTicket(managerTgId: bigint | number, ticketId: number, toStaffId: number) {
  const manager = await staffWith(managerTgId, "ticket.transfer");
  const target = await prisma().staff.findUnique({ where: { id: toStaffId } });
  if (!target || !target.active || !(await hasPermission(target, "ticket.reply")))
    throw new TicketError("BAD_TARGET", "Hedef personel ticket yönetme yetkisine sahip değil.");
  return prisma().$transaction(async (tx) => {
    const t = await tx.ticket.findUnique({ where: { id: ticketId } });
    if (!t) throw new TicketError("NOT_FOUND", "Ticket bulunamadı.");
    if (!isOpen(t)) throw new TicketError("CLOSED", "Kapalı ticket devredilemez.");
    const prev = t.ownerId;
    await tx.ticket.update({
      where: { id: ticketId },
      data: { ownerId: target.id, claimedAt: new Date(), status: t.status === "YENI" ? "SAHIPLENILDI" : t.status },
    });
    if (prev) await tx.staff.updateMany({ where: { id: prev, activeTicketId: ticketId }, data: { activeTicketId: null } });
    await tx.staff.update({ where: { id: target.id }, data: { activeTicketId: ticketId } });
    await audit(manager, "ticket.transfer", "Ticket", ticketId, { from: prev, to: target.id }, tx);
    return { ticket: t, target, previousOwnerId: prev };
  });
}

export async function forceClose(staffTgId: bigint | number, ticketId: number, reason: string) {
  const staff = await staffWith(staffTgId, "ticket.forceclose");
  return prisma().$transaction(async (tx) => {
    const t = await tx.ticket.findUnique({ where: { id: ticketId } });
    if (!t) throw new TicketError("NOT_FOUND", "Ticket bulunamadı.");
    if (t.status === "KAPATILDI") throw new TicketError("CLOSED", "Ticket zaten kapalı.");
    await tx.ticket.update({ where: { id: ticketId }, data: { status: "KAPATILDI", closedAt: new Date(), forceClosed: true } });
    await tx.staff.updateMany({ where: { activeTicketId: ticketId }, data: { activeTicketId: null } });
    await audit(staff, "ticket.forceclose", "Ticket", ticketId, { reason }, tx);
    return t;
  });
}

export async function openTicketOfPlayer(playerTelegramId: bigint) {
  return prisma().ticket.findFirst({
    where: { playerTelegramId, status: { in: OPEN_STATUSES } },
    orderBy: { id: "desc" },
  });
}

export async function ticketCounts() {
  const db = prisma();
  const [open, unclaimed] = await Promise.all([
    db.ticket.count({ where: { status: { in: OPEN_STATUSES } } }),
    db.ticket.count({ where: { status: "YENI", ownerId: null } }),
  ]);
  return { open, unclaimed };
}

export type { Prisma };
