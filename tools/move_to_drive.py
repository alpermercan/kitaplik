"""Yandex Disk'teki herkese açık kütüphaneyi diske indirmeden Google Drive'a aktarır.

Her PDF için Yandex'ten tek kullanımlık indirme bağlantısı alınır ve `rclone copyurl` ile
doğrudan Drive'a akıtılır. Drive'da aynı boyutta zaten olan dosyalar atlanır, yani betik
yarıda kesilirse tekrar çalıştırmak kaldığı yerden devam ettirir.

Kullanım:  python3 -I tools/move_to_drive.py [--limit N] [--workers 4]
"""
import argparse, json, os, subprocess, sys, threading, time, unicodedata, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
REMOTE = "kitaplik-drive:"
DEST = "Dijital Kitaplık"
API = "https://cloud-api.yandex.net/v1/disk/public/resources/download"
LOG = os.path.join(ROOT, "tools", "move_to_drive.log")
RC = "http://127.0.0.1:5573/"   # tek bir rclone işlemi açık kalır; klasör bilgisi ve oturum her dosyada baştan alınmaz

lock = threading.Lock()
stats = {"done": 0, "skipped": 0, "failed": 0, "bytes": 0}
start = time.time()


def log(msg):
    line = time.strftime("%H:%M:%S ") + msg
    with lock:
        print(line, flush=True)
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")


def existing_on_drive():
    """Drive'da zaten olan dosyalar: göreli yol -> boyut."""
    r = subprocess.run(["rclone", "lsjson", "-R", "--files-only", "--fast-list", REMOTE + DEST],
                       capture_output=True, text=True)
    if r.returncode != 0:
        return {}  # klasör henüz yok
    return {unicodedata.normalize("NFC", f["Path"]): f["Size"] for f in json.loads(r.stdout or "[]")}


def download_href(public_key, path):
    q = urllib.parse.urlencode({"public_key": public_key, "path": path})
    try:
        with urllib.request.urlopen(f"{API}?{q}", timeout=60) as r:
            return json.load(r)["href"]
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        if "DownloadLimitExceeded" in body:
            raise RuntimeError("LIMIT")
        raise RuntimeError(f"Yandex {e.code}: {body[:120]}")


def transfer(public_key, path, size, total):
    rel = unicodedata.normalize("NFC", path.lstrip("/"))
    for attempt in range(1, 6):
        try:
            href = download_href(public_key, path)
            rc("operations/copyurl", {"fs": REMOTE, "remote": f"{DEST}/{rel}", "url": href})
            with lock:
                stats["done"] += 1
                stats["bytes"] += size
                n = stats["done"] + stats["skipped"] + stats["failed"]
                mbps = stats["bytes"] / 1e6 / max(1, time.time() - start)
            log(f"[{n}/{total}] tamam  {size/1e6:7.1f} MB  {mbps:.1f} MB/sn  {rel}")
            return
        except RuntimeError as e:
            if str(e) == "LIMIT":
                log(f"Yandex günlük indirme sınırı doldu; 30 dk bekleniyor ({rel})")
                time.sleep(1800)
                continue
            log(f"deneme {attempt} başarısız: {rel}: {e}")
            time.sleep(10 * attempt)
        except (TimeoutError, OSError) as e:
            log(f"deneme {attempt} bağlantı sorunu: {rel}: {e}")
            time.sleep(10 * attempt)
    with lock:
        stats["failed"] += 1
    log(f"BAŞARISIZ: {rel}")


def rc(method, params, timeout=3600):
    req = urllib.request.Request(RC + method, data=json.dumps(params).encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            msg = json.load(e).get("error", "")
        except Exception:
            msg = str(e)
        raise RuntimeError(msg.strip().splitlines()[-1][:200] if msg else "rclone hatası")


def start_rcd():
    proc = subprocess.Popen(["rclone", "rcd", "--rc-addr", RC[7:-1], "--rc-no-auth",
                             "--retries", "3", "--low-level-retries", "10"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        try:
            rc("rc/noop", {}, timeout=2)
            return proc
        except Exception:
            time.sleep(0.2)
    proc.kill()
    sys.exit("rclone başlatılamadı")


def single_instance():
    """Aynı anda iki taşıma çalışırsa aynı kitaplar iki kez yüklenir; ikinciyi durdur."""
    me = os.getpid()
    r = subprocess.run(["pgrep", "-f", "tools/move_to_drive.py"], capture_output=True, text=True)
    others = [int(x) for x in r.stdout.split() if int(x) != me and int(x) != os.getppid()]
    if others:
        sys.exit("Taşıma zaten çalışıyor (işlem " + ", ".join(map(str, others)) + "). İkinci kez başlatılmadı.")


def main():
    single_instance()
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="sadece ilk N dosya (deneme için)")
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()

    cat = json.load(open(os.path.join(ROOT, "catalog.json"), encoding="utf-8"))
    files = cat["files"][: args.limit or None]
    have = existing_on_drive()
    todo = []
    for path, size in files:
        rel = unicodedata.normalize("NFC", path.lstrip("/"))
        if have.get(rel) == size:
            stats["skipped"] += 1
        else:
            todo.append((path, size))
    log(f"Başlıyor: {len(files)} dosya, {stats['skipped']} zaten Drive'da, {len(todo)} aktarılacak "
        f"({sum(s for _, s in todo)/1e9:.2f} GB)")
    # Drive aynı adlı iki klasöre izin verir: üst klasörleri önceden tek tek aç,
    # her yazar klasörünü de tek bir işçiye ver ki aynı klasör iki kez oluşturulmasın.
    for d in [DEST] + sorted({DEST + "/" + unicodedata.normalize("NFC", p.lstrip("/").split("/")[0]) for p, _ in todo}):
        subprocess.run(["rclone", "mkdir", REMOTE + d], capture_output=True)
    groups = {}
    for path, size in todo:
        groups.setdefault(path.rsplit("/", 1)[0], []).append((path, size))

    def run_group(items):
        for path, size in items:
            transfer(cat["publicKey"], path, size, len(files))

    proc = start_rcd()
    try:
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            for items in groups.values():
                pool.submit(run_group, items)
    finally:
        proc.terminate()
    took = (time.time() - start) / 60
    log(f"BİTTİ: {stats['done']} aktarıldı, {stats['skipped']} atlandı, {stats['failed']} başarısız, "
        f"{stats['bytes']/1e9:.2f} GB, {took:.0f} dk")
    sys.exit(1 if stats["failed"] else 0)


if __name__ == "__main__":
    main()
