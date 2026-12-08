# GTFS-RT 中継 Worker（kumamoto-board-rt）

熊本駅前バス発車案内ボード（外部公開版）のうち、リアルタイム情報の
中継だけを担当する Cloudflare Worker です。

## 役割

- バスきたくまさん（`https://km.bus-vision.jp/realtime/`）の公開 GTFS-RT
  フィードは CORS ヘッダが無く、ブラウザから直接取得できません。
  この Worker が代わりに取得し、`GET /api/rt` で JSON として返します。
- 対象は 4 事業者（sankobus / dentetsu / kumabus / toshibus）×
  3 種別（trip_update / vpos_update / alrt_update）の計 12 フィードです。
- 応答形式は `{ generatedAt, feeds: { <事業者>: { trip_update, vpos_update, alrt_update } } }`
  で、各フィードは base64 文字列（取得失敗時は `null`）です。
- **protobuf の解析はしません。** デコードと解析はフロント（ブラウザ）側の
  担当です。この Worker は中継と base64 化だけを行います。

## 無料枠との関係

- Worker は protobuf 解析をしない軽い処理だけなので、Cloudflare Workers
  無料枠の CPU 時間制限（10ms）に抵触しにくい設計です。
- 応答は Cache API の共有キャッシュ（TTL 約 13 秒）に載せます。アクセスが
  増えても上流への取得は最大で 15 秒に 1 回程度に抑えられ、上流サーバへの
  負荷と Worker の実行回数の両方を抑えます。

## デプロイ

```bash
cd worker
npx wrangler deploy
```

- 初回は `npx wrangler login` で Cloudflare アカウントへのログインが必要です。
- 設定は `wrangler.toml` を参照してください。`workers.dev` ドメインで
  そのまま動作確認でき、独自ドメインでは同ファイル内のコメント例のように
  `/api/*` ルートを Pages と同一ドメインに割り当てる構成を推奨します
  （同一オリジンになるため CORS ヘッダは不要です）。

## エンドポイント

| メソッド | パス | 説明 |
| --- | --- | --- |
| GET | `/api/rt` | 12 フィードを束ねた JSON を返す |
| - | それ以外 | 404 |
