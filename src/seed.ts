import { prisma } from "./db";
import { config } from "./config";
import { seedDefaultPermissions } from "./permissions";

/** İlk kurulum: varsayılan izinleri yazar ve FOUNDER_IDS'teki kullanıcıları Kurucu yapar. Tekrar çalıştırılabilir. */
export async function seed() {
  await seedDefaultPermissions();
  for (const id of config.founderIds) {
    await prisma().staff.upsert({
      where: { telegramId: id },
      create: { telegramId: id, name: "Kurucu", role: "KURUCU" },
      update: { role: "KURUCU", active: true, removedAt: null },
    });
  }
}

if (require.main === module) {
  seed().then(() => { console.log("Seed tamam."); process.exit(0); }).catch((e) => { console.error(e); process.exit(1); });
}
