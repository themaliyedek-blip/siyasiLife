import { DateTime } from "luxon";
import { config } from "./config";

export const TZ = config.timezone;

/** "GG.AA.YYYY SS:DD" (İstanbul saati) → Date. Geçersizse null. */
export function parseIstanbul(input: string): Date | null {
  const dt = DateTime.fromFormat(input.trim(), "dd.MM.yyyy HH:mm", { zone: TZ });
  return dt.isValid ? dt.toJSDate() : null;
}

export function fmt(d: Date | null | undefined): string {
  return d ? DateTime.fromJSDate(d, { zone: TZ }).toFormat("dd.MM.yyyy HH:mm") : "-";
}

/** Tekrarlı mesajın bir sonraki zamanı (İstanbul saatine göre, gün/ay taşmasına dayanıklı). */
export function nextRun(from: Date, repeat: "DAILY" | "WEEKLY" | "MONTHLY"): Date {
  const base = DateTime.fromJSDate(from, { zone: TZ });
  const next =
    repeat === "DAILY" ? base.plus({ days: 1 }) : repeat === "WEEKLY" ? base.plus({ weeks: 1 }) : base.plus({ months: 1 });
  return next.toJSDate();
}

/** Bot uzun süre kapalı kaldıysa kaçan tekrarları tek tek göndermek yerine ilk gelecek zamana atlar. */
export function nextRunAfter(from: Date, repeat: "DAILY" | "WEEKLY" | "MONTHLY", now = new Date()): Date {
  let n = nextRun(from, repeat);
  let guard = 0;
  while (n <= now && guard++ < 5000) n = nextRun(n, repeat);
  return n;
}

/** "GG.AA.YYYY" (İstanbul) → Date (gün başlangıcı). Geçersizse null. */
export function parseDateOnly(input: string): Date | null {
  const dt = DateTime.fromFormat(input.trim(), "dd.MM.yyyy", { zone: TZ });
  return dt.isValid ? dt.toJSDate() : null;
}
