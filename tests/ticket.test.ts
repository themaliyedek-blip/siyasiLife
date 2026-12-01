import { beforeEach, afterAll, describe, expect, it } from "vitest";
import { prisma, closeDb } from "../src/db";
import { makeStaff, makeTicketRow, resetDb } from "./helpers";
import {
  claimTicket, closeTicket, createTicket, forceClose, playerMessage, readTicket,
  setStatus, staffReply, transferTicket, TicketError,
} from "../src/services/ticketService";

beforeEach(resetDb);
afterAll(closeDb);

const code = async (p: Promise<unknown>) => {
  try { await p; return "OK"; } catch (e) { return e instanceof TicketError ? e.code : `ERR:${(e as Error).message}`; }
};

describe("Ticket oluşturma", () => {
  it("benzersiz ve sıralı Ticket ID verir", async () => {
    const a = await makeTicketRow();
    const b = await makeTicketRow();
    expect(a.publicId).toBe("SL-000001");
    expect(b.publicId).toBe("SL-000002");
    expect(a.status).toBe("YENI");
    const msgs = await prisma().ticketMessage.count({ where: { ticketId: a.id } });
    expect(msgs).toBe(1);
  });
});

describe("Sahiplenme kuralları", () => {
  it("yalnızca yetkili personel sahiplenebilir (moderatör ve yabancı reddedilir)", async () => {
    const t = await makeTicketRow();
    const mod = await makeStaff("MODERATOR");
    expect(await code(claimTicket(mod.telegramId, t.id))).toBe("NO_PERMISSION");
    expect(await code(claimTicket(999999n, t.id))).toBe("NO_PERMISSION");
    const ok = await makeStaff("DESTEK_PERSONELI");
    expect(await code(claimTicket(ok.telegramId, t.id))).toBe("OK");
  });

  it("aynı anda 15 kişi sahiplenmeye çalışınca yalnızca BİR kişi başarılı olur", async () => {
    const t = await makeTicketRow();
    const staff = await Promise.all(Array.from({ length: 15 }, () => makeStaff("DESTEK_PERSONELI")));
    const results = await Promise.all(staff.map((s) => code(claimTicket(s.telegramId, t.id))));
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(results.filter((r) => r === "ALREADY_CLAIMED")).toHaveLength(14);
    const fresh = await prisma().ticket.findUniqueOrThrow({ where: { id: t.id } });
    const winnerIdx = results.indexOf("OK");
    expect(fresh.ownerId).toBe(staff[winnerIdx].id);
    expect(fresh.status).toBe("SAHIPLENILDI");
    const claimLogs = await prisma().auditLog.count({ where: { action: "ticket.claim", entityId: String(t.id) } });
    expect(claimLogs).toBe(1);
  });

  it("sahiplenilen ticket başkası tarafından sahiplenilemez", async () => {
    const t = await makeTicketRow();
    const a = await makeStaff("DESTEK_PERSONELI");
    const b = await makeStaff("DESTEK_SORUMLUSU");
    await claimTicket(a.telegramId, t.id);
    expect(await code(claimTicket(b.telegramId, t.id))).toBe("ALREADY_CLAIMED");
  });
});

describe("Cevaplama ve kapatma yalnızca sahibine ait", () => {
  it("sahibi cevaplar, diğerleri reddedilir", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const other = await makeStaff("DESTEK_PERSONELI");
    await claimTicket(owner.telegramId, t.id);
    expect(await code(staffReply(other.telegramId, t.id, { text: "selam" }))).toBe("NOT_OWNER");
    expect(await code(staffReply(owner.telegramId, t.id, { text: "selam" }))).toBe("OK");
    const fresh = await prisma().ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(fresh.status).toBe("CEVAP_BEKLENIYOR");
  });

  it("oyuncu cevap verince durum İşlemde olur; çözüldü → kapatıldı akışı", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const other = await makeStaff("DESTEK_SORUMLUSU");
    await claimTicket(owner.telegramId, t.id);
    await staffReply(owner.telegramId, t.id, { text: "Şunu dener misin?" });
    await playerMessage(t.id, { text: "denedim" });
    expect((await prisma().ticket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe("ISLEMDE");
    expect(await code(setStatus(other.telegramId, t.id, "COZULDU"))).toBe("NOT_OWNER");
    await setStatus(owner.telegramId, t.id, "COZULDU");
    expect(await code(closeTicket(other.telegramId, t.id))).toBe("NOT_OWNER");
    await closeTicket(owner.telegramId, t.id);
    const fresh = await prisma().ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(fresh.status).toBe("KAPATILDI");
    expect(fresh.closedAt).not.toBeNull();
    expect(await code(playerMessage(t.id, { text: "hâlâ var mısınız" }))).toBe("CLOSED");
    expect(await code(staffReply(owner.telegramId, t.id, { text: "x" }))).toBe("CLOSED");
  });
});

