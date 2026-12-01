import { Markup, type Telegraf } from "telegraf";
import { DateTime } from "luxon";
import type { Role } from "@prisma/client";
import { prisma } from "../db";
import { config } from "../config";
import { audit } from "../audit";
import {
  ALL_PERMISSIONS, PERMISSIONS, ROLE_LABEL, hasPermission, requirePermission, type Permission,
} from "../permissions";
import {
  addStaff, completeTask, createMeeting, createTask, decideApplication, decideLeave, pendingReport,
  removeStaff, requestLeave, setRolePermission, permissionMatrix, staffPerformance, StaffError,
} from "../services/staffService";
import { limited } from "../services/telegramSend";
import { createLoginToken } from "../web/auth";
import { fmt, parseDateOnly, parseIstanbul, TZ } from "../time";
import { esc, safe, staffOf, isPrivate } from "./util";

const ROLES = Object.keys(ROLE_LABEL) as Role[];

async function defaultGroup() {
  const s = await prisma().setting.findUnique({ where: { key: "defaultGroup" } });
  if (s) return BigInt(s.value);
  const g = await prisma().targetGroup.findFirst({ orderBy: { id: "asc" } });
  return g ? g.chatId : null;
}

export function registerAdmin(bot: Telegraf) {
  bot.command("yardim", safe(async (ctx) => {
    const s = await staffOf(ctx);
    if (!s) return void (await ctx.reply("Destek talebi oluşturmak için /start yazın."));
    const lines = ["<b>Komutlar</b>", "/ticketler – size ait açık ticketlar", "/bekleyen – sahiplenilmemiş ticketlar", "/ticket SL-000001 – ticket'ı aç", "/bitir – ticket sohbetinden çık", "/gorevlerim, /gorev_bitir &lt;id&gt;", "/izin_talep GG.AA.YYYY GG.AA.YYYY sebep", "/panel – web panel giriş bağlantısı"];
    const add = async (p: Permission, text: string[]) => { if (await hasPermission(s, p)) lines.push(...text); };
    await add("ticket.transfer", ["/devret SL-000001 &lt;personel_id&gt;"]);
    await add("ticket.forceclose", ["/zorlakapat SL-000001 &lt;sebep&gt;"]);
    await add("broadcast.send", ["/duyuru – gruba duyuru"]);
    await add("schedule.manage", ["/zamanla – zamanlanmış mesaj", "/zamanlananlar – düzenle/sil", "/gonderimler – gönderim geçmişi"]);
    await add("staff.manage", ["/personel_ekle &lt;telegram_id&gt; &lt;ROL&gt; &lt;ad&gt;", "/personel_cikar &lt;personel_id&gt;"]);
    await add("role.manage", ["/roller", "/yetki_ver &lt;ROL&gt; &lt;izin&gt;", "/yetki_al &lt;ROL&gt; &lt;izin&gt;"]);
    await add("task.manage", ["/gorev &lt;personel_id&gt; &lt;görev&gt;"]);
    await add("leave.decide", ["/izin_talepleri"]);
    await add("application.decide", ["/basvurular"]);
    await add("meeting.manage", ["/toplanti GG.AA.YYYY SS:DD başlık"]);
    await add("poll.manage", ["/anket Soru | Seçenek 1 | Seçenek 2"]);
    await add("report.view", ["/rapor"]);
    await add("audit.view", ["/kayitlar"]);
    await add("settings.manage", ["/hedefler, grupta: /hedef_ekle, /hedef_sil, /varsayilan_grup"]);
    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  }));

  bot.command("panel", safe(async (ctx) => {
    if (!isPrivate(ctx)) return;
    const s = await staffOf(ctx);
    if (!s) throw new StaffError("Bu komut yalnızca YT personeli içindir.");
    const url = `${config.panelUrl}/login?token=${createLoginToken(s.id)}`;
    await audit(s, "panel.link", "Staff", s.id);
    await ctx.reply(`🔐 Web panel giriş bağlantınız (5 dk geçerli, tek kullanımlık):\n${url}`, { link_preview_options: { is_disabled: true } });
  }));

  // ───── Personel & roller ─────
  bot.command("personel", safe(async (ctx) => {
    if (!isPrivate(ctx)) return;
    const s = await staffOf(ctx);
    if (!s) throw new StaffError("Bu komut yalnızca YT personeli içindir.");
    const list = await prisma().staff.findMany({ where: { active: true }, orderBy: { id: "asc" } });
    await ctx.reply("Personel:\n" + list.map((p) => `#${p.id} ${esc(p.name)} · ${ROLE_LABEL[p.role]} · ${p.telegramId}`).join("\n"), { parse_mode: "HTML" });
  }));

  bot.command("personel_ekle", safe(async (ctx) => {
    const [, tg, role, ...name] = ctx.message.text.split(/\s+/);
    if (!tg || !/^\d+$/.test(tg) || !ROLES.includes(role as Role) || !name.length)
      return void (await ctx.reply(`Kullanım: /personel_ekle <telegram_id> <ROL> <ad>\nRoller: ${ROLES.join(", ")}`));
    const s = await addStaff(ctx.from.id, { telegramId: BigInt(tg), role: role as Role, name: name.join(" ") });
    await ctx.reply(`✅ ${s.name} → ${ROLE_LABEL[s.role]} (#${s.id}). Personelin bota /start yazması gerekir.`);
  }));

  bot.command("personel_cikar", safe(async (ctx) => {
    const id = Number(ctx.message.text.split(/\s+/)[1]);
    if (!id) return void (await ctx.reply("Kullanım: /personel_cikar <personel_id>"));
    const r = await removeStaff(ctx.from.id, id);
    await ctx.reply(`✅ ${r.target.name} personelden çıkarıldı.${r.orphaned ? `\n⚠️ Üzerinde ${r.orphaned} açık ticket var; /devret ile başkasına aktarın.` : ""}`);
  }));

  bot.command("roller", safe(async (ctx) => {
    await requirePermission(await staffOf(ctx), "role.manage");
    const m = await permissionMatrix();
    await ctx.reply(
      ROLES.map((r) => `<b>${ROLE_LABEL[r]}</b> (${r})\n${(m[r] ?? []).sort().join(", ") || "-"}`).join("\n\n") + `\n\nİzinler:\n${ALL_PERMISSIONS.map((p) => `${p} – ${PERMISSIONS[p]}`).join("\n")}`,
      { parse_mode: "HTML" },
    );
  }));

  for (const [cmd, enabled] of [["yetki_ver", true], ["yetki_al", false]] as const) {
    bot.command(cmd, safe(async (ctx) => {
      const [, role, perm] = ctx.message.text.split(/\s+/);
      if (!ROLES.includes(role as Role) || !ALL_PERMISSIONS.includes(perm as Permission)) return void (await ctx.reply(`Kullanım: /${cmd} <ROL> <izin>  (liste için /roller)`));
      await setRolePermission(ctx.from.id, role as Role, perm as Permission, enabled);
      await ctx.reply(`✅ ${ROLE_LABEL[role as Role]}: ${perm} ${enabled ? "verildi" : "kaldırıldı"}.`);
    }));
  }

  // ───── Görevler ─────
  bot.command("gorev", safe(async (ctx) => {
    const [, id, ...rest] = ctx.message.text.split(/\s+/);
    if (!Number(id) || !rest.length) return void (await ctx.reply("Kullanım: /gorev <personel_id> <görev metni>"));
    const t = await createTask(ctx.from.id, Number(id), rest.join(" "));
    const a = await prisma().staff.findUnique({ where: { id: t.assigneeId } });
    await ctx.reply(`✅ Görev #${t.id} atandı.`);
    if (a) await limited(a.telegramId, () => ctx.telegram.sendMessage(Number(a.telegramId), `📌 Yeni görev #${t.id}: ${t.title}\nTamamlayınca: /gorev_bitir ${t.id}`)).catch(() => {});
  }));

  bot.command("gorevlerim", safe(async (ctx) => {
    const s = await staffOf(ctx);
    if (!s) throw new StaffError("Bu komut yalnızca YT personeli içindir.");
    const l = await prisma().task.findMany({ where: { assigneeId: s.id, status: "ACIK" } });
    await ctx.reply(l.length ? l.map((t) => `#${t.id} ${t.title}`).join("\n") : "Açık göreviniz yok.");
  }));

  bot.command("gorev_bitir", safe(async (ctx) => {
    const s = await staffOf(ctx);
    if (!s) throw new StaffError("Bu komut yalnızca YT personeli içindir.");
    await completeTask(s, Number(ctx.message.text.split(/\s+/)[1]));
    await ctx.reply("✅ Görev tamamlandı.");
  }));

  // ───── İzin talepleri ─────
  bot.command("izin_talep", safe(async (ctx) => {
    const s = await staffOf(ctx);
    if (!s) throw new StaffError("Bu komut yalnızca YT personeli içindir.");
    const [, a, b, ...reason] = ctx.message.text.split(/\s+/);
    const from = a && parseDateOnly(a), to = b && parseDateOnly(b);
    if (!from || !to || !reason.length) return void (await ctx.reply("Kullanım: /izin_talep GG.AA.YYYY GG.AA.YYYY sebep"));
    const l = await requestLeave(s, from, to, reason.join(" "));
    await ctx.reply(`✅ İzin talebiniz alındı (#${l.id}).`);
  }));

  bot.command("izin_talepleri", safe(async (ctx) => {
    await requirePermission(await staffOf(ctx), "leave.decide");
    const l = await prisma().leaveRequest.findMany({ where: { status: "BEKLIYOR" }, include: { staff: true }, orderBy: { id: "asc" }, take: 15 });
    if (!l.length) return void (await ctx.reply("Bekleyen izin talebi yok."));
    for (const x of l)
      await ctx.reply(`#${x.id} ${esc(x.staff.name)}\n${DateTime.fromJSDate(x.fromDate, { zone: TZ }).toFormat("dd.MM.yyyy")} – ${DateTime.fromJSDate(x.toDate, { zone: TZ }).toFormat("dd.MM.yyyy")}\n${esc(x.reason)}`, {
        parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback("✅ Onayla", `lv:ok:${x.id}`), Markup.button.callback("❌ Reddet", `lv:no:${x.id}`)]]),
      });
  }));

  bot.action(/^lv:(ok|no):(\d+)$/, safe(async (ctx) => {
    const [, d, id] = (ctx as any).match as string[];
    const l = await decideLeave(ctx.from!.id, Number(id), d === "ok");
    await ctx.answerCbQuery(d === "ok" ? "Onaylandı" : "Reddedildi");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    await limited(l.staff.telegramId, () => ctx.telegram.sendMessage(Number(l.staff.telegramId), `İzin talebiniz #${l.id} ${d === "ok" ? "✅ onaylandı" : "❌ reddedildi"}.`)).catch(() => {});
  }));

  // ───── Başvurular ─────
  bot.command("basvurular", safe(async (ctx) => {
    await requirePermission(await staffOf(ctx), "application.decide");
    const l = await prisma().staffApplication.findMany({ where: { status: "BEKLIYOR" }, orderBy: { id: "asc" }, take: 10 });
    if (!l.length) return void (await ctx.reply("Bekleyen başvuru yok."));
    for (const a of l)
      await ctx.reply(`<b>#${a.id}</b> ${esc(a.name)}${a.username ? ` (@${esc(a.username)})` : ""}\n\n${esc(a.text.slice(0, 1500))}`, {
        parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback("✅ Kabul", `ap:ok:${a.id}`), Markup.button.callback("❌ Red", `ap:no:${a.id}`)]]),
      });
  }));

  bot.action(/^ap:(ok|no):(\d+)$/, safe(async (ctx) => {
    const [, d, id] = (ctx as any).match as string[];
    const a = await decideApplication(ctx.from!.id, Number(id), d === "ok");
    await ctx.answerCbQuery(d === "ok" ? "Kabul edildi" : "Reddedildi");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    await limited(a.telegramId, () => ctx.telegram.sendMessage(Number(a.telegramId), d === "ok" ? "🎉 Personel başvurunuz kabul edildi. Yönetimden haber bekleyin." : "Personel başvurunuz bu sefer kabul edilmedi. İlginiz için teşekkürler.")).catch(() => {});
  }));

  // ───── Toplantı, anket ─────
  bot.command("toplanti", safe(async (ctx) => {
    const m = /^\/toplanti(?:@\w+)?\s+(\d{2}\.\d{2}\.\d{4}\s+\d{2}:\d{2})\s+(.+)$/s.exec(ctx.message.text);
    const when = m && parseIstanbul(m[1]);
    if (!m || !when) return void (await ctx.reply("Kullanım: /toplanti GG.AA.YYYY SS:DD başlık"));
    const meeting = await createMeeting(ctx.from.id, m[2].trim(), when, await defaultGroup());
    await ctx.reply(`✅ Toplantı planlandı (#${meeting.id}): ${fmt(when)}\nHatırlatmalar: 1 gün önce, 1 saat önce ve başlangıçta (varsayılan gruba).`);
  }));

  bot.command("anket", safe(async (ctx) => {
    const s = await requirePermission(await staffOf(ctx), "poll.manage");
    const parts = ctx.message.text.replace(/^\/anket(@\w+)?\s*/, "").split("|").map((x) => x.trim()).filter(Boolean);
    if (parts.length < 3 || parts.length > 11) return void (await ctx.reply("Kullanım: /anket Soru | Seçenek 1 | Seçenek 2 (en çok 10 seçenek)"));
    const chat = await defaultGroup();
    if (!chat) throw new StaffError("Hedef grup yok. Grupta /hedef_ekle yazın.");
    const [q, ...opts] = parts;
    const sent = await limited(chat, () => ctx.telegram.sendPoll(Number(chat), q, opts, { is_anonymous: true }));
    await prisma().poll.create({ data: { chatId: chat, messageId: sent.message_id, question: q, options: opts, createdById: s.id } });
    await audit(s, "poll.create", "Poll", sent.message_id, { question: q });
    await ctx.reply("✅ Anket gruba gönderildi.");
  }));

  bot.command("varsayilan_grup", safe(async (ctx) => {
    if (isPrivate(ctx)) return void (await ctx.reply("Bu komutu ilgili grubun içinde yazın."));
    const s = await requirePermission(await staffOf(ctx), "settings.manage");
    await prisma().setting.upsert({ where: { key: "defaultGroup" }, create: { key: "defaultGroup", value: String(ctx.chat.id) }, update: { value: String(ctx.chat.id) } });
    await audit(s, "settings.defaultGroup", "Setting", "defaultGroup", { chatId: String(ctx.chat.id) });
    await ctx.reply("✅ Bu grup anket/toplantı hatırlatmaları için varsayılan grup yapıldı.");
  }));

  // ───── Raporlar ─────
  bot.command("rapor", safe(async (ctx) => {
    await requirePermission(await staffOf(ctx), "report.view");
    const [perf, pend] = [await staffPerformance(new Date(Date.now() - 30 * 86_400_000)), await pendingReport()];
    await ctx.reply(
      `<b>Bekleyen talepler</b>\nSahiplenilmemiş ticket: ${pend.unclaimedTickets}\nPersonel cevabı bekleyen: ${pend.ticketsWaitingForStaff}\nBekleyen izin: ${pend.pendingLeaves}\nBekleyen başvuru: ${pend.pendingApplications}\nAçık görev: ${pend.openTasks}\nAktif zamanlanmış mesaj: ${pend.activeSchedules}\n\n<b>Son 30 gün performans</b>\n` +
        (perf.map((p) => `${esc(p.name)}: sahiplenme ${p.claimed}, cevap ${p.replies}, kapatma ${p.closed}${p.avgResolveMinutes != null ? `, ort. ${p.avgResolveMinutes} dk` : ""}`).join("\n") || "-"),
      { parse_mode: "HTML" },
    );
  }));

  bot.command("kayitlar", safe(async (ctx) => {
    await requirePermission(await staffOf(ctx), "audit.view");
    const l = await prisma().auditLog.findMany({ orderBy: { id: "desc" }, take: 15, include: { actor: true } });
    await ctx.reply(l.map((x) => `${fmt(x.createdAt)} · ${esc(x.actor?.name ?? "sistem/oyuncu")} · ${x.action} ${x.entity}#${x.entityId ?? ""}`).join("\n") || "Kayıt yok.");
  }));
}
