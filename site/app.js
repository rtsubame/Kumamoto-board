"use strict";
/*
 * 熊本 バス発車案内（外部公開版）フロントロジック。
 * 日次JSON（data.json）＋ GTFS-RT（Worker中継 /api/rt）を合体して描画する。
 * 表示仕様は Muse スペース版「熊本 バス発車案内」に合わせている:
 * - 遅れは「実測（最後に発車した停留所の実績）」と「乗車停留所の発車予測」を分離し、
 *   遅れ分は常に表示 "HH:MM" 同士の差で数える（秒の丸めはしない）。
 * - TripUpdate の対応付けは stop_sequence キー（stop_id で引くと環状便で
 *   終点側エントリが始発側を上書きする実バグになる）。
 * - 実測・予測・到着予測は「その停留所自身のエントリ」からのみ作る。
 * - 並び順は全表面で定刻順。
 *
 * 合体ロジックはDOMから分離してあり、Nodeでの単体検証も可能。
 */

const O_LOOP_RAW = new Set(["O1-0", "O2-0", "O3-0", "O4-0"]);
const ROTATE_MS = 3500;
const UNKNOWN_HOLD_ORIGIN_MS = 30 * 60 * 1000;
const UNKNOWN_HOLD_BOARDING_MS = 15 * 60 * 1000;
const FEATURED_HOLD_MS = 30 * 60 * 1000;
const FEATURED_SOON_MS = 5 * 60 * 1000;

const FEATURED_DESTINATIONS = {
  "100002": [
    { key: "kumamoto-station", label: "熊本駅前", parent: "100339", stopId: null },
    { key: "torichosuji", label: "通町筋", parent: "100003", stopId: null },
    { key: "kumamoto-castle", label: "熊本城・二の丸駐車場", parent: null, stopId: "100534_1" },
    { key: "kumamoto-airport", label: "阿蘇くまもと空港", parent: "102112", stopId: null },
  ],
  "100339": [
    { key: "sakuramachi-bt", label: "桜町バスターミナル", parent: "100002", stopId: null },
    { key: "torichosuji", label: "通町筋", parent: "100003", stopId: null },
    { key: "kumamoto-castle", label: "熊本城・二の丸駐車場", parent: null, stopId: "100534_1" },
    { key: "kumamoto-airport", label: "阿蘇くまもと空港", parent: "102112", stopId: null },
  ],
};
const INTERCITY_OR_LIMO = new Set([
  "ひのくに号", "やまびこ号", "九州横断特急", "たかちほ号",
  "あまくさ号", "たかもり号", "空港リムジン",
]);

function dayStartUnix(serviceDate) {
  return Date.parse(serviceDate + "T00:00:00+09:00") / 1000;
}
function fmtTime(sec) {
  if (sec === null || sec === undefined) return "--:--";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}
function fmtDayTime(unix, dayStart) {
  const mins = Math.floor((unix - dayStart) / 60);
  const h = Math.floor(mins / 60);
  const m = mins - h * 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}
function parentOf(stopId) {
  return stopId.split("_")[0];
}
function platformOf(stopId) {
  const parts = stopId.split("_");
  return parts.length > 1 ? parts[1] : "";
}
function rawTripId(trip) {
  return trip.id.split(":").slice(1).join(":");
}
function destLabel(trip) {
  const h = (trip.headsign || trip.dest || "").replace(/\s*行き$/, "");
  return h || trip.dest || "";
}
function arrivalSecAt(trip, entry) {
  if (trip.arr && trip.arr[String(entry[1])] !== undefined) return trip.arr[String(entry[1])];
  return entry[2];
}

// --- GTFS-RT アクセサ（gtfsrt.js の parseRtBundle 出力に対する薄いラッパ） ---
function rtOf(rtByOp, op) {
  return (rtByOp && rtByOp[op]) || { tripUpdates: new Map(), vehicles: new Map(), alerts: [] };
}
function updFor(rt, rawId, seq) {
  const tu = rt.tripUpdates.get(rawId);
  if (!tu) return null;
  const stu = tu.updates.get(seq) || null;
  return {
    hasStu: !!stu,
    tripCancelled: !!tu.canceled,
    stopSkipped: stu ? stu.scheduleRelationship === 1 : false,
    depDelay: stu && stu.departure ? stu.departure.delay : null,
    depTime: stu && stu.departure ? stu.departure.time : null,
    arrDelay: stu && stu.arrival ? stu.arrival.delay : null,
    arrTime: stu && stu.arrival ? stu.arrival.time : null,
  };
}
function vehicleFor(rt, rawId, trip) {
  const vp = rt.vehicles.get(rawId);
  if (!vp) return null;
  let index = null;
  if (vp.currentStopSequence !== null && vp.currentStopSequence !== undefined) {
    const i = trip.seq.findIndex((e) => e[1] === vp.currentStopSequence);
    if (i >= 0) index = i;
  }
  if (index === null && vp.stopId) {
    const j = trip.seq.findIndex((e) => e[0] === vp.stopId);
    if (j >= 0) index = j;
  }
  const status = vp.currentStatus === 1 ? "STOPPED_AT"
    : vp.currentStatus === 0 ? "INCOMING_AT"
    : vp.currentStatus === 2 ? "IN_TRANSIT_TO" : null;
  return { index, status, label: vp.vehicleLabel || null };
}

// 表示 "HH:MM" 同士の差（分）。±12hでラップ補正。
function displayedDiffMin(predictedUnix, schedUnix, dayStart) {
  return Math.floor((predictedUnix - dayStart) / 60) - Math.floor((schedUnix - dayStart) / 60);
}
function predictedDelayMinutes(predStr, schedStr) {
  const p = predStr.split(":").map(Number);
  const s = schedStr.split(":").map(Number);
  if (p.length !== 2 || s.length !== 2 || p.some(Number.isNaN) || s.some(Number.isNaN)) return null;
  let diff = (p[0] * 60 + p[1]) - (s[0] * 60 + s[1]);
  if (diff > 720) diff -= 1440;
  if (diff < -720) diff += 1440;
  return diff;
}

/**
 * 実測遅れ（分）: 最後に実際に発車した停留所での、その停留所自身の
 * 発車実績 − 定刻発車。capExclusive 未満の停留所だけを末尾から探す。
 * 実績時刻が未来のエントリは予測なので採用しない。
 */
function measuredDelayMinutes(trip, rt, rawId, dayStart, nowUnix, capExclusive) {
  const last = Math.min(capExclusive, trip.seq.length) - 1;
  for (let i = last; i >= 0; i--) {
    const e = trip.seq[i];
    const depSec = e[2];
    if (depSec === null || depSec === undefined) continue;
    const upd = updFor(rt, rawId, e[1]);
    if (!upd || !upd.hasStu || upd.tripCancelled || upd.stopSkipped) continue;
    const schedUnix = dayStart + depSec;
    const actualUnix = upd.depTime !== null && upd.depTime !== undefined
      ? upd.depTime
      : upd.depDelay !== null && upd.depDelay !== undefined
        ? schedUnix + upd.depDelay
        : null;
    if (actualUnix === null) continue;
    if (actualUnix <= nowUnix) return Math.round((actualUnix - schedUnix) / 60);
  }
  return null;
}

function positionFor(origin, vehicle, stopIndex) {
  if (origin) return null;
  if (!vehicle || vehicle.index === null || vehicle.index === undefined || stopIndex === null) return null;
  const behind = stopIndex - vehicle.index;
  if (behind < 0) return null;
  if (behind === 0) return vehicle.status === "STOPPED_AT" ? "停車中" : null;
  return vehicle.status === "STOPPED_AT" ? behind + "停前に停車中" : behind + "停前を発車";
}

// 便×対象停留所の発車エントリ一覧（定刻順）
function buildDepartures(data, parent) {
  const out = [];
  for (const trip of data.trips) {
    const np = new Set(trip.np || []);
    for (let i = 0; i < trip.seq.length; i++) {
      const e = trip.seq[i];
      if (parentOf(e[0]) !== parent) continue;
      if (!trip.ref && i >= trip.seq.length - 1) continue; // 最終停車は到着のみ
      if (np.has(e[1])) continue; // 乗車不可
      out.push({
        trip, stopId: e[0], seq: e[1], idx: i,
        platform: platformOf(e[0]), depSec: e[2], isOrigin: i === 0,
      });
    }
  }
  out.sort((a, b) => a.depSec - b.depSec);
  return out;
}

