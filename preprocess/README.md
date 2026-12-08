# 前処理（preprocess/）

4事業者の静的GTFSから「その運行日分」の発車データを抽出し、
`site/data.json` を作るスクリプトです。

## 実行

```bash
# ローカル（ダウンロード済みコピーを再利用する場合）
python3 build_data.py --date 2026-12-08 \
  --feeds-dir /path/to/feeds --out ../site/data.json

# 上流から取得する場合（CIはこちら）
python3 build_data.py --download --out ../site/data.json
```

- `--date` 省略時は JST の運行日（03:00切替、03:00前は前日）を使う
- `--feeds-dir` には解凍済み `<feeds-dir>/x_<op>/` または ZIP `<feeds-dir>/<op>.zip` を置く
- 対象停留所: 熊本駅前（親 100339）／桜町バスターミナル（親 100002）
- 系統表示は前処理で確定させる（愛称変換: ひのくに号・やまびこ号・九州横断特急・
  たかちほ号・あまくさ号・たかもり号・空港リムジン・しろめぐりん／
  スラッシュ併記は乗車停留所の親によるヒューリスティクス解決）
- 都市間参考行（西鉄ひのくに号などGTFS外の便）は対象外（ルートREADME参照）
