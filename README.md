# 熊本駅前・桜町BT バス発車案内ボード（外部公開版）

Museスペース「熊本 バス発車案内」を、Cloudflareの無料枠で広く一般公開するために
再構成したパッケージです。**このリポジトリはローカル構築までで、まだデプロイしていません。**

データ出典は「バスきたくまさん オープンデータ」（CC BY 4.0）です。

## 構成（分離方式）

```
[GitHub Actions 日次] --前処理--> site/data.json（1日分の時刻表JSON）
[訪問者のブラウザ] <--静的配信-- Cloudflare Pages（site/）
[訪問者のブラウザ] --/api/rt--> Cloudflare Pages Functions（中継のみ・解析しない）
                                    └── 共有キャッシュ13秒で
                                        km.bus-vision.jp の GTFS-RT 12本を束ねる
```

※ RT中継の本線は Pages Functions（`site/functions/api/rt.js`）で、Pagesへの
デプロイだけで同一オリジン `/api/rt` として有効になります（Worker単独デプロイや
CORS設定は不要）。`worker/` は将来独自ドメイン構成で `/api/*` をWorkerへ
分離する場合の代替として残しています。

なぜ分離するのか（検証済みの制約）:

- GTFSフィードにはCORSヘッダーが無く、ブラウザから直接取得できない → 中継が必須
- 静的GTFSは解凍すると約119MBあり、無料Worker（メモリ128MB／CPU 10ms）では解析不可能
  → 前処理はWorkerの外（GitHub Actions）で行い、1日分JSONにする
- GTFS-RTは昼間ピークでも12本合計 約0.7MB（2026-12-08実測: 7:30=643KB / 8:00=705KB / 8:30=679KB）
  → Workerは束ねて中継するだけ（CPUほぼゼロ）、protobufのデコードと合体はブラウザ側
- 上流への配慮: Workerの共有キャッシュにより、閲覧者が何人でも
  上流への取得は約15秒に1回へ一本化される

## ディレクトリ

| 場所 | 内容 |
|---|---|
| `preprocess/` | `build_data.py` — GTFS→`site/data.json` の前処理（詳細は `preprocess/README.md`） |
| `worker/` | GTFS-RT中継専用Worker（詳細は `worker/README.md`）。将来の独自ドメイン構成用の代替で、本線は `site/functions/` のPages Functions |
| `site/` | 静的フロント（`index.html` / `app.js` / `gtfsrt.js`）。`data.json` は前処理で生成 |
| `site/functions/` | Pages Functions: `api/rt.js` がGTFS-RT中継（本線）。Pagesデプロイで自動的に有効化 |
| `local-dev/` | ローカル開発用RTプロキシ（Workerの代替） |
| `.github/workflows/daily.yml` | 日次（04:00 JST）＋手動で前処理→Pagesデプロイ |

## 実装済み機能

- 停留所切替（熊本駅前／桜町バスターミナル）、のりば別タブ、「まとめ」（のりばごと次2便）
- 次のバスのヒーロー表示
- 遅れ状態: ○分遅れ／定刻／運行前／運行不明（＋運休）— 運行前・運行不明は始発地発車時刻が基準
- 位置ラベル: 始発／○つ前を出発／○つ前に停車中／停車中
- 主な行先への次のバス（到着定刻＋その停留所自身のTripUpdateからのみ予測）
- 運行情報（ServiceAlert の日本語テキスト）
- 表示中のみ15秒自動更新（非表示時は停止）＋手動更新ボタン
- CC BY 4.0準拠表示（オープンデータページへのリンク、CC BY 4.0リンク、加工表示、事業者4社の公式HPリンク、常時表示クレジット）
- 都市バス環状O系統（O1-0〜O4-0）の連続運行: 端末内観測（localStorage）で再現し、未観測は始発扱いにフォールバック
- TripUpdateの対応付けは **stop_sequenceキー**（stop_idキーだと環状便で終点側が始発側を上書きする実バグがあるため）

## ローカル実行手順

```bash
# 1. 前処理（ダウンロード済みGTFSがある場合。再取得する場合は --download）
python3 preprocess/build_data.py --date 2026-12-08 --feeds-dir <GTFSのある場所> --out site/data.json

# 2. RTプロキシ（別ターミナル、Workerの代替）
python3 local-dev/rt_proxy.py 8787

# 3. 静的サーバー（別ターミナル）
python3 -m http.server 8000 --directory site

# 4. ブラウザで開く
#    http://localhost:8000/?rt=http://localhost:8787/api/rt
```

## Cloudflareへのデプロイ手順（骨子・初心者向け）