// 1発車エントリにRTを合体して表示用オブジェクトにする
function enrichDeparture(dep, ctx) {
  const trip = dep.trip;
  const dayStart = ctx.dayStart;
  const nowUnix = ctx.nowUnix;
  const schedUnix = dayStart + dep.depSec;
  const base = {
    ...dep,
    route: trip.route, rawRoute: trip.raw, dest: destLabel(trip), op: trip.op,
    schedUnix, schedTime: fmtTime(dep.depSec),
    originUnix: dayStart + trip.origin,
    badge: (trip.badge && trip.badge[dep.stopId]) || null,
    via: (trip.via && trip.via[dep.stopId]) || [],
    reference: !!trip.ref,
    tokkai: trip.raw === "AP-1",
    continuation: false,
    prevTripId: null, approachPrevTripId: null,
  };
  if (trip.ref) {
    return {
      ...base, predictedUnix: schedUnix, delayMinutes: null, measured: null,
      realtime: false, cancelled: false, skipped: false,
      origin: false, position: null, vehicleLabel: null,
      departed: schedUnix < nowUnix,
    };
  }
  const rt = rtOf(ctx.rtByOp, trip.op);
  const rawId = rawTripId(trip);
  const upd = updFor(rt, rawId, dep.seq);
  const cancelled = !!(upd && upd.tripCancelled);
  const skipped = !!(upd && upd.hasStu && upd.stopSkipped);
  let predictedUnix = schedUnix;
  if (upd && upd.hasStu && !cancelled && !skipped) {
    if (upd.depTime !== null && upd.depTime !== undefined) predictedUnix = upd.depTime;
    else if (upd.depDelay !== null && upd.depDelay !== undefined) predictedUnix = schedUnix + upd.depDelay;
  }
  const delayMinutes = upd && upd.hasStu && !cancelled && !skipped
    ? displayedDiffMin(predictedUnix, schedUnix, dayStart)
    : null;
  const vehicle = vehicleFor(rt, rawId, trip);
  const cap = vehicle && vehicle.index !== null ? vehicle.index : dep.idx + 1;
  const measured = cancelled ? null
    : measuredDelayMinutes(trip, rt, rawId, dayStart, nowUnix, cap);
  return {
    ...base,
    predictedUnix, delayMinutes, measured,
    realtime: !!(upd && upd.hasStu),
    cancelled, skipped,
    origin: dep.isOrigin,
    position: positionFor(dep.isOrigin, vehicle, dep.idx),
    vehicleLabel: vehicle ? vehicle.label : null,
    vehicleIndex: vehicle ? vehicle.index : null,
    vehicleStatus: vehicle ? vehicle.status : null,
    departed: predictedUnix < nowUnix,
  };
}

function isStationParent(stopId) {
  return parentOf(stopId) === "100339";
}
function tripStartsAtStation(trip) {
  return trip.seq.length > 0 && isStationParent(trip.seq[0][0]);
}
function tripEndsAtStation(trip) {
  return trip.seq.length > 0 && isStationParent(trip.seq[trip.seq.length - 1][0]);
}

function approachPositionFor(prevTrip, vehicle) {
  if (!vehicle || vehicle.index === null || vehicle.index === undefined) return null;
  const lastIdx = prevTrip.seq.length - 1;
  if (!isStationParent(prevTrip.seq[lastIdx][0])) return null;
  const vi = vehicle.index;
  if (vi < 0 || vi > lastIdx) return null;
  if (vehicle.status === "STOPPED_AT") {
    const before = lastIdx - vi;
    if (before > 0) return "前の周回 " + before + "停前に停車中";
    if (before === 0) return "前の周回が到着";
    return null;
  }
  if (vi === 0) return null;
  const ago = lastIdx - (vi - 1);
  if (ago >= 1) return "前の周回 " + ago + "停前を発車";
  return null;
}

/**
 * ボード構築: 全発車エントリの合体＋O系統連続運行（熊本駅前のみ、端末内観測）。
 * vehHistory: {label: {trip: rawTripId, at: unix秒}} 前回観測。戻り値の
 * vehHistory は今回観測で更新したもの（呼び出し側が保存する）。
 */
function buildBoard(data, parent, rtByOp, nowUnix, vehHistory) {
  const dayStart = dayStartUnix(data.serviceDate);
  const ctx = { data, rtByOp: rtByOp || {}, dayStart, nowUnix };
  const tripById = new Map(data.trips.map((t) => [t.id, t]));
  const deps = buildDepartures(data, parent).map((d) => enrichDeparture(d, ctx));
  const newHistory = { ...(vehHistory || {}) };

  if (parent === "100339") {
    const rt = rtOf(ctx.rtByOp, "toshibus");
    // 現在の車両観測（車両番号 -> {rawId, trip, vehicle}）
    const curObs = new Map();
    for (const [rawId, vp] of rt.vehicles.entries()) {
      if (!vp.vehicleLabel) continue;
      const trip = tripById.get("toshibus:" + rawId);
      if (!trip) continue;
      curObs.set(vp.vehicleLabel, { rawId, trip, vehicle: vehicleFor(rt, rawId, trip) });
    }
    // --- 継続リンク（前回観測との遷移） ---
    const links = new Map(); // 今trip fullId -> 前trip fullId
    for (const [label, cur] of curObs.entries()) {
      if (!O_LOOP_RAW.has(cur.trip.raw) || !tripStartsAtStation(cur.trip)) continue;
      const hist = (vehHistory || {})[label];
      if (!hist || hist.trip === cur.rawId) continue;
      if (nowUnix - hist.at > 2 * 3600) continue;
      const prevTrip = tripById.get("toshibus:" + hist.trip);
      if (!prevTrip || !O_LOOP_RAW.has(prevTrip.raw)) continue;
      if (!tripEndsAtStation(prevTrip)) continue;
      links.set(cur.trip.id, prevTrip.id);
    }
    for (const d of deps) {
      if (d.op !== "toshibus" || !links.has(d.trip.id) || !d.isOrigin) continue;
      const prevTrip = tripById.get(links.get(d.trip.id));
      d.continuation = true;
      d.origin = false;
      d.prevTripId = prevTrip.id;
      if (d.vehicleIndex === 0) {
        d.position = d.vehicleStatus === "STOPPED_AT" ? "停車中" : "接近中";
      } else {
        d.position = null;
      }
      if (d.measured === null && !d.cancelled) {
        d.measured = measuredDelayMinutes(prevTrip, rt, rawTripId(prevTrip), dayStart, nowUnix, prevTrip.seq.length - 1);
      }
    }
    // --- アプローチ継承（車両がまだ前周回にいる間） ---
    const usedDeps = new Set();
    for (const [label, cur] of curObs.entries()) {
      if (!O_LOOP_RAW.has(cur.trip.raw) || !tripEndsAtStation(cur.trip)) continue;
      const prevTrip = cur.trip;
      const lastEntry = prevTrip.seq[prevTrip.seq.length - 1];
      const arrUnix = dayStart + arrivalSecAt(prevTrip, lastEntry);
      let best = null;
      for (const d of deps) {
        if (d.op !== "toshibus" || !O_LOOP_RAW.has(d.trip.raw)) continue;
        if (!d.isOrigin || d.continuation || d.approachPrevTripId) continue;
        if (usedDeps.has(d)) continue;
        if (d.predictedUnix < nowUnix) continue;
        if (d.schedUnix < arrUnix - 300 || d.schedUnix > arrUnix + 900) continue;
        if (!best || Math.abs(d.schedUnix - arrUnix) < Math.abs(best.schedUnix - arrUnix)) best = d;
      }
      if (!best) continue;
      const pos = approachPositionFor(prevTrip, cur.vehicle);
      if (!pos) continue;
      usedDeps.add(best);
      best.approachPrevTripId = prevTrip.id;
      best.origin = false;
      best.position = pos;
      if (!best.vehicleLabel) best.vehicleLabel = label;
      if (best.measured === null && !best.cancelled) {
        const cap = cur.vehicle && cur.vehicle.index !== null ? cur.vehicle.index : prevTrip.seq.length - 1;
        best.measured = measuredDelayMinutes(prevTrip, rt, rawTripId(prevTrip), dayStart, nowUnix, cap);
      }
      if (best.delayMinutes === null && !best.realtime && !best.cancelled && !best.skipped) {
        const updA = updFor(rt, cur.rawId, lastEntry[1]);
        let predArrUnix = null;
        if (updA && updA.hasStu && !updA.tripCancelled) {
          const arrSec = arrivalSecAt(prevTrip, lastEntry);
          if (updA.arrTime !== null && updA.arrTime !== undefined) predArrUnix = updA.arrTime;
          else if (updA.arrDelay !== null && updA.arrDelay !== undefined) predArrUnix = dayStart + arrSec + updA.arrDelay;
          else if (updA.depTime !== null && updA.depTime !== undefined) predArrUnix = updA.depTime;
          else if (updA.depDelay !== null && updA.depDelay !== undefined) predArrUnix = dayStart + lastEntry[2] + updA.depDelay;
        }
        if (predArrUnix !== null) {
          best.predictedUnix = best.schedUnix + (predArrUnix - arrUnix);
          best.delayMinutes = displayedDiffMin(best.predictedUnix, best.schedUnix, dayStart);
          best.realtime = true;
          best.departed = best.predictedUnix < nowUnix;
        }
      }
    }
    // --- 履歴の更新（今回観測で上書き。非O便に現れた車両はO記憶を消す） ---
    for (const label of Object.keys(newHistory)) {
      if (nowUnix - newHistory[label].at > 2 * 3600) delete newHistory[label];
    }
    for (const [label, cur] of curObs.entries()) {
      if (O_LOOP_RAW.has(cur.trip.raw)) newHistory[label] = { trip: cur.rawId, at: nowUnix };
      else delete newHistory[label];
    }
  }
  return { deps, dayStart, vehHistory: newHistory };
}

