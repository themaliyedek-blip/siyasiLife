import { Markup, type Context, type Telegraf, type Telegram } from "telegraf";
import type { Ticket } from "@prisma/client";
import { prisma } from "../db";
import { config } from "../config";
import { hasPermission, getStaffByTelegramId } from "../permissions";
import {
  CATEGORY_LABEL, STATUS_LABEL, claimTicket, closeTicket, forceClose, isOpen, readTicket,
  setStatus, staffReply, transferTicket, TicketError, type MessageContent,
} from "../services/ticketService";
import { esc, extract, safe, staffOf, errMsg, isPrivate } from "./util";
import { limited } from "../services/telegramSend";

const header = (t: Ticket) => `<b>${t.publicId}</b> · ${CATEGORY_LABEL[t.category]}`;

export const ticketKeyboard = (id: number) =>
  Markup.inlineKeyboard([
    [Markup.button.callback("💬 Cevapla (sohbeti aç)", `act:${id}`)],
    [Markup.button.callback("⏳ İşlemde", `st:ISLEMDE:${id}`), Markup.button.callback("✅ Çözüldü", `st:COZULDU:${id}`)],
    [Markup.button.callback("🔒 Kapat", `close:${id}`)],
  ]);

/** "SL-000012", "sl-12" veya "12" → 12 */
export function parseTicketRef(ref: string | undefined): number | null {
  if (!ref) return null;
  const m = /^(?:sl-)?0*(\d+)$/i.exec(ref.trim());
  return m ? Number(m[1]) : null;
}

/** Yeni ticket bildirimi: içerik YOK (yalnızca ID/kategori), böylece yetkisiz kişi mesajı görmez. */
export async function notifyNewTicket(tg: Telegram, t: Ticket) {
  const text = `🆕 Yeni destek talebi\n${header(t)}\nSahiplenmek için butona basın.`;
  const kb = Markup.inlineKeyboard([[Markup.button.callback("🙋 Sahiplen", `claim:${t.id}`)]]);
  if (config.staffChatId) {
    await limited(config.staffChatId, () => tg.sendMessage(Number(config.staffChatId), text, { parse_mode: "HTML", ...kb })).catch((e) =>
      console.error("[notify] YT grubuna gönderilemedi:", e?.message),
    );
    return;
  }
  // YT grubu tanımlı değilse: sahiplenme yetkisi olan personele DM
  const perms = await prisma().rolePermission.findMany({ where: { permission: "ticket.claim" } });
  const staff = await prisma().staff.findMany({ where: { active: true, role: { in: perms.map((p) => p.role) } } });
  for (const s of staff) await limited(s.telegramId, () => tg.sendMessage(Number(s.telegramId), text, { parse_mode: "HTML", ...kb })).catch(() => {});
}

function renderConversation(t: Ticket, msgs: { fromPlayer: boolean; text: string | null; fileKind: string | null; staff: { name: string } | null }[]) {
  const lines = msgs.slice(-15).map((m) => {
    const who = m.fromPlayer ? "👤 Oyuncu" : `🛡 ${esc(m.staff?.name ?? "Yetkili")}`;
    const att = m.fileKind ? ` [ek: ${m.fileKind}]` : "";
    return `${who}: ${esc(m.text ?? "")}${att}`;
  });
  return (
    `${header(t)}\nDurum: ${STATUS_LABEL[t.status]}\nOyuncu: ${esc(t.playerName)}${t.playerUsername ? ` (@${esc(t.playerUsername)})` : ""}\n\n` +
    (lines.join("\n\n") || "(mesaj yok)")
  );
}

export async function sendTicketToStaff(tg: Telegram, staffTgId: bigint | number, ticketId: number) {
  const { ticket, messages } = await readTicket(staffTgId, ticketId);
  await limited(staffTgId, () =>
    tg.sendMessage(Number(staffTgId), renderConversation(ticket, messages), { parse_mode: "HTML", ...ticketKeyboard(ticket.id) }),
  );
}