必要なもの: **Cloudflareアカウント（無料）** と **GitHubアカウント**（このリポジトリを置く）。

1. Cloudflareにサインアップ（無料プラン。クレジットカード不要）
2. （代替構成用）Workerをデプロイ: `cd worker && npx wrangler login && npx wrangler deploy`
   → `kumamoto-board-rt.<アカウント>.workers.dev` が発行される
   ※ 本線のPages Functions方式ではこの手順は不要（RT中継は手順4のPagesデプロイで自動的に有効になる）
3. このリポジトリをGitHubへpushし、リポジトリの Settings > Secrets に
   `CLOUDFLARE_API_TOKEN`（Pages編集権限）と `CLOUDFLARE_ACCOUNT_ID` を登録
4. Actionsタブから `daily-build` を手動実行 → 前処理が走り、Pagesプロジェクト
   `kumamoto-board`（`kumamoto-board.pages.dev`）へデプロイされる
5. フロントとWorkerを同一オリジンにする（推奨）: 独自ドメインを使う場合は
   `worker/wrangler.toml` の routes 例を有効化して `/api/*` をWorkerへ向ける。
   独自ドメインを使わず `*.pages.dev` ＋ `*.workers.dev` で始める場合は、
   オリジンが異なるため Worker側にそのpages.devオリジン向けの
   `Access-Control-Allow-Origin` を明示追加する小変更が必要（現行Workerは
   同一オリジン前提でCORSヘッダを付けていない）。フロントのRT取得先は
   URLパラメータ `?rt=<WorkerのURL>/api/rt` で差し替え可能
6. 以後は毎日04:00 JSTに自動で時刻表が更新される。表示の手直しは
   `site/` を編集して再デプロイ（Actions手動実行）

費用: Pages・Workerとも無料枠内（Worker 100,000リクエスト/日）。
無料枠を超えても自動課金はされず、その日はRT中継がエラーになるだけです
（時刻表表示は継続します）。

## 現行ボード（Museスペース版）との差分・未移植機能（正直な一覧）

- **都市間参考行は未移植**: 西鉄ひのくに号、りんどう号、きりしま号、なんぷう号、
  サンライズ号、大分バスやまびこ号はGTFS外（公式時刻表PDF由来）のため対象外とした。
  年末年始ダイヤの抑制・注意バナーも含め、参考行に関する仕様はすべて未移植
- **便タップの路線図詳細は未移植**: 全停留所一覧・停留所ごとの予測・現在位置表示・
  降車不可表示などは無い
- **運賃表示は未移植**（GTFS運賃・参考行運賃とも）
- **経由地表示と強調バッジは未移植**: 経由地の列挙、スーパーノンストップ／
  大野インター経由などのバッジは無い
- **スラッシュ系統の解決は近似**: 現行ボードは全21ペアを実データ検証して解決するが、
  外部版は「S/T始まり＝熊本駅前側、もう一方＝桜町BT側」というヒューリスティクスで
  前処理時に確定させる。便によっては現行と表示が異なる可能性がある
- **連続運行の観測範囲**: 現行はサーバー側で継続観測するが、外部版は各端末が
  ページを開いてから観測した分だけが対象（開いた直後は始発表示になることがある）
- **主な行先セクション**: 熊本駅前は現行と同じ4行先。桜町BT側は外部版の定義として
  熊本駅前・熊本空港の2行先にした（現行の桜町BT専用ボードとは別物）
- **強制表示トグル**: 現行の開発者トグルの代わりに「発車済みも表示」チェックで代替
- **data.jsonのサイズ**: 両停留所対応のため約2.8MB（gzip約0.50MB）。
  検証時の見積もり（熊本駅前のみ約1.0MB／gzip 155KB）より大きい

## ローカル検証結果（2026-12-08実施）

- 前処理: 2026-12-08（火）分で 熊本駅前749発・桜町BT 1,858発、便数2,946便。
  熊本駅前の749発は現行ボードの実績規模（平日約750〜1,000便）と矛盾しない
- 合体ロジック単体検証（Node）: 今朝08:30の実RTスナップショットで
  TripUpdate/VehiclePosition のデコード件数が測定レポートと一致（203/42/31/92件）、
  遅れ・位置ラベル・行先到着予測が組み立つことを確認。
  環状便（熊本駅前を seq=1 と seq=32 で2回停車）で両方のSTUが独立に引けることも確認
- ライブ検証: ローカルプロキシ＋静的サーバーで実RT（09:07時点）を取得し、
  熊本駅前 次便08:58発「16分遅れ・6つ前を出発」など実データでの合体を確認
- 未検証: 実際のブラウザでのDOM描画と体感速度（デプロイ後の実機確認で足りる範囲）
