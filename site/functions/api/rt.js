// 熊本駅前バス発車案内ボード（外部公開版）— GTFS-RT 中継 Pages Functions
//
// これは worker/worker.js の Pages Functions 版です。
// ロジック（12フィード束ね・Cache API s-maxage=13秒・base64 JSON返却）は
// worker.js と同一で、エントリポイントの形式だけが異なります:
//   Worker:        export default { async fetch(request, env, ctx) {...} }
//   Pages Functions: export async function onRequest(context) {...}
// このファイルは site/functions/api/rt.js に置かれ、Cloudflare Pages への
// デプロイだけで /api/rt として同一オリジンで公開されます（CORS不要）。
// worker/ 側は、将来独自ドメイン構成で /api/* を Worker に分離する場合の
// 代替として残しています（本線はこの Pages Functions 版）。
//
// 役割は「中継のみ」:
//   バスきたくまさん（km.bus-vision.jp）の公開 GTFS-RT フィードには
//   CORS ヘッダが無いため、ブラウザから直接 fetch できない。
//   この Function が代わりに 12 フィードを取得し、1 つの JSON に束ねて返す。
//
// やらないこと:
//   GTFS-RT protobuf の解析は一切しない。protobuf のデコード／パースは
//   CPU を食い、Cloudflare Workers 無料枠の CPU 時間制限（10ms）に
//   抵触しやすいため、解析はフロント側（ブラウザ）で行う設計にしている。
//   ここでは arrayBuffer を base64 文字列に変換して詰めるだけにする。
//
// 上流への配慮:
//   応答は Cache API の共有キャッシュに載せ、TTL（s-maxage=13 秒）の間は
//   上流へ一切アクセスしない。フロントの更新間隔は 15 秒なので、
//   アクセスが何人分あっても上流への取得は最大で 15 秒に 1 回程度に
//   抑えられる。「15 秒に 1 回以上は絶対に取りに行かない」設計である。
//   ※ 厳密にはキャッシュ失効直後に同時アクセスが重なると競合する余地が
//     あるが、Cache API の共有キャッシュにより通常は 1 回に集約される。

// 対象事業者（op）とフィード種別（kind）の組み合わせで 12 本になる。
const OPERATORS = ["sankobus", "dentetsu", "kumabus", "toshibus"];
const KINDS = ["trip_update", "vpos_update", "alrt_update"];

// 上流 URL の組み立て: https://km.bus-vision.jp/realtime/<op>_<kind>.bin
const UPSTREAM_BASE = "https://km.bus-vision.jp/realtime";

// 共有キャッシュのキーに使う固定 URL。
// 実在するホストである必要はなく、キャッシュ内での識別子として使う。
// 全利用者で同じキーを使うことで、応答を 1 つに共有できる。
const CACHE_KEY_URL = "https://rt-cache.local/api/rt";

// キャッシュ TTL（秒）。フロントの 15 秒更新より少しだけ短くし、
// 更新タイミングで古すぎるデータを掴み続けないようにする。
const CACHE_TTL_SECONDS = 13;

/**
 * ArrayBuffer を base64 文字列へ変換する。
 *
 * String.fromCharCode(...bytes) のように全バイトを一度に展開すると、
 * 大きなフィード（日中は数百 KB）で引数上限や CPU／メモリに当たる。
 * そのため 32KB ずつのチャンクに分けて文字列化し、最後に btoa する。
 * これは CPU を食わない軽い処理であり、protobuf 解析とは別物。
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const CHUNK_SIZE = 0x8000; // 32768 バイトずつ処理する
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const chunk = bytes.subarray(offset, offset + CHUNK_SIZE);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

/**
 * 1 フィードを取得して base64 化する。
 * 失敗した場合は例外にせず null を返す（呼び出し側で全体をエラーにしない）。
 */
async function fetchFeedAsBase64(op, kind) {
  const url = `${UPSTREAM_BASE}/${op}_${kind}.bin`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      return null;
    }
    const buffer = await res.arrayBuffer();
    return arrayBufferToBase64(buffer);
  } catch (_err) {
    // ネットワークエラー等: このフィードだけ null にし、他は返す。
    return null;
  }
}

/**
 * 12 フィードを並列取得し、フロントと合意済みの JSON 形式に組み立てる。
 *
 * 形式:
 * {
 *   "generatedAt": <unix秒>,
 *   "feeds": {
 *     "sankobus": {
 *       "trip_update": "<base64>",
 *       "vpos_update": "<base64>",
 *       "alrt_update": "<base64>"
 *     },
 *     "dentetsu": { ... }, "kumabus": { ... }, "toshibus": { ... }
 *   }
 * }
 * 取得失敗したフィードは null を入れる（全体をエラーにはしない）。
 */
async function buildResponseBody() {
  // 事業者 × 種別 の全組み合わせを並列に取得する（直列だと遅いため）。
  const jobs = [];
  for (const op of OPERATORS) {
    for (const kind of KINDS) {
      jobs.push(
        fetchFeedAsBase64(op, kind).then((value) => ({ op, kind, value })),
      );
    }
  }
  const results = await Promise.all(jobs);

  const feeds = {};
  for (const op of OPERATORS) {
    feeds[op] = {
      trip_update: null,
      vpos_update: null,
      alrt_update: null,
    };
  }
  for (const { op, kind, value } of results) {
    feeds[op][kind] = value;
  }

  return {
    generatedAt: Math.floor(Date.now() / 1000),
    feeds,
  };
}

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);

  // 対応するのは GET /api/rt のみ。それ以外はすべて 404。
  // （Pages Functions のルーティングでこのファイル自体が /api/rt に
  //   紐づくため、通常は pathname の不一致は起きないが、worker.js と
  //   同じ防御条件をそのまま残している。）
  if (request.method !== "GET" || url.pathname !== "/api/rt") {
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const cache = caches.default;
  const cacheKey = new Request(CACHE_KEY_URL, { method: "GET" });

  // まず共有キャッシュを見る。ヒット時は上流へ行かない。
  const cached = await cache.match(cacheKey);
  if (cached) {
    return cached;
  }

  // キャッシュミス時だけ、12 本を並列取得して JSON を組み立てる。
  const body = await buildResponseBody();

  const response = new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      // s-maxage は共有キャッシュ（Cache API / CDN）向けの TTL。
      // この値が上流アクセス間隔の下限を決める（上記の配慮コメント参照）。
      "Cache-Control": `public, s-maxage=${CACHE_TTL_SECONDS}`,
      // CORS について:
      //   Access-Control-Allow-Origin は付けない。
      //   この Function はフロントと同じ Cloudflare Pages プロジェクトから
      //   同一オリジン（/api/rt）で配信されるため、ブラウザからは
      //   同一オリジンへの fetch になり、CORS ヘッダ自体が不要である。
    },
  });

  // 応答を共有キャッシュへ保存する（次回以降はヒットさせる）。
  // レスポンス返却をブロックしないよう waitUntil で裏側で行う。
  context.waitUntil(cache.put(cacheKey, response.clone()));

  return response;
}
