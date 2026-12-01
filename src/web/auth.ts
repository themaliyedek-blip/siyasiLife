import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../config";

type Kind = "login" | "sess";
interface Payload { s: number; e: number; t: Kind; j: string }

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const sign = (body: string) => createHmac("sha256", config.panelSecret()).update(body).digest("base64url");
const usedLoginTokens = new Map<string, number>();

function make(staffId: number, kind: Kind, ttlMs: number): string {
  const p: Payload = { s: staffId, e: Date.now() + ttlMs, t: kind, j: randomBytes(8).toString("hex") };
  const body = b64(JSON.stringify(p));
  return `${body}.${sign(body)}`;
}

function read(token: string | undefined, kind: Kind): Payload | null {
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = sign(body);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as Payload;
    if (p.t !== kind || p.e < Date.now()) return null;
    return p;
  } catch {
    return null;
  }
}

/** Botun /panel komutunun verdiği tek kullanımlık giriş bağlantısı (5 dk). */
export const createLoginToken = (staffId: number) => make(staffId, "login", 5 * 60_000);

/** Giriş token'ını bir kez kullanılabilir şekilde doğrular; geçerliyse staffId döner. */
export function consumeLoginToken(token: string | undefined): number | null {
  const p = read(token, "login");
  if (!p || usedLoginTokens.has(p.j)) return null;
  usedLoginTokens.set(p.j, p.e);
  for (const [k, e] of usedLoginTokens) if (e < Date.now()) usedLoginTokens.delete(k);
  return p.s;
}

export const SESSION_TTL_MS = 12 * 3600_000;
export const createSession = (staffId: number) => make(staffId, "sess", SESSION_TTL_MS);
export const readSession = (token: string | undefined) => read(token, "sess")?.s ?? null;
