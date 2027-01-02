// 熊本駅前バス発車案内ボード（外部公開版）— GTFS-RT 中継 _worker.js
//
// これは Cloudflare Pages の advanced mode（_worker.js）用です。
// ロジックは worker/worker.js（単独 Worker 版）と同一で、配置場所と
// 振り分けだけが異なります:
//   - リクエストの pathname が /api/rt のときだけ GTFS-RT 中継処理を行う
//   - それ以外はすべて env.ASSETS.fetch(request) で静的アセットに委譲する
//     （index.html / app.js / data.json 等の通常配信はこの委譲で処理される）
// 以前使っていた Pages Functions 版（site/functions/api/rt.js）は、
// wrangler pages deploy で Functions がバンドルされず /api/rt が機能しなかった
// ため、この _worker.js 方式に切り替えた（functions/ 版は削除済み）。
// worker/ 側は、将来独自ドメイン構成で /api/* を単独 Worker に分離する場合の
// 代替として残しています（本線はこの _worker.js 版）。
//
// 役割は「中継のみ」:
//   バスきたくまさん（km.bus-vision.jp）の公開 GTFS-RT フィードには
//   CORS ヘッダが無いため、ブラウザから直接 fetch できない。
//   この Worker が代わりに 12 フィードを取得し、1 つの JSON に束ねて返す。
//   フロントと同じ Pages プロジェクトから同一オリジン（/api/rt）で
//   配信されるため、CORS ヘッダは不要である。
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
  const url = `${UPSTREAM_BASE}/${op}_${kind}.bin?t=${Math.floor(Date.now() / 1000)}`;
  try {
    // キャッシュバスター必須: 古い .bin 応答がサブリクエスト
    // キャッシュに固定されるのを防ぐ（2026-12-13 フィード凍結障害。
    // cf.cacheTtl=0 だけでは回避できないコロがあった）。
    // 上流アクセスは共有キャッシュ（13秒）で一本化されたまま。
    const res = await fetch(url, {
      cf: { cacheTtl: 0, cacheEverything: false },
      headers: { "Cache-Control": "no-cache" },
    });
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

/**
 * GET /api/rt への中継処理（worker/worker.js の fetch 本体と同一ロジック）。
 */
async function handleRtRelay(request, ctx) {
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
      //   フロントと同じ Cloudflare Pages プロジェクトから同一オリジン
      //   （/api/rt）で配信されるため、ブラウザからは同一オリジンへの
      //   fetch になり、CORS ヘッダ自体が不要である。
    },
  });

  // 応答を共有キャッシュへ保存する（次回以降はヒットさせる）。
  // レスポンス返却をブロックしないよう waitUntil で裏側で行う。
  ctx.waitUntil(cache.put(cacheKey, response.clone()));

  return response;
}

const ACTUALS_CACHE_KEY_URL = "https://rt-cache.local/api/actuals";
// 1便ずれ修正（2026-12-19）の読み出し時適用と、区間フィルター
// 経路選択肢の種別バッジ・主要バス停判定用 stopImportance 追加
// （2026-12-19）、経由地表示停留所 viaPoints 追加（2026-12-20）、
// viaPoints が空のまま長期キャッシュされた確定日区間応答の破棄
// （2026-12-20）、実績異常区間ラベルの回復・由来表示の修正
// （2026-12-23）、みなし終点到着への同区間観測所要時間の下限
// 追加と距離補正廃止（2026-12-24）、通常日の異常区間は区間末を
// 数える従来仕様への復帰と確定済み当日分の読み出し時修復
// （2026-12-26）、区間フィルター経路表記の道路名・地区名
// viaWords 追加（2026-12-30）を確定日の長期キャッシュに残った
// 旧応答へ阻まれないよう、キャッシュキーを更新
const RANKING_CACHE_KEY_URL = "https://rt-cache.local/api/ranking-v26";
const ACTUALS_CACHE_TTL_SECONDS = 90;

