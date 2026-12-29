# NodePlay — Self-Hosted Media Server & Jellyfin-Compatible Web Player

**NodePlay**, yerel medya arşivlerini (film, dizi, müzik) tarayan, FFmpeg tabanlı **on-demand HLS transcoding** ve byte-range streaming sunan, Jellyfin API uyumlu self-hosted medya sunucusu ve web oynatıcısıdır.

## Öne Çıkan Özellikler

- **Akıllı Medya Tarayıcı & İzleyici (`scanner`, `watcher`):** Yerel klasör değişikliklerini debounce ve dosya kararlılığı kontrolüyle izler, kütüphaneleri otomatik günceller.
- **On-Demand HLS Transcoding & Byte-Range Streaming (`transcoder`):** HLS VOD oynatma listesi ilk yanıtta oluşturulur; FFmpeg yalnızca istenen segmentten başlar. İleri/geri sarma ve kaldığın yerden devam etme hızlı çalışır.
- **Altyazı Yönetimi & OpenSubtitles Entegrasyonu (`subtitles`, `opensubtitles`):** Çoklu karakter kodlama desteğiyle WebVTT dönüşümü ve harici altyazı arama.
- **Yasal Çevrimiçi Keşif (`discover`, `online-media`):** TMDB / TVMaze / Internet Archive üzerinden yasal izleme seçenekleri, SSRF korumalı host doğrulaması ve içerik istek sistemi (`/api/requests`).
- **Güvenlik & Yönetim Paneli:** Çoklu kullanıcı ve profil fotoğrafı (`sharp`), brute-force giriş sınırlaması (`login-limit`), denetim kayıtları (`audit`), SMTP e-posta ile şifre sıfırlama (`nodemailer`) ve şifreli gizli ayar saklama (`secrets`).

## Teknoloji Yığını

- **Framework:** Next.js 16 (App Router) + React 19 + TypeScript 5
- **Stil:** Tailwind CSS 4 + Lucide Icons
- **Oynatıcı:** `hls.js` + özel web video/ses oynatıcı bileşenleri
- **Veritabanı & Medya:** Node.js SQLite (`node:sqlite`), FFmpeg / FFprobe, `sharp`

## Kurulum

### Gereksinimler

- Node.js `>= 22`
- Sistemde kurulu `ffmpeg` ve `ffprobe`

### Çalıştırma

```bash
npm install
cp .env.example .env.local   # isteğe bağlı ortam değişkenlerini düzenle
npm run dev                  # geliştirme sunucusu (http://localhost:3000)
```

Production derlemesi için:

```bash
npm run build
npm run start
```

İlk açılışta `/setup` ekranından yönetici hesabı oluşturulur ve kütüphane klasörleri admin panelinden eklenir.

## Ortam Değişkenleri

Örnek yapılandırma için [`.env.example`](.env.example) dosyasına bakabilirsiniz:

- `NODEPLAY_MEDIA_ROOT`: İlk açılışta otomatik taranacak varsayılan medya kökü (opsiyonel).
- `NODEPLAY_KEY_DIR`: Şifreleme anahtarlarının `data/` dışındaki güvenli bir dizinde saklanması için önerilen yol.
- `NODEPLAY_MAIL_HOST`, `NODEPLAY_MAIL_PORT`, `NODEPLAY_MAIL_USER`, `NODEPLAY_MAIL_FROM`: Şifre sıfırlama e-postaları için SMTP ayarları.

## Proje Yapısı

```text
src/
├── app/                # Sayfalar ve /api/* route handler'ları
├── components/         # Video/ses oynatıcı, kütüphane, auth ve profil bileşenleri
└── lib/
    ├── auth/           # İstemci oturum yardımcıları
    ├── jellyfin/       # Jellyfin uyumlu istemci & oynatma yardımcıları
    └── server/         # SQLite, scanner, watcher, transcoder, audit, security
```
