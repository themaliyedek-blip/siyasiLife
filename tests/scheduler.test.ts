import { beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { prisma, closeDb } from "../src/db";
import { makeStaff, resetDb } from "./helpers";
import { tick } from "../src/services/scheduler";
import { limits, parseButtons } from "../src/services/telegramSend";
import { nextRun, nextRunAfter, parseIstanbul } from "../src/time";

beforeEach(async () => {
  await resetDb();
  limits.enabled = false;
});
afterAll(closeDb);

function fakeSender(over: Record<string, any> = {}) {
  return {
    copyMessage: vi.fn(async () => ({ message_id: 77 })),
    pinChatMessage: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({})),
    ...over,
  } as any;
}

async function schedule(runAt: Date, repeat: "NONE" | "DAILY" | "WEEKLY" | "MONTHLY" = "NONE", pin = false) {
  const s = await makeStaff("DUYURU_SORUMLUSU");
  return prisma().scheduledMessage.create({
    data: {
      createdById: s.id, targetChatId: -1001n, sourceChatId: s.telegramId, sourceMessageId: 5,
      runAt, repeat, pin, buttons: [{ text: "Kural", url: "https://t.me/kurallar" }],
    },
  });
}

describe("Zaman dilimi", () => {
  it("Europe/Istanbul saatini doğru UTC'ye çevirir (UTC+3)", () => {
    expect(parseIstanbul("15.03.2027 21:00")!.toISOString()).toBe("2027-03-15T18:00:00.000Z");
    expect(parseIstanbul("31.02.2027 10:00")).toBeNull();
    expect(parseIstanbul("saçma")).toBeNull();
  });
  it("tekrarlar: günlük/haftalık/aylık ve kaçırılanları atlama", () => {
    const d = parseIstanbul("31.01.2027 09:00")!;
    expect(DateTime.fromJSDate(nextRun(d, "DAILY"), { zone: "Europe/Istanbul" }).toFormat("dd.MM HH:mm")).toBe("01.02 09:00");
    expect(DateTime.fromJSDate(nextRun(d, "WEEKLY"), { zone: "Europe/Istanbul" }).toFormat("dd.MM HH:mm")).toBe("07.02 09:00");
    expect(DateTime.fromJSDate(nextRun(d, "MONTHLY"), { zone: "Europe/Istanbul" }).toFormat("dd.MM HH:mm")).toBe("28.02 09:00");
    const now = parseIstanbul("10.02.2027 12:00")!;
    expect(nextRunAfter(d, "DAILY", now) > now).toBe(true);
    expect(DateTime.fromJSDate(nextRunAfter(d, "DAILY", now), { zone: "Europe/Istanbul" }).toFormat("dd.MM HH:mm")).toBe("11.02 09:00");
  });
});

