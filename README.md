# SiyasiLife Management Bot

SiyasiLife Telegram oyun topluluğu için yönetim ve destek botu: ticket sistemi, zamanlanmış mesajlar, grup duyuruları, YT personel yönetimi ve mobil uyumlu web paneli.

**Teknoloji:** Node.js 20+ · TypeScript · Telegraf · PostgreSQL · Prisma · Express (panel) · Railway

## 1. Hızlı başlangıç (yerel)

```bash
npm install
cp .env.example .env          # değerleri doldurun
createdb siyasilife && createdb siyasilife_test
npx prisma migrate deploy     # tabloları oluşturur
npm run dev                   # bot + panel + zamanlayıcı
npm test                      # testler (TEST_DATABASE_URL gerekir)
```

İlk açılışta `FOUNDER_IDS` içindeki kullanıcılar otomatik **Kurucu** olur ve rollerin varsayılan izinleri yazılır. Sonrasını Telegram'dan `/personel_ekle` veya panelden yönetirsiniz.

## 2. Telegram tarafı kurulum

1. **@BotFather** → `/newbot` → token'ı `BOT_TOKEN` olarak kaydedin.
2. Botu **oyun grubuna** ekleyin ve **yönetici** yapın (mesaj göndermek ve sabitlemek için "Mesaj sabitle" yetkisi).
3. Oyun grubunda: `/hedef_ekle` (Kurucu/YT Başkanı yazmalı). Birden fazla grup eklenebilir. İlk eklenen, anket/toplantı hatırlatmalarının varsayılan grubudur (`/varsayilan_grup` ile değişir).
4. (Önerilen) Bir **YT grubu** açıp botu ekleyin. Grubun ID'sini `STAFF_CHAT_ID` yapın. Yeni ticket'lar buraya "🙋 Sahiplen" butonuyla düşer. Mesaj içeriği grupta **görünmez** (yalnızca ID ve kategori).
5. Her YT personeli bota özel mesajdan bir kez `/start` yazmalıdır (Telegram, botun kullanıcıya ilk yazmasına izin vermez).

## 3. Kullanım özeti

**Oyuncu (özel mesaj):** `/start` → Destek talebi oluştur → kategori → mesaj (metin/foto/video/belge) → Ticket ID alır. Sonraki mesajlar aynı ticket'a eklenir. Taleplerim, Personel başvurusu menüde.

**Ticket akışı:** Yeni → *Sahiplenildi* → *Cevap bekleniyor* ↔ *İşlemde* → *Çözüldü* → *Kapatıldı*.
- Sahiplenme tek bir koşullu SQL `UPDATE` ile atomiktir; aynı anda basan N kişiden yalnızca biri alır.
- Cevap/çözüldü/kapatma yalnızca sahibine aittir. Devretme: `ticket.transfer` yetkisi. Zorla kapatma: `ticket.forceclose` (varsayılan: Kurucu ve YT Başkanı), sebep zorunlu ve loglanır.
- Mesaj içeriğini yalnızca sahibi ve devretme/zorla kapatma yetkisi olan yöneticiler görür.

**Yetkili komutları:** `/yardim` kişinin yetkisine göre listeyi gösterir. Başlıcaları:
`/ticketler` `/bekleyen` `/ticket SL-000001` `/bitir` `/devret` `/zorlakapat` · `/duyuru` `/zamanla` `/zamanlananlar` `/gonderimler` · `/personel_ekle` `/personel_cikar` `/roller` `/yetki_ver` `/yetki_al` · `/gorev` `/izin_talep` `/izin_talepleri` `/basvurular` `/toplanti` `/anket` · `/rapor` `/kayitlar` `/panel`

**Duyuru / zamanlama sihirbazı:** grup seç → mesajı bota gönder (biçim, foto, video, belge aynen korunur) → isteğe bağlı URL butonları (`Metin|https://adres`) → (zamanlamada) tarih-saat `GG.AA.YYYY SS:DD` → tekrar (tek/günlük/haftalık/aylık) → sabitle → **önizleme ve onay**.

**Web panel:** bota `/panel` yazın → 5 dakika geçerli, tek kullanımlık bağlantı → 12 saatlik oturum. Menüde yalnızca yetkiniz olan bölümler görünür; **tüm kontroller sunucuda da tekrar yapılır**.

## 4. Railway'e dağıtım

