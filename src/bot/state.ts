import { Prisma } from "@prisma/client";
import { prisma } from "../db";

export interface State {
  state: string;
  data: Record<string, any>;
}

/** Kalıcı sohbet durumu: bot yeniden başlasa da sihirbazlar kaldığı yerden devam eder. */
export async function getState(tgId: number | bigint): Promise<State | null> {
  const r = await prisma().userState.findUnique({ where: { telegramId: BigInt(tgId) } });
  return r ? { state: r.state, data: (r.data as Record<string, any>) ?? {} } : null;
}

export async function setState(tgId: number | bigint, state: string, data: Record<string, any> = {}) {
  const d = data as Prisma.InputJsonValue;
  await prisma().userState.upsert({
    where: { telegramId: BigInt(tgId) },
    create: { telegramId: BigInt(tgId), state, data: d },
    update: { state, data: d },
  });
}

export async function clearState(tgId: number | bigint) {
  await prisma().userState.deleteMany({ where: { telegramId: BigInt(tgId) } });
}
