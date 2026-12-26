#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
熊本駅前／桜町BT バス発車案内ボード（外部公開版）前処理スクリプト。

4事業者（sankobus / dentetsu / kumabus / toshibus）の静的GTFSから、
指定した運行日（サービス日）に、対象停留所（熊本駅前 親100339、
桜町バスターミナル 親100002）へ停車する便だけを抽出し、
ブラウザ描画用のコンパクトなJSONを出力する。あわせて、GTFSに無い
都市間高速バスの「参考行」（公式時刻表由来、reference_data.json）と
熊本都市バス熊学ライナー（公式時刻表由来、kumagaku_liner.json）を
当日の分だけ生成して混ぜ、運賃（fare_rules のうち対象便分のみ）と
経由地・種別バッジを便ごとに解決して同梱する。

使い方:
  python3 build_data.py [--date YYYY-MM-DD] [--out PATH]
                        [--feeds-dir DIR] [--download]

- --date 省略時: 実行時点のJSTで生成対象の運行日を決める。
  運行日境界は04:00だが、日次ビルドはGitHub Actionsのスケジュール遅延を
  見込んで02:40 JSTに前倒し実行するため、02:00〜04:00の実行では
  その日の04:00から始まる運行日分を先行生成する。00:00〜02:00は
  前運行日（深夜便の運行中）、04:00以降は当日分。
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
  "stopCoords": {"100339_1": [緯度*100000, 経度*100000], ...},
      # 登場する停留所の座標（整数。便詳細の現在位置マークを
      # バス停停車中／バス停間走行中で分ける車両座標との距離判定用。
      # 座標が無い停留所は含めない）
  "operators": {"sankobus": {"name": "産交バス", "short": "産交", "hp": "..."} , ...},
  "fares": {"<op>:<route_id>|<乗車停留所stop_id>": {"<降車停留所stop_id>": 価格円, ...}},
  "referenceCaution": "注意文" | null（現在は常にnull）,
  "loopPairs": {"toshibus:<次周回trip_id>": "toshibus:<前周回trip_id>", ...},
      # 環状線の時刻表「止」マーク判定による連続運行ペア（loop_timetable.json）
  "loopTerminates": ["toshibus:<止便trip_id>", ...],  # 熊本駅止め確定便
  "trips": [
    {
      "id": "<op>:<trip_id>", "op": "sankobus", "rid": "<route_id>",
      "route": "表示用系統コード（愛称変換・スラッシュ解決済み）",
      "raw": "元の系統コード",
      "dest": "最終停留所名",
      "headsign": "GTFSのtrip_headsign",
      "origin": 始発停留所の発車秒（運行日0:00起点。24時超えあり）,
      "seq": [[stop_id, stop_sequence, 発車秒], ...],  # 停車順
      "arr": {stop_sequence: 到着秒}  # 到着≠発車の停留所だけ。無ければ省略
      "np": [stop_sequence, ...]   # 乗車不可（pickup_type=1）のseq。無ければ省略
      "nd": [stop_sequence, ...]   # 降車不可（drop_off_type=1）のseq。無ければ省略
      "via": {"<乗車ポールstop_id>": ["経由地", ...]}  # 乗車停留所〜行先間に絞った経由地。無ければ省略
      "badge": {"<乗車ポールstop_id>": "種別バッジ"}    # 無ければ省略
      "lateNight": true   # 運賃2倍の深夜バス（route_long_nameに「深夜」を含む便のみ）
    },
    {  # 参考行（都市間高速バス）。seq は乗車ポールの1件のみで、詳細は ref に持つ
      "id": "ref-<idKey>-<YYYYMMDD>-<HHMM>", "op": "<解決済み事業者キー>",
      "route": "ひのくに号", "routeFull": "ひのくに号：…（ラベル全文）", "dest": "行先", "headsign": "行先",
      "origin": 発車秒, "seq": [["<ポールstop_id>", 1, 発車秒]],
      "badge": {"<ポールstop_id>": "種別バッジ"},   # 無い場合あり
      "ref": {"bi": 乗車停留所のindex,
              "stops": [{"n": "停留所名", "t": 秒|null, "b": "pickup"|"dropoff"|null,
                          "pass": true?, "mark": "no_pickup"|"no_dropoff"?,
                          "nextDay": true?, "fare": 円?}, ...]}
    }, ...
  ]
}

