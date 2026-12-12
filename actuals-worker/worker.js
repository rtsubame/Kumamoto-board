// 熊本バス発車案内（外部公開版）— 実績蓄積 Worker（Durable Objects）
//
// 役割:
//   1分間隔で4事業者の GTFS-RT（trip_update / vpos_update）を観測し、
//   各便・各停留所の発車／到着実績をその運行日分だけ蓄積する。
//   蓄積結果は Pages 側 _worker.js の /api/actuals 経由で配信され、
//   フロントが路線図詳細の「実績」表示と終点到着判定に使う。
//   フィードから消えた便（終点到着済み）でも実績が残るのが目的。
//
// 観測の停止・再開（ユーザー条件）:
//   全てのバスの運行終了を確認したら、翌日の始発が動き出すまで
//   観測しない。判定はフィードの実状態に基づく:
//   - 観測のたびに「運行中の便」（未来の発車／到着時刻を持つ便、
//     または車両位置が存在する便）が残っているか数える
//   - 4事業者すべての trip_update 取得に成功し、運行中の便が0で、
//     その状態が5回連続し、かつ最後に観測した終点到着予測から
//     15分以上経過していたら「運行終了」と確認してアラームを止め、
//     翌運行日の 04:25 JST（始発 04:35 の前）に再開アラームを置く
//   - フィード取得に失敗した回は「終了確認」に数えない
//     （障害で空に見えても止まらない安全側）
//   - ウォッチドッグ（cron / ping）は、停止状態では再開時刻まで
//     観測を再開させない。アラームが消えていた場合に再開時刻の
//     アラームを置き直すだけにする
//
// 無料枠（Workers Free）:
//   DOリクエスト10万/日・行書き10万/日・Duration 13,000 GB-s/日。
//   1分間隔でも観測は約1,230回/日（運行時間帯のみ）で使用率は数%。
//   超過時はエラーで止まるだけで課金は発生しない。
//
// 蓄積形式（フロントの端末内観測ストアと同形＋到着実績）:
//   { serviceDate, generatedAt,
//     trips: { "<op>:<trip_id>": {
//       actuals:  { "<stop_sequence>": <発車実績 unix秒> },
//       arrivals: { "<stop_sequence>": <到着実績 unix秒> },
//       terminus: bool, terminusInferred: bool, terminusEta: unix秒|null,
//       vehSeq: <最後に観測した current_stop_sequence>|null,
//       vehStatus: "STOPPED_AT"|"IN_TRANSIT_TO"|...|null } } }

import { parseFeed } from "./gtfsrt.js";

const OPERATORS = ["sankobus", "dentetsu", "kumabus", "toshibus"];
const UPSTREAM_BASE = "https://km.bus-vision.jp/realtime";
const OBSERVE_INTERVAL_MS = 60 * 1000; // 1分間隔
const RESUME_HOUR_JST = 4; // 翌運行日の観測再開時刻（始発04:35の前）
const RESUME_MINUTE_JST = 25;
const EMPTY_CONFIRM_COUNT = 5; // 運行中0便を何回連続で確認したら終了とみなすか
const AFTER_LAST_ETA_SEC = 15 * 60; // 最後の終点到着予測から何秒後に止めてよいか
const JST_OFFSET_SEC = 9 * 3600;

