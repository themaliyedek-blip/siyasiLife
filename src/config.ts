import "dotenv/config";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Eksik ortam değişkeni: ${name}`);
  return v;
}

export const config = {
  botToken: () => req("BOT_TOKEN"),
  databaseUrl: () => req("DATABASE_URL"),
  /** İlk kurulumda otomatik "Kurucu" olacak Telegram kullanıcı ID'leri */
  founderIds: (process.env.FOUNDER_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => BigInt(s)),
  /** Yeni ticket bildirimlerinin düşeceği YT grubu (isteğe bağlı) */
  staffChatId: process.env.STAFF_CHAT_ID ? BigInt(process.env.STAFF_CHAT_ID) : null,
  panelUrl: process.env.PANEL_URL ?? `http://localhost:${process.env.PORT ?? 3000}`,
  panelSecret: () => req("PANEL_SECRET"),
  port: Number(process.env.PORT ?? 3000),
  timezone: "Europe/Istanbul",
  schedulerIntervalMs: Number(process.env.SCHEDULER_INTERVAL_MS ?? 15_000),
};
