# Kitaplık

Yandex Disk'teki PDF arşivini gezmek ve okumak için kişisel bir web uygulaması. iPhone, iPad ve Mac'te tarayıcıda çalışır; Safari'de **Paylaş → Ana Ekrana Ekle** ile uygulama gibi açılır.

- Kitaplar okunurken doğrudan Yandex Disk'teki herkese açık klasörden indirilir.
- Açılan kitap cihazda saklanır (sınır ayarlardan değişir), okuma ilerlemesi cihazda tutulur.
- PDF'ler [pdf.js](https://mozilla.github.io/pdf.js/) ile çizilir (`vendor/pdfjs`, 3.11.174).

## Kataloğu yenilemek

Yandex'e kitap eklenince veya silinince:

```bash
python3 -I tools/build_catalog.py
git commit -am "Kataloğu yenile" && git push
```

Betik tüm klasörleri tarar ve `catalog.json` dosyasını yeniden yazar (yaklaşık 1 dakika).

## Yerelde çalıştırmak

```bash
python3 -m http.server 8417
```
