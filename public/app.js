"use strict";
/* Tüm dinamik metinler textContent ile yazılır (oyuncu verisi güvenli şekilde gösterilir). */
const $ = (s) => document.querySelector(s);
let ME = null;

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}

async function api(method, url, body) {
  const r = await fetch("/api" + url, {
    method,
    headers: { "Content-Type": "application/json", "X-Requested-With": "panel" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) { showGate(); throw new Error("Oturum yok"); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "İşlem başarısız");
  return data;
}

function toast(msg, err) {
  const t = el("div", { class: "toast" + (err ? " err" : ""), role: "status" }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 3500);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
const fmt = (d) => d ? new Date(d).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" }) : "-";
const can = (p) => ME.permissions.includes(p);

function showGate() { $("#gate").hidden = false; ["#top", "#nav", "#main"].forEach((s) => ($(s).hidden = true)); }

function ask(title, ...body) {
  return new Promise((resolve) => {
    const d = $("#dlg");
    d.replaceChildren(
      el("h3", {}, title), ...body,
      el("div", { class: "row", style: "margin-top:1rem;justify-content:flex-end" },
        el("button", { class: "ghost", onclick: () => { d.close(); resolve(false); } }, "Vazgeç"),
        el("button", { onclick: () => { d.close(); resolve(true); } }, "Onayla")));
    d.showModal();
  });
}

/* Telegram'ın desteklediği küçük HTML alt kümesi dışındaki her şeyi temizler. */
function sanitize(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const ok = new Set(["B", "STRONG", "I", "EM", "U", "S", "CODE", "PRE", "A"]);
  const walk = (n) => {
    const out = document.createDocumentFragment();
    for (const c of n.childNodes) {
      if (c.nodeType === 3) out.append(c.textContent);
      else if (c.nodeType === 1) {
        if (!ok.has(c.tagName)) { out.append(walk(c)); continue; }
        const e = document.createElement(c.tagName.toLowerCase());
        if (c.tagName === "A") { const h = c.getAttribute("href") || ""; if (/^https?:\/\//i.test(h)) e.href = h; e.rel = "noopener noreferrer"; e.target = "_blank"; }
        e.append(walk(c)); out.append(e);
      }
    }
    return out;
  };
  return walk(doc.body);
}

const VIEWS = [
  ["overview", "Genel bakış", "report.view"],
  ["tickets", "Ticketlar", "ticket.view"],
  ["announce", "Duyuru", "broadcast.send|schedule.manage"],
  ["feedback", "Şikâyet/Öneri", "ticket.view"],
  ["staff", "Personel", null],
  ["requests", "İzin/Başvuru", "leave.decide|application.decide|task.manage"],
  ["roles", "Yetkiler", "role.manage"],
  ["audit", "Kayıtlar", "audit.view"],
  ["settings", "Ayarlar", "settings.manage"],
];
const allowed = (perm) => !perm || perm.split("|").some(can);

function renderNav() {
  const cur = location.hash.slice(1) || VIEWS.find((v) => allowed(v[2]))[0];
  $("#nav").replaceChildren(...VIEWS.filter((v) => allowed(v[2])).map(([id, label]) =>
    el("a", { href: "#" + id, class: id === cur ? "on" : "" }, label)));
  return cur;
}

async function route() {
  const cur = renderNav();
  const main = $("#main");
  main.replaceChildren(el("p", { class: "muted" }, "Yükleniyor…"));
  try { main.replaceChildren(await VIEW_FN[cur]()); } catch (e) { if (e.message !== "Oturum yok") main.replaceChildren(el("p", { class: "card" }, e.message)); }
}

function table(headers, rows, cls) {
  return el("div", { class: "tablewrap" }, el("table", { class: "ledger " + (cls || "") },
    el("thead", {}, el("tr", {}, headers.map((h) => el("th", {}, h)))),
    el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colspan: headers.length, class: "muted" }, "Kayıt yok")))));
}
const pill = (status, label) => el("span", { class: "pill " + status }, label);

const VIEW_FN = {
  async overview() {
    const [o, perf] = await Promise.all([api("GET", "/overview"), api("GET", "/performance?days=30")]);
    const p = o.pending;
    return el("div", {},
      el("h2", {}, "Genel bakış"),
      el("div", { class: "grid two" },
        el("div", { class: "card" },
          el("div", { class: "big" + (o.unclaimed ? " alert" : "") }, String(o.unclaimed)),
          el("p", {}, o.unclaimed ? "sahiplenilmemiş talep bekliyor" : "sahiplenilmemiş talep yok"),
          el("p", { class: "muted small" }, `Toplam açık ticket: ${o.open}`)),
        el("div", { class: "card" }, el("h3", {}, "Bekleyen işler"), table(["Konu", ""], [
          ["Cevabınızı bekleyen oyuncu işleri", p.ticketsWaitingForStaff], ["Bekleyen izin talebi", p.pendingLeaves],
          ["Bekleyen personel başvurusu", p.pendingApplications], ["Açık görev", p.openTasks], ["Aktif zamanlanmış mesaj", p.activeSchedules],
        ].map(([a, b]) => el("tr", {}, el("td", {}, a), el("td", { class: "num" }, String(b))))))),
      el("div", { class: "card" }, el("h3", {}, "Personel performansı (son 30 gün)"),
        table(["Personel", "Sahiplenme", "Cevap", "Kapatma", "Ort. çözüm (dk)"], perf.map((r) =>
          el("tr", {}, el("td", {}, r.name), el("td", { class: "num" }, r.claimed), el("td", { class: "num" }, r.replies), el("td", { class: "num" }, r.closed), el("td", { class: "num" }, r.avgResolveMinutes ?? "-"))))),
      el("div", { class: "card" }, el("h3", {}, "Yaklaşan zamanlanmış mesajlar"),
        table(["Zaman", "Tekrar"], o.upcoming.map((m) => el("tr", {}, el("td", {}, fmt(m.runAt)), el("td", {}, m.repeat))))));
  },

  async tickets() {
    const status = el("select", {}, el("option", { value: "" }, "Tüm durumlar"), ...["YENI", "SAHIPLENILDI", "CEVAP_BEKLENIYOR", "ISLEMDE", "COZULDU", "KAPATILDI"].map((s) => el("option", { value: s }, s)));
    const box = el("div", {});
    const load = guard(async () => {
      const list = await api("GET", "/tickets" + (status.value ? "?status=" + status.value : ""));
      box.replaceChildren(table(["ID", "Kategori", "Durum", "Sahibi", "Güncelleme", ""], list.map((t) =>
        el("tr", {}, el("td", {}, t.publicId), el("td", {}, t.categoryLabel), el("td", {}, pill(t.status, t.statusLabel)), el("td", {}, t.owner?.name || "—"), el("td", {}, fmt(t.updatedAt)),
          el("td", {}, el("button", { class: "ghost", onclick: () => openTicket(t.id) }, "Aç"))))));
    });
    status.addEventListener("change", load);
    load();
    return el("div", {}, el("h2", {}, "Ticketlar"), el("div", { class: "card" }, el("div", { class: "row" }, status), box));
  },

  async announce() {
    const groups = await api("GET", "/groups");
    const sch = can("schedule.manage") ? await api("GET", "/schedules") : [];
    const sent = await api("GET", "/sent").catch(() => []);
    const g = el("select", {}, groups.map((x) => el("option", { value: x.chatId }, x.title)));
    const text = el("textarea", { placeholder: "Mesaj metni. Kalın için <b>…</b>, eğik için <i>…</i>, bağlantı için <a href=\"https://…\">…</a>" });
    const pin = el("input", { type: "checkbox", style: "width:auto;min-height:0" });
    const when = el("input", { type: "datetime-local" });
    const rep = el("select", {}, [["NONE", "Tek seferlik"], ["DAILY", "Günlük"], ["WEEKLY", "Haftalık"], ["MONTHLY", "Aylık"]].map(([v, l]) => el("option", { value: v }, l)));
    const send = guard(async () => {
      if (!groups.length) throw new Error("Hedef grup yok. Grupta /hedef_ekle yazın.");
      if (!text.value.trim()) throw new Error("Mesaj boş.");
      const iso = when.value ? new Date(when.value + ":00+03:00").toISOString() : null; // Europe/Istanbul = UTC+3
      const ok = await ask(iso ? "Zamanlamayı onayla" : "Duyuruyu onayla",
        el("p", { class: "muted small" }, `Grup: ${g.selectedOptions[0].text} · ${iso ? "Zaman: " + fmt(iso) + " (İstanbul) · " + rep.selectedOptions[0].text : "Şimdi gönderilecek"}${pin.checked ? " · sabitlenecek" : ""}`),
        el("div", { class: "preview" }, sanitize(text.value)));
      if (!ok) return;
      const r = await api("POST", "/announce", { chatId: g.value, text: text.value, pin: pin.checked, runAt: iso, repeat: rep.value });
      toast(r.scheduled ? "Zamanlandı" : "Gönderildi"); text.value = ""; route();
    });
    return el("div", {},
      el("h2", {}, "Duyuru ve zamanlanmış mesajlar"),
      el("div", { class: "card" },
        el("label", {}, "Hedef grup"), g,
        el("label", {}, "Mesaj"), text,
        el("div", { class: "row" }, el("div", {}, el("label", {}, "Zaman (boşsa hemen gönderilir)"), when), el("div", {}, el("label", {}, "Tekrar"), rep)),
        el("label", {}, el("span", {}, pin, " Gruba sabitle")),
        el("p", { class: "muted small" }, "Fotoğraf, video, belge ve butonlu mesajlar için bota özel mesajdan /duyuru veya /zamanla kullanın."),
        el("button", { onclick: send }, "Önizle ve onayla")),
      can("schedule.manage") && el("div", { class: "card" }, el("h3", {}, "Zamanlanmış mesajlar"),
        table(["#", "Zaman", "Tekrar", ""], sch.map((m) => el("tr", {}, el("td", {}, m.id), el("td", {}, fmt(m.runAt)), el("td", {}, m.repeat),
          el("td", {}, el("button", { class: "ghost", onclick: guard(async () => { if (await ask("Silinsin mi?")) { await api("DELETE", "/schedules/" + m.id); route(); } }) }, "Sil")))))),
      el("div", { class: "card" }, el("h3", {}, "Gönderim geçmişi"),
        table(["Zaman", "Tür", "Sonuç"], sent.map((m) => el("tr", {}, el("td", {}, fmt(m.sentAt)), el("td", {}, m.kind === "scheduled" ? "zamanlı" : "duyuru"), el("td", {}, m.ok ? "✓ gönderildi" : "✗ " + (m.error || "hata")))))));
  },

  async feedback() {
    const list = await api("GET", "/feedback");
    return el("div", {}, el("h2", {}, "Şikâyet ve öneriler"), el("div", { class: "card" },
      table(["ID", "Tür", "Durum", "Sahibi", "Tarih", ""], list.map((t) => el("tr", {}, el("td", {}, t.publicId), el("td", {}, t.categoryLabel), el("td", {}, t.statusLabel), el("td", {}, t.owner || "—"), el("td", {}, fmt(t.createdAt)),
        el("td", {}, el("button", { class: "ghost", onclick: () => openTicket(t.id) }, "Aç")))))));
  },

  async staff() {
    const [list, roles] = await Promise.all([api("GET", "/staff"), can("role.manage") ? api("GET", "/roles") : null]);
    const R = roles?.roles || [["KURUCU", "Kurucu"], ["YT_BASKANI", "YT Başkanı"], ["YT_BASKAN_YARDIMCISI", "YT Başkan Yardımcısı"], ["DESTEK_SORUMLUSU", "Destek Sorumlusu"], ["DESTEK_PERSONELI", "Destek Personeli"], ["DUYURU_SORUMLUSU", "Duyuru Sorumlusu"], ["MODERATOR", "Moderatör"]].map(([key, label]) => ({ key, label }));
    const label = Object.fromEntries(R.map((r) => [r.key, r.label]));
    const tg = el("input", { inputmode: "numeric", placeholder: "Telegram kullanıcı ID" }), nm = el("input", { placeholder: "Ad" });
    const rl = el("select", {}, R.map((r) => el("option", { value: r.key }, r.label)));
    return el("div", {}, el("h2", {}, "Personel"),
      can("staff.manage") && el("div", { class: "card" }, el("h3", {}, "Personel ekle"), el("div", { class: "row" }, tg, nm, rl,
        el("button", { onclick: guard(async () => { await api("POST", "/staff", { telegramId: tg.value.trim(), name: nm.value, role: rl.value }); toast("Eklendi"); route(); }) }, "Ekle"))),
      el("div", { class: "card" }, table(["#", "Ad", "Rol", ""], list.map((s) => el("tr", {}, el("td", {}, s.id), el("td", {}, s.name), el("td", {}, label[s.role] || s.role),
        el("td", {}, can("staff.manage") && el("button", { class: "ghost", onclick: guard(async () => { if (await ask(`${s.name} çıkarılsın mı?`)) { const r = await api("DELETE", "/staff/" + s.id); toast(r.orphaned ? `Çıkarıldı. Üzerinde ${r.orphaned} açık ticket var, devredin.` : "Çıkarıldı"); route(); } }) }, "Çıkar")))))));
  },

  async requests() {
    const parts = [];
    const card = (title, tbl, hint) => el("div", { class: "card" }, el("h3", {}, title), tbl, hint && el("p", { class: "muted small" }, hint));
    if (can("application.decide")) {
      const a = await api("GET", "/applications");
      const rows = a.map((x) => el("tr", {}, el("td", {}, x.id), el("td", {}, x.name), el("td", {}, x.status), el("td", {}, fmt(x.createdAt)), el("td", {}, x.text.slice(0, 160))));
      parts.push(card("Personel başvuruları", table(["#", "Ad", "Durum", "Tarih", "Metin"], rows), "Karar vermek için bota özel mesajdan /basvurular yazın."));
    }
    if (can("leave.decide")) {
      const l = await api("GET", "/leaves");
      const rows = l.map((x) => el("tr", {}, el("td", {}, x.id), el("td", {}, x.staff.name), el("td", {}, fmt(x.fromDate)), el("td", {}, fmt(x.toDate)), el("td", {}, x.status), el("td", {}, x.reason)));
      parts.push(card("İzin talepleri", table(["#", "Personel", "Başlangıç", "Bitiş", "Durum", "Sebep"], rows), "Karar vermek için /izin_talepleri komutunu kullanın."));
    }
    if (can("task.manage")) {
      const t = await api("GET", "/tasks");
      const rows = t.map((x) => el("tr", {}, el("td", {}, x.id), el("td", {}, x.title), el("td", {}, x.assignee.name), el("td", {}, x.status)));
      parts.push(card("Görevler", table(["#", "Görev", "Atanan", "Durum"], rows)));
    }
    return el("div", {}, el("h2", {}, "İzin, başvuru ve görevler"), ...parts);
  },

  async roles() {
    const d = await api("GET", "/roles");
    const head = el("tr", {}, el("th", {}, "İzin"), d.roles.map((r) => el("th", {}, r.label)));
    const rows = d.permissions.map((p) => el("tr", {}, el("td", {}, p.label), d.roles.map((r) => {
      const cb = el("input", { type: "checkbox", "aria-label": `${r.label}: ${p.label}`, disabled: r.key === "KURUCU" });
      cb.checked = r.key === "KURUCU" || (d.matrix[r.key] || []).includes(p.key);
      cb.addEventListener("change", guard(async () => { try { await api("PUT", `/roles/${r.key}/${p.key}`, { enabled: cb.checked }); } catch (e) { cb.checked = !cb.checked; throw e; } }));
      return el("td", {}, cb);
    })));
    return el("div", {}, el("h2", {}, "Yetki yönetimi"), el("p", { class: "muted" }, "Değişiklikler anında uygulanır. Kurucu rolünün izinleri sabittir."),
      el("div", { class: "card" }, el("div", { class: "tablewrap" }, el("table", { class: "ledger matrix" }, el("thead", {}, head), el("tbody", {}, rows)))));
  },

  async audit() {
    const f = el("input", { placeholder: "İşlem filtresi (ör. ticket.)" });
    const box = el("div", {});
    const load = guard(async () => {
      const l = await api("GET", "/audit" + (f.value ? "?action=" + encodeURIComponent(f.value) : ""));
      box.replaceChildren(table(["Zaman", "Kullanıcı", "İşlem", "Kayıt"], l.map((x) => el("tr", {}, el("td", {}, fmt(x.createdAt)), el("td", {}, x.actor?.name || "sistem/oyuncu"), el("td", {}, x.action), el("td", {}, `${x.entity}#${x.entityId ?? ""}`)))));
    });
    f.addEventListener("change", load); load();
    return el("div", {}, el("h2", {}, "İşlem kayıtları"), el("div", { class: "card" }, f, box));
  },

  async settings() {
    const s = await api("GET", "/settings");
    return el("div", {}, el("h2", {}, "Sistem ayarları"),
      el("div", { class: "card" }, el("p", {}, `Zaman dilimi: ${s.timezone}`), el("p", {}, `YT bildirim grubu (STAFF_CHAT_ID): ${s.staffChatConfigured ? "tanımlı" : "tanımsız – yeni ticket bildirimi yetkililere özel mesajla gider"}`)),
      el("div", { class: "card" }, el("h3", {}, "Hedef gruplar"), el("p", { class: "muted small" }, "Yeni grup eklemek için botu gruba ekleyip grupta /hedef_ekle yazın."),
        table(["Grup", ""], s.groups.map((g) => el("tr", {}, el("td", {}, g.title), el("td", {}, el("button", { class: "ghost", onclick: guard(async () => { if (await ask(`${g.title} listeden çıkarılsın mı?`)) { await api("DELETE", "/groups/" + g.id); route(); } }) }, "Çıkar")))))));
  },
};

async function openTicket(id) {
  const d = $("#dlg");
  try {
    const r = await api("GET", "/tickets/" + id);
    const t = r.ticket;
    const mine = t.ownerId === ME.id;
    const actions = el("div", { class: "row", style: "margin-top:1rem" },
      mine && el("button", { onclick: guard(async () => { if (await ask("Ticket kapatılsın mı?")) { await api("POST", `/tickets/${id}/close`); d.close(); route(); } }) }, "Kapat"),
      can("ticket.transfer") && el("button", { class: "ghost", onclick: guard(async () => {
        const staff = await api("GET", "/staff");
        const sel = el("select", {}, staff.map((s) => el("option", { value: s.id }, s.name)));
        if (await ask("Ticket'ı devret", sel)) { await api("POST", `/tickets/${id}/transfer`, { toStaffId: Number(sel.value) }); toast("Devredildi"); route(); }
      }) }, "Devret"),
      can("ticket.forceclose") && el("button", { class: "danger", onclick: guard(async () => {
        const reason = el("input", { placeholder: "Zorla kapatma sebebi" });
        if (await ask("Zorla kapat", reason)) { await api("POST", `/tickets/${id}/forceclose`, { reason: reason.value }); toast("Kapatıldı"); route(); }
      }) }, "Zorla kapat"),
      el("button", { class: "ghost", onclick: () => d.close() }, "Kapat penceresi"));
    d.replaceChildren(
      el("h3", {}, `${t.publicId} · ${t.categoryLabel}`),
      el("p", { class: "muted small" }, `${t.statusLabel} · Oyuncu: ${t.playerName}${t.owner ? " · Sahibi: " + t.owner.name : ""}`),
      ...r.messages.map((m) => el("div", { class: "msg " + (m.fromPlayer ? "p" : "s") }, el("small", {}, `${m.fromPlayer ? "Oyuncu" : m.staff || "Yetkili"} · ${fmt(m.createdAt)}`), (m.text || "") + (m.fileKind ? ` [ek: ${m.fileKind}]` : ""))),
      actions);
    d.showModal();
  } catch (e) { toast(e.message, true); }
}

async function boot() {
  try { ME = await api("GET", "/me"); } catch { return; }
  $("#gate").hidden = true;
  ["#top", "#nav", "#main"].forEach((s) => ($(s).hidden = false));
  $("#who").textContent = `${ME.name} · ${ME.roleLabel}`;
  $("#logout").onclick = async () => { await api("POST", "/logout"); location.reload(); };
  window.addEventListener("hashchange", route);
  route();
}
boot();