// --- 遅れ状態・表示モデル ---
function delayState(dep, nowUnix) {
  if (dep.reference) return null;
  if (dep.cancelled) return { kind: "cancelled", label: "運休" };
  if (dep.skipped) return { kind: "skipped", label: "通過" };
  if (dep.delayMinutes !== null && dep.delayMinutes > 0) {
    return { kind: "delayed", label: dep.delayMinutes + "分遅れ" };
  }
  if (dep.realtime || dep.vehicleLabel) return { kind: "onTime", label: "定刻" };
  if (nowUnix >= dep.originUnix) return { kind: "unknown", label: "位置不明" };
  return { kind: "notStarted", label: "運行前" };
}

function delayDisplay(dep, nowUnix, dayStart) {
  const st = delayState(dep, nowUnix);
  if (!st) return null;
  if (st.kind === "cancelled" || st.kind === "skipped") return st;
  const measured = dep.measured;
  const predictedTime = dep.realtime ? fmtDayTime(dep.predictedUnix, dayStart) : null;
  let predictedDelay = null;
  if (predictedTime !== null) {
    const pd = predictedDelayMinutes(predictedTime, dep.schedTime);
    predictedDelay = pd !== null ? pd : dep.delayMinutes;
  }
  if (measured !== null && measured !== undefined || predictedTime !== null) {
    return { kind: "live", measured: measured ?? null, predictedTime, predictedDelay };
  }
  return st;
}

function departurePredicted(dep, dayStart) {
  if (!dep.realtime) return null;
  const time = fmtDayTime(dep.predictedUnix, dayStart);
  const pd = predictedDelayMinutes(time, dep.schedTime);
  const delay = pd !== null ? pd : dep.delayMinutes;
  if (delay === null || delay === undefined || delay <= 0) return null;
  return { time, delay };
}

function delayTier(m) {
  if (m >= 10) return "large";
  if (m >= 5) return "mid";
  if (m >= 3) return "small";
  return "minor";
}
function measuredLabel(m) {
  return m > 0 ? m + "分遅れ" : "定刻";
}

function unknownHoldDeadlineMs(dep) {
  return Math.max(dep.originUnix + UNKNOWN_HOLD_ORIGIN_MS / 1000, dep.predictedUnix + UNKNOWN_HOLD_BOARDING_MS / 1000);
}
function isHeldUnknown(dep, nowUnix, dayStart, forceDay) {
  if (forceDay) return false;
  if (dep.reference) return false;
  if (!(dep.predictedUnix < nowUnix)) return false;
  if (nowUnix > unknownHoldDeadlineMs(dep)) return false;
  const disp = delayDisplay(dep, nowUnix, dayStart);
  return !!disp && disp.kind === "unknown";
}

function stripPrevLoopPrefix(position) {
  if (position === "前の周回が到着") return "到着";
  return position.replace(/^前の周回\s+/, "");
}
function compactPositionLabel(position) {
  const stripped = stripPrevLoopPrefix(position);
  const m = /^(\d+)[つ停]前(?:を発車|を出発|に停車中)$/.exec(stripped);
  if (m) return m[1] + "停前";
  return stripped;
}
function compactPositionText(dep, held) {
  if (dep.cancelled) return null;
  if (dep.departed && !held) return null;
  if (dep.origin) return "始発";
  if (dep.position) return compactPositionLabel(dep.position);
  return null;
}

/**
 * 次のバス選定（まとめのりば別・主な行先チャンク共通）:
 * 定刻順2 ∪ 予測順2 ∪ 予測5分以内全件、held は枠外で追加。表示順は定刻順。
 * items は dep オブジェクト（または dep を返す getDep 付き）の配列。
 */
function pickNext(items, nowUnix, dayStart, forceDay, getDep) {
  const depOf = getDep || ((x) => x);
  const held = [];
  const upcoming = [];
  for (const it of items) {
    const d = depOf(it);
    if (isHeldUnknown(d, nowUnix, dayStart, forceDay)) { held.push(it); continue; }
    if (d.cancelled || d.skipped) continue;
    if (d.predictedUnix >= nowUnix) upcoming.push(it);
  }
  let picked;
  if (forceDay && upcoming.length === 0 && held.length === 0) {
    picked = items.filter((it) => !depOf(it).cancelled && !depOf(it).skipped).slice(0, 2);
    if (picked.length === 0) picked = items.slice(0, 2);
  } else {
    const bySched = [...upcoming].sort((a, b) => depOf(a).schedUnix - depOf(b).schedUnix || depOf(a).predictedUnix - depOf(b).predictedUnix);
    const byPred = [...upcoming].sort((a, b) => depOf(a).predictedUnix - depOf(b).predictedUnix || depOf(a).schedUnix - depOf(b).schedUnix);
    const set = new Set([...bySched.slice(0, 2), ...byPred.slice(0, 2)]);
    for (const it of upcoming) {
      if (depOf(it).predictedUnix - nowUnix <= FEATURED_SOON_MS / 1000) set.add(it);
    }
    picked = [...held, ...[...set]].sort(
      (a, b) => depOf(a).schedUnix - depOf(b).schedUnix || depOf(a).predictedUnix - depOf(b).predictedUnix);
  }
  return { picked, upcomingCount: upcoming.length };
}

// 主な行先の候補（行先ごとの到着予測つき）
function buildFeatured(data, parent, deps, rtByOp, dayStart, nowUnix) {
  const defs = FEATURED_DESTINATIONS[parent] || [];
  const byKey = new Map(defs.map((d) => [d.key, []]));
  for (const dep of deps) {
    if (dep.reference || dep.cancelled || dep.skipped) continue;
    const trip = dep.trip;
    const nd = new Set(trip.nd || []);
    const rt = rtOf(rtByOp, trip.op);
    const rawId = rawTripId(trip);
    for (const def of defs) {
      for (let j = dep.idx + 1; j < trip.seq.length; j++) {
        const e = trip.seq[j];
        if (parentOf(e[0]) === parent) break;
        const matches = def.stopId ? e[0] === def.stopId : parentOf(e[0]) === def.parent;
        if (!matches) continue;
        if (nd.has(e[1])) continue; // 降車不可は到達手段にならない
        const arrSec = arrivalSecAt(trip, e);
        if (arrSec === null || arrSec === undefined) break;
        const au = updFor(rt, rawId, e[1]);
        if (au && au.stopSkipped) break;
        let arrPredUnix = null;
        if (au && au.hasStu && !au.tripCancelled) {
          if (au.arrTime !== null && au.arrTime !== undefined) arrPredUnix = au.arrTime;
          else if (au.arrDelay !== null && au.arrDelay !== undefined) arrPredUnix = dayStart + arrSec + au.arrDelay;
          else if (au.depTime !== null && au.depTime !== undefined) arrPredUnix = au.depTime;
          else if (au.depDelay !== null && au.depDelay !== undefined && e[2] !== null) arrPredUnix = dayStart + e[2] + au.depDelay;
        }
        byKey.get(def.key).push({
          dep, def, arrSec, arrUnix: dayStart + arrSec, arrPredUnix,
        });
        break;
      }
    }
  }
  // 候補の保持: 予測が30分以上過去のものは捨て、上限24件（今後分4件確保）
  const out = [];
  for (const def of defs) {
    const cands = byKey.get(def.key)
      .filter((c) => c.dep.predictedUnix >= nowUnix - FEATURED_HOLD_MS / 1000)
      .sort((a, b) => a.dep.schedUnix - b.dep.schedUnix || a.dep.predictedUnix - b.dep.predictedUnix);
    const seen = new Set();
    const kept = [];
    let upcomingKept = 0;
    for (const c of cands) {
      if (seen.has(c.dep.trip.id)) continue;
      seen.add(c.dep.trip.id);
      kept.push(c);
      if (c.dep.predictedUnix >= nowUnix) upcomingKept++;
      if (kept.length >= 24 && upcomingKept >= 4) break;
    }
    const { picked, upcomingCount } = pickNext(kept, nowUnix, dayStart, false, (c) => c.dep);
    out.push({ def, picked, upcomingCount });
  }
  return out;
}

