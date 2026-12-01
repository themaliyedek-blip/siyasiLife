import { Prisma } from "@prisma/client";
import { prisma } from "./db";

type Tx = Prisma.TransactionClient | ReturnType<typeof prisma>;

/** Her işlem tarih ve kullanıcı bilgisiyle kaydedilir. */
export async function audit(
  actor: { id: number; telegramId: bigint } | null,
  action: string,
  entity: string,
  entityId?: string | number | null,
  meta?: Record<string, unknown>,
  tx?: Tx,
) {
  await (tx ?? prisma()).auditLog.create({
    data: {
      actorId: actor?.id ?? null,
      actorTgId: actor?.telegramId ?? null,
      action,
      entity,
      entityId: entityId == null ? null : String(entityId),
      meta: (meta ?? {}) as Prisma.InputJsonValue,
    },
  });
}
