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
  前運行日（深夜便の運行中）、04:00以降は当日分。02:00〜04:00の
  先行生成時は、04:00になるまで前運行日の発車済み便を見られるよう、
  前運行日分一式（data.json 等＋任意停留所用ファイル）も
  --out と同じディレクトリの prev/ へ併せて生成する。フロントは
  04:00前は prev/ を、04:00以降は通常分を表示する。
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
      "destSplit": [[開始index, "行先表示"], ...]  # 乗車位置で
          # 行先表示が変わる便（環状線・島崎保田窪線・八王寺環状線）
          # のみ。開始index以上の乗車位置でその表示を使う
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
      "vw": [[言葉, "road"|"area", [必須停留所名...]?], ...]
            （経由地表示のうち道路名・地区名で、言葉そのものを
            区間フィルターの経路表記候補にする用。言葉リストは
            VIA_WORD_KINDS に埋め込み。必須停留所名がある場合は
            区間の経由停留所にそのいずれかを含む時だけ候補になる。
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

あわせて任意停留所発車案内用に、--out と同じディレクトリへ
stops-index.json（県内停留所の検索索引）・trips-all.json
（当日の全GTFS便＋時刻表読み取り便の停車停留所別複製）・
stops/<基礎ID>.json（県内全基礎ID分の発車一覧＋その停留所発
運賃シャード）も書き出す。形式・判定は preprocess/README.md
参照。現行 data.json / ranking.json の形式・判定は変えない。
"""
import argparse
import csv
import datetime
import gzip
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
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
    "jrkyushu": {"name": "JR九州バス", "short": "JR九州"},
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
NANPU_KAKUTEI_RETURN_BTS = {"06:05"}  # 復路各停（宮崎駅06:05発のみ各停、公式時刻表）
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

# 産交バス深夜バス（2026年12月限定）の公式運行日。
# 出典: https://www.sankobus.jp/busportal/wp-content/uploads/tt-midnightbus-kiyama.pdf
# ほか各方面の深夜バス時刻表（運行日は全方面共通で下記8日間）。
# GTFSでは深夜バス便が土曜ダイヤのserviceに含まれ、2026-12-29
# （土曜ダイヤ割り当て日）にも運行日として入ってしまうため、
# 2026年12月中で公式運行日でない日は産交の深夜バス便だけを
# 抑制する（表示・ランキング・任意停留所とも）。
# 電鉄バス・熊本バスの深夜バスは通年の金曜・土曜運行で、
# 熊本バスは公式に2026-12-29を「深夜バス含む土曜ダイヤ」と
# 案内しているため、他社の深夜バス便は抑制しない。
# 2026年12月以外は公式運行日が未確認のため触らない。
SANKO_LATE_NIGHT_DATES_202612 = {
    datetime.date(2026, 12, d)
    for d in (4, 5, 11, 12, 18, 19, 25, 26)
}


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


def operating_date_now(now=None):
    """現在の運行日（04:00境界）。02:00〜04:00の先行生成中も
    前運行日が現在の運行日で、その発車済み便を表示し続ける。"""
    now = now or datetime.datetime.now(JST)
    d = now.date()
    if now.hour < 4:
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


# 系統番号が途中で変わる便（スラッシュ併記）の変更地点
# （ユーザー指示2026-12-31）。産交バスは変化前の系統番号の
# 頭文字で変更地点が決まる。値は停留所の基礎ID集合。
SANKO_ROUTE_CHANGE_POINTS = {
    "A": {"100590"},          # 市役所前・日本郵政横
    "E": {"100004"},          # 水道町
    "F": {"100497"},          # 大江渡鹿
    "G": {"100497"},          # 大江渡鹿
    "K": {"100572", "100372"},  # 水前寺公園前（電車通り／ふれあい通り）
    "L": {"100572", "100372"},  # 水前寺公園前（電車通り／ふれあい通り）
    "T": {"100613"},          # 田崎橋
    "S": {"100613"},          # 田崎橋
    "R": {"100002"},          # 桜町バスターミナル
}
# 産交バスの例外（頭文字ルールより優先）
SANKO_ROUTE_CHANGE_EXCEPTIONS = [
    ("T4", {"100341", "100519"}),  # 祇園橋（市道／県道）
    ("K1-5", {"103012"}),          # 高江町
]


def _sanko_change_points(code):
    for prefix, bases in SANKO_ROUTE_CHANGE_EXCEPTIONS:
        if code.startswith(prefix):
            return bases
    return SANKO_ROUTE_CHANGE_POINTS.get(code[:1])


def slash_route_segments(op, raw_code, stop_ids):
    """スラッシュ併記便の区間ごとの系統コード [[開始index, コード], ...]。

    系統番号が途中で変わる便は、乗車停留所の区間で有効なコードを
    表示する（ユーザー指摘2026-12-31）。変更地点はユーザーの
    指示（2026-12-31）による:

    - 産交バス: 変化前の系統番号の頭文字で変更地点が決まる
      （A→市役所前・日本郵政横、E→水道町、F・G→大江渡鹿、
      K・L→水前寺公園前、T・S→田崎橋、R→桜町バスターミナル。
      例外 T4→祇園橋、K1-5→高江町）。便が先に通る方の
      変更地点のコードが変化前で、その停留所からもう一方の
      コードに変わる（例: 木山→小島は K3-3 が水前寺公園前で
      T1-1 に、小島→木山は T1-1 が田崎橋で K3-3 になる）。
      始発停留所にある変更地点は数えない（K1-5/R2-1 は
      桜町バスターミナル発だが変化前は K1-5 で、高江町で
      R2-1 になる）。変更は1回だけとし、変更後にもう一方の
      変更地点を通っても戻らない。
    - 電鉄バス: C7-1/C7-7 は GTFS の不備として全区間 C7-7。
    - 熊本バス: 桜町バスターミナルで M 系から K 系に変わる
      （K2-4/M4-1 甲佐→桜町バスターミナル→甲佐）。
    - 都市バス: 三賢堂前で W 系から H 系に変わる
      （H1-1/W1-1・H2-1/W2-1。荒尾橋方面行きが W 系、
      長嶺団地方面行きが H 系で、三賢堂前までは W 系）。

    変更地点の停留所では発車後のコードを表示し、降車専用・
    終点到着として表示する場合は到着側（変化前）のコードを
    使う（フロント側で判定）。変更地点を通らない便・頭文字が
    ルールに無い便は先頭コードのままにする。スラッシュ併記で
    なければ None。
    """
    code = (raw_code or "").strip()
    if "/" not in code:
        return None
    parts = [p.strip() for p in code.split("/") if p.strip()]
    if len(parts) != 2 or not stop_ids:
        return None
    if op == "dentetsu":
        # GTFS の不備として全区間 C7-7 扱い（ユーザー指示）
        return [[0, "C7-7"]]
    if op in ("kumabus", "toshibus"):
        # 変更地点は事業者で1つ。変化前は熊本バスが M 系、
        # 都市バスが W 系（荒尾橋方面行き。該当が無ければ
        # 先頭コード）。
        if op == "kumabus":
            point, head = "100002", "M"  # 桜町バスターミナル
        else:
            point, head = "100567", "W"  # 三賢堂前
        initial = next((p for p in parts if p.startswith(head)),
                       parts[0])
        other = next(p for p in parts if p != initial)
        for i, sid in enumerate(stop_ids):
            if i > 0 and parent_of(sid) == point:
                return [[0, initial], [i, other]]
        return [[0, initial]]
    if op != "sankobus":
        return [[0, parts[0]]]
    candidates = []
    for part in parts:
        bases = _sanko_change_points(part)
        if bases is None:
            # 頭文字がルールに無い系統は解決できない
            return [[0, parts[0]]]
        for i, sid in enumerate(stop_ids):
            if i > 0 and parent_of(sid) in bases:
                candidates.append((i, part))
    if not candidates:
        return [[0, parts[0]]]
    candidates.sort()
    index, initial = candidates[0]
    other = next(p for p in parts if p != initial)
    return [[0, initial], [index, other]]


# 都市バスの一部路線は、終着地を行先とすると運行経路的に
# そぐわないため、乗車位置で表示する行先を変える
# （ユーザー指示2026-12-31）。値は表示地点の基礎ID集合と
# 表示名で、環状線は周回順に並べる。
LOOP_DEST_LANDMARKS = {
    # 第一環状線: 熊本駅・上熊本駅・子飼橋・大学病院
    "O1-0": [({"100339"}, "熊本駅"), ({"100502"}, "上熊本駅"),
             ({"100553"}, "子飼橋"),
             ({"100351", "105010"}, "大学病院")],
    "O2-0": [({"100339"}, "熊本駅"),
             ({"100351", "105010"}, "大学病院"),
             ({"100553"}, "子飼橋"), ({"100502"}, "上熊本駅")],
    # 中央環状線: 熊本駅・大学病院・県立劇場・南熊本駅
    "O3-0": [({"100339"}, "熊本駅"),
             ({"100351", "105010"}, "大学病院"),
             ({"100543"}, "県立劇場"), ({"100354"}, "南熊本駅")],
    "O4-0": [({"100339"}, "熊本駅"), ({"100354"}, "南熊本駅"),
             ({"100543"}, "県立劇場"),
             ({"100351", "105010"}, "大学病院")],
}


def _compress_dest_segments(labels, default_label):
    segments = []
    for i, label in enumerate(labels):
        if not segments or segments[-1][1] != label:
            segments.append([i, label])
    if all(label == default_label for _, label in segments):
        return None
    return segments


def dest_label_segments(op, raw_code, parent_route, stop_ids,
                        default_label, terminates=False):
    """乗車位置で変わる行先表示 [[開始index, 表示], ...]。

    対象外・通常表示と変わらない場合は None。開始index以上の
    乗車位置（終点到着として表示する場合も含む）でその表示を
    使う。区間境界の停留所で乗る場合は、その停留所を含む側の
    区間の表示にする（下記の各区間の「まで」はその停留所を
    含む）。

    - 第一環状線（O1-0/O2-0）: 乗車停留所より先にある表示地点
      （熊本駅・上熊本駅・子飼橋・大学病院）のうち停車順で
      1番近いものと2番目に近いのを組み合わせて
      「○○・○○方面」。連続運行の便は熊本駅の先も次周回へ
      回り込む。連続運行ではなく熊本駅で終わる便（時刻表
      「止」判定）は、熊本駅が組み合わせに入った時点で
      「方面」ではなく「止め」にする（例: 大学病院・熊本駅
      止め。熊本駅だけが先にある場合は「熊本駅止め」）。
      判定できない便は連続運行として「方面」にする。
    - 中央環状線（O3-0/O4-0）: 一周する便（熊本駅前発・
      熊本駅前着で表示地点を全て通る便）だけ同じ方式
      （表示地点は熊本駅・大学病院・県立劇場・南熊本駅）。
      一周しない便（県立劇場発・県立劇場止めの O3-1/O4-1 等）
      は通常表示のまま。
    - 島崎保田窪線（jp_parent_route_id で判定。H1-1/W1-1・
      H2-1/W2-1・W1-1・W11H11・W21H21 等）: 荒尾橋を通る便は
      始発から1回目の三軒屋まで「荒尾橋方面」。
      三賢堂前からは終点の行先（通常表示）。
    - 八王寺環状線 P0-0: 桜町バスターミナルから八王寺公園前
      までは「八王寺・出水中学方面」、出水中学前までは
      「画図道・桜町BT」、あとは「桜町バスターミナル」。
    - 八王寺環状線 L0-0: 水前寺公園前までは
      「画図道・八王寺方面」、八王寺中央公園前までは
      「八王寺・桜町BT」、あとは「桜町バスターミナル」。
    """
    if op != "toshibus" or not stop_ids:
        return None
    code = (raw_code or "").strip()
    bases = [parent_of(sid) for sid in stop_ids]
    n = len(bases)

    if code in LOOP_DEST_LANDMARKS:
        landmarks = LOOP_DEST_LANDMARKS[code]
        if code in ("O3-0", "O4-0"):
            # 中央環状線は一周する便だけ
            if bases[0] != "100339" or bases[-1] != "100339":
                return None
            if not all(any(base in ids for base in bases)
                       for ids, _ in landmarks):
                return None
        occurrences = []
        for i, base in enumerate(bases):
            for ids, label in landmarks:
                if base in ids:
                    if not occurrences or occurrences[-1][1] != label:
                        occurrences.append((i, label))
                    break
        cycle = [label for _, label in landmarks]
        labels = []
        for i in range(n):
            if i == n - 1 and bases[i] == "100339":
                # 終点到着として表示する場合
                labels.append("熊本駅止め" if terminates
                              else f"熊本駅・{cycle[1]}方面")
                continue
            ahead = [label for j, label in occurrences if j > i]
            if terminates:
                if not ahead:
                    labels.append(default_label)
                    continue
                take = ahead[:2]
                suffix = "止め" if "熊本駅" in take else "方面"
                labels.append("・".join(take) + suffix)
            else:
                extended = list(ahead)
                while len(extended) < 2:
                    last = extended[-1] if extended else "熊本駅"
                    extended.append(
                        cycle[(cycle.index(last) + 1) % len(cycle)])
                labels.append("・".join(extended[:2]) + "方面")
        return _compress_dest_segments(labels, default_label)

    if parent_route == "島崎保田窪線" and "100457" in bases:
        arao = bases.index("100457")  # 荒尾橋
        first_sankenya = next(
            (i for i in range(arao) if bases[i] == "100568"), None)
        if first_sankenya is None:
            boundary = arao + 1
        else:
            # 1回目の三軒屋まで「荒尾橋方面」、三賢堂前からは
            # 終点の行先。三賢堂前が無い便は三軒屋の次から通常表示。
            boundary = next(
                (i for i in range(first_sankenya + 1, n)
                 if bases[i] == "100567"),
                first_sankenya + 1)  # 三賢堂前
        labels = ["荒尾橋方面" if i < boundary else default_label
                  for i in range(n)]
        return _compress_dest_segments(labels, default_label)

    if code == "P0-0":
        park = next((i for i, b in enumerate(bases)
                     if b == "100677"), None)  # 八王寺公園前
        school = next((i for i, b in enumerate(bases)
                       if b == "100460"), None)  # 出水中学前
        if park is None or school is None or school < park:
            return None
        labels = [
            "八王寺・出水中学方面" if i <= park
            else "画図道・桜町BT" if i <= school
            else "桜町バスターミナル"
            for i in range(n)]
        return _compress_dest_segments(labels, default_label)

    if code == "L0-0":
        suizenji = next((i for i, b in enumerate(bases)
                         if b in ("100372", "100572")), None)
        central = next((i for i, b in enumerate(bases)
                        if b == "100679"), None)  # 八王寺中央公園前
        if suizenji is None or central is None or central < suizenji:
            return None
        labels = [
            "画図道・八王寺方面" if i <= suizenji
            else "八王寺・桜町BT" if i <= central
            else "桜町バスターミナル"
            for i in range(n)]
        return _compress_dest_segments(labels, default_label)

    return None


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


# ---------------------------------------------------------------------------
# 任意停留所（stops-index / trips-all / stops/<基礎ID> シャード）用

def parent_of(stop_id):
    """ポール stop_id の基礎ID（"100004_3" -> "100004"）。"""
    return (stop_id or "").split("_", 1)[0]


def pole_suffix(stop_id):
    """ポール stop_id の枝番文字列（"100004_3" -> "3"、無ければ ""）。"""
    sid = stop_id or ""
    return sid.rsplit("_", 1)[-1] if "_" in sid else ""


def split_paren_name(name):
    """停留所名を（括弧書きを除いた名前, 括弧内）に分ける。

    全角・半角括弧の最初の括弧書きが対象。括弧書きが無い場合は
    （名前そのまま, ""）。例: 楠団地（二里木経由）->（楠団地, 二里木経由）、
    熊本高専前(国道)->（熊本高専前, 国道）。"""
    m = re.match(r"^(.*?)[（(]([^）)]*)[）)](.*)$", name or "")
    if not m or not m.group(1):
        return (name or ""), ""
    return m.group(1) + m.group(3), m.group(2)


def haversine_m(lat1, lon1, lat2, lon2):
    """2点間の直線距離（m）。座標が無ければ None。"""
    if None in (lat1, lon1, lat2, lon2):
        return None
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = (math.sin(dp / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2)
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


# 近接バス停を併せて表示する道のり距離（ユーザー指示2026-12-30）。
# 固定統合グループという考えはやめ、同一名称でも路線単位の
# 乗り場（ポール）の距離で考慮する。調べたバス停（中心）の
# 乗り場から道のり500m以内にある乗り場を持ち、その近接乗り場に
# 中心を通らない路線がある他バス停を併せて表示する非推移的な
# 方式（AB間300m・BC間400m・AC間650mなら、B中心ではAとC、
# A中心ではBのみ、C中心ではBのみ）。相手バス停が表示対象に
# なったら、そのバス停の全ての乗り場を出す（500mを超える
# 乗り場も含む。例: 春日五丁目中心で熊本駅前の全8乗り場）。
# 道のりは OpenStreetMap道路網で事前計算した
# walk_distances.json を参照する
# （© OpenStreetMap contributors、ODbL 1.0）。
NEARBY_WALK_DISTANCE_M = 500

_walk_distances = None


def walk_distances():
    """道のり距離キャッシュ（ポールペア -> m または None）。

    walk_distances.json は build_walk_distances.py が
    OpenStreetMap（ODbL 1.0）道路網から生成する。値が None の
    ペアは経路が無い／打ち切り超過で、直線距離では代用しない。
    キャッシュに無いペア（新しいバス停等）は呼び出し側で
    直線距離により仮判定する。
    """
    global _walk_distances
    if _walk_distances is None:
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, "walk_distances.json")
        _walk_distances = {}
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            for key, value in (data.get("pairs") or {}).items():
                a, sep, b = key.partition("|")
                if sep:
                    _walk_distances[(a, b) if a < b else (b, a)] = value
    return _walk_distances


# 乗り場再構成（2026-12-31 ユーザー指示）: GTFSのポール配置が
# 実際の乗り場配置と合わない停留所を、実態の乗り場へ振り分ける
# 自作再構成。定義（乗り場ラベル・出典）は reference_stops.json の
# platformReconstruction、便の振り分けは
# classify_reconstructed_pole 参照。対象は植木ＩＣ（一般2方向＋
# 高速バスの3乗り場）・山鹿バスセンター（5乗り場）・
# 本渡バスセンター（4乗り場）・南熊本駅前（1〜4のりば）・
# 南熊本（5〜6のりば。2バス停共通の乗り場番号）。再構成ポールの
# 座標はGTFSポールの座標を流用するため、道のりキャッシュ参照時は
# 元のGTFSポールへ読み替える（乗り場ごとの実座標は確定できて
# いない）。
RECONSTRUCTED_BASES = {"101378", "101036", "104128", "100354", "100010"}
RECONSTRUCTED_WALK_ORIGIN = {
    "101378_3": "101378_1",
    "101036_2": "101036_1", "101036_3": "101036_1",
    "101036_4": "101036_1", "101036_5": "101036_1",
    "104128_2": "104128_1", "104128_3": "104128_1",
    "104128_4": "104128_1",
    "100354_4": "100354_2",
    "100010_5": "100010_1", "100010_6": "100010_2",
}


def pole_walk_distance(pole_a, pole_b, pole_info, cache=None):
    """2乗り場間の道のり（m）と直線仮判定かどうかを返す。

    キャッシュにあればその値（None は経路なしで対象外）。
    無ければ直線距離で仮判定し、第二戻り値を True にする。
    再構成ポールは元のGTFSポールの道のりで代用する。
    """
    cache = walk_distances() if cache is None else cache
    pole_a = RECONSTRUCTED_WALK_ORIGIN.get(pole_a, pole_a)
    pole_b = RECONSTRUCTED_WALK_ORIGIN.get(pole_b, pole_b)
    key = (pole_a, pole_b) if pole_a < pole_b else (pole_b, pole_a)
    if key in cache:
        return cache[key], False
    info_a, info_b = pole_info[pole_a], pole_info[pole_b]
    return (haversine_m(info_a["lat"], info_a["lon"],
                        info_b["lat"], info_b["lon"]), True)


def compute_nearby_poles(bases, pole_info, pole_route_codes=None,
                         pole_excluded_codes=None,
                         in_pref_bases=None, exclusions=None,
                         walk_cache=None):
    """中心バス停ごとに併せて表示する近接バス停の全乗り場を計算する。

    bases: 基礎ID -> [ポールID]、pole_info: ポールID ->
    {name,lat,lon,...}。pole_route_codes: ポールID ->
    {(事業者, 系統コード)}（全便分。参考行含む。ただし空港
    リムジン・都市間バスは呼び出し側で除いて渡す。
    ユーザー指示2026-12-31）。pole_excluded_codes: ポールID ->
    {(事業者, 系統コード)}（空港リムジン・都市間バス分。
    候補バス停の停車系統がそれらのみの場合の併記判定用。
    2027-01-03 ユーザー指摘）。
    in_pref_bases: 県内基礎ID集合。exclusions: 併せて表示しない
    基礎IDペア（reference_stops.json mergeExclusions。石原
    （県道側）と石原（バイパス）は位置関係の都合で互いに出さず、
    石原（バイパス）と神園入口は道のり約91m級の近接で互いに
    出る。ユーザー指示2026-12-30）。

    固定統合グループは作らない（ユーザー指示2026-12-30）。
    同一名称（括弧書き違い・駅前／駅北口等）でも、中心の
    乗り場から道のり500m以内にある乗り場を持つバス停だけを
    表示対象の候補にし、表示対象になった相手バス停は全ての
    乗り場を出す（500mを超える乗り場も含む。ユーザー指示
    2026-12-30。例: 春日五丁目中心では熊本駅前1〜4番のりばが
    500m以内で対象になるため、5〜8番のりばも含めた全8乗り場が
    出る。桜町バスターミナルも同じ一般ルールで全乗り場が出る）。
    駅・施設・手動統合だった組み合わせも同じ原則で、検索・
    URL・お気に入り・最近見た停留所は基礎ID単位のまま（各
    バス停が検索候補になる）。桜町バスターミナル・熊本駅前も
    中心・相手の両方で対象にする（ユーザー指示2026-12-30。
    専用タブとは別に、その他停留所で調べた場合も近接バス停
    として併記する）。自作停留所（益城・人吉IC・八代IC・
    新八代駅東口）は中心・相手とも対象外。中心バス停自体の
    全乗り場は呼び出し側で常に出すため、相手側も全乗り場で
    揃える。

    候補バス停の条件は、中心から道のり500m以内にあるその
    バス停の乗り場（近接乗り場）の系統集合に、中心バス停の
    全乗り場を通る系統集合に含まれない系統（中心を通らない
    路線）が1つ以上あること（ユーザー追加指示2026-12-30。
    大津町役場中心で大津中央は大津町役場発便が通る共通系統が
    あるが、別路線も通るため表示対象にする）。近接乗り場の
    系統が全て中心を通る場合（同じ系統の隣接乗り場だけ）は
    そのバス停を出さない。系統は事業者＋系統コードで判定する。
    空港リムジン・都市間バスは「中心を通らない路線」の判定から
    除く（ユーザー指示2026-12-31。中心を通過して相手に停車する
    ことが自明なため、それらしか無い相手は出さない。例: 水道町
    中心で通町筋は出ない）。ただし候補バス停の停車系統が空港
    リムジン・都市間バスのみで、その系統が中心バス停を通ら
    ない場合は、中心からは乗れない便の乗り場として併記する
    （2027-01-03 ユーザー指摘。例: 南小学校前・黒石原石油横
    中心で、都市間バスのみ停車する西合志を併記する。一般路線
    も停車する候補は従来どおり一般路線だけで判定するため、
    水道町中心で通町筋は出ない）。部分集合条件では、この
    空港リムジン・都市間バスのみの候補分は一般路線分と混ぜず、
    同じ系統の候補同士でのみカバー判定する。

    部分集合条件は近接乗り場ごとの中心を通らない系統集合で
    判定し、候補の近接乗り場の系統集合が既に表示するバス停の
    近接乗り場の系統集合の部分集合（完全一致含む。例: Eを通る
    系統は全てFも通る）である場合にだけ、その近接乗り場分は
    カバー済みとみなす。全ての近接乗り場がカバー済みの候補
    バス停だけを落とし、候補が既存表示の上位集合（既存表示を
    通らない系統も持つ。例: 子飼橋中心で薬園町より浄行寺は
    C1・C3系を余分に持つ。ユーザー指摘2027-01-02）なら表示
    する（片方向判定。候補は距離順に処理するため、近い方の
    部分集合バス停も残り、両方表示される）。バス停の全近接
    乗り場分を合算した系統集合で
    判定すると、方向ごとの乗り場を合わせた集合が近いバス停の
    集合の上位集合になるだけで候補バス停が落ちる場合がある
    （例: 大津町役場中心の大津中央）ため、合算はしない。

    戻り値: (中心基礎ID -> [(相手ポールID, 道のりm or None,
                              直線仮判定,
                              {中心ポールID: 道のりm or None})],
             統計dict)。
    相手ポールの道のりは中心の乗り場からの最短値で、500mを
    超える乗り場も実値を入れる。あわせて中心乗り場ごとの
    道のりも持たせる（中心側も上り・下りで乗り場位置が
    離れている場合があるため。2027-01-02 ユーザー指示）。
    経路なし（キャッシュ None）やキャッシュに無い遠い
    組み合わせは None。
    """
    pole_route_codes = pole_route_codes or {}
    pole_excluded_codes = pole_excluded_codes or {}
    in_pref_bases = in_pref_bases or set()
    excluded = {frozenset(pair) for pair in (exclusions or [])
                if len(pair) == 2}
    cache = walk_distances() if walk_cache is None else walk_cache

    def synthetic_base(base):
        return any(pole_info[p].get("synthetic") for p in bases[base])

    def eligible_base(base):
        # 桜町バスターミナル・熊本駅前（TARGET_PARENTS）も対象
        # （ユーザー指示2026-12-30）。除外は自作停留所のみ。
        return (base in in_pref_bases
                and not synthetic_base(base))

    def excluded_only_base(base):
        # 停車系統が空港リムジン・都市間バスのみのバス停か
        return (any(pole_excluded_codes.get(pole)
                    for pole in bases[base])
                and not any(pole_route_codes.get(pole)
                            for pole in bases[base]))

    # 相手乗り場の格子索引（道のり500m以内は直線も500m以内。
    # スナップ分を見て直線600mまで拾い、道のりで絞る）
    cell_lat, cell_lon = 0.006, 0.007
    grid = {}
    for base in bases:
        if not eligible_base(base):
            continue
        for pole in bases[base]:
            if (not pole_route_codes.get(pole)
                    and not pole_excluded_codes.get(pole)):
                continue
            info = pole_info[pole]
            if info["lat"] is None or info["lon"] is None:
                continue
            key = (int(info["lat"] / cell_lat),
                   int(info["lon"] / cell_lon))
            grid.setdefault(key, []).append(pole)

    def best_walk_distance(center, other):
        """中心の全乗り場から相手乗り場への最短道のり。"""
        best = None
        best_fallback = False
        for center_pole in bases[center]:
            d, fallback = pole_walk_distance(
                center_pole, other, pole_info, cache)
            if d is not None and (best is None or d < best):
                best, best_fallback = d, fallback
        return best, best_fallback

    def walk_distances_from_center(center, other):
        """中心乗り場ごとの相手乗り場への道のり。

        直線仮判定で500mを超える組み合わせは、道のりとして
        出せる値が無いため None（最短値の扱いと同じ）。
        """
        out = {}
        for center_pole in bases[center]:
            d, fallback = pole_walk_distance(
                center_pole, other, pole_info, cache)
            if fallback and (d is None
                             or d > NEARBY_WALK_DISTANCE_M):
                d = None
            out[center_pole] = d
        return out

    nearby_by_center = {}
    fallback_pairs = 0
    for center in bases:
        if not eligible_base(center):
            continue
        center_codes = set()
        center_excluded_codes = set()
        for pole in bases[center]:
            center_codes |= pole_route_codes.get(pole, set())
            center_excluded_codes |= pole_excluded_codes.get(pole, set())
        # 中心の乗り場の周囲（直線600m目安）にある相手乗り場を集める
        nearby_poles = set()
        for pole in bases[center]:
            info = pole_info[pole]
            if info["lat"] is None or info["lon"] is None:
                continue
            gx = int(info["lat"] / cell_lat)
            gy = int(info["lon"] / cell_lon)
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nearby_poles.update(grid.get((gx + dx, gy + dy), []))
        # 候補はバス停単位。道のり500m以内の乗り場（近接乗り場）
        # ごとに中心を通らない系統を持ち、最短道のりをその
        # バス停までの距離とする。
        candidates = {}
        for other in nearby_poles:
            other_base = parent_of(other)
            if (other_base == center
                    or frozenset((center, other_base)) in excluded):
                continue
            if (not pole_route_codes.get(other)
                    and not excluded_only_base(other_base)):
                # 一般路線も停車するバス停の空港リムジン・都市間
                # バス専用乗り場は、従来どおり候補判定に入れない
                # （距離順・部分集合判定を変えないため）
                continue
            straight_values = [
                haversine_m(pole_info[center_pole]["lat"],
                            pole_info[center_pole]["lon"],
                            pole_info[other]["lat"],
                            pole_info[other]["lon"])
                for center_pole in bases[center]
                if pole_info[center_pole]["lat"] is not None
                and pole_info[center_pole]["lon"] is not None]
            straight_values = [d for d in straight_values
                               if d is not None]
            if not straight_values or min(straight_values) > 600:
                continue
            best, best_fallback = best_walk_distance(center, other)
            if best is None or best > NEARBY_WALK_DISTANCE_M:
                continue
            entry = candidates.setdefault(other_base, {
                "distance": best,
                "fallback": best_fallback,
                "near_extras": [],
            })
            if best < entry["distance"]:
                entry["distance"] = best
                entry["fallback"] = best_fallback
            extra = (pole_route_codes.get(other, set())
                     - center_codes)
            if extra:
                entry["near_extras"].append(extra)
            elif excluded_only_base(other_base):
                # 空港リムジン・都市間バスのみのバス停は、中心を
                # 通らないその系統があれば併記対象にする。一般
                # 路線分と混ざらないよう印を付けて部分集合判定に
                # 入れる（同じ系統の候補同士でのみカバーする）。
                excluded_extra = {
                    ("__excluded_only__", op, code)
                    for op, code in
                    pole_excluded_codes.get(other, set())
                    - center_excluded_codes}
                if excluded_extra:
                    entry["near_extras"].append(excluded_extra)
        candidates = {base: entry for base, entry in candidates.items()
                      if entry["near_extras"]}
        if not candidates:
            continue
        kept = []
        kept_extra = []  # 表示するバス停の近接乗り場分の系統集合
        for other_base, entry in sorted(
                candidates.items(),
                key=lambda kv: (kv[1]["distance"], kv[0])):
            # 片方向判定: 候補の系統集合が表示済みの部分集合
            # （完全一致含む）の近接乗り場はカバー済み。全て
            # カバー済みの候補だけ落とし、上位集合の候補は残す。
            if all(any(extra <= kept_set
                       for kept_set in kept_extra)
                   for extra in entry["near_extras"]):
                continue
            kept_extra.extend(entry["near_extras"])
            if entry["fallback"]:
                fallback_pairs += 1
            # 表示対象になった相手バス停は全ての乗り場を出す
            # （500mを超える乗り場も含む）。各乗り場の道のりは
            # 実値を入れ、経路なし・キャッシュに無い遠い乗り場は
            # None（見出し距離は最短の近接乗り場分で表示される）。
            for other in bases[other_base]:
                d, fallback = best_walk_distance(center, other)
                if fallback and (d is None
                                 or d > NEARBY_WALK_DISTANCE_M):
                    d, fallback = None, False
                kept.append((other, d, fallback,
                             walk_distances_from_center(center, other)))
        if kept:
            nearby_by_center[center] = kept
    counts = [len(v) for v in nearby_by_center.values()]
    base_counts = [len({parent_of(p) for p, _d, _f, _w in v})
                   for v in nearby_by_center.values()]
    stats = {
        "centers": len(nearby_by_center),
        "maxNeighborPoles": max(counts, default=0),
        "maxNeighborBases": max(base_counts, default=0),
        "totalPairs": sum(counts),
        "fallbackPairs": fallback_pairs,
        "walkCachePairs": len(cache),
    }
    return nearby_by_center, stats


# 上り／下り判定（ユーザー指示2026-12-27。桜町までの停留所数
# による判定も同日追加）。桜町バスターミナル（100002）・
# 熊本駅前（100339）方面を上り、反対を下りとする。証拠は
# 全曜日パターンの全GTFS便（運行日によらない）で、そのポール
# 停車後に中心2停留所のどちらかを通り、停車前に通らない便を
# 上り証拠、停車前に通って後に通らない便を下り証拠と数える
# （中心を前後とも通る環状・中心間等の便と、中心を通らない
# 郊外同士等の便は証拠にしない）。ポールの証拠の8割以上が
# 一方に偏った場合にそのポールの方向候補とする。
# 2ポールのバス停は上り／下りの対になった場合だけ判定し、
# 判定できない場合は桜町までのバス停数（停車後に桜町へ着く
# までの stop_sequence 差の中央値）が少ない方を上りとする。
# 1ポール・3ポール以上のバス停はポールごとに候補を採用する
# （近接乗り場として併記される時に方向が分かるように。
# 乗り場番号付きポールと桜町BT・熊本駅前は対象外）。
# 判定できないポールは従来通り A・B 表示。
POLE_DIRECTION_PURITY = 0.8


def _median(values):
    if not values:
        return None
    ordered = sorted(values)
    n = len(ordered)
    return (ordered[n // 2] if n % 2
            else (ordered[n // 2 - 1] + ordered[n // 2]) / 2)


def compute_pole_directions(bases, evidence, sakura_distances,
                            pole_info=None):
    """({ポールID: "上り"/"下り"}, 統計dict) を返す。

    bases: 県内基礎ID -> [ポールID]。evidence: ポール ->
    [上り証拠便数, 下り証拠便数]。sakura_distances: ポール ->
    [桜町までの stop_sequence 差]（停車後に桜町へ着く便分）。
    """
    pole_info = pole_info or {}

    def candidate(pole):
        up, down = evidence.get(pole, (0, 0))
        total = up + down
        if total and up / total >= POLE_DIRECTION_PURITY and up > down:
            return "上り"
        if total and down / total >= POLE_DIRECTION_PURITY and down > up:
            return "下り"
        return None

    def decide_pair(poles):
        """2ポールの (dirs, 判定方法) を返す。判定不能は (None, None)。"""
        dirs = [candidate(pole) for pole in poles]
        if set(dirs) == {"上り", "下り"}:
            return dirs, "evidence"
        medians = [_median(sakura_distances.get(pole, []))
                   for pole in poles]
        if (medians[0] is not None and medians[1] is not None
                and medians[0] != medians[1]):
            up_index = 0 if medians[0] < medians[1] else 1
            dirs = ["下り", "下り"]
            dirs[up_index] = "上り"
            return dirs, "sakura-stops"
        return None, None

    out = {}
    stats = {
        "twoPole": 0, "twoPoleDirected": 0,
        "twoPoleEvidence": 0, "twoPoleSakuraStops": 0,
        "otherPoles": 0, "otherDirectedPoles": 0,
    }
    for base, poles in bases.items():
        if base in TARGET_PARENTS:
            continue
        if len(poles) == 2:
            stats["twoPole"] += 1
            dirs, method = decide_pair(poles)
            if dirs:
                stats["twoPoleDirected"] += 1
                stats["twoPoleEvidence" if method == "evidence"
                      else "twoPoleSakuraStops"] += 1
                for pole, d in zip(poles, dirs):
                    out[pole] = d
        elif poles:
            for pole in poles:
                if pole_info.get(pole, {}).get("platform"):
                    continue
                stats["otherPoles"] += 1
                d = candidate(pole)
                if d:
                    out[pole] = d
                    stats["otherDirectedPoles"] += 1
    return out, stats


_prefecture_rings = None
_prefecture_bboxes = None
_prefecture_buffer_m = 300


def prefecture_rings():
    global _prefecture_rings, _prefecture_bboxes, _prefecture_buffer_m
    if _prefecture_rings is None:
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "kumamoto_prefecture_boundary.json"),
                  encoding="utf-8") as f:
            data = json.load(f)
        _prefecture_rings = data["rings"]
        _prefecture_buffer_m = data.get("bufferM", 300)
        _prefecture_bboxes = [
            (min(x for x, _y in ring), min(y for _x, y in ring),
             max(x for x, _y in ring), max(y for _x, y in ring))
            for ring in _prefecture_rings
        ]
    return _prefecture_rings


def point_in_kumamoto_prefecture(lat, lon):
    """停留所座標（度）が熊本県内か。県域ポリゴン内、または境界から
    300m以内を県内とする（kumamoto_prefecture_boundary.json の
    judgement 参照。海岸部の簡略化誤差を吸収しつつ、最も近い真の
    県外停留所とは分かれる幅）。座標が無い・0の場合は推測で除外
    しないため県内扱い（True）にする。スペース版
    pointInKumamotoPrefecture と同判定。"""
    try:
        lat_f = float(lat)
        lon_f = float(lon)
    except (TypeError, ValueError):
        return True
    if lat_f == 0 or lon_f == 0:
        return True
    rings = prefecture_rings()
    x = lon_f * 100000
    y = lat_f * 100000
    margin = 400  # 約300m分を E5 単位で多めに取った bbox 前段絞り込み
    kx = 111320 * math.cos(math.radians(lat_f))
    ky = 110540
    for ring, bbox in zip(rings, _prefecture_bboxes):
        if (x < bbox[0] - margin or x > bbox[2] + margin
                or y < bbox[1] - margin or y > bbox[3] + margin):
            continue
        inside = False
        min_dist_m = math.inf
        for i in range(len(ring)):
            x1, y1 = ring[i]
            x2, y2 = ring[(i + 1) % len(ring)]
            if (y1 > y) != (y2 > y):
                cross_x = (x2 - x1) * (y - y1) / (y2 - y1) + x1
                if x < cross_x:
                    inside = not inside
            ax = (x1 - x) / 100000 * kx
            ay = (y1 - y) / 100000 * ky
            bx = (x2 - x) / 100000 * kx
            by = (y2 - y) / 100000 * ky
            dx = bx - ax
            dy = by - ay
            len_sq = dx * dx + dy * dy
            t = 0.0 if len_sq == 0 else max(
                0.0, min(1.0, -(ax * dx + ay * dy) / len_sq))
            dist = math.hypot(ax + t * dx, ay + t * dy)
            if dist < min_dist_m:
                min_dist_m = dist
        if inside or min_dist_m <= _prefecture_buffer_m:
            return True
    return False


_reference_stops = None


def reference_stops_data():
    """reference_stops.json（参考行の停留所名→ポール対応・途中発運賃・
    光の森産交発着ひのくに号）。"""
    global _reference_stops
    if _reference_stops is None:
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "reference_stops.json"),
                  encoding="utf-8") as f:
            _reference_stops = json.load(f)
    return _reference_stops


def classify_reconstructed_pole(base, code, long_name, headsign,
                                origin_name, dest_name,
                                pickup_type, terminal,
                                op=None, pole_id=None):
    """乗り場再構成対象停留所で、便の停車を実態の乗り場へ振り分ける。

    戻り値は再構成ポールID。対象外の基礎IDは None。
    判定は事業者・元のGTFSポール・系統コード・路線名・行先
    （終点名／headsign）・始発地・乗降区分（終点到着・
    pickup_type=1）で行う。どれにも当たらない便は方面の近い
    乗り場へ寄せる（表示から落とさない）。

    - 植木ＩＣ（101378）: GTFSは方向別の2ポールで一般路線バスと
      高速バス（ひのくに号）が混在する。高速バスは方向によらず
      _3、一般路線バスは桜町方面 _1・山鹿方面 _2。
    - 山鹿バスセンター（101036）: GTFSは1ポール。1番・5番は
      降車専用（使い分け未定・待機バスが止まることが多い。
      ユーザー指示2026-12-31）ため降車便は1番へ寄せ、5番は
      便なしの降車専用（待機）として出す。2番は南関・玉名方面
      （南関発で山鹿市役所前行きの通過便も含む）、3番は
      桜町バスターミナル方面（田崎橋行き含む）、4番は菊池・
      大津方面。
    - 本渡バスセンター（104128）: GTFSは1ポール。Wikipedia
      「本渡バスセンター」発着路線表ののりば割り当て
      （2026-12-31確認）で振り分ける。1番=富岡線31・鬼池線33・
      通詞線35・本町環状24/25・循環バス20〜23、2番=牛深線41・
      下田線45・高浜線47・新和線43・山の浦線51、3番=熊本線
      あまくさ号AM（桜町方面）・熊本空港線あまぽAX・天草空港線
      AP・松島線6/12・栖本線16・新町団地線14、4番=車庫線
      あまくさ号（天草産交行き）・各線到着（降車場）。系統番号の
      無い便は行先で判定し、到着便（終点・降車専用）は4番へ寄せる。
      循環バスの途中停車（乗車可）は1番、終点到着は4番。
    - 南熊本駅前（100354）・南熊本（100010）: 2バス停共通の
      乗り場番号（ユーザー指示2026-12-31）。南熊本駅前は
      1番=熊本バス桜町バスターミナル方面（GTFS _1）、
      2番=都市バス桜町バスターミナル・田崎橋経由熊本駅前方面
      （GTFS _2）、3番=都市バス桜町バスターミナル発各方面・
      県立劇場方面（GTFS _3）、4番=熊本バス御幸木部行き
      （GTFS _2を事業者で分ける）。南熊本は5番=桜町
      バスターミナル方面（GTFS _1）、6番=田迎方面（GTFS _2）。
      元ポールが取れない場合は事業者・行先・始発地で判定し、
      判定できない便は方面の近い乗り場へ寄せる（南熊本駅前は
      御幸木部行きなら4番、県立劇場方面・桜町発なら3番、
      それ以外は2番。南熊本は桜町・熊本駅前行きなら5番、
      それ以外は6番）。
    """
    code = (code or "").strip()
    long_name = long_name or ""
    dest = dest_name or headsign or ""
    origin = origin_name or ""
    arrival = bool(terminal) or pickup_type == "1"
    if base == "101378":
        if (code == "産交" or "高速道路" in long_name
                or "筑紫野" in long_name
                or "福岡" in dest or "西鉄天神" in dest
                or "福岡" in origin or "西鉄天神" in origin):
            return "101378_3"
        if "山鹿" in dest:
            return "101378_2"
        return "101378_1"
    if base == "101036":
        if arrival:
            return "101036_1"
        if ("南関" in dest or "玉名" in dest or "南関" in origin
                or "玉名" in origin):
            return "101036_2"
        if code.startswith("A5") or "桜町" in dest or "田崎橋" in dest:
            return "101036_3"
        return "101036_4"
    if base == "104128":
        if arrival:
            return "104128_4"
        if code in ("31", "33", "35", "24", "25",
                    "20", "21", "22", "23"):
            return "104128_1"
        if code in ("41", "45", "47", "43", "51"):
            return "104128_2"
        if code in ("AM", "AX", "AP", "6", "12", "16", "14"):
            return "104128_4" if dest == "天草産交" else "104128_3"
        if dest == "天草産交":
            return "104128_4"
        if any(k in dest for k in
               ("牛深", "下田", "高浜", "新和", "山の浦")):
            return "104128_2"
        if any(k in dest for k in
               ("富岡", "鬼池", "通詞", "本渡バスセンター")):
            return "104128_1"
        return "104128_3"
    if base == "100354":
        # GTFS _2 は熊本バス（御幸木部行き=4番）と都市バス
        # （桜町・熊本駅前方面=2番）が共有するため事業者で分ける
        if op == "kumabus":
            return ("100354_4" if "御幸木部" in dest
                    or pole_id == "100354_2" else "100354_1")
        if op == "toshibus":
            if pole_id == "100354_3":
                return "100354_3"
            if pole_id == "100354_2":
                return "100354_2"
            if ("県立劇場" in dest or "桜町" in origin
                    or dest in ("野越団地", "長溝団地", "済生会病院")):
                return "100354_3"
            return "100354_2"
        if "御幸木部" in dest:
            return "100354_4"
        if "県立劇場" in dest or "桜町" in origin:
            return "100354_3"
        return "100354_2"
    if base == "100010":
        if pole_id == "100010_1":
            return "100010_5"
        if pole_id == "100010_2":
            return "100010_6"
        if "桜町" in dest or "熊本駅" in dest:
            return "100010_5"
        return "100010_6"
    return None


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


# 近接バス停併記の判定から除く都市間バス・空港リムジンバス
# （ユーザー指示2026-12-31）。空港リムジンや都市間バスは中心
# バス停を通過して近くのバス停に停車することが自明なため、
# それらしか「中心を通らない路線」が無い相手バス停は併記しない
# （例: 水道町中心で、空港リムジン・ひのくに号等が停車する
# 通町筋を併記しない）。区分判定は遅延ランキングの区分
# （ranking_category）と整合させる。参考行の愛称は
# INTERCITY_LABELS に加え、B&Sみやざき号・フェニックス号も
# 都市間バスとして除く（熊学ライナーは一般扱いで除かない）。
NEARBY_EXCLUDED_ROUTE_LABELS = INTERCITY_LABELS | {
    "空港リムジン", "B&Sみやざき号", "フェニックス号",
}


def is_airport_or_intercity_route(raw_code, long_name,
                                  parent_route_id=""):
    """GTFS路線が空港リムジン／都市間バス区分か（近接判定用）。"""
    label = ranking_route_label(raw_code, long_name, "")
    return ranking_category(
        label, raw_code, long_name, parent_route_id,
        has_city_stop=True) in ("airport", "intercity")


def is_airport_or_intercity_reference(route_label):
    """参考行の系統名が空港リムジン／都市間バスか（近接判定用）。"""
    return (route_label or "").strip() in NEARBY_EXCLUDED_ROUTE_LABELS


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

_norm_place_cache = {}


def norm_place_name(s):
    hit = _norm_place_cache.get(s)
    if hit is None:
        t = re.sub(r"\s+", "", s or "")
        t = re.sub(r"[（(][^）)]*[）)]$", "", t)
        t = unicodedata.normalize("NFKC", t)
        hit = t.replace("ッ", "ツ").replace("っ", "つ")
        _norm_place_cache[s] = hit
    return hit


_place_matches_cache = {}


def place_matches(point, stop_name):
    key = (point, stop_name)
    hit = _place_matches_cache.get(key)
    if hit is None:
        p = norm_place_name(point)
        s = norm_place_name(stop_name)
        hit = bool(p and s and (s == p or s.startswith(p)
                                or p.startswith(s)
                                or (len(p) >= 2 and p in s)))
        _place_matches_cache[key] = hit
    return hit


def is_anchor_point(point, anchor):
    # anchor は "sakuramachi" / "ekimae" / None（任意停留所。
    # 桜町BT・熊本駅前も経由地として残す）
    if anchor is None:
        return False
    n = norm_place_name(point)
    if anchor == "sakuramachi":
        return n in ("桜町バスターミナル", "熊本桜町バスターミナル", "桜町BT")
    return n in ("熊本駅前", "熊本駅")


NON_PLACE_POINTS = {"高速道路", "SNS", "各停", "急行", "快速", "直行", "ノンストップ", "深夜"}

# 経由地表示の表記ゆれ正規化（2026-12-30 整理）。「北バイパス入」は
# K5-2復路の路線名が途中で切れたもの、「託麻原本通り」は同じ道路の
# 別表記。発車表示の経由表示（compute_via）でも正規化後の言葉を出す。
VIA_POINT_ALIASES = {
    "北バイパス入": "北バイパス",
    "託麻原本通り": "託麻原本通",
}

# 経由地表示のうち、停留所名ではなく道路名・地区名として言葉そのもの
# を区間フィルターの経路表記候補にする言葉（2026-12-30 ユーザー整理。
# 4事業者GTFS全件調査で同名停留所が無い純粋な道路名は下記11語＋
# 東バイパス、地区名はセイラタウン。接尾辞「橋」「入口」「線」「筋」は
# ほぼ停留所名なので判定に使わず、言葉リストで持つ）。
# セイラタウンはセイラタウン北・南を通る地区名で、重富（セイラタウン）
# 等の括弧内短縮とは意味が違う。
VIA_WORD_KINDS = {
    "川尻市道": "road",
    "託麻原本通": "road",
    "来民バイパス": "road",
    "川尻バイパス": "road",
    "上津浦旧道": "road",
    "大浦旧道": "road",
    "泗水バイパス": "road",
    "上津浦新道": "road",
    "大浦新道": "road",
    "菊陽バイパス": "road",
    "北バイパス": "road",
    "東バイパス": "road",
    "セイラタウン": "area",
}

# 言葉候補が区間内で有効になるために経由停留所へ含む必要がある
# 停留所（いずれか1つ）。菊陽バイパスはE3-1系統単独区間
# （東ヶ丘団地・石坂・廣街道。菊陽町コミュニティバス＝キャロッピー号
# と共用する区間で、それ以外の一般路線は通らない）を通る時だけ
# 「菊陽バイパス経由」と表示する（2026-12-30 ユーザー指示。他経路の
# 菊陽バイパス入口停留所の有無で一律に軸から外さない）。
# 東バイパスはK5-1例外（下記）で、バイパス区間の停留所を通る区間
# だけ有効にする。
VIA_WORD_REQUIRED_STOPS = {
    "菊陽バイパス": ["東ヶ丘団地", "石坂", "廣街道"],
}
K51_HIGASHI_BYPASS_STOPS = [
    "帯山中学前（バイパス）", "神園（バイパス）", "石原（バイパス）"]


def is_k51_higashi_bypass(route_long, stop_names_seq):
    """K5-1系統の東バイパス例外判定（2026-12-30 ユーザー決定）。

    GTFS route_long_name は「K5-1：光の森産交→松の本～県庁前→
    桜町バスターミナル」で東バイパスを含まないが、実際のバスの
    行先表示には東バイパス経由と表示されるため、例外的に
    東バイパス経由と表示する。現行GTFSでは両方向とも
    光の森産交↔桜町バスターミナルの単一停車パターン（各16便）で、
    全便に適用する。将来の系統変更で別パターンが混ざっても誤って
    付けないよう、停車パターン（光の森産交・松の本（熊本）・
    熊本県庁前・桜町バスターミナルとバイパス区間停留所を含む）
    でも条件付ける。"""
    if not (route_long or "").startswith("K5-1："):
        return False
    names = set(stop_names_seq or [])
    return ({"光の森産交", "松の本（熊本）", "熊本県庁前",
             "桜町バスターミナル"} <= names
            and bool(names & set(K51_HIGASHI_BYPASS_STOPS)))


_route_points_cache = {}


def route_points(route_long):
    hit = _route_points_cache.get(route_long)
    if hit is not None:
        return list(hit)
    idx = route_long.find("：")
    summary = route_long[idx + 1:] if 0 < idx <= 14 else route_long
    points = []
    for seg in summary.split("→"):
        # 半角チルダ区切り（G2-1「熊本整形~託麻原本通」）も分割する
        for p in re.split(r"[～~・]", seg):
            t = VIA_POINT_ALIASES.get(p.strip(), p.strip())
            if t and t not in NON_PLACE_POINTS:
                points.append(t)
    _route_points_cache[route_long] = tuple(points)
    return points


def ranking_via_words(route_long, stop_names_seq):
    """便メタ vw 用。経由地表示の道路名・地区名を
    [[言葉, 種別, [必須停留所名...]?], ...] で返す（重複なし）。
    K5-1東バイパス例外はGTFS経由地表示に無いためここで足す。"""
    out = []
    seen = set()
    for p in route_points(route_long or ""):
        kind = VIA_WORD_KINDS.get(p)
        if not kind or p in seen:
            continue
        seen.add(p)
        req = VIA_WORD_REQUIRED_STOPS.get(p)
        out.append([p, kind, list(req)] if req else [p, kind])
    if "東バイパス" not in seen and is_k51_higashi_bypass(
            route_long, stop_names_seq):
        out.append(["東バイパス", "road", list(K51_HIGASHI_BYPASS_STOPS)])
    return out


def compute_via_pairs(route_long, headsign, stop_names_seq, boarding_idx,
                      anchor):
    """乗車停留所〜行先間に絞った経由地と、乗車停留所からその
    経由地の停留所までの停留所数（方面表示の分岐距離判定用。
    対応付けできない経由地は None）の組を返す。"""
    if not stop_names_seq:
        return []
    names = stop_names_seq
    last_idx = len(names) - 1
    points = route_points(route_long)
    # K5-1東バイパス例外（is_k51_higashi_bypass 参照）: その他
    # 停留所発車表示の経由表示でも「松の本」ではなく実際の行先表示
    # どおり「東バイパス」と出す。対応付けはバイパス区間の停留所
    # （帯山中学前（バイパス）・神園（バイパス）・石原（バイパス））
    # の位置で行い、乗車停留所より後ろに区間が残る場合だけ出す。
    k51 = is_k51_higashi_bypass(route_long, names)
    if k51:
        points = ["東バイパス" if p == "松の本" else p for p in points]
    matched = []
    cls = []
    for p in points:
        if is_anchor_point(p, anchor):
            matched.append(None)
            cls.append("station")
            continue
        if k51 and p == "東バイパス":
            m = [i for i, n in enumerate(names)
                 if n in K51_HIGASHI_BYPASS_STOPS]
        else:
            m = [i for i, n in enumerate(names)
                 if n and place_matches(p, n)]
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
            m = matched[i] or []
            after = [x - boarding_idx for x in m if x > boarding_idx]
            out.append((p, min(after) if after else None))
    return out


def compute_via(route_long, headsign, stop_names_seq, boarding_idx, anchor):
    """乗車停留所〜行先間に絞った経由地（スペース版 computeViaPoints 移植）。
    stop_names_seq: 便の全停留所名（停車順）。boarding_idx: 乗車停留所の位置。"""
    return [p for p, _ in compute_via_pairs(
        route_long, headsign, stop_names_seq, boarding_idx, anchor)]


# 経由地・種別バッジは乗車ポールごとに解決するが、同じ停車パターンの
# 便（時刻違い）が大量にあるため、パターン単位でキャッシュする
# （任意停留所用に全ポール分を計算するため）。
_via_cache = {}
_badge_cache = {}


def compute_via_cached(route_long, headsign, names_seq_tuple, boarding_idx, anchor):
    key = (route_long, headsign, names_seq_tuple, boarding_idx, anchor)
    hit = _via_cache.get(key)
    if hit is None:
        hit = tuple(compute_via_pairs(
            route_long, headsign, list(names_seq_tuple), boarding_idx,
            anchor))
        _via_cache[key] = hit
    return [p for p, _ in hit]


def compute_via_at_cached(route_long, headsign, names_seq_tuple,
                          boarding_idx, anchor):
    """compute_via_cached と同じ経由地列に対応する停留所数列。"""
    compute_via_cached(route_long, headsign, names_seq_tuple,
                       boarding_idx, anchor)
    key = (route_long, headsign, names_seq_tuple, boarding_idx, anchor)
    return [d for _, d in _via_cache[key]]


def service_badge_cached(route_long, headsign, names_seq_tuple, boarding_idx,
                         operator_name):
    key = (route_long, headsign, names_seq_tuple, boarding_idx, operator_name)
    if key not in _badge_cache:
        _badge_cache[key] = service_badge_gtfs(
            route_long, headsign,
            list(names_seq_tuple[boarding_idx + 1:]), operator_name)
    return _badge_cache[key]


# 路線名の経由地表示に載っている地点を、便の実際の停留所へ解決する
# （区間フィルターの経路表記で最重要の重み付けにする用。2026-12-20
# ユーザー要望）。経由地表示は省略表記が多い（例:「子飼」=
# 子飼橋、「県庁」=熊本県庁前、「楠団地」=楠団地（楡木経由）、
# 「二里木」=楠団地（二里木経由）の括弧内）ため、停留所名の
# 本体・括弧内・全体の各表記と地点表記（括弧内含む）を照合し、
# 一致度を点数化する。地点の並びと停車順の対応付け（DP）で、
# 同名・類似名が複数ある場合も前後の地点との位置関係で選ぶ。
# 停車しない地点（経由地表示だけの地名）は対応付けない。
# 優先度（2026-12-30 整理）: 本体完全一致 → 本体前方一致の省略形
# （熊本整形→熊本整形外科病院前、セイラタウン→セイラタウン北・南）
# → 部分一致＋「前」「駅前」（県庁→熊本県庁前）→ 括弧内完全一致
# （二里木→楠団地（二里木経由））→ その他部分一致。括弧内は経路
# 区別用の表記であり、地区名そのものが本体の停留所より優先しない。

def _place_variants(s):
    """地名表記の異形一覧 [(正規化文字列, 種別)]。種別は本体
    "body"・括弧内 "paren"（末尾「経由」は落とす）・括弧を外した
    全体 "whole"。"""
    raw = re.sub(r"\s+", "", s or "")
    out = []

    def add(t, kind):
        t = unicodedata.normalize("NFKC", t or "")
        t = (t.replace("ッ", "ツ").replace("っ", "つ")
             .replace("ヶ", "ケ").replace("ヵ", "カ"))
        if t and (t, kind) not in out:
            out.append((t, kind))

    add(re.sub(r"[（(][^）)]*[）)]", "", raw), "body")
    for inner in re.findall(r"[（(]([^）)]*)[）)]", raw):
        add(re.sub(r"経由$", "", inner), "paren")
    add(re.sub(r"[（()）]", "", raw), "whole")
    return out


_via_point_score_cache = {}


def via_point_match_score(point, stop_name):
    """経由地表示の地点表記と停留所名の一致度（0=不一致）。"""
    key = (point, stop_name)
    cached = _via_point_score_cache.get(key)
    if cached is not None:
        return cached
    best = 0.0
    for p, p_kind in _place_variants(point):
        if len(p) < 2:
            continue
        for s, s_kind in _place_variants(stop_name):
            if len(s) < 2:
                continue
            if p_kind == "body" and s_kind == "body":
                if p == s:
                    score = 100.0
                elif s.startswith(p):
                    # 本体前方一致の省略形（熊本整形・セイラタウン等）
                    score = 90.0 + 9.0 * len(p) / len(s)
                elif (p + "前") in s or (p + "駅前") in s:
                    # 「県庁」=熊本県庁前 のような前後省略
                    score = 85.0
                elif p in s:
                    score = 70.0 + 9.0 * len(p) / len(s)
                elif p.startswith(s):
                    score = 65.0 + 9.0 * len(s) / len(p)
                elif s in p:
                    score = 60.0 + 9.0 * len(s) / len(p)
                else:
                    continue
            elif s_kind == "paren" or p_kind == "paren":
                # 括弧内一致は本体側に候補が無い場合の受け皿
                if p == s:
                    score = 80.0
                elif s.startswith(p):
                    score = 76.0 + 3.0 * len(p) / len(s)
                elif p in s:
                    score = 68.0 + 3.0 * len(p) / len(s)
                else:
                    continue
            else:  # 全体（括弧を外した表記）
                if p == s:
                    score = 95.0
                elif p in s:
                    score = 66.0 + 8.0 * len(p) / len(s)
                else:
                    continue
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
    if id_key in ("nishitetsu-hinokuni", "nishitetsu-hinokuni-return"):
        # 各停は松の本・帯山中学前・西原に停まる便（植木ICには
        # 停まらない）。従来は各停にもスーパーノンストップが
        # 付いていた（2026-12-31修正）。
        if any(n == "松の本" for n in stop_names):
            return "各停"
        return "植木IC経由" if any(n == "植木IC" for n in stop_names) else "スーパーノンストップ"
    if id_key == "nanpu":
        return "各停" if bt == NANPU_KAKUTEI_BT else "ノンストップ"
    if id_key == "nanpu-return":
        return "各停" if bt in NANPU_KAKUTEI_RETURN_BTS else "ノンストップ"
    if id_key in ("oita-yamabiko", "oita-yamabiko-return"):
        return "大野インター経由" if any(n == "大野インター" for n in stop_names) else None
    if id_key in ("phoenix", "phoenix-return"):
        return "スーパーフェニックス" if any(
            "スーパーフェニックス" in str(n) for n in stop_names) else None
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


def fare_tables(files):
    """fare_attributes/fare_rules を一度だけ解析して
    (価格辞書, fare_rules行リスト) を返す。運賃抽出を事業者ごとに
    複数回行うため（対象ターミナル分・シャード分・やまびこ号分）、
    CSV再解析を避ける。"""
    price_by_fare = {}
    for r in rows(files, "fare_attributes.txt"):
        try:
            price = int(float(r["price"]))
        except Exception:
            continue
        if r.get("fare_id"):
            price_by_fare[r["fare_id"]] = price
    return price_by_fare, rows(files, "fare_rules.txt")


def extract_fares(files, anchor_stop_ids, serving_route_ids, tables=None):
    """fare_attributes/fare_rules から (route_id, 乗車停留所) -> {降車停留所: 価格} を抽出。
    origin が対象ターミナルのポールで、route がターミナルに停まる便を持つものだけ。
    同一三つ組に異なる価格がある場合はその三つ組を破棄する（推測で選ばない）。"""
    price_by_fare, fare_rules = tables if tables is not None else fare_tables(files)
    if not price_by_fare:
        return {}
    acc = {}
    conflicts = set()
    for r in fare_rules:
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


def extract_fares_for_poles(files, route_ids_by_pole, tables=None):
    """シャード運賃用: origin ポールごとに、そのポールに当日停車する
    route の fare_rules だけを抽出する。戻り値は extract_fares と同じ
    {"<route_id>|<origin>": {<dest>: 価格}}。同一三つ組に異なる価格が
    ある場合はその三つ組を破棄する（推測で選ばない）。"""
    price_by_fare, fare_rules = tables if tables is not None else fare_tables(files)
    if not price_by_fare:
        return {}
    acc = {}
    conflicts = set()
    for r in fare_rules:
        origin = r.get("origin_id") or ""
        route_id = r.get("route_id") or ""
        if route_id not in route_ids_by_pole.get(origin, ()):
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


def load_reference_extra_routes():
    """復路・新規路線（B&Sみやざき号・フェニックス号）の公式時刻表データ。

    reference_return_data.json（他路線の復路）と
    reference_new_routes.json（B&Sみやざき号・フェニックス号両方向）。
    形式: routes[{idKey, routeLabel, headsign, source, notes,
    faresByOrigin, trips[{pattern, op, operatorRule,
    stops[{n,t,b}]}]}]。pattern は daily / weekday / weekend /
    friday-sunday-holiday / dates:YYYY-MM-DD,... / except:...。
    """
    here = os.path.dirname(os.path.abspath(__file__))
    routes = []
    for fname in ("reference_return_data.json",
                  "reference_new_routes.json"):
        path = os.path.join(here, fname)
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as f:
            routes.extend(json.load(f).get("routes") or [])
    return routes


def extra_route_pattern_ok(pattern, target, id_key=None):
    weekend = is_weekend_pattern(target)
    if id_key == "nishitetsu-hinokuni-return":
        # ひのくに号復路も往路参考行と同じく、年末年始
        # （12/29〜1/3）は土日祝パターンを強制する。12/31・1/1の
        # 復路欠便割当は未確定のため土日祝セットを表示する。
        # 従来はこの強制が無く、平日の12/29〜31に平日セットが
        # 出ていた（2026-12-31修正）。
        weekend = weekend or target.strftime("%Y%m%d") in \
            HINOKUNI_YEAR_END_WEEKEND_DATES
    if pattern in (None, "daily"):
        return True
    if pattern == "weekday":
        return not weekend
    if pattern == "weekend":
        return weekend
    if pattern == "friday-sunday-holiday":
        return target.weekday() == 4 or weekend
    if pattern.startswith("dates:"):
        return target.isoformat() in pattern[6:].split(",")
    if pattern.startswith("except:"):
        return target.isoformat() not in pattern[7:].split(",")
    return True


def extra_route_operator(route, trip, target, bt):
    rule = trip.get("operatorRule") or route.get("operatorRule")
    if rule == "kirishima-return":
        # 鹿児島本港08:45発・10:45発は月ごとに鹿児島交通／南国交通が
        # 交替（2026年12月は08:45=南国、10:45=鹿児島。公式注記）。
        odd_month = target.month % 2 == 1
        kagoshima = (not odd_month) if bt == "10:45" else odd_month
        return "kagoshima" if kagoshima else "nangoku"
    if rule == "sunrise-return":
        # 同日の熊本発（往路）とは反対の会社が京都・大阪発を担当
        # （翌日折り返し）。target は出発日を渡す。
        return "kintetsu" if sunrise_operator(target) == "sankobus" else "sankobus"
    if rule == "sunrise":
        return sunrise_operator(target)
    return trip.get("op") or route.get("op") or "sankobus"


def build_reference_canonical(target, yamabiko_gtfs_present=False):
    """任意停留所用の参考行「正本」一覧を生成する。

    data.json 用の build_reference_trips は桜町BT版と熊本駅前版を
    別々に持つ（各ターミナルでは seq のポールで絞るため重複しない）
    が、任意停留所では同一便が二重に出てしまうため、こちらは
    桜町BT版（reference_data.json routes）の停車列を正本とし、
    熊本駅前版は同一便の別表現として使わない（駅前停車は正本の
    停車列に含まれる。きりしま号14:30・16:30発のように駅前に
    停まらない便は正本にも駅前が無い）。日付パターン判定
    （平日/土日祝・ひのくに号年末年始・運航会社交代・復便）は
    build_reference_trips の桜町BT版と同一。
    あわせて光の森産交発着ひのくに号（reference_stops.json）と
    熊学ライナー往路・復路（kumagaku_liner.json）を含める。
    熊学ライナー往路は公式PDFに途中停留所時刻が無く直行のため
    熊本駅前のみ、復路は熊本学園大学構内発時刻のみ公表で
    水道町（降車のみ）・熊本駅前着の時刻は無い（推測しない）。

    各要素: {idBase, idKey, op, route, routeFull, dest, headsign,
             originSec, badge, note?,
             faresBt, faresEk, faresByOrigin, yamabikoGtfsFares,
             stops: [{n, t(秒|None), b, pole|None, pass?, mark?,
                      nextDay?}]}
    pole は reference_stops.json の対応表で解決した GTFS ポール
    （益城・人吉IC・八代IC・新八代駅（東口）は GTFS に無いため
    公式情報から作った自作停留所 ref-mashiki / ref-hitoyoshi-ic /
    ref-yatsushiro-ic / ref-shinyatsushiro のポール。syntheticStops
    参照）。
    対応表に無い停留所名は pole=None で、任意停留所表示には出ない
    （大野インターは大分県内の県外バス停、八代IC は今回対象外。
    reference_stops.json の unmappedNotes 参照）。
    """
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "reference_data.json"), encoding="utf-8") as f:
        refdata = json.load(f)
    with open(os.path.join(here, "reference_data_ekimae.json"), encoding="utf-8") as f:
        ekdata = json.load(f)
    refstops = reference_stops_data()
    stop_pole = refstops["stopPole"]
    ymd = target.strftime("%Y%m%d")
    weekend = is_weekend_pattern(target)
    hinokuni_weekend = weekend or ymd in HINOKUNI_YEAR_END_WEEKEND_DATES
    out = []

    # --- 都市間高速バス（桜町BT版を正本とする） ---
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
            badge = service_badge_reference(
                id_key, trip["bt"], [s["n"] for s in trip["stops"]])
            stops = []
            for s in trip["stops"]:
                if s["n"] == "熊本桜町バスターミナル":
                    pole = route["stopId"]
                else:
                    pole = stop_pole.get(s["n"])
                stops.append({"n": s["n"], "t": hhmm_to_sec(s.get("t")),
                              "b": s.get("b"), "pole": pole})
            ek_fares = ekdata["ekimaeFares"].get(id_key) or (
                ekdata["ekimaeFares"].get("oita-yamabiko")
                if id_key == "sanko-yamabiko" else None) or {}
            out.append({
                "idBase": f"ref-{id_key}-{ymd}-{trip['bt'].replace(':', '')}",
                "idKey": id_key,
                "op": op,
                "route": ref_short_route(label, badge),
                "routeFull": label,
                "dest": route["headsign"],
                "headsign": route["headsign"],
                "originSec": stops[0]["t"],
                "badge": badge,
                "faresBt": route.get("fares") or {},
                "faresEk": ek_fares,
                "faresByOrigin": refstops["faresByOrigin"].get(id_key) or {},
                "yamabikoGtfsFares": id_key in ("oita-yamabiko", "sanko-yamabiko"),
                "stops": stops,
            })

    # --- 光の森産交発着ひのくに号 ---
    hikari = refstops["hikarinomori"]
    hikari_weekend = weekend or "20261229" <= ymd <= "20270103"
    for trip in hikari["trips"]:
        if trip["pattern"] == "weekday" and hikari_weekend:
            continue
        if trip["pattern"] == "weekend" and not hikari_weekend:
            continue
        outbound = trip["direction"] == "outbound"
        label = ("ひのくに号：光の森産交 → 西鉄天神高速バスターミナル"
                 if outbound else
                 "ひのくに号：西鉄天神高速バスターミナル → 光の森産交")
        stops = [{"n": s["n"], "t": hhmm_to_sec(s["t"]), "b": s["b"],
                  "pole": s["pole"]} for s in trip["stops"]]
        out.append({
            "idBase": (f"ref-{hikari['idKey']}-{ymd}-"
                       f"{trip['stops'][0]['t'].replace(':', '')}"),
            "idKey": hikari["idKey"],
            "op": "sankobus",
            "route": "ひのくに号",
            "routeFull": label,
            "dest": stops[-1]["n"],
            "headsign": stops[-1]["n"],
            "originSec": stops[0]["t"],
            "badge": None,
            "faresBt": {},
            "faresEk": {},
            "faresByOrigin": hikari["faresByOrigin"],
            "yamabikoGtfsFares": False,
            "stops": stops,
        })

    # --- 復路（他路線）・B&Sみやざき号・フェニックス号 ---
    # 任意停留所ページ用の正本のみ（ターミナル発車標には出さない）。
    # ポール対応は復路用 stopPoleReturn（熊本方面行きポール）を優先し、
    # 無ければ往路用 stopPole を使う。時刻が無い停留所（t=null）は
    # 非停車として正本に含めない。
    stop_pole_return = refstops.get("stopPoleReturn") or {}
    for route in load_reference_extra_routes():
        id_key = route["idKey"]
        is_return = id_key.endswith("-return")
        for trip in route.get("trips") or []:
            # サンライズ号復路は前日夕方出発・当日朝到着のため、
            # 到着日（target）の正本として前日出発分を入れる
            dep_date = (target - datetime.timedelta(days=1)
                        if route.get("arrivalNextDay") else target)
            if not extra_route_pattern_ok(trip.get("pattern"), dep_date,
                                          id_key):
                continue
            stops_in = [st for st in trip.get("stops") or []
                        if st.get("t")]
            if len(stops_in) < 2:
                continue
            bt = stops_in[0]["t"]
            op = extra_route_operator(route, trip, dep_date, bt)
            label = route.get("routeLabel") or id_key
            badge = trip.get("badge") or service_badge_reference(
                id_key, bt, [st["n"] for st in stops_in])
            stops = []
            for st in stops_in:
                if st["n"] == "熊本桜町バスターミナル":
                    pole = "100002_5"
                elif is_return:
                    pole = (stop_pole_return.get(st["n"])
                            or stop_pole.get(st["n"]))
                else:
                    pole = stop_pole.get(st["n"])
                sec = hhmm_to_sec(st.get("t"))
                if route.get("arrivalNextDay") and sec is not None \
                        and sec >= 86400:
                    sec -= 86400  # 翌朝到着は到着日の時刻で表示
                stops.append({"n": st["n"], "t": sec,
                              "b": st.get("b"), "pole": pole})
            fares_by_origin = route.get("faresByOrigin") or {}
            out.append({
                "idBase": f"ref-{id_key}-{ymd}-{bt.replace(':', '')}",
                "idKey": id_key,
                "op": op,
                "route": ref_short_route(label, badge),
                "routeFull": label,
                "dest": route.get("headsign"),
                "headsign": route.get("headsign"),
                "originSec": stops[0]["t"],
                "badge": badge,
                "faresBt": fares_by_origin.get(
                    "熊本桜町バスターミナル") or {},
                "faresEk": fares_by_origin.get("熊本駅前") or {},
                "faresByOrigin": fares_by_origin,
                "yamabikoGtfsFares": False,
                "stops": stops,
            })

    # --- 熊学ライナー（往路・復路） ---
    with open(os.path.join(here, "kumagaku_liner.json"), encoding="utf-8") as f:
        kuma = json.load(f)
    service = kumagaku_service_type(target, kuma)
    if service is not None:
        outbound = kuma["outbound"]
        for t in outbound[service]:
            sec = hhmm_to_sec(t)
            out.append({
                "idBase": f"ref-kumagaku-liner-{ymd}-{t.replace(':', '')}",
                "idKey": "kumagaku-liner",
                "op": kuma["operator"],
                "route": kuma["name"],
                "routeFull": (f"{kuma['name']}（{kuma['routeCode']}）："
                              f"{outbound['from']} → {outbound['to']}"),
                "dest": outbound["to"],
                "headsign": outbound["to"],
                "originSec": sec,
                "badge": None,
                "faresBt": {},
                "faresEk": {outbound["to"]: kuma["fareAdult"]},
                "faresByOrigin": {},
                "yamabikoGtfsFares": False,
                "stops": [
                    {"n": outbound["from"], "t": sec, "b": "pickup",
                     "pole": outbound["fromStopId"]},
                    {"n": outbound["to"], "t": None, "b": "dropoff",
                     "pole": None},
                ],
            })
        inbound = kuma["inbound"]
        for t in inbound[service]:
            sec = hhmm_to_sec(t)
            out.append({
                "idBase": f"ref-kumagaku-liner-inbound-{ymd}-{t.replace(':', '')}",
                "idKey": "kumagaku-liner-inbound",
                "op": kuma["operator"],
                "route": kuma["name"],
                "routeFull": (f"{kuma['name']}（{kuma['routeCode']}）："
                              f"{inbound['from']} → {inbound['to']}"),
                "dest": inbound["to"],
                "headsign": inbound["to"],
                "originSec": sec,
                "badge": None,
                "note": f"{inbound['from']} {t}発（到着時刻は公表なし）",
                "faresBt": {},
                "faresEk": {},
                "faresByOrigin": {},
                "yamabikoGtfsFares": False,
                "stops": [
                    {"n": inbound["from"], "t": sec, "b": "pickup",
                     "pole": None},
                    # 水道町の乗り場ポールは公式資料で確定できないため
                    # 基礎IDのみで表す（スペース版と同じ扱い）。
                    {"n": "水道町", "t": None, "b": "dropoff",
                     "pole": "100004"},
                    {"n": inbound["to"], "t": None, "b": "dropoff",
                     "pole": outbound["fromStopId"]},
                ],
            })
    return out


def reference_fares_for_origin(canon, stop, yamabiko_fares_by_pole):
    """正本便の乗車停留所 stop から見た運賃表 {降車停留所名: 円}。
    桜町BT発は公式運賃表（reference_data.json）、熊本駅前発は
    reference_data_ekimae.json、途中停留所発は公式運賃表の途中行
    （reference_stops.json）。やまびこ号の途中発だけ産交GTFS
    fare_rules（yamabiko_fares_by_pole: {originポール: {降車名: 円}}）。
    公表が無い区間は含めない（差し引き等の推測はしない）。"""
    if stop["n"] == "熊本桜町バスターミナル":
        return canon["faresBt"]
    if stop["n"] == EKIMAE_STOP_NAME:
        return canon["faresEk"]
    if canon["yamabikoGtfsFares"]:
        return yamabiko_fares_by_pole.get(stop["pole"]) or {}
    return canon["faresByOrigin"].get(stop["n"]) or {}


def build_reference_replicas(canonical, in_pref_bases,
                             yamabiko_fares_by_pole):
    """正本便を県内の停車停留所ごとに複製する。
    戻り値: [(trip_obj, 基礎ID, departure)]。departure の trip
    （trips-all 内 index）は呼び出し側で付ける。
    複製は現行 data.json の参考行形式（seq は乗車ポールの1件のみ、
    詳細は ref）で、id に -@<基礎ID> を付けて一意化し、ref.bi を
    その停留所に合わせ、ref.stops の運賃をその乗車地から再計算する。
    降車専用・終点到着の複製には np=[1] を付け、既定の発車案内に
    出ないようにする（着表示用）。県外停留所分は複製しない
    （シャードが県内のみのため）。時刻公表の無い停留所
    （熊学ライナー復路の水道町・熊本駅前）は seq/depSec に始発発車
    秒を入れ（並び順用）、ref.stops の t は null のまま、note に
    始発発車と公表なしを明記する。"""
    out = []
    for canon in canonical:
        stops = canon["stops"]
        for i, stop in enumerate(stops):
            pole = stop["pole"]
            if not pole:
                continue
            base = parent_of(pole)
            # 植木ＩＣの参考行（西鉄ひのくに号）は高速バス乗り場へ
            if base == "101378":
                pole = "101378_3"
            if base not in in_pref_bases:
                continue
            terminal = i == len(stops) - 1
            arrival = terminal or stop["b"] == "dropoff"
            sec = stop["t"] if stop["t"] is not None else canon["originSec"]
            fares = reference_fares_for_origin(
                canon, stop, yamabiko_fares_by_pole)
            ref_stops = []
            for j, s in enumerate(stops):
                o = {"n": s["n"], "t": s["t"], "b": s["b"]}
                if s.get("pass"):
                    o["pass"] = True
                if s.get("mark"):
                    o["mark"] = s["mark"]
                if s.get("nextDay"):
                    o["nextDay"] = True
                if (j > i and not s.get("pass")
                        and s.get("mark") != "no_dropoff"
                        and s["n"] in fares):
                    o["fare"] = fares[s["n"]]
                ref_stops.append(o)
            trip_obj = {
                "id": f"{canon['idBase']}-@{base}",
                "op": canon["op"],
                "route": canon["route"],
                "routeFull": canon["routeFull"],
                "dest": canon["dest"],
                "headsign": canon["headsign"],
                "origin": canon["originSec"],
                "seq": [[pole, 1, sec]],
                "ref": {"bi": i, "stops": ref_stops},
            }
            if canon.get("note"):
                trip_obj["ref"]["note"] = canon["note"]
            if canon["badge"]:
                trip_obj["badge"] = {pole: canon["badge"]}
            if arrival:
                trip_obj["np"] = [1]
            departure = {
                "idx": 0,
                "stopId": pole,
                "seq": 1,
                "depSec": sec,
                "pickup": not arrival,
                "terminal": terminal,
            }
            if arrival and stop["t"] is not None:
                departure["arrSec"] = sec
            out.append((trip_obj, base, departure))
    return out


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
    ap.add_argument("--skip-ranking", action="store_true",
                    help="ranking.json を書かない（prev/ 前運行日分用）")
    args = ap.parse_args()

    if args.date:
        target = datetime.date.fromisoformat(args.date)
    else:
        now = datetime.datetime.now(JST)
        target = service_date_now(now)
        if 2 <= now.hour < 4:
            # 翌運行日分の先行デプロイで前運行日分が消えると、
            # 04:00になるまで発車済みの便が見られなくなる。
            # 前運行日分一式を prev/ へ併せて生成し、フロントは
            # 04:00前は prev/ を表示する。前運行日分の生成に
            # 失敗しても翌運行日分の生成・デプロイは止めない
            # （その場合は従来の04:00前表示にフォールバックする）。
            prev_date = operating_date_now(now)
            prev_out = os.path.join(
                os.path.dirname(os.path.abspath(args.out)),
                "prev", "data.json")
            cmd = [sys.executable, os.path.abspath(__file__),
                   "--date", prev_date.isoformat(),
                   "--out", prev_out,
                   "--feeds-dir", args.feeds_dir]
            cmd.append("--skip-ranking")
            if args.download:
                cmd.append("--download")
            print(f"[prev] 前運行日分 {prev_date} を {prev_out} へ生成",
                  file=sys.stderr)
            result = subprocess.run(cmd)
            if result.returncode != 0:
                print(f"[prev] 前運行日分の生成に失敗 "
                      f"(exit {result.returncode})。翌運行日分のみ続行",
                      file=sys.stderr)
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
    # --- 任意停留所用（stops-index / trips-all / シャード） ---
    all_trip_objs = []    # trips-all の GTFS 便（参考行複製は後段で追加）
    stop_names_all = {}   # trips-all 登場ポール名
    stop_coords_all = {}  # trips-all 登場ポール座標 [緯度*1e5, 経度*1e5]
    pole_info = {}        # ポール -> {name, lat, lon, platform, ops:set}
    kana_by_name = {}     # 停留所名 -> かな読み（translations ja-Hrkt）
    shard_departures = {}  # 基礎ID -> [departure, ...]（県内分のみ後段で絞る）
    shard_fares = {}      # 基礎ID -> {"<op>:<rid>|<pole>": {dest: 円}}
    count_by_base = {}    # 基礎ID -> 当日乗車可能便数（GTFS＋参考行）
    pole_route_codes = {}  # ポール -> {(事業者, 系統コード)}（全便、近接乗り場判定用）
    pole_excluded_codes = {}  # ポール -> 空港リムジン・都市間バス分（同上）
    pole_dir_evidence = {}  # ポール -> [上り証拠便数, 下り証拠便数]（全便）
    pole_sakura_distances = {}  # ポール -> [桜町までのseq差]（全便）
    yamabiko_fares_by_pole = {}  # やまびこ号途中発運賃（産交 fare_rules）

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
            # 任意停留所索引用: 全ポールを事業者横断で束ねる
            # （stop_id は4事業者共通体系、名前・座標は一致する）
            info = pole_info.get(r["stop_id"])
            if info is None:
                try:
                    lat_f = float(r.get("stop_lat"))
                    lon_f = float(r.get("stop_lon"))
                except (TypeError, ValueError):
                    lat_f = lon_f = None
                if lat_f == 0 or lon_f == 0:
                    lat_f = lon_f = None
                info = pole_info[r["stop_id"]] = {
                    "name": r.get("stop_name", ""),
                    "lat": lat_f, "lon": lon_f,
                    "platform": r.get("platform_code", "") or "",
                    "ops": set(),
                }
            # 乗り場番号（platform_code）は事業者によって有無が
            # 割れる場合があるため、最初に見つけた事業者の値で
            # 補う（番号付き乗り場の記号は「水1」のように頭1文字＋
            # 番号にするため、欠けると「水A」になる。
            # ユーザー指示2026-12-31）
            if not info.get("platform") and r.get("platform_code"):
                info["platform"] = r["platform_code"]
            info["ops"].add(op)
        # かな読み（translations.txt の ja-Hrkt。trans_id は停留所名）
        for r in rows(files, "translations.txt"):
            if r.get("lang") == "ja-Hrkt" and r.get("trans_id"):
                kana = (r.get("translation") or "").strip()
                if kana and r["trans_id"] not in kana_by_name:
                    kana_by_name[r["trans_id"]] = kana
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
        center_range = {}  # trip_id -> [中心停留所の最小seq, 最大seq]
        sakura_seqs = {}  # trip_id -> [桜町BTのseq]（上り／下り判定用）
        # スラッシュ併記便の停車列（系統集合は区間コードで
        # 集めるため後段処理）
        slash_seq = {}
        stop_time_rows = rows(files, "stop_times.txt")
        for r in stop_time_rows:
            tid = r["trip_id"]
            if tid in trips_all:
                # 近接乗り場判定用: 乗り場ごとに停車する系統コードを
                # 集める（全便分。方向・パターン違いは同じ系統コード）。
                # 空港リムジン・都市間バスは判定から除くため集めない
                # （ユーザー指示2026-12-31。水道町中心で通町筋を
                # 併記しない）。乗り場再構成対象は後段で再構成
                # ポールへ振り分ける。スラッシュ併記便は区間で
                # 有効なコードが変わるため、併記文字列のままでは
                # 集めず後段で区間コードに解決して集める
                # （ユーザー指摘2026-12-31）
                code = route_code.get(trips_all[tid]["route_id"], "")
                if "/" in code:
                    slash_seq.setdefault(tid, []).append(r)
                if ("/" not in code
                        and parent_of(r["stop_id"])
                        not in RECONSTRUCTED_BASES):
                    target_codes = (
                        pole_excluded_codes
                        if is_airport_or_intercity_route(
                            code,
                            route_long.get(trips_all[tid]["route_id"], ""),
                            route_parent.get(
                                trips_all[tid]["route_id"], ""))
                        else pole_route_codes)
                    target_codes.setdefault(r["stop_id"], set()).add(
                        (op, code or trips_all[tid]["route_id"]))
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
                if parent_of(r["stop_id"]) == "100002":
                    sakura_seqs.setdefault(tid, []).append(sq)
                if parent_of(r["stop_id"]) in TARGET_PARENTS:
                    cr = center_range.get(tid)
                    if cr is None:
                        center_range[tid] = [sq, sq]
                    else:
                        cr[0] = min(cr[0], sq)
                        cr[1] = max(cr[1], sq)
            t = trips.get(tid)
            if t is None:
                continue
            seq.setdefault(tid, []).append(r)
        # 上り／下り証拠（全便）: 停車後に中心を通り前を通らない便は
        # 上り証拠、停車前に中心を通り後を通らない便は下り証拠。
        # 中心を前後とも通る便・通らない便は証拠にしない。
        # あわせて、証拠判定できない2ポール停留所の判定用に、停車後
        # に桜町BTへ着くまでの stop_sequence 差（バス停数）を集める。
        for r in stop_time_rows:
            if parent_of(r["stop_id"]) in TARGET_PARENTS:
                continue
            sq = int(r["stop_sequence"])
            sakura_after = [x for x in sakura_seqs.get(r["trip_id"], [])
                            if x > sq]
            if sakura_after:
                pole_sakura_distances.setdefault(
                    r["stop_id"], []).append(min(sakura_after) - sq)
            cr = center_range.get(r["trip_id"])
            if cr is None:
                continue
            earlier = cr[0] < sq
            later = cr[1] > sq
            if earlier == later:
                continue
            ev = pole_dir_evidence.setdefault(r["stop_id"], [0, 0])
            ev[0 if later else 1] += 1
        # 乗り場再構成対象の系統コードは、再構成ポールごとに集める
        # （近接乗り場判定で乗り場単位の系統集合を使うため）
        for r in stop_time_rows:
            base = parent_of(r["stop_id"])
            if base not in RECONSTRUCTED_BASES:
                continue
            trow_all = trips_all.get(r["trip_id"])
            info = cat_info.get(r["trip_id"])
            if trow_all is None or info is None:
                continue
            pole = classify_reconstructed_pole(
                base,
                route_code.get(trow_all["route_id"], ""),
                route_long.get(trow_all["route_id"], ""),
                trow_all.get("trip_headsign", ""),
                stops.get(info[0]["stop_id"], ""),
                stops.get(info[1]["stop_id"], ""),
                r.get("pickup_type"),
                int(r["stop_sequence"])
                >= int(info[1]["stop_sequence"]),
                op=op, pole_id=r["stop_id"])
            if pole:
                code = route_code.get(trow_all["route_id"], "")
                # 空港リムジン・都市間バスは近接判定から除く
                # （ユーザー指示2026-12-31）。スラッシュ併記便は
                # 後段で区間コードに解決して集める
                if "/" not in code:
                    target_codes = (
                        pole_excluded_codes
                        if is_airport_or_intercity_route(
                            code,
                            route_long.get(trow_all["route_id"], ""),
                            route_parent.get(trow_all["route_id"], ""))
                        else pole_route_codes)
                    target_codes.setdefault(pole, set()).add(
                        (op, code or trow_all["route_id"]))
        # スラッシュ併記便の系統集合は、停車位置の区間で有効な
        # コードで集める（併記文字列のままだと、中心を通る便でも
        # 区間コードが違う相手乗り場で「中心を通らない路線」に
        # 数えられたり、その逆になったりする）
        for tid, srows in slash_seq.items():
            trow_all = trips_all[tid]
            code = route_code.get(trow_all["route_id"], "")
            if is_airport_or_intercity_route(
                    code, route_long.get(trow_all["route_id"], ""),
                    route_parent.get(trow_all["route_id"], "")):
                for r in srows:
                    pole_excluded_codes.setdefault(
                        r["stop_id"], set()).add((op, code))
                continue
            srows.sort(key=lambda r: int(r["stop_sequence"]))
            stop_ids = [r["stop_id"] for r in srows]
            segments = slash_route_segments(op, code, stop_ids)
            if not segments:
                continue
            for i, r in enumerate(srows):
                resolved = segments[0][1]
                for start, seg_code in segments:
                    if i >= start:
                        resolved = seg_code
                base = parent_of(r["stop_id"])
                pole = r["stop_id"]
                if base in RECONSTRUCTED_BASES:
                    pole = classify_reconstructed_pole(
                        base, code,
                        route_long.get(trow_all["route_id"], ""),
                        trow_all.get("trip_headsign", ""),
                        stops.get(stop_ids[0], ""),
                        stops.get(stop_ids[-1], ""),
                        r.get("pickup_type"), i == len(srows) - 1,
                        op=op, pole_id=r["stop_id"]) or pole
                pole_route_codes.setdefault(pole, set()).add(
                    (op, resolved))
        del stop_time_rows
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
        parsed = []  # (trip_obj, entries, trow, hit) — via/badgeは後段で付ける
        route_ids_by_pole = {}  # ポール -> 当日停車 route_id 集合（シャード運賃用）
        for tid, trow in trips.items():
            entries = seq.get(tid)
            if not entries:
                continue
            entries.sort(key=lambda r: int(r["stop_sequence"]))
            # 産交深夜バス（2026年12月限定）は公式運行日8日間のみ。
            # GTFSの土曜ダイヤ割り当て（2026-12-29等）で運行日に
            # 入ってしまう分は、表示・ランキング・任意停留所とも
            # 抑制する（SANKO_LATE_NIGHT_DATES_202612 参照）。
            if (op == "sankobus"
                    and target.year == 2026 and target.month == 12
                    and target not in SANKO_LATE_NIGHT_DATES_202612
                    and is_late_night_route(
                        route_long.get(trow["route_id"], ""))):
                continue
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
            ranking_stop_names = [stops.get(r["stop_id"], "")
                                  for r in entries]
            ranking_vp = [r_stops[j][1] for j in ranking_via_stop_indices(
                route_long.get(trow["route_id"], ""), ranking_stop_names)]
            # 経由地表示の道路名・地区名（言葉そのものを経路表記
            # 候補にする用。K5-1東バイパス例外含む）
            ranking_vw = ranking_via_words(
                route_long.get(trow["route_id"], ""), ranking_stop_names)
            ranking_trips[f"{op}:{tid}"] = {
                "r": ranking_label,
                "rr": route_code.get(trow["route_id"], ""),
                **({"bd": ranking_badge} if ranking_badge else {}),
                **({"vp": ranking_vp} if ranking_vp else {}),
                **({"vw": ranking_vw} if ranking_vw else {}),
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
            built = []
            arr_diff = {}
            no_pickup = []
            no_dropoff = []
            for ei, r in enumerate(entries):
                sid = r["stop_id"]
                # trips-all 用: 登場する全ポールの名前・座標
                stop_names_all[sid] = stops.get(
                    sid, stop_names_all.get(sid, ""))
                lat, lon = stop_coords.get(sid, (None, None))
                try:
                    key = (round(float(lat) * 100000),
                           round(float(lon) * 100000))
                except (TypeError, ValueError):
                    key = (0, 0)
                if key != (0, 0):
                    stop_coords_all[sid] = [key[0], key[1]]
                if hit:
                    stop_names[sid] = stops.get(sid, stop_names.get(sid, ""))
                    # 便詳細の現在位置（停車中／走行中）判定用に、登場する
                    # 停留所の座標だけを data.json へ同梱する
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
                if hit and parent in TARGET_PARENTS:
                    anchor_stop_ids.add(sid)
                    # のりば一覧は乗車可能な発車便のあるのりばのみ
                    # （最終停車・乗車不可のみの降車専用のりばは載せない）
                    pc = sid.rsplit("_", 1)[-1]
                    if (pc.isdigit() and ei < len(entries) - 1
                            and r.get("pickup_type") != "1"):
                        platforms[parent].add(pc)
                # シャード運賃用: そのポールに当日停車する route
                route_ids_by_pole.setdefault(sid, set()).add(trow["route_id"])
            dest_name = stops.get(entries[-1]["stop_id"], "") or trow.get("trip_headsign", "")
            raw = route_code.get(trow["route_id"], "")
            long_name = route_long.get(trow["route_id"], "")
            # trips-all の系統表示: スラッシュ併記便は区間ごとの
            # コードを routeSplit（[[開始index, コード], ...]）に
            # 持ち、フロントは乗車位置の区間コードを表示する
            # （ユーザー指摘2026-12-31。従来は熊本駅前だけ西側
            # コードに解決し、それ以外の西側停留所では東側コードが
            # 出ていた）。route / routeWest は区間解決できない
            # 場合と旧データ互換のフォールバックとして残す。
            route_other = display_route(raw, long_name, dest_name, "")
            route_west = display_route(raw, long_name, dest_name, "100339")
            trip_obj = {
                "id": f"{op}:{tid}",
                "op": op,
                "rid": trow["route_id"],
                "route": route_other,
                "raw": raw,
                "dest": dest_name,
                "headsign": trow.get("trip_headsign", ""),
                "origin": built[0][2],
                "seq": built,
                # 行先表示の区間判定用（島崎保田窪線の特定）。
                # destSplit を付けた後に取り除き、出力には含めない
                "_parentRoute": route_parent.get(trow["route_id"], ""),
            }
            if route_west != route_other:
                trip_obj["routeWest"] = route_west
            route_split = slash_route_segments(
                op, raw, [e[0] for e in built])
            if route_split and (len(route_split) > 1
                                 or route_split[0][1] != route_other):
                trip_obj["routeSplit"] = route_split
            if is_late_night_route(long_name):
                trip_obj["lateNight"] = True
            if arr_diff:
                trip_obj["arr"] = arr_diff
            if no_pickup:
                trip_obj["np"] = no_pickup
            if no_dropoff:
                trip_obj["nd"] = no_dropoff
            parsed.append((trip_obj, entries, trow, bool(hit)))
            if hit and op == "toshibus" and re.fullmatch(r"O\d-0", raw or ""):
                loop_trips.append({
                    "id": trip_obj["id"], "raw": raw, "seq": built,
                    "arr": arr_diff, "service_id": trow["service_id"],
                })
            if hit:
                kept_route_ids.add(trow["route_id"])
                kept += 1
                # 発車本数（対象停留所での乗車可能な停車回数。最終停車は到着のみなので除く）
                for i, e in enumerate(built):
                    parent = e[0].split("_")[0]
                    if parent in TARGET_PARENTS and i < len(built) - 1 and e[1] not in no_pickup:
                        dep_count[parent] += 1
        # --- 経由地・種別バッジ（乗車ポールごと） ---
        # trips-all 用に全ポール分を解決し、data.json 用には対象
        # ターミナルのポール分だけを切り出す（従来と同一内容）。
        op_name = OPERATOR_INFO[op]["name"]
        for trip_obj, entries, trow, hit in parsed:
            long_name = route_long.get(trow["route_id"], "")
            headsign = trow.get("trip_headsign", "")
            names_seq = tuple(stops.get(r["stop_id"], "") for r in entries)
            via = {}
            via_at = {}
            badge = {}
            for i, r in enumerate(entries):
                sid = r["stop_id"]
                if i >= len(entries) - 1 or r.get("pickup_type") == "1":
                    continue
                parent = sid.split("_")[0]
                anchor = ("sakuramachi" if parent == "100002"
                          else "ekimae" if parent == "100339" else None)
                v = compute_via_cached(long_name, headsign, names_seq, i, anchor)
                if v:
                    via[sid] = v
                    via_at[sid] = compute_via_at_cached(
                        long_name, headsign, names_seq, i, anchor)
                b = service_badge_cached(long_name, headsign, names_seq, i, op_name)
                if b:
                    badge[sid] = b
            if via:
                trip_obj["via"] = via
            if badge:
                trip_obj["badge"] = badge
            trip_index = len(all_trip_objs)
            all_trip_objs.append(trip_obj)
            # シャード発車一覧（降車専用・終点到着も含める。既定除外と
            # 切替表示はフロント側）と当日乗車可能便数
            for i, r in enumerate(entries):
                sid = r["stop_id"]
                base = parent_of(sid)
                terminal = i == len(entries) - 1
                pickup = not terminal and r.get("pickup_type") != "1"
                # 乗り場再構成対象は実態の乗り場へ振り分ける
                # （便の停車列 seq はGTFSポールのまま。RT対応付けは
                # stop_sequence キーのため影響しない）
                if base in RECONSTRUCTED_BASES:
                    sid = classify_reconstructed_pole(
                        base, trip_obj["raw"], long_name, headsign,
                        stops.get(entries[0]["stop_id"], ""),
                        stops.get(entries[-1]["stop_id"], ""),
                        r.get("pickup_type"), terminal,
                        op=op, pole_id=r["stop_id"]) or sid
                departure = {
                    "trip": trip_index,
                    "idx": i,
                    "stopId": sid,
                    "seq": int(r["stop_sequence"]),
                    "depSec": trip_obj["seq"][i][2],
                    "pickup": pickup,
                    "terminal": terminal,
                }
                arr = parse_hms(r.get("arrival_time"))
                if arr is not None and arr != departure["depSec"]:
                    departure["arrSec"] = arr
                # 経由地・バッジは trips-all の便辞書ではなく
                # シャード発車レコードへ持たせる（trips-all 軽量化）。
                # via/badge のキーはGTFSポールのため元のIDで引く
                if via.get(r["stop_id"]):
                    departure["via"] = via[r["stop_id"]]
                    # 方面表示の分岐距離判定用（経由地までの
                    # 停留所数。対応付けできない経由地は null）
                    departure["viaAt"] = via_at[r["stop_id"]]
                if badge.get(r["stop_id"]):
                    departure["badge"] = badge[r["stop_id"]]
                shard_departures.setdefault(base, []).append(departure)
                if pickup:
                    count_by_base[base] = count_by_base.get(base, 0) + 1
            if hit:
                # data.json 用: 系統は「最初に停まる対象停留所」で
                # 確定させ（従来通り）、via/badge は対象ポール分のみ
                first_parent = next(
                    (e[0].split("_")[0] for e in trip_obj["seq"]
                     if e[0].split("_")[0] in TARGET_PARENTS), "100339")
                data_obj = dict(trip_obj)
                data_obj.pop("routeWest", None)
                data_obj["route"] = display_route(
                    trip_obj["raw"], long_name, trip_obj["dest"], first_parent)
                data_via = {k: v for k, v in via.items()
                            if parent_of(k) in TARGET_PARENTS}
                data_badge = {k: v for k, v in badge.items()
                              if parent_of(k) in TARGET_PARENTS}
                if data_via:
                    data_obj["via"] = data_via
                else:
                    data_obj.pop("via", None)
                if data_badge:
                    data_obj["badge"] = data_badge
                else:
                    data_obj.pop("badge", None)
                all_trips.append(data_obj)
        # --- 運賃（対象便分のみ） ---
        tables = fare_tables(files)
        fares = extract_fares(files, anchor_stop_ids, kept_route_ids, tables)
        for key, destmap in fares.items():
            all_fares[f"{op}:{key}"] = destmap
        # --- シャード運賃（乗車ポールに当日停車する route 分） ---
        pole_fares = extract_fares_for_poles(files, route_ids_by_pole, tables)
        for key, destmap in pole_fares.items():
            origin_pole = key.rsplit("|", 1)[-1]
            shard_fares.setdefault(parent_of(origin_pole), {})[
                f"{op}:{key}"] = destmap
            # 乗り場再構成対象は、便詳細の運賃参照（乗車ポール=
            # 再構成ポール）でも引けるよう同じ運賃表を複製する
            # （降車ポールはGTFSポールのまま。運賃は乗り場によらない）
            if parent_of(origin_pole) in RECONSTRUCTED_BASES:
                route_id = key.rsplit("|", 1)[0]
                for stop_def in (reference_stops_data().get(
                        "platformReconstruction") or {}).get("stops", []):
                    if stop_def.get("base") != parent_of(origin_pole):
                        continue
                    for pole_def in stop_def.get("poles", []):
                        shard_fares[parent_of(origin_pole)][
                            f"{op}:{route_id}|{pole_def['id']}"] = destmap
        # --- やまびこ号途中発運賃（産交 fare_rules。参考行複製用） ---
        if op == "sankobus":
            yamabiko_route_ids = {
                rid for rid, ln in route_long.items()
                if ln == "特急：熊本駅→九産→大分"}
            if not yamabiko_route_ids:
                yamabiko_route_ids = {
                    rid for rid, ln in route_long.items()
                    if route_code.get(rid) == "特急" and ln.endswith("→大分")}
            ref_poles = set(reference_stops_data()["stopPole"].values())
            yama_fares = extract_fares(files, ref_poles, yamabiko_route_ids, tables)
            pole_to_ref_name = {
                pole: name for name, pole
                in reference_stops_data()["stopPole"].items()}
            conflicts = set()
            for key, destmap in yama_fares.items():
                origin_pole = key.rsplit("|", 1)[-1]
                acc = yamabiko_fares_by_pole.setdefault(origin_pole, {})
                for dest_pole, price in destmap.items():
                    dest_name = pole_to_ref_name.get(dest_pole)
                    if dest_name is None:
                        continue
                    if dest_name in acc and acc[dest_name] != price:
                        conflicts.add((origin_pole, dest_name))
                        continue
                    acc[dest_name] = price
            for origin_pole, dest_name in conflicts:
                yamabiko_fares_by_pole[origin_pole].pop(dest_name, None)
        stats[op] = {"trips": kept, "departures": dep_count, "fareKeys": len(fares)}
        print(f"{op}: trips={kept} departures={dep_count} fareKeys={len(fares)}", file=sys.stderr)

    # --- 環状線連続運行ペア（時刻表「止」マーク判定） ---
    loop_pairs, loop_terminates = compute_loop_pairs(loop_trips, toshi_service_days, target)
    stats["loop"] = {"pairs": len(loop_pairs), "terminates": len(loop_terminates),
                     "candidates": len(loop_trips)}
    print(f"loop: pairs={len(loop_pairs)} terminates={len(loop_terminates)} "
          f"candidates={len(loop_trips)}", file=sys.stderr)

    # --- 乗車位置で変わる行先表示（destSplit） ---
    # 環状線の「止め」判定は上の loop_terminates を使うため、
    # ペア判定の後に付ける。data.json 用（all_trips）と
    # trips-all 用（all_trip_objs）の両方へ同じ内容を付ける。
    # 遅延ランキング（ranking.json）の行先は終点名のまま変えない
    # （ランキングは乗車停留所に紐付かないため）。
    terminates_set = set(loop_terminates)
    dest_split_count = 0
    for t in all_trip_objs + all_trips:
        parent_route = t.pop("_parentRoute", "")
        if t.get("op") != "toshibus" or not t.get("seq"):
            continue
        default_label = re.sub(
            r"\s*行き$", "", t.get("headsign") or t.get("dest") or ""
        ).strip() or t.get("dest") or ""
        segments = dest_label_segments(
            t["op"], t.get("raw", ""), parent_route,
            [e[0] for e in t["seq"]], default_label,
            terminates=t["id"] in terminates_set)
        if segments:
            t["destSplit"] = segments
            dest_split_count += 1
    stats["destSplit"] = dest_split_count
    print(f"destSplit: trips={dest_split_count}", file=sys.stderr)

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

    # --- 任意停留所: 県内判定と参考行複製 ---
    # GTFSに無い高速バス停留所（益城・人吉IC・八代IC・新八代駅東口）は、
    # 公式情報（国土数値情報 高速バス停留所データ）から作った自作停留所を
    # reference_stops.json の syntheticStops で定義し、GTFSポールと
    # 同じ pole_info に混ぜる。基礎IDは GTFS と衝突しない
    # ref-mashiki / ref-hitoyoshi-ic / ref-yatsushiro-ic /
    # ref-shinyatsushiro。益城の座標は上下線集約の1点を両ポールで
    # 共用する（ポール別座標は公式情報で未確定）。
    for syn in reference_stops_data().get("syntheticStops", []):
        kana_by_name.setdefault(syn["name"], syn.get("kana", ""))
        for pole in syn["poles"]:
            if pole["id"] in pole_info:
                raise ValueError(f"synthetic pole id collides: {pole['id']}")
            pole_info[pole["id"]] = {
                "name": syn["name"],
                "lat": pole.get("lat"), "lon": pole.get("lon"),
                "platform": "",
                "ops": set(syn.get("ops", [])),
                "direction": pole.get("direction", ""),
                "synthetic": True,
            }
    # 乗り場再構成（植木ＩＣ・山鹿バスセンター・本渡バスセンター・
    # 南熊本駅前・南熊本。2026-12-31 ユーザー指示）: GTFSポールを
    # 実態の乗り場へ置き換える。座標・事業者はGTFSポールから流用する
    # （乗り場ごとの実座標は確定できていないため地図リンクは
    # 停留所代表点）。便の振り分けは classify_reconstructed_pole。
    reconstructed_poles = {}  # 基礎ID -> [再構成ポールID]
    for stop_def in (reference_stops_data().get(
            "platformReconstruction") or {}).get("stops", []):
        base = stop_def.get("base")
        if base not in RECONSTRUCTED_BASES:
            continue
        for pole_def in stop_def.get("poles", []):
            src = pole_info.get(pole_def.get("coordFrom") or "")
            if src is None:
                continue
            pole_info[pole_def["id"]] = {
                "name": stop_def.get("name") or src["name"],
                "lat": src["lat"], "lon": src["lon"],
                "platform": pole_def.get("platform", "") or "",
                "ops": set(src["ops"]),
                "label": pole_def.get("label", "") or "",
                "sym": pole_def.get("sym", "") or "",
                "arrivalOnly": bool(pole_def.get("arrivalOnly")),
                "reconstructed": True,
            }
            reconstructed_poles.setdefault(base, []).append(
                pole_def["id"])
    # 基礎ID単位で、県内ポールが1つでもあれば県内とする
    # （境界付近でポールごとに判定が割れる基礎IDも検索・シャードに
    # 含める。県内停留所を誤って除外しない側に倒す）。
    bases = {}
    for pole, info in pole_info.items():
        bases.setdefault(parent_of(pole), []).append(pole)
    # 再構成対象はGTFSポールではなく再構成ポールの一覧にする
    # （pole_info のGTFSポール自体は道のり参照用に残す）
    for base, poles in reconstructed_poles.items():
        bases[base] = list(poles)
    in_pref_bases = set()
    mixed_bases = []
    for base, poles in bases.items():
        flags = [point_in_kumamoto_prefecture(pole_info[pole]["lat"],
                                              pole_info[pole]["lon"])
                 for pole in poles]
        if any(flags):
            in_pref_bases.add(base)
            if not all(flags):
                mixed_bases.append(base)
    # 参考行複製（県内基礎ID分）。参考行の系統も乗り場ごとの
    # 系統集合へ入れる（近接乗り場判定で参考行だけの乗り場を
    # 落とさないため）。ただし都市間バスの参考行は近接判定から
    # 除く（ユーザー指示2026-12-31。熊学ライナーは一般扱いで
    # 入れる）。
    canonical = build_reference_canonical(target, yamabiko_gtfs_present)
    for canon in canonical:
        target_codes = (
            pole_excluded_codes
            if is_airport_or_intercity_reference(canon["route"])
            else pole_route_codes)
        for stop in canon["stops"]:
            if stop["pole"]:
                # 植木ＩＣの参考行は高速バス乗り場（再構成ポール）へ
                pole = ("101378_3" if parent_of(stop["pole"]) == "101378"
                        else stop["pole"])
                target_codes.setdefault(pole, set()).add(
                    (canon["op"], canon["route"]))
    replicas = build_reference_replicas(
        canonical, in_pref_bases, yamabiko_fares_by_pole)
    for trip_obj, base, departure in replicas:
        departure = {"trip": len(all_trip_objs), **departure}
        badge_dict = trip_obj.get("badge") or {}
        if badge_dict.get(departure["stopId"]):
            departure["badge"] = badge_dict[departure["stopId"]]
        all_trip_objs.append(trip_obj)
        shard_departures.setdefault(base, []).append(departure)
        if departure["pickup"]:
            count_by_base[base] = count_by_base.get(base, 0) + 1
        pole = trip_obj["seq"][0][0]
        if pole not in stop_names_all:
            info = pole_info.get(pole)
            if info is not None:
                stop_names_all[pole] = info["name"]
                if info["lat"] is not None and info["lon"] is not None:
                    stop_coords_all[pole] = [
                        round(info["lat"] * 100000),
                        round(info["lon"] * 100000)]
            elif pole == "100004":
                # 熊学ライナー復路の水道町（ポール未確定・座標なし）
                stop_names_all[pole] = "水道町"
    # 近接バス停の併記（2026-12-30ユーザー指示）。固定統合
    # グループは作らず、同一名称でも路線単位の乗り場の道のり
    # 500mで考慮する。近接乗り場に中心を通らない路線があれば
    # 共通系統があってもそのバス停を表示対象にし、表示対象に
    # なった相手バス停は全ての乗り場を出す。空港リムジン・
    # 都市間バスは判定から除く（2026-12-31ユーザー指示。
    # ただし停車系統がそれらのみのバス停は、中心を通らない
    # 場合に併記する。2027-01-03ユーザー指摘）。
    nearby_by_center, nearby_stats = compute_nearby_poles(
        bases, pole_info,
        pole_route_codes=pole_route_codes,
        pole_excluded_codes=pole_excluded_codes,
        in_pref_bases=in_pref_bases,
        exclusions=reference_stops_data().get("mergeExclusions"))
    print(f"nearby centers: centers={nearby_stats['centers']} "
          f"max-neighbor-poles={nearby_stats['maxNeighborPoles']} "
          f"max-neighbor-bases={nearby_stats['maxNeighborBases']} "
          f"total-pairs={nearby_stats['totalPairs']} "
          f"fallback-pairs={nearby_stats['fallbackPairs']} "
          f"walk-cache-pairs={nearby_stats['walkCachePairs']}",
          file=sys.stderr)
    for center in ("101259", "101261", "101826"):
        if center in bases:
            print(f"nearby center {pole_info[bases[center][0]]['name']}"
                  f"[{center}]: " + ", ".join(
                      f"{pole_info[p]['name']}[{p}]:"
                      f"{d:.0f}m" if d is not None else
                      f"{pole_info[p]['name']}[{p}]:-m"
                      for p, d, _f, _w in nearby_by_center.get(center, [])),
                  file=sys.stderr)
    # 上り／下り判定（県内停留所だけ数える。証拠判定できない
    # 2ポールは桜町までのバス停数が少ない方を上りとする）
    pole_directions, dir_stats = compute_pole_directions(
        {b: bases[b] for b in in_pref_bases},
        pole_dir_evidence, pole_sakura_distances, pole_info)
    print(f"pole directions: two-pole={dir_stats['twoPole']} "
          f"directed={dir_stats['twoPoleDirected']} "
          f"(evidence={dir_stats['twoPoleEvidence']} "
          f"sakura-stops={dir_stats['twoPoleSakuraStops']}) "
          f"undirected={dir_stats['twoPole'] - dir_stats['twoPoleDirected']} "
          f"other-poles={dir_stats['otherPoles']} "
          f"other-directed={dir_stats['otherDirectedPoles']}",
          file=sys.stderr)
    # 併記時の区別ラベル（旧・手動統合の labels）。固定統合は
    # しないが、駅前／駅北口・東口／西口等の区別と記号は
    # 近接乗り場として並ぶ時に使う。検索別名にも統合名を使う。
    label_hints = {}
    group_aliases = {}
    for group in reference_stops_data().get("manualMergeGroups") or []:
        for member in group.get("members", []):
            labels = (group.get("labels") or {}).get(member) or {}
            if labels:
                label_hints[member] = labels
            if group.get("name"):
                group_aliases.setdefault(member, []).append(
                    group["name"])
    stats["arbitrary"] = {
        "bases": len(bases), "inPrefBases": len(in_pref_bases),
        "mixedBases": len(mixed_bases),
        "referenceCanonical": len(canonical),
        "referenceReplicas": len(replicas),
        "nearbyCenters": nearby_stats["centers"],
        "nearbyMaxNeighborPoles": nearby_stats["maxNeighborPoles"],
        "nearbyMaxNeighborBases": nearby_stats["maxNeighborBases"],
        "nearbyTotalPairs": nearby_stats["totalPairs"],
        "nearbyFallbackPairs": nearby_stats["fallbackPairs"],
        "reconstructedPoles": {
            base: len(poles)
            for base, poles in reconstructed_poles.items()},
        "twoPoleStops": dir_stats["twoPole"],
        "twoPoleDirected": dir_stats["twoPoleDirected"],
        "twoPoleSakuraStops": dir_stats["twoPoleSakuraStops"],
        "otherDirectedPoles": dir_stats["otherDirectedPoles"],
    }
    print(f"arbitrary: bases={len(bases)} inPref={len(in_pref_bases)} "
          f"mixed={len(mixed_bases)} refCanonical={len(canonical)} "
          f"refReplicas={len(replicas)}", file=sys.stderr)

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
    if not args.skip_ranking:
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
    # --- 任意停留所用生成物（--out と同じディレクトリへ） ---
    # stops-index.json / trips-all.json / stops/<基礎ID>.json。
    # すべて静的ファイルで、site/ ごとデプロイされるため
    # daily.yml の変更なしで一緒に公開される（DO は読まない）。
    out_dir = os.path.dirname(os.path.abspath(args.out))

    # 降車専用の乗り場判定（2026-12-27 ユーザー指示）: その運行日に
    # そのポールへ停まる便が1便以上あり、全て降車専用・終点到着
    # （シャード発車レコードの pickup=False。GTFSは pickup_type=1
    # または終点、参考行は時刻表の降車のみ・終点）で、乗車できる
    # 発車便が1便も無いポール。当日便が無いだけのポールや発車便が
    # 一部でもあるポールは含めない。フロントは着便OFFでこの
    # ポールのまとめセクション・タブを出さない。
    pole_pickup_counts = {}
    pole_arrival_counts = {}
    for departures in shard_departures.values():
        for d in departures:
            counts = (pole_pickup_counts if d["pickup"]
                      else pole_arrival_counts)
            counts[d["stopId"]] = counts.get(d["stopId"], 0) + 1
    arrival_only_poles = {
        pole for pole, n in pole_arrival_counts.items()
        if n > 0 and pole_pickup_counts.get(pole, 0) == 0}
    # 乗り場再構成で降車専用と定義した乗り場（山鹿バスセンター
    # 1番・5番）は、当日便が無くても降車専用として扱う
    # （5番は降車便を1番へ寄せたため便なし。着便ONでのみ出す）
    arrival_only_poles |= {
        pole for pole, info in pole_info.items()
        if info.get("arrivalOnly")}
    stats["arbitrary"]["arrivalOnlyPoles"] = len(arrival_only_poles)
    print(f"arbitrary: arrivalOnlyPoles={len(arrival_only_poles)}",
          file=sys.stderr)

    def pole_sort_key(pole):
        suffix = pole_suffix(pole)
        return (0, int(suffix), pole) if suffix.isdigit() else (1, 0, pole)

    def pole_obj(pole, variant=None, sym=None, order=None, walk_m=None,
                 walk_from=None):
        info = pole_info[pole]
        obj = {"id": pole, "suffix": pole_suffix(pole),
               "lat": info["lat"], "lon": info["lon"]}
        if info["platform"]:
            # GTFS stops.txt の platform_code。フロントはタブ・
            # 見出しを「○番のりば」に統一する
            obj["platform"] = info["platform"]
        if pole in arrival_only_poles:
            obj["arrivalOnly"] = True
        # 自作停留所（益城・人吉IC・八代IC・新八代駅東口）の方面ラベル。GTFSポールには無い
        if info.get("direction"):
            obj["direction"] = info["direction"]
        # 乗り場再構成ポールの乗り場名・記号
        # （植木ＩＣの一般／高速バス区別等。方面表示は説明文を
        # そのまま出さず、フロントが他の停留所と同じ一般ルールで
        # 計算する。2026-12-31 ユーザー指示）
        if info.get("label"):
            obj["label"] = info["label"]
        if info.get("sym") and variant is None:
            obj["sym"] = info["sym"]
        # 上り／下り（判定できた場合のみ。2ポールはまとめ／
        # すべてで「上」「下」、併記時は2文字記号の2文字目が
        # 「上」「下」、ポールごとのタブでは「上り」「下り」が
        # 分かる形で表示する）
        if pole in pole_directions:
            obj["dir"] = pole_directions[pole]
        # 近接乗り場の併記時のポール区別（括弧内・短縮記号・
        # 表示順・元の基礎ID・バス停名・中心からの道のり）。
        # フロントはまとめセクション・のりばごとのタブにバス停名
        # 見出しと「道のり約○m」を表示する。
        if variant is not None:
            obj["variant"] = variant
            obj["base"] = parent_of(pole)
            obj["baseName"] = info["name"]
            obj["order"] = order
            if sym:
                obj["sym"] = sym
            if walk_m is not None:
                obj["walkM"] = round(walk_m)
            # 中心乗り場ごとの道のり（相手乗り場の見出し・タブに
            # 「上459m・下419m」のように出す。2027-01-02
            # ユーザー指示）。値が取れた組み合わせだけ入れる
            if walk_from:
                entries = [[pid, round(d)]
                           for pid, d in walk_from.items()
                           if d is not None]
                if entries:
                    obj["walkFrom"] = entries
        return obj

    def base_sort_key(base):
        return (0, int(base), base) if base.isdigit() else (1, 0, base)

    manual_aliases = reference_stops_data().get("manualAliases") or {}
    # 検索索引は基礎IDごとに1件（固定統合グループは作らない。
    # 同一名称・駅前／駅北口等もそれぞれ候補になる）。旧・手動
    # 統合名（原水駅・菊水IC・新八代駅等）は別名として各
    # バス停に付け、その名前でも候補に出るようにする。
    index_stops = []
    for base in sorted(in_pref_bases, key=base_sort_key):
        poles = sorted(bases[base], key=pole_sort_key)
        pole_objs = [pole_obj(p) for p in poles]
        name = pole_info[poles[0]]["name"]
        aliases = []
        seen_alias = set()
        for alias in (list(manual_aliases.get(base, []))
                      + group_aliases.get(base, [])):
            if alias and alias != name and alias not in seen_alias:
                seen_alias.add(alias)
                aliases.append({"name": alias, "kana": ""})
        coords = [(pole_info[p]["lat"], pole_info[p]["lon"]) for p in poles
                  if pole_info[p]["lat"] is not None
                  and pole_info[p]["lon"] is not None]
        lat = round(sum(c[0] for c in coords) / len(coords), 6) if coords else None
        lon = round(sum(c[1] for c in coords) / len(coords), 6) if coords else None
        # 自作停留所は参考行事業者（宮交・鹿交・南国等）も含める。
        # GTFS停留所の ops は従来通り4事業者のみになる
        ops = [op for op in OPERATOR_INFO
               if any(op in pole_info[p]["ops"] for p in poles)]
        entry = {
            "id": base,
            "name": name,
            "kana": kana_by_name.get(name, ""),
            "lat": lat,
            "lon": lon,
            "poles": pole_objs,
            "ops": ops,
            "count": count_by_base.get(base, 0),
        }
        if aliases:
            entry["aliases"] = aliases
        index_stops.append(entry)
    index_stops.sort(key=lambda e: base_sort_key(e["id"]))
    stops_index_obj = {
        "serviceDate": target.isoformat(),
        "generatedAt": generated_at,
        "operators": OPERATOR_INFO,
        "stops": index_stops,
    }
    stops_index_path = os.path.join(out_dir, "stops-index.json")
    stops_index_raw = json.dumps(
        stops_index_obj, ensure_ascii=False,
        separators=(",", ":")).encode("utf-8")
    with open(stops_index_path, "wb") as f:
        f.write(stops_index_raw)
    print(f"wrote {stops_index_path}: {len(stops_index_raw)} bytes "
          f"(gzip {len(gzip.compress(stops_index_raw, 9))} bytes), "
          f"stops={len(index_stops)}")

    # trips-all 軽量化（読み込み高速化）: 経由地・バッジ辞書は
    # シャード発車レコード側へ移し、raw==route / dest==headsign は
    # 省略、seq はポール辞書（poleIds）＋時刻差分で符号化する。
    # フロントは読み込み時に元の形へ展開する（expandTripsAll）。
    pole_ids_all = sorted({e[0] for t in all_trip_objs
                           for e in t.get("seq") or []})
    pole_index_all = {p: i for i, p in enumerate(pole_ids_all)}
    slim_trips = []
    for t in all_trip_objs:
        slim = {k: v for k, v in t.items()
                if k not in ("via", "badge", "seq", "_parentRoute")}
        if slim.get("raw") == slim.get("route"):
            slim.pop("raw", None)
        if slim.get("dest") == slim.get("headsign"):
            slim.pop("dest", None)
        if t.get("seq"):
            encoded = []
            prev_sec = 0
            for pole, seq_no, sec in t["seq"]:
                encoded.append([pole_index_all[pole], seq_no,
                                sec - prev_sec])
                prev_sec = sec
            slim["seq"] = encoded
        slim_trips.append(slim)
    trips_all_obj = {
        "serviceDate": target.isoformat(),
        "generatedAt": generated_at,
        "operators": OPERATOR_INFO,
        "stopNames": stop_names_all,
        "stopCoords": stop_coords_all,
        "poleIds": pole_ids_all,
        "loopPairs": loop_pairs,
        "loopTerminates": loop_terminates,
        "trips": slim_trips,
    }
    trips_all_path = os.path.join(out_dir, "trips-all.json")
    trips_all_raw = json.dumps(
        trips_all_obj, ensure_ascii=False,
        separators=(",", ":")).encode("utf-8")
    with open(trips_all_path, "wb") as f:
        f.write(trips_all_raw)
    print(f"wrote {trips_all_path}: {len(trips_all_raw)} bytes "
          f"(gzip {len(gzip.compress(trips_all_raw, 9))} bytes), "
          f"trips={len(all_trip_objs)}")

    # シャード（中心バス停ごとに1ファイル。当日便が無い停留所も
    # 空の発車一覧で出す）。表示範囲は中心バス停で決まる:
    # 中心バス停の全乗り場＋、中心の乗り場から道のり500m以内に
    # 乗り場があり近接乗り場に中心を通らない路線がある他バス停
    # の全乗り場（500mを超える乗り場も含む）。固定グループ
    # ではないため、A中心とB中心で表示範囲が違う（非推移的。
    # ユーザー指示2026-12-30）。古い stops/ が残らないよう
    # 生成時に掃除する。
    stops_dir = os.path.join(out_dir, "stops")
    if os.path.isdir(stops_dir):
        shutil.rmtree(stops_dir)
    os.makedirs(stops_dir, exist_ok=True)
    shard_sizes = []
    shard_gzip_total = 0
    shard_departure_total = 0
    display_base_counts = []
    display_pole_counts = []

    def member_info(member):
        member_name = pole_info[bases[member][0]]["name"]
        return {
            "id": member,
            "name": member_name,
            "kana": kana_by_name.get(member_name, ""),
            "count": count_by_base.get(member, 0),
            "ops": [op for op in OPERATOR_INFO
                    if any(op in pole_info[p]["ops"]
                           for p in bases[member])],
            "aliases": [{"name": alias, "kana": ""}
                        for alias in manual_aliases.get(member, [])],
        }

    def display_poles_for(center):
        """表示乗り場 [(ポール, 道のりm or None,
        中心乗り場別道のり or None)] を表示順で返す。

        先頭は中心バス停の全乗り場（枝番順）、続いて近接バス停を
        バス停ごとにまとめ（バス停の最短道のり順）、バス停内は
        全乗り場を枝番順。中心乗り場の道のりは None。
        """
        center_poles = sorted(bases[center], key=pole_sort_key)
        nearby = nearby_by_center.get(center, [])
        by_base = {}
        for pole, d, _fallback, walk_from in nearby:
            by_base.setdefault(parent_of(pole), []).append(
                (pole, d, walk_from))
        ordered_bases = sorted(
            by_base,
            key=lambda b: (min((d for _p, d, _w in by_base[b]
                                if d is not None), default=float("inf")),
                           b))
        out = [(pole, None, None) for pole in center_poles]
        for base in ordered_bases:
            for pole, d, walk_from in sorted(
                    by_base[base],
                    key=lambda pd: pole_sort_key(pd[0])):
                out.append((pole, d, walk_from))
        return out

    def display_pole_objs(display):
        # 表示バス停が1つだけなら従来どおり素のポール（2文字記号や
        # 階層見出しは出さない）。複数なら各ポールにバス停名・
        # 区別・記号の頭1文字・中心からの道のりを持たせ、まとめは
        # バス停名見出しの下に乗り場を並べる階層表示になる。
        display_bases = []
        for pole, _d, _w in display:
            base = parent_of(pole)
            if base not in display_bases:
                display_bases.append(base)
        if len(display_bases) < 2:
            return [pole_obj(pole) for pole, _d, _w in display]
        heads = {}
        used = set()
        for member in display_bases:
            member_name = pole_info[bases[member][0]]["name"]
            main, own_variant = split_paren_name(member_name)
            hints = label_hints.get(member) or {}
            variant = hints.get("variant", own_variant)
            sym = hints.get("sym", "")
            candidates = []
            if sym:
                candidates.append(sym[0])
            if variant:
                candidates.append(variant[0])
            candidates.extend(ch for ch in main if ch.strip())
            if not candidates:
                candidates = ["－"]
            pick = next((ch for ch in candidates if ch not in used),
                        candidates[0])
            used.add(pick)
            # 頭1文字が区別の1文字目と一致する場合は sym 不要
            # （フロントが variant から取る）。違う場合だけ sym で渡す
            heads[member] = (variant,
                             pick if not variant or pick != variant[0]
                             else "")
        pole_objs = []
        for order, (pole, d, walk_from) in enumerate(display):
            variant, sym = heads[parent_of(pole)]
            pole_objs.append(pole_obj(
                pole, variant=variant, sym=sym, order=order,
                walk_m=d, walk_from=walk_from))
        return pole_objs

    for center in sorted(in_pref_bases, key=base_sort_key):
        display = display_poles_for(center)
        display_pole_ids = {pole for pole, _d, _w in display}
        display_bases = []
        for pole, _d, _w in display:
            base = parent_of(pole)
            if base not in display_bases:
                display_bases.append(base)
        display_base_counts.append(len(display_bases))
        pole_objs = display_pole_objs(display)
        display_pole_counts.append(len(pole_objs))
        departures = sorted(
            [d for m in display_bases
             for d in shard_departures.get(m, [])
             if d["stopId"] in display_pole_ids],
            key=lambda d: (d["depSec"] if d["depSec"] is not None else 0,
                           d["trip"], d["idx"]))
        fares = {}
        for m in display_bases:
            for key, destmap in shard_fares.get(m, {}).items():
                if key.rsplit("|", 1)[-1] in display_pole_ids:
                    fares[key] = destmap
        stop_obj = {
            "id": center,
            "name": pole_info[bases[center][0]]["name"],
            "poles": pole_objs,
        }
        if len(display_bases) > 1:
            stop_obj["merged"] = True
            stop_obj["memberIds"] = display_bases
            # 停留所ページは索引未取得でも、選んだバス停を先頭にし、
            # バス停名・道のりを表示できるよう表示バス停情報を
            # シャードにも持たせる。distinctNames は複数バス停の
            # 併記では常に真（同一名称でもバス停名見出しと道のりを
            # 出すため）。
            stop_obj["members"] = [member_info(m)
                                   for m in display_bases]
            stop_obj["distinctNames"] = True
        shard_obj = {
            "serviceDate": target.isoformat(),
            "stop": stop_obj,
            "departures": departures,
            "fares": fares,
        }
        raw_shard = json.dumps(
            shard_obj, ensure_ascii=False,
            separators=(",", ":")).encode("utf-8")
        with open(os.path.join(stops_dir, f"{center}.json"), "wb") as f:
            f.write(raw_shard)
        shard_sizes.append(len(raw_shard))
        shard_gzip_total += len(gzip.compress(raw_shard, 9))
        shard_departure_total += len(departures)
    shard_sizes_sorted = sorted(shard_sizes)
    stats["arbitrary"].update({
        "stopsIndexBytes": len(stops_index_raw),
        "stopsIndexGzipBytes": len(gzip.compress(stops_index_raw, 9)),
        "tripsAllTrips": len(all_trip_objs),
        "tripsAllBytes": len(trips_all_raw),
        "tripsAllGzipBytes": len(gzip.compress(trips_all_raw, 9)),
        "shardFiles": len(shard_sizes),
        "shardBytes": sum(shard_sizes),
        "shardGzipBytes": shard_gzip_total,
        "shardMedianBytes": (shard_sizes_sorted[len(shard_sizes_sorted) // 2]
                             if shard_sizes_sorted else 0),
        "shardMaxBytes": max(shard_sizes) if shard_sizes else 0,
        "shardDepartures": shard_departure_total,
        "noServiceStops": sum(1 for e in index_stops if e["count"] == 0),
        "displayMaxBases": max(display_base_counts, default=0),
        "displayMaxPoles": max(display_pole_counts, default=0),
    })
    print(f"wrote {stops_dir}/: files={len(shard_sizes)} "
          f"bytes={sum(shard_sizes)} (gzip合計 {shard_gzip_total} bytes), "
          f"departures={shard_departure_total}")
    print(json.dumps(stats, ensure_ascii=False))


if __name__ == "__main__":
    main()
