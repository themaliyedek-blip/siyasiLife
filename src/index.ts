import { config } from "./config";
import { prisma, closeDb } from "./db";
import { createBot } from "./bot";
import { createWebApp } from "./web/server";
import { startScheduler, stopScheduler } from "./services/scheduler";
import { seed } from "./seed";

async function main() {
  config.databaseUrl();
  config.panelSecret();
  await prisma().$queryRaw`SELECT 1`;
  await seed();

  const bot = createBot();
  const app = createWebApp(bot.telegram);
  const server = app.listen(config.port, () => console.log(`[web] panel :${config.port}`));

  startScheduler(bot.telegram, config.schedulerIntervalMs);

  // Sinyal dinleyicileri launch'tan ÖNCE kaydedilir (launch, bot durana kadar bekler)
  const stop = async (sig: string) => {
    console.log(`[sys] ${sig} alındı, kapatılıyor…`);
    stopScheduler();
    bot.stop(sig);
    server.close();
    await closeDb();
    process.exit(0);
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  await bot.launch({ dropPendingUpdates: false }, () => console.log("[bot] çalışıyor"));
}

main().catch((e) => {
  console.error("Başlatma hatası:", e);
  process.exit(1);
});
