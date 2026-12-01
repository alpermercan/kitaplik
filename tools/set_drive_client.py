"""Google Cloud'dan indirilen client_secret_*.json dosyasını rclone'daki kitaplik-drive bağlantısına tanıtır.

Kullanım:  python3 -I tools/set_drive_client.py   (İndirilenler'deki en yeni client_secret dosyasını bulur)
Anahtar ekrana yazılmaz; rclone'un kendi ayar dosyasına kaydedilir. İşlem bitince JSON dosyası silinir.
"""
import glob, json, os, subprocess, sys

files = sorted(glob.glob(os.path.expanduser("~/Downloads/client_secret_*.json")), key=os.path.getmtime)
if not files:
    sys.exit("İndirilenler klasöründe client_secret_….json bulunamadı. Google Cloud'daki pencerede 'Download JSON'a bas.")
path = files[-1]
data = json.load(open(path))
creds = data.get("installed") or data.get("web") or {}
if not creds.get("client_id") or not creds.get("client_secret"):
    sys.exit(f"{os.path.basename(path)} beklenen kimlik bilgilerini içermiyor.")

r = subprocess.run(["rclone", "config", "update", "kitaplik-drive",
                    "client_id", creds["client_id"], "client_secret", creds["client_secret"],
                    "--non-interactive"], capture_output=True, text=True)
if r.returncode != 0:
    sys.exit("rclone ayarı güncellenemedi:\n" + r.stderr[-500:])
os.remove(path)
print("Tamam: yeni Google kimliği rclone'a tanıtıldı, indirilen JSON dosyası silindi.")
