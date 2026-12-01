import { Telegraf } from "telegraf";
import { config } from "../config";
import { clearState, getState } from "./state";
import { onPlayerFreeMessage, onPlayerState, registerPlayer, showMenu } from "./player";
import { registerTicketStaff, staffFreeMessage } from "./ticketsStaff";
import { registerWizard, onWizardState } from "./wizard";
import { registerAdmin } from "./admin";
import { errMsg, isPrivate, staffOf } from "./util";
import { botStatus } from "../status";

export function createBot() {
  const bot = new Telegraf(config.botToken());

  bot.catch((err, ctx) => {
    console.error(`[bot] ${ctx.updateType} işlenirken hata:`, err);
  });

  // Gelen her güncellemeyi kaydeder (komut ve buton verisi; kullanıcı metni kasten yazılmaz).
  bot.use(async (ctx, next) => {
    botStatus.lastUpdateAt = new Date().toISOString();
    const txt = (ctx.message as any)?.text as string | undefined;
    const what = txt?.startsWith("/") ? txt.split(/\s/)[0] : (ctx.callbackQuery as any)?.data ?? (txt ? "[metin]" : "");
    console.log(`[upd] ${ctx.updateType} ${ctx.chat?.type ?? "-"}:${ctx.chat?.id ?? "-"} from=${ctx.from?.id ?? "-"} ${what}`);
    return next();
  });

  // Veritabanından bağımsız canlılık testi: bu cevap geliyorsa bot ayakta demektir.
  bot.command("ping", (ctx) => ctx.reply("pong 🏓 bot çalışıyor"));

  bot.command("iptal", async (ctx) => {
    await clearState(ctx.from.id);
    await ctx.reply("İptal edildi.");
  });

  registerPlayer(bot);
  registerTicketStaff(bot);
  registerWizard(bot);
  registerAdmin(bot);

  // Özel sohbetteki serbest mesajların yönlendirilmesi:
  //  1) açık sihirbaz adımı  2) yetkilinin aktif ticket sohbeti  3) oyuncunun açık ticket'ı  4) menü
  bot.on("message", async (ctx, next) => {
    if (!isPrivate(ctx)) return next();
    try {
      const text = (ctx.message as any).text as string | undefined;
      if (text?.startsWith("/")) return void (await ctx.reply("Bilinmeyen komut. /yardim yazın."));

      const st = await getState(ctx.from.id);
      if (st) {
        if (st.state.startsWith("tk:") || st.state.startsWith("app:")) return void (await onPlayerState(ctx, st));
        if (st.state.startsWith("wz:")) return void (await onWizardState(ctx, st));
      }
      if (await staffFreeMessage(ctx)) return;
      if (await onPlayerFreeMessage(ctx)) return;
      const staff = await staffOf(ctx);
      if (staff) return void (await ctx.reply("YT menüsü için /yardim yazın. Oyuncu menüsü için /start."));
      await showMenu(ctx);
    } catch (e) {
      await ctx.reply(`⚠️ ${errMsg(e)}`).catch(() => {});
    }
  });

  return bot;
}