describe("Zamanlayıcı", () => {
  it("zamanı gelen tek seferlik mesajı gönderir, geçmişe yazar ve DONE yapar", async () => {
    const m = await schedule(new Date(Date.now() - 1000), "NONE", true);
    const tg = fakeSender();
    expect(await tick(tg)).toBe(1);
    expect(tg.copyMessage).toHaveBeenCalledWith(-1001, Number(m.sourceChatId), 5, {
      reply_markup: { inline_keyboard: [[{ text: "Kural", url: "https://t.me/kurallar" }]] },
    });
    expect(tg.pinChatMessage).toHaveBeenCalledTimes(1);
    expect((await prisma().scheduledMessage.findUniqueOrThrow({ where: { id: m.id } })).status).toBe("DONE");
    const hist = await prisma().sentMessage.findMany();
    expect(hist).toHaveLength(1);
    expect(hist[0].ok).toBe(true);
    expect(await tick(tg)).toBe(0); // ikinci kez gönderilmez
  });

  it("gelecekteki mesajı göndermez", async () => {
    await schedule(new Date(Date.now() + 3_600_000));
    const tg = fakeSender();
    expect(await tick(tg)).toBe(0);
    expect(tg.copyMessage).not.toHaveBeenCalled();
  });

  it("yeniden başlatma: bot kapalıyken kaçırılan mesajlar açılışta gönderilir (DB'de kalıcı)", async () => {
    await schedule(new Date(Date.now() - 6 * 3_600_000));
    // Süreç yeniden başlıyor: bağlantı kapanıp yeniden açılır, kayıt hâlâ orada
    await closeDb();
    const tg = fakeSender();
    expect(await tick(tg)).toBe(1);
    expect(tg.copyMessage).toHaveBeenCalledTimes(1);
  });

  it("günlük tekrar: gönderir ve bir sonraki zamana taşır, aktif kalır", async () => {
    const past = new Date(Date.now() - 2 * 86_400_000 - 1000);
    const m = await schedule(past, "DAILY");
    await tick(fakeSender());
    const fresh = await prisma().scheduledMessage.findUniqueOrThrow({ where: { id: m.id } });
    expect(fresh.status).toBe("ACTIVE");
    expect(fresh.runAt.getTime()).toBeGreaterThan(Date.now());
    expect(fresh.lockedAt).toBeNull();
  });

  it("iki örnek aynı anda çalışsa da mesaj yalnızca bir kez gönderilir", async () => {
    await schedule(new Date(Date.now() - 1000));
    const a = fakeSender();
    const b = fakeSender();
    await Promise.all([tick(a), tick(b)]);
    expect(a.copyMessage.mock.calls.length + b.copyMessage.mock.calls.length).toBe(1);
  });

  it("kalıcı Telegram hatasında başarısız olarak kaydeder ve oluşturanı bilgilendirir", async () => {
    const m = await schedule(new Date(Date.now() - 1000));
    const err: any = new Error("kicked");
    err.response = { error_code: 403, description: "Forbidden: bot was kicked" };
    const tg = fakeSender({ copyMessage: vi.fn(async () => { throw err; }) });
    await tick(tg);
    const hist = await prisma().sentMessage.findFirstOrThrow();
    expect(hist.ok).toBe(false);
    expect(hist.error).toContain("kicked");
    expect(tg.sendMessage).toHaveBeenCalledTimes(1);
    expect((await prisma().scheduledMessage.findUniqueOrThrow({ where: { id: m.id } })).status).toBe("DONE");
  });

  it("geçici ağ hatasında mesaj kaybolmaz, bir sonraki turda tekrar denenir", async () => {
    const m = await schedule(new Date(Date.now() - 1000));
    const bad = fakeSender({ copyMessage: vi.fn(async () => { throw new Error("ETIMEDOUT"); }) });
    await tick(bad);
    const mid = await prisma().scheduledMessage.findUniqueOrThrow({ where: { id: m.id } });
    expect(mid.status).toBe("ACTIVE");
    expect(mid.lockedAt).toBeNull();
    const good = fakeSender();
    expect(await tick(good)).toBe(1);
    expect(good.copyMessage).toHaveBeenCalledTimes(1);
  });

  it("iptal edilen mesaj gönderilmez", async () => {
    const m = await schedule(new Date(Date.now() - 1000));
    await prisma().scheduledMessage.update({ where: { id: m.id }, data: { status: "CANCELLED" } });
    const tg = fakeSender();
    expect(await tick(tg)).toBe(0);
  });

  it("hatırlatmalar zamanı gelince bir kez gönderilir", async () => {
    await prisma().reminder.create({ data: { chatId: -1002n, text: "Toplantı 1 saat sonra", runAt: new Date(Date.now() - 1000) } });
    const tg = fakeSender();
    expect(await tick(tg)).toBe(1);
    expect(tg.sendMessage).toHaveBeenCalledWith(-1002, "Toplantı 1 saat sonra");
    expect(await tick(tg)).toBe(0);
  });
});

describe("Buton ayrıştırma", () => {
  it("geçerli satırları okur, hatalıyı reddeder", () => {
    expect(parseButtons("Kurallar|https://t.me/x\nSite|https://a.com")).toHaveLength(2);
    expect(parseButtons("bozuk satır")).toBeNull();
    expect(parseButtons("X|javascript:alert(1)")).toBeNull();
  });
});
