import { Markup, type Context, type Telegraf } from "telegraf";
import { prisma } from "../db";
import { hasPermission, requirePermission } from "../permissions";
import { audit } from "../audit";
import { broadcastNow, createSchedule, deleteSchedule, updateSchedule } from "../services/broadcastService";
import { keyboardOf, limited, parseButtons, type UrlButton } from "../services/telegramSend";
import { fmt, parseIstanbul } from "../time";
import { esc, safe, staffOf, cbData, isPrivate } from "./util";
import { clearState, getState, setState, type State } from "./state";

const REPEAT_LABEL = { NONE: "Tek seferlik", DAILY: "Her gün", WEEKLY: "Her hafta", MONTHLY: "Her ay" } as const;
type RepeatKey = keyof typeof REPEAT_LABEL;

async function needPerm(ctx: Context, perm: "broadcast.send" | "schedule.manage") {
  const s = await staffOf(ctx);
  await requirePermission(s, perm);
  return s!;
}

async function askGroup(ctx: Context, mode: "bc" | "sch") {
  const groups = await prisma().targetGroup.findMany({ orderBy: { id: "asc" } });
  if (!groups.length) return void (await ctx.reply("Kayıtlı hedef grup yok. Botu gruba ekleyin, grupta /hedef_ekle yazın."));
  await setState(ctx.from!.id, "wz:group", { mode });
  await ctx.reply("Hedef grubu seçin:", Markup.inlineKeyboard(groups.map((g) => [Markup.button.callback(g.title, `wz:g:${g.chatId}`)])));
}

async function summary(ctx: Context, d: Record<string, any>) {
  const group = await prisma().targetGroup.findUnique({ where: { chatId: BigInt(d.chatId) } });
  // Önizleme: mesajın grupta nasıl görüneceği
  await ctx.telegram.copyMessage(ctx.chat!.id, Number(d.src.chatId), d.src.msgId, { reply_markup: keyboardOf(d.buttons) });
  const lines = [
    `<b>${d.mode === "sch" ? "Zamanlanmış mesaj" : "Duyuru"} önizleme</b>`,
    `Grup: ${esc(group?.title ?? String(d.chatId))}`,
    d.mode === "sch" ? `Zaman: ${fmt(new Date(d.runAt))} (Europe/Istanbul)\nTekrar: ${REPEAT_LABEL[d.repeat as RepeatKey]}` : "Gönderim: şimdi",
    `Sabitle: ${d.pin ? "evet" : "hayır"}`,
    "",
    "Yukarıdaki mesaj bu şekilde gönderilecek. Onaylıyor musunuz?",
  ];
  await ctx.reply(lines.join("\n"), {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard([[Markup.button.callback("✅ Onayla", "wz:ok"), Markup.button.callback("❌ İptal", "wz:cancel")]]),
  });
}

async function askPin(ctx: Context) {
  await ctx.reply("Mesaj gruba sabitlensin mi?", Markup.inlineKeyboard([[Markup.button.callback("📌 Sabitle", "wz:pin:1"), Markup.button.callback("Sabitleme", "wz:pin:0")]]));
}

async function afterButtons(ctx: Context, d: Record<string, any>) {
  if (d.mode === "sch") {
    await setState(ctx.from!.id, "wz:time", d);
    await ctx.reply("Gönderim tarih ve saatini yazın (Europe/Istanbul):\n<code>GG.AA.YYYY SS:DD</code>  örn. <code>25.12.2026 20:30</code>", { parse_mode: "HTML" });
  } else {
    await setState(ctx.from!.id, "wz:pinwait", d);
    await askPin(ctx);
  }
}

