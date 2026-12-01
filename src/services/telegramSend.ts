import type { Telegram } from "telegraf";

/**
 * Telegram limitlerine uyum:
 *  - bot genelinde saniyede ~25 mesaj (limit 30)
 *  - aynı sohbete: özel sohbette ≥1 sn, gruplarda ≥3 sn aralık (limit dakikada 20)
 *  - 429 (Too Many Requests) gelirse retry_after kadar bekleyip tekrar dener
 */
const GLOBAL_GAP_MS = 40;
let globalNext = 0;
const chatNext = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const limits = { enabled: true };

async function waitTurn(chatId: string | number | bigint) {
  if (!limits.enabled) return;
  const key = String(chatId);
  const isGroup = key.startsWith("-");
  const gap = isGroup ? 3000 : 1000;
  const now = Date.now();
  const at = Math.max(now, globalNext, chatNext.get(key) ?? 0);
  globalNext = Math.max(globalNext, at) + GLOBAL_GAP_MS;
  chatNext.set(key, at + gap);
  if (at > now) await sleep(at - now);
}

export async function limited<T>(chatId: string | number | bigint, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await waitTurn(chatId);
    try {
      return await fn();
    } catch (e: any) {
      const retry = e?.response?.parameters?.retry_after;
      if (e?.response?.error_code === 429 && retry && attempt < 5) {
        const until = Date.now() + (retry + 1) * 1000;
        chatNext.set(String(chatId), until);
        globalNext = Math.max(globalNext, until);
        continue;
      }
      throw e;
    }
  }
}

/** Zamanlayıcı/duyuru servisinin ihtiyaç duyduğu minimum arayüz (testte sahtesi kullanılır). */
export type Sender = Pick<Telegram, "copyMessage" | "pinChatMessage" | "sendMessage">;

export interface UrlButton {
  text: string;
  url: string;
}

/** Her satır "Buton metni|https://adres" */
export function parseButtons(input: string): UrlButton[] | null {
  const out: UrlButton[] = [];
  for (const line of input.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const [text, url] = line.split("|").map((s) => s.trim());
    if (!text || !url || !/^https?:\/\/|^tg:\/\/|^https:\/\/t\.me\//i.test(url)) return null;
    out.push({ text, url });
  }
  return out;
}

export function keyboardOf(buttons: unknown) {
  const list = (buttons as UrlButton[] | null) ?? [];
  if (!list.length) return undefined;
  return { inline_keyboard: list.map((b) => [{ text: b.text, url: b.url }]) };
}

export async function sendCopy(
  tg: Sender,
  p: { targetChatId: bigint; sourceChatId: bigint; sourceMessageId: number; buttons?: unknown; pin?: boolean },
): Promise<number> {
  const target = Number(p.targetChatId);
  const res = await limited(target, () =>
    tg.copyMessage(target, Number(p.sourceChatId), p.sourceMessageId, { reply_markup: keyboardOf(p.buttons) }),
  );
  if (p.pin) {
    try {
      await limited(target, () => tg.pinChatMessage(target, res.message_id, { disable_notification: false }));
    } catch {
      /* sabitleme yetkisi yoksa mesaj yine de gönderilmiş sayılır */
    }
  }
  return res.message_id;
}
