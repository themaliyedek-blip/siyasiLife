import { Prisma, type ScheduledMessage } from "@prisma/client";
import { prisma } from "../db";
import { audit } from "../audit";
import { nextRunAfter } from "../time";
import { limited, sendCopy, type Sender } from "./telegramSend";

const LOCK_TIMEOUT_MS = 5 * 60_000;

/**
 * Zamanı gelen kayıtları kilitleyerek alır. FOR UPDATE SKIP LOCKED sayesinde
 * birden fazla bot örneği çalışsa bile aynı mesaj iki kez gönderilmez.
 * Bot çöküp kilidi bırakamazsa 5 dk sonra kilit düşer ve mesaj yeniden denenir.
 */
export async function claimDue(limit = 10, now = new Date()): Promise<ScheduledMessage[]> {
  const stale = new Date(now.getTime() - LOCK_TIMEOUT_MS);
  return prisma().$queryRaw<ScheduledMessage[]>(Prisma.sql`
    UPDATE "ScheduledMessage" SET "lockedAt" = ${now}
    WHERE id IN (
      SELECT id FROM "ScheduledMessage"
      WHERE status = 'ACTIVE' AND "runAt" <= ${now} AND ("lockedAt" IS NULL OR "lockedAt" < ${stale})
      ORDER BY "runAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED
    ) RETURNING *`);
}

export async function claimDueReminders(limit = 10, now = new Date()) {
  const stale = new Date(now.getTime() - LOCK_TIMEOUT_MS);
  return prisma().$queryRaw<{ id: number; chatId: bigint; text: string }[]>(Prisma.sql`
    UPDATE "Reminder" SET "lockedAt" = ${now}
    WHERE id IN (
      SELECT id FROM "Reminder"
      WHERE "sentAt" IS NULL AND "runAt" <= ${now} AND ("lockedAt" IS NULL OR "lockedAt" < ${stale})
      ORDER BY "runAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED
    ) RETURNING id, "chatId", text`);
}

/** Telegram'ın kalıcı hata verdiği (ör. bot gruptan atıldı) ile geçici ağ hatasını ayırır. */
const isPermanent = (e: any) => typeof e?.response?.error_code === "number" && e.response.error_code !== 429 && e.response.error_code < 500;

async function deliver(tg: Sender, m: ScheduledMessage) {
  const db = prisma();
  try {
    const messageId = await sendCopy(tg, {
      targetChatId: m.targetChatId,
      sourceChatId: m.sourceChatId,
      sourceMessageId: m.sourceMessageId,
      buttons: m.buttons,
      pin: m.pin,
    });
    await db.sentMessage.create({
      data: { scheduledId: m.id, chatId: m.targetChatId, messageId, kind: "scheduled", sentById: m.createdById },
    });
    await advance(m);
  } catch (e: any) {
    if (!isPermanent(e)) {
      // geçici hata: kilidi bırak, bir sonraki turda tekrar denensin
      await db.scheduledMessage.update({ where: { id: m.id }, data: { lockedAt: null } });
      return;
    }
    const err = String(e?.response?.description ?? e?.message ?? e);
    await db.sentMessage.create({
      data: { scheduledId: m.id, chatId: m.targetChatId, kind: "scheduled", sentById: m.createdById, ok: false, error: err },
    });
    await audit(null, "schedule.failed", "ScheduledMessage", m.id, { error: err });
    await advance(m);
    const creator = await db.staff.findUnique({ where: { id: m.createdById } });
    if (creator) {
      await limited(creator.telegramId, () =>
        tg.sendMessage(Number(creator.telegramId), `⚠️ Zamanlanmış mesaj #${m.id} gönderilemedi: ${err}`),
      ).catch(() => {});
    }
  }
}

async function advance(m: ScheduledMessage) {
  const db = prisma();
  if (m.repeat === "NONE") {
    await db.scheduledMessage.update({ where: { id: m.id }, data: { status: "DONE", lastRunAt: new Date(), lockedAt: null } });
  } else {
    await db.scheduledMessage.update({
      where: { id: m.id },
      data: { runAt: nextRunAfter(m.runAt, m.repeat), lastRunAt: new Date(), lockedAt: null },
    });
  }
}

/** Tek tur: zamanı gelen mesajları ve hatırlatmaları gönderir. */
export async function tick(tg: Sender, now = new Date()) {
  const due = await claimDue(10, now);
  for (const m of due) await deliver(tg, m);

  const reminders = await claimDueReminders(10, now);
  for (const r of reminders) {
    try {
      await limited(r.chatId, () => tg.sendMessage(Number(r.chatId), r.text));
      await prisma().reminder.update({ where: { id: r.id }, data: { sentAt: new Date(), lockedAt: null } });
    } catch (e: any) {
      await prisma().reminder.update({
        where: { id: r.id },
        data: isPermanent(e) ? { sentAt: new Date(), lockedAt: null } : { lockedAt: null },
      });
    }
  }
  return due.length + reminders.length;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startScheduler(tg: Sender, intervalMs: number) {
  const run = async () => {
    if (running) return;
    running = true;
    try {
      // Yoğun birikme varsa (bot uzun süre kapalıydı) tur boşalana kadar devam et
      while ((await tick(tg)) >= 10) {}
    } catch (e) {
      console.error("[scheduler]", e);
    } finally {
      running = false;
    }
  };
  void run(); // açılışta kaçırılanları hemen gönder
  timer = setInterval(run, intervalMs);
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
