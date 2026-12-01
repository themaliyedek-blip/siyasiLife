import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma, closeDb } from "../src/db";
import { makeStaff, resetDb } from "./helpers";
import { completeTask, createMeeting, createTask, decideApplication, decideLeave, pendingReport, requestLeave, staffPerformance, submitApplication, StaffError } from "../src/services/staffService";
import { PermissionError } from "../src/permissions";

beforeEach(resetDb);
afterAll(closeDb);

describe("Görev / izin / başvuru", () => {
  it("görev atama yetkisi gerekir; görevi yalnızca atanan tamamlar", async () => {
    const boss = await makeStaff("DESTEK_SORUMLUSU");
    const a = await makeStaff("DESTEK_PERSONELI");
    const b = await makeStaff("DESTEK_PERSONELI");
    await expect(createTask(a.telegramId, b.id, "x")).rejects.toThrow(PermissionError);
    const t = await createTask(boss.telegramId, a.id, "Kuralları gözden geçir");
    await expect(completeTask(b, t.id)).rejects.toThrow(StaffError);
    await completeTask(a, t.id);
    expect((await prisma().task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe("TAMAMLANDI");
  });

  it("izin talebi: yetkili bir kez karar verir, çift karar reddedilir", async () => {
    const boss = await makeStaff("DESTEK_SORUMLUSU");
    const a = await makeStaff("DESTEK_PERSONELI");
    const l = await requestLeave(a, new Date("2027-01-10"), new Date("2027-01-12"), "Sınav");
    await expect(decideLeave(a.telegramId, l.id, true)).rejects.toThrow(PermissionError);
    await decideLeave(boss.telegramId, l.id, true);
    await expect(decideLeave(boss.telegramId, l.id, false)).rejects.toThrow(StaffError);
    await expect(requestLeave(a, new Date("2027-01-12"), new Date("2027-01-10"), "x")).rejects.toThrow(StaffError);
  });

  it("başvuru: aynı kişi bekleyen varken tekrar başvuramaz; karar yetkilidedir", async () => {
    const boss = await makeStaff("DESTEK_SORUMLUSU");
    const plain = await makeStaff("DESTEK_PERSONELI");
    const a = await submitApplication({ telegramId: 42n, name: "Aday", text: "Ben" });
    await expect(submitApplication({ telegramId: 42n, name: "Aday", text: "Yine" })).rejects.toThrow(StaffError);
    await expect(decideApplication(plain.telegramId, a.id, true)).rejects.toThrow(PermissionError);
    expect((await decideApplication(boss.telegramId, a.id, true)).status).toBe("ONAYLANDI");
  });
});

describe("Toplantı ve raporlar", () => {
  it("toplantı gelecekteki hatırlatmaları oluşturur (1 gün, 1 saat, başlangıç)", async () => {
    const boss = await makeStaff("YT_BASKANI");
    await createMeeting(boss.telegramId, "Aylık toplantı", new Date(Date.now() + 3 * 86_400_000), -1005n);
    expect(await prisma().reminder.count()).toBe(3);
    await createMeeting(boss.telegramId, "Yakın toplantı", new Date(Date.now() + 30 * 60_000), -1005n);
    expect(await prisma().reminder.count()).toBe(4); // yalnızca "başlangıçta"
    const plain = await makeStaff("MODERATOR");
    await expect(createMeeting(plain.telegramId, "x", new Date(Date.now() + 1e7), null)).rejects.toThrow(PermissionError);
  });

  it("performans ve bekleyen talepler raporu", async () => {
    const { createTicket, claimTicket, closeTicket } = await import("../src/services/ticketService");
    const s = await makeStaff("DESTEK_PERSONELI");
    const t1 = await createTicket({ playerTelegramId: 1n, playerName: "A", category: "ONERI", subject: "a" });
    await createTicket({ playerTelegramId: 2n, playerName: "B", category: "ONERI", subject: "b" });
    await claimTicket(s.telegramId, t1.id);
    await closeTicket(s.telegramId, t1.id);
    const perf = await staffPerformance(new Date(Date.now() - 86_400_000));
    const mine = perf.find((p) => p.staffId === s.id)!;
    expect(mine.claimed).toBe(1);
    expect(mine.closed).toBe(1);
    expect(mine.avgResolveMinutes).toBe(0);
    expect((await pendingReport()).unclaimedTickets).toBe(1);
  });
});
