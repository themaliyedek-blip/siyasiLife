import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { config } from "./config";

let client: PrismaClient | null = null;

export function prisma(): PrismaClient {
  if (!client) {
    const url = config.databaseUrl();
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  }
  return client;
}

export async function closeDb() {
  await client?.$disconnect();
  client = null;
}