// 駅前版: 桜町BT始発 AP-1 特快の乗換グループ
function buildTransfers(data, rtByOp, dayStart, nowUnix, forceDay) {
  const ctx = { data, rtByOp: rtByOp || {}, dayStart, nowUnix };
  const btDeps = new Map();
  for (const d of buildDepartures(data, "100002")) {
    if (d.trip.raw === "AP-1") btDeps.set(d.trip.id + "|" + d.stopId + "|" + d.seq, enrichDeparture(d, ctx));
  }
  const entries = [];
  for (const trip of data.trips) {
    if (trip.ref || trip.raw !== "AP-1") continue;
    const np = new Set(trip.np || []);
    const nd = new Set(trip.nd || []);
    let btIdx = -1;
    for (let i = 0; i < trip.seq.length - 1; i++) {
      if (parentOf(trip.seq[i][0]) === "100002" && !np.has(trip.seq[i][1])) { btIdx = i; break; }
    }
    if (btIdx < 0) continue;
    let apIdx = -1;
    for (let j = btIdx + 1; j < trip.seq.length; j++) {
      if (parentOf(trip.seq[j][0]) === "102112" && !nd.has(trip.seq[j][1])) { apIdx = j; break; }
    }
    if (apIdx < 0) continue;
    const dep = btDeps.get(trip.id + "|" + trip.seq[btIdx][0] + "|" + trip.seq[btIdx][1]);
    if (!dep) continue;
    const arrSec = arrivalSecAt(trip, trip.seq[apIdx]);
    const rt = rtOf(rtByOp, trip.op);
    const au = updFor(rt, rawTripId(trip), trip.seq[apIdx][1]);
    let arrPredUnix = null;
    if (au && au.hasStu && !au.tripCancelled) {
      if (au.arrTime !== null && au.arrTime !== undefined) arrPredUnix = au.arrTime;
      else if (au.arrDelay !== null && au.arrDelay !== undefined) arrPredUnix = dayStart + arrSec + au.arrDelay;
      else if (au.depTime !== null && au.depTime !== undefined) arrPredUnix = au.depTime;
      else if (au.depDelay !== null && au.depDelay !== undefined) arrPredUnix = dayStart + trip.seq[apIdx][2] + au.depDelay;
    }
    entries.push({ dep, arrSec, arrUnix: dayStart + arrSec, arrPredUnix });
  }
  entries.sort((a, b) => a.dep.schedUnix - b.dep.schedUnix);
  const { picked, upcomingCount } = pickNext(entries, nowUnix, dayStart, forceDay, (c) => c.dep);
  return { picked, upcomingCount };
}

// --- 路線図詳細 ---
function detailStopRows(trip, rt, dayStart, nowUnix, opts) {
  // opts: {boardingIdx, withFares, fareMap, suppressNoDropoff}
  const rawId = rawTripId(trip);
  const vehicle = vehicleFor(rt, rawId, trip);
  const nd = new Set(trip.nd || []);
  const boardingUpd = opts.boardingIdx >= 0 ? updFor(rt, rawId, trip.seq[opts.boardingIdx][1]) : null;
  let boardingPredUnix = null;
  if (boardingUpd && boardingUpd.hasStu && !boardingUpd.tripCancelled && !boardingUpd.stopSkipped) {
    const bEntry = trip.seq[opts.boardingIdx];
    if (boardingUpd.depTime !== null && boardingUpd.depTime !== undefined) boardingPredUnix = boardingUpd.depTime;
    else if (boardingUpd.depDelay !== null && boardingUpd.depDelay !== undefined) boardingPredUnix = dayStart + bEntry[2] + boardingUpd.depDelay;
  }
  return trip.seq.map((e, i) => {
    const isBoarding = i === opts.boardingIdx;
    const dispSec = i === 0 || isBoarding ? e[2] : arrivalSecAt(trip, e);
    const upd = updFor(rt, rawId, e[1]);
    const skipped = !!(upd && upd.hasStu && upd.stopSkipped);
    let predUnix = null;
    if (upd && upd.hasStu && !upd.tripCancelled && !skipped) {
      if (i === 0) {
        if (upd.depTime !== null && upd.depTime !== undefined) predUnix = upd.depTime;
        else if (upd.depDelay !== null && upd.depDelay !== undefined) predUnix = dayStart + e[2] + upd.depDelay;
      } else {
        const arrSec = arrivalSecAt(trip, e);
        if (upd.arrTime !== null && upd.arrTime !== undefined) predUnix = upd.arrTime;
        else if (upd.arrDelay !== null && upd.arrDelay !== undefined) predUnix = dayStart + arrSec + upd.arrDelay;
        else if (upd.depTime !== null && upd.depTime !== undefined) predUnix = upd.depTime;
        else if (upd.depDelay !== null && upd.depDelay !== undefined) predUnix = dayStart + e[2] + upd.depDelay;
      }
    }
    let passed;
    if (vehicle && vehicle.index !== null) passed = i < vehicle.index;
    else if (opts.boardingIdx >= 0) passed = boardingPredUnix !== null && boardingPredUnix < nowUnix && i <= opts.boardingIdx;
    else passed = false;
    return {
      name: (typeof DATA_STOP_NAMES !== "undefined" ? DATA_STOP_NAMES[e[0]] : "") || e[0],
      stopId: e[0],
      schedSec: dispSec,
      predUnix,
      delayMin: predUnix !== null ? displayedDiffMin(predUnix, dayStart + dispSec, dayStart) : null,
      fare: opts.withFares && !isBoarding && opts.fareMap ? (opts.fareMap[e[0]] ?? null) : null,
      isBoarding,
      isTerminus: i === trip.seq.length - 1,
      isCurrent: !!(vehicle && vehicle.index === i),
      passed,
      skipped,
      noDropoff: !opts.suppressNoDropoff && nd.has(e[1]) && i > opts.boardingIdx,
      section: "current",
      vehicleAtStop: !!(vehicle && vehicle.status === "STOPPED_AT"),
    };
  });
}

let DATA_STOP_NAMES = {};

function buildDetail(data, dep, rtByOp, dayStart, nowUnix) {
  DATA_STOP_NAMES = data.stopNames || {};
  const trip = dep.trip;
  const rt = rtOf(rtByOp, trip.op);
  const base = {
    found: true, reference: !!trip.ref, route: dep.route, tokkai: dep.tokkai,
    headsign: dep.dest, op: dep.op, opName: (data.operators[dep.op] || {}).name || dep.op,
    stopName: (data.stops[parentOf(dep.stopId)] || {}).name || "",
    cancelled: dep.cancelled, realtime: dep.realtime,
    vehicleLabel: dep.vehicleLabel, includesPrevLoop: false,
    hasFares: false, stops: [],
  };
  if (trip.ref) {
    const bi = trip.ref.bi;
    const isEkimae = parentOf(dep.stopId) === "100339";
    base.stops = trip.ref.stops.map((s, i) => ({
      name: s.n,
      stopId: null,
      schedSec: s.pass ? null : s.t,
      predUnix: null, delayMin: null,
      fare: s.fare ?? null,
      isBoarding: i === bi,
      isTerminus: i === trip.ref.stops.length - 1,
      isCurrent: false,
      passed: isEkimae && s.t !== null && s.t !== undefined && !s.pass && dayStart + s.t < nowUnix,
      skipped: !!s.pass,
      noDropoff: i > bi && (s.mark === "no_dropoff" || s.b === "pickup"),
      section: "current",
      vehicleAtStop: false,
      passStop: !!s.pass,
    }));
    base.hasFares = base.stops.some((s) => s.fare !== null && s.fare !== undefined);
    return base;
  }
  const fareMap = (data.fares || {})[trip.op + ":" + trip.rid + "|" + dep.stopId] || null;
  base.hasFares = !!fareMap && Object.keys(fareMap).length > 0;
  const rows = detailStopRows(trip, rt, dayStart, nowUnix, {
    boardingIdx: dep.idx, withFares: true, fareMap, suppressNoDropoff: false,
  });
  // 前周回接続（観測できた場合のみ）
  const prevId = dep.prevTripId || dep.approachPrevTripId;
  if (prevId && dep.idx === 0) {
    const prevTrip = data.trips.find((t) => t.id === prevId);
    if (prevTrip && prevTrip.seq.length >= 2 && O_LOOP_RAW.has(prevTrip.raw) && tripEndsAtStation(prevTrip)) {
      const prevRows = detailStopRows(prevTrip, rt, dayStart, nowUnix, {
        boardingIdx: -1, withFares: false, fareMap: null, suppressNoDropoff: true,
      });
      // 前列の passed フォールバック: 車両が当該tripにマッチ済み、または前trip到着が実証できる場合
      const vehOnCurrent = vehicleFor(rt, rawTripId(trip), trip);
      const prevLast = prevRows[prevRows.length - 1];
      const prevArrPassed = prevLast.passed || prevLast.isCurrent ||
        (prevLast.predUnix !== null && prevLast.predUnix < nowUnix) || !!vehOnCurrent;
      if (!prevRows.some((r) => r.isCurrent) && prevArrPassed) {
        for (const r of prevRows) r.passed = true;
      }
      for (const r of prevRows) r.section = "prev";
      const boundary = { ...rows[0] };
      boundary.arrivalSchedSec = arrivalSecAt(prevTrip, prevTrip.seq[prevTrip.seq.length - 1]);
      boundary.arrivalPredUnix = prevLast.predUnix;
      boundary.arrivalDelayMin = prevLast.delayMin;
      boundary.arrivalPassed = prevArrPassed;
      base.stops = [...prevRows.slice(0, prevRows.length - 1), boundary, ...rows.slice(1)];
      base.includesPrevLoop = true;
      if (!base.vehicleLabel) {
        const pv = vehicleFor(rt, rawTripId(prevTrip), prevTrip);
        if (pv && pv.label) base.vehicleLabel = pv.label;
      }
      return base;
    }
  }
  base.stops = rows;
  return base;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    buildDepartures, buildBoard, buildFeatured, buildTransfers, buildDetail,
    delayState, delayDisplay, departurePredicted, delayTier, measuredLabel,
    isHeldUnknown, pickNext, measuredDelayMinutes, positionFor, compactPositionLabel,
    compactPositionText, dayStartUnix, fmtTime, fmtDayTime, FEATURED_DESTINATIONS,
  };
}