あわせて --out と同じディレクトリへ data-version.json（data.json の
運行日・生成時刻・SHA-256。実績蓄積 Worker がデバッグモード用の
12時間前再現記録に data.json の版を紐付け、前運行日分を保持する
ための版確認用）と ranking.json（遅延ランキング用の
全便メタ情報）も書き出す。対象停留所を通らない便も含め、その運行日に
運行する4事業者の全便が対象（参考行は含まない）。daily.yml は site/
ごとデプロイするため、ワークフロー変更なしで一緒に公開される。
{
  "serviceDate": "2026-12-12",
  "generatedAt": 1796... (unix秒),
  "names": ["停留所名", ...],   # s の第2要素が指す辞書
  "pts": [[緯度*100000, 経度*100000], ...],  # s の第5要素が指す
            # 停留所座標の辞書（整数。遅延ランキングの実績異常区間の
            # 座標裏取り用。座標が無い停留所は第5要素が -1）
  "catSig": {  # GTFS収録全便（運行日によらない）の区分署名→区分。
            # 署名は事業者・系統生コード・始発地・始発発車秒・終着地・
            # 終着到着秒を \u001f で連結したもの。区分が記録されて
            # いない旧蓄積分（過去日）を読み出し時に区分付けする用。
            # 同じ署名で区分が食い違う便がある署名は含めない
    "<署名>": "intercity" | "airport" | "city" | "noncity", ...
  },
  "trips": {
    "<op>:<trip_id>": {
      "r": "系統表示名（フィード表記そのまま。スラッシュ併記は解決しない）",
      "o": "始発地名", "ot": 始発発車秒（運行日0:00起点）,
      "d": "行先名（終点停留所名）", "dt": 終着到着秒,
      "of": "営業所名"（産交バス・熊本都市バスのみ。trips.txt の
            jp_office_id を office_jp.txt で解決。運行会社フィルター用。
            他事業者は省略）,
      "bd": 種別バッジ（空港リムジン特快="特快"、ひのくに号の
            "SNS"/"植木IC経由"/"各停"。区間フィルターの経路選択肢用。
            該当便のみ。判定は route_long_name 由来で
            service_badge_gtfs と同判定、特快は AP-1）,
      "vp": [namesのindex, ...]（路線名の経由地表示に載っている
            地点に対応する停留所。省略表記（「子飼」=子飼橋、
            「二里木」=楠団地（二里木経由）の括弧内等）も解決済み。
            区間フィルターの経路表記で最重要の重み付けにする用。
            無ければ省略）,
      "cat": 便の区分（遅延ランキングの区分フィルター用）。
            "intercity"（都市間バス）/ "airport"（空港リムジンバス）/
            "city"（熊本市内を通る一般路線バス）/
            "noncity"（熊本市を通らない一般路線バス）。
            ranking_category() 参照,
      "s": [[stop_sequence, namesのindex, 到着秒, 発車秒, ptsのindex], ...]
           # 停車順。第5要素は停留所座標（pts）の index（無ければ -1）
           # 到着秒は arrival_time（無ければ departure_time）、
           # 発車秒は departure_time（無ければ arrival_time）
    }, ...
  }
}
実績蓄積 Worker（actuals-worker/）が運行日ごとに1回取得し、
GTFS-RT の遅れ（秒）を表示時刻同士の差（分）へ換算したり、
最大遅れの停留所名・定刻や始発／終点情報を補完したりするのに使う。
"""
import argparse
import csv
import datetime
import gzip
import hashlib
import io
import json
import os
import re
import sys
import time
import unicodedata
import urllib.request
import zipfile

OPERATORS = ["sankobus", "dentetsu", "kumabus", "toshibus"]
OPERATOR_INFO = {
    "sankobus": {"name": "産交バス", "short": "産交", "hp": "https://www.kyusanko.co.jp/sankobus"},
    "dentetsu": {"name": "熊本電鉄バス", "short": "電鉄", "hp": "https://www.kumamotodentetsu.co.jp/bus"},
    "kumabus": {"name": "熊本バス", "short": "熊本", "hp": "https://www.kuma-bus.co.jp"},
    "toshibus": {"name": "熊本都市バス", "short": "都市", "hp": "https://www.kumamoto-toshibus.co.jp"},
    # 参考行の事業者（GTFSフィードは無い）
    "nishitetsu": {"name": "西鉄バス", "short": "西鉄"},
    "nagasaki-kenei": {"name": "長崎県営バス", "short": "県営"},
    "kagoshima": {"name": "鹿児島交通", "short": "鹿交"},
    "nangoku": {"name": "南国交通", "short": "南国"},
    "miyakoh": {"name": "宮崎交通", "short": "宮交"},
    "kintetsu": {"name": "近鉄バス", "short": "近鉄"},
    "oitabus": {"name": "大分バス", "short": "大分"},
}
GTFS_URL = "https://km.bus-vision.jp/gtfs/{op}/gtfsFeed"
TARGET_PARENTS = {"100339": "熊本駅前", "100002": "桜町バスターミナル"}
DAYCOLS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
JST = datetime.timezone(datetime.timedelta(hours=9))

# ---------------------------------------------------------------------------
# 参考行（都市間高速バス）の運行会社解決ルール等
# （Museスペース版 server/src/actions.ts の確定仕様を移植）

JP_HOLIDAYS = {
    "2026-01-01", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20",
    "2026-04-29", "2026-05-03", "2026-05-04", "2026-05-05", "2026-05-06",
    "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23",
    "2026-10-12", "2026-11-03", "2026-11-23",
    "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-20",
    "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05",
    "2027-07-19", "2027-08-11", "2027-09-20", "2027-09-23", "2027-10-11",
    "2027-11-03", "2027-11-23",
}
# ひのくに号 年末年始特別ダイヤ（2026-12-29〜2027-01-03）。
# 出典: 産交公式PDF 2026-2027-shogatsu.pdf と時刻・運賃ページの日付別表
# （sankobus.jp/bus/hinokuni/jikoku/）。2026-12-16確認・スペース版と同一。
# 12/29・30・1/2・3は土日祝ダイヤ、12/31・1/1は特別ダイヤ。
# 西鉄便（参考行）は12/31が土日祝と同一（桜町BT38便・熊本駅前6便）、
# 1/1は下記9便（桜町BT発時刻）が欠便で桜町BT29便・熊本駅前5便
# （駅前は21:20桜町BT発に対応する21:09発が欠便）。
# 産交便の欠便（12/31・1/1）はGTFS側が未反映だが、GTFS収録便には
# 触らない（参考行レイヤーのみが対象）。
HINOKUNI_YEAR_END_WEEKEND_DATES = {
    "20261229", "20261230", "20261231", "20270101", "20270102", "20270103",
}
HINOKUNI_20270101_CANCELLED_BT = {
    "06:20", "07:15", "08:50", "10:00", "10:15",
    "11:10", "19:30", "20:30", "21:20",
}
HINOKUNI_20270101_CANCELLED_EK = {"21:09"}
REF_OPERATOR_NAMES = {
    "nishitetsu": "西鉄バス",
    "sankobus": "九州産交バス",
    "nagasaki-kenei": "長崎県営バス",
    "kagoshima": "鹿児島交通",
    "nangoku": "南国交通",
    "miyakoh": "宮崎交通",
    "kintetsu": "近鉄バス",
    "oitabus": "大分バス",
}
SUNRISE_ANCHOR = datetime.date(2026, 12, 8)  # この日は九州産交バス
NANPU_KAKUTEI_BT = "07:50"
EKIMAE_POLE = "100339_7"
EKIMAE_STOP_NAME = "熊本駅前"
EK_HINOKUNI_WEEKDAY_TIMES = ["07:14", "09:59", "10:59", "12:29", "14:19", "20:59", "22:09"]
EK_HINOKUNI_WEEKEND_TIMES = ["13:19", "18:19", "18:59", "19:59", "21:09", "22:09"]
EK_RINDOU_TRIPS = [
    ("07:28", "sankobus", "りんどう号：熊本駅前 → 長崎駅前", "長崎駅前", None),
    ("14:28", "nagasaki-kenei", "りんどう号：熊本駅前 → 長崎駅前", "長崎駅前", None),
    ("17:48", "nagasaki-kenei", "りんどう号：熊本駅前 → 長崎駅前", "長崎駅前", None),
]
EK_KIRISHIMA_TRIPS = [
    ("06:08", "sankobus", "きりしま号：熊本駅前 → 鹿児島本港（高速船ターミナル）", "鹿児島本港（高速船ターミナル）", None),
    ("08:48", "sankobus", "きりしま号：熊本駅前 → 鹿児島本港（高速船ターミナル）", "鹿児島本港（高速船ターミナル）", None),
    ("10:48", "sankobus", "きりしま号：熊本駅前 → 鹿児島本港（高速船ターミナル）", "鹿児島本港（高速船ターミナル）", None),
]
EK_NANPU_TRIPS = [
    ("06:38", "sankobus", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("07:38", "sankobus", "なんぷう号（各停）：熊本駅前 → 宮崎駅", "宮崎駅", "各停"),
    ("09:48", "sankobus", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("12:18", "sankobus", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("14:08", "miyakoh", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("14:58", "miyakoh", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("15:38", "miyakoh", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("17:18", "miyakoh", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
    ("18:28", "miyakoh", "なんぷう号：熊本駅前 → 宮崎駅", "宮崎駅", "ノンストップ"),
]
EK_YAMABIKO_TRIPS = [
    ("13:20", "oitabus", "やまびこ号：熊本駅前 → 大分県庁正門前", "大分県庁正門前", "大野インター経由"),
    ("16:50", "oitabus", "やまびこ号：熊本駅前 → 大分県庁正門前", "大分県庁正門前", "大野インター経由"),
]
# 2026-12-25復便（りんどう号・やまびこ号、九州産交バス運行）。
# 出典: https://www.sankobus.jp/bus/rindo/jikoku/ 、
#       https://www.sankobus.jp/bus/yamabiko/jikoku/
# りんどう号復便（桜町BT11:10発／熊本駅前10:58発）はGTFSに無いため
# 参考行として追加し、復便日以降のみ表示する（reference_data*.json の
# "from": "2026-12-25" と下の駅前追加で制御）。
# やまびこ号復便（熊本駅前10:39発／桜町BT10:50発）はGTFSに土日祝
# サービスのみ存在し、復便前から土日祝に表示されてしまうため、
# 復便日より前はGTFS便を抑制する。復便日以降は毎日運行のため、
# GTFS便が無い日（平日等）だけ参考行で補い、重複表示を避ける。
REVIVAL_DATE = datetime.date(2026, 12, 25)


def parse_hms(s):
    """'HH:MM:SS' (HHは24以上もあり) を秒へ。空なら None。"""
    if not s:
        return None
    h, m, sec = s.split(":")
    return int(h) * 3600 + int(m) * 60 + int(sec)


def hhmm_to_sec(s):
    if not s:
        return None
    h, m = s.split(":")
    return int(h) * 3600 + int(m) * 60


def service_date_now(now=None):
    """生成対象の運行日。運行日境界は04:00。

    日次ビルドは02:40 JST実行（スケジュール遅延の前倒し）のため、
    02:00〜04:00に実行されたら、その日の04:00から始まる運行日分を
    先行生成する。00:00〜02:00は前運行日分（深夜便の運行中）、
    04:00以降（昼間の手動実行含む）は当日分。
    """
    now = now or datetime.datetime.now(JST)
    d = now.date()
    if now.hour < 2:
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
    if code in ("AP-1", "AP-2", "AP-3"):
        return "空港リムジン"
    if code == "SS":
        return "しろめぐりん"
    if code == "産交" and ("西鉄天神" in (long_name or "") or "福岡空港" in (long_name or "")
                          or "西鉄天神" in dest or "福岡空港" in dest):
        return "ひのくに号"
    if code == "なんぷう号（各停）":
        return "なんぷう号"
    if "延岡" in (long_name or "") and ("高千穂" in (long_name or "") or "高森" in (long_name or "")):
        return "たかちほ号"
    if "別府" in (long_name or "") or "由布院" in (long_name or ""):
        return "九州横断バス"
    if (code == "特急" or "特急" in (long_name or "")) and ("大分" in (long_name or "") or "大分" in dest):
        return "やまびこ号"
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


def ranking_route_label(raw_code, long_name, dest_name):
    """遅延ランキング便行の系統表示名（スペース版 displayRouteCode 相当）。

    愛称変換のみを行い、スラッシュ併記は解決せず併記のまま返す
    （ランキングは乗車停留所に紐付かないため）。判定には
    route_long_name 全文を使う。系統別集計用の生コードは別に保持する。
    """
    code = (raw_code or "").strip()
    route = long_name or ""
    head = dest_name or ""
    if code == "AM":
        return "あまくさ号"
    if code == "TM":
        return "たかもり号"
    if code in ("AP-1", "AP-2", "AP-3"):
        return "空港リムジン"
    if code == "SS":
        return "しろめぐりん"
    if code == "産交":
        if "西鉄天神" in route or "福岡空港" in route:
            return "ひのくに号"
        return code
    if code == "なんぷう号（各停）":
        return "なんぷう号"
    if "延岡" in route and ("高千穂" in route or "高森" in route):
        return "たかちほ号"
    if "別府" in route or "由布院" in route:
        return "九州横断バス"
    if (code == "特急" or "特急" in route) and ("大分" in route or "大分" in head):
        return "やまびこ号"
    return code


# ---------------------------------------------------------------------------
# 遅延ランキングの区分（都市間バス／空港リムジンバス／熊本市内を通る
# 一般路線バス／熊本市を通らない一般路線バス。2026-12-19 ユーザー指示）
#
# 都市間・空港は愛称（ranking_route_label）と産交バスの
# jp_parent_route_id（7xx が特急・高速系のグループ）で判定する。
# りんどう号・なんぷう号・きりしま号・サンライズ号は現行GTFSに無く
# 参考行のみ（ランキング対象外）だが、将来GTFSに入った場合に備えて
# 愛称一覧に含める。あまぽ（天草〜阿蘇くまもと空港）と阿蘇山上特急、
# 高千穂〜阿蘇線は一般路線ではないため都市間バスに含める。
# 空港直行便（西部車庫〜空港の直行、AP系統とは別）も空港リムジン。
# 一般路線は停留所座標が熊本市域ポリゴン内にある停留所が1つでも
# あれば「熊本市内を通る」とする。市域は
# kumamoto_city_boundary.json（国土数値情報・行政区域データ由来、
# 簡略化済み）を使う。

INTERCITY_LABELS = {
    "ひのくに号", "やまびこ号", "りんどう号", "なんぷう号",
    "きりしま号", "サンライズ号", "九州横断バス", "あまくさ号",
    "たかもり号", "たかちほ号", "あまぽ",
}
# 産交バス jp_parent_route_id の特急・高速系グループ
# （741 は阿蘇山上特急のグループだが、火の山温泉〜阿蘇山上の
# シャトル便も同じグループに入っているため、741 は系統コードが
# 「特急」の便だけを都市間とする）
INTERCITY_PARENT_IDS = {"701", "704", "705", "720", "722", "723",
                        "750", "751"}
AIRPORT_PARENT_IDS = {"721", "731"}

_city_boundary = None


def city_boundary_polygon():
    global _city_boundary
    if _city_boundary is None:
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "kumamoto_city_boundary.json"),
                  encoding="utf-8") as f:
            _city_boundary = json.load(f)["polygon"]
    return _city_boundary


def point_in_kumamoto_city(lat, lon):
    """停留所座標（度）が熊本市域内か。ポリゴンは [経度*1e5, 緯度*1e5]。"""
    try:
        x = float(lon) * 100000
        y = float(lat) * 100000
    except (TypeError, ValueError):
        return False
    if x == 0 or y == 0:
        return False
    poly = city_boundary_polygon()
    inside = False
    x1, y1 = poly[-1]
    for x2, y2 in poly:
        if (y1 > y) != (y2 > y):
            if x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
                inside = not inside
        x1, y1 = x2, y2
    return inside


def ranking_category(label, raw_code, long_name, parent_route_id,
                     stop_coords=(), has_city_stop=None):
    """便の区分を返す。stop_coords は [(lat, lon), ...]（停車順）。

    has_city_stop が与えられた場合は座標列の代わりにそれで
    市内停留所の有無を判定する（全便分の署名生成用）。"""
    code = (raw_code or "").strip()
    parent = (parent_route_id or "").strip()
    route = long_name or ""
    if (code in ("AP-1", "AP-2", "AP-3") or parent in AIRPORT_PARENT_IDS
            or "空港直行便" in route or "熊本駅直行便" in route):
        return "airport"
    if (label in INTERCITY_LABELS or parent in INTERCITY_PARENT_IDS
            or (parent == "741" and code == "特急")):
        return "intercity"
    if has_city_stop is not None:
        return "city" if has_city_stop else "noncity"
    for lat, lon in stop_coords:
        if point_in_kumamoto_city(lat, lon):
            return "city"
    return "noncity"


# 区分署名の区切り文字。蓄積 Worker 側の rankingCatSignature と揃える。
CAT_SIG_SEP = "\u001f"


def ranking_cat_signature(op, raw_code, origin, origin_time, dest, dest_time):
    """区分が記録されていない旧蓄積分を後から区分付けするための署名。

    便IDは曜日パターンごとに変わる（平日便と土日便で別ID）ため、
    事業者・系統生コード・始発地・始発発車秒・終着地・終着到着秒の
    組で照合する。アーカイブ entry にはこの全項目が残っている。
    """
    return CAT_SIG_SEP.join(
        [op, raw_code or "", origin or "", str(origin_time),
         dest or "", str(dest_time)])


# ---------------------------------------------------------------------------
# 経由地（スペース版 computeViaPoints の移植）

def norm_place_name(s):
    s = re.sub(r"\s+", "", s or "")
    s = re.sub(r"[（(][^）)]*[）)]$", "", s)
    s = unicodedata.normalize("NFKC", s)
    return s.replace("ッ", "ツ").replace("っ", "つ")


def place_matches(point, stop_name):
    p = norm_place_name(point)
    s = norm_place_name(stop_name)
    if not p or not s:
        return False
    return s == p or s.startswith(p) or p.startswith(s) or (len(p) >= 2 and p in s)


def is_anchor_point(point, anchor):
    n = norm_place_name(point)
    if anchor == "sakuramachi":
        return n in ("桜町バスターミナル", "熊本桜町バスターミナル", "桜町BT")
    return n in ("熊本駅前", "熊本駅")


NON_PLACE_POINTS = {"高速道路", "SNS", "各停", "急行", "快速", "直行", "ノンストップ", "深夜"}


def route_points(route_long):
    idx = route_long.find("：")
    summary = route_long[idx + 1:] if 0 < idx <= 14 else route_long
    points = []
    for seg in summary.split("→"):
        for p in re.split(r"[～・]", seg):
            t = p.strip()
            if t and t not in NON_PLACE_POINTS:
                points.append(t)
    return points


def compute_via(route_long, headsign, stop_names_seq, boarding_idx, anchor):
    """乗車停留所〜行先間に絞った経由地（スペース版 computeViaPoints 移植）。
    stop_names_seq: 便の全停留所名（停車順）。boarding_idx: 乗車停留所の位置。"""
    if not stop_names_seq:
        return []
    names = stop_names_seq
    last_idx = len(names) - 1
    points = route_points(route_long)
    matched = []
    cls = []
    for p in points:
        if is_anchor_point(p, anchor):
            matched.append(None)
            cls.append("station")
            continue
        m = [i for i, n in enumerate(names) if n and place_matches(p, n)]
        matched.append(m if m else None)
        if not m:
            cls.append(None)
        elif min(m) > boarding_idx:
            cls.append("after")
        elif max(m) < boarding_idx:
            cls.append("before")
        else:
            cls.append("ambig")
    kept = []
    for i, c in enumerate(cls):
        if c == "after":
            final = "after"
        elif c == "before":
            final = "before"
        elif c in ("station", "ambig"):
            final = "drop"
        else:
            left = None
            for j in range(i - 1, -1, -1):
                if cls[j] is not None:
                    left = cls[j]
                    break
            right = None
            for j in range(i + 1, len(cls)):
                if cls[j] is not None:
                    right = cls[j]
                    break
            if left in ("after", "station") and right in ("after", "station", None):
                final = "after"
            elif right in ("before", "station") and left in ("before", None):
                final = "before"
            else:
                final = "drop"
        if final == "after":
            kept.append(i)
    if kept:
        last_kept = kept[-1]
        lp = points[last_kept]
        dest = re.sub(r"\s*行き$", "", headsign or "").strip()
        nd = norm_place_name(dest)
        npn = norm_place_name(lp)
        m = matched[last_kept]
        drop = False
        if nd and npn and (npn == nd or nd.startswith(npn) or npn.startswith(nd)):
            drop = True
        if m and all(x == last_idx for x in m):
            drop = True
        if is_anchor_point(dest, anchor) and not m:
            drop = True
        if drop:
            kept.pop()
    seen = set()
    out = []
    for i in kept:
        p = points[i]
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


# 路線名の経由地表示に載っている地点を、便の実際の停留所へ解決する
# （区間フィルターの経路表記で最重要の重み付けにする用。2026-12-20
# ユーザー要望）。経由地表示は省略表記が多い（例:「子飼」=
# 子飼橋、「県庁」=熊本県庁前、「楠団地」=楠団地（楡木経由）、
# 「二里木」=楠団地（二里木経由）の括弧内）ため、停留所名の
# 本体・括弧内・全体の各表記と地点表記（括弧内含む）を照合し、
# 一致度を点数化する。地点の並びと停車順の対応付け（DP）で、
# 同名・類似名が複数ある場合も前後の地点との位置関係で選ぶ。
# 停車しない地点（経由地表示だけの地名）は対応付けない。

def _place_variants(s):
    """地名表記の異形一覧 [(正規化文字列, 括弧内か)]。本体・括弧内
    （末尾「経由」は落とす）・括弧を外した全体を返す。"""
    raw = re.sub(r"\s+", "", s or "")
    out = []

    def add(t, paren):
        t = unicodedata.normalize("NFKC", t or "")
        t = (t.replace("ッ", "ツ").replace("っ", "つ")
             .replace("ヶ", "ケ").replace("ヵ", "カ"))
        if t and (t, paren) not in out:
            out.append((t, paren))

    add(re.sub(r"[（(][^）)]*[）)]", "", raw), False)
    for inner in re.findall(r"[（(]([^）)]*)[）)]", raw):
        add(re.sub(r"経由$", "", inner), True)
    add(re.sub(r"[（()）]", "", raw), False)
    return out


_via_point_score_cache = {}


def via_point_match_score(point, stop_name):
    """経由地表示の地点表記と停留所名の一致度（0=不一致）。"""
    key = (point, stop_name)
    cached = _via_point_score_cache.get(key)
    if cached is not None:
        return cached
    best = 0.0
    for p, p_paren in _place_variants(point):
        if len(p) < 2:
            continue
        for s, s_paren in _place_variants(stop_name):
            if len(s) < 2:
                continue
            if p == s:
                score = 100.0
            elif (p + "前") in s or (p + "駅前") in s:
                # 「県庁」=熊本県庁前 のような前後省略
                score = 92.0
            elif s.startswith(p):
                score = 80.0 + 10.0 * len(p) / len(s)
            elif p.startswith(s):
                score = 75.0 + 10.0 * len(s) / len(p)
            elif p in s:
                score = 65.0 + 10.0 * len(p) / len(s)
            elif s in p:
                score = 60.0 + 10.0 * len(s) / len(p)
            else:
                continue
            if p_paren or s_paren:
                score -= 5.0  # 本体一致を括弧内一致より優先
            if score > best:
                best = score
    _via_point_score_cache[key] = best
    return best


_via_stop_indices_cache = {}


def ranking_via_stop_indices(route_long, stop_names_seq):
    """路線名の経由地表示に載っている地点に対応する停留所の
    stop_names_seq 内 index 一覧（停車順・重複なし）。地点と
    停留所を順序を保って対応付け、一致度の合計が最大になる
    組み合わせを選ぶ（地点の読み飛ばし可、停留所の読み飛ばし可）。"""
    key = (route_long or "", tuple(stop_names_seq or ()))
    cached = _via_stop_indices_cache.get(key)
    if cached is not None:
        return list(cached)
    points = route_points(route_long or "")
    names = list(stop_names_seq or [])
    result = []
    if points and names:
        scores = [[via_point_match_score(p, n) for n in names]
                  for p in points]
        # dp[i][j] = points[i:] と names[j:] の最良対応付け
        # (合計点, 対応付けた停留所 index 列)
        dp = [[None] * (len(names) + 1) for _ in range(len(points) + 1)]
        for j in range(len(names) + 1):
            dp[len(points)][j] = (0.0, ())
        for i in range(len(points)):
            dp[i][len(names)] = (0.0, ())
        for i in range(len(points) - 1, -1, -1):
            for j in range(len(names) - 1, -1, -1):
                # 地点を読み飛ばす / 停留所を読み飛ばす
                best = dp[i + 1][j]
                if dp[i][j + 1][0] > best[0]:
                    best = dp[i][j + 1]
                sc = scores[i][j]
                if sc >= 60.0:
                    rest = dp[i + 1][j + 1]
                    cand = (sc + rest[0], (j,) + rest[1])
                    if cand[0] > best[0]:
                        best = cand
                dp[i][j] = best
        seen = set()
        for j in dp[0][0][1]:
            if j not in seen:
                seen.add(j)
                result.append(j)
    _via_stop_indices_cache[key] = tuple(result)
    return result


def is_late_night_route(route_long):
    """運賃2倍の深夜バス判定。GTFSのroute_long_nameに「深夜」を含む路線
    （例:「L6-3：桜町バスターミナル→健軍～深夜→木山」
    「C1-2：深夜バス　桜町バスターミナル→…」「M2-1：◆深夜◆桜町…」）。
    fare_rulesの運賃が通常便の2倍であることを実データで確認済み
    （2026-12-11、産交5・電鉄3・熊本バス1ルート、全区間ほぼ全て比率2.0）。"""
    return "深夜" in (route_long or "")


def service_badge_gtfs(route_long, headsign, stop_names_after, operator_name):
    """GTFS便の種別バッジ（スペース版 serviceBadgeForGtfs 移植）。"""
    idx = route_long.find("：")
    code = route_long[:idx].strip() if 0 < idx <= 14 else ""
    if code == "産交" and ("西鉄天神" in route_long or "福岡空港" in route_long):
        if "各停" in route_long:
            return "各停"
        if "植木" in route_long:
            return "植木IC経由"
        if "SNS" in route_long:
            return "スーパーノンストップ"
        return "植木IC経由" if any(re.sub(r"\s", "", n).startswith("植木") for n in stop_names_after) else "スーパーノンストップ"
    if code == "AM":
        rizola = any("リゾラテラス" in n for n in stop_names_after)
        misumi = any(n == "三角産交" for n in stop_names_after)
        if rizola and misumi:
            return "三角産交・リゾラテラス経由"
        if rizola:
            return "リゾラテラス経由"
        return None
    if (code == "特急" or "特急" in route_long) and ("大分" in route_long or "大分" in (headsign or "")):
        if "大分バス" not in (operator_name or ""):
            return None
        return "大野インター経由" if any(n == "大野インター" for n in stop_names_after) else None
    return None


def service_badge_reference(id_key, bt, stop_names):
    """参考行の種別バッジ（スペース版 serviceBadgeForReference 移植）。"""
    if id_key == "nishitetsu-hinokuni":
        return "植木IC経由" if any(n == "植木IC" for n in stop_names) else "スーパーノンストップ"
    if id_key == "nanpu":
        return "各停" if bt == NANPU_KAKUTEI_BT else "ノンストップ"
    if id_key == "oita-yamabiko":
        return "大野インター経由" if any(n == "大野インター" for n in stop_names) else None
    return None


def ref_short_route(label, badge=None):
    """参考行の系統チップ用短縮名（全文ラベルの「：」より前の部分）。
    バッジと同文の末尾注記（例: 「なんぷう号（各停）」＋バッジ「各停」）は
    二重表示になるため取り除く。"""
    head = label.split("：", 1)[0].strip()
    if badge:
        suffix = f"（{badge}）"
        if head.endswith(suffix):
            head = head[: -len(suffix)].strip()
    return head


def sunrise_operator(target):
    offset = (target - SUNRISE_ANCHOR).days
    return "sankobus" if offset % 2 == 0 else "kintetsu"


def kirishima_operator(target, bt):
    odd_month = target.month % 2 == 1
    kagoshima = odd_month if bt == "14:30" else not odd_month
    return "kagoshima" if kagoshima else "nangoku"


def is_weekend_pattern(target):
    return target.weekday() >= 5 or target.isoformat() in JP_HOLIDAYS


def kumagaku_service_type(target, data=None):
    """熊学ライナーの運行区分。"normal" / "special" / None（運休）。

    2026年度（令和8年度）の公式PDF（熊本学園大学 R8.8.31更新版を正とする。
    熊本都市バス R8.3.9更新版とは9月のみ異なり、都市バス版は9/1〜23運休、
    学園大版は9/1〜4特別ダイヤ・9/5〜23運休・9/24より通常運行）に基づく。
    基本は土日祝運休。特別ダイヤ期間と★印の日は土日祝でも運行する
    （2026-08-01土曜・2027-01-30土曜の特別ダイヤ。2026-08-02日曜は
    特別ダイヤ期間に含まれず運休。★2026-04-29・10-12・11-23の通常運行）。
    2026年度の期間外は運休（None）。"""
    if data is None:
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "kumagaku_liner.json"), encoding="utf-8") as f:
            data = json.load(f)
    if not (datetime.date.fromisoformat(data["validFrom"]) <= target
            <= datetime.date.fromisoformat(data["validTo"])):
        return None
    cal = data["calendar"]

    def in_ranges(ranges):
        return any(datetime.date.fromisoformat(a) <= target
                   <= datetime.date.fromisoformat(b) for a, b in ranges)

    if in_ranges(cal["specialRanges"]):
        return "special"
    if in_ranges(cal["noServiceRanges"]):
        return None
    if target.isoformat() in cal["starNormalDates"]:
        return "normal"
    if is_weekend_pattern(target):
        return None
    return "normal"


def build_kumagaku_trips(target):
    """熊学ライナー（熊本駅前6番のりば発→熊本学園大学構内行き）の
    時刻表読み取り便を生成する。復路（熊本学園大学構内発→水道町
    （降車のみ）経由→熊本駅前行き）は熊本駅前では到着便のため
    発車案内には出さず、時刻は kumagaku_liner.json に保持のみ。
    到着時刻は公式PDFに無いため推測で作らない（終点は時刻なし）。"""
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "kumagaku_liner.json"), encoding="utf-8") as f:
        data = json.load(f)
    service = kumagaku_service_type(target, data)
    if service is None:
        return []
    ymd = target.strftime("%Y%m%d")
    out = data["outbound"]
    trips = []
    for t in out[service]:
        sec = hhmm_to_sec(t)
        trips.append({
            "id": f"ref-kumagaku-liner-{ymd}-{t.replace(':', '')}",
            "op": data["operator"],
            "route": data["name"],
            "routeFull": f"{data['name']}（{data['routeCode']}）：{out['from']} → {out['to']}",
            "dest": out["to"],
            "headsign": out["to"],
            "origin": sec,
            "seq": [[out["fromStopId"], 1, sec]],
            "ref": {"bi": 0, "stops": [
                {"n": out["from"], "t": sec, "b": "pickup"},
                {"n": out["to"], "t": None, "b": "dropoff",
                 "fare": data["fareAdult"]},
            ]},
        })
    return trips


def build_reference_trips(target, yamabiko_gtfs_present=False):
    """当日の参考行（trips形式）を生成する。(trips, caution) を返す。

    yamabiko_gtfs_present: やまびこ号復便（熊本駅前10:39発）のGTFS便が
    当日運行するか。復便日以降でGTFS便が無い日だけ参考行で補う。"""
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "reference_data.json"), encoding="utf-8") as f:
        refdata = json.load(f)
    with open(os.path.join(here, "reference_data_ekimae.json"), encoding="utf-8") as f:
        refdata.update(json.load(f))
    ymd = target.strftime("%Y%m%d")
    weekend = is_weekend_pattern(target)
    # ひのくに号参考行だけ、年末年始は土日祝パターンを強制する
    # （12/29・30・31は平日だが土日祝／特別ダイヤのため）。
    hinokuni_weekend = weekend or ymd in HINOKUNI_YEAR_END_WEEKEND_DATES
    caution = None
    trips = []

    def ref_stop_list_bt(route, trip):
        fares = route.get("fares") or {}
        stops = []
        bi = None
        for i, s in enumerate(trip["stops"]):
            o = {"n": s["n"], "t": hhmm_to_sec(s.get("t")), "b": s.get("b")}
            stops.append(o)
            if bi is None and s.get("t") == trip["bt"]:
                bi = i
        if bi is None:
            bi = 0
        for i, o in enumerate(stops):
            if i > bi and o["n"] in fares:
                o["fare"] = fares[o["n"]]
        return stops, bi

    # --- 桜町BT版 ---
    for route in refdata["routes"]:
        id_key = route["idKey"]
        for trip in route["trips"]:
            pat = trip.get("pattern", "daily")
            pat_weekend = hinokuni_weekend if id_key == "nishitetsu-hinokuni" else weekend
            if pat == "weekday" and pat_weekend:
                continue
            if pat == "weekend" and not pat_weekend:
                continue
            if (id_key == "nishitetsu-hinokuni" and ymd == "20270101"
                    and trip["bt"] in HINOKUNI_20270101_CANCELLED_BT):
                continue
            if trip.get("from") and target < datetime.date.fromisoformat(trip["from"]):
                continue
            if trip.get("fallback") == "yamabiko-revival" and (
                    target < REVIVAL_DATE or yamabiko_gtfs_present):
                continue
            op = trip["op"]
            if op == "sunrise":
                op = sunrise_operator(target)
            elif op == "kagoshima-nangoku":
                op = kirishima_operator(target, trip["bt"])
            label = route["routeLabel"]
            if id_key == "nanpu" and trip["bt"] == NANPU_KAKUTEI_BT:
                label = "なんぷう号（各停）：熊本桜町バスターミナル → 宮崎駅"
            stops, bi = ref_stop_list_bt(route, trip)
            badge = service_badge_reference(id_key, trip["bt"], [s["n"] for s in trip["stops"]])
            tobj = {
                "id": f"ref-{id_key}-{ymd}-{trip['bt'].replace(':', '')}",
                "op": op,
                "route": ref_short_route(label, badge),
                "routeFull": label,
                "dest": route["headsign"],
                "headsign": route["headsign"],
                "origin": hhmm_to_sec(trip["bt"]),
                "seq": [[route["stopId"], 1, hhmm_to_sec(trip["bt"])]],
                "ref": {"bi": bi, "stops": stops},
            }
            if badge:
                tobj["badge"] = {route["stopId"]: badge}
            trips.append(tobj)

    # --- 熊本駅前版 ---
    ek_stops = refdata["ekimaeStops"]
    ek_fares = refdata["ekimaeFares"]

    def ref_stop_list_ek(id_key, time_str, hinokuni_list_key=None):
        if id_key == "nishitetsu-hinokuni":
            lists = ek_stops[hinokuni_list_key]
        else:
            lists = ek_stops[{"rindou": "rindou", "kirishima": "kirishima", "nanpu": "nanpu",
                              "sunrise": "sunrise", "oita-yamabiko": "yamabikoOita",
                              "sanko-yamabiko": "yamabikoSanko"}[id_key]]
        for lst in lists:
            for i, s in enumerate(lst):
                if s["name"] == EKIMAE_STOP_NAME and s.get("time") == time_str:
                    fares = ek_fares.get(id_key) or (
                        ek_fares.get("oita-yamabiko") if id_key == "sanko-yamabiko" else None) or {}
                    stops = []
                    for j, x in enumerate(lst):
                        o = {"n": x["name"], "t": hhmm_to_sec(x.get("time")), "b": None}
                        if x.get("pass"):
                            o["pass"] = True
                        if x.get("mark"):
                            o["mark"] = x["mark"]
                        if x.get("nextDay"):
                            o["nextDay"] = True
                        if (j > i and not x.get("pass") and x.get("mark") != "no_dropoff"
                                and x["name"] in fares):
                            o["fare"] = fares[x["name"]]
                        stops.append(o)
                    return stops, i
        return None, None

    def add_ek(time_str, op, label, headsign, id_key, badge, hinokuni_list_key=None):
        stops, bi = ref_stop_list_ek(id_key, time_str, hinokuni_list_key)
        if stops is None:
            print(f"[warn] ekimae ref stops not found: {id_key} {time_str}", file=sys.stderr)
            return
        tobj = {
            "id": f"ref-{id_key}-{ymd}-{time_str.replace(':', '')}",
            "op": op,
            "route": ref_short_route(label, badge),
            "routeFull": label,
            "dest": headsign,
            "headsign": headsign,
            "origin": hhmm_to_sec(time_str),
            "seq": [[EKIMAE_POLE, 1, hhmm_to_sec(time_str)]],
            "ref": {"bi": bi, "stops": stops},
        }
        if badge:
            tobj["badge"] = {EKIMAE_POLE: badge}
        trips.append(tobj)

    times = EK_HINOKUNI_WEEKEND_TIMES if hinokuni_weekend else EK_HINOKUNI_WEEKDAY_TIMES
    list_key = "hinokuniWeekend" if hinokuni_weekend else "hinokuniWeekday"
    for t in times:
        if ymd == "20270101" and t in HINOKUNI_20270101_CANCELLED_EK:
            continue
        add_ek(t, "nishitetsu", "ひのくに号：熊本駅前 → 西鉄天神高速バスターミナル",
               "西鉄天神高速バスターミナル", "nishitetsu-hinokuni", None, list_key)
    for t, op, label, headsign, badge in EK_RINDOU_TRIPS:
        add_ek(t, op, label, headsign, "rindou", badge)
    if target >= REVIVAL_DATE:
        # りんどう号復便（2026-12-25〜、九州産交バス運行）
        add_ek("10:58", "sankobus", "りんどう号：熊本駅前 → 長崎駅前",
               "長崎駅前", "rindou", None)
        if not yamabiko_gtfs_present:
            # やまびこ号復便はGTFS便が無い日だけ参考行で補う
            add_ek("10:39", "sankobus", "やまびこ号：熊本駅前 → 大分県庁正門前",
                   "大分県庁正門前", "sanko-yamabiko", None)
    for t, op, label, headsign, badge in EK_KIRISHIMA_TRIPS:
        add_ek(t, op, label, headsign, "kirishima", badge)
    for t, op, label, headsign, badge in EK_NANPU_TRIPS:
        add_ek(t, op, label, headsign, "nanpu", badge)
    for t, op, label, headsign, badge in EK_YAMABIKO_TRIPS:
        add_ek(t, op, label, headsign, "oita-yamabiko", badge)
    add_ek("20:45", sunrise_operator(target), "サンライズ号：熊本駅前 → 京都駅八条口",
           "京都駅八条口", "sunrise", None)

    # --- 熊学ライナー（熊本都市バス、熊本駅前6番のりば発のみ） ---
    trips.extend(build_kumagaku_trips(target))
    return trips, caution


def extract_fares(files, anchor_stop_ids, serving_route_ids):
    """fare_attributes/fare_rules から (route_id, 乗車停留所) -> {降車停留所: 価格} を抽出。
    origin が対象ターミナルのポールで、route がターミナルに停まる便を持つものだけ。
    同一三つ組に異なる価格がある場合はその三つ組を破棄する（推測で選ばない）。"""
    price_by_fare = {}
    for r in rows(files, "fare_attributes.txt"):
        try:
            price = int(float(r["price"]))
        except Exception:
            continue
        if r.get("fare_id"):
            price_by_fare[r["fare_id"]] = price
    if not price_by_fare:
        return {}
    acc = {}
    conflicts = set()
    for r in rows(files, "fare_rules.txt"):
        origin = r.get("origin_id") or ""
        if origin not in anchor_stop_ids:
            continue
        route_id = r.get("route_id") or ""
        if route_id not in serving_route_ids:
            continue
        dest = r.get("destination_id") or ""
        price = price_by_fare.get(r.get("fare_id") or "")
        if not dest or price is None:
            continue
        key = f"{route_id}|{origin}"
        cur = acc.get(key, {}).get(dest)
        if cur is not None and cur != price:
            conflicts.add((key, dest))
            continue
        acc.setdefault(key, {})[dest] = price
    for key, dest in conflicts:
        if key in acc:
            acc[key].pop(dest, None)
    return {k: v for k, v in acc.items() if v}


def loop_day_type(days):
    """serviceの曜日フラグ（月..日）から時刻表の曜日区分。分類不能はNone。
    祝日はfeed側で日曜パターンserviceへ寄せられるため、便自身の
    serviceパターンが正しいキーになる（スペース版 loopDayTypeOf）。"""
    if days == [True, True, True, True, True, False, False]:
        return "weekday"
    if days == [False, False, False, False, False, True, False]:
        return "saturday"
    if days == [False, False, False, False, False, False, True]:
        return "sunday"
    return None


def compute_loop_pairs(loop_trips, service_days, target_date=None):
    """環状線連続運行の時刻表ペアを事前計算する（スペース版
    computeLoopTimetablePairs / loopTimetableVerdict の移植）。
    loop_trips: 当日運行の都市バスO系統便 [{id, raw, seq, service_id}]
    戻り値: (pairs {次便id: 前便id}, terminates [止便id])。
    判定停留所は便自身の停車順序の終点1つ前、照合時刻はその停留所の
    定刻発車。止=熊本駅止め確定、無印=到着順に同一系統の直近の
    熊本駅前発車（到着時刻以降60分以内、同分折り返し含む）へペア。
    直近発車が原則なのは公式HTML時刻表の便詳細240件（北岡神社前・
    本山営業所・二本木口、平日/土曜/日曜+年末特別）と車両番号実績
    （2026-12-15〜20）で確認済みで、0分・1分折り返しも実在する
    （日曜O1-0 06:51着→06:51発等）。例外は平日の運用2件だけ
    （workingPairOverrides: O1-0 16:44着→16:59発で16:45発は始発、
    O2-0 17:24着→17:45発で17:30発は始発）。時刻表に一致しない便は
    判定なしで、ブラウザ側の観測判定に残る。日付別データ
    （entry["dates"]、年末年始特別ダイヤ等）がある運行日は、
    serviceの曜日区分より日付別データを優先し、例外指定は適用しない。"""
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "loop_timetable.json"), encoding="utf-8") as f:
        table_data = json.load(f)
    table = table_data["entries"]
    overrides = table_data.get("workingPairOverrides") or []
    by_key = {(e["routeCode"], e["preStopId"]): e for e in table}

    def verdict(t):
        """(判定, 例外指定の発車時刻 or None) を返す。"""
        seq = t["seq"]
        if len(seq) < 2 or seq[-1][0].split("_")[0] != "100339":
            return None, None
        prev = seq[-2]
        entry = by_key.get((t["raw"], prev[0]))
        if entry is None:
            return None, None
        day = None
        is_special = False
        if target_date is not None:
            day = (entry.get("dates") or {}).get(target_date.isoformat())
            is_special = day is not None
        day_type = loop_day_type(service_days.get(t["service_id"]) or [])
        if day is None:
            if day_type is None:
                return None, None
            day = entry["days"].get(day_type)
        if day is None or prev[2] is None:
            return None, None
        tm = f"{prev[2] // 3600:02d}:{(prev[2] % 3600) // 60:02d}"
        if tm in day["tome"]:
            return "tome", None
        if tm in day["all"]:
            override = None
            if not is_special:
                for o in overrides:
                    if (o["routeCode"] == t["raw"] and o["dayType"] == day_type
                            and o["preStopTime"] == tm):
                        override = o["departureTime"]
                        break
            return "continues", override
        return None, None

    arrivals = []
    departures = []
    terminates = []
    for t in loop_trips:
        seq = t["seq"]
        if not seq:
            continue
        if seq[0][0].split("_")[0] == "100339" and seq[0][2] is not None:
            departures.append((seq[0][2], t))
        if seq[-1][0].split("_")[0] == "100339":
            v, override = verdict(t)
            if v == "tome":
                terminates.append(t["id"])
            elif v == "continues":
                arr = seq[-1][2]
                if t.get("arr") and str(seq[-1][1]) in t["arr"]:
                    arr = t["arr"][str(seq[-1][1])]
                if arr is not None:
                    arrivals.append((arr, t, override))
    arrivals.sort(key=lambda x: x[0])
    departures.sort(key=lambda x: x[0])
    pairs = {}
    claimed = set()
    for arr_sec, prev_t, override in arrivals:
        candidates = [
            (dep_sec, next_t) for dep_sec, next_t in departures
            if next_t["raw"] == prev_t["raw"]
            and next_t["id"] not in claimed
            and 0 <= dep_sec - arr_sec <= 3600
        ]
        chosen = None
        if override:
            for dep_sec, next_t in candidates:
                if f"{dep_sec // 3600:02d}:{(dep_sec % 3600) // 60:02d}" == override:
                    chosen = (dep_sec, next_t)
                    break
        if chosen is None and candidates:
            chosen = candidates[0]
        if chosen is not None:
            claimed.add(chosen[1]["id"])
            pairs[chosen[1]["id"]] = prev_t["id"]
    return pairs, sorted(terminates)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="運行日 YYYY-MM-DD（省略時はJSTで自動。02:00以降は当日分）")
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
    stop_coords_used = {}
    platforms = {p: set() for p in TARGET_PARENTS}
    all_fares = {}
    stats = {}
    # 遅延ランキング用メタ（ranking.json）: 対象停留所を通らない便も含む全便
    ranking_names = []
    ranking_name_index = {}
    ranking_trips = {}
    # 区分署名（GTFS収録全便分。過去日の旧蓄積分の区分付け用）
    ranking_cat_sig = {}
    ranking_cat_sig_ambiguous = set()
    # 停留所座標の辞書（遅延ランキングの実績異常区間の座標裏取り用）。
    # 同名でも乗り場ごとに座標が違うため、名前辞書とは別に
    # [緯度*100000, 経度*100000] の整数ペアで辞書化する
    ranking_pts = []
    ranking_pt_index = {}

    def ranking_name_idx(name):
        idx = ranking_name_index.get(name)
        if idx is None:
            idx = len(ranking_names)
            ranking_name_index[name] = idx
            ranking_names.append(name)
        return idx

    def ranking_pt_idx(lat, lon):
        try:
            key = (round(float(lat) * 100000), round(float(lon) * 100000))
        except (TypeError, ValueError):
            return -1
        if key == (0, 0):
            return -1
        idx = ranking_pt_index.get(key)
        if idx is None:
            idx = len(ranking_pts)
            ranking_pt_index[key] = idx
            ranking_pts.append([key[0], key[1]])
        return idx
    yamabiko_gtfs_present = False  # やまびこ号復便GTFS便（駅前10:39発）の当日有無
    loop_trips = []       # 都市バスO系統便（連続運行ペア事前計算用）
    toshi_service_days = {}  # service_id -> 曜日フラグ[月..日]

    for op in OPERATORS:
        files = open_feed(op, args.feeds_dir, args.download)
        # --- 運行日判定（calendar + calendar_dates） ---
        active = set()
        if op == "toshibus":
            for r in rows(files, "calendar.txt"):
                toshi_service_days[r["service_id"]] = [r.get(c) == "1" for c in DAYCOLS]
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
        # --- 停留所名・座標 ---
        stops = {}
        stop_coords = {}
        for r in rows(files, "stops.txt"):
            stops[r["stop_id"]] = r.get("stop_name", "")
            stop_coords[r["stop_id"]] = (r.get("stop_lat"), r.get("stop_lon"))
        # --- 営業所（GTFS-JP: trips.jp_office_id + office_jp.txt）。
        # 運行会社フィルターで営業所でも絞り込めるのは産交バスと
        # 熊本都市バス（電鉄・熊本バスは営業所が1件のみのため省略） ---
        office_names = {}
        if op in ("sankobus", "toshibus"):
            for r in rows(files, "office_jp.txt"):
                office_names[r.get("office_id", "")] = r.get("office_name", "")
        # --- 路線（系統コードは route_long_name の接頭辞） ---
        route_code = {}
        route_long = {}
        route_parent = {}
        for r in rows(files, "routes.txt"):
            ln = r.get("route_long_name", "") or ""
            code = ln.split("：")[0].split(":")[0].strip() if ln else (r.get("route_short_name", "") or "")
            route_code[r["route_id"]] = code
            route_long[r["route_id"]] = ln
            route_parent[r["route_id"]] = r.get("jp_parent_route_id", "") or ""
        # --- 便 ---
        trips = {}
        trips_all = {}
        for r in rows(files, "trips.txt"):
            trips_all[r["trip_id"]] = r
            if r["service_id"] in active:
                trips[r["trip_id"]] = r
        # 停留所ごとの市域内判定（全便分の署名生成で繰り返し使う）
        stop_in_city = {
            sid: point_in_kumamoto_city(lat, lon)
            for sid, (lat, lon) in stop_coords.items()}
        # --- 停車順序 ---
        # あわせて全便（運行日によらない）の始発・終着と市内停留所の
        # 有無を集め、区分署名を作る。便IDは曜日パターンごとに変わる
        # ため、過去日の旧蓄積分は署名で照合する（2026-12-19）。
        seq = {}
        cat_info = {}  # trip_id -> [最小seq行, 最大seq行, 市内停留所あり]
        for r in rows(files, "stop_times.txt"):
            tid = r["trip_id"]
            if tid in trips_all:
                sq = int(r["stop_sequence"])
                info = cat_info.get(tid)
                if info is None:
                    info = cat_info[tid] = [r, r, False]
                if sq < int(info[0]["stop_sequence"]):
                    info[0] = r
                if sq > int(info[1]["stop_sequence"]):
                    info[1] = r
                if not info[2] and stop_in_city.get(r["stop_id"]):
                    info[2] = True
            t = trips.get(tid)
            if t is None:
                continue
            seq.setdefault(tid, []).append(r)
        for tid, trow in trips_all.items():
            info = cat_info.get(tid)
            if info is None:
                continue
            first, last, has_city = info
            f_arr = parse_hms(first.get("arrival_time"))
            f_dep = parse_hms(first.get("departure_time"))
            l_arr = parse_hms(last.get("arrival_time"))
            l_dep = parse_hms(last.get("departure_time"))
            origin = stops.get(first["stop_id"], "")
            dest = (stops.get(last["stop_id"], "")
                    or trow.get("trip_headsign", ""))
            label = ranking_route_label(
                route_code.get(trow["route_id"], ""),
                route_long.get(trow["route_id"], ""), dest)
            cat = ranking_category(
                label, route_code.get(trow["route_id"], ""),
                route_long.get(trow["route_id"], ""),
                route_parent.get(trow["route_id"], ""),
                has_city_stop=has_city)
            sig = ranking_cat_signature(
                op, route_code.get(trow["route_id"], ""), origin,
                f_dep if f_dep is not None else f_arr, dest,
                l_arr if l_arr is not None else l_dep)
            if sig in ranking_cat_sig_ambiguous:
                continue
            prev = ranking_cat_sig.get(sig)
            if prev is not None and prev != cat:
                # 同じ署名で区分が食い違う場合は誤分類を避けて外す
                del ranking_cat_sig[sig]
                ranking_cat_sig_ambiguous.add(sig)
            else:
                ranking_cat_sig[sig] = cat
        kept = 0
        dep_count = {p: 0 for p in TARGET_PARENTS}
        kept_route_ids = set()
        anchor_stop_ids = set()
        parsed = []  # (trip_obj, entries, trow) — via/badge/運賃は後段で付ける
        for tid, trow in trips.items():
            entries = seq.get(tid)
            if not entries:
                continue
            entries.sort(key=lambda r: int(r["stop_sequence"]))
            # やまびこ号復便（熊本駅前10:39発→大分県庁正門前）は
            # 2026-12-25復便だがGTFSには土日祝サービスのみ先行存在する。
            # 復便日より前は表示・ランキングとも抑制し、復便日以降は
            # GTFS便の有無を記録して参考行の重複を避ける。
            if (op == "sankobus"
                    and route_long.get(trow["route_id"], "").startswith("特急")
                    and "大分" in route_long.get(trow["route_id"], "")
                    and trow.get("trip_headsign") == "大分県庁正門前"
                    and entries[0]["stop_id"] == EKIMAE_POLE
                    and parse_hms(entries[0].get("departure_time")) == hhmm_to_sec("10:39")):
                if target < REVIVAL_DATE:
                    continue
                yamabiko_gtfs_present = True
            # --- ランキング用メタ（全便。対象停留所の有無で絞らない） ---
            # 系統表示名 r は愛称変換済み（ひのくに号・空港リムジン等。
            # スラッシュ併記は解決せず併記のまま）、系統別集計用の生コード
            # rr はフィード表記そのまま（スペース版と同方式）。
            r_stops = []
            r_no_pickup = []  # 降車専用（pickup_type=1）の seq。最大遅れ・
            # 最大増加の代表実績を到着にする判定用（ranking.json の np）
            for r in entries:
                if r.get("pickup_type") == "1":
                    r_no_pickup.append(int(r["stop_sequence"]))
                arr = parse_hms(r.get("arrival_time"))
                dep = parse_hms(r.get("departure_time"))
                lat, lon = stop_coords.get(r["stop_id"], (None, None))
                r_stops.append([
                    int(r["stop_sequence"]),
                    ranking_name_idx(stops.get(r["stop_id"], "")),
                    arr if arr is not None else dep,
                    dep if dep is not None else arr,
                    ranking_pt_idx(lat, lon),
                ])
            ranking_dest = stops.get(entries[-1]["stop_id"], "") or trow.get("trip_headsign", "")
            ranking_label = ranking_route_label(
                route_code.get(trow["route_id"], ""),
                route_long.get(trow["route_id"], ""), ranking_dest)
            # 種別バッジ（区間フィルターの経路選択肢用）: 空港
            # リムジン特快は AP-1、ひのくに号は SNS／植木IC経由／
            # 各停（発車標の種別バッジと同判定。スーパーノン
            # ストップは短縮形 SNS で持つ）
            ranking_badge = None
            if route_code.get(trow["route_id"], "") == "AP-1":
                ranking_badge = "特快"
            elif ranking_label == "ひのくに号":
                b = service_badge_gtfs(
                    route_long.get(trow["route_id"], ""),
                    trow.get("trip_headsign", ""),
                    [stops.get(r["stop_id"], "") for r in entries],
                    OPERATOR_INFO[op]["name"])
                ranking_badge = "SNS" if b == "スーパーノンストップ" else b
            # 路線名の経由地表示に載っている停留所（省略表記も解決。
            # 区間フィルターの経路表記の最重要の重み付け用）
            ranking_vp = [r_stops[j][1] for j in ranking_via_stop_indices(
                route_long.get(trow["route_id"], ""),
                [stops.get(r["stop_id"], "") for r in entries])]
            ranking_trips[f"{op}:{tid}"] = {
                "r": ranking_label,
                "rr": route_code.get(trow["route_id"], ""),
                **({"bd": ranking_badge} if ranking_badge else {}),
                **({"vp": ranking_vp} if ranking_vp else {}),
                "cat": ranking_category(
                    ranking_label, route_code.get(trow["route_id"], ""),
                    route_long.get(trow["route_id"], ""),
                    route_parent.get(trow["route_id"], ""),
                    [stop_coords.get(r["stop_id"], (None, None))
                     for r in entries]),
                "o": stops.get(entries[0]["stop_id"], ""),
                "ot": r_stops[0][3],
                "d": stops.get(entries[-1]["stop_id"], "") or trow.get("trip_headsign", ""),
                "dt": r_stops[-1][2],
                "s": r_stops,
                **({"np": r_no_pickup} if r_no_pickup else {}),
                **({"of": office_names[trow["jp_office_id"]]}
                   if office_names.get(trow.get("jp_office_id", "")) else {}),
            }
            parents_hit = {r["stop_id"].split("_")[0] for r in entries}
            hit = parents_hit & set(TARGET_PARENTS)
            if not hit:
                continue
            built = []
            arr_diff = {}
            no_pickup = []
            no_dropoff = []
            for ei, r in enumerate(entries):
                sid = r["stop_id"]
                stop_names[sid] = stops.get(sid, stop_names.get(sid, ""))
                # 便詳細の現在位置（停車中／走行中）判定用に、登場する
                # 停留所の座標だけを data.json へ同梱する
                lat, lon = stop_coords.get(sid, (None, None))
                try:
                    key = (round(float(lat) * 100000),
                           round(float(lon) * 100000))
                except (TypeError, ValueError):
                    key = (0, 0)
                if key != (0, 0):
                    stop_coords_used[sid] = [key[0], key[1]]
                sq = int(r["stop_sequence"])
                arr = parse_hms(r.get("arrival_time"))
                dep = parse_hms(r.get("departure_time"))
                built.append([sid, sq, dep if dep is not None else arr])
                if arr is not None and dep is not None and arr != dep:
                    arr_diff[str(sq)] = arr
                if r.get("pickup_type") == "1":
                    no_pickup.append(sq)
                if r.get("drop_off_type") == "1":
                    no_dropoff.append(sq)
                parent = sid.split("_")[0]
                if parent in TARGET_PARENTS:
                    anchor_stop_ids.add(sid)
                    # のりば一覧は乗車可能な発車便のあるのりばのみ
                    # （最終停車・乗車不可のみの降車専用のりばは載せない）
                    pc = sid.rsplit("_", 1)[-1]
                    if (pc.isdigit() and ei < len(entries) - 1
                            and r.get("pickup_type") != "1"):
                        platforms[parent].add(pc)
            dest_name = stops.get(entries[-1]["stop_id"], "") or trow.get("trip_headsign", "")
            raw = route_code.get(trow["route_id"], "")
            # スラッシュ解決は便単位では乗車停留所ごとに変わりうるが、
            # 外部版では代表として「最初に停まる対象停留所」で確定させる。
            first_parent = next((e[0].split("_")[0] for e in built if e[0].split("_")[0] in TARGET_PARENTS), "100339")
            trip_obj = {
                "id": f"{op}:{tid}",
                "op": op,
                "rid": trow["route_id"],
                "route": display_route(raw, route_long.get(trow["route_id"], ""), dest_name, first_parent),
                "raw": raw,
                "dest": dest_name,
                "headsign": trow.get("trip_headsign", ""),
                "origin": built[0][2],
                "seq": built,
            }
            if is_late_night_route(route_long.get(trow["route_id"], "")):
                trip_obj["lateNight"] = True
            if arr_diff:
                trip_obj["arr"] = arr_diff
            if no_pickup:
                trip_obj["np"] = no_pickup
            if no_dropoff:
                trip_obj["nd"] = no_dropoff
            parsed.append((trip_obj, entries, trow))
            if op == "toshibus" and re.fullmatch(r"O\d-0", raw or ""):
                loop_trips.append({
                    "id": trip_obj["id"], "raw": raw, "seq": built,
                    "arr": arr_diff, "service_id": trow["service_id"],
                })
            kept_route_ids.add(trow["route_id"])
            kept += 1
            # 発車本数（対象停留所での乗車可能な停車回数。最終停車は到着のみなので除く）
            for i, e in enumerate(built):
                parent = e[0].split("_")[0]
                if parent in TARGET_PARENTS and i < len(built) - 1 and e[1] not in no_pickup:
                    dep_count[parent] += 1
        # --- 経由地・種別バッジ（乗車ポールごと） ---
        op_name = OPERATOR_INFO[op]["name"]
        for trip_obj, entries, trow in parsed:
            long_name = route_long.get(trow["route_id"], "")
            headsign = trow.get("trip_headsign", "")
            names_seq = [stops.get(r["stop_id"], "") for r in entries]
            via = {}
            badge = {}
            for i, r in enumerate(entries):
                sid = r["stop_id"]
                parent = sid.split("_")[0]
                if parent not in TARGET_PARENTS:
                    continue
                if i >= len(entries) - 1 or r.get("pickup_type") == "1":
                    continue
                anchor = "sakuramachi" if parent == "100002" else "ekimae"
                v = compute_via(long_name, headsign, names_seq, i, anchor)
                if v:
                    via[sid] = v
                b = service_badge_gtfs(long_name, headsign, names_seq[i + 1:], op_name)
                if b:
                    badge[sid] = b
            if via:
                trip_obj["via"] = via
            if badge:
                trip_obj["badge"] = badge
            all_trips.append(trip_obj)
        # --- 運賃（対象便分のみ） ---
        fares = extract_fares(files, anchor_stop_ids, kept_route_ids)
        for key, destmap in fares.items():
            all_fares[f"{op}:{key}"] = destmap
        stats[op] = {"trips": kept, "departures": dep_count, "fareKeys": len(fares)}
        print(f"{op}: trips={kept} departures={dep_count} fareKeys={len(fares)}", file=sys.stderr)

    # --- 環状線連続運行ペア（時刻表「止」マーク判定） ---
    loop_pairs, loop_terminates = compute_loop_pairs(loop_trips, toshi_service_days, target)
    stats["loop"] = {"pairs": len(loop_pairs), "terminates": len(loop_terminates),
                     "candidates": len(loop_trips)}
    print(f"loop: pairs={len(loop_pairs)} terminates={len(loop_terminates)} "
          f"candidates={len(loop_trips)}", file=sys.stderr)

    # --- 参考行（都市間高速バス・熊学ライナー） ---
    ref_trips, caution = build_reference_trips(target, yamabiko_gtfs_present)
    all_trips.extend(ref_trips)
    # 参考行のみで使われる乗車可能なのりばが一覧から消えないようにする
    for t in ref_trips:
        for e in t["seq"]:
            parent = e[0].split("_")[0]
            pc = e[0].rsplit("_", 1)[-1]
            if parent in TARGET_PARENTS and pc.isdigit():
                platforms[parent].add(pc)
    stats["reference"] = {"trips": len(ref_trips), "caution": bool(caution)}
    print(f"reference: trips={len(ref_trips)} caution={bool(caution)}", file=sys.stderr)

    generated_at = int(time.time())
    out_obj = {
        "serviceDate": target.isoformat(),
        "generatedAt": generated_at,
        "stops": {
            p: {"name": name, "platforms": sorted(platforms[p], key=lambda x: int(x))}
            for p, name in TARGET_PARENTS.items()
        },
        "stopNames": stop_names,
        "stopCoords": stop_coords_used,
        "operators": OPERATOR_INFO,
        "fares": all_fares,
        "referenceCaution": caution,
        "loopPairs": loop_pairs,
        "loopTerminates": loop_terminates,
        "trips": all_trips,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    raw = json.dumps(out_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(args.out, "wb") as f:
        f.write(raw)
    print(f"wrote {args.out}: {len(raw)} bytes (gzip {len(gzip.compress(raw, 9))} bytes), trips={len(all_trips)}")

    # --- data.json の版情報（デバッグモードの12時間前再現用） ---
    # 実績蓄積 Worker が1分ごとにこの小さなファイルだけを確認し、
    # 版が変わった時だけ data.json 本体を取得して DO 内に保持する。
    # site/ ごとデプロイされるため daily.yml の変更は不要。
    version_obj = {
        "serviceDate": target.isoformat(),
        "generatedAt": generated_at,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "bytes": len(raw),
    }
    version_path = os.path.join(os.path.dirname(os.path.abspath(args.out)),
                                "data-version.json")
    with open(version_path, "wb") as f:
        f.write(json.dumps(version_obj, ensure_ascii=False,
                           separators=(",", ":")).encode("utf-8"))
    print(f"wrote {version_path}: {version_obj['sha256'][:12]}")

    # --- ランキング用メタ（--out と同じディレクトリへ ranking.json） ---
    # data.json 自体は増やさない。site/ ごとデプロイされるため
    # daily.yml の変更なしで一緒に公開される。
    ranking_obj = {
        "serviceDate": target.isoformat(),
        "generatedAt": generated_at,
        "names": ranking_names,
        "pts": ranking_pts,
        "catSig": ranking_cat_sig,
        "trips": ranking_trips,
    }
    ranking_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), "ranking.json")
    ranking_raw = json.dumps(ranking_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(ranking_path, "wb") as f:
        f.write(ranking_raw)
    stats["ranking"] = {"trips": len(ranking_trips), "names": len(ranking_names),
                        "catSig": len(ranking_cat_sig),
                        "catSigAmbiguous": len(ranking_cat_sig_ambiguous),
                        "pts": len(ranking_pts),
                        "bytes": len(ranking_raw),
                        "gzipBytes": len(gzip.compress(ranking_raw, 9))}
    print(f"wrote {ranking_path}: {len(ranking_raw)} bytes "
          f"(gzip {len(gzip.compress(ranking_raw, 9))} bytes), "
          f"trips={len(ranking_trips)} names={len(ranking_names)} "
          f"pts={len(ranking_pts)}")
    print(json.dumps(stats, ensure_ascii=False))


if __name__ == "__main__":
    main()