1. Kodu bir GitHub deposuna yükleyin (`.env` yüklenmez, `.gitignore`'dadır). **Klasörlerin (`prisma/`, `src/`, `public/`) de yüklendiğini kontrol edin;** web arayüzünden yüklerken yalnızca dosyaları değil klasörleri de sürükleyin ya da `git push` kullanın.
2. Railway → **New Project → Deploy from GitHub repo**.
3. Aynı projede **+ New → Database → PostgreSQL** ekleyin.
4. Bot servisinde **Variables**:
   | Değişken | Değer |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `BOT_TOKEN` | BotFather token'ı |
   | `PANEL_SECRET` | `openssl rand -hex 32` çıktısı |
   | `FOUNDER_IDS` | Kendi Telegram ID'niz |
   | `PANEL_URL` | 5. adımdaki domain (https://…) |
   | `STAFF_CHAT_ID` | (isteğe bağlı) YT grubu ID'si |
5. Servis **Settings → Networking → Generate Domain**; çıkan adresi `PANEL_URL`'e yazıp servisi yeniden dağıtın.
6. `railway.json` build (`prisma generate && tsc`) ve start (`prisma migrate deploy && node dist/index.js`) komutlarını ayarlar; `/healthz` sağlık kontrolüdür. Her dağıtımda bekleyen migration'lar otomatik uygulanır.
7. **Tek kopya çalıştırın** (replica = 1). Bot long-polling kullanır; iki kopya Telegram'da `409 Conflict` verir. Zamanlayıcı ise `FOR UPDATE SKIP LOCKED` kullandığı için dağıtım sırasında kısa süre iki süreç çakışsa bile mesaj çift gitmez.

**Yeniden başlatma dayanıklılığı:** zamanlanmış mesajlar, hatırlatmalar, sihirbaz adımları ve ticket sohbet durumu veritabanındadır. Bot kapalıyken zamanı geçen mesajlar açılışta hemen gönderilir; tekrarlı mesajlar kaçan tekrarları toplu atmak yerine ilk gelecek zamana ilerler.

## Bot cevap vermiyorsa (sorun giderme)

1. Railway → servis → **Deployments → Deploy Logs** açın (Build Logs değil). Başarılı açılışta sırayla şunlar görünür:
   `[sys] veritabanı hazır` → `[bot] token geçerli → @botadi` → `[bot] çalışıyor — güncellemeler dinleniyor`.
2. Telegram'da bota `/ping` yazın. `pong` geliyorsa bot ayakta; gelmiyorsa loglardaki son `[sys]`/`[bot]` satırı sebebi söyler.
3. Tarayıcıda `PANEL_URL/healthz` açın: `bot.running`, `bot.username`, `bot.lastError` alanları durumu gösterir.
4. Mesaj gönderince logda `[upd] message private:… /start` satırı çıkmalı. Çıkmıyorsa Telegram bu sürece ulaşmıyor demektir (yanlış token, 409 çakışma, servis kapalı).

Sık sebepler: `BOT_TOKEN` yanlış/eksik · aynı token başka yerde (bilgisayarınız, eski deploy) çalışıyor (`409`) · `DATABASE_URL` eksik · servis replica sayısı 1'den fazla.

## 5. Veritabanı şeması ve migration notu

Şema: `prisma/schema.prisma`. İlk migration: `prisma/migrations/0_init/migration.sql`.

> **Önemli:** Bu migration, geliştirme ortamında Prisma'nın migration motoru indirilemediği için **elle yazıldı** ve gerçek PostgreSQL 16'ya uygulanarak Prisma Client ile test edildi (40 test). Yine de ilk kurulumda, şemayla birebir uyumu Prisma'ya doğrulatın:
> ```bash
> npx prisma migrate diff --from-migrations prisma/migrations \
>   --to-schema-datamodel prisma/schema.prisma \
>   --shadow-database-url "postgresql://…/bos_bir_veritabani" --exit-code
> ```
> Çıkış kodu `0` ise fark yoktur. Fark çıkarsa `npx prisma migrate dev --name duzeltme` ile giderin.

## 6. Test

`npm test` (PostgreSQL gerekir; `TEST_DATABASE_URL` adı "test" içermiyorsa testler çalışmayı reddeder):

| Dosya | Kapsam |
|---|---|
| `ticket.test.ts` | ID üretimi, **15 eşzamanlı sahiplenmede tek kazanan**, sahip kuralları, devretme, zorla kapatma, mesaj gizliliği, loglama |
| `scheduler.test.ts` | İstanbul saati, günlük/haftalık/aylık tekrar, yeniden başlatma, çift işleme engeli, kalıcı/geçici hata, hatırlatma |
| `web.test.ts` | Tek kullanımlık giriş, CSRF, tüm kritik uçlarda yetki, duyuru/zamanlama, rol izinleri |
| `staff.test.ts` | Görev, izin, başvuru, toplantı hatırlatmaları, performans raporu |

## 7. Bilinen sınırlar

- **Canlı Telegram ile test edilmedi.** Geliştirme ortamı `api.telegram.org`'a erişemiyordu. Servis ve web katmanı gerçek veritabanıyla test edildi; Telegraf komut/buton katmanı (`src/bot/*`) derleniyor ve servisleri çağırıyor ancak canlı botta ilk gün elle denenmelidir (özellikle: sahiplen butonu, ticket sohbeti, `/duyuru` sihirbazı, sabitleme).
- **Web arayüzü tarayıcıda görsel olarak denenmedi**; API'si test edildi, JS söz dizimi doğrulandı.
- Duyuru arşivi **gönderim geçmişini** (zaman, grup, sonuç) tutar; mesaj metninin kendisi bot sohbetindeki kaynak mesajda durur.
- Paneldeki duyuru formu yalnızca metin gönderir; foto/video/belge/butonlu mesaj için bot sihirbazı kullanılır. Anket ve toplantı yalnızca bot komutuyla; izin/başvuru kararları bot butonlarıyla (panel bu listeleri salt okunur gösterir).
- Mesaj butonları **URL butonlarıdır**; tıklamayı işleyen (callback) butonlar yoktur.
- Aylık tekrar, kısa aylarda günü kaydırır (31 Ocak → 28 Şubat → 28 Mart…).
- Oyuncu kendi ticket'ını kapatamaz (şartname: kapatma yetkisi sahiplenen personelde).