export function registerWizard(bot: Telegraf) {
  bot.command("duyuru", safe(async (ctx) => { if (!isPrivate(ctx)) return; await needPerm(ctx, "broadcast.send"); await askGroup(ctx, "bc"); }));
  bot.command("zamanla", safe(async (ctx) => { if (!isPrivate(ctx)) return; await needPerm(ctx, "schedule.manage"); await askGroup(ctx, "sch"); }));

  bot.action(
    /^wz:g:(-?\d+)$/,
    safe(async (ctx) => {
      const st = await getState(ctx.from!.id);
      if (st?.state !== "wz:group") return void (await ctx.answerCbQuery("Oturum süresi doldu, komutu tekrar yazın."));
      await needPerm(ctx, st.data.mode === "sch" ? "schedule.manage" : "broadcast.send");
      await ctx.answerCbQuery();
      await setState(ctx.from!.id, "wz:content", { ...st.data, chatId: (ctx as any).match[1] });
      await ctx.reply("Mesajı şimdi gönderin. Metin, fotoğraf, video veya belge olabilir; biçimlendirme (kalın, italik, bağlantı) aynen korunur.\nİptal: /iptal");
    }),
  );

  bot.action("wz:skipbtn", safe(async (ctx) => {
    const st = await getState(ctx.from!.id);
    if (st?.state !== "wz:buttons") return void (await ctx.answerCbQuery());
    await ctx.answerCbQuery();
    await afterButtons(ctx, st.data);
  }));

  bot.action(/^wz:rep:(NONE|DAILY|WEEKLY|MONTHLY)$/, safe(async (ctx) => {
    const st = await getState(ctx.from!.id);
    if (st?.state !== "wz:repeat") return void (await ctx.answerCbQuery());
    await ctx.answerCbQuery();
    const d = { ...st.data, repeat: (ctx as any).match[1] };
    await setState(ctx.from!.id, "wz:pinwait", d);
    await askPin(ctx);
  }));

  bot.action(/^wz:pin:([01])$/, safe(async (ctx) => {
    const st = await getState(ctx.from!.id);
    if (st?.state !== "wz:pinwait") return void (await ctx.answerCbQuery());
    await ctx.answerCbQuery();
    const d = { ...st.data, pin: (ctx as any).match[1] === "1" };
    await setState(ctx.from!.id, "wz:confirm", d);
    await summary(ctx, d);
  }));

  bot.action("wz:cancel", safe(async (ctx) => {
    await clearState(ctx.from!.id);
    await ctx.answerCbQuery("İptal edildi");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  }));

  bot.action("wz:ok", safe(async (ctx) => {
    const st = await getState(ctx.from!.id);
    if (st?.state !== "wz:confirm") return void (await ctx.answerCbQuery("Bu onay artık geçerli değil."));
    const d = st.data;
    // Çift tıklamaya karşı önce durumu temizle
    await clearState(ctx.from!.id);
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    const base = { targetChatId: BigInt(d.chatId), sourceChatId: BigInt(d.src.chatId), sourceMessageId: d.src.msgId as number, buttons: d.buttons as UrlButton[] | null, pin: !!d.pin };
    if (d.mode === "sch") {
      const m = await createSchedule(ctx.from!.id, { ...base, runAt: new Date(d.runAt), repeat: d.repeat });
      await ctx.answerCbQuery("Zamanlandı ✅");
      await ctx.reply(`✅ Zamanlandı (#${m.id}): ${fmt(m.runAt)}${m.repeat !== "NONE" ? ` · ${REPEAT_LABEL[m.repeat]}` : ""}\nYönetmek için /zamanlananlar`);
    } else {
      await broadcastNow(ctx.telegram, ctx.from!.id, base);
      await ctx.answerCbQuery("Gönderildi ✅");
      await ctx.reply("✅ Duyuru gruba gönderildi.");
    }
  }));

  // ───── Zamanlanmış mesaj listesi ve yönetimi ─────
  bot.command("zamanlananlar", safe(async (ctx) => {
    if (!isPrivate(ctx)) return;
    await needPerm(ctx, "schedule.manage");
    const list = await prisma().scheduledMessage.findMany({ where: { status: "ACTIVE" }, orderBy: { runAt: "asc" }, take: 10 });
    if (!list.length) return void (await ctx.reply("Aktif zamanlanmış mesaj yok. Oluşturmak için /zamanla"));
    for (const m of list) {
      const g = await prisma().targetGroup.findUnique({ where: { chatId: m.targetChatId } });
      await ctx.reply(
        `<b>#${m.id}</b> · ${fmt(m.runAt)} · ${REPEAT_LABEL[m.repeat]}\nGrup: ${esc(g?.title ?? String(m.targetChatId))}${m.pin ? " · 📌" : ""}`,
        { parse_mode: "HTML", ...Markup.inlineKeyboard([
          [Markup.button.callback("👁 Önizle", `sl:view:${m.id}`), Markup.button.callback("🗑 Sil", `sl:del:${m.id}`)],
          [Markup.button.callback("✏️ İçerik", `sl:ec:${m.id}`), Markup.button.callback("🕐 Zaman", `sl:et:${m.id}`)],
        ]) },
      );
    }
  }));

  bot.action(/^sl:view:(\d+)$/, safe(async (ctx) => {
    await needPerm(ctx, "schedule.manage");
    const m = await prisma().scheduledMessage.findUnique({ where: { id: Number((ctx as any).match[1]) } });
    if (!m) return void (await ctx.answerCbQuery("Bulunamadı"));
    await ctx.answerCbQuery();
    await ctx.telegram.copyMessage(ctx.chat!.id, Number(m.sourceChatId), m.sourceMessageId, { reply_markup: keyboardOf(m.buttons) });
  }));

  bot.action(/^sl:del:(\d+)$/, safe(async (ctx) => {
    await deleteSchedule(ctx.from!.id, Number((ctx as any).match[1]));
    await ctx.answerCbQuery("Silindi 🗑");
    await ctx.editMessageText("🗑 Zamanlanmış mesaj silindi.").catch(() => {});
  }));

  bot.action(/^sl:ec:(\d+)$/, safe(async (ctx) => {
    await needPerm(ctx, "schedule.manage");
    await ctx.answerCbQuery();
    await setState(ctx.from!.id, "wz:edit-content", { id: Number((ctx as any).match[1]) });
    await ctx.reply("Yeni mesaj içeriğini gönderin (iptal: /iptal).");
  }));

  bot.action(/^sl:et:(\d+)$/, safe(async (ctx) => {
    await needPerm(ctx, "schedule.manage");
    await ctx.answerCbQuery();
    await setState(ctx.from!.id, "wz:edit-time", { id: Number((ctx as any).match[1]) });
    await ctx.reply("Yeni tarih ve saati yazın: <code>GG.AA.YYYY SS:DD</code>", { parse_mode: "HTML" });
  }));

  bot.command("gonderimler", safe(async (ctx) => {
    if (!isPrivate(ctx)) return;
    const s = await staffOf(ctx);
    if (!s || !((await hasPermission(s, "schedule.manage")) || (await hasPermission(s, "broadcast.send")))) await requirePermission(null, "schedule.manage");
    const list = await prisma().sentMessage.findMany({ orderBy: { id: "desc" }, take: 15 });
    if (!list.length) return void (await ctx.reply("Henüz gönderim yok."));
    const groups = await prisma().targetGroup.findMany();
    const title = (id: bigint) => groups.find((g) => g.chatId === id)?.title ?? String(id);
    await ctx.reply("Son gönderimler:\n\n" + list.map((m) => `${m.ok ? "✅" : "❌"} ${fmt(m.sentAt)} · ${m.kind === "scheduled" ? "zamanlı" : "duyuru"} · ${esc(title(m.chatId))}${m.error ? `\n   ${esc(m.error)}` : ""}`).join("\n"), { parse_mode: "HTML" });
  }));

  // ───── Hedef grup kaydı (grupta çalışır) ─────
  bot.command("hedef_ekle", safe(async (ctx) => {
    if (isPrivate(ctx)) return void (await ctx.reply("Bu komutu hedef olacak grubun içinde yazın."));
    const s = await staffOf(ctx);
    await requirePermission(s, "settings.manage");
    const title = (ctx.chat as any).title ?? String(ctx.chat.id);
    await prisma().targetGroup.upsert({ where: { chatId: BigInt(ctx.chat.id) }, create: { chatId: BigInt(ctx.chat.id), title }, update: { title } });
    await audit(s, "group.add", "TargetGroup", String(ctx.chat.id), { title });
    await ctx.reply(`✅ "${title}" hedef grup olarak kaydedildi.`);
  }));

  bot.command("hedef_sil", safe(async (ctx) => {
    if (isPrivate(ctx)) return void (await ctx.reply("Bu komutu ilgili grubun içinde yazın."));
    const s = await staffOf(ctx);
    await requirePermission(s, "settings.manage");
    await prisma().targetGroup.deleteMany({ where: { chatId: BigInt(ctx.chat.id) } });
    await audit(s, "group.remove", "TargetGroup", String(ctx.chat.id));
    await ctx.reply("Grup hedef listesinden çıkarıldı.");
  }));

  bot.command("hedefler", safe(async (ctx) => {
    if (!isPrivate(ctx)) return;
    await requirePermission(await staffOf(ctx), "settings.manage");
    const g = await prisma().targetGroup.findMany();
    await ctx.reply(g.length ? g.map((x) => `${esc(x.title)} (${x.chatId})`).join("\n") : "Kayıtlı hedef grup yok.");
  }));
}