// ---------- 時刻ユーティリティ（JST固定・閲覧環境TZ非依存） ----------
// 運行日: JST 04:00 で切り替わる（ボード本体と同じ）。
function serviceDateOf(nowUnix) {
  const jst = new Date((nowUnix + JST_OFFSET_SEC - 4 * 3600) * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(jst.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
function dayStartUnix(serviceDate) {
  return Date.parse(serviceDate + "T00:00:00+09:00") / 1000;
}
// 次の観測再開時刻（翌運行日 04:25 JST）の unix 秒。
// 現在が再開時刻前（深夜〜早朝）なら当日の再開時刻を返す。
function nextResumeUnix(nowUnix) {
  const sd = serviceDateOf(nowUnix);
  const todayResume = dayStartUnix(sd) + RESUME_HOUR_JST * 3600 + RESUME_MINUTE_JST * 60;
  if (nowUnix < todayResume) return todayResume;
  return todayResume + 24 * 3600;
}
function isBeforeResume(nowUnix) {
  // 運行日開始（04:00）〜再開時刻（04:25）の間も観測しない。
  // 04:00前に属する運行日は前日なので、ここでは当日04:25と比較する。
  const jst = new Date((nowUnix + JST_OFFSET_SEC) * 1000);
  const mins = jst.getUTCHours() * 60 + jst.getUTCMinutes();
  return mins >= 4 * 60 && mins < RESUME_HOUR_JST * 60 + RESUME_MINUTE_JST;
}

// ---------- 蓄積ロジック（テスト可能な純粋部分） ----------
function emptyBlob(serviceDate) {
  return { serviceDate, generatedAt: 0, trips: {} };
}

// 1回分の観測を blob へ反映する。
// feeds: { op: { tuOk, vpOk, tripUpdates: Map, vehicles: Map } }
// 戻り値: { activeTrips, lastEta }（運行終了判定用）
function accumulate(blob, feeds, nowUnix) {
  const sd = blob.serviceDate;
  const dayStart = dayStartUnix(sd);
  const windowLo = dayStart - 3600; // 妥当性ウィンドウ（別運行日の混入防止）
  const windowHi = dayStart + 28 * 3600;
  const plausible = (t) => t !== null && t !== undefined && t >= windowLo && t <= windowHi;
  let activeTrips = 0;
  let lastEta = null;
  const seenNow = new Set();

  for (const op of OPERATORS) {
    const feed = feeds[op];
    if (!feed) continue;
    for (const [rawId, tu] of feed.tripUpdates) {
      // start_date が運行日と違う便は対象外（深夜に翌日分が混ざる対策）
      const startDate = tu.trip && tu.trip.startDate;
      if (startDate && startDate !== sd.replaceAll("-", "")) continue;
      const id = `${op}:${rawId}`;
      seenNow.add(id);
      let maxSeq = null;
      let tripActive = false;
      let tripEta = null;
      for (const [seq, u] of tu.updates) {
        if (maxSeq === null || seq > maxSeq) maxSeq = seq;
        const dep = u.departure ? u.departure.time : null;
        const arr = u.arrival ? u.arrival.time : null;
        if ((plausible(dep) && dep > nowUnix) || (plausible(arr) && arr > nowUnix)) {
          tripActive = true;
        }
        if (plausible(arr) && (tripEta === null || arr > tripEta)) tripEta = arr;
        if (tu.canceled || u.scheduleRelationship === 1) continue; // 運休・通過は実績にしない
        if (plausible(dep) && dep <= nowUnix) {
          const e = ensureTrip(blob, id);
          if (e.actuals[String(seq)] === undefined) e.actuals[String(seq)] = dep;
        }
        if (plausible(arr) && arr <= nowUnix) {
          const e = ensureTrip(blob, id);
          if (e.arrivals[String(seq)] === undefined) e.arrivals[String(seq)] = arr;
        }
      }
      if (tripEta !== null && (lastEta === null || tripEta > lastEta)) lastEta = tripEta;
      const veh = feed.vehicles.get(rawId);
      if (veh) tripActive = true;
      if (tripActive) activeTrips++;
      if (maxSeq !== null || veh) {
        const e = ensureTrip(blob, id);
        if (tripEta !== null) e.terminusEta = tripEta;
        if (maxSeq !== null) e.maxSeq = maxSeq;
        if (veh && veh.currentStopSequence !== null && veh.currentStopSequence !== undefined) {
          if (e.vehSeq === null || veh.currentStopSequence >= e.vehSeq) {
            e.vehSeq = veh.currentStopSequence;
            e.vehStatus = veh.currentStatus === 1 ? "STOPPED_AT"
              : veh.currentStatus === 0 ? "INCOMING_AT" : "IN_TRANSIT_TO";
          }
        }
        // 終点到着（直接観測）: 最終停留所の到着実績がある、
        // または車両が最終停留所に停車中
        const lastArr = e.arrivals[String(maxSeq)];
        if ((lastArr !== undefined && lastArr <= nowUnix) ||
            (veh && veh.currentStopSequence >= maxSeq && veh.currentStatus === 1)) {
          e.terminus = true;
          e.terminusInferred = false;
        } else if (e.terminusInferred && (tripActive || veh)) {
          e.terminus = false; // 推定後に再出現したら撤回
          e.terminusInferred = false;
        }
      }
    }
    // TripUpdate に無く車両だけある便も運行中として数える
    for (const rawId of feed.vehicles.keys()) {
      if (!feed.tripUpdates.has(rawId)) {
        seenNow.add(`${op}:${rawId}`);
        activeTrips++;
      }
    }
  }

  // 消失推定: 以前見えていた便が両フィードから消え、終点到着予測を
  // 過ぎていたら終点到着と推定する（全フィード取得成功時のみ）。
  const allOk = OPERATORS.every((op) => feeds[op] && feeds[op].tuOk && feeds[op].vpOk);
  if (allOk) {
    for (const [id, e] of Object.entries(blob.trips)) {
      if (seenNow.has(id) || e.terminus) continue;
      if (e.terminusEta !== null && e.terminusEta !== undefined && e.terminusEta <= nowUnix) {
        e.terminus = true;
        e.terminusInferred = true;
      }
    }
  }
  blob.generatedAt = nowUnix;
  return { activeTrips, lastEta, allOk };
}

function ensureTrip(blob, id) {
  let e = blob.trips[id];
  if (!e) {
    e = { actuals: {}, arrivals: {}, terminus: false, terminusInferred: false,
      terminusEta: null, vehSeq: null, vehStatus: null, maxSeq: null };
    blob.trips[id] = e;
  }
  return e;
}

// 運行終了と確認してよいか（安全側判定）。
// state: { emptyStreak, lastEtaSeen }
function shouldStopObserving(obs, state, nowUnix) {
  if (!obs.allOk) return false; // 取得失敗時は止めない
  if (obs.activeTrips > 0) return false;
  if (state.emptyStreak < EMPTY_CONFIRM_COUNT) return false;
  if (state.lastEtaSeen !== null && nowUnix < state.lastEtaSeen + AFTER_LAST_ETA_SEC) return false;
  // 深夜帯以外（日中に全便消えた等）は異常とみなして止めない。
  // 22:00 JST より前は停止しない（最終便到着は通常24時台）。
  const dayStart = dayStartUnix(serviceDateOf(nowUnix));
  if (nowUnix < dayStart + 22 * 3600) return false;
  return true;
}

// ---------- フィード取得 ----------
async function fetchFeeds() {
  const feeds = {};
  await Promise.all(OPERATORS.map(async (op) => {
    const merged = { tripUpdates: new Map(), vehicles: new Map(), tuOk: false, vpOk: false };
    for (const kind of ["trip_update", "vpos_update"]) {
      try {
        const res = await fetch(`${UPSTREAM_BASE}/${op}_${kind}.bin`);
        if (!res.ok) continue;
        const parsed = parseFeed(new Uint8Array(await res.arrayBuffer()));
        for (const [k, v] of parsed.tripUpdates) merged.tripUpdates.set(k, v);
        for (const [k, v] of parsed.vehicles) merged.vehicles.set(k, v);
        if (kind === "trip_update") merged.tuOk = true;
        else merged.vpOk = true;
      } catch (_e) { /* この事業者だけ失敗として扱う */ }
    }
    feeds[op] = merged;
  }));
  return feeds;
}

// ---------- Durable Object 本体 ----------
export class ActualsStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }
  getJson(key, fallback) {
    const rows = this.sql.exec("SELECT v FROM kv WHERE k = ?", key).toArray();
    if (!rows.length) return fallback;
    try { return JSON.parse(rows[0].v); } catch { return fallback; }
  }
  putJson(key, value) {
    this.sql.exec(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      key, JSON.stringify(value));
  }
  // state: { mode: "observing"|"stopped", emptyStreak, lastEtaSeen, resumeAt }
  loadState() {
    return this.getJson("state", { mode: "observing", emptyStreak: 0, lastEtaSeen: null, resumeAt: null });
  }
  saveState(state) { this.putJson("state", state); }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/actuals") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const sd = serviceDateOf(nowUnix);
      let blob = this.getJson("blob", null);
      if (!blob || blob.serviceDate !== sd) blob = emptyBlob(sd);
      // 観測が止まっていたら起こす（停止状態では起こさない）
      await this.ensureAlarm(nowUnix);
      return new Response(JSON.stringify(blob), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/watchdog" || url.pathname === "/ping") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const state = await this.ensureAlarm(nowUnix);
      return new Response(JSON.stringify(state), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }

  // アラームチェーンの健全化。停止状態では再開時刻のアラームを
  // 置き直すだけで、観測は再開させない。
  async ensureAlarm(nowUnix) {
    const state = this.loadState();
    const alarm = await this.ctx.storage.getAlarm();
    if (state.mode === "stopped") {
      const resumeAt = state.resumeAt || nextResumeUnix(nowUnix);
      if (nowUnix >= resumeAt) {
        // 再開時刻を過ぎているのに止まったまま（アラーム消失等）→ 再開
        state.mode = "observing";
        state.emptyStreak = 0;
        state.lastEtaSeen = null;
        state.resumeAt = null;
        this.saveState(state);
        await this.ctx.storage.setAlarm(Date.now());
      } else if (alarm === null) {
        await this.ctx.storage.setAlarm(resumeAt * 1000);
      }
      return state;
    }
    // observing: アラームが無ければ即時観測から再開する。
    // ただし始発前の時間帯（04:00〜04:25）は再開時刻まで待つ。
    if (alarm === null) {
      if (isBeforeResume(nowUnix)) {
        await this.ctx.storage.setAlarm(nextResumeUnix(nowUnix) * 1000);
      } else {
        await this.ctx.storage.setAlarm(Date.now());
      }
    }
    return state;
  }

  async alarm() {
    const nowUnix = Math.floor(Date.now() / 1000);
    const state = this.loadState();

    if (state.mode === "stopped") {
      if (state.resumeAt && nowUnix < state.resumeAt) {
        // 早すぎるアラーム（ウォッチドッグ等）では観測しない
        await this.ctx.storage.setAlarm(state.resumeAt * 1000);
        return;
      }
      // 再開時刻到達 → 観測再開（下の通常観測へ落ちる）
      state.mode = "observing";
      state.emptyStreak = 0;
      state.lastEtaSeen = null;
      state.resumeAt = null;
    }
    if (isBeforeResume(nowUnix)) {
      await this.ctx.storage.setAlarm(nextResumeUnix(nowUnix) * 1000);
      this.saveState(state);
      return;
    }

    const sd = serviceDateOf(nowUnix);
    let blob = this.getJson("blob", null);
    if (!blob || blob.serviceDate !== sd) blob = emptyBlob(sd); // 運行日リセット

    const feeds = await fetchFeeds();
    const obs = accumulate(blob, feeds, nowUnix);
    this.putJson("blob", blob);

    if (obs.lastEta !== null &&
        (state.lastEtaSeen === null || obs.lastEta > state.lastEtaSeen)) {
      state.lastEtaSeen = obs.lastEta;
    }
    if (obs.allOk && obs.activeTrips === 0) state.emptyStreak++;
    else if (obs.activeTrips > 0) state.emptyStreak = 0;
    // 取得失敗時は emptyStreak を増やしも減らしもしない

    if (shouldStopObserving(obs, state, nowUnix)) {
      const resumeAt = nextResumeUnix(nowUnix);
      state.mode = "stopped";
      state.resumeAt = resumeAt;
      state.emptyStreak = 0;
      this.saveState(state);
      await this.ctx.storage.setAlarm(resumeAt * 1000);
      return;
    }
    this.saveState(state);
    await this.ctx.storage.setAlarm(Date.now() + OBSERVE_INTERVAL_MS);
  }
}

// ---------- Worker 本体（DO定義＋ウォッチドッグ） ----------
function stub(env) {
  const id = env.ACTUALS.idFromName("kumamoto-board-actuals");
  return env.ACTUALS.get(id);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/actuals" || url.pathname === "/ping") {
      return stub(env).fetch(request);
    }
    return new Response("kumamoto-board-actuals", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
  // cron ウォッチドッグ: アラームチェーンが切れていたら復旧させる。
  // 停止状態では DO 側が再開時刻まで観測しないため、勝手に再開しない。
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(stub(env).fetch("https://actuals.local/watchdog"));
  },
};

// テスト用エクスポート（Node単体検証）
export const __test = {
  accumulate, emptyBlob, shouldStopObserving,
  serviceDateOf, nextResumeUnix, isBeforeResume, dayStartUnix,
};
