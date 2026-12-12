# 実績蓄積 Worker（Durable Objects）

終点到着済みの便でも路線図詳細に各バス停の遅れ実績を表示するための、
サーバー側観測・蓄積コンポーネントです。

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
Duration 13,000 GB-s/日に対し、使用率は数%）。超過時はエラーで
止まるだけで課金は発生しません。R2 は使いません。