// GET /api/actuals: 実績蓄積 Durable Object（actuals-worker/）の
// その運行日分の実績ブロブを返す。90秒共有キャッシュで、訪問者数に
// かかわらず DO への読み取りを抑える。バインディング未設定（デプロイ
// 前など）の場合は 404 を返し、フロントは実績なしで表示継続する。
// GET /api/ranking: 同じ DO の遅延ランキング（当日分・前日分）を返す。
// キャッシュ・未設定時の扱いは /api/actuals と同じ。
// GET /api/ranking?date=YYYY-MM-DD: 保持範囲内（2026-12-13以降・
// 当日まで、90日保持）の指定日1日分を返す。確定済み日付は不変なので
// 日付ごとのキャッシュキーで長期キャッシュ（s-maxage=86400）し、
// 当日分・未確定分は90秒キャッシュに留める。
// GET /api/debug/snapshot?target=<unix秒>: デバッグモード用
// 12時間前再現記録（対象時刻以前で最も近い15秒間隔スナップ
// ショット、13時間保持）。記録が無い場合は snapshot=null と
// 保持範囲（earliest/latest）を返す（近似では埋めない）。
// GET /api/debug/data?version=<版ID>: スナップショットに紐付いた
// data.json（前運行日分を含む保持版）。版IDで不変のため長期キャッシュ。
// GET /api/ranking/detail?date=YYYY-MM-DD&id=<便ID>: 便タップ詳細
// （各停留所の定刻・通過時刻・遅れ、車両番号）。確定日は日付＋便ID
// キーで長期キャッシュ、当日分は90秒キャッシュ。
// GET /api/ranking/section?date=YYYY-MM-DD&from=<停留所名>&to=<停留所名>:
// 区間フィルター用の便別区間実績（蓄積側で計算）。過去日は
// detailDay アーカイブを日付範囲で読むため、同じ区間は共有キャッシュ
// （確定日は長期、当日分は90秒）で再計算を抑える。
// GET /api/ranking/stops?date=YYYY-MM-DD: 区間フィルターの停留所名
// 候補一覧（名前辞書1行読み）。from=<停留所名>（始点確定時）または
// to=<停留所名>（終点確定時）を付けると、もう片方の候補を直通バス
// がある停留所だけに絞って返す（過去日は detailDay 範囲読みのため
// 共有キャッシュで再計算を抑える。確定日は長期、当日分は90秒）。
const RANKING_FINAL_CACHE_TTL_SECONDS = 86400;
async function handleActuals(request, env, ctx) {
  return handleDoJson(env, ctx, "/actuals", ACTUALS_CACHE_KEY_URL,
    "actuals not configured");
}
async function handleRanking(request, env, ctx) {
  const date = new URL(request.url).searchParams.get("date");
  if (date === null) {
    return handleDoJson(env, ctx, "/ranking", RANKING_CACHE_KEY_URL,
      "ranking not configured");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return new Response(JSON.stringify({ day: null, error: "invalid date" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  return handleDoJson(env, ctx, `/ranking?date=${date}`,
    `${RANKING_CACHE_KEY_URL}?date=${date}`,
    "ranking not configured", { longCacheIfFinalized: true });
}
async function handleRankingDetail(request, env, ctx) {
  const params = new URL(request.url).searchParams;
  const date = params.get("date");
  const id = params.get("id");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !id) {
    return new Response(JSON.stringify({ detail: null, error: "invalid date or id" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  const q = `date=${encodeURIComponent(date)}&id=${encodeURIComponent(id)}`;
  return handleDoJson(env, ctx, `/ranking/detail?${q}`,
    `${RANKING_CACHE_KEY_URL}/detail?${q}`,
    "ranking not configured", { longCacheIfFinalized: true });
}
async function handleRankingSection(request, env, ctx) {
  const params = new URL(request.url).searchParams;
  const date = params.get("date");
  const from = params.get("from");
  const to = params.get("to");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !from || !to || from === to || from.length > 100 || to.length > 100) {
    return new Response(JSON.stringify({ section: null, error: "invalid date or stops" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  const q = `date=${encodeURIComponent(date)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  return handleDoJson(env, ctx, `/ranking/section?${q}`,
    `${RANKING_CACHE_KEY_URL}/section?${q}`,
    "ranking not configured", { longCacheIfFinalized: true });
}
async function handleRankingStops(request, env, ctx) {
  const params = new URL(request.url).searchParams;
  const date = params.get("date");
  const from = params.get("from");
  const to = params.get("to");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      (from && to) ||
      (from && from.length > 100) || (to && to.length > 100)) {
    return new Response(JSON.stringify({ stops: null, error: "invalid date" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  const anchor = from ? `&from=${encodeURIComponent(from)}`
    : to ? `&to=${encodeURIComponent(to)}` : "";
  return handleDoJson(env, ctx, `/ranking/stops?date=${date}${anchor}`,
    `${RANKING_CACHE_KEY_URL}/stops?date=${date}${anchor}`,
    "ranking not configured", { longCacheIfFinalized: true });
}
async function handleDebugSnapshot(request, env, ctx) {
  const target = new URL(request.url).searchParams.get("target");
  if (!target || !/^\d+$/.test(target)) {
    return new Response(JSON.stringify({ snapshot: null, error: "invalid target" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  // 対象時刻は12時間前で記録は確定済みのため、短時間キャッシュ可
  return handleDoJson(env, ctx, `/debug/snapshot?target=${target}`,
    `https://rt-cache.local/api/debug/snapshot?target=${target}`,
    "debug snapshot not configured", { ttlSeconds: 60 });
}
async function handleDebugData(request, env, ctx) {
  const version = new URL(request.url).searchParams.get("version") || "";
  if (!/^\d{4}-\d{2}-\d{2}-\d+-[0-9a-f]{12}$/.test(version)) {
    return new Response(JSON.stringify({ error: "invalid version" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  return handleDoJson(env, ctx,
    `/debug/data?version=${encodeURIComponent(version)}`,
    `https://rt-cache.local/api/debug/data?version=${encodeURIComponent(version)}`,
    "debug data not configured", { ttlSeconds: RANKING_FINAL_CACHE_TTL_SECONDS });
}
async function handleDoJson(env, ctx, path, cacheKeyUrl, notConfiguredError, opts = {}) {
  if (!env.ACTUALS) {
    return new Response(JSON.stringify({ error: notConfiguredError }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  const cache = caches.default;
  const cacheKey = new Request(cacheKeyUrl, { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;
  const stub = env.ACTUALS.get(env.ACTUALS.idFromName("kumamoto-board-actuals"));
  const upstream = await stub.fetch(`https://actuals.local${path}`);
  const body = await upstream.text();
  let ttl = opts.ttlSeconds ?? ACTUALS_CACHE_TTL_SECONDS;
  if (opts.longCacheIfFinalized && upstream.ok) {
    try {
      const json = JSON.parse(body);
      if (json && ((json.day && json.day.finalized) ||
          (json.detail && json.detail.finalized) ||
          (json.section && json.section.finalized) ||
          json.finalized)) {
        ttl = RANKING_FINAL_CACHE_TTL_SECONDS;
      }
    } catch (_e) { /* 短期キャッシュのまま */ }
  }
  const response = new Response(body, {
    status: upstream.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, s-maxage=${ttl}`,
    },
  });
  if (upstream.ok) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/actuals") {
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return handleActuals(request, env, ctx);
    }

    if (url.pathname === "/api/debug/snapshot") {
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return handleDebugSnapshot(request, env, ctx);
    }

    if (url.pathname === "/api/debug/data") {
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return handleDebugData(request, env, ctx);
    }

    if (url.pathname === "/api/ranking/detail") {
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return handleRankingDetail(request, env, ctx);
    }

    if (url.pathname === "/api/ranking/section" ||
        url.pathname === "/api/ranking/stops") {
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return url.pathname === "/api/ranking/section"
        ? handleRankingSection(request, env, ctx)
        : handleRankingStops(request, env, ctx);
    }

    if (url.pathname === "/api/ranking") {
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return handleRanking(request, env, ctx);
    }


    // /api/rt だけ中継処理を行う。
    if (url.pathname === "/api/rt") {
      // 対応するのは GET のみ。それ以外は 404（worker.js と同じ扱い）。
      if (request.method !== "GET") {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return handleRtRelay(request, ctx);
    }

    // それ以外はすべて静的アセット配信に委譲する（Pages advanced mode）。
    return env.ASSETS.fetch(request);
  },
};
