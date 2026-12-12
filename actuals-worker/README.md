# 実績蓄積 Worker（Durable Objects）

終点到着済みの便でも路線図詳細に各バス停の遅れ実績を表示するための、
サーバー側観測・蓄積コンポーネントです。あわせて、同じ観測に相乗りして
遅延ランキング（全便の最大遅れ要約）も蓄積します（下記）。

## 構成

- `worker.js` — Durable Object クラス `ActualsStore` と Worker 本体。
  DO アラームで1分間隔に4事業者の GTFS-RT（trip_update / vpos_update）を
  取得・解析し、その運行日分の実績ブロブ（約1〜2MB）を DO 内 SQLite の
  1行に保存します（運行日境界04:00でリセット）。
- `gtfsrt.js` — `site/gtfsrt.js` のコピー（ESM export に差し替え）。
  デコーダを直すときは両方に反映してください。
- 配信は Pages 側 `site/_worker.js` の `/api/actuals`（90秒共有キャッシュ）。
  Pages プロジェクトへの DO バインディングはリポジトリ直下の
  `wrangler.toml` で宣言します（`script_name` でこの Worker を参照）。

## 遅延ランキング

4事業者フィードの全便（桜町BT・熊本駅前を通らない便も含む）について、
便単位の要約だけを蓄積します（各停の実績時刻は保存しません）。

- 便ごとの最大遅れ（始発発車〜終点到着の到着・発車実績の最大）と
  その停留所・定刻・種別（到着/発車）、代表遅れ（発車、終点は到着）の
  隣接差の最大である最大増加区間、始発発車遅れ、運行中かどうかを保持
- 遅れ（分）は表示時刻同士の差 `floor((定刻+遅れ秒)/60)-floor(定刻/60)`
- 運休便・通過停留所は実績にせず、`start_date` が運行日と違う便は対象外。
  実績は既存 actuals と同じく最初に過去として観測した値を採用し、
  フィードが後から過去停の時刻を修正しても書き換えません
- 静的メタ情報（系統名・始発/行先・各停の定刻と名前）は前処理が出力する
  `https://kumamoto-board.pages.dev/ranking.json` を運行日ごとに1回取得し、
  DO 内（kv の `rankingMeta`）に保持します。取得失敗・運行日不一致
  （デプロイ前で前日分が返る等）の間は seq と遅れ（秒）だけを記録し、
  次回観測で再試行して、取得後に表示用フィールドを補完します
  （補完できるまではその便を API に出しません）
- 保存キー: `ranking`（当日分）／`rankingPrev`（前日確定分）／
  `rankingFinal`（運行終了確認時の確定スナップショット）。前日分は
  運行終了確認時（`rankingFinal`）と運行日切替時（`rankingPrev` へ移行）の
  両方で確定保存し、どちらでも漏れないようにしています。大きな JSON の
  ためチャンク分割して kv に保存します（観測ごとの書き込みは
  ランキング分でヘッダ＋チャンク2〜3行程度）
- 配信は Pages 側 `site/_worker.js` の `/api/ranking`（90秒共有キャッシュ、
  バインディング未設定時は404）。応答は
  `{ "today": RankingDay|null, "prev": RankingDay|null }` で、
  `RankingDay = { serviceDate, startedAt, generatedAt, totalTrips, entries }`、
  `Entry = { id, op, route, origin, originTime, dest, destTime,
  maxDelayMin, maxStop, maxStopSched, maxKind, running,
  incFrom, incTo, incMin, originDelayMin }` です。
  entries は実績を1停留所でも観測できた全便（定刻・早着便も含む。
  最大遅れ降順）で、表示フィルタと系統別・事業者別集計はフロント側で
  行います。`incMin` は増加区間が特定できない場合 null、増加が無い場合は
  0以下。`totalTrips` は静的データ由来のその運行日の全便数
  （メタ未取得なら null）、`startedAt` はその運行日の最初の観測時刻です
- 運行終了判定は従来どおり全フィード便が対象です（対象停留所を通らない
  便も数えるため、ランキング対象便の運行が残っている間は止まりません）

## 観測の停止・再開

全てのバスの運行終了を確認したら、翌日の始発が動き出すまで観測しません。

- 観測のたびに運行中の便（未来の発車／到着時刻を持つ便、車両位置が
  ある便）を数えます
- 4事業者すべての trip_update 取得に成功し、運行中0便が5回連続し、
  最後に観測した終点到着予測から15分以上経過し、22:00 JST 以降なら
  「運行終了」と確認してアラームを止め、翌運行日 04:25 JST
  （始発04:35の前）に再開アラームを置きます
- フィード取得失敗の回は終了確認に数えません（障害で誤停止しない）
- cron ウォッチドッグ（30分間隔）はアラームチェーンの復旧専用で、
  停止状態では再開時刻まで観測を再開させません

## デプロイ

このディレクトリで `wrangler deploy`（要: Workers Scripts 編集権限の
APIトークン）。GitHub Actions 経由の場合は `daily.yml` に
`wrangler deploy --config actuals-worker/wrangler.toml` 相当のステップを
追加してください。Pages 側は通常の `pages deploy` で、直下の
`wrangler.toml` のバインディングが反映されます。

デプロイ後、初回は `/ping`（workers.dev URL）またはボードの
`/api/actuals` アクセスでアラームチェーンが始まります。

## 無料枠

Workers Free の範囲内です（DOリクエスト10万/日・行書き10万/日・
Duration 13,000 GB-s/日に対し、使用率は数%）。遅延ランキング追加分は
観測（約1,230回/日）ごとにランキング要約の書き込み2〜3行程度
（約2,500〜3,700行/日、行書き上限の3%前後）と、`ranking.json` の
取得・保持（1回/日）だけです。超過時はエラーで止まるだけで課金は
発生しません。R2 は使いません。
