"""Yandex Disk'teki herkese açık kütüphaneyi tarar ve uygulamanın okuduğu catalog.json'ı üretir.

Kullanım:  python3 -I tools/build_catalog.py  (kitaplik klasöründen)
"""
import json, os, sys, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

PUBLIC_KEY = "https://disk.yandex.ru/d/AI_j43EPGG2WaQ"
API = "https://cloud-api.yandex.net/v1/disk/public/resources"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "catalog.json")


def fetch(path, offset):
    q = urllib.parse.urlencode({
        "public_key": PUBLIC_KEY, "path": path, "limit": 1000, "offset": offset,
        "fields": "_embedded.items.name,_embedded.items.type,_embedded.items.size,"
                  "_embedded.items.path,_embedded.total",
    })
    for attempt in range(6):
        try:
            with urllib.request.urlopen(f"{API}?{q}", timeout=60) as r:
                return json.load(r)["_embedded"]
        except Exception as e:  # ağ hatası veya hız sınırı: bekle, tekrar dene
            if attempt == 5:
                raise
            time.sleep(2 ** attempt)


def list_dir(path):
    items, off = [], 0
    while True:
        d = fetch(path, off)
        items += d["items"]
        off += len(d["items"])
        if off >= d["total"] or not d["items"]:
            return items


def main():
    files, frontier, seen = [], ["/"], 0
    with ThreadPoolExecutor(max_workers=12) as pool:
        while frontier:
            results = list(pool.map(list_dir, frontier))
            frontier = []
            for items in results:
                for it in items:
                    if it["type"] == "dir":
                        frontier.append(it["path"])
                    elif it["name"].lower().endswith(".pdf"):
                        files.append([it["path"], it.get("size", 0)])
            seen += len(results)
            print(f"{seen} klasör, {len(files)} PDF", file=sys.stderr)
    files.sort(key=lambda f: f[0])
    data = {"generated": time.strftime("%Y-%m-%d"), "publicKey": PUBLIC_KEY, "files": files}
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"Yazıldı: {len(files)} PDF, {sum(f[1] for f in files)/1e9:.2f} GB", file=sys.stderr)


if __name__ == "__main__":
    main()
