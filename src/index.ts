import { config, missingEnv } from "./config";
import { prisma, closeDb } from "./db";
import { createBot } from "./bot";
import { createWebApp } from "./web/server";
import { startScheduler, stopScheduler } from "./services/scheduler";
import { seed } from "./seed";
import { botStatus } from "./status";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const tgCode = (e: unknown): number | undefined => (e as any)?.response?.error_code;

process.on("unhandledRejection", (e) => console.error("[sys] unhandledRejection:", e));
process.on("uncaughtException", (e) => {
  console.error("[sys] uncaughtException:", e);
  process.exit(1); // Railway yeniden başlatır
});

async function main() {
  const missing = missingEnv();
  if (missing.length) {
    console.error(`[sys] EKSİK ORTAM DEĞİŞKENİ: ${missing.join(", ")} → Railway > servis > Variables bölümünden ekleyin.`);
    process.exit(1);
  }

  console.log("[sys] veritabanına bağlanılıyor…");
  await prisma().$queryRaw`SELECT 1`;
  await seed();
  console.log(`[sys] veritabanı hazır (founder: ${config.founderIds.length} kişi)`);

  let bot = createBot();

  // Panel önce açılır: sağlık kontrolü geçsin, bot bağlantı sorunu yaşasa bile servis "çöktü" sayılmasın.
  const app = createWebApp(bot.telegram);
  const server = app.listen(config.port, () => console.log(`[web] panel :${config.port}`));

  // Token doğrulaması: yanlışsa sebebi açıkça yazılır.
  try {
    const me = await bot.telegram.getMe();
    botStatus.username = me.username ?? null;
    console.log(`[bot] token geçerli → @${me.username}`);
  } catch (e) {
    if (tgCode(e) === 401) {
      botStatus.lastError = "BOT_TOKEN geçersiz (401)";
      console.error("[bot] BOT_TOKEN GEÇERSİZ (401). BotFather'dan token'ı yeniden kopyalayıp Variables'a boşluksuz yapıştırın.");
      process.exit(1);
    }
    console.error("[bot] getMe başarısız (geçici ağ sorunu olabilir), yeniden denenecek:", errText(e));
  }

  try {
    await bot.telegram.setMyCommands([
      { command: "start", description: "Menüyü aç" },
      { command: "yardim", description: "Komut listesi" },
      { command: "iptal", description: "Mevcut işlemi iptal et" },
    ]);
  } catch (e) {
    console.warn("[bot] komut menüsü ayarlanamadı:", errText(e));
  }

  startScheduler(bot.telegram, config.schedulerIntervalMs);

  let stopping = false;
  const stop = async (sig: string) => {
    stopping = true;
    console.log(`[sys] ${sig} alındı, kapatılıyor…`);
    botStatus.running = false;
    stopScheduler();
    try { bot.stop(sig); } catch { /* zaten durmuş olabilir */ }
    server.close();
    await closeDb();
    process.exit(0);
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  // Polling döngüsü: geçici hata / 409 çakışmasında süreç ölmez, 5 sn sonra yeniden dener.
  for (;;) {
    try {
      await bot.launch({ dropPendingUpdates: false }, () => {
        botStatus.running = true;
        botStatus.lastError = null;
        console.log("[bot] çalışıyor — güncellemeler dinleniyor");
      });
      return; // bot.stop() ile normal kapanış
    } catch (e) {
      botStatus.running = false;
      if (stopping) return;
      const code = tgCode(e);
      if (code === 401) {
        botStatus.lastError = "BOT_TOKEN geçersiz (401)";
        console.error("[bot] BOT_TOKEN GEÇERSİZ (401).");
        process.exit(1);
      }
      botStatus.lastError = errText(e);
      console.error(
        code === 409
          ? "[bot] 409 ÇAKIŞMA: aynı token başka yerde de çalışıyor (yerel bilgisayar, eski deploy, ikinci replica?). Diğerini kapatın. 5 sn sonra yeniden denenecek."
          : `[bot] polling hatası: ${errText(e)} — 5 sn sonra yeniden denenecek.`,
      );
      await sleep(5000);
      bot = createBot(); // temiz örnek
    }
  }
}

main().catch((e) => {
  console.error("[sys] BAŞLATMA HATASI:", e);
  process.exit(1);
});