/** Oyuncu yeni mesaj yazdığında yalnızca ticket sahibine iletir. */
export async function notifyOwnerOfPlayerMessage(tg: Telegram, ticketId: number, fromChatId: number, messageId: number) {
  const t = await prisma().ticket.findUnique({ where: { id: ticketId }, include: { owner: true } });
  if (!t?.owner || !t.owner.active) return;
  const o = t.owner;
  const chat = Number(o.telegramId);
  try {
    await limited(chat, () =>
      tg.sendMessage(chat, `💬 ${header(t)} — oyuncudan yeni mesaj`, {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([[Markup.button.callback("💬 Cevapla", `act:${t.id}`)]]),
      }),
    );
    await limited(chat, () => tg.copyMessage(chat, fromChatId, messageId));
  } catch (e) {
    console.error("[notify] sahibe iletilemedi:", (e as Error).message);
  }
}

/** Yetkilinin DM'de yazdığı mesajı aktif ticket'taki oyuncuya iletir. */
export async function staffFreeMessage(ctx: Context): Promise<boolean> {
  const staff = await staffOf(ctx);
  if (!staff?.activeTicketId) return false;
  const content = extract(ctx.message);
  if (!content) {
    await ctx.reply("Bu mesaj türü desteklenmiyor.");
    return true;
  }
  const ticket = await staffReply(ctx.from!.id, staff.activeTicketId, content as MessageContent);
  const label = `<b>${ticket.publicId}</b> — Destek ekibi`;
  const player = Number(ticket.playerTelegramId);
  if (content.fileId) {
    const cap = `${label}\n${esc(content.text)}`;
    await limited(player, () =>
      ctx.telegram.copyMessage(player, ctx.chat!.id, (ctx.message as any).message_id, { caption: cap, parse_mode: "HTML" }),
    );
  } else {
    await limited(player, () => ctx.telegram.sendMessage(player, `${label}:\n${esc(content.text)}`, { parse_mode: "HTML" }));
  }
  await ctx.reply(`✔️ ${ticket.publicId} oyuncusuna iletildi. (Sohbetten çıkmak için /bitir)`);
  return true;
}