/** Sihirbaz adımlarında gelen serbest mesajlar. */
export async function onWizardState(ctx: Context, st: State) {
  const from = ctx.from!;
  const msg = ctx.message as any;

  if (st.state === "wz:content") {
    const supported = msg.text || msg.photo || msg.video || msg.document || msg.animation;
    if (!supported) return void (await ctx.reply("Bu mesaj türü desteklenmiyor. Metin, fotoğraf, video veya belge gönderin."));
    const d = { ...st.data, src: { chatId: String(ctx.chat!.id), msgId: msg.message_id } };
    await setState(from.id, "wz:buttons", d);
    await ctx.reply(
      "İsterseniz mesajın altına buton ekleyin. Her satıra bir buton:\n<code>Buton metni|https://adres</code>\nEklemek istemiyorsanız Atla'ya basın.",
      { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback("Atla", "wz:skipbtn")]]) },
    );
    return;
  }

  if (st.state === "wz:buttons") {
    const buttons = msg.text ? parseButtons(msg.text) : null;
    if (!buttons) return void (await ctx.reply("Biçim hatalı. Her satır <code>Buton metni|https://adres</code> olmalı.", { parse_mode: "HTML" }));
    await afterButtons(ctx, { ...st.data, buttons });
    return;
  }

  if (st.state === "wz:time") {
    const when = msg.text ? parseIstanbul(msg.text) : null;
    if (!when) return void (await ctx.reply("Tarih anlaşılamadı. Örnek: <code>25.12.2026 20:30</code>", { parse_mode: "HTML" }));
    if (when.getTime() < Date.now()) return void (await ctx.reply("Bu zaman geçmişte. Gelecek bir zaman yazın."));
    await setState(from.id, "wz:repeat", { ...st.data, runAt: when.toISOString() });
    await ctx.reply(
      `Zaman: ${fmt(when)}\nTekrar seçin:`,
      Markup.inlineKeyboard([
        [Markup.button.callback("Tek seferlik", "wz:rep:NONE"), Markup.button.callback("Günlük", "wz:rep:DAILY")],
        [Markup.button.callback("Haftalık", "wz:rep:WEEKLY"), Markup.button.callback("Aylık", "wz:rep:MONTHLY")],
      ]),
    );
    return;
  }

  if (st.state === "wz:edit-content") {
    const supported = msg.text || msg.photo || msg.video || msg.document || msg.animation;
    if (!supported) return void (await ctx.reply("Bu mesaj türü desteklenmiyor."));
    await updateSchedule(from.id, st.data.id, { sourceChatId: BigInt(ctx.chat!.id), sourceMessageId: msg.message_id });
    await clearState(from.id);
    await ctx.reply(`✅ #${st.data.id} içeriği güncellendi.`);
    return;
  }

  if (st.state === "wz:edit-time") {
    const when = msg.text ? parseIstanbul(msg.text) : null;
    if (!when) return void (await ctx.reply("Tarih anlaşılamadı. Örnek: <code>25.12.2026 20:30</code>", { parse_mode: "HTML" }));
    await updateSchedule(from.id, st.data.id, { runAt: when });
    await clearState(from.id);
    await ctx.reply(`✅ #${st.data.id} yeni zamanı: ${fmt(when)}`);
    return;
  }

  // Düğme bekleyen adımlarda yazı gelirse yönlendir
  await ctx.reply("Lütfen yukarıdaki düğmelerden birini seçin ya da /iptal yazın.");
}

export { limited };
