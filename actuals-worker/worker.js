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
//
// 遅延ランキング（2026-12-12 スペース版から移植）:
//   同じ1分間隔観測に相乗りし、4事業者フィードの全便（桜町BT・
//   熊本駅前を通らない便も含む）について便単位の要約だけを蓄積する
//   （各停の実績時刻はランキング側には保存しない）。便ごとの最大遅れ
//   （始発発車〜終点到着の到着・発車実績の最大）、その停留所・定刻・
//   種別、代表遅れ（発車、終点は到着）の隣接差の最大（最大増加区間）、
//   始発発車遅れ、運行中かどうかを保持し、/ranking で当日分・前日分を
//   返す。系統別・事業者別集計はフロント側で計算する。
//   静的メタ情報（系統名・始発／行先・各停の定刻と名前）は前処理が
//   出力する ranking.json を運行日ごとに1回取得して DO 内に保持する。
//   取得できるまでは seq と遅れ（秒）だけを記録し、取得後に表示用
//   フィールドを補完する。遅れ（分）は表示時刻同士の差
//   floor((定刻+遅れ秒)/60)-floor(定刻/60) で、メタ無し時は
//   floor(遅れ秒/60) を仮値として記録する（補完時に再計算される）。
//   実績は既存 actuals と同じく「最初に過去として観測した値」を採用し、
//   フィードが後から過去停の時刻を修正しても書き換えない。
//   保存キー: "ranking"（当日分）、"rankingPrev"（前日確定分）、
//   "rankingFinal"（運行終了確認時の確定スナップショット）、
//   "rankingMeta"（ranking.json の保持コピー）。いずれも大きな JSON の
//   ためチャンク分割して kv に保存する（putJsonChunked 参照）。

import { parseFeed } from "./gtfsrt.js";