// ================= DOM描画（ブラウザのみ） =================
if (typeof document !== "undefined") {
  const RT_URL = new URLSearchParams(location.search).get("rt") || "/api/rt";
  const DATA_URL = new URLSearchParams(location.search).get("data") || "data.json";
  const TERMINALS = [
    { parent: "100002", key: "sakuramachi" },
    { parent: "100339", key: "ekimae" },
  ];
  let DATA = null;
  let RT = {};
  let rtFetchedAtMs = 0;
  let anyRt = false;
  let currentStop = localStorage.getItem("board-terminal") === "ekimae" ? "100339" : "100002";
  let currentTab = "summary"; // summary | all | pf<platform>
  let forceDay = localStorage.getItem("sakuramachi-force-day") === "1";
  let vehHistory = {};
  try {
    const h = JSON.parse(localStorage.getItem("kumamoto-board-veh-history") || "{}");
    for (const [k, v] of Object.entries(h)) if (v && v.trip) vehHistory[k] = v;
  } catch (e) { vehHistory = {}; }
  let depCache = new Map(); // depKey -> dep
  let detailKey = null;
  let lastPhase = null;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (localStorage.getItem("board-theme") === "light") {
    document.documentElement.setAttribute("data-theme", "light");
  }

  const $ = (id) => document.getElementById(id);
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function depKeyOf(d) { return d.trip.id + "|" + d.stopId + "|" + d.seq; }
  function opShort(op) {
    const o = DATA.operators[op];
    if (o && o.short) return o.short;
    const name = (o && o.name) || op;
    return name.replace(/バス$/, "");
  }
  function opChip(op, compact) {
    return `<span class="op-chip${compact ? " compact" : ""}">${escapeHtml(opShort(op))}</span>`;
  }
  function tierClass(m) {
    const t = delayTier(m ?? 0);
    return t === "large" ? "tier-lg" : t === "mid" ? "tier-md" : t === "small" ? "tier-sm" : "";
  }
  function isIntercity(dep) { return dep.reference || INTERCITY_OR_LIMO.has(dep.route); }

  // --- 遅れバッジ（全日行/詳細ヘッダー） ---
  function delayBadgeHtml(dep, nowUnix, dayStart) {
    if (dep.reference) return `<span class="rt-badge">RTなし</span>`;
    const disp = delayDisplay(dep, nowUnix, dayStart);
    if (!disp) return "";
    if (disp.kind === "cancelled" || disp.kind === "skipped") {
      return `<span class="alert-chip">${disp.label}</span>`;
    }
    if (disp.kind === "live") {
      if (disp.measured === null) return "";
      if (disp.measured > 0) {
        const tc = tierClass(disp.measured);
        return `<span class="${tc ? "delay-chip " + tc : "delay-plain"}">${measuredLabel(disp.measured)}</span>`;
      }
      return `<span class="delay-plain st-ontime">${measuredLabel(disp.measured)}</span>`;
    }
    if (disp.kind === "delayed") {
      const tc = tierClass(dep.delayMinutes);
      return `<span class="${tc ? "delay-chip " + tc : "delay-plain"}">${disp.label}</span>`;
    }
    const cls = disp.kind === "onTime" ? "st-ontime" : disp.kind === "unknown" ? "st-unknown" : "st-notstarted";
    return `<span class="delay-plain ${cls}">${disp.label}</span>`;
  }
  // --- 遅れバッジ（compact: まとめ/チャンク） ---
  function compactDelayHtml(dep, nowUnix, dayStart) {
    const disp = delayDisplay(dep, nowUnix, dayStart);
    if (!disp) return null;
    if (disp.kind === "cancelled" || disp.kind === "skipped") {
      return `<span class="c-alert">${disp.label}</span>`;
    }
    if (disp.kind === "live") {
      if (disp.measured === null) return null;
      if (disp.measured > 0) {
        const tc = tierClass(disp.measured);
        return `<span class="c-delay ${tc}">${measuredLabel(disp.measured)}</span>`;
      }
      return `<span class="c-delay st-ontime">${measuredLabel(disp.measured)}</span>`;
    }
    if (disp.kind === "delayed") {
      return `<span class="c-delay ${tierClass(dep.delayMinutes)}">${disp.label}</span>`;
    }
    const cls = disp.kind === "onTime" ? "st-ontime" : disp.kind === "unknown" ? "st-unknown" : "st-notstarted";
    return `<span class="c-delay ${cls}">${disp.label}</span>`;
  }
  function positionHtml(dep, held) {
    const t = compactPositionText(dep, held);
    if (!t) return null;
    if (t === "始発") return `<span class="origin-badge" style="font-size:0.625rem;line-height:1rem">始発</span>`;
    return `<span class="c-pos">${escapeHtml(t)}</span>`;
  }
  function rotSlotHtml(dep, held, nowUnix, dayStart) {
    const delay = dep.reference ? `<span class="c-rt">RTなし</span>` : compactDelayHtml(dep, nowUnix, dayStart);
    const pos = positionHtml(dep, held);
    if (!delay && !pos) return "";
    return `<span class="rot-slot" data-rot="${escapeHtml(depKeyOf(dep))}" data-held="${held ? "1" : "0"}">${rotContent(dep, held)}</span>`;
  }
  function rotContent(dep, held) {
    const nowUnix = Math.floor(Date.now() / 1000);
    const dayStart = dayStartUnix(DATA.serviceDate);
    const delay = dep.reference ? `<span class="c-rt">RTなし</span>` : compactDelayHtml(dep, nowUnix, dayStart);
    const pos = positionHtml(dep, held);
    if (delay && pos) {
      const phase = reducedMotion ? 0 : Math.floor(Date.now() / ROTATE_MS) % 2;
      return phase === 0 ? delay : pos;
    }
    return delay || pos || "";
  }
  function updateRotations() {
    if (reducedMotion) return;
    const phase = Math.floor(Date.now() / ROTATE_MS) % 2;
    if (phase === lastPhase) return;
    lastPhase = phase;
    for (const el of document.querySelectorAll("[data-rot]")) {
      const dep = depCache.get(el.getAttribute("data-rot"));
      if (dep) el.innerHTML = rotContent(dep, el.getAttribute("data-held") === "1");
    }
    setupMarquees();
  }

  // --- メイン時刻表示 ---
  function mainTimeStack(dep, dayStart) {
    const pred = dep.cancelled ? null : departurePredicted(dep, dayStart);
    const schedCls = dep.cancelled ? "sched-time thin-strike" : pred ? "sched-time thin-strike" : "sched-time";
    const schedStyle = dep.cancelled ? ' style="color:var(--dim)"' : "";
    let line2;
    if (pred) {
      const tc = tierClass(pred.delay);
      line2 = `<div class="time-line2"><span class="vlabel">予測</span><span class="pred-time ${tc}" ${tc ? "" : ""}>${pred.time}</span></div>`;
    } else {
      line2 = `<div class="time-line2"></div>`;
    }
    return `<div class="time-col"><div class="time-line"><span class="vlabel">定刻</span><span class="${schedCls} tnum"${schedStyle}>${dep.schedTime}</span></div>${line2}</div>`;
  }
  function mainTimeInline(dep, dayStart, small) {
    const pred = dep.cancelled ? null : departurePredicted(dep, dayStart);
    const schedCls = dep.cancelled || pred ? "ctime thin-strike" : "ctime";
    const schedStyle = dep.cancelled ? ' style="color:var(--dim)"' : "";
    let html = `<span class="vlabel">定刻</span><span class="${schedCls} tnum"${schedStyle}>${dep.schedTime}</span>`;
    if (pred) {
      html += `<span style="color:var(--dim)">→</span><span class="vlabel">予測</span><span class="ctime-pred tnum ${tierClass(pred.delay)}">${pred.time}</span>`;
    }
    return html;
  }
  function mainTimeChunk(dep, dayStart) {
    const pred = dep.cancelled ? null : departurePredicted(dep, dayStart);
    const schedCls = dep.cancelled || pred ? "ctime thin-strike" : "ctime";
    const schedStyle = dep.cancelled ? ' style="color:var(--dim)"' : "";
    const line2 = pred
      ? `<div class="ctime-line"><span class="vlabel">予測</span><span class="ctime-pred tnum ${tierClass(pred.delay)}">${pred.time}</span></div>`
      : `<div class="ctime-line"></div>`;
    return `<div class="chunk-time"><div class="ctime-line"><span class="vlabel">定刻</span><span class="${schedCls} tnum"${schedStyle}>${dep.schedTime}</span></div>${line2}</div>`;
  }

  function marquee(text, cls) {
    return `<span class="mq ${cls || ""}"><span class="mq-inner">${escapeHtml(text)}</span></span>`;
  }
  function setupMarquees() {
    if (reducedMotion) return;
    for (const el of document.querySelectorAll(".mq")) {
      const inner = el.firstElementChild;
      if (!inner) continue;
      const overflow = inner.scrollWidth - el.clientWidth;
      inner.getAnimations().forEach((a) => a.cancel());
      if (overflow <= 2) { inner.style.transform = ""; continue; }
      const total = ROTATE_MS;
      const anim = inner.animate([
        { transform: "translateX(0px)", offset: 0 },
        { transform: "translateX(0px)", offset: 600 / total },
        { transform: `translateX(${-overflow}px)`, offset: (total - 700) / total },
        { transform: `translateX(${-overflow}px)`, offset: 1 },
      ], { duration: total, iterations: Infinity, delay: -(Date.now() % total) });
      anim.startTime = performance.now() - (Date.now() % total);
    }
  }

  function compactBadge(badge) {
    if (!badge) return null;
    if (badge === "植木IC経由") return "植木IC";
    if (badge.endsWith("経由")) return null;
    if (badge === "スーパーノンストップ") return "SNS";
    if (badge === "ノンストップ") return "NS";
    return badge;
  }
  function segChip(dep) {
    const segs = [];
    if (dep.route) segs.push(`<span class="seg">${escapeHtml(dep.route)}</span>`);
    if (dep.tokhai) segs.push(`<span class="seg b">特快</span>`);
    const cb = compactBadge(dep.badge);
    if (cb) segs.push(`<span class="seg b">${escapeHtml(cb)}</span>`);
    return segs.length ? `<span class="seg-chip">${segs.join("")}</span>` : "";
  }

  // --- 全日行 ---
  function rowHtml(dep, showPole, nowUnix, dayStart) {
    const held = isHeldUnknown(dep, nowUnix, dayStart, forceDay);
    const cls = "row" + (dep.departed && !held ? " departed" : "") + (held ? " held" : "");
    let line2Left = "";
    if (isIntercity(dep)) {
      if (dep.badge) line2Left = `<span class="badge-outline">${escapeHtml(dep.badge)}</span>`;
    } else if (dep.via && dep.via.length) {
      line2Left = marquee(dep.via.join("・") + "経由", "via");
    } else if (dep.badge) {
      line2Left = `<span class="badge-outline">${escapeHtml(dep.badge)}</span>`;
    }
    if (dep.continuation) line2Left += `<span class="cont-badge">連続運行</span>`;
    const posText = compactPositionText(dep, held);
    const posSlot = dep.departed && !held
      ? `<span class="departed-badge">発車済み</span>`
      : posText === "始発"
        ? `<span class="origin-badge">始発</span>`
        : posText ? escapeHtml(posText) : "";
    return `<div class="${cls}" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      (showPole ? `<span class="pole-badge"><span class="num tnum">${escapeHtml(dep.platform)}</span><span class="cap">番のりば</span></span>` : "") +
      `<div class="main-col">` +
        `<div class="line1">${dep.route ? `<span class="route-chip">${escapeHtml(dep.route)}</span>` : ""}${dep.tokhai ? `<span class="tokkai">特快</span>` : ""}${marquee(dep.dest, "dest")}</div>` +
        `<div class="line2">${line2Left}<span style="flex:1 1 auto"></span><span class="pos-slot">${posSlot}</span><span class="delay-slot">${delayBadgeHtml(dep, nowUnix, dayStart)}</span></div>` +
      `</div>` +
      mainTimeStack(dep, dayStart) +
      `<div class="op-col"><div class="time-line">${opChip(dep.op, false)}</div><div class="veh-num tnum">${dep.vehicleLabel ? escapeHtml(dep.vehicleLabel) : ""}</div></div>` +
    `</div>`;
  }

  // --- まとめ行 ---
  function compactRowHtml(dep, nowUnix, dayStart) {
    const held = isHeldUnknown(dep, nowUnix, dayStart, forceDay);
    const cls = "crow" + (dep.departed && !held ? " departed" : "") + (held ? " held" : "");
    const line1Status = dep.departed && !held ? `<span class="departed-badge">発車済み</span>` : "";
    return `<div class="${cls}" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      segChip(dep) +
      (dep.continuation ? `<span class="cont-badge">連続運行</span>` : "") +
      marquee(dep.dest, "dest") +
      `<div class="status-col"><div class="status-line">${line1Status}</div><div class="status-line">${rotSlotHtml(dep, held, nowUnix, dayStart)}</div></div>` +
      `<div class="ctime-col"><div class="ctime-line">${mainTimeInline(dep, dayStart)}</div><div class="ctime-line"></div></div>` +
      opChip(dep.op, true) +
    `</div>`;
  }

  // --- 主な行先チャンク ---
  function chunkHtml(entry, nowUnix, dayStart) {
    const dep = entry.dep;
    const held = isHeldUnknown(dep, nowUnix, dayStart, forceDay);
    const cls = "chunk" + (held ? " held" : "") + (dep.departed && !held ? " departed" : "");
    const disp = delayDisplay(dep, nowUnix, dayStart);
    const notStarted = disp && disp.kind === "notStarted";
    const arrSched = fmtDayTime(entry.arrUnix, dayStart);
    const arrPred = entry.arrPredUnix !== null && entry.arrPredUnix !== entry.arrUnix
      ? fmtDayTime(entry.arrPredUnix, dayStart) : null;
    const arrHtml = notStarted
      ? `<div class="arr-stack"><div class="arr-line tall"><span class="alabel">→定刻</span><span class="tnum">${arrSched}</span></div></div>`
      : `<div class="arr-stack"><div class="arr-line"><span class="alabel">→定刻</span><span class="tnum">${arrSched}</span></div>` +
        (arrPred ? `<div class="arr-line pred"><span class="alabel">予測</span><span class="tnum">${arrPred}</span></div>` : `<div class="arr-line"></div>`) +
        `</div>`;
    return `<div class="${cls}" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      `<span class="mini-chip">${escapeHtml(dep.platform)}番</span>` +
      (dep.route ? `<span class="mini-chip route">${escapeHtml(dep.route)}</span>` : "") +
      marquee(dep.dest, "dest") +
      `<span class="chunk-status">${rotSlotHtml(dep, held, nowUnix, dayStart)}</span>` +
      mainTimeChunk(dep, dayStart) +
      arrHtml +
    `</div>`;
  }
  function transferHtml(entry, nowUnix, dayStart) {
    const dep = entry.dep;
    const disp = delayDisplay(dep, nowUnix, dayStart);
    let extra = "";
    if (dep.cancelled) extra = `<span class="c-alert">運休</span>`;
    else if (dep.departed) extra = "発車済";
    else if (disp && disp.kind === "live" && disp.measured !== null && disp.measured > 0) extra = escapeHtml(measuredLabel(disp.measured));
    const arrSched = fmtDayTime(entry.arrUnix, dayStart);
    const arrPred = entry.arrPredUnix !== null && entry.arrPredUnix !== entry.arrUnix
      ? fmtDayTime(entry.arrPredUnix, dayStart) : null;
    return `<div class="tchunk" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      `<span class="bt-chip">桜町BT発</span>` +
      (dep.route ? `<span class="mini-chip route">${escapeHtml(dep.route)}</span>` : "") +
      `<span class="tokkai" style="font-size:0.625rem">特快</span>` +
      `<span style="flex:1 1 auto"></span>` +
      `<span class="tchunk-time">${mainTimeInline(dep, dayStart)}</span>` +
      `<span class="tchunk-extra">${extra}</span>` +
      `<span class="tchunk-arr">→定刻 <span class="tnum">${arrSched}</span>` +
      (arrPred ? ` <span class="pred">予測 <span class="tnum">${arrPred}</span></span>` : "") +
      `</span></div>`;
  }

  function renderStopTabs() {
    const el = $("stop-tabs");
    el.innerHTML = TERMINALS.map((t) => {
      const info = DATA.stops[t.parent];
      return `<button class="chip term${t.parent === currentStop ? " active" : ""}" data-stop="${t.parent}">${escapeHtml(info.name)}</button>`;
    }).join("");
    for (const b of el.querySelectorAll("button")) {
      b.onclick = () => {
        currentStop = b.getAttribute("data-stop");
        currentTab = "summary";
        localStorage.setItem("board-terminal", currentStop === "100339" ? "ekimae" : "sakuramachi");
        renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
      };
    }
  }
  function renderTabs() {
    const el = $("tabs");
    const mk = (key, label) =>
      `<button class="chip${key === currentTab ? " active" : ""}" data-tab="${key}">${label}</button>`;
    let html = mk("summary", "まとめ") + mk("all", "すべて");
    for (const p of DATA.stops[currentStop].platforms) html += mk("pf" + p, p + "番");
    el.innerHTML = html;
    for (const b of el.querySelectorAll("button")) {
      b.onclick = () => { currentTab = b.getAttribute("data-tab"); renderTabs(); render(); };
    }
  }
  function renderLegendTerminal() {
    const feat = $("legend-featured");
    const common = "まとめタブで、{DESTS}へ降車できる次のバスと到着時刻を表示します（基本は次の2便で、定刻順の2便と発車予測順の2便のどちらかに入る便を表示します。発車予測が5分以内の便は2便を超えてすべて表示し、位置不明の便は始発バス停の発車時刻から30分と発車時刻から15分の両方を過ぎるまで、2便とは別に残ります。予測はその停留所自身のリアルタイム予測がある場合のみ）。";
    if (currentStop === "100002") {
      feat.innerHTML = "<strong>主な行先への次のバス：</strong>" +
        escapeHtml(common.replace("{DESTS}", "熊本駅前・通町筋・熊本城・二の丸駐車場・阿蘇くまもと空港")) +
        escapeHtml("しろめぐりんは熊本城を周遊してもう一度桜町バスターミナルに停まるため、熊本駅行きは周遊後の2回目の停車、熊本城行きは1回目の停車が乗車機会です。");
    } else {
      feat.innerHTML = "<strong>主な行先への次のバス：</strong>" +
        escapeHtml(common.replace("{DESTS}", "桜町バスターミナル・通町筋・熊本城・二の丸駐車場・阿蘇くまもと空港"));
    }
    $("legend-transfer").style.display = currentStop === "100339" ? "" : "none";
    $("legend-continuation").style.display = currentStop === "100339" ? "" : "none";
    $("legend-kirishima").style.display = currentStop === "100002" ? "" : "none";
  }

  function render() {
    if (!DATA) return;
    const nowUnix = Math.floor(Date.now() / 1000);
    const board = buildBoard(DATA, currentStop, RT, nowUnix, vehHistory);
    vehHistory = board.vehHistory;
    try { localStorage.setItem("kumamoto-board-veh-history", JSON.stringify(vehHistory)); } catch (e) {}
    const deps = board.deps;
    const dayStart = board.dayStart;
    depCache = new Map(deps.map((d) => [depKeyOf(d), d]));

    $("clock").textContent = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
    const fetched = rtFetchedAtMs ? new Date(rtFetchedAtMs) : null;
    $("status").textContent = fetched
      ? `${fetched.getMonth() + 1}/${fetched.getDate()} ${fetched.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}時点・${anyRt ? "RTあり" : "時刻表のみ"}`
      : "時刻表のみ";
    $("stale").innerHTML = rtFetchedAtMs && Date.now() - rtFetchedAtMs > 10 * 60 * 1000
      ? `<div class="stale">情報が古くなっています（最終取得 ${new Date(rtFetchedAtMs).toLocaleString("ja-JP")}）。「更新」で最新情報を取得できます。</div>`
      : "";
    $("caution").innerHTML = DATA.referenceCaution
      ? `<div class="caution">${escapeHtml(DATA.referenceCaution)}</div>` : "";

    const content = $("content");
    const heldAny = deps.some((d) => isHeldUnknown(d, nowUnix, dayStart, forceDay));
    const serviceEnded = deps.length > 0 && deps.every((d) => d.departed || d.cancelled || d.skipped);
    if (serviceEnded && !heldAny && !forceDay) {
      content.innerHTML = `<div class="ended"><h2>本日の運行は終了しました</h2><p>本日の最終便は発車しました。発車案内は午前3時に翌日分へ切り替わります。</p></div>`;
    } else if (currentTab === "summary") {
      content.innerHTML = renderSummary(deps, nowUnix, dayStart);
    } else {
      let rows = currentTab === "all" ? deps : deps.filter((d) => d.platform === currentTab.slice(2));
      if (!forceDay) rows = rows.filter((d) => !d.departed || isHeldUnknown(d, nowUnix, dayStart, forceDay));
      content.innerHTML = rows.length
        ? rows.map((d) => rowHtml(d, currentTab === "all", nowUnix, dayStart)).join("")
        : `<div class="empty">現在、表示できる発車情報はありません。</div>`;
    }
    renderAlerts();
    setupMarquees();
    lastPhase = Math.floor(Date.now() / ROTATE_MS) % 2;
    if (detailKey) renderDetail();
  }

  function renderSummary(deps, nowUnix, dayStart) {
    const parts = [];
    const sections = [];
    for (const p of DATA.stops[currentStop].platforms) {
      const group = deps.filter((d) => d.platform === p);
      const { picked, upcomingCount } = pickNext(group, nowUnix, dayStart, forceDay);
      if (!picked.length && !forceDay) continue;
      const rowsHtml = picked.length
        ? picked.map((d) => compactRowHtml(d, nowUnix, dayStart)).join("")
        : `<div class="group-end">本日分は終了しました</div>`;
      sections.push(
        `<div class="pf-section"><div class="pf-rail"><div class="num tnum">${escapeHtml(p)}</div><div class="cap">番のりば</div>` +
        (upcomingCount === 1 ? `<div class="rest1">残り1本</div>` : "") +
        `</div><div class="pf-rows">${rowsHtml}</div></div>`);
    }
    if (sections.length) parts.push(`<div class="summary-grid">${sections.join("")}</div>`);
    else if (!forceDay) parts.push(`<div class="empty">現在、表示できる発車情報はありません。</div>`);

    // 主な行先への次のバス
    const featured = buildFeatured(DATA, currentStop, deps, RT, dayStart, nowUnix);
    let featHtml = `<div class="feat-head">主な行先への次のバス</div><div class="feat-sub">のりば 系統 行先 発車・遅れと現在位置（交互表示） →定刻（下段は予測）</div>`;
    const groups = [];
    for (const g of featured) {
      const rowsHtml = g.picked.length
        ? g.picked.map((e) => chunkHtml(e, nowUnix, dayStart)).join("")
        : `<div class="group-end">本日分は終了しました</div>`;
      groups.push(`<div class="feat-group"><h3>${escapeHtml(g.def.label)}</h3>${rowsHtml}</div>`);
    }
    if (currentStop === "100339") {
      const tr = buildTransfers(DATA, RT, dayStart, nowUnix, forceDay);
      const rowsHtml = tr.picked.length
        ? tr.picked.map((e) => transferHtml(e, nowUnix, dayStart)).join("")
        : `<div class="group-end">特快は本日分は終了しました</div>`;
      groups.push(`<div class="feat-group"><h3>桜町バスターミナルで乗り換え（特快）</h3>${rowsHtml}</div>`);
    }
    featHtml += `<div class="summary-grid">${groups.join("")}</div>`;
    parts.push(featHtml);
    return parts.join("");
  }

  function renderAlerts() {
    const seen = new Set();
    const alerts = [];
    for (const rt of Object.values(RT)) {
      for (const a of rt.alerts || []) {
        const key = (a.header || "") + "|" + (a.description || "");
        if (!seen.has(key)) { seen.add(key); alerts.push(a); }
      }
    }
    $("alerts").innerHTML = alerts.length
      ? alerts.map((a) => `<div class="alert-box"><strong>${escapeHtml(a.header || "運行情報")}</strong>${a.description ? `<div>${escapeHtml(a.description)}</div>` : ""}</div>`).join("")
      : `<div class="alert-none">運行情報はありません</div>`;
  }

  // --- 詳細 ---
  function openDetail(key) {
    detailKey = key;
    renderDetail();
    $("detail-overlay").classList.add("open");
  }
  function closeDetail() {
    detailKey = null;
    $("detail-overlay").classList.remove("open");
  }
  function predText(row, dayStart) {
    if (row.predUnix === null || row.predUnix === undefined) return "";
    const t = fmtDayTime(row.predUnix, dayStart);
    const label = row.passed ? "実績" : "予測";
    if (row.delayMin !== null && row.delayMin > 0) {
      return `<span class="late">${label} ${t}（${row.delayMin}分遅れ）</span>`;
    }
    return `<span>${label} ${t}（定刻）</span>`;
  }
  function renderDetail() {
    const dep = depCache.get(detailKey);
    const panel = $("detail-panel");
    if (!dep) { panel.innerHTML = `<div class="detail-head"><div class="l1"><span class="dest">この便の停車バス停情報は取得できませんでした。</span><button id="detail-close" type="button">閉じる</button></div></div>`; bindDetailClose(); return; }
    const nowUnix = Math.floor(Date.now() / 1000);
    const dayStart = dayStartUnix(DATA.serviceDate);
    const det = buildDetail(DATA, dep, RT, dayStart, nowUnix);
    const fetchedTxt = rtFetchedAtMs
      ? `${new Date(rtFetchedAtMs).getMonth() + 1}/${new Date(rtFetchedAtMs).getDate()} ${new Date(rtFetchedAtMs).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}時点の情報`
      : "";
    let html = `<div class="detail-head"><div class="l1">` +
      (det.route ? `<span class="route-chip">${escapeHtml(det.route)}</span>` : "") +
      (det.tokhai ? `<span class="tokkai">特快</span>` : "") +
      `<span class="dest">${escapeHtml(det.headsign)}</span>` + opChip(dep.op, false) +
      `<button id="detail-close" type="button">閉じる</button></div>` +
      `<div class="l2"><span>${escapeHtml(det.stopName)}</span>` +
      `<span style="display:inline-flex;align-items:center;gap:0.125rem">${mainTimeInline(dep, dayStart)}</span><span>発</span>` +
      (det.reference ? `<span class="rt-badge" style="padding:0.125rem 0.5rem">時刻表（予定）</span>` : delayBadgeHtml(dep, nowUnix, dayStart)) +
      (det.vehicleLabel ? `<span>車両 ${escapeHtml(det.vehicleLabel)}</span>` : "") +
      (fetchedTxt ? `<span style="color:var(--dim)">${fetchedTxt}</span>` : "") +
      `</div></div>`;
    if (det.reference) {
      html += `<div class="detail-note">時刻表（予定）の便のため、公式時刻表に基づく予定時刻のみを表示します（遅れ・現在位置の情報はありません）。</div>`;
    } else if (det.cancelled) {
      html += `<div class="detail-note">この便は運休です。</div>`;
    } else if (det.includesPrevLoop) {
      html += `<div class="detail-note">連続運行のため、前の周回の停留所から続けて表示しています（境目の熊本駅前は、前の周回の到着とこの便の発車を1行にまとめています）。</div>`;
    }
    let prevLabelShown = false;
    for (const row of det.stops) {
      if (row.section === "prev" && !prevLabelShown) {
        html += `<div class="section-label">前の周回</div>`;
        prevLabelShown = true;
      }
      const dotCls = row.isBoarding ? "dot boarding" : row.isCurrent ? "dot current" : "dot";
      const badges = [];
      if (row.isBoarding) badges.push(`<span class="d-badge accent">乗車</span>`);
      if (row.isTerminus) badges.push(`<span class="d-badge">終点</span>`);
      if (row.noDropoff) badges.push(`<span class="d-badge nodrop">降車不可</span>`);
      if (row.isCurrent) badges.push(`<span class="d-badge accent">${row.vehicleAtStop ? "現在位置・停車中" : "現在位置"}</span>`);
      if (row.skipped && !row.passStop) badges.push(`<span class="d-badge skip">通過</span>`);
      let times = "";
      if (row.arrivalSchedSec !== undefined && row.arrivalSchedSec !== null) {
        const arrPred = row.arrivalPredUnix !== null && row.arrivalPredUnix !== undefined
          ? (row.arrivalDelayMin > 0
            ? `<span class="late">${row.arrivalPassed ? "実績" : "予測"} ${fmtDayTime(row.arrivalPredUnix, dayStart)}（${row.arrivalDelayMin}分遅れ）</span>`
            : `<span>${row.arrivalPassed ? "実績" : "予測"} ${fmtDayTime(row.arrivalPredUnix, dayStart)}（定刻）</span>`)
          : "";
        times += `<div class="boundary-arr"><span class="blabel">前の周回 着</span><strong class="tnum">${fmtTime(row.arrivalSchedSec)}</strong>${arrPred}</div>`;
      }
      const schedTxt = row.schedSec === null || row.schedSec === undefined ? "時刻なし" : fmtTime(row.schedSec);
      const depLabel = row.arrivalSchedSec !== undefined && row.arrivalSchedSec !== null ? "発 " : "";
      times += `<div class="dstop-times"><strong class="tnum">${depLabel}${schedTxt}</strong>${predText(row, dayStart)}` +
        (row.fare !== null && row.fare !== undefined ? `<span class="fare">¥${Number(row.fare).toLocaleString("ja-JP")}</span>` : "") +
        `</div>`;
      html += `<div class="dstop${row.passed && !row.isBoarding ? " passed" : ""}"><div class="rail"><span class="${dotCls}"></span><span class="rail-line"></span></div>` +
        `<div class="dstop-body"><div class="dstop-name${row.isBoarding || row.isTerminus ? " strong" : ""}">${escapeHtml(row.name)}${badges.join("")}</div>${times}</div></div>`;
    }
    panel.innerHTML = html;
    bindDetailClose();
  }
  function bindDetailClose() {
    const b = $("detail-close");
    if (b) b.onclick = closeDetail;
  }

  async function loadData() {
    try {
      const res = await fetch(DATA_URL, { cache: "no-cache" });
      DATA = await res.json();
      renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
    } catch (e) {
      $("status").textContent = "発車情報を読み込めませんでした。";
      $("content").innerHTML = `<div class="empty">発車情報を読み込めませんでした。</div>`;
    }
  }
  async function loadRt() {
    try {
      const res = await fetch(RT_URL, { cache: "no-store" });
      if (!res.ok) throw new Error("RT " + res.status);
      const json = await res.json();
      RT = window.GtfsRt.parseRtBundle(json);
      rtFetchedAtMs = Date.now();
      anyRt = Object.values(RT).some((r) => r.tripUpdates.size > 0 || r.vehicles.size > 0);
    } catch (e) {
      // RT取得失敗時は時刻表のみで表示継続
    }
    render();
  }

  document.addEventListener("DOMContentLoaded", async () => {
    $("theme-btn").onclick = () => {
      const light = document.documentElement.getAttribute("data-theme") === "light";
      if (light) {
        document.documentElement.removeAttribute("data-theme");
        localStorage.setItem("board-theme", "dark");
      } else {
        document.documentElement.setAttribute("data-theme", "light");
        localStorage.setItem("board-theme", "light");
      }
    };
    $("force-btn").onclick = () => {
      forceDay = !forceDay;
      localStorage.setItem("sakuramachi-force-day", forceDay ? "1" : "0");
      syncForceBtn();
      render();
    };
    function syncForceBtn() {
      const b = $("force-btn");
      b.textContent = forceDay ? "開発用表示 ON" : "開発用表示 OFF";
      b.className = forceDay ? "on" : "";
      b.id = "force-btn";
    }
    syncForceBtn();
    $("legend-toggle").onclick = () => {
      const lg = $("legend");
      const open = lg.classList.toggle("open");
      $("legend-toggle").textContent = open ? "凡例とデータについて △ 閉じる" : "凡例とデータについて ▽ 開く";
    };
    $("refresh").onclick = () => loadRt();
    $("content").addEventListener("click", (ev) => {
      const el = ev.target.closest("[data-dep]");
      if (el) openDetail(el.getAttribute("data-dep"));
    });
    $("detail-overlay").addEventListener("click", (ev) => {
      if (ev.target === $("detail-overlay")) closeDetail();
    });
    await loadData();
    await loadRt();
    setInterval(() => { if (!document.hidden) loadRt(); }, 15000);
    setInterval(() => {
      $("clock").textContent = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
    }, 1000);
    setInterval(updateRotations, 100);
  });
}
