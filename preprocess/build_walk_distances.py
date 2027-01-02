#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
その他停留所「近くの停留所」道のり（徒歩経路）距離キャッシュ生成スクリプト。

直線距離500m判定を道のり500m判定へ変えるため、乗り場（ポール）ペア単位の
徒歩距離を OpenStreetMap 道路網から事前計算し、walk_distances.json へ出力する。
生成物はリポジトリへコミットし、build_data.py が生成時に読み込む想定
（日次ビルドでは再計算しない。ポール追加・OSM更新時に手元で再生成する）。

使い方:
  python3 build_walk_distances.py --stops-index PATH [--pbf PATH] [--out PATH]

- --stops-index: 生成済み stops-index.json（stops[].poles[] の id/lat/lon を使う）
- --pbf: Geofabrik 九州抽出 PBF。既定は ~/workspace/board-osm-scratch/
  kyushu-latest.osm.pbf（リポジトリには入れない）。
  取得: curl -o kyushu-latest.osm.pbf \
    https://download.geofabrik.de/asia/japan/kyushu-latest.osm.pbf
- --out: 既定はこのスクリプトと同じディレクトリの walk_distances.json

依存: osmium（旧 pyosmium）。システム全体へは入れず、スクラッチ側へ
  pip install --target ~/workspace/board-osm-scratch/pylibs osmium
とし、本スクリプトがそのパスを自動で sys.path へ足す（通常の pip install
済み環境でもそのまま動く）。

計算仕様:
- 対象ペア: ポール同士の直線距離600m以内（道のり500m以内の候補＋
  スナップ余裕＋500m超の確認用）。同一ポールは除く。無向ペアで1件。
- 徒歩グラフ: 下記 is_walkable() の判断で歩行可能 highway を抽出。
  一方通行（oneway）は徒歩では無視し、全て無向辺とする。
- スナップ: ポールを最寄りの徒歩可能セグメントへ投影し、投影点から
  セグメント両端への沿道距離＋垂直距離（スナップ距離）を加算する。
  同一セグメントへ投影されたペアはセグメント上の直接距離も候補にする。
  ただし最寄りセグメントが孤立した小断片（公園内通路・施設内通路・
  バスターミナル内通路など、道路網へ接続していないコンポーネント。
  2026-12-30生成分では対象ポールの約4.5%が該当し、そのままでは
  近距離ペアまで経路なし＝null になってしまう）の場合は、
  300m以内で最も近い「500ノード以上のコンポーネント」のセグメントも
  第2候補として併用し、ペアごとに短い方を採る。
- 距離計算: 各ポールから Dijkstra（打ち切り1,000m）で対象ペアの道のりを
  求める。経路が無い／打ち切り超過は null として記録し、フロント側で
  直線距離フォールバックと区別できるようにする。
- 範囲: 熊本県内ポール全て（2026-12-30生成分で lat 32.128–33.184,
  lon 129.992–131.284）と、直線600mペアの迂回経路（打ち切り1,000m）を
  カバーするため bbox は lat 32.0–33.25, lon 129.9–131.4 とする。
- 実装メモ: 九州PBF全体を扱うため、グラフは array モジュールの並行配列と
  CSR（圧縮行）形式で保持し、Pythonオブジェクトのタプル列は作らない
  （メモリ上限の厳しい環境でも再生成できるようにするため）。

出力JSONの形式:
{
  "meta": {出典・ライセンス・生成日・抽出日時・対象条件・形式説明など},
  "pairs": {"ポールA|ポールB": 道のりメートル整数 or null, ...}  # A<B（文字列比較）
}