const OPERATORS = ["sankobus", "dentetsu", "kumabus", "toshibus"];
const UPSTREAM_BASE = "https://km.bus-vision.jp/realtime";
const OBSERVE_INTERVAL_MS = 60 * 1000; // 1分間隔
const RESUME_HOUR_JST = 4; // 翌運行日の観測再開時刻（始発04:35の前）
const RESUME_MINUTE_JST = 25;
const EMPTY_CONFIRM_COUNT = 5; // 運行中0便を何回連続で確認したら終了とみなすか
const AFTER_LAST_ETA_SEC = 15 * 60; // 最後の終点到着予測から何秒後に止めてよいか
const JST_OFFSET_SEC = 9 * 3600;
const RANKING_META_URL = "https://kumamoto-board.pages.dev/ranking.json";
// 大きな JSON を kv へ保存するときのチャンク文字数。ranking.json は
// 平日で約3.7MB、ランキング要約は全便観測時で約1.6MBあり、1行に
// 収めるには大きいため分割する（1チャンク≦約1.3MB）。
const KV_CHUNK_CHARS = 1000000;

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
// 運行日の前日（"YYYY-MM-DD"）。
function prevDateStr(serviceDate) {
  const d = new Date((dayStartUnix(serviceDate) - 24 * 3600 + JST_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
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
// 注意: activeTrips は対象停留所（桜町BT・熊本駅前）を通る便だけでなく
// 4事業者フィードの全便を数える。運行終了判定は全便対象であり、
// 遅延ランキング（全便対象）もこの観測停止条件で漏れない。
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

// ---------- 遅延ランキング蓄積ロジック（テスト可能な純粋部分） ----------
// 状態: { serviceDate, startedAt, updatedAt, totalTrips,
//         entries: { "<op>:<trip_id>": entry } }
// entry（内部形式。API 形式への変換は rankingDayToApi）:
//   op                    事業者キー
//   r, o, ot, d, dt       系統名・始発地名・始発発車秒・行先名・終着到着秒
//                         （メタ取得前は null）
//   md, ms, mn, msc, mk   最大遅れ分・その seq・停留所名・定刻秒・種別
//                         ("arr"|"dep")。実績未観測なら md=null
//   od                    始発発車遅れ分（未観測なら null）
//   iF, iT, iM            最大増加区間の始点名・終点名・増加分
//                         （区間が特定できない場合は iM=null、
//                          増加が無い場合は iM<=0）
//   lr, pr                直近／その前の代表遅れ [seq, 分, 停留所名]
//                         （最大増加区間の隣接差計算用。要約のみ保存する
//                          ため各停の代表遅れ列は保持しない）
//   run                   運行中か（未来のイベントがある or 車両位置あり）
//   ws, wk                処理済み実績の水位（seq と arr=1/dep=2 の
//                         ビットマスク）。最初に過去として観測した値を
//                         採用し、後からの修正で書き換えないためのもの
//   p                     メタ未取得の間に記録した { "<seq>": [到着遅れ秒,
//                         発車遅れ秒] }。メタ取得後に補完して null に戻す
function emptyRanking(serviceDate) {
  return { serviceDate, startedAt: null, updatedAt: null, totalTrips: null, entries: {} };
}
function emptyRankingEntry(op) {
  return { op, r: null, o: null, ot: null, d: null, dt: null,
    md: null, ms: null, mn: null, msc: null, mk: null, od: null,
    iF: null, iT: null, iM: null, lr: null, pr: null,
    run: false, ws: 0, wk: 0, p: null };
}

// 遅れ（分）は表示時刻同士の差。メタ（定刻）が無い場合は
// floor(遅れ秒/60) を仮値とする（メタ取得後の補完で再計算される）。
function delayMinutes(schedSec, delaySec) {
  if (schedSec === null || schedSec === undefined) return Math.floor(delaySec / 60);
  return Math.floor((schedSec + delaySec) / 60) - Math.floor(schedSec / 60);
}

// メタの便 s（[[seq, namesのindex, 到着秒, 発車秒], ...]、seq昇順）から
// seq の行を引く。通常は seq が1から連番なので直接参照で当たる。
function metaStopOf(mt, seq) {
  const s = mt && mt.s;
  if (!s || !s.length) return null;
  const direct = s[seq - 1];
  if (direct && direct[0] === seq) return direct;
  let lo = 0, hi = s.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid][0] === seq) return s[mid];
    if (s[mid][0] < seq) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

function applyRankingEvent(e, seq, kind, delaySec, schedSec, stopName) {
  const min = delayMinutes(schedSec, delaySec);
  if (e.md === null || min > e.md) {
    e.md = min; e.ms = seq; e.mn = stopName; e.msc = schedSec; e.mk = kind;
  }
  return min;
}

function applyRankingRep(e, seq, min, stopName) {
  const updateInc = (fromName, toName, value) => {
    if (e.iM === null || value > e.iM) { e.iM = value; e.iF = fromName; e.iT = toName; }
  };
  if (e.lr && e.lr[0] === seq) {
    // 直近の代表遅れの修正（通常は水位で弾かれるが、メタ再取得時の
    // 補完などで入りうる）。直前区間だけ再計算する。
    if (min !== e.lr[1]) {
      if (e.pr) updateInc(e.pr[2], stopName, min - e.pr[1]);
      e.lr[1] = min; e.lr[2] = stopName;
    }
    return;
  }
  if (e.lr && seq < e.lr[0]) {
    // 過去区間の修正は直前区間（pr→lr）だけ追随する。要約のみ保存する
    // ため、それより前の区間の再計算はしない。
    if (e.pr && e.pr[0] === seq && min !== e.pr[1]) {
      updateInc(stopName, e.lr[2], e.lr[1] - min);
      e.pr[1] = min; e.pr[2] = stopName;
    }
    return;
  }
  if (e.lr) {
    updateInc(e.lr[2], stopName, min - e.lr[1]);
    e.pr = e.lr;
  }
  e.lr = [seq, min, stopName];
}

// 実績イベント列（seq昇順、同seqは到着→発車）を要約へ反映する。
// events: [{ seq, kind: "arr"|"dep", delaySec }]。メタ必須。
function processRankingEvents(e, meta, mt, events) {
  e.r = mt.r; e.o = mt.o; e.ot = mt.ot; e.d = mt.d; e.dt = mt.dt;
  if (!mt.s || !mt.s.length) return;
  const originSeq = mt.s[0][0];
  const terminusSeq = mt.s[mt.s.length - 1][0];
  for (const ev of events) {
    const bit = ev.kind === "arr" ? 1 : 2;
    if (ev.seq < e.ws || (ev.seq === e.ws && (e.wk & bit))) continue; // 処理済み
    if (ev.seq > e.ws) { e.ws = ev.seq; e.wk = bit; } else { e.wk |= bit; }
    const st = metaStopOf(mt, ev.seq);
    if (!st) continue; // 静的データに無い seq は名前・定刻が引けないため対象外
    const schedSec = ev.kind === "arr" ? st[2] : st[3];
    const stopName = meta.names[st[1]] ?? "";
    const min = applyRankingEvent(e, ev.seq, ev.kind, ev.delaySec, schedSec, stopName);
    if (ev.seq === originSeq && ev.kind === "dep" && e.od === null) e.od = min;
    // 代表遅れは発車（終点は到着）。隣接する代表遅れ同士の差が増加区間。
    const isRep = ev.seq === terminusSeq ? ev.kind === "arr" : ev.kind === "dep";
    if (isRep) applyRankingRep(e, ev.seq, min, stopName);
  }
}

// メタ未取得の間に seq と遅れだけ記録した分を、メタ取得後に補完する。
// 静的データに無い便（フィードのみの便）は補完できず p のまま残る
// （API には出さない）。補完した便数を返す。
function collapsePendingRanking(state, meta) {
  if (!meta || meta.serviceDate !== state.serviceDate ||
      !Array.isArray(meta.names) || !meta.trips) return 0;
  let collapsed = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    if (!e.p) continue;
    const mt = meta.trips[id];
    if (!mt) continue;
    const events = [];
    const seqs = Object.keys(e.p).map(Number).sort((a, b) => a - b);
    for (const seq of seqs) {
      const pair = e.p[String(seq)];
      if (pair[0] !== null && pair[0] !== undefined) {
        events.push({ seq, kind: "arr", delaySec: pair[0] });
      }
      if (pair[1] !== null && pair[1] !== undefined) {
        events.push({ seq, kind: "dep", delaySec: pair[1] });
      }
    }
    processRankingEvents(e, meta, mt, events);
    e.p = null;
    collapsed++;
  }
  return collapsed;
}

// 1回分の観測をランキング状態へ反映する。accumulate と同じ feeds を使う。
// meta: ranking.json の内容（serviceDate が一致しない場合は無しとして扱う）
// 運休便・通過停留所は実績にしない。start_date が運行日と違う便は対象外。
function accumulateRanking(state, feeds, nowUnix, meta) {
  const sd = state.serviceDate;
  const dayStart = dayStartUnix(sd);
  const windowLo = dayStart - 3600;
  const windowHi = dayStart + 28 * 3600;
  const plausible = (t) => t !== null && t !== undefined && t >= windowLo && t <= windowHi;
  const metaOk = meta && meta.serviceDate === sd &&
    Array.isArray(meta.names) && meta.trips ? meta : null;
  if (metaOk) {
    state.totalTrips = metaOk.totalTrips !== null && metaOk.totalTrips !== undefined
      ? metaOk.totalTrips : Object.keys(metaOk.trips).length;
    collapsePendingRanking(state, metaOk);
  }
  let anyTuOk = false;

  for (const op of OPERATORS) {
    const feed = feeds[op];
    if (!feed) continue;
    if (feed.tuOk) anyTuOk = true;
    const seen = new Set();
    for (const [rawId, tu] of feed.tripUpdates) {
      const startDate = tu.trip && tu.trip.startDate;
      if (startDate && startDate !== sd.replaceAll("-", "")) continue;
      const id = `${op}:${rawId}`;
      seen.add(id);
      const veh = feed.vehicles.get(rawId);
      const events = [];
      let future = false;
      if (!tu.canceled) {
        const seqs = [...tu.updates.keys()].sort((a, b) => a - b);
        for (const seq of seqs) {
          const u = tu.updates.get(seq);
          if (u.scheduleRelationship === 1) continue; // 通過は実績にしない
          for (const kind of ["arr", "dep"]) {
            const ev = kind === "arr" ? u.arrival : u.departure;
            const t = ev ? ev.time : null;
            if (!plausible(t)) continue;
            if (t > nowUnix) { future = true; continue; }
            // 実績時刻が過去になったイベントだけを対象にする。
            let delaySec = ev.delay;
            if (delaySec === null || delaySec === undefined) {
              // 遅れ秒が無い場合はメタの定刻から逆算する。メタも無ければ
              // 遅れが特定できないため、このイベントは記録しない
              // （次回観測で遅れ秒が付けばそこで記録される）。
              const mt = metaOk ? metaOk.trips[id] : null;
              const st = mt ? metaStopOf(mt, seq) : null;
              const schedSec = st ? (kind === "arr" ? st[2] : st[3]) : null;
              delaySec = schedSec !== null && schedSec !== undefined
                ? t - (dayStart + schedSec) : null;
            }
            if (delaySec !== null && delaySec !== undefined) {
              events.push({ seq, kind, delaySec });
            }
          }
        }
      }
      let e = state.entries[id];
      if (!e && !events.length) continue; // 実績を1停も観測していない便は作らない
      if (!e) { e = emptyRankingEntry(op); state.entries[id] = e; }
      e.run = !tu.canceled && (future || !!veh);
      if (!events.length) continue;
      const mt = metaOk ? metaOk.trips[id] : null;
      if (mt) {
        processRankingEvents(e, metaOk, mt, events);
      } else {
        // メタ未取得（または静的データに無い便）: seq と遅れだけ記録し、
        // メタ取得後に collapsePendingRanking で補完する。最初に観測した
        // 値を採用し、後からの修正では書き換えない。
        if (!e.p) e.p = {};
        for (const ev of events) {
          const key = String(ev.seq);
          const pair = e.p[key] || [null, null];
          const idx = ev.kind === "arr" ? 0 : 1;
          if (pair[idx] === null) pair[idx] = ev.delaySec;
          e.p[key] = pair;
        }
      }
    }
    // TripUpdate に無く車両だけある便は運行中として扱う
    for (const rawId of feed.vehicles.keys()) {
      if (feed.tripUpdates.has(rawId)) continue;
      const id = `${op}:${rawId}`;
      seen.add(id);
      const e = state.entries[id];
      if (e) e.run = true;
    }
    // フィードから消えた便は運行終了とみなす（取得成功時のみ。
    // 取得失敗の回に運行中フラグを落とさない）。
    if (feed.tuOk) {
      for (const [id, e] of Object.entries(state.entries)) {
        if (e.op === op && e.run && !seen.has(id)) e.run = false;
      }
    }
  }

  if (anyTuOk) {
    if (state.startedAt === null) state.startedAt = nowUnix;
    state.updatedAt = nowUnix;
  }
  return { anyTuOk };
}

// 内部状態を API 契約の RankingDay へ変換する。
// メタ未取得で表示フィールドを補完できていない便は出さない
// （通常は運行日最初の観測でメタが取れるため全便出る）。
function rankingDayToApi(state) {
  if (!state) return null;
  const entries = [];
  for (const [id, e] of Object.entries(state.entries)) {
    if (e.md === null || e.r === null) continue;
    entries.push({
      id, op: e.op, route: e.r, origin: e.o, originTime: e.ot,
      dest: e.d, destTime: e.dt,
      maxDelayMin: e.md, maxStop: e.mn, maxStopSched: e.msc, maxKind: e.mk,
      running: !!e.run,
      incFrom: e.iM === null ? null : e.iF,
      incTo: e.iM === null ? null : e.iT,
      incMin: e.iM,
      originDelayMin: e.od,
    });
  }
  entries.sort((a, b) => b.maxDelayMin - a.maxDelayMin ||
    (a.originTime || 0) - (b.originTime || 0));
  return {
    serviceDate: state.serviceDate,
    startedAt: state.startedAt !== null && state.startedAt !== undefined ? state.startedAt : null,
    generatedAt: state.updatedAt || state.startedAt || 0,
    totalTrips: state.totalTrips !== null && state.totalTrips !== undefined ? state.totalTrips : null,
    entries,
  };
}

// 保存スロット（当日分・前日確定分・運行終了時スナップショット）から、
// 現在の運行日に対する today / prev を選ぶ。運行日切替直後（再開観測前）
// でも、前日分が prev として返り、当日分は null になる。
function selectRankingDays(slots, serviceDate) {
  const yesterday = prevDateStr(serviceDate);
  const todayState = [slots.ranking, slots.rankingFinal]
    .find((s) => s && s.serviceDate === serviceDate) || null;
  const prevState = [slots.rankingPrev, slots.rankingFinal, slots.ranking]
    .find((s) => s && s.serviceDate === yesterday) || null;
  return { today: rankingDayToApi(todayState), prev: rankingDayToApi(prevState) };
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
    this.rankingMeta = null; // ranking.json のメモリ保持分（運行日で照合）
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
  // 大きな JSON（ランキング要約・ranking.json 保持コピー）用の
  // チャンク分割保存。key の行にヘッダ { __chunks: n, ...headerExtra }、
  // key#0000, key#0001, ... に本文チャンクを置く。書き込みは
  // トランザクションで一括し、途中失敗で新旧が混ざらないようにする。
  // 観測ごとの書き込みはランキング要約のチャンク数＋ヘッダ
  // （平日・全便観測時で3行程度）に収まる。
  putJsonChunked(key, value, headerExtra = {}) {
    const text = JSON.stringify(value);
    const chunks = [];
    for (let i = 0; i < text.length; i += KV_CHUNK_CHARS) {
      chunks.push(text.slice(i, i + KV_CHUNK_CHARS));
    }
    if (!chunks.length) chunks.push("");
    const write = () => {
      this.sql.exec("DELETE FROM kv WHERE k = ? OR k LIKE ?", key, key + "#%");
      this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?)",
        key, JSON.stringify({ __chunks: chunks.length, ...headerExtra }));
      chunks.forEach((chunk, i) => {
        this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?)",
          `${key}#${String(i).padStart(4, "0")}`, chunk);
      });
    };
    if (typeof this.ctx.storage.transactionSync === "function") {
      this.ctx.storage.transactionSync(write);
    } else {
      write();
    }
  }
  // ヘッダ行だけ読む（メタの運行日照合など、本文を読みたくない場合用）。
  getJsonHeader(key) {
    const rows = this.sql.exec("SELECT v FROM kv WHERE k = ?", key).toArray();
    if (!rows.length) return null;
    try { return JSON.parse(rows[0].v); } catch { return null; }
  }
  getJsonChunked(key, fallback) {
    const header = this.getJsonHeader(key);
    if (!header) return fallback;
    if (!header.__chunks) return header; // チャンク形式でない通常の JSON
    const rows = this.sql.exec(
      "SELECT k, v FROM kv WHERE k LIKE ? ORDER BY k", key + "#%").toArray();
    if (rows.length !== header.__chunks) return fallback;
    try { return JSON.parse(rows.map((r) => r.v).join("")); } catch { return fallback; }
  }
  // DO 内に保持済みの ranking.json を返す（ネットワーク取得なし）。
  // 運行日が一致しない保持分は返さない。
  loadStoredRankingMeta(serviceDate) {
    if (this.rankingMeta && this.rankingMeta.serviceDate === serviceDate) {
      return this.rankingMeta;
    }
    const header = this.getJsonHeader("rankingMeta");
    if (!header || header.serviceDate !== serviceDate) return null;
    const meta = this.getJsonChunked("rankingMeta", null);
    if (!meta || meta.serviceDate !== serviceDate ||
        !Array.isArray(meta.names) || !meta.trips) return null;
    meta.totalTrips = Object.keys(meta.trips).length;
    this.rankingMeta = meta;
    return meta;
  }
  // 当運行日の ranking.json を確保する。保持分があればそれを使い、
  // 無ければ1回だけ取得して DO 内に保持する。取得失敗・運行日不一致
  // （デプロイ前で前日分が返る等）の場合は null を返し、次回観測で
  // 再試行する。その間は seq と遅れだけ記録される。
  async ensureRankingMeta(serviceDate) {
    const stored = this.loadStoredRankingMeta(serviceDate);
    if (stored) return stored;
    try {
      const res = await fetch(RANKING_META_URL);
      if (!res.ok) return null;
      const meta = await res.json();
      if (!meta || meta.serviceDate !== serviceDate ||
          !Array.isArray(meta.names) || !meta.trips ||
          typeof meta.trips !== "object") {
        return null;
      }
      const totalTrips = Object.keys(meta.trips).length;
      this.putJsonChunked("rankingMeta", meta, { serviceDate, totalTrips });
      meta.totalTrips = totalTrips;
      this.rankingMeta = meta;
      return meta;
    } catch (_e) {
      return null;
    }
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
    if (url.pathname === "/ranking") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const sd = serviceDateOf(nowUnix);
      const days = selectRankingDays({
        ranking: this.getJsonChunked("ranking", null),
        rankingPrev: this.getJsonChunked("rankingPrev", null),
        rankingFinal: this.getJsonChunked("rankingFinal", null),
      }, sd);
      await this.ensureAlarm(nowUnix);
      return new Response(JSON.stringify(days), {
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

    // 遅延ランキング当日分。運行日が切り替わっていたら、前日分を
    // ここで確定保存してから当日分を新規に始める（運行終了確認時の
    // rankingFinal と合わせて、どちらでも前日分が漏れないようにする）。
    let ranking = this.getJsonChunked("ranking", null);
    if (!ranking || ranking.serviceDate !== sd) {
      if (ranking && ranking.serviceDate < sd) {
        // メタ未取得のまま残った分は、保持中の前日メタで最後に補完する
        // （ranking.json は既に当日分へ切り替わっている可能性があるため
        // ネットワーク取得はしない）。
        const oldMeta = this.loadStoredRankingMeta(ranking.serviceDate);
        if (oldMeta) collapsePendingRanking(ranking, oldMeta);
        if (ranking.serviceDate === prevDateStr(sd)) {
          this.putJsonChunked("rankingPrev", ranking,
            { serviceDate: ranking.serviceDate });
        }
      }
      if (!ranking || ranking.serviceDate < sd) {
        // 当日分スロットが無い／古い場合、運行終了時の確定
        // スナップショットが前日分ならそれも前日確定分へ移す。
        const fin = this.getJsonChunked("rankingFinal", null);
        if (fin && fin.serviceDate === prevDateStr(sd) &&
            (!ranking || ranking.serviceDate !== prevDateStr(sd))) {
          this.putJsonChunked("rankingPrev", fin, { serviceDate: fin.serviceDate });
        }
        ranking = emptyRanking(sd);
      }
      // ranking.serviceDate > sd（時計ずれ等）の場合は既存データを
      // 壊さないよう、そのまま保持して今回の蓄積は見送る。
    }
    const rankingActive = ranking.serviceDate === sd;
    const rankingMeta = rankingActive ? await this.ensureRankingMeta(sd) : null;
    if (rankingActive && rankingMeta) collapsePendingRanking(ranking, rankingMeta);

    const feeds = await fetchFeeds();
    const obs = accumulate(blob, feeds, nowUnix);
    this.putJson("blob", blob);
    if (rankingActive) {
      accumulateRanking(ranking, feeds, nowUnix, rankingMeta);
      this.putJsonChunked("ranking", ranking, { serviceDate: sd });
    }

    if (obs.lastEta !== null &&
        (state.lastEtaSeen === null || obs.lastEta > state.lastEtaSeen)) {
      state.lastEtaSeen = obs.lastEta;
    }
    if (obs.allOk && obs.activeTrips === 0) state.emptyStreak++;
    else if (obs.activeTrips > 0) state.emptyStreak = 0;
    // 取得失敗時は emptyStreak を増やしも減らしもしない

    if (shouldStopObserving(obs, state, nowUnix)) {
      // 運行終了確認時点でランキング当日分を確定保存する。運行日切替時に
      // rankingPrev へ移るまでの間も、また切替時の移行が何らかの理由で
      // 行われなかった場合でも、この確定分から前日分を返せる。
      if (rankingActive) {
        this.putJsonChunked("rankingFinal", ranking, { serviceDate: sd });
      }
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
    if (url.pathname === "/actuals" || url.pathname === "/ranking" ||
        url.pathname === "/ping") {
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
  accumulateRanking, emptyRanking, collapsePendingRanking,
  rankingDayToApi, selectRankingDays, delayMinutes, prevDateStr,
};
