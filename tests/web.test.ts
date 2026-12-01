import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { prisma, closeDb } from "../src/db";
import { makeStaff, makeTicketRow, resetDb } from "./helpers";
import { createWebApp } from "../src/web/server";
import { createLoginToken, createSession } from "../src/web/auth";
import { claimTicket } from "../src/services/ticketService";
import { limits } from "../src/services/telegramSend";

let server: Server, base: string;
const tg: any = {
  sendMessage: vi.fn(async () => ({ message_id: 900 })),
  copyMessage: vi.fn(async () => ({ message_id: 901 })),
  pinChatMessage: vi.fn(async () => true),
};

beforeAll(async () => {
  limits.enabled = false;
  server = createWebApp(tg).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.close(); await closeDb(); });
beforeEach(async () => { await resetDb(); vi.clearAllMocks(); });

const call = (staffId: number | null, method: string, url: string, body?: unknown, opts: { csrf?: boolean } = {}) =>
  fetch(base + "/api" + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(staffId ? { Cookie: `sl_session=${createSession(staffId)}` } : {}),
      ...(opts.csrf === false ? {} : { "X-Requested-With": "panel" }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

describe("Panel girişi", () => {
  it("giriş bağlantısı tek kullanımlıktır ve oturum çerezi verir", async () => {
    const s = await makeStaff("DESTEK_PERSONELI");
    const token = createLoginToken(s.id);
    const r1 = await fetch(`${base}/login?token=${token}`, { redirect: "manual" });
    expect(r1.status).toBe(302);
    expect(r1.headers.get("set-cookie")).toMatch(/sl_session=.+HttpOnly/);
    const r2 = await fetch(`${base}/login?token=${token}`, { redirect: "manual" });
    expect(r2.status).toBe(401);
  });
  it("oturumsuz, sahte token'lı ve çıkarılmış personel API'ye giremez", async () => {
    expect((await call(null, "GET", "/me")).status).toBe(401);
    const s = await makeStaff("DESTEK_PERSONELI");
    const bad = await fetch(`${base}/api/me`, { headers: { Cookie: `sl_session=${createSession(s.id)}x` } });
    expect(bad.status).toBe(401);
    await prisma().staff.update({ where: { id: s.id }, data: { active: false } });
    expect((await call(s.id, "GET", "/me")).status).toBe(401);
  });
  it("CSRF: değiştiren istek X-Requested-With olmadan reddedilir", async () => {
    const s = await makeStaff("KURUCU");
    expect((await call(s.id, "POST", "/staff", {}, { csrf: false })).status).toBe(403);
  });
});

describe("Sunucu tarafı yetki kontrolü", () => {
  it("moderatör rapor, kayıt, yetki, duyuru ve personel yönetimine erişemez", async () => {
    const m = await makeStaff("MODERATOR");
    for (const [method, url, body] of [
      ["GET", "/overview"], ["GET", "/audit"], ["GET", "/roles"], ["GET", "/schedules"], ["GET", "/settings"],
      ["POST", "/staff", { telegramId: "1", name: "x", role: "MODERATOR" }],
      ["POST", "/announce", { chatId: "-1", text: "x" }],
      ["PUT", "/roles/MODERATOR/ticket.claim", { enabled: true }],
    ] as const) {
      const r = await call(m.id, method, url, body);
      expect(r.status, `${method} ${url}`).toBe(403);
    }
    expect(tg.copyMessage).not.toHaveBeenCalled();
  });

  it("ticket listesi gizlilik: içerik/konu listede yok; mesajı yalnızca sahip/yönetici açar", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const peer = await makeStaff("DESTEK_PERSONELI");
    const manager = await makeStaff("DESTEK_SORUMLUSU");
    await claimTicket(owner.telegramId, t.id);
    const list = await (await call(peer.id, "GET", "/tickets")).json();
    expect(list[0].publicId).toBe(t.publicId);
    expect(JSON.stringify(list)).not.toContain("Giriş yapamıyorum");
    expect((await call(peer.id, "GET", `/tickets/${t.id}`)).status).toBe(403);
    expect((await call(owner.id, "GET", `/tickets/${t.id}`)).status).toBe(200);
    expect((await call(manager.id, "GET", `/tickets/${t.id}`)).status).toBe(200);
  });

  it("zorla kapatma ve devretme yetki kontrolünden geçer; kapatma yalnızca sahibine", async () => {
    const t = await makeTicketRow();
    const owner = await makeStaff("DESTEK_PERSONELI");
    const peer = await makeStaff("DESTEK_PERSONELI");
    const manager = await makeStaff("DESTEK_SORUMLUSU");
    const boss = await makeStaff("YT_BASKANI");
    await claimTicket(owner.telegramId, t.id);
    expect((await call(peer.id, "POST", `/tickets/${t.id}/close`)).status).toBe(400);
    expect((await call(owner.id, "POST", `/tickets/${t.id}/forceclose`, { reason: "x" })).status).toBe(403);
    expect((await call(manager.id, "POST", `/tickets/${t.id}/forceclose`, { reason: "x" })).status).toBe(403);
    expect((await call(owner.id, "POST", `/tickets/${t.id}/transfer`, { toStaffId: peer.id })).status).toBe(403);
    expect((await call(manager.id, "POST", `/tickets/${t.id}/transfer`, { toStaffId: peer.id })).status).toBe(200);
    expect((await call(boss.id, "POST", `/tickets/${t.id}/forceclose`, { reason: "spam" })).status).toBe(200);
  });
});

describe("Duyuru ve zamanlama", () => {
  it("yetkili duyuruyu gönderir ve geçmişe/log'a yazılır", async () => {
    const s = await makeStaff("DUYURU_SORUMLUSU");
    const r = await call(s.id, "POST", "/announce", { chatId: "-1001", text: "<b>Merhaba</b>", pin: true });
    expect(r.status).toBe(200);
    expect(tg.copyMessage).toHaveBeenCalledTimes(1);
    expect(tg.pinChatMessage).toHaveBeenCalledTimes(1);
    expect(await prisma().sentMessage.count({ where: { kind: "broadcast", ok: true } })).toBe(1);
    expect(await prisma().auditLog.count({ where: { action: "broadcast.send", actorId: s.id } })).toBe(1);
  });
  it("tarih verilirse zamanlar (hemen göndermez), silinebilir; geçmiş tarih reddedilir", async () => {
    const s = await makeStaff("DUYURU_SORUMLUSU");
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const r = await (await call(s.id, "POST", "/announce", { chatId: "-1001", text: "x", runAt: future, repeat: "WEEKLY" })).json();
    expect(r.scheduled).toBeGreaterThan(0);
    expect(tg.copyMessage).not.toHaveBeenCalled();
    const row = await prisma().scheduledMessage.findUniqueOrThrow({ where: { id: r.scheduled } });
    expect(row.repeat).toBe("WEEKLY");
    expect((await call(s.id, "DELETE", `/schedules/${r.scheduled}`)).status).toBe(200);
    expect((await prisma().scheduledMessage.findUniqueOrThrow({ where: { id: r.scheduled } })).status).toBe("CANCELLED");
    const past = await call(s.id, "POST", "/announce", { chatId: "-1001", text: "x", runAt: new Date(Date.now() - 3_600_000).toISOString() });
    expect(past.status).toBe(400);
  });
});

describe("Personel ve rol yönetimi", () => {
  it("YT Başkanı personel ekler; Kurucu rolünü yalnızca Kurucu verebilir", async () => {
    const boss = await makeStaff("YT_BASKANI");
    const founder = await makeStaff("KURUCU");
    const body = { telegramId: "777", name: "Yeni", role: "KURUCU" };
    expect((await call(boss.id, "POST", "/staff", body)).status).toBe(400);
    expect((await call(boss.id, "POST", "/staff", { ...body, role: "DESTEK_PERSONELI" })).status).toBe(200);
    expect((await call(founder.id, "POST", "/staff", { ...body, telegramId: "778" })).status).toBe(200);
  });
  it("personel çıkarma: kendini ve Kurucu'yu (başkası) çıkaramaz; açık ticket uyarısı döner", async () => {
    const boss = await makeStaff("YT_BASKANI");
    const founder = await makeStaff("KURUCU");
    const sup = await makeStaff("DESTEK_PERSONELI");
    expect((await call(boss.id, "DELETE", `/staff/${boss.id}`)).status).toBe(400);
    expect((await call(boss.id, "DELETE", `/staff/${founder.id}`)).status).toBe(400);
    const t = await makeTicketRow();
    await claimTicket(sup.telegramId, t.id);
    const r = await (await call(boss.id, "DELETE", `/staff/${sup.id}`)).json();
    expect(r.orphaned).toBe(1);
  });
  it("rol izni anında etki eder; Kurucu izinleri değiştirilemez; yalnızca Kurucu role.manage'e sahip", async () => {
    const founder = await makeStaff("KURUCU");
    const boss = await makeStaff("YT_BASKANI");
    const mod = await makeStaff("MODERATOR");
    expect((await call(boss.id, "PUT", "/roles/MODERATOR/audit.view", { enabled: true })).status).toBe(403);
    expect((await call(mod.id, "GET", "/audit")).status).toBe(403);
    expect((await call(founder.id, "PUT", "/roles/MODERATOR/audit.view", { enabled: true })).status).toBe(200);
    expect((await call(mod.id, "GET", "/audit")).status).toBe(200);
    expect((await call(founder.id, "PUT", "/roles/KURUCU/audit.view", { enabled: false })).status).toBe(400);
    expect((await call(founder.id, "PUT", "/roles/MODERATOR/audit.view", { enabled: false })).status).toBe(200);
    expect((await call(mod.id, "GET", "/audit")).status).toBe(403);
  });
  it("genel bakış sayıları doğru", async () => {
    const founder = await makeStaff("KURUCU");
    await makeTicketRow(); await makeTicketRow();
    const o = await (await call(founder.id, "GET", "/overview")).json();
    expect(o.open).toBe(2);
    expect(o.unclaimed).toBe(2);
  });
});
