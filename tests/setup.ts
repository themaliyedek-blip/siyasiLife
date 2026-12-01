import "dotenv/config";

// Güvenlik: testler tabloları TRUNCATE eder; yalnızca adı "test" içeren veritabanında çalışır.
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL tanımlı olmalı (adı 'test' içeren ayrı bir veritabanı).");
if (!/test/i.test(new URL(url).pathname)) throw new Error("TEST_DATABASE_URL veritabanı adı 'test' içermeli.");
process.env.DATABASE_URL = url;
process.env.PANEL_SECRET = process.env.PANEL_SECRET ?? "test-secret";
process.env.BOT_TOKEN = process.env.BOT_TOKEN ?? "000:test";
