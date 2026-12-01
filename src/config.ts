import "dotenv/config";

/** Railway/.env'e yapıştırırken sık olan boşluk, satır sonu ve tırnak hatalarını temizler. */
const clean = (v: string | undefined) => (v ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
const env = (name: string) => clean(process.env[name]);

function req(name: string): string {
  const v = env(name);
  if (!v) throw new Error(`Eksik ortam değişkeni: ${name}`);
  return v;
}

/** Virgülle ayrılmış Telegram ID listesi. Sayısal olmayanlar uyarıyla atlanır (çökmez). */
function ids(raw: string): bigint[] {
  return raw
    .split(",")
    .map(clean)
    .filter(Boolean)
    .filter((s) => {
      const ok = /^-?\d+$/.test(s);
      if (!ok) console.warn(`[config] Geçersiz Telegram ID yok sayıldı: "${s}" (yalnızca rakam olmalı, @kullanıcıadı değil)`);
      return ok;
    })
    .map((s) => BigInt(s));
}

function panelUrl(): string {
  let u = env("PANEL_URL") || `http://localhost:${env("PORT") || 3000}`;
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u.replace(/\/+$/, "");
}

const staffChat = env("STAFF_CHAT_ID");

export const config = {
  botToken: () => req("BOT_TOKEN"),
  databaseUrl: () => req("DATABASE_URL"),
  /** İlk kurulumda otomatik "Kurucu" olacak Telegram kullanıcı ID'leri */
  founderIds: ids(env("FOUNDER_IDS")),
  /** Yeni ticket bildirimlerinin düşeceği YT grubu (isteğe bağlı) */
  staffChatId: /^-?\d+$/.test(staffChat) ? BigInt(staffChat) : null,
  panelUrl: panelUrl(),
  panelSecret: () => req("PANEL_SECRET"),
  port: Number(env("PORT") || 3000),
  timezone: "Europe/Istanbul",
  schedulerIntervalMs: Number(env("SCHEDULER_INTERVAL_MS") || 15_000),
};

/** Zorunlu olup tanımsız/boş olan değişkenlerin tamamı (hepsini tek seferde göstermek için). */
export const missingEnv = () => ["BOT_TOKEN", "DATABASE_URL", "PANEL_SECRET"].filter((n) => !env(n));
