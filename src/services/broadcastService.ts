import { prisma } from "../db";
import { audit } from "../audit";
import { getStaffByTelegramId, requirePermission } from "../permissions";
import { sendCopy, type Sender, type UrlButton } from "./telegramSend";

export class ScheduleError extends Error {}

/** Sunucu tarafı yetki kontrolü + anlık duyuru gönderimi (önizleme/onay arayüzde yapılır). */
export async function broadcastNow(
  tg: Sender,
  actorTgId: bigint | number,
  p: { targetChatId: bigint; sourceChatId: bigint; sourceMessageId: number; buttons?: UrlButton[] | null; pin?: boolean },
) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "broadcast.send");
  try {
    const messageId = await sendCopy(tg, { ...p, buttons: p.buttons ?? undefined });
    await prisma().sentMessage.create({ data: { chatId: p.targetChatId, messageId, kind: "broadcast", sentById: actor.id } });
    await audit(actor, "broadcast.send", "Group", String(p.targetChatId), { messageId });
    return messageId;
  } catch (e: any) {
    const err = String(e?.response?.description ?? e?.message ?? e);
    await prisma().sentMessage.create({ data: { chatId: p.targetChatId, kind: "broadcast", sentById: actor.id, ok: false, error: err } });
    throw new ScheduleError(`Gönderilemedi: ${err}`);
  }
}

export async function createSchedule(
  actorTgId: bigint | number,
  p: {
    targetChatId: bigint; sourceChatId: bigint; sourceMessageId: number; runAt: Date;
    repeat: "NONE" | "DAILY" | "WEEKLY" | "MONTHLY"; pin: boolean; buttons?: UrlButton[] | null;
  },
) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "schedule.manage");
  if (p.runAt.getTime() < Date.now() - 60_000) throw new ScheduleError("Geçmiş bir zaman seçilemez.");
  const m = await prisma().scheduledMessage.create({
    data: {
      createdById: actor.id, targetChatId: p.targetChatId, sourceChatId: p.sourceChatId, sourceMessageId: p.sourceMessageId,
      runAt: p.runAt, repeat: p.repeat, pin: p.pin, buttons: (p.buttons ?? undefined) as any,
    },
  });
  await audit(actor, "schedule.create", "ScheduledMessage", m.id, { runAt: p.runAt, repeat: p.repeat });
  return m;
}

export async function updateSchedule(
  actorTgId: bigint | number,
  id: number,
  patch: { runAt?: Date; sourceChatId?: bigint; sourceMessageId?: number; repeat?: "NONE" | "DAILY" | "WEEKLY" | "MONTHLY"; pin?: boolean; buttons?: UrlButton[] | null },
) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "schedule.manage");
  if (patch.runAt && patch.runAt.getTime() < Date.now() - 60_000) throw new ScheduleError("Geçmiş bir zaman seçilemez.");
  const { buttons, ...rest } = patch;
  const res = await prisma().scheduledMessage.updateMany({
    where: { id, status: "ACTIVE" },
    data: { ...rest, ...(buttons !== undefined ? { buttons: (buttons ?? undefined) as any } : {}) },
  });
  if (res.count !== 1) throw new ScheduleError("Aktif zamanlanmış mesaj bulunamadı.");
  await audit(actor, "schedule.update", "ScheduledMessage", id, { ...rest, buttons: !!buttons });
}

export async function deleteSchedule(actorTgId: bigint | number, id: number) {
  const actor = await requirePermission(await getStaffByTelegramId(actorTgId), "schedule.manage");
  const res = await prisma().scheduledMessage.updateMany({ where: { id, status: "ACTIVE" }, data: { status: "CANCELLED" } });
  if (res.count !== 1) throw new ScheduleError("Aktif zamanlanmış mesaj bulunamadı.");
  await audit(actor, "schedule.delete", "ScheduledMessage", id);
}
