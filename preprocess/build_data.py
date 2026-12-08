#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
熊本駅前／桜町BT バス発車案内ボード（外部公開版）前処理スクリプト。

4事業者（sankobus / dentetsu / kumabus / toshibus）の静的GTFSから、
指定した運行日（サービス日）に、対象停留所（熊本駅前 親100339、
桜町バスターミナル 親100002）へ停車する便だけを抽出し、
ブラウザ描画用のコンパクトなJSONを出力する。

使い方:
  python3 build_data.py [--date YYYY-MM-DD] [--out PATH]
                        [--feeds-dir DIR] [--download]

- --date 省略時: 実行時点のJSTで「運行日」を決める（03:00切替。
  03:00前なら前日を運行日とする）。
- --feeds-dir: 解凍済みGTFSが <feeds-dir>/x_<op>/ にある、または
  ZIPが <feeds-dir>/<op>.zip にあるディレクトリ。再利用を優先し、
  上流への取得は必要最小限にする。
- --download: feeds-dir に無い事業者は https://km.bus-vision.jp/gtfs/<op>/gtfsFeed
  から取得してキャッシュする（既定ではダウンロードしない:
  ローカル検証ではダウンロード済みコピーの再利用を優先するため）。

出力JSONの形式:
{
  "serviceDate": "2026-12-08",
  "generatedAt": 1796... (unix秒),
  "stops": {
    "100339": {"name": "熊本駅前", "platforms": ["1","2",...]},
    "100002": {"name": "桜町バスターミナル", "platforms": ["1","3",...]}
  },
  "stopNames": {"100339_1": "熊本駅前", ...},   # 登場する全停留所
  "operators": {"sankobus": {"name": "産交バス", "short": "産交", "hp": "..."} , ...},
  "trips": [
    {
      "id": "<op>:<trip_id>", "op": "sankobus",
      "route": "表示用系統コード（愛称変換・スラッシュ解決済み）",
      "raw": "元の系統コード",
      "dest": "最終停留所名",
      "headsign": "GTFSのtrip_headsign",
      "origin": 始発停留所の発車秒（運行日0:00起点。24時超えあり）,
      "seq": [[stop_id, stop_sequence, 発車秒], ...],  # 停車順
      "arr": {stop_sequence: 到着秒}  # 到着≠発車の停留所だけ。無ければ省略
      "np": [stop_sequence, ...]   # 乗車不可（pickup_type=1）のseq。無ければ省略
    }, ...
  ]
}
"""
import argparse
import csv
import datetime
import gzip
import io
import json
import os
import sys
import time
import urllib.request
import zipfile

OPERATORS = ["sankobus", "dentetsu", "kumabus", "toshibus"]
OPERATOR_INFO = {
    "sankobus": {"name": "産交バス", "short": "産交", "hp": "https://www.kyusanko.co.jp/sankobus"},
    "dentetsu": {"name": "熊本電鉄バス", "short": "電鉄", "hp": "https://www.kumamotodentetsu.co.jp/bus"},
    "kumabus": {"name": "熊本バス", "short": "熊本", "hp": "https://www.kuma-bus.co.jp"},
    "toshibus": {"name": "熊本都市バス", "short": "都市", "hp": "https://www.kumamoto-toshibus.co.jp"},
}
GTFS_URL = "https://km.bus-vision.jp/gtfs/{op}/gtfsFeed"
TARGET_PARENTS = {"100339": "熊本駅前", "100002": "桜町バスターミナル"}
DAYCOLS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
JST = datetime.timezone(datetime.timedelta(hours=9))


def parse_hms(s):
    """'HH:MM:SS' (HHは24以上もあり) を秒へ。空なら None。"""
    if not s:
        return None
    h, m, sec = s.split(":")
    return int(h) * 3600 + int(m) * 60 + int(sec)


def service_date_now():
    now = datetime.datetime.now(JST)
    d = now.date()
    if now.hour < 3:  # 運行日は03:00切替
        d -= datetime.timedelta(days=1)
    return d


def read_csv_from_dir(d, name):
    path = os.path.join(d, name)
    if not os.path.exists(path):
        return []
    with open(path, newline="", encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))


def open_feed(op, feeds_dir, download):
    """事業者opのGTFSファイル読み取り用に {ファイル名: text} を返す。"""
    ext_dir = os.path.join(feeds_dir, "x_" + op)
    if os.path.isdir(ext_dir):
        files = {}
        for name in os.listdir(ext_dir):
            if name.endswith(".txt"):
                with open(os.path.join(ext_dir, name), encoding="utf-8-sig") as f:
                    files[name] = f.read()
        return files
    zip_path = os.path.join(feeds_dir, op + ".zip")
    if not os.path.exists(zip_path) and download:
        url = GTFS_URL.format(op=op)
        print(f"[download] {url}", file=sys.stderr)
        req = urllib.request.Request(url, headers={"User-Agent": "kumamoto-board-preprocess/1.0"})
        data = urllib.request.urlopen(req, timeout=120).read()
        os.makedirs(feeds_dir, exist_ok=True)
        with open(zip_path, "wb") as f:
            f.write(data)
    if not os.path.exists(zip_path):
        raise FileNotFoundError(f"{op}: GTFSが見つかりません ({ext_dir} / {zip_path})")
    files = {}
    with zipfile.ZipFile(zip_path) as z:
        for name in z.namelist():
            base = os.path.basename(name)
            if base.endswith(".txt"):
                files[base] = z.read(name).decode("utf-8-sig")
    return files


def rows(files, name):
    text = files.get(name)
    if text is None:
        return []
    return list(csv.DictReader(io.StringIO(text)))


def display_route(raw_code, long_name, dest_name, boarding_parent):
    """系統表示コードを確定させる。
    1) 愛称変換（現行ボードの確定マッピング）
    2) スラッシュ併記（例 K3-1/T1-2）の駅前時点解決
       ヒューリスティクス: S/T始まりのコードが西側区間（熊本駅前側）、
       もう一方が中央・東側区間（桜町BT側）に対応するとして、
       乗車停留所の親で選ぶ（現行ボードの全件検証済み解決とは異なる
       近似であることはREADMEに明記）。
    """
    code = (raw_code or "").strip()
    dest = dest_name or ""
    # --- 愛称変換 ---
    if code == "AM":
        return "あまくさ号"
    if code == "TM":
        return "たかもり号"
    if code in ("AP-2", "AP-3"):
        return "空港リムジン"
    if code == "SS":
        return "しろめぐりん"
    if code == "産交" and ("西鉄天神" in dest or "福岡空港" in dest):
        return "ひのくに号"
    if code == "特急" and "大分" in dest:
        return "やまびこ号"
    if "別府" in (long_name or "") or "由布院" in (long_name or ""):
        if code and ("別府" in code or "由布院" in code):
            return "九州横断特急"
    if "延岡" in (long_name or "") and code and "延岡" in code:
        return "たかちほ号"
    # コードを持たない路線（route_long_nameが経路文字列そのもの）は無表示
    if code in ("", "-") or "→" in code or "～" in code:
        return ""
    # --- スラッシュ解決 ---
    if "/" in code:
        parts = [p.strip() for p in code.split("/") if p.strip()]
        if len(parts) == 2:
            west = next((p for p in parts if p[0] in ("S", "T")), None)
            other = next((p for p in parts if p is not west), parts[0])
            if west is not None:
                return west if boarding_parent == "100339" else other
        return parts[0]
    return code


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="運行日 YYYY-MM-DD（省略時はJST・03:00切替で自動）")
    ap.add_argument("--out", default="site/data.json")
    ap.add_argument("--feeds-dir", default=os.path.join(os.path.dirname(__file__), ".cache"))
    ap.add_argument("--download", action="store_true", help="不足分を上流から取得する")
    args = ap.parse_args()

    if args.date:
        target = datetime.date.fromisoformat(args.date)
    else:
        target = service_date_now()
    ymd = target.strftime("%Y%m%d")
    wd = target.weekday()

    all_trips = []
    stop_names = {}
    platforms = {p: set() for p in TARGET_PARENTS}
    stats = {}

    for op in OPERATORS:
        files = open_feed(op, args.feeds_dir, args.download)
        # --- 運行日判定（calendar + calendar_dates） ---
        active = set()
        for r in rows(files, "calendar.txt"):
            try:
                sd = datetime.date(int(r["start_date"][:4]), int(r["start_date"][4:6]), int(r["start_date"][6:8]))
                ed = datetime.date(int(r["end_date"][:4]), int(r["end_date"][4:6]), int(r["end_date"][6:8]))
            except Exception:
                continue
            if sd <= target <= ed and r.get(DAYCOLS[wd]) == "1":
                active.add(r["service_id"])
        for r in rows(files, "calendar_dates.txt"):
            if r.get("date") == ymd:
                if r.get("exception_type") == "1":
                    active.add(r["service_id"])
                elif r.get("exception_type") == "2":
                    active.discard(r["service_id"])
        # --- 停留所名 ---
        stops = {}
        for r in rows(files, "stops.txt"):
            stops[r["stop_id"]] = r.get("stop_name", "")
        # --- 路線（系統コードは route_long_name の接頭辞） ---
        route_code = {}
        route_long = {}
        for r in rows(files, "routes.txt"):
            ln = r.get("route_long_name", "") or ""
            code = ln.split("：")[0].split(":")[0].strip() if ln else (r.get("route_short_name", "") or "")
            route_code[r["route_id"]] = code
            route_long[r["route_id"]] = ln
        # --- 便 ---
        trips = {}
        for r in rows(files, "trips.txt"):
            if r["service_id"] in active:
                trips[r["trip_id"]] = r
        # --- 停車順序 ---
        seq = {}
        for r in rows(files, "stop_times.txt"):
            t = trips.get(r["trip_id"])
            if t is None:
                continue
            seq.setdefault(r["trip_id"], []).append(r)
        kept = 0
        dep_count = {p: 0 for p in TARGET_PARENTS}
        for tid, trow in trips.items():
            entries = seq.get(tid)
            if not entries:
                continue
            entries.sort(key=lambda r: int(r["stop_sequence"]))
            parents_hit = {r["stop_id"].split("_")[0] for r in entries}
            hit = parents_hit & set(TARGET_PARENTS)
            if not hit:
                continue
            built = []
            arr_diff = {}
            no_pickup = []
            for r in entries:
                sid = r["stop_id"]
                stop_names[sid] = stops.get(sid, stop_names.get(sid, ""))
                sq = int(r["stop_sequence"])
                arr = parse_hms(r.get("arrival_time"))
                dep = parse_hms(r.get("departure_time"))
                built.append([sid, sq, dep if dep is not None else arr])
                if arr is not None and dep is not None and arr != dep:
                    arr_diff[str(sq)] = arr
                if r.get("pickup_type") == "1":
                    no_pickup.append(sq)
                parent = sid.split("_")[0]
                if parent in TARGET_PARENTS:
                    pc = sid.rsplit("_", 1)[-1]
                    if pc.isdigit():
                        platforms[parent].add(pc)
            dest_name = stops.get(entries[-1]["stop_id"], "") or trow.get("trip_headsign", "")
            raw = route_code.get(trow["route_id"], "")
            # スラッシュ解決は便単位では乗車停留所ごとに変わりうるが、
            # 外部版では代表として「最初に停まる対象停留所」で確定させる。
            first_parent = next((e[0].split("_")[0] for e in built if e[0].split("_")[0] in TARGET_PARENTS), "100339")
            trip_obj = {
                "id": f"{op}:{tid}",
                "op": op,
                "route": display_route(raw, route_long.get(trow["route_id"], ""), dest_name, first_parent),
                "raw": raw,
                "dest": dest_name,
                "headsign": trow.get("trip_headsign", ""),
                "origin": built[0][2],
                "seq": built,
            }
            if arr_diff:
                trip_obj["arr"] = arr_diff
            if no_pickup:
                trip_obj["np"] = no_pickup
            all_trips.append(trip_obj)
            kept += 1
            # 発車本数（対象停留所での乗車可能な停車回数。最終停車は到着のみなので除く）
            for i, e in enumerate(built):
                parent = e[0].split("_")[0]
                if parent in TARGET_PARENTS and i < len(built) - 1 and e[1] not in no_pickup:
                    dep_count[parent] += 1
        stats[op] = {"trips": kept, "departures": dep_count}
        print(f"{op}: trips={kept} departures={dep_count}", file=sys.stderr)

    out_obj = {
        "serviceDate": target.isoformat(),
        "generatedAt": int(time.time()),
        "stops": {
            p: {"name": name, "platforms": sorted(platforms[p], key=lambda x: int(x))}
            for p, name in TARGET_PARENTS.items()
        },
        "stopNames": stop_names,
        "operators": OPERATOR_INFO,
        "trips": all_trips,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    raw = json.dumps(out_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(args.out, "wb") as f:
        f.write(raw)
    print(f"wrote {args.out}: {len(raw)} bytes (gzip {len(gzip.compress(raw, 9))} bytes), trips={len(all_trips)}")
    print(json.dumps(stats, ensure_ascii=False))


if __name__ == "__main__":
    main()