describe("Devretme ve zorla kapatma", () => {
  it("devretmeyi yalnızca yetkili yönetici yapabilir; eski sahip artık cevaplayamaz", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const newOwner = await makeStaff("DESTEK_PERSONELI");
    const manager = await makeStaff("DESTEK_SORUMLUSU");
    await claimTicket(owner.telegramId, t.id);
    expect(await code(transferTicket(owner.telegramId, t.id, newOwner.id))).toBe("NO_PERMISSION");
    expect(await code(transferTicket(manager.telegramId, t.id, newOwner.id))).toBe("OK");
    expect(await code(staffReply(owner.telegramId, t.id, { text: "x" }))).toBe("NOT_OWNER");
    expect(await code(staffReply(newOwner.telegramId, t.id, { text: "x" }))).toBe("OK");
  });

  it("yetkisiz hedefe (moderatör) devredilemez", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const mod = await makeStaff("MODERATOR");
    const manager = await makeStaff("DESTEK_SORUMLUSU");
    await claimTicket(owner.telegramId, t.id);
    expect(await code(transferTicket(manager.telegramId, t.id, mod.id))).toBe("BAD_TARGET");
  });

  it("zorla kapatma yalnızca üst yönetimde (destek sorumlusu yapamaz)", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const manager = await makeStaff("DESTEK_SORUMLUSU");
    const boss = await makeStaff("YT_BASKANI");
    await claimTicket(owner.telegramId, t.id);
    expect(await code(forceClose(owner.telegramId, t.id, "x"))).toBe("NO_PERMISSION");
    expect(await code(forceClose(manager.telegramId, t.id, "x"))).toBe("NO_PERMISSION");
    expect(await code(forceClose(boss.telegramId, t.id, "spam"))).toBe("OK");
    const fresh = await prisma().ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(fresh.status).toBe("KAPATILDI");
    expect(fresh.forceClosed).toBe(true);
  });
});

describe("Mesaj gizliliği ve loglama", () => {
  it("yetkisiz personel mesajları göremez; sahip ve yönetici görür", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const peer = await makeStaff("DESTEK_PERSONELI");
    const mod = await makeStaff("MODERATOR");
    const manager = await makeStaff("DESTEK_SORUMLUSU");
    await claimTicket(owner.telegramId, t.id);
    expect(await code(readTicket(peer.telegramId, t.id))).toBe("NO_PERMISSION");
    expect(await code(readTicket(mod.telegramId, t.id))).toBe("NO_PERMISSION");
    expect(await code(readTicket(12345n, t.id))).toBe("NO_PERMISSION");
    expect(await code(readTicket(owner.telegramId, t.id))).toBe("OK");
    expect(await code(readTicket(manager.telegramId, t.id))).toBe("OK");
  });

  it("her işlem tarih ve kullanıcıyla loglanır", async () => {
    const t = await createTicket({ playerTelegramId: 7n, playerName: "A", category: "ONERI", subject: "x" });
    const owner = await makeStaff("DESTEK_PERSONELI");
    await claimTicket(owner.telegramId, t.id);
    await staffReply(owner.telegramId, t.id, { text: "merhaba" });
    await closeTicket(owner.telegramId, t.id);
    const logs = await prisma().auditLog.findMany({ where: { entity: "Ticket", entityId: String(t.id) }, orderBy: { id: "asc" } });
    expect(logs.map((l) => l.action)).toEqual(["ticket.create", "ticket.claim", "ticket.reply", "ticket.close"]);
    expect(logs[1].actorId).toBe(owner.id);
    expect(logs[1].createdAt).toBeInstanceOf(Date);
  });
});
