import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import type { Role, Staff } from "@prisma/client";
import type { Telegram } from "telegraf";
import { prisma } from "../db";
import { config } from "../config";
import { hasPermission, ALL_PERMISSIONS, PERMISSIONS, ROLE_LABEL, PermissionError, type Permission } from "../permissions";
import { consumeLoginToken, createSession, readSession, SESSION_TTL_MS } from "./auth";
import { pendingReport, staffPerformance, addStaff, removeStaff, setRolePermission, permissionMatrix, StaffError } from "../services/staffService";
import { CATEGORY_LABEL, STATUS_LABEL, TicketError, closeTicket, forceClose, readTicket, ticketCounts, transferTicket } from "../services/ticketService";
import { ScheduleError, broadcastNow, createSchedule, deleteSchedule } from "../services/broadcastService";
import { limited } from "../services/telegramSend";
import { botStatus } from "../status";

type Authed = Request & { staff: Staff };

const cookie = (req: Request, name: string) =>
  req.headers.cookie?.split(";").map((c) => c.trim().split("=")).find(([k]) => k === name)?.[1];

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

export function createWebApp(tg: Telegram) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:");
    next();
  });

  app.get("/healthz", (_req, res) => void res.json({ ok: true, bot: botStatus }));

  // Giriş: bot /panel komutuyla verilen tek kullanımlık bağlantı
  app.get("/login", async (req, res) => {
    const id = consumeLoginToken(String(req.query.token ?? ""));
    const staff = id ? await prisma().staff.findUnique({ where: { id } }) : null;
    if (!staff || !staff.active) return void res.status(401).send("Bağlantı geçersiz veya süresi dolmuş. Bota /panel yazarak yenisini alın.");
    const secure = config.panelUrl.startsWith("https://") ? "; Secure" : "";
    res.setHeader("Set-Cookie", `sl_session=${createSession(staff.id)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
    res.redirect("/");
  });

  app.post("/api/logout", (_req, res) => {
    res.setHeader("Set-Cookie", "sl_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    res.json({ ok: true });
  });

  // Statik arayüz (oturum yoksa arayüz kendisi "bota /panel yazın" ekranını gösterir)
  app.use(express.static(path.join(__dirname, "../../public")));

  // ───── API: her istekte oturum + sunucu tarafı yetki kontrolü ─────
  const api = express.Router();
  api.use(async (req, res, next) => {
    const id = readSession(cookie(req, "sl_session"));
    const staff = id ? await prisma().staff.findUnique({ where: { id } }) : null;
    if (!staff || !staff.active) return void res.status(401).json({ error: "Oturum yok" });
    // CSRF: değiştiren isteklerde aynı-origin başlığı zorunlu
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "panel") return void res.status(403).json({ error: "Geçersiz istek" });
    (req as Authed).staff = staff;
    next();
  });

  const need = (perm: Permission) => async (req: Request, _res: Response, next: NextFunction) => {
    if (!(await hasPermission((req as Authed).staff, perm))) return next(new PermissionError(perm));
    next();
  };
  const h = (fn: (req: Authed, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req as Authed, res).catch(next);

  api.get("/me", h(async (req, res) => {
    const perms: string[] = [];
    for (const p of ALL_PERMISSIONS) if (await hasPermission(req.staff, p)) perms.push(p);
    res.json(json({ id: req.staff.id, name: req.staff.name, role: req.staff.role, roleLabel: ROLE_LABEL[req.staff.role], permissions: perms }));
  }));

  api.get("/overview", need("report.view"), h(async (_req, res) => {
    const [counts, pending] = await Promise.all([ticketCounts(), pendingReport()]);
    const upcoming = await prisma().scheduledMessage.findMany({ where: { status: "ACTIVE" }, orderBy: { runAt: "asc" }, take: 5 });
    res.json(json({ ...counts, pending, upcoming }));
  }));

  api.get("/performance", need("report.view"), h(async (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    res.json(json(await staffPerformance(new Date(Date.now() - days * 86_400_000))));
  }));

  // Ticket'lar: liste (meta) ticket.view ister; içerik yalnızca sahibine / yöneticiye
  api.get("/tickets", need("ticket.view"), h(async (req, res) => {
    const status = String(req.query.status ?? "");
    const category = String(req.query.category ?? "");
    const list = await prisma().ticket.findMany({
      where: { ...(status in STATUS_LABEL ? { status: status as any } : {}), ...(category in CATEGORY_LABEL ? { category: category as any } : {}) },
      include: { owner: { select: { id: true, name: true } } },
      orderBy: { id: "desc" }, take: 200,
    });
    res.json(json(list.map((t) => ({ id: t.id, publicId: t.publicId, category: t.category, categoryLabel: CATEGORY_LABEL[t.category], status: t.status, statusLabel: STATUS_LABEL[t.status], subject: undefined, owner: t.owner, createdAt: t.createdAt, updatedAt: t.updatedAt }))));
  }));

  api.get("/tickets/:id", h(async (req, res) => {
    const r = await readTicket(req.staff.telegramId, Number(req.params.id));
    res.json(json({
      ticket: { ...r.ticket, categoryLabel: CATEGORY_LABEL[r.ticket.category], statusLabel: STATUS_LABEL[r.ticket.status], owner: r.ticket.owner ? { id: r.ticket.owner.id, name: r.ticket.owner.name } : null },
      messages: r.messages.map((m) => ({ id: m.id, fromPlayer: m.fromPlayer, text: m.text, fileKind: m.fileKind, createdAt: m.createdAt, staff: m.staff?.name ?? null })),
    }));
  }));

  api.post("/tickets/:id/transfer", h(async (req, res) => {
    const r = await transferTicket(req.staff.telegramId, Number(req.params.id), Number(req.body.toStaffId));
    await limited(r.target.telegramId, () => tg.sendMessage(Number(r.target.telegramId), `📥 Size bir ticket devredildi: ${r.ticket.publicId}`)).catch(() => {});
    res.json({ ok: true });
  }));
  api.post("/tickets/:id/close", h(async (req, res) => {
    const t = await closeTicket(req.staff.telegramId, Number(req.params.id));
    await limited(Number(t.playerTelegramId), () => tg.sendMessage(Number(t.playerTelegramId), `🔒 ${t.publicId} talebiniz kapatıldı.`)).catch(() => {});
    res.json({ ok: true });
  }));
  api.post("/tickets/:id/forceclose", h(async (req, res) => {
    const reason = String(req.body.reason ?? "").trim();
    if (!reason) throw new StaffError("Sebep zorunlu.");
    const t = await forceClose(req.staff.telegramId, Number(req.params.id), reason);
    await limited(Number(t.playerTelegramId), () => tg.sendMessage(Number(t.playerTelegramId), `🔒 ${t.publicId} talebiniz yönetim tarafından kapatıldı.`)).catch(() => {});
    res.json({ ok: true });
  }));

  // Şikâyet & öneriler: kategoriye göre görünüm (içerik izinleri ticket ile aynı)
  api.get("/feedback", need("ticket.view"), h(async (_req, res) => {
    const list = await prisma().ticket.findMany({
      where: { category: { in: ["OYUNCU_SIKAYETI", "YETKILI_SIKAYETI", "ONERI"] } },
      include: { owner: { select: { name: true } } }, orderBy: { id: "desc" }, take: 200,
    });
    res.json(json(list.map((t) => ({ id: t.id, publicId: t.publicId, categoryLabel: CATEGORY_LABEL[t.category], statusLabel: STATUS_LABEL[t.status], owner: t.owner?.name ?? null, createdAt: t.createdAt }))));
  }));

  // Zamanlanmış mesajlar
  api.get("/groups", h(async (_req, res) => res.json(json(await prisma().targetGroup.findMany()))));
  api.get("/schedules", need("schedule.manage"), h(async (_req, res) => {
    res.json(json(await prisma().scheduledMessage.findMany({ where: { status: "ACTIVE" }, orderBy: { runAt: "asc" } })));
  }));
  api.delete("/schedules/:id", h(async (req, res) => { await deleteSchedule(req.staff.telegramId, Number(req.params.id)); res.json({ ok: true }); }));
  api.get("/sent", h(async (req, res) => {
    if (!(await hasPermission(req.staff, "schedule.manage")) && !(await hasPermission(req.staff, "broadcast.send"))) throw new PermissionError("schedule.manage");
    res.json(json(await prisma().sentMessage.findMany({ orderBy: { id: "desc" }, take: 100 })));
  }));

  // Panelden metin duyurusu / zamanlama (HTML biçimlendirme; bota yüklenen bir mesaj gerekmez)
  api.post("/announce", h(async (req, res) => {
    const { chatId, text, pin, runAt, repeat } = req.body as { chatId: string; text: string; pin?: boolean; runAt?: string; repeat?: "NONE" | "DAILY" | "WEEKLY" | "MONTHLY" };
    if (!text?.trim()) throw new ScheduleError("Mesaj metni boş olamaz.");
    // Kaynak mesajı bot sohbetinde oluşturup copyMessage ile kullanırız: gönderen yetkiliye DM atılır
    const staff = req.staff;
    const src = await limited(staff.telegramId, () => tg.sendMessage(Number(staff.telegramId), text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } }))
      .catch(() => { throw new ScheduleError("Önce bota özel mesajdan /start yazmalısınız (panel mesajı DM üzerinden hazırlanır)."); });
    const base = { targetChatId: BigInt(chatId), sourceChatId: staff.telegramId, sourceMessageId: src.message_id, pin: !!pin };
    if (runAt) {
      const m = await createSchedule(staff.telegramId, { ...base, runAt: new Date(runAt), repeat: repeat ?? "NONE" });
      return void res.json(json({ scheduled: m.id }));
    }
    await broadcastNow(tg, staff.telegramId, base);
    res.json({ sent: true });
  }));

  // Personel & yetki
  api.get("/staff", h(async (_req, res) => {
    res.json(json(await prisma().staff.findMany({ where: { active: true }, orderBy: { id: "asc" }, select: { id: true, name: true, role: true, username: true, telegramId: true, createdAt: true } })));
  }));
  api.post("/staff", need("staff.manage"), h(async (req, res) => {
    const b = req.body as { telegramId: string; name: string; role: Role };
    if (!/^\d+$/.test(String(b.telegramId)) || !b.name?.trim() || !(b.role in ROLE_LABEL)) throw new StaffError("Geçersiz bilgi.");
    res.json(json(await addStaff(req.staff.telegramId, { telegramId: BigInt(b.telegramId), name: b.name.trim(), role: b.role })));
  }));
  api.delete("/staff/:id", h(async (req, res) => { res.json(json(await removeStaff(req.staff.telegramId, Number(req.params.id)))); }));

  api.get("/roles", need("role.manage"), h(async (_req, res) => {
    res.json({ roles: Object.entries(ROLE_LABEL).map(([key, label]) => ({ key, label })), permissions: Object.entries(PERMISSIONS).map(([key, label]) => ({ key, label })), matrix: await permissionMatrix() });
  }));
  api.put("/roles/:role/:perm", h(async (req, res) => {
    await setRolePermission(req.staff.telegramId, req.params.role as Role, req.params.perm as Permission, !!req.body.enabled);
    res.json({ ok: true });
  }));

  api.get("/applications", need("application.decide"), h(async (_req, res) => res.json(json(await prisma().staffApplication.findMany({ orderBy: { id: "desc" }, take: 100 })))));
  api.get("/leaves", need("leave.decide"), h(async (_req, res) => res.json(json(await prisma().leaveRequest.findMany({ orderBy: { id: "desc" }, take: 100, include: { staff: { select: { name: true } } } })))));
  api.get("/tasks", need("task.manage"), h(async (_req, res) => res.json(json(await prisma().task.findMany({ orderBy: { id: "desc" }, take: 100, include: { assignee: { select: { name: true } } } })))));

  api.get("/audit", need("audit.view"), h(async (req, res) => {
    const action = String(req.query.action ?? "");
    res.json(json(await prisma().auditLog.findMany({ where: action ? { action: { startsWith: action } } : {}, orderBy: { id: "desc" }, take: 200, include: { actor: { select: { name: true } } } })));
  }));

  api.get("/settings", need("settings.manage"), h(async (_req, res) => {
    res.json(json({ groups: await prisma().targetGroup.findMany(), timezone: config.timezone, staffChatConfigured: !!config.staffChatId }));
  }));
  api.delete("/groups/:id", need("settings.manage"), h(async (req, res) => {
    await prisma().targetGroup.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  }));

  app.use("/api", api);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof PermissionError || (err instanceof TicketError && err.code === "NO_PERMISSION")) return void res.status(403).json({ error: err.message });
    if (err instanceof TicketError || err instanceof StaffError || err instanceof ScheduleError) return void res.status(400).json({ error: err.message });
    console.error("[web]", err);
    res.status(500).json({ error: "Sunucu hatası" });
  });

  return app;
}