export function registerTicketStaff(bot: Telegraf) {
  // Sahiplen (YT grubunda ya da DM'de)
  bot.action(
    /^claim:(\d+)$/,
    safe(async (ctx) => {
      const id = Number((ctx as any).match[1]);
      try {
        const t = await claimTicket(ctx.from!.id, id);
        await ctx.answerCbQuery("Ticket sahiplendiniz ✅");
        const who = (await staffOf(ctx))?.name ?? "Yetkili";
        await ctx.editMessageText(`✅ ${header(t)}\nSahiplenen: ${esc(who)}`, { parse_mode: "HTML" }).catch(() => {});
        try {
          await sendTicketToStaff(ctx.telegram, ctx.from!.id, id);
          await limited(ctx.from!.id, () =>
            ctx.telegram.sendMessage(ctx.from!.id, "Bu ticket için sohbet açıldı: yazdığınız mesajlar oyuncuya iletilir. Çıkmak için /bitir"),
          );
          // Oyuncuya bildir
          await limited(Number(t.playerTelegramId), () =>
            ctx.telegram.sendMessage(Number(t.playerTelegramId), `🙋 <b>${t.publicId}</b> talebiniz bir yetkili tarafından sahiplenildi. Kısa süre içinde size yazılacak.`, { parse_mode: "HTML" }),
          ).catch(() => {});
        } catch {
          await ctx.answerCbQuery().catch(() => {});
          await ctx.reply("Ticket sizde, ancak size özel mesaj gönderemedim. Lütfen bota özel mesajdan /start yazıp /ticketler komutunu kullanın.");
        }
      } catch (e) {
        if (e instanceof TicketError && e.code === "ALREADY_CLAIMED") {
          await ctx.answerCbQuery(`Bu ticket zaten sahiplenildi${e.ownerName ? `: ${e.ownerName}` : ""}.`, { show_alert: true });
          await ctx.editMessageText(`🔒 Bu ticket sahiplenildi${e.ownerName ? ` (${esc(e.ownerName)})` : ""}.`).catch(() => {});
          return;
        }
        throw e;
      }
    }),
  );

  // Sohbeti aç (aktif ticket yap)
  bot.action(
    /^act:(\d+)$/,
    safe(async (ctx) => {
      const id = Number((ctx as any).match[1]);
      const staff = await staffOf(ctx);
      const t = await prisma().ticket.findUnique({ where: { id } });
      if (!staff || !t || t.ownerId !== staff.id || !(await hasPermission(staff, "ticket.reply")))
        throw new TicketError("NOT_OWNER", "Bu ticket'ı yalnızca sahiplenen yetkili yönetebilir.");
      if (!isOpen(t)) throw new TicketError("CLOSED", "Bu ticket kapalı.");
      await prisma().staff.update({ where: { id: staff.id }, data: { activeTicketId: id } });
      await ctx.answerCbQuery("Sohbet açıldı");
      await ctx.reply(`💬 <b>${t.publicId}</b> sohbeti açık. Yazdıklarınız oyuncuya gider. Çıkmak için /bitir`, { parse_mode: "HTML" });
    }),
  );

  bot.action(
    /^st:(ISLEMDE|COZULDU):(\d+)$/,
    safe(async (ctx) => {
      const [, status, id] = (ctx as any).match as string[];
      const t = await setStatus(ctx.from!.id, Number(id), status as "ISLEMDE" | "COZULDU");
      await ctx.answerCbQuery(`Durum: ${STATUS_LABEL[status as "ISLEMDE" | "COZULDU"]}`);
      if (status === "COZULDU") {
        await limited(Number(t.playerTelegramId), () =>
          ctx.telegram.sendMessage(Number(t.playerTelegramId), `✅ <b>${t.publicId}</b> talebiniz çözüldü olarak işaretlendi.`, { parse_mode: "HTML" }),
        ).catch(() => {});
      }
    }),
  );

  bot.action(
    /^close:(\d+)$/,
    safe(async (ctx) => {
      const t = await closeTicket(ctx.from!.id, Number((ctx as any).match[1]));
      await ctx.answerCbQuery("Ticket kapatıldı 🔒");
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      await limited(Number(t.playerTelegramId), () =>
        ctx.telegram.sendMessage(Number(t.playerTelegramId), `🔒 <b>${t.publicId}</b> talebiniz kapatıldı. Başka bir sorununuz olursa yeni talep açabilirsiniz (/start).`, { parse_mode: "HTML" }),
      ).catch(() => {});
    }),
  );

  bot.command(
    "bitir",
    safe(async (ctx) => {
      const staff = await staffOf(ctx);
      if (staff) await prisma().staff.update({ where: { id: staff.id }, data: { activeTicketId: null } });
      await ctx.reply("Ticket sohbetinden çıktınız.");
    }),
  );

  bot.command(
    "ticketler",
    safe(async (ctx) => {
      if (!isPrivate(ctx)) return;
      const staff = await staffOf(ctx);
      if (!staff) return void (await ctx.reply("Bu komut yalnızca YT personeli içindir."));
      const list = await prisma().ticket.findMany({
        where: { ownerId: staff.id, status: { in: ["SAHIPLENILDI", "CEVAP_BEKLENIYOR", "ISLEMDE"] } },
        orderBy: { updatedAt: "desc" },
      });
      if (!list.length) return void (await ctx.reply("Sizde açık ticket yok. Bekleyenler için /bekleyen"));
      await ctx.reply("Açık ticketlarınız (açmak için /ticket SL-000001):\n\n" + list.map((t) => `${t.publicId} · ${STATUS_LABEL[t.status]} · ${esc(t.subject.slice(0, 40))}`).join("\n"));
    }),
  );

  bot.command(
    "bekleyen",
    safe(async (ctx) => {
      if (!isPrivate(ctx)) return;
      const staff = await staffOf(ctx);
      if (!staff || !(await hasPermission(staff, "ticket.view"))) throw new TicketError("NO_PERMISSION", "Bu işlem için yetkiniz yok.");
      const manager = await hasPermission(staff, "ticket.transfer");
      const unclaimed = await prisma().ticket.findMany({ where: { status: "YENI" }, orderBy: { id: "asc" }, take: 15 });
      if (!unclaimed.length) await ctx.reply("Sahiplenilmemiş ticket yok 🎉");
      for (const t of unclaimed) {
        const canClaim = await hasPermission(staff, "ticket.claim");
        await ctx.reply(`${header(t)}`, { parse_mode: "HTML", ...(canClaim ? Markup.inlineKeyboard([[Markup.button.callback("🙋 Sahiplen", `claim:${t.id}`)]]) : {}) });
      }
      if (manager) {
        const busy = await prisma().ticket.findMany({ where: { status: { in: ["SAHIPLENILDI", "CEVAP_BEKLENIYOR", "ISLEMDE"] } }, include: { owner: true }, orderBy: { updatedAt: "asc" }, take: 20 });
        if (busy.length) await ctx.reply("İşlemdeki ticketlar:\n" + busy.map((t) => `${t.publicId} · ${STATUS_LABEL[t.status]} · ${esc(t.owner?.name)}`).join("\n"));
      }
    }),
  );

  bot.command(
    "ticket",
    safe(async (ctx) => {
      if (!isPrivate(ctx)) return;
      const id = parseTicketRef(ctx.message.text.split(/\s+/)[1]);
      if (!id) return void (await ctx.reply("Kullanım: /ticket SL-000001"));
      await sendTicketToStaff(ctx.telegram, ctx.from.id, id);
    }),
  );

  bot.command(
    "devret",
    safe(async (ctx) => {
      const [, ref, to] = ctx.message.text.split(/\s+/);
      const id = parseTicketRef(ref);
      if (!id || !to) return void (await ctx.reply("Kullanım: /devret SL-000001 <personel_id>  (personel numaraları için /personel)"));
      const r = await transferTicket(ctx.from.id, id, Number(to));
      await ctx.reply(`🔁 ${r.ticket.publicId} → ${r.target.name} adlı personele devredildi.`);
      await limited(r.target.telegramId, () =>
        ctx.telegram.sendMessage(Number(r.target.telegramId), `📥 Size bir ticket devredildi: ${r.ticket.publicId}. Açmak için /ticket ${r.ticket.publicId}`),
      ).catch(() => {});
      if (r.previousOwnerId) {
        const prev = await prisma().staff.findUnique({ where: { id: r.previousOwnerId } });
        if (prev) await limited(prev.telegramId, () => ctx.telegram.sendMessage(Number(prev.telegramId), `ℹ️ ${r.ticket.publicId} ticket'ı yönetici tarafından başka personele devredildi.`)).catch(() => {});
      }
    }),
  );

  bot.command(
    "zorlakapat",
    safe(async (ctx) => {
      const [, ref, ...rest] = ctx.message.text.split(/\s+/);
      const id = parseTicketRef(ref);
      const reason = rest.join(" ").trim();
      if (!id || !reason) return void (await ctx.reply("Kullanım: /zorlakapat SL-000001 <sebep>"));
      const t = await forceClose(ctx.from.id, id, reason);
      await ctx.reply(`⛔ ${t.publicId} zorla kapatıldı. Sebep loglandı.`);
      await limited(Number(t.playerTelegramId), () =>
        ctx.telegram.sendMessage(Number(t.playerTelegramId), `🔒 <b>${t.publicId}</b> talebiniz yönetim tarafından kapatıldı.`, { parse_mode: "HTML" }),
      ).catch(() => {});
    }),
  );
}

export { errMsg, getStaffByTelegramId };
