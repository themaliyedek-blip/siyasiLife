import { Markup, type Context, type Telegraf } from "telegraf";
import type { TicketCategory } from "@prisma/client";
import { prisma } from "../db";
import { CATEGORY_LABEL, STATUS_LABEL, createTicket, openTicketOfPlayer, playerMessage } from "../services/ticketService";
import { submitApplication } from "../services/staffService";
import { esc, extract, displayName, safe, cbData, isPrivate } from "./util";
import { clearState, setState, type State } from "./state";
import { limited } from "../services/telegramSend";
import { notifyNewTicket, notifyOwnerOfPlayerMessage } from "./ticketsStaff";

export const playerMenu = () =>
  Markup.inlineKeyboard([
    [Markup.button.callback("🎫 Destek talebi oluştur", "tk:new")],
    [Markup.button.callback("📋 Taleplerim", "tk:mine")],
    [Markup.button.callback("🛡 Personel başvurusu", "app:new")],
  ]);

export async function showMenu(ctx: Context) {
  await ctx.reply("Merhaba! SiyasiLife destek botuna hoş geldiniz.\nNe yapmak istersiniz?", playerMenu());
}

export function registerPlayer(bot: Telegraf) {
  bot.start(
    safe(async (ctx) => {
      if (!isPrivate(ctx)) {
        await ctx.reply(`Destek talebi ve başvuru için bana özelden yazın: https://t.me/${ctx.botInfo.username}`);
        return;
      }
      await clearState(ctx.from!.id);
      await showMenu(ctx);
    }),
  );

  bot.action("menu", safe(async (ctx) => { await ctx.answerCbQuery(); await showMenu(ctx); }));

  bot.action(
    "tk:new",
    safe(async (ctx) => {
      await ctx.answerCbQuery();
      const open = await openTicketOfPlayer(BigInt(ctx.from!.id));
      if (open) {
        await ctx.reply(
          `Açık bir talebiniz var: <b>${open.publicId}</b> (${STATUS_LABEL[open.status]}).\nYeni mesajlarınız bu talebe eklenir; yazmanız yeterli. Talep kapandıktan sonra yenisini açabilirsiniz.`,
          { parse_mode: "HTML" },
        );
        return;
      }
      const rows = (Object.keys(CATEGORY_LABEL) as TicketCategory[]).map((c) => [Markup.button.callback(CATEGORY_LABEL[c], `tk:cat:${c}`)]);
      await ctx.reply("Talebinizin kategorisini seçin:", Markup.inlineKeyboard(rows));
    }),
  );

  bot.action(
    /^tk:cat:(\w+)$/,
    safe(async (ctx) => {
      await ctx.answerCbQuery();
      const cat = (ctx as any).match[1] as TicketCategory;
      if (!(cat in CATEGORY_LABEL)) return;
      await setState(ctx.from!.id, "tk:subject", { category: cat });
      await ctx.reply(
        `<b>${CATEGORY_LABEL[cat]}</b> seçildi.\nSorununuzu ayrıntılı yazın. Fotoğraf, video veya belge de ekleyebilirsiniz.\nVazgeçmek için /iptal`,
        { parse_mode: "HTML" },
      );
    }),
  );

  bot.action(
    "tk:mine",
    safe(async (ctx) => {
      await ctx.answerCbQuery();
      const list = await prisma().ticket.findMany({ where: { playerTelegramId: BigInt(ctx.from!.id) }, orderBy: { id: "desc" }, take: 10 });
      if (!list.length) return void (await ctx.reply("Henüz talebiniz yok."));
      await ctx.reply(
        list.map((t) => `<b>${t.publicId}</b> · ${CATEGORY_LABEL[t.category]} · ${STATUS_LABEL[t.status]}\n${esc(t.subject.slice(0, 60))}`).join("\n\n"),
        { parse_mode: "HTML" },
      );
    }),
  );

  bot.action(
    "app:new",
    safe(async (ctx) => {
      await ctx.answerCbQuery();
      await setState(ctx.from!.id, "app:text", {});
      await ctx.reply("Personel başvurunuzu yazın: yaşınız, deneyiminiz, neden başvurduğunuz ve günlük aktif olduğunuz saatler.\nVazgeçmek için /iptal");
    }),
  );
}

/** Oyuncunun sihirbaz adımlarında gelen mesajları. */
export async function onPlayerState(ctx: Context, st: State) {
  const msg = (ctx.message as any);
  const content = extract(msg);
  const from = ctx.from!;

  if (st.state === "tk:subject") {
    if (!content) return void (await ctx.reply("Bu mesaj türü desteklenmiyor. Metin, fotoğraf, video veya belge gönderin."));
    const subject = (content.text ?? "").trim().slice(0, 80) || "(ek dosya)";
    const ticket = await createTicket({
      playerTelegramId: BigInt(from.id),
      playerUsername: from.username ?? null,
      playerName: displayName(from),
      category: st.data.category as TicketCategory,
      subject,
      text: content.text,
      fileId: content.fileId,
      fileKind: content.fileKind,
    });
    await clearState(from.id);
    await ctx.reply(
      `✅ Talebiniz alındı.\nTicket ID: <b>${ticket.publicId}</b>\nBir yetkili sahiplendiğinde size buradan yazacak. Ek bilgi için bu sohbete mesaj yazabilirsiniz.`,
      { parse_mode: "HTML" },
    );
    await notifyNewTicket(ctx.telegram, ticket);
    return;
  }

  if (st.state === "app:text") {
    if (!content?.text) return void (await ctx.reply("Lütfen başvurunuzu metin olarak yazın."));
    await submitApplication({ telegramId: BigInt(from.id), username: from.username ?? null, name: displayName(from), text: content.text.slice(0, 3000) });
    await clearState(from.id);
    await ctx.reply("✅ Başvurunuz alındı. Değerlendirme sonucu size bildirilecek.");
    return;
  }
}

/** Açık ticket'ı olan oyuncunun serbest mesajlarını ticket'a ekler ve sahibine iletir. */
export async function onPlayerFreeMessage(ctx: Context): Promise<boolean> {
  const from = ctx.from!;
  const ticket = await openTicketOfPlayer(BigInt(from.id));
  if (!ticket) return false;
  const content = extract(ctx.message);
  if (!content) {
    await ctx.reply("Bu mesaj türü desteklenmiyor. Metin, fotoğraf, video veya belge gönderin.");
    return true;
  }
  await playerMessage(ticket.id, content);
  await notifyOwnerOfPlayerMessage(ctx.telegram, ticket.id, ctx.chat!.id, (ctx.message as any).message_id);
  await limited(from.id, () => ctx.reply(`📨 ${ticket.publicId} talebinize eklendi.`));
  return true;
}
