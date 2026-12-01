import type { Context } from "telegraf";
import type { Staff } from "@prisma/client";
import { getStaffByTelegramId, PermissionError } from "../permissions";
import { TicketError } from "../services/ticketService";
import { StaffError } from "../services/staffService";
import { ScheduleError } from "../services/broadcastService";

export const esc = (s: string | null | undefined) =>
  (s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const isPrivate = (ctx: Context) => ctx.chat?.type === "private";

export interface Extracted {
  text: string | null;
  fileId: string | null;
  fileKind: string | null;
}

/** Mesajdan metin ve (varsa) dosya bilgisini çıkarır. Desteklenmeyen türde null döner. */
export function extract(msg: any): Extracted | null {
  if (!msg) return null;
  if (typeof msg.text === "string") return { text: msg.text, fileId: null, fileKind: null };
  const caption = msg.caption ?? null;
  if (msg.photo?.length) return { text: caption, fileId: msg.photo[msg.photo.length - 1].file_id, fileKind: "photo" };
  for (const kind of ["video", "document", "voice", "audio", "video_note", "animation"]) {
    if (msg[kind]?.file_id) return { text: caption, fileId: msg[kind].file_id, fileKind: kind };
  }
  return null;
}

export function errMsg(e: unknown): string {
  if (e instanceof TicketError || e instanceof StaffError || e instanceof ScheduleError || e instanceof PermissionError) return e.message;
  console.error("[bot]", e);
  return "Beklenmeyen bir hata oluştu. Lütfen tekrar deneyin.";
}

export async function staffOf(ctx: Context): Promise<Staff | null> {
  return ctx.from ? getStaffByTelegramId(ctx.from.id) : null;
}

export const displayName = (from: { first_name?: string; last_name?: string; username?: string }) =>
  [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "Kullanıcı";

/** Hata yakalayarak çalıştıran sarmalayıcı: kullanıcı anlaşılır bir mesaj görür. */
export function safe<C extends Context>(fn: (ctx: C) => Promise<unknown>) {
  return async (ctx: C) => {
    try {
      await fn(ctx);
    } catch (e) {
      const m = errMsg(e);
      try {
        if ((ctx as any).callbackQuery) await ctx.answerCbQuery(m.slice(0, 190), { show_alert: true });
        else await ctx.reply(`⚠️ ${m}`);
      } catch {
        /* kullanıcı botu engellemiş olabilir */
      }
    }
  };
}

export function cbData(ctx: Context): string {
  return ((ctx.callbackQuery as any)?.data as string) ?? "";
}