出典: OpenStreetMap contributors (ODbL 1.0)。生成物 walk_distances.json は
OSMデータの派生データベースにあたるため、meta に出典とライセンスを明記する。
"""

import argparse
import heapq
import json
import math
import os
import sys
from array import array
from datetime import datetime, timedelta, timezone

# osmium が通常のパスに無ければスクラッチ側の --target インストールを見る
try:
    import osmium
except ImportError:
    _scratch_libs = os.path.expanduser("~/workspace/board-osm-scratch/pylibs")
    if os.path.isdir(_scratch_libs):
        sys.path.insert(0, _scratch_libs)
    import osmium

EARTH_R = 6371008.8  # 平均半径 (m)

# 既定 bbox (min_lat, min_lon, max_lat, max_lon)
DEFAULT_BBOX = (32.0, 129.9, 33.25, 131.4)
PAIR_MAX_STRAIGHT_M = 600.0   # 対象ペアの直線距離上限
DIJKSTRA_CUTOFF_M = 1000.0    # 道のり打ち切り（超過・経路なしは null）
SEGMENT_SPLIT_M = 250.0       # これより長いセグメントは仮想ノードで分割
                              # （スナップ用グリッド索引の効率のため。距離は不変）
MIN_COMPONENT_NODES = 500     # これ未満のコンポーネントは孤立断片とみなす
RESCUE_SNAP_MAX_M = 300.0     # 第2候補（大コンポーネント）を探すスナップ距離上限

# --- 徒歩可能 highway の判断 -------------------------------------------------
# 入れる: 歩道・歩行者専用・生活道路・一般道・農道・自転車道など、
#         日本の一般道では原則歩行が認められるもの。
#         trunk（幹線国道。国道387号など歩行可能な一般国道が大半で、
#         除くと国道沿いの対向ポール同士まで数百m迂回になる。
#         2027-01-02 西合志―南小学校前で判明）も入れる。
#         primary/secondary/tertiary の _link（ランプ）も一般道の一部として入れる。
#         road（種別不明）・bridleway（乗馬道、日本では歩行可が通常）も入れる。
# 除く:   motorway / motorway_link（高速道路・歩行禁止）。
#         motorroad=yes（自動車専用道路）は highway 種別によらず除く。
#         trunk_link（幹線道路のランプ）は自動車専用相当が多いため原則除き、
#         foot=yes/designated/permissive が明示された場合のみ入れる。
#         busway（バス専用道）・raceway・construction・proposed も原則除き、
#         foot 明示許可がある場合のみ入れる。
# アクセス制限: foot=no / foot=private は常に除く。
#         access=no / access=private は foot の明示許可が無い限り除く。
#         access=customers/destination 等はターミナル内通路等を落とさないため残す。
# 屋内通路: highway が無くても indoor=corridor（駅自由通路・構内通路の
#         屋内マッピング）は徒歩可能として入れる（access/foot の制限は同じ）。
#         ただし光の森駅の南北自由通路のように OSM に通路自体が描かれて
#         いない駅はこれでは拾えないため、下記 MANUAL_PEDESTRIAN_LINKS で
#         実在する通路を最小限だけ手動リンクとして足す。
WALKABLE_HIGHWAY = {
    "footway", "path", "pedestrian", "steps", "corridor",
    "residential", "living_street", "unclassified", "service", "track",
    "tertiary", "secondary", "primary", "trunk",
    "tertiary_link", "secondary_link", "primary_link",
    "cycleway", "bridleway", "road",
}
FOOT_ALLOWED_VALUES = {"yes", "designated", "permissive"}

# OSM に描かれていない実在の歩行者通路の手動リンク。
# 端点は既存の徒歩可能道路上の点（緯度・経度）に置き、length_m は
# 通路・階段込みの実歩行距離の見積もり。むやみに増やさず、
# ユーザー確認等で実在と500m以内であることが分かったものだけ足す。
MANUAL_PEDESTRIAN_LINKS = [
    {
        # 光の森駅の南北自由通路（橋上駅舎のコンコース。北口側
        # バスロータリーの道路 32.857817,130.786479 付近から、
        # 南口側の旧国道57号（県道337号）32.857593,130.785318
        # 付近へ。北口駅舎前の道路は OSM 上ロータリー側の道路と
        # 接続していないため、端点はロータリー側に置く）。
        # 2026-12-30 ユーザー指摘: 自由通路を使えば光の森駅―
        # 光の森駅南口は500m以内に収まるはずだが、OSM には
        # 駅周辺に footway/corridor が無く、道のりが東側迂回で
        # 547m/593m になっていた。端点間の直線は約135mで、
        # ロータリーから北口・階段・コンコースの迂回を見て
        # 260m とする。
        "name": "光の森駅南北自由通路",
        "a": (32.857817, 130.786479),
        "b": (32.857593, 130.785318),
        "length_m": 260.0,
    },
    {
        # 新八代駅の自由通路（西口―東口）。OSM グラフでは
        # 新八代駅西口―新八代駅（東口）が直線約143mに対して
        # 道のり982mと迂回していた。端点は西口・東口の
        # バス停座標に置き、駅構内通路の迂回を見て 220m とする。
        # 東口（自作停留所）は近接表示の中心・相手とも除外だが、
        # 西口中心で東側のバス停を拾う場合の距離にも効く。
        "name": "新八代駅自由通路",
        "a": (32.518715, 130.63397),
        "b": (32.518405, 130.635452),
        "length_m": 220.0,
    },
]


# 手動リンクだけでは接続先道路の形状（ロータリー・ランプの迂回）で
# 実歩行距離より遠く出るペアの上書き。値は実歩行距離の見積もりで、
# 根拠をコメントに残す。むやみに増やさない。
MANUAL_PAIR_OVERRIDES = {
    # 光の森駅（北口）―光の森駅南口: 南北自由通路経由。
    # OSMグラフでは東側迂回で 547m/593m、手動リンク経由でも
    # ロータリー・ランプ形状の迂回で500mを超えたため上書きする。
    # 北口ポールから北口駅舎・自由通路・南口を経て南口ポールまで
    # 実歩行で約340〜380m（ユーザー確認: 500m以内に収まる）。
    ("100839_1", "102296_1"): 380,
    ("100839_1", "102296_2"): 340,
}


def is_walkable(tags):
    """way のタグ dict から徒歩可能か判定する（判断根拠は上記コメント）。"""
    highway = tags.get("highway")
    if tags.get("motorroad") == "yes":
        return False
    foot = tags.get("foot")
    if foot in ("no", "private"):
        return False
    foot_allowed = foot in FOOT_ALLOWED_VALUES
    access = tags.get("access")
    if access in ("no", "private") and not foot_allowed:
        return False
    if not highway:
        # 屋内通路（駅自由通路・構内通路）は徒歩可能として扱う。
        return tags.get("indoor") == "corridor"
    if highway in WALKABLE_HIGHWAY:
        return True
    # motorway 系は foot 明示があっても実態として歩行不可のため常時除外。
    if highway in ("motorway", "motorway_link"):
        return False
    # trunk / busway 等は foot 明示許可の場合のみ。
    return foot_allowed


def haversine_m(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_R * math.asin(math.sqrt(a))


def meters_per_degree(lat):
    """緯度 lat における緯度・経度1度あたりのメートル（投影計算用近似）。"""
    phi = math.radians(lat)
    m_lat = 111132.954 - 559.822 * math.cos(2 * phi) + 1.175 * math.cos(4 * phi)
    m_lon = 111412.840 * math.cos(phi) - 93.5 * math.cos(3 * phi)
    return m_lat, m_lon


def percentile(sorted_vals, q):
    if not sorted_vals:
        return float("nan")
    pos = q * (len(sorted_vals) - 1)
    lo, hi = math.floor(pos), math.ceil(pos)
    if lo == hi:
        return sorted_vals[int(pos)]
    return sorted_vals[lo] * (hi - pos) + sorted_vals[hi] * (pos - lo)


# --- PBF 読み込みとグラフ構築 --------------------------------------------------
# ノード座標は libosmium の flex_mem 索引（C++側）で解決し、Python側には
# bbox 内の徒歩可能セグメントだけを並行配列で保持する。

class GraphBuilder(osmium.SimpleHandler):
    """徒歩可能 way のセグメント（両端が bbox 内）を並行配列へ集める。

    node_lat/node_lon: グラフノード添字 -> 座標（仮想ノードは後段で追加）
    seg_a/seg_b/seg_len: セグメント両端のノード添字と長さ(m)
    同一ノードペアの重複セグメント（並行する歩道等）は除去しない
    （Dijkstra・スナップとも実害がなく、除去用集合のメモリを避けるため）。
    """

    def __init__(self, bbox):
        super().__init__()
        self.min_lat, self.min_lon, self.max_lat, self.max_lon = bbox
        self.node_index = {}          # OSM node id -> グラフノード添字
        self.node_lat = array("d")
        self.node_lon = array("d")
        self.seg_a = array("i")
        self.seg_b = array("i")
        self.seg_len = array("f")
        self.way_count = 0

    def _node_idx(self, ref, lat, lon):
        idx = self.node_index.get(ref)
        if idx is None:
            idx = len(self.node_lat)
            self.node_index[ref] = idx
            self.node_lat.append(lat)
            self.node_lon.append(lon)
        return idx

    def add_manual_links(self):
        """MANUAL_PEDESTRIAN_LINKS をグラフ辺として足す（bbox 内のみ）。

        端点だけを足しても道路網と接続しないため、各端点を最寄りの
        既存セグメントへ投影し、投影点からセグメント両端への
        接続辺（スナップ距離＋沿道距離）も併せて足す。
        """
        snap_index = SnapIndex(self.node_lat, self.node_lon,
                               self.seg_a, self.seg_b)
        for i, link in enumerate(MANUAL_PEDESTRIAN_LINKS):
            (lat_a, lon_a), (lat_b, lon_b) = link["a"], link["b"]
            if not (self.min_lat <= lat_a <= self.max_lat
                    and self.min_lon <= lon_a <= self.max_lon
                    and self.min_lat <= lat_b <= self.max_lat
                    and self.min_lon <= lon_b <= self.max_lon):
                continue
            endpoints = []
            for suffix, (lat, lon) in (("a", (lat_a, lon_a)),
                                       ("b", (lat_b, lon_b))):
                node = self._node_idx(f"manual-link-{i}-{suffix}", lat, lon)
                endpoints.append(node)
                snapped = snap_index.snap(lat, lon)
                if snapped is None:
                    continue
                seg_idx, t, snap_m = snapped
                seg_len = self.seg_len[seg_idx]
                for other, along in ((self.seg_a[seg_idx], t * seg_len),
                                     (self.seg_b[seg_idx],
                                      (1 - t) * seg_len)):
                    self.seg_a.append(node)
                    self.seg_b.append(other)
                    self.seg_len.append(snap_m + along)
            self.seg_a.append(endpoints[0])
            self.seg_b.append(endpoints[1])
            self.seg_len.append(link["length_m"])

    def way(self, w):
        if w.tags.get("highway") is None \
                and w.tags.get("indoor") != "corridor":
            return
        if not is_walkable({t.k: t.v for t in w.tags}):
            return
        prev = None  # (ref, lat, lon) bbox内のみ。それ以外は None で区切る
        added = False
        for nd in w.nodes:
            loc = nd.location
            cur = None
            if loc.valid():
                lat, lon = loc.lat, loc.lon
                if self.min_lat <= lat <= self.max_lat \
                        and self.min_lon <= lon <= self.max_lon:
                    cur = (nd.ref, lat, lon)
            if prev is not None and cur is not None and prev[0] != cur[0]:
                length = haversine_m(prev[1], prev[2], cur[1], cur[2])
                if length > 0:
                    self.seg_a.append(self._node_idx(*prev))
                    self.seg_b.append(self._node_idx(*cur))
                    self.seg_len.append(length)
                    added = True
            prev = cur
        if added:
            self.way_count += 1


def split_segments(builder):
    """長いセグメントを仮想ノードで分割したスナップ用セグメント列を作る。

    仮想ノード座標は builder.node_lat/node_lon へ追加する。
    戻り値: (snap_a, snap_b, snap_len) 並行配列。
    """
    node_lat, node_lon = builder.node_lat, builder.node_lon
    snap_a, snap_b, snap_len = array("i"), array("i"), array("f")
    for k in range(len(builder.seg_a)):
        a, b, length = builder.seg_a[k], builder.seg_b[k], builder.seg_len[k]
        pieces = max(1, math.ceil(length / SEGMENT_SPLIT_M))
        if pieces == 1:
            snap_a.append(a)
            snap_b.append(b)
            snap_len.append(length)
            continue
        lat_a, lon_a, lat_b, lon_b = node_lat[a], node_lon[a], node_lat[b], node_lon[b]
        prev = a
        for i in range(1, pieces):
            t = i / pieces
            node_lat.append(lat_a + (lat_b - lat_a) * t)
            node_lon.append(lon_a + (lon_b - lon_a) * t)
            cur = len(node_lat) - 1
            snap_a.append(prev)
            snap_b.append(cur)
            snap_len.append(length / pieces)
            prev = cur
        snap_a.append(prev)
        snap_b.append(b)
        snap_len.append(length / pieces)
    return snap_a, snap_b, snap_len


def build_csr(n_nodes, seg_a, seg_b, seg_len):
    """無向グラフを CSR 形式（offsets, neighbors, lengths）で作る。"""
    degree = array("i", [0]) * n_nodes
    for k in range(len(seg_a)):
        degree[seg_a[k]] += 1
        degree[seg_b[k]] += 1
    offsets = array("q", [0]) * (n_nodes + 1)
    total = 0
    for i in range(n_nodes):
        offsets[i] = total
        total += degree[i]
    offsets[n_nodes] = total
    neighbors = array("i", [0]) * total
    lengths = array("f", [0]) * total
    cursor = array("q", offsets)
    for k in range(len(seg_a)):
        a, b, length = seg_a[k], seg_b[k], seg_len[k]
        pos = cursor[a]
        neighbors[pos] = b
        lengths[pos] = length
        cursor[a] = pos + 1
        pos = cursor[b]
        neighbors[pos] = a
        lengths[pos] = length
        cursor[b] = pos + 1
    return offsets, neighbors, lengths


# --- スナップ ----------------------------------------------------------------

class SnapIndex:
    """セグメントを緯度経度グリッドへ登録し、最寄りセグメントを探す。"""

    CELL_LAT = 0.004   # 約444m
    CELL_LON = 0.005   # 緯度33度付近で約467m
    MAX_RING = 12      # 探索上限（約5km）。届かなければスナップ不可

    def __init__(self, node_lat, node_lon, seg_a, seg_b):
        self.node_lat = node_lat
        self.node_lon = node_lon
        self.seg_a = seg_a
        self.seg_b = seg_b
        self.grid = {}  # (i, j) -> array('i') セグメント添字
        for idx in range(len(seg_a)):
            lat_a, lon_a = node_lat[seg_a[idx]], node_lon[seg_a[idx]]
            lat_b, lon_b = node_lat[seg_b[idx]], node_lon[seg_b[idx]]
            i0 = int(math.floor(min(lat_a, lat_b) / self.CELL_LAT))
            i1 = int(math.floor(max(lat_a, lat_b) / self.CELL_LAT))
            j0 = int(math.floor(min(lon_a, lon_b) / self.CELL_LON))
            j1 = int(math.floor(max(lon_a, lon_b) / self.CELL_LON))
            for i in range(i0, i1 + 1):
                for j in range(j0, j1 + 1):
                    cell = self.grid.get((i, j))
                    if cell is None:
                        cell = self.grid[(i, j)] = array("i")
                    cell.append(idx)

    def snap(self, lat, lon):
        """最寄りセグメントへ投影する。

        戻り値: (segment_index, t, snap_distance_m) または None。
        t はセグメント始点から投影点までの割合（0..1）。
        """
        m_lat, m_lon = meters_per_degree(lat)
        ci = int(math.floor(lat / self.CELL_LAT))
        cj = int(math.floor(lon / self.CELL_LON))
        # セル1辺のメートル換算（リング探索の打ち切り判定用）
        cell_m = min(self.CELL_LAT * m_lat, self.CELL_LON * m_lon)
        best = None  # (snap_m, seg_idx, t)
        seen = set()
        for ring in range(self.MAX_RING + 1):
            # このリング以降のセルは最低でも (ring-1)*cell_m 以上離れている
            if best is not None and ring >= 2 and (ring - 1) * cell_m > best[0]:
                break
            for i in range(ci - ring, ci + ring + 1):
                for j in range(cj - ring, cj + ring + 1):
                    if max(abs(i - ci), abs(j - cj)) != ring:
                        continue
                    for idx in self.grid.get((i, j), ()):
                        if idx in seen:
                            continue
                        seen.add(idx)
                        a, b = self.seg_a[idx], self.seg_b[idx]
                        # ポールを原点とする局所メートル座標
                        ax = (self.node_lon[a] - lon) * m_lon
                        ay = (self.node_lat[a] - lat) * m_lat
                        bx = (self.node_lon[b] - lon) * m_lon
                        by = (self.node_lat[b] - lat) * m_lat
                        dx, dy = bx - ax, by - ay
                        denom = dx * dx + dy * dy
                        t = 0.0 if denom == 0 else -(ax * dx + ay * dy) / denom
                        t = min(1.0, max(0.0, t))
                        dist = math.hypot(ax + dx * t, ay + dy * t)
                        if best is None or dist < best[0]:
                            best = (dist, idx, t)
        if best is None:
            return None
        return best[1], best[2], best[0]

    def candidates(self, lat, lon, max_m):
        """スナップ距離 max_m 以内のセグメント候補を距離順に返す。

        戻り値: [(snap_m, segment_index, t), ...]。max_m がセル1辺
        （約444m）未満である前提で周囲3x3セルだけを見る。
        """
        m_lat, m_lon = meters_per_degree(lat)
        ci = int(math.floor(lat / self.CELL_LAT))
        cj = int(math.floor(lon / self.CELL_LON))
        out = []
        seen = set()
        for i in range(ci - 1, ci + 2):
            for j in range(cj - 1, cj + 2):
                for idx in self.grid.get((i, j), ()):
                    if idx in seen:
                        continue
                    seen.add(idx)
                    a, b = self.seg_a[idx], self.seg_b[idx]
                    ax = (self.node_lon[a] - lon) * m_lon
                    ay = (self.node_lat[a] - lat) * m_lat
                    bx = (self.node_lon[b] - lon) * m_lon
                    by = (self.node_lat[b] - lat) * m_lat
                    dx, dy = bx - ax, by - ay
                    denom = dx * dx + dy * dy
                    t = 0.0 if denom == 0 else -(ax * dx + ay * dy) / denom
                    t = min(1.0, max(0.0, t))
                    dist = math.hypot(ax + dx * t, ay + dy * t)
                    if dist <= max_m:
                        out.append((dist, idx, t))
        out.sort()
        return out


# --- ポール・ペア ------------------------------------------------------------

def load_poles(stops_index_path):
    """stops-index.json からポール一覧を読む。戻り値: ([{id,lat,lon,stop_name}], serviceDate)"""
    with open(stops_index_path, encoding="utf-8") as f:
        data = json.load(f)
    poles = []
    for stop in data["stops"]:
        for pole in stop.get("poles", []):
            poles.append({
                "id": pole["id"],
                "lat": pole["lat"],
                "lon": pole["lon"],
                "stop_name": stop.get("name", ""),
            })
    return poles, data.get("serviceDate")


def find_pairs(poles, max_straight_m):
    """直線距離 max_straight_m 以内の無向ポールペア [(i, j, straight_m)]。"""
    cell_lat = max_straight_m / 110000.0
    cell_lon = max_straight_m / 93000.0
    grid = {}
    for idx, p in enumerate(poles):
        key = (int(math.floor(p["lat"] / cell_lat)),
               int(math.floor(p["lon"] / cell_lon)))
        grid.setdefault(key, []).append(idx)
    pairs = []
    for idx, p in enumerate(poles):
        ci = int(math.floor(p["lat"] / cell_lat))
        cj = int(math.floor(p["lon"] / cell_lon))
        for i in range(ci - 1, ci + 2):
            for j in range(cj - 1, cj + 2):
                for other in grid.get((i, j), ()):
                    if other <= idx:
                        continue
                    q = poles[other]
                    d = haversine_m(p["lat"], p["lon"], q["lat"], q["lon"])
                    if d <= max_straight_m:
                        pairs.append((idx, other, d))
    return pairs


def component_nodes(offsets, neighbors, seg_a, seg_b, seg_idx, cap):
    """セグメント seg_idx の属するコンポーネントのノード集合（cap で打ち切り）。

    集合の大きさが cap に達したら「cap 以上」とみなしてよい。
    """
    seen = {seg_a[seg_idx], seg_b[seg_idx]}
    stack = list(seen)
    while stack and len(seen) < cap:
        node = stack.pop()
        for pos in range(offsets[node], offsets[node + 1]):
            neighbor = neighbors[pos]
            if neighbor not in seen:
                seen.add(neighbor)
                stack.append(neighbor)
                if len(seen) >= cap:
                    break
    return seen


def dijkstra(offsets, neighbors, lengths, sources, cutoff_m):
    """sources: [(node_idx, initial_distance)] から打ち切り付き Dijkstra。"""
    dist = {}
    heap = []
    for node, d0 in sources:
        if d0 < dist.get(node, math.inf):
            dist[node] = d0
            heapq.heappush(heap, (d0, node))
    while heap:
        d, node = heapq.heappop(heap)
        if d > dist.get(node, math.inf):
            continue
        if d > cutoff_m:
            break
        for pos in range(offsets[node], offsets[node + 1]):
            nd = d + lengths[pos]
            neighbor = neighbors[pos]
            if nd <= cutoff_m and nd < dist.get(neighbor, math.inf):
                dist[neighbor] = nd
                heapq.heappush(heap, (nd, neighbor))
    return dist


def main():
    parser = argparse.ArgumentParser(
        description="ポールペア徒歩距離キャッシュ生成")
    parser.add_argument("--stops-index", required=True,
                        help="生成済み stops-index.json のパス")
    parser.add_argument("--pbf",
                        default=os.path.expanduser(
                            "~/workspace/board-osm-scratch/kyushu-latest.osm.pbf"),
                        help="Geofabrik 九州 PBF のパス")
    parser.add_argument("--out",
                        default=os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                             "walk_distances.json"),
                        help="出力先 walk_distances.json")
    parser.add_argument("--bbox", nargs=4, type=float, default=list(DEFAULT_BBOX),
                        metavar=("MIN_LAT", "MIN_LON", "MAX_LAT", "MAX_LON"))
    args = parser.parse_args()
    bbox = tuple(args.bbox)

    poles, service_date = load_poles(args.stops_index)
    print(f"ポール: {len(poles)} (stops-index serviceDate={service_date})", flush=True)

    pairs = find_pairs(poles, PAIR_MAX_STRAIGHT_M)
    print(f"対象ペア（直線{PAIR_MAX_STRAIGHT_M:.0f}m以内）: {len(pairs)}", flush=True)

    # PBF ヘッダから抽出日時を取得
    reader = osmium.io.Reader(args.pbf)
    extract_ts = reader.header().get("osmosis_replication_timestamp")
    del reader
    print(f"PBF抽出日時: {extract_ts}", flush=True)

    print("PBF読み込み（徒歩可能way抽出）...", flush=True)
    builder = GraphBuilder(bbox)
    builder.apply_file(args.pbf, locations=True, idx="flex_mem")
    builder.add_manual_links()
    print(f"  way: {builder.way_count}, セグメント: {len(builder.seg_a)}, "
          f"ノード: {len(builder.node_lat)}", flush=True)
    builder.node_index = None  # OSM id -> 添字の対応は以後不要

    snap_a, snap_b, snap_len = split_segments(builder)
    builder.seg_a = builder.seg_b = builder.seg_len = None
    print(f"スナップ用セグメント（分割後）: {len(snap_a)}, "
          f"ノード（仮想含む）: {len(builder.node_lat)}", flush=True)

    offsets, neighbors, lengths = build_csr(
        len(builder.node_lat), snap_a, snap_b, snap_len)
    print(f"グラフ辺（無向×2）: {len(neighbors)}", flush=True)

    # スナップ（対象ペアに現れるポールのみ）。
    # 基本は最寄りセグメント1件。最寄りが孤立小断片（MIN_COMPONENT_NODES
    # 未満のコンポーネント）の場合は、RESCUE_SNAP_MAX_M 以内で最も近い
    # 大コンポーネントのセグメントを第2候補として追加する（docstring参照）。
    snap_index = SnapIndex(builder.node_lat, builder.node_lon, snap_a, snap_b)
    needed = sorted({i for i, _, _ in pairs} | {j for _, j, _ in pairs})
    snaps = {}  # pole index -> [(seg_idx, t, snap_m), ...]（1〜2件）or None
    small_component_poles = 0
    rescued_poles = 0
    for idx in needed:
        p = poles[idx]
        nearest = snap_index.snap(p["lat"], p["lon"])
        if nearest is None:
            snaps[idx] = None
            continue
        cand_list = [nearest]
        comp = component_nodes(offsets, neighbors, snap_a, snap_b,
                               nearest[0], MIN_COMPONENT_NODES)
        if len(comp) < MIN_COMPONENT_NODES:
            small_component_poles += 1
            small_nodes = set(comp)  # 調査済み小断片のノード（再調査回避）
            for dist, seg_idx, t in snap_index.candidates(
                    p["lat"], p["lon"], RESCUE_SNAP_MAX_M):
                if snap_a[seg_idx] in small_nodes or snap_b[seg_idx] in small_nodes:
                    continue
                comp = component_nodes(offsets, neighbors, snap_a, snap_b,
                                       seg_idx, MIN_COMPONENT_NODES)
                if len(comp) >= MIN_COMPONENT_NODES:
                    cand_list.append((seg_idx, t, dist))
                    rescued_poles += 1
                    break
                small_nodes |= comp
        snaps[idx] = cand_list
    snap_dists_sorted = sorted(s[0][2] for s in snaps.values() if s is not None)
    unsnapped = [idx for idx in needed if snaps[idx] is None]
    print(f"スナップ対象ポール: {len(needed)}, スナップ不可: {len(unsnapped)}", flush=True)
    print(f"最寄りが孤立小断片のポール: {small_component_poles}, "
          f"うち第2候補追加: {rescued_poles}", flush=True)
    if snap_dists_sorted:
        print(f"スナップ距離（最寄り）: 中央値 {percentile(snap_dists_sorted, 0.5):.1f}m, "
              f"90% {percentile(snap_dists_sorted, 0.9):.1f}m, "
              f"99% {percentile(snap_dists_sorted, 0.99):.1f}m, "
              f"最大 {snap_dists_sorted[-1]:.1f}m", flush=True)
        over100 = [(snaps[idx][0][2], idx) for idx in needed
                   if snaps[idx] is not None and snaps[idx][0][2] > 100]
        print(f"スナップ距離100m超: {len(over100)}件", flush=True)
        for dist, idx in sorted(over100, reverse=True)[:15]:
            p = poles[idx]
            print(f"  {dist:.0f}m {p['id']} {p['stop_name']}", flush=True)

    # ペアごとの道のり計算。無向なので、未確定ペアを持つポールから
    # Dijkstra を1回回してそのポールの全ペアを確定させる。
    partners = {}
    for i, j, straight in pairs:
        partners.setdefault(i, []).append(j)
        partners.setdefault(j, []).append(i)

    def pole_sources(idx):
        """ポールからグラフへ入る初期距離 [(node_idx, 距離)]。スナップ不可は None。

        スナップ候補（1〜2件）全ての両端を初期点にする。
        """
        cand_list = snaps[idx]
        if cand_list is None:
            return None
        sources = []
        for seg_idx, t, snap_m in cand_list:
            length = snap_len[seg_idx]
            sources.append((snap_a[seg_idx], snap_m + t * length))
            sources.append((snap_b[seg_idx], snap_m + (1 - t) * length))
        return sources

    def pair_distance(src_idx, dst_idx, dist):
        """Dijkstra 結果 dist（src起点）から dst ポールまでの道のり。無ければ None。"""
        src_cands, dst_cands = snaps[src_idx], snaps[dst_idx]
        if src_cands is None or dst_cands is None:
            return None
        best = math.inf
        # 同一セグメント上なら直接移動も候補
        for src_seg, src_t, src_snap_m in src_cands:
            for dst_seg, dst_t, dst_snap_m in dst_cands:
                if src_seg == dst_seg:
                    best = min(best, abs(src_t - dst_t) * snap_len[src_seg]
                               + src_snap_m + dst_snap_m)
        for seg_idx, t, snap_m in dst_cands:
            length = snap_len[seg_idx]
            for node, along in ((snap_a[seg_idx], t * length),
                                (snap_b[seg_idx], (1 - t) * length)):
                if node in dist:
                    best = min(best, dist[node] + along + snap_m)
        if best == math.inf or best > DIJKSTRA_CUTOFF_M:
            return None
        return best

    results = {}  # (i, j) i<j -> 道のり m or None
    straight_of = {(i, j): s for i, j, s in pairs}
    for idx in needed:
        pending = [j for j in partners[idx]
                   if (min(idx, j), max(idx, j)) not in results]
        if not pending:
            continue
        sources = pole_sources(idx)
        dist = dijkstra(offsets, neighbors, lengths, sources,
                        DIJKSTRA_CUTOFF_M) if sources else {}
        for j in pending:
            results[(min(idx, j), max(idx, j))] = pair_distance(idx, j, dist)

    # 手動上書き（自由通路等。根拠は MANUAL_PAIR_OVERRIDES 参照）
    pole_index_by_id = {p["id"]: i for i, p in enumerate(poles)}
    for (id_a, id_b), meters in MANUAL_PAIR_OVERRIDES.items():
        i, j = pole_index_by_id.get(id_a), pole_index_by_id.get(id_b)
        if i is None or j is None:
            continue
        key = (min(i, j), max(i, j))
        if key in results:
            results[key] = float(meters)

    # 出力（キー "ポールA|ポールB"、A<B 文字列比較、値は整数メートル or null）
    out_pairs = {}
    for (i, j), walk in results.items():
        a, b = poles[i]["id"], poles[j]["id"]
        if b < a:
            a, b = b, a
        out_pairs[f"{a}|{b}"] = None if walk is None else int(round(walk))
    out_pairs = dict(sorted(out_pairs.items()))

    jst = timezone(timedelta(hours=9))
    meta = {
        "source": "OpenStreetMap contributors",
        "license": "ODbL 1.0 (https://opendatacommons.org/licenses/odbl/1-0/)",
        "attribution": "© OpenStreetMap contributors",
        "osmExtract": "Geofabrik kyushu-latest.osm.pbf",
        "osmExtractTimestamp": extract_ts,
        "generatedAt": datetime.now(jst).strftime("%Y-%m-%d"),
        "stopsIndexServiceDate": service_date,
        "bbox": {"minLat": bbox[0], "minLon": bbox[1],
                 "maxLat": bbox[2], "maxLon": bbox[3]},
        "pairCondition": f"ポール同士の直線距離{PAIR_MAX_STRAIGHT_M:.0f}m以内の無向ペア",
        "cutoffMeters": int(DIJKSTRA_CUTOFF_M),
        "snapRule": "最寄りの徒歩可能セグメントへ投影。最寄りが孤立小断片"
                    f"（{MIN_COMPONENT_NODES}ノード未満のコンポーネント）の場合は"
                    f"{RESCUE_SNAP_MAX_M:.0f}m以内の大コンポーネント最寄り"
                    "セグメントも併用し短い方を採用。",
        "manualLinks": [
            {"name": link["name"], "lengthMeters": link["length_m"]}
            for link in MANUAL_PEDESTRIAN_LINKS
        ],
        "manualLinksNote": "OSMに描かれていない実在の歩行者通路"
                           "（駅自由通路等）を手動リンクとして足した分。"
                           "端点・長さの根拠は build_walk_distances.py 参照。",
        "format": "pairs のキーは \"ポールA|ポールB\"（A<B 文字列比較）、値は道のり"
                  "（徒歩経路距離、整数メートル）。経路が無い／打ち切り超過は null。"
                  "キー自体が無いペアは直線600m超（対象外）。",
        "poleCount": len(poles),
        "pairCount": len(out_pairs),
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "pairs": out_pairs}, f,
                  ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    print(f"出力: {args.out} ({os.path.getsize(args.out):,} bytes)", flush=True)

    # 統計
    walks = [v for v in out_pairs.values() if v is not None]
    nulls = len(out_pairs) - len(walks)
    within500 = sum(1 for v in walks if v <= 500)
    print(f"ペア総数 {len(out_pairs)}, 道のり500m以内 {within500}, "
          f"null {nulls}, 500m超（値あり） {len(walks) - within500}", flush=True)
    ratios = sorted(
        results[key] / straight_of[key]
        for key in results
        if results[key] is not None and straight_of[key] > 0)
    if ratios:
        print(f"道のり/直線比: 中央値 {percentile(ratios, 0.5):.3f}, "
              f"90% {percentile(ratios, 0.9):.3f}, 99% {percentile(ratios, 0.99):.3f}, "
              f"最大 {ratios[-1]:.3f} (n={len(ratios)})", flush=True)
    ratios500 = sorted(
        results[key] / straight_of[key]
        for key in results
        if results[key] is not None and results[key] <= 500 and straight_of[key] > 0)
    if ratios500:
        print(f"道のり/直線比（道のり500m以内のみ）: "
              f"中央値 {percentile(ratios500, 0.5):.3f}, "
              f"90% {percentile(ratios500, 0.9):.3f}, 最大 {ratios500[-1]:.3f} "
              f"(n={len(ratios500)})", flush=True)


if __name__ == "__main__":
    main()
