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
 * - 現在位置は車両位置・記録済み発車／到着実績・終点到着記録のうち
 *   最も進んだ位置で統一判定し、発車実績が記録されている便は
 *   詳細ヘッダー・まとめ行・主な行先チャンクで「定刻→実績」表示にする。
 * - 遅延実績ランキングは /api/ranking（当日分／前日分）を
 *   表示を開いた時と表示中の定期更新（60秒スロットル）でのみ取得する。
 *
 * 合体ロジックはDOMから分離してあり、Nodeでの単体検証も可能。
 */

const O_LOOP_RAW = new Set(["O1-0", "O2-0", "O3-0", "O4-0"]);
const ROTATE_MS = 3500;
const UNKNOWN_HOLD_ORIGIN_MS = 30 * 60 * 1000;
const UNKNOWN_HOLD_BOARDING_MS = 15 * 60 * 1000;
const FEATURED_SOON_MS = 5 * 60 * 1000;
const SUMMARY_SOON_SEC = 5 * 60;
const TRANSFER_MIN_LEAD_SEC = 10 * 60;
const UNKNOWN_GRACE_SEC = 2 * 60;
const DEBUG_REPLAY_SEC = 12 * 60 * 60; // デバッグモードは12時間前の記録を再現
const TARGET_STOP_IDS = new Set(["100002", "100339"]);
const ABS_TIME_TOLERANCE_SEC = 6 * 60 * 60;
// 便詳細の現在位置: 車両座標が停留所からこの距離以内なら停車中とみなす。
// 2026-12-24 実測（鮮度120秒以内の車両161台）では最寄り停留所までの
// 距離が30m以内に120台集中し、30m超は疎だったため、GPS誤差と
// 車両長を見込んで40mとした。
const CURRENT_STOP_RADIUS_M = 40;
// 車両座標の鮮度上限。これより古い座標は停車／走行判定に使わない。
const CURRENT_POSITION_MAX_AGE_SEC = 120;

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
  "ひのくに号", "やまびこ号", "九州横断バス", "たかちほ号",
  "あまくさ号", "たかもり号", "空港リムジン",
]);

function dayStartUnix(serviceDate) {
  return Date.parse(serviceDate + "T00:00:00+09:00") / 1000;
}
// 運行日の開始（serviceDate の04:00 JST）。日次ビルドは02:40 JSTに
// 前倒し実行され翌運行日分が先行デプロイされるが、前運行日分も
// prev/ へ併せてデプロイされるため、04:00までは前運行日分
// （発車済みの便を含む）を表示し、表示の切替は04:00のままにする。
// prev/ が無い場合（生成失敗等）だけ翌運行日分の時刻表表示に
// フォールバックする。
function operatingDayStartUnix(serviceDate) {
  return dayStartUnix(serviceDate) + 4 * 3600;
}
function isBeforeOperatingDay(serviceDate, nowUnix) {
  return nowUnix < operatingDayStartUnix(serviceDate);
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
// 乗車位置で変わる行先表示（destSplit は前処理が区間開始indexと
// 表示を持つ。環状線・島崎保田窪線・八王寺環状線。2026-12-31
// ユーザー指示）。開始index以上の乗車位置でその表示を使い、
// 終点到着として表示する場合も同じ区間判定にする。
function destLabelAt(trip, dep) {
  if (Array.isArray(trip.destSplit) && trip.destSplit.length &&
      dep && Number.isFinite(dep.idx)) {
    let chosen = destLabel(trip);
    for (const [start, label] of trip.destSplit) {
      if (dep.idx >= start) chosen = label;
    }
    return chosen;
  }
  return destLabel(trip);
}
function arrivalSecAt(trip, entry) {
  if (trip.arr && trip.arr[String(entry[1])] !== undefined) return trip.arr[String(entry[1])];
  return entry[2];
}

// --- GTFS-RT アクセサ（gtfsrt.js の parseRtBundle 出力に対する薄いラッパ） ---
function rtOf(rtByOp, op) {
  return (rtByOp && rtByOp[op]) || { tripUpdates: new Map(), vehicles: new Map(), alerts: [] };
}
function updFor(rt, rawId, seq, schedUnix) {
  const tu = rt.tripUpdates.get(rawId);
  if (!tu) return null;
  let stu = tu.updates.get(seq) || null;
  // 絶対時刻が定刻から6時間超離れたエントリは別運行日の便のもの
  // （深夜に翌日分へ繰り上がったフィードが 47:30 等を出す実例、
  // 2026-12-10）。エントリ全体を破棄し、運休フラグだけ残す。
  if (stu && schedUnix !== null && schedUnix !== undefined) {
    const implausible = (ev) =>
      ev && ev.time !== null && ev.time !== undefined &&
      Math.abs(ev.time - schedUnix) > ABS_TIME_TOLERANCE_SEC;
    if (implausible(stu.departure) || implausible(stu.arrival)) stu = null;
  }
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
function hasTripUpdate(rt, rawId) {
  return !!(rt && rt.tripUpdates && rt.tripUpdates.has(rawId));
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
  return { index, status, label: vp.vehicleLabel || null,
    latitude: vp.latitude ?? null, longitude: vp.longitude ?? null,
    positionTimestamp: vp.positionTimestamp ?? null };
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
    const schedUnix = dayStart + depSec;
    const upd = updFor(rt, rawId, e[1], schedUnix);
    if (!upd || !upd.hasStu || upd.tripCancelled || upd.stopSkipped) continue;
    const actualUnix = upd.depTime !== null && upd.depTime !== undefined
      ? upd.depTime
      : upd.depDelay !== null && upd.depDelay !== undefined
        ? schedUnix + upd.depDelay
        : null;
    if (actualUnix === null) continue;
    // 遅れ分は表示 "HH:MM" 同士の差で数える（秒の丸めはしない）
    if (actualUnix <= nowUnix) return displayedDiffMin(actualUnix, schedUnix, dayStart);
  }
  return null;
}

/**
 * 現在位置の統一判定（2026-12-12 スペース版改良の移植）。
 * 車両位置・記録済み発車／到着実績（端末内観測＋サーバー蓄積）・
 * 終点到着記録・RTスナップショット上の過去実績のうち、最も進んだ
 * 位置を1つ選ぶ。車両位置が実績より遅れていても実績側を採用する。
 *
 * 候補は {index, state, source, score}:
 * - state: "stopped"（その停留所に停車／到着）| "departed"（その停留所を
 *   発車済み）| "terminus"（終点到着記録）
 * - score: 停車=2*index、発車=2*index+1、終点到着=2*終点+2。
 *   同点では車両位置を優先し、従来の表示ラベルを変えない。
 * opts.excludeRtDepartureAt: そのindexのRT発車時刻だけでは発車確認に
 * しない（始発停留所。予測時刻が過ぎただけの可能性があるため。
 * 記録済み実績・車両が先へ進んだ場合は確認になる）。
 */
function furthestProgress(trip, rt, rawId, dayStart, nowUnix, vehicle, obs, opts) {
  const options = opts || {};
  const lastIdx = trip.seq.length - 1;
  let best = null;
  const consider = (index, state, source, priority, status) => {
    if (index === null || index === undefined || index < 0 || index > lastIdx) return;
    const score = state === "terminus" ? 2 * lastIdx + 2
      : 2 * index + (state === "departed" ? 1 : 0);
    if (!best || score > best.score ||
        (score === best.score && priority < best.priority)) {
      best = { index, state, source, score, priority, status: status || null };
    }
  };
  if (vehicle && vehicle.index !== null && vehicle.index !== undefined) {
    consider(vehicle.index,
      vehicle.status === "STOPPED_AT" ? "stopped" : "departed", "vehicle", 0,
      vehicle.status);
  }
  if (obs) {
    if (obs.vehIndex !== null && obs.vehIndex !== undefined) {
      consider(obs.vehIndex,
        obs.vehStatus === "STOPPED_AT" ? "stopped" : "departed", "obsVehicle", 1,
        obs.vehStatus);
    }
    if (obs.terminus) consider(lastIdx, "terminus", "terminus", 2);
    const idxBySeq = new Map(trip.seq.map((e, i) => [String(e[1]), i]));
    for (const [seq, t] of Object.entries(obs.actuals || {})) {
      if (t === null || t === undefined || t > nowUnix) continue;
      const i = idxBySeq.get(String(seq));
      if (i !== undefined) consider(i, "departed", "actual", 2);
    }
    for (const [seq, t] of Object.entries(obs.arrivals || {})) {
      if (t === null || t === undefined || t > nowUnix) continue;
      const i = idxBySeq.get(String(seq));
      if (i !== undefined && i > 0) consider(i, "stopped", "arrival", 2);
    }
  }
  if (rt) {
    // RT候補は末尾から探し、最初に見つかったものが最も進んだ候補
    // （発車 2i+1 > 到着 2i > 前停発車 2i-1）なのでそこで打ち切る
    for (let i = lastIdx; i >= 0; i--) {
      const e = trip.seq[i];
      if (e[2] === null || e[2] === undefined) continue;
      const schedUnix = dayStart + e[2];
      const upd = updFor(rt, rawId, e[1], schedUnix);
      if (!upd || !upd.hasStu || upd.tripCancelled || upd.stopSkipped) continue;
      const depUnix = upd.depTime !== null && upd.depTime !== undefined
        ? upd.depTime
        : upd.depDelay !== null && upd.depDelay !== undefined
          ? schedUnix + upd.depDelay : null;
      if (depUnix !== null && depUnix <= nowUnix &&
          i !== options.excludeRtDepartureAt) {
        consider(i, "departed", "rtActual", 3);
        break;
      }
      if (i > 0) {
        const arrSec = arrivalSecAt(trip, e);
        const arrUnix = upd.arrTime !== null && upd.arrTime !== undefined
          ? upd.arrTime
          : upd.arrDelay !== null && upd.arrDelay !== undefined &&
              arrSec !== null && arrSec !== undefined
            ? dayStart + arrSec + upd.arrDelay : null;
        if (arrUnix !== null && arrUnix <= nowUnix) {
          consider(i, "stopped", "rtArrival", 3);
          break;
        }
      }
    }
  }
  return best;
}

// 最も進んだ位置から、乗車停留所より手前の現在位置ラベルを作る。
function positionLabelFromFurthest(f, origin, stopIndex) {
  if (origin || !f || stopIndex === null || stopIndex === undefined) return null;
  if (f.index < stopIndex) {
    const behind = Math.min(stopIndex - f.index, 199);
    return f.state === "stopped" ? behind + "停前に停車中" : behind + "停前を発車";
  }
  if (f.index === stopIndex && f.state === "stopped") return "停車中";
  return null;
}

// 最も進んだ位置から、発車済み便の進捗「○停先」/「終点到着」を作る。
// 実績で発車した停留所は次の停留所へ向かっている分まで数え、
// 車両位置は従来どおり車両の停留所までの停数で数える。
function progressLabelFromFurthest(f, stopIndex, lastIdx) {
  if (!f || stopIndex < 0) return null;
  if (f.state === "terminus") return "終点到着";
  const isActual = f.source === "actual" || f.source === "arrival" ||
    f.source === "rtActual" || f.source === "rtArrival";
  if (f.index > stopIndex) {
    if (f.index >= lastIdx && (f.state === "stopped" || isActual)) return "終点到着";
    const ahead = isActual && f.state === "departed"
      ? f.index + 1 - stopIndex
      : f.index - stopIndex;
    return Math.min(ahead, 199) + "停先";
  }
  // 乗車停留所の発車実績が記録されていれば、次停へ向かう「1停先」。
  // 車両位置が乗車停留所で停車中でないだけでは発車確認にしない。
  if (f.index === stopIndex && f.state === "departed" && isActual) {
    return stopIndex >= lastIdx ? "終点到着" : "1停先";
  }
  return null;
}

function positionFor(origin, vehicle, stopIndex, furthest) {
  if (furthest !== undefined) return positionLabelFromFurthest(furthest, origin, stopIndex);
  if (origin) return null;
  if (!vehicle || vehicle.index === null || vehicle.index === undefined || stopIndex === null) return null;
  const behind = stopIndex - vehicle.index;
  if (behind < 0) return null;
  if (behind === 0) return vehicle.status === "STOPPED_AT" ? "停車中" : null;
  return vehicle.status === "STOPPED_AT" ? behind + "停前に停車中" : behind + "停前を発車";
}

// 発車済み便の進捗「○停先」/「終点到着」。
// 車両位置・実績・終点到着記録のうち最も進んだ位置から作る
// （車両が乗車停留所より手前でも、先の実績があればそちらを採用）。
function progressLabelFor(trip, rt, rawId, dayStart, nowUnix, stopIndex, vehicle, obs) {
  if (stopIndex < 0) return null;
  const f = furthestProgress(trip, rt, rawId, dayStart, nowUnix, vehicle, obs,
    { excludeRtDepartureAt: stopIndex === 0 ? 0 : undefined });
  return progressLabelFromFurthest(f, stopIndex, trip.seq.length - 1);
}
function observedProgressFor(obs, trip, stopIndex) {
  if (!obs || stopIndex < 0) return null;
  const f = furthestProgress(trip, null, null, 0, Number.MAX_SAFE_INTEGER,
    null, obs, {});
  return progressLabelFromFurthest(f, stopIndex, trip.seq.length - 1);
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
        pickup: true, terminal: false, arrivalOnly: false,
      });
    }
  }
  out.sort((a, b) => a.depSec - b.depSec);
  return out;
}

// 1発車エントリにRTを合体して表示用オブジェクトにする。
// ctx: {data, rtByOp, dayStart, nowUnix, obs}
// obs は端末内観測ストア（accumulateObservations）。デバッグモード
// でも通常経路のまま、12時間前の記録（data/RT/obs）を入力に渡す。
function enrichDeparture(dep, ctx) {
  const trip = dep.trip;
  const dayStart = ctx.dayStart;
  const nowUnix = ctx.nowUnix;
  const schedUnix = dayStart + dep.depSec;
  const base = {
    ...dep,
    // 系統番号が途中で変わる便（スラッシュ併記）は、乗車位置の
    // 区間で有効なコードを表示する（routeSplit は前処理が区間
    // 境界の停車indexとコードを持つ。境界停留所は発車後の区間の
    // コード、降車専用・終点到着として表示する場合は到着区間の
    // コード）。routeSplit が無い旧データは従来どおり、熊本駅前
    // （100339）乗車時だけ routeWest を使う。
    route: (() => {
      if (Array.isArray(trip.routeSplit) && trip.routeSplit.length &&
          Number.isFinite(dep.idx)) {
        let chosen = trip.routeSplit[0][1];
        for (const [start, code] of trip.routeSplit) {
          if (dep.idx > start ||
              (dep.idx === start && dep.pickup !== false &&
               !dep.arrivalOnly)) {
            chosen = code;
          }
        }
        return chosen;
      }
      return trip.routeWest && parentOf(dep.stopId) === "100339" &&
          dep.pickup !== false && !dep.arrivalOnly
        ? trip.routeWest : trip.route;
    })(),
    rawRoute: trip.raw, dest: destLabelAt(trip, dep),
    // 方面表示（経由地＋最も多い行先）の行先集計は、乗車位置で
    // 変わる表示ではなく元の終着地で数える（「○○方面方面」に
    // ならないよう、方面表示自体は従来どおりにする）
    destOrig: destLabel(trip), op: trip.op,
    schedUnix, schedTime: fmtTime(dep.depSec),
    originUnix: dayStart + trip.origin,
    badge: dep.badge || (trip.badge && trip.badge[dep.stopId]) || null,
    lateNight: !!trip.lateNight, // 運賃2倍の深夜バス
    via: dep.via || (trip.via && trip.via[dep.stopId]) || [],
    reference: !!trip.ref,
    tokkai: trip.raw === "AP-1",
    continuation: false,
    prevTripId: null, approachPrevTripId: null,
    originStop: !trip.ref && dep.idx === 0,
    lastPredictedUnix: null, actualUnix: null, progress: null,
    departureConfirmed: false,
  };
  if (trip.ref) {
    return {
      ...base, predictedUnix: schedUnix, delayMinutes: null, measured: null,
      realtime: false, cancelled: false, skipped: false,
      origin: false, position: null, vehicleLabel: null,
      vehicleIndex: null, vehicleStatus: null,
      departed: schedUnix < nowUnix,
    };
  }
  const obs = ctx.obs && ctx.obs.trips ? ctx.obs.trips[trip.id] : null;
  if (obs && obs.predDeps && obs.predDeps[String(dep.seq)] !== undefined) {
    base.lastPredictedUnix = obs.predDeps[String(dep.seq)];
  }
  const rt = rtOf(ctx.rtByOp, trip.op);
  const rawId = rawTripId(trip);
  const upd = updFor(rt, rawId, dep.seq, schedUnix);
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
  // 現在位置・進捗は、車両位置・記録済み発車／到着実績・終点到着記録の
  // うち最も進んだ位置で統一判定する。始発便では乗車停留所自身のRT
  // 発車時刻だけでは確認にしない（予測時刻が過ぎただけの可能性がある）。
  const furthest = cancelled || skipped ? null
    : furthestProgress(trip, rt, rawId, dayStart, nowUnix, vehicle, obs,
        { excludeRtDepartureAt: base.originStop ? dep.idx : undefined });
  const progress = progressLabelFromFurthest(furthest, dep.idx, trip.seq.length - 1);
  const departureConfirmed = base.originStop && progress !== null;
  const originThreshold = base.originStop
    ? nextMinuteBoundary(
        !(upd && upd.hasStu) && base.lastPredictedUnix !== null
          ? base.lastPredictedUnix
          : predictedUnix)
    : null;
  const originBoundaryPassed = originThreshold !== null && originThreshold <= nowUnix;
  // 実測: 最も進んだ位置までを対象にする。未確認の始発便は自停留所を
  // 実測に含めない（予測の秒が来ただけでは発車していない可能性があるため）。
  const cap = furthest
    ? furthest.index + 1
    : base.originStop && !departureConfirmed
      ? dep.idx
      : dep.idx + 1;
  let measured = cancelled ? null
    : measuredDelayMinutes(trip, rt, rawId, dayStart, nowUnix, cap);
  if (measured === null && !cancelled && !skipped && obs && obs.actuals) {
    // RTが消えた後も、記録済み発車実績のうち最も先のものから実測を作る
    // （遅れ分は表示時刻同士の差）。
    for (let i = Math.min(cap, trip.seq.length) - 1; i >= 0; i--) {
      const t = obs.actuals[String(trip.seq[i][1])];
      if (t === undefined || t === null || t > nowUnix) continue;
      if (base.originStop && i === dep.idx && !departureConfirmed &&
          !originBoundaryPassed) continue;
      measured = displayedDiffMin(t, dayStart + trip.seq[i][2], dayStart);
      break;
    }
  }
  // 実績: 記録済み発車実績があればそれを正とし、無ければ乗車停留所
  // 自身のRTエントリの時刻が過ぎたものを実績とする。始発便のRT
  // エントリは、発車確認か表示分の終了までは実績にしない。
  // 未観測の便に実績を推測で作ることはしない。
  const actualStampable = !base.originStop || departureConfirmed || originBoundaryPassed;
  let actualUnix = null;
  if (!cancelled && !skipped && obs && obs.actuals &&
      obs.actuals[String(dep.seq)] !== undefined &&
      obs.actuals[String(dep.seq)] <= nowUnix) {
    actualUnix = obs.actuals[String(dep.seq)];
  } else if (!cancelled && !skipped && actualStampable && upd && upd.hasStu &&
      ((upd.depTime !== null && upd.depTime !== undefined) ||
       (upd.depDelay !== null && upd.depDelay !== undefined)) &&
      predictedUnix <= nowUnix) {
    actualUnix = predictedUnix;
  }
  const out = {
    ...base,
    predictedUnix, delayMinutes, measured,
    realtime: !!(upd && upd.hasStu),
    cancelled, skipped,
    origin: dep.isOrigin,
    position: progress ? null
      : positionLabelFromFurthest(furthest, dep.isOrigin, dep.idx),
    // 車両番号は現在の車両位置を正とし、フィードから消えた後
    // （終点到着済み等）は観測ストア／サーバー蓄積に残った番号で補う
    // （2026-12-27 ユーザー指摘: 終点到着済みの便だけ番号が消えていた）。
    vehicleLabel: (vehicle && vehicle.label) || (obs && obs.vehLabel) || null,
    vehicleIndex: vehicle ? vehicle.index : null,
    vehicleStatus: vehicle ? vehicle.status : null,
    progress, departureConfirmed, actualUnix,
    departed: predictedUnix < nowUnix,
  };
  out.departed = isDepartedAt(out, nowUnix, dayStart);
  return out;
}

// ---------- 観測ストア ----------
// 端末内（localStorage、ページを開いている間の蓄積）に加え、
// サーバー蓄積実績（actuals-worker の Durable Object が1分間隔で
// 観測、/api/actuals で配信）を mergeServerActuals で取り込む。
// ページを開く前に終わった便の実績・終点到着もこれで補われる。
const OBS_KEY = "kumamoto-board-observations";
function loadObservations(serviceDate) {
  try {
    const raw = localStorage.getItem(OBS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.serviceDate === serviceDate && parsed.trips) return parsed;
    }
  } catch { /* ignore */ }
  return { serviceDate, trips: {} };
}
function saveObservations(obs) {
  try { localStorage.setItem(OBS_KEY, JSON.stringify(obs)); } catch { /* ignore */ }
}

// RTの1スナップショットを観測ストアへ蓄積する。
// - 各停留所の発車実績（最初に観測した値。始発停留所は車両が先行するか
//   表示分の終了後でなければ固定しない）
// - 最後の車両位置・車両番号 / 終点到着（直接観測・消失推定）
// - 対象ターミナル乗車停留所ごとの最後の捕捉発車予測
function accumulateObservations(data, obs, rtByOp, dayStart, nowUnix) {
  const changedTrips = new Set();
  for (const trip of data.trips) {
    if (trip.ref) continue;
    const rt = rtOf(rtByOp, trip.op);
    if (!rt) continue;
    const rawId = rawTripId(trip);
    const hasStu = hasTripUpdate(rt, rawId);
    const vehicle = vehicleFor(rt, rawId, trip);
    const prev = obs.trips[trip.id] || null;
    if (!prev && !hasStu && !vehicle) continue;
    const firstStop = trip.seq[0];
    const originSched = firstStop ? dayStart + firstStop[2] : null;
    const originUpd = firstStop
      ? updFor(rt, rawId, firstStop[1], originSched) : null;
    let originPredicted = null;
    if (originUpd && originUpd.hasStu && !originUpd.tripCancelled && !originUpd.stopSkipped) {
      originPredicted = originUpd.depTime !== null && originUpd.depTime !== undefined
        ? originUpd.depTime
        : originUpd.depDelay !== null && originUpd.depDelay !== undefined
          ? originSched + originUpd.depDelay : null;
    }
    const originPassed = (vehicle !== null && vehicle.index !== null && vehicle.index > 0) ||
      (originPredicted !== null && nextMinuteBoundary(originPredicted) <= nowUnix);
    let entry = prev ? { ...prev } : null;
    const ensure = () => {
      if (!entry) entry = { actuals: {}, arrivals: {}, vehIndex: null, vehStatus: null,
        vehLabel: null,
        terminus: false, terminusInferred: false, terminusEta: null, predDeps: {} };
      if (!entry.actuals) entry.actuals = {};
      if (!entry.arrivals) entry.arrivals = {};
      if (!entry.predDeps) entry.predDeps = {};
      return entry;
    };
    let touched = false;
    if (hasStu) {
      for (const st of trip.seq) {
        const seq = st[1], sched = dayStart + st[2];
        const u = updFor(rt, rawId, seq, sched);
        if (!u || !u.hasStu || u.tripCancelled || u.stopSkipped) continue;
        const pred = u.depTime !== null && u.depTime !== undefined ? u.depTime
          : u.depDelay !== null && u.depDelay !== undefined ? sched + u.depDelay : null;
        const isTargetBoarding = TARGET_STOP_IDS.has(parentOf(st[0])) &&
          !(trip.np || []).includes(st[1]) && st !== trip.seq[trip.seq.length - 1];
        if (pred !== null && isTargetBoarding && pred >= originSched) {
          const e = ensure();
          if (e.predDeps[String(seq)] !== pred) { e.predDeps[String(seq)] = pred; touched = true; }
        }
        if (pred !== null && pred <= nowUnix && (st !== firstStop || originPassed)) {
          const e = ensure();
          if (e.actuals[String(seq)] === undefined) {
            e.actuals[String(seq)] = pred; touched = true;
          }
        }
        // 到着実績も記録する（現在位置の統一判定・詳細表示に使う）。
        // 始発停留所の到着は意味を持たないので記録しない。
        if (st !== firstStop) {
          const arrSec = arrivalSecAt(trip, st);
          const arrPred = u.arrTime !== null && u.arrTime !== undefined ? u.arrTime
            : u.arrDelay !== null && u.arrDelay !== undefined &&
                arrSec !== null && arrSec !== undefined
              ? dayStart + arrSec + u.arrDelay : null;
          if (arrPred !== null && arrPred <= nowUnix) {
            const e = ensure();
            if (e.arrivals[String(seq)] === undefined) {
              e.arrivals[String(seq)] = arrPred; touched = true;
            }
          }
        }
      }
    }
    if (vehicle && vehicle.label) {
      const e = ensure();
      if (e.vehLabel !== vehicle.label) { e.vehLabel = vehicle.label; touched = true; }
    }
    if (vehicle && vehicle.index !== null) {
      const e = ensure();
      if (e.vehIndex === null || vehicle.index >= e.vehIndex) {
        if (e.vehIndex !== vehicle.index || e.vehStatus !== vehicle.status) {
          e.vehIndex = vehicle.index; e.vehStatus = vehicle.status; touched = true;
        }
      }
    }
    // 終点到着
    const lastIdx = trip.seq.length - 1;
    const lastStop = trip.seq[lastIdx];
    let directTerminus = false;
    if (lastStop) {
      if (vehicle && vehicle.index !== null && vehicle.index >= lastIdx &&
          vehicle.status === "STOPPED_AT") directTerminus = true;
      const lu = updFor(rt, rawId, lastStop[1], dayStart + lastStop[2]);
      if (lu && lu.hasStu && !lu.tripCancelled && !lu.stopSkipped) {
        const lastPred = lu.arrTime !== null && lu.arrTime !== undefined ? lu.arrTime
          : lu.arrDelay !== null && lu.arrDelay !== undefined
            ? dayStart + arrivalSecAt(trip, lastStop) + lu.arrDelay
            : lu.depTime !== null && lu.depTime !== undefined ? lu.depTime
            : lu.depDelay !== null && lu.depDelay !== undefined
              ? dayStart + lastStop[2] + lu.depDelay : null;
        if (lastPred !== null) {
          const e = ensure();
          if (e.terminusEta !== lastPred) { e.terminusEta = lastPred; touched = true; }
          if (lastPred <= nowUnix) directTerminus = true;
        }
      }
    }
    if (directTerminus) {
      const e = ensure();
      if (!e.terminus || e.terminusInferred) {
        e.terminus = true; e.terminusInferred = false; touched = true;
      }
    } else if (entry && entry.terminusInferred && (hasStu || vehicle)) {
      // 推定後に再出現したら撤回
      entry.terminus = false; entry.terminusInferred = false; touched = true;
    } else if (prev && !prev.terminus && !hasStu && !vehicle &&
        rt.tuOk !== false && rt.vpOk !== false &&
        (prev.vehIndex !== null || Object.keys(prev.actuals || {}).length > 0)) {
      // 両フィード取得成功時に消えた便: 最後の終点到着予測を過ぎていれば
      // 終点到着と推定する（予測前は保持して再判定）。
      if (prev.terminusEta !== null && prev.terminusEta !== undefined &&
          prev.terminusEta <= nowUnix) {
        const e = ensure();
        e.terminus = true; e.terminusInferred = true; touched = true;
      }
    }
    if (touched && entry) {
      obs.trips[trip.id] = entry;
      changedTrips.add(trip.id);
    }
  }
  return changedTrips.size > 0;
}

// サーバー蓄積実績（/api/actuals、actuals-worker の Durable Object が
// 1分間隔で観測）を端末内観測ストアへ取り込む。ページを開く前に
// 終わった便の実績・終点到着がこれで補われる。既に端末側にある値は
// 上書きしない（どちらも同じフィード由来の実績）。
function mergeServerActuals(obs, server, data) {
  if (!obs || !server || server.serviceDate !== obs.serviceDate || !server.trips) return false;
  const tripById = new Map((data ? data.trips : []).map((t) => [t.id, t]));
  let changed = false;
  for (const [id, s] of Object.entries(server.trips)) {
    let e = obs.trips[id];
    if (!e) {
      e = { actuals: {}, arrivals: {}, vehIndex: null, vehStatus: null,
        vehLabel: null,
        terminus: false, terminusInferred: false, terminusEta: null, predDeps: {} };
      obs.trips[id] = e;
      changed = true;
    }
    if (!e.actuals) e.actuals = {};
    if (!e.arrivals) e.arrivals = {};
    for (const [seq, t] of Object.entries(s.actuals || {})) {
      if (e.actuals[seq] === undefined) { e.actuals[seq] = t; changed = true; }
    }
    for (const [seq, t] of Object.entries(s.arrivals || {})) {
      if (e.arrivals[seq] === undefined) { e.arrivals[seq] = t; changed = true; }
    }
    // 車両番号も取り込む（/api/actuals のブロブには蓄積済み vehLabel が
    // 既に含まれている。終点到着後にフィードから消えた便や、ページを
    // 開く前に終わった便の番号表示に使う。車両差し替えに追随するため
    // サーバー側の最新値で上書きし、現在の車両位置があれば表示側で
    // そちらを優先する）。
    if (s.vehLabel && e.vehLabel !== s.vehLabel) {
      e.vehLabel = s.vehLabel; changed = true;
    }
    if (s.terminus && !e.terminus) {
      e.terminus = true;
      e.terminusInferred = !!s.terminusInferred;
      changed = true;
    }
    if ((e.terminusEta === null || e.terminusEta === undefined) &&
        s.terminusEta !== null && s.terminusEta !== undefined) {
      e.terminusEta = s.terminusEta; changed = true;
    }
    // 車両位置は stop_sequence で来るので、この便の停留所列の
    // インデックスへ変換して取り込む（環状便の二重停車対策）。
    if (s.vehSeq !== null && s.vehSeq !== undefined) {
      const trip = tripById.get(id);
      if (trip) {
        const idx = trip.seq.findIndex((en) => en[1] === s.vehSeq);
        if (idx >= 0 && (e.vehIndex === null || idx > e.vehIndex)) {
          e.vehIndex = idx;
          e.vehStatus = s.vehStatus || e.vehStatus;
          changed = true;
        }
      }
    }
  }
  return changed;
}


// --- デバッグモード用12時間前再現記録の復号 ---
// 蓄積側（actuals-worker）が15秒間隔で記録したスナップショット
// payload（形式は actuals-worker/worker.js の
// encodeDebugSnapshotPayload 参照）を、通常表示と同じ入力
// （rtByOp / serverActuals / predDeps / vehHistory）へ復元する。
// data はスナップショットに紐付いた版の data.json（前運行日分を
// 含む）。便indexはその data.trips の添字として解決する。
function decodeDebugSnapshotPayload(payload, data) {
  const t = payload.t;
  const dayStart = dayStartUnix(payload.serviceDate);
  const trips = data.trips || [];
  const rtByOp = {};
  for (const [op, enc] of Object.entries(payload.rt || {})) {
    const [tuOk, vpOk, tuHeaderTs, vpHeaderTs, encTrips, encVehicles,
      encAlerts] = enc;
    const tripUpdates = new Map();
    for (const [tripIndex, canceled, encUpdates] of encTrips || []) {
      const trip = trips[tripIndex];
      if (!trip) continue;
      const updates = new Map();
      for (const [seq, arrVal, depVal, flags] of encUpdates || []) {
        const ev = (val, abs) => val === null || val === undefined
          ? null
          : abs ? { delay: null, time: val } : { delay: val, time: null };
        updates.set(seq, {
          stopId: null,
          arrival: ev(arrVal, flags & 2),
          departure: ev(depVal, flags & 4),
          scheduleRelationship: flags & 1 ? 1 : 0,
        });
      }
      tripUpdates.set(rawTripId(trip), {
        trip: {}, updates, canceled: !!canceled,
      });
    }
    const vehicles = new Map();
    for (const [tripIndex, seq, status, label, stopId] of encVehicles || []) {
      const trip = trips[tripIndex];
      if (!trip) continue;
      vehicles.set(rawTripId(trip), {
        trip: {}, currentStopSequence: seq ?? null,
        stopId: stopId ?? null, currentStatus: status ?? null,
        vehicleLabel: label ?? null,
      });
    }
    rtByOp[op] = {
      tripUpdates, vehicles,
      alerts: (encAlerts || []).map(([header, description]) =>
        ({ header, description })),
      tuOk: !!tuOk, vpOk: !!vpOk, ok: !!tuOk && !!vpOk,
      tuHeaderTs: tuHeaderTs ?? null, vpHeaderTs: vpHeaderTs ?? null,
      alHeaderTs: null,
    };
  }
  const serverTrips = {};
  const predDepsByTrip = {};
  const vehStatusByCode = [null, "STOPPED_AT", "INCOMING_AT", "IN_TRANSIT_TO"];
  for (const entry of payload.obs || []) {
    const [tripIndex, actualsAligned, arrivalsDiff, terminusFlag,
      terminusEtaDelta, vehSeq, vehStatusCode, vehLabel, predList] = entry;
    const trip = trips[tripIndex];
    if (!trip) continue;
    const actuals = {};
    const arrivals = {};
    (actualsAligned || []).forEach((delay, i) => {
      if (delay === null || delay === undefined) return;
      const e = trip.seq[i];
      if (!e) return;
      const unix = dayStart + e[2] + delay;
      actuals[String(e[1])] = unix;
      // 到着差分が無い停留所は到着実績＝発車実績として補う
      // （記録側が同値の到着実績を省略しているため）
      arrivals[String(e[1])] = unix;
    });
    (arrivalsDiff || []).forEach((delay, i) => {
      if (delay === null || delay === undefined) return;
      const e = trip.seq[i];
      if (!e) return;
      arrivals[String(e[1])] = dayStart + arrivalSecAt(trip, e) + delay;
    });
    serverTrips[trip.id] = {
      actuals, arrivals,
      terminus: terminusFlag > 0,
      terminusInferred: terminusFlag === 2,
      terminusEta: terminusEtaDelta === null || terminusEtaDelta === undefined
        ? null : t + terminusEtaDelta,
      vehSeq: vehSeq ?? null,
      vehStatus: vehStatusByCode[vehStatusCode] || null,
      vehLabel: vehLabel ?? null,
    };
    if (predList && predList.length) {
      const m = {};
      for (const [seq, delta] of predList) m[String(seq)] = t + delta;
      predDepsByTrip[trip.id] = m;
    }
  }
  const vehHistory = {};
  for (const [label, h] of Object.entries(payload.vehHistory || {})) {
    vehHistory[label] = { trip: h[0], at: h[1] };
  }
  return {
    rtByOp,
    serverActuals: { serviceDate: payload.serviceDate, trips: serverTrips },
    predDepsByTrip,
    vehHistory,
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
function nextMinuteBoundary(unix) {
  return (Math.floor(unix / 60) + 1) * 60;
}
function hasRealtimeEvidence(dep) {
  return dep.realtime || dep.delayMinutes !== null && dep.delayMinutes !== undefined ||
    dep.measured !== null && dep.measured !== undefined ||
    dep.actualUnix !== null && dep.actualUnix !== undefined ||
    !!dep.vehicleLabel || !!dep.position || !!dep.progress;
}
function departureBasisUnix(dep) {
  if (dep.realtime || dep.delayMinutes !== null && dep.delayMinutes !== undefined) {
    return dep.predictedUnix;
  }
  return dep.lastPredictedUnix !== null && dep.lastPredictedUnix !== undefined
    ? dep.lastPredictedUnix : dep.schedUnix;
}
// 全表面共通の発車済み判定（スペース版 isDepartedAt 相当）。
function isDepartedAt(dep, nowUnix) {
  if (dep.reference) return dep.schedUnix < nowUnix;
  if (dep.cancelled || dep.skipped) return dep.predictedUnix < nowUnix;
  // 発車実績の記録・乗車停留所より先の進捗があれば、予測時刻が
  // 未来でも発車済み（最も進んだ位置で統一判定する）
  if ((dep.actualUnix !== null && dep.actualUnix !== undefined) || dep.progress) {
    return true;
  }
  if (dep.originStop) {
    if (dep.departureConfirmed) return true;
    return nextMinuteBoundary(departureBasisUnix(dep)) <= nowUnix;
  }
  if (!hasRealtimeEvidence(dep) && nowUnix >= dep.originUnix) {
    // 位置不明・運行前猶予中: 表示分の次の分（猶予中は始発+2分）で発車済み
    const boundary = Math.max(
      nextMinuteBoundary(dep.lastPredictedUnix ?? dep.schedUnix),
      dep.originUnix + UNKNOWN_GRACE_SEC);
    return boundary <= nowUnix;
  }
  return dep.predictedUnix < nowUnix;
}
// まもなく発車（soon）/ 発車済かも（maybe）の強調判定。分単位・秒無視。
function emphasisState(dep, nowUnix) {
  if (dep.arrivalOnly) return null; // 到着便は乗車できないので強調しない
  if (dep.cancelled || dep.skipped) return null;
  if (dep.progress || dep.departureConfirmed) return null;
  if (dep.actualUnix !== null && dep.actualUnix !== undefined) return null;
  const basis = departureBasisUnix(dep);
  const diff = Math.floor(basis / 60) - Math.floor(nowUnix / 60);
  if (diff === 1) return "soon";
  if (diff === 0) return "maybe";
  return null;
}

function approachPositionFor(prevTrip, vehicle) {
  if (!vehicle || vehicle.index === null || vehicle.index === undefined) return null;
  const lastIdx = prevTrip.seq.length - 1;
  if (!isStationParent(prevTrip.seq[lastIdx][0])) return null;
  const vi = vehicle.index;
  if (vi < 0 || vi > lastIdx) return null;
  if (vehicle.status === "STOPPED_AT") {
    const before = lastIdx - vi;
    if (before > 0) return "前の周回 " + Math.min(before, 199) + "停前に停車中";
    if (before === 0) return "前の周回が到着";
    return null;
  }
  if (vi === 0) return null;
  const ago = lastIdx - (vi - 1);
  if (ago >= 1) return "前の周回 " + Math.min(ago, 199) + "停前を発車";
  return null;
}
function prevArrivalPredictedUnix(prevTrip, rt, dayStart) {
  const lastEntry = prevTrip.seq[prevTrip.seq.length - 1];
  const arrSec = arrivalSecAt(prevTrip, lastEntry);
  const updA = updFor(rt, rawTripId(prevTrip), lastEntry[1], dayStart + lastEntry[2]);
  if (!updA || !updA.hasStu || updA.tripCancelled) return null;
  if (updA.arrTime !== null && updA.arrTime !== undefined) return updA.arrTime;
  if (updA.arrDelay !== null && updA.arrDelay !== undefined) return dayStart + arrSec + updA.arrDelay;
  if (updA.depTime !== null && updA.depTime !== undefined) return updA.depTime;
  if (updA.depDelay !== null && updA.depDelay !== undefined) return dayStart + lastEntry[2] + updA.depDelay;
  return null;
}
// 前周回からの継承: 車両番号・実測遅れ・発車予測。
// 発車予測は max(定刻, 前周回到着予測)。折り返し余裕が遅れを吸収するので
// 「定刻+全遅れ」にも「到着予測+定刻折り返し」にもしない。
function inheritFromPrev(dep, prevTrip, rt, dayStart, nowUnix, prevVehicle) {
  if (!dep.vehicleLabel && prevVehicle && prevVehicle.label) dep.vehicleLabel = prevVehicle.label;
  if (dep.measured === null && !dep.cancelled) {
    const cap = prevVehicle && prevVehicle.index !== null && prevVehicle.index !== undefined
      ? prevVehicle.index : prevTrip.seq.length - 1;
    dep.measured = measuredDelayMinutes(prevTrip, rt, rawTripId(prevTrip), dayStart, nowUnix, cap);
  }
  if (!dep.ownRealtime && dep.delayMinutes === null && !dep.cancelled && !dep.skipped) {
    const predArrUnix = prevArrivalPredictedUnix(prevTrip, rt, dayStart);
    if (predArrUnix !== null) {
      dep.predictedUnix = Math.max(dep.schedUnix, predArrUnix);
      dep.delayMinutes = displayedDiffMin(dep.predictedUnix, dep.schedUnix, dayStart);
      dep.realtime = true;
      dep.inheritedPrediction = true;
    }
  }
}

/**
 * ボード構築: 全発車エントリの合体＋環状線連続運行。
 * 連続運行は前処理で事前計算した時刻表ペア（data.loopPairs / loopTerminates）を
 * 正とし、別車両がRT観測されたら継承を止める。時刻表で判定できない便は
 * 端末内観測（vehHistory）へフォールバックする。
 * opts: {obs, departures, arrivals, skipAccumulate}
 * departures / arrivals は事前構築した発車・到着エントリ（任意停留所の
 * シャード由来）。省略時は data.trips から対象停留所分を生成する。
 * skipAccumulate は任意停留所用: 全便分の実績を端末観測へ蓄積しない
 * （RT離脱後の実績保持は2ターミナル便のみ、という既知の仕様のまま）。
 */
function buildBoard(data, parent, rtByOp, nowUnix, vehHistory, opts) {
  const options = opts || {};
  const obs = options.obs || null;
  const dayStart = dayStartUnix(data.serviceDate);
  const obsChanged = obs && !options.skipAccumulate
    ? accumulateObservations(data, obs, rtByOp || {}, dayStart, nowUnix) : false;
  const ctx = { data, rtByOp: rtByOp || {}, dayStart, nowUnix, obs };
  const tripById = new Map(data.trips.map((t) => [t.id, t]));
  const deps = (options.departures || buildDepartures(data, parent))
    .map((d) => enrichDeparture(d, ctx));
  const arrivals = (options.arrivals || [])
    .map((d) => enrichArrival(d, ctx))
    .sort((a, b) => a.schedUnix - b.schedUnix);
  for (const d of deps) {
    d.ownRealtime = d.realtime;
    d.inheritedPrediction = false;
  }
  const newHistory = { ...(vehHistory || {}) };

  if (parent === "100339") {
    const rt = rtOf(ctx.rtByOp, "toshibus");
    const loopPairs = data.loopPairs || {};
    const terminates = new Set(data.loopTerminates || []);
    // 時刻表ペア（実在する便だけ）
    const ttNextToPrev = new Map();
    const ttPrevToNext = new Map();
    for (const [nextId, prevId] of Object.entries(loopPairs)) {
      if (tripById.has(nextId) && tripById.has(prevId)) {
        ttNextToPrev.set(nextId, prevId);
        ttPrevToNext.set(prevId, nextId);
      }
    }
    // 現在の車両観測
    const curObs = new Map(); // label -> {rawId, trip, vehicle}
    const vehicleByTripId = new Map();
    {
      for (const [rawId, vp] of rt.vehicles.entries()) {
        if (!vp.vehicleLabel) continue;
        const trip = tripById.get("toshibus:" + rawId);
        if (!trip) continue;
        const vehicle = vehicleFor(rt, rawId, trip);
        curObs.set(vp.vehicleLabel, { rawId, trip, vehicle });
        vehicleByTripId.set(trip.id, vehicle);
      }
    }
    const labelOfTrip = (tripId) => {
      const v = vehicleByTripId.get(tripId);
      return v && v.label ? v.label : null;
    };
    // 観測リンク（前回観測との遷移）。時刻表判定と矛盾するものは破棄。
    const observedLinks = new Map();
    {
      for (const [label, cur] of curObs.entries()) {
        if (!O_LOOP_RAW.has(cur.trip.raw) || !tripStartsAtStation(cur.trip)) continue;
        const hist = (vehHistory || {})[label];
        if (!hist || hist.trip === cur.rawId) continue;
        if (nowUnix - hist.at > 2 * 3600) continue;
        const prevTrip = tripById.get("toshibus:" + hist.trip);
        if (!prevTrip || !O_LOOP_RAW.has(prevTrip.raw)) continue;
        if (!tripEndsAtStation(prevTrip)) continue;
        if (terminates.has(prevTrip.id)) continue;
        if (ttPrevToNext.has(prevTrip.id) && ttPrevToNext.get(prevTrip.id) !== cur.trip.id) continue;
        if (ttNextToPrev.has(cur.trip.id) && ttNextToPrev.get(cur.trip.id) !== prevTrip.id) continue;
        observedLinks.set(cur.trip.id, prevTrip.id);
      }
    }
    // 実効リンク: 時刻表ペア（車両差し替えで上書き停止）＋観測リンク
    const effective = new Map();
    for (const [nextId, prevId] of ttNextToPrev.entries()) {
      const nextLabel = labelOfTrip(nextId);
      const prevLabel = labelOfTrip(prevId);
      if (nextLabel && prevLabel && nextLabel !== prevLabel) continue; // 差し替え
      effective.set(nextId, prevId);
    }
    for (const [nextId, prevId] of observedLinks.entries()) {
      if (!effective.has(nextId)) effective.set(nextId, prevId);
    }
    for (const d of deps) {
      if (d.op !== "toshibus" || !d.isOrigin || !effective.has(d.trip.id)) continue;
      const prevTrip = tripById.get(effective.get(d.trip.id));
      d.continuation = true;
      d.origin = false;
      d.prevTripId = prevTrip.id;
      {
        const prevVehicle = vehicleByTripId.get(prevTrip.id) || null;
        inheritFromPrev(d, prevTrip, rt, dayStart, nowUnix, prevVehicle);
        if (!d.departureConfirmed && !d.progress) {
          if (prevVehicle && prevVehicle.index !== null && prevVehicle.index !== undefined) {
            const pos = approachPositionFor(prevTrip, prevVehicle);
            if (pos) d.position = pos;
          } else if (d.vehicleIndex === 0) {
            d.position = d.vehicleStatus === "STOPPED_AT" ? "停車中" : "接近中";
          }
        }
      }
    }
    // 接近ヒューリスティクス（時刻表で判定できない前便のみ）
    {
      const usedDeps = new Set();
      for (const [label, cur] of curObs.entries()) {
        if (!O_LOOP_RAW.has(cur.trip.raw) || !tripEndsAtStation(cur.trip)) continue;
        const prevTrip = cur.trip;
        if (terminates.has(prevTrip.id)) continue;
        if (ttPrevToNext.has(prevTrip.id)) continue;
        const lastEntry = prevTrip.seq[prevTrip.seq.length - 1];
        const arrUnix = dayStart + arrivalSecAt(prevTrip, lastEntry);
        let best = null;
        for (const d of deps) {
          if (d.op !== "toshibus" || !O_LOOP_RAW.has(d.trip.raw)) continue;
          if (!d.isOrigin || d.continuation || d.approachPrevTripId) continue;
          if (ttNextToPrev.has(d.trip.id)) continue;
          if (usedDeps.has(d)) continue;
          if (d.predictedUnix < nowUnix) continue;
          if (d.schedUnix < arrUnix - 300 || d.schedUnix > arrUnix + 900) continue;
          if (!best || d.predictedUnix < best.predictedUnix ||
              (d.predictedUnix === best.predictedUnix && d.schedUnix < best.schedUnix)) best = d;
        }
        if (!best) continue;
        const pos = approachPositionFor(prevTrip, cur.vehicle);
        if (!pos) continue;
        usedDeps.add(best);
        best.approachPrevTripId = prevTrip.id;
        best.origin = false;
        best.position = pos;
        inheritFromPrev(best, prevTrip, rt, dayStart, nowUnix, cur.vehicle);
      }
      // 履歴の更新（非O便に現れた車両はO記憶を消す）
      for (const label of Object.keys(newHistory)) {
        if (nowUnix - newHistory[label].at > 2 * 3600) delete newHistory[label];
      }
      for (const [label, cur] of curObs.entries()) {
        if (O_LOOP_RAW.has(cur.trip.raw)) newHistory[label] = { trip: cur.rawId, at: nowUnix };
        else delete newHistory[label];
      }
    }
  }
  for (const d of deps) d.departed = isDepartedAt(d, nowUnix);
  return { deps, arrivals, dayStart, vehHistory: newHistory, obs, obsChanged };
}

// --- 遅れ状態・表示モデル ---
function delayLabel(m) {
  if (m === null || m === undefined) return "";
  if (m >= 100) return "大幅遅れ";
  if (m > 0) return m + "分遅れ";
  return "定刻";
}
function delayState(dep, nowUnix) {
  if (dep.reference) return null;
  if (dep.cancelled) return { kind: "cancelled", label: "運休" };
  if (dep.skipped) return { kind: "skipped", label: "通過" };
  if (dep.delayMinutes !== null && dep.delayMinutes !== undefined && dep.delayMinutes > 0) {
    return { kind: "delayed", label: delayLabel(dep.delayMinutes) };
  }
  if (hasRealtimeEvidence(dep)) return { kind: "onTime", label: "定刻" };
  if (nowUnix < dep.originUnix + UNKNOWN_GRACE_SEC) return { kind: "notStarted", label: "運行前" };
  return { kind: "unknown", label: "位置不明" };
}
function delayDisplay(dep, nowUnix, dayStart) {
  const st = delayState(dep, nowUnix);
  if (!st) return null;
  if (st.kind === "cancelled" || st.kind === "skipped") return st;
  // 発車実績が記録されている便は、実測が取れていなくても
  // 表示時刻同士の差（実績−定刻）を遅れ分として出す
  if (dep.actualUnix !== null && dep.actualUnix !== undefined) {
    const actualTime = fmtDayTime(dep.actualUnix, dayStart);
    const actualDelay = predictedDelayMinutes(actualTime, dep.schedTime);
    return {
      kind: "live",
      // 定刻→実績表示と食い違わないよう、遅れ分は表示時刻同士の差
      measured: actualDelay,
      predictedTime: actualTime,
      predictedDelay: actualDelay,
      actual: true,
    };
  }
  const predictedTime = dep.realtime ? fmtDayTime(dep.predictedUnix, dayStart) : null;
  let predictedDelay = null;
  if (predictedTime !== null) {
    const pd = predictedDelayMinutes(predictedTime, dep.schedTime);
    predictedDelay = pd !== null ? pd : dep.delayMinutes;
  }
  if ((dep.measured !== null && dep.measured !== undefined) || predictedTime !== null) {
    // 実測がまだ無い間は乗車停留所自身の遅れ（無ければ定刻）を出す
    const measured = dep.measured !== null && dep.measured !== undefined
      ? dep.measured : predictedDelay;
    return { kind: "live", measured, predictedTime, predictedDelay };
  }
  return st;
}
function departurePredicted(dep, dayStart) {
  if (!dep.realtime) return null;
  const time = fmtDayTime(dep.predictedUnix, dayStart);
  const pd = predictedDelayMinutes(time, dep.schedTime);
  const delay = pd !== null ? pd : dep.delayMinutes;
  if (delay === null || delay === undefined || delay < 0) return null;
  return { time, delay };
}
// 全表面共通の遅れtier: 0以下=定刻(緑), 1-2=素, 3-4=薄黄, 5-9=黄,
// 10-14=明赤, 15+=暗赤
function delayTier(m) {
  if (m >= 15) return "large";
  if (m >= 10) return "mid";
  if (m >= 5) return "small";
  if (m >= 3) return "pale";
  return "minor";
}
function measuredLabel(m) {
  return delayLabel(m);
}
function unknownHoldDeadline(dep) {
  return Math.max(
    dep.originUnix + UNKNOWN_HOLD_ORIGIN_MS / 1000,
    dep.schedUnix + UNKNOWN_HOLD_BOARDING_MS / 1000,
    nextMinuteBoundary(dep.lastPredictedUnix ?? dep.schedUnix));
}
function isHeldUnknown(dep, nowUnix) {
  if (dep.reference || dep.cancelled || dep.skipped) return false;
  const st = delayState(dep, nowUnix);
  if (!st || st.kind !== "unknown") return false;
  return nowUnix <= unknownHoldDeadline(dep);
}
// 行全体の薄字（departedクラス）判定。全表面共通。
// 位置不明便は乗車停留所の定刻を過ぎてから薄字にする（定刻前は通常表示。
// 始発地を過ぎて位置不明になっただけでは暗くしない）。
// 発車済み便は従来どおり薄字（運休・通過を除く）。
function isDimmedDeparture(dep, nowUnix) {
  if (dep.cancelled || dep.skipped) return false;
  if (dep.departed) return true;
  return isHeldUnknown(dep, nowUnix) && nowUnix > dep.schedUnix;
}
function stripPrevLoopPrefix(position) {
  if (position === "前の周回が到着") return "到着";
  return position.replace(/^前の周回\s+/, "");
}
function compactPositionLabel(position) {
  const stripped = stripPrevLoopPrefix(position);
  const m = /^(\d+)[つ停]前(?:を発車|を出発|に停車中)$/.exec(stripped);
  if (m) return Math.min(Number(m[1]), 199) + "停前";
  return stripped;
}
function compactPositionText(dep) {
  if (dep.cancelled || dep.skipped) return null;
  if (dep.progress) return dep.progress;
  if (dep.origin) return "始発";
  if (dep.position) return compactPositionLabel(dep.position);
  return null;
}

// まとめタブ: のりばごとに定刻順で最初の未発車1便＋定刻5分以内の全便。
// 運休・通過もプールに残る。予測では追加・並び替えしない。
function pickSummary(group, nowUnix) {
  const pool = group.filter((d) => !d.departed)
    .sort((a, b) => a.schedUnix - b.schedUnix || a.predictedUnix - b.predictedUnix);
  const picked = pool.filter((d, i) => i === 0 || d.schedUnix <= nowUnix + SUMMARY_SOON_SEC);
  return { picked, upcomingCount: pool.length };
}

// 主な行先チャンクの適格条件
function featuredEligible(dep, nowUnix) {
  if (dep.reference || dep.cancelled || dep.skipped) return false;
  if (dep.departureConfirmed || dep.progress) return false;
  if (dep.actualUnix !== null && dep.actualUnix !== undefined) return false;
  if (dep.predictedUnix >= nowUnix) return true;
  if (dep.originStop) {
    return nextMinuteBoundary(departureBasisUnix(dep)) > nowUnix;
  }
  if (!hasRealtimeEvidence(dep)) {
    if (nowUnix < dep.originUnix + UNKNOWN_GRACE_SEC) return true;
    return nextMinuteBoundary(dep.lastPredictedUnix ?? dep.schedUnix) > nowUnix;
  }
  return false;
}
// チャンク選出: 基本2便（到着予測順）＋発車予測5分以内全件＋追加チェック1件。
function pickFeatured(cands, nowUnix) {
  const eligible = cands.filter((c) => featuredEligible(c.dep, nowUnix));
  const arrEff = (c) => c.arrPredUnix !== null && c.arrPredUnix !== undefined ? c.arrPredUnix : c.arrUnix;
  const byArr = [...eligible].sort((a, b) =>
    arrEff(a) - arrEff(b) || a.dep.predictedUnix - b.dep.predictedUnix ||
    a.dep.schedUnix - b.dep.schedUnix);
  const shown = new Set(byArr.slice(0, 2));
  for (const c of eligible) {
    if (c.dep.predictedUnix <= nowUnix + FEATURED_SOON_MS / 1000) shown.add(c);
  }
  // 追加チェック（1回だけ）: 表示中のどれかより早く到着する未表示便のうち
  // 最も早い到着のグループだけ。表示中に候補の発車予測以降に発車する便が
  // あれば追加しない。
  if (shown.size > 0) {
    const maxShownArr = Math.max(...[...shown].map(arrEff));
    const hidden = eligible.filter((c) => !shown.has(c) && arrEff(c) < maxShownArr);
    if (hidden.length) {
      const earliest = Math.min(...hidden.map(arrEff));
      for (const c of hidden.filter((x) => arrEff(x) === earliest)) {
        const blocked = [...shown].some((s) => s.dep.predictedUnix >= c.dep.predictedUnix);
        if (!blocked) shown.add(c);
      }
    }
  }
  const picked = [...shown].sort((a, b) =>
    arrEff(a) - arrEff(b) || a.dep.predictedUnix - b.dep.predictedUnix ||
    a.dep.schedUnix - b.dep.schedUnix);
  return { picked, upcomingCount: eligible.length };
}

// 複数カラム表示の分割（スペース版最終形）: 高さではなく個数基準で分け、
// 余りは左の列から1つずつ配る（例: 17個→2列9+8、3列6+6+5）。
function splitIntoColumns(items, cols) {
  const n = Math.max(1, Math.min(cols || 1, items.length || 1));
  const base = Math.floor(items.length / n);
  const rest = items.length % n;
  const out = [];
  let i = 0;
  for (let c = 0; c < n; c++) {
    const size = base + (c < rest ? 1 : 0);
    out.push(items.slice(i, i + size));
    i += size;
  }
  return out;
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
        let arrPredUnix = null;
        {
          const au = updFor(rt, rawId, e[1], dayStart + e[2]);
          if (au && au.stopSkipped) break;
          if (au && au.hasStu && !au.tripCancelled) {
            if (au.arrTime !== null && au.arrTime !== undefined) arrPredUnix = au.arrTime;
            else if (au.arrDelay !== null && au.arrDelay !== undefined) arrPredUnix = dayStart + arrSec + au.arrDelay;
            else if (au.depTime !== null && au.depTime !== undefined) arrPredUnix = au.depTime;
            else if (au.depDelay !== null && au.depDelay !== undefined && e[2] !== null) arrPredUnix = dayStart + e[2] + au.depDelay;
          }
        }
        byKey.get(def.key).push({ dep, def, arrSec, arrUnix: dayStart + arrSec, arrPredUnix });
        break;
      }
    }
  }
  const out = [];
  for (const def of defs) {
    const { picked, upcomingCount } = pickFeatured(byKey.get(def.key), nowUnix);
    out.push({ def, picked, upcomingCount });
  }
  return out;
}

// 駅前版: 桜町BT始発 AP-1 特快の乗り換え（10分後以降の最速1便のみ）
function buildTransfers(data, rtByOp, dayStart, nowUnix, opts) {
  const options = opts || {};
  const ctx = { data, rtByOp: rtByOp || {}, dayStart, nowUnix,
    obs: options.obs || null };
  const btDeps = new Map();
  for (const d of buildDepartures(data, "100002")) {
    if (d.trip.raw === "AP-1") {
      btDeps.set(d.trip.id + "|" + d.stopId + "|" + d.seq, enrichDeparture(d, ctx));
    }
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
    dep.ownRealtime = dep.realtime;
    dep.departed = isDepartedAt(dep, nowUnix);
    const arrSec = arrivalSecAt(trip, trip.seq[apIdx]);
    let arrPredUnix = null;
    {
      const rt = rtOf(rtByOp, trip.op);
      const au = updFor(rt, rawTripId(trip), trip.seq[apIdx][1], dayStart + trip.seq[apIdx][2]);
      if (au && au.hasStu && !au.tripCancelled) {
        if (au.arrTime !== null && au.arrTime !== undefined) arrPredUnix = au.arrTime;
        else if (au.arrDelay !== null && au.arrDelay !== undefined) arrPredUnix = dayStart + arrSec + au.arrDelay;
        else if (au.depTime !== null && au.depTime !== undefined) arrPredUnix = au.depTime;
        else if (au.depDelay !== null && au.depDelay !== undefined) arrPredUnix = dayStart + trip.seq[apIdx][2] + au.depDelay;
      }
    }
    entries.push({ dep, arrSec, arrUnix: dayStart + arrSec, arrPredUnix });
  }
  entries.sort((a, b) => a.dep.schedUnix - b.dep.schedUnix);
  const remaining = entries.filter((e) => !e.dep.departed && !e.dep.cancelled && !e.dep.skipped);
  const candidates = remaining
    .filter((e) => e.dep.predictedUnix >= nowUnix + TRANSFER_MIN_LEAD_SEC)
    .sort((a, b) => a.dep.predictedUnix - b.dep.predictedUnix || a.dep.schedUnix - b.dep.schedUnix);
  return {
    picked: candidates.slice(0, 1),
    upcomingCount: remaining.length,
    exists: entries.length > 0,
  };
}

// --- 路線図詳細 ---
function haversineMeters(lat1, lon1, lat2, lon2) {
  const p = Math.PI / 180;
  const dLat = (lat2 - lat1) * p;
  const dLon = (lon2 - lon1) * p;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}
function detailStopRows(trip, rt, dayStart, nowUnix, opts) {
  // opts: {boardingIdx, withFares, fareMap, suppressNoDropoff,
  //        dep, inheritedDelayMin, suppressInheritedBeyondOrigin, stopCoords}
  const rawId = rawTripId(trip);
  const vehicle = vehicleFor(rt, rawId, trip);
  const nd = new Set(trip.nd || []);
  const rows = trip.seq.map((e, i) => {
    const isBoarding = i === opts.boardingIdx;
    const dispSec = i === 0 || isBoarding ? e[2] : arrivalSecAt(trip, e);
    const schedUnix = dayStart + dispSec;
    let predUnix = null;
    let skipped = false;
    let inherited = false;
    let fromServerActual = false;
    {
      const upd = updFor(rt, rawId, e[1], dayStart + e[2]);
      skipped = !!(upd && upd.hasStu && upd.stopSkipped);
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
      if (predUnix === null && opts.inheritedDelayMin !== null &&
          opts.inheritedDelayMin !== undefined &&
          !(opts.suppressInheritedBeyondOrigin && i > 0)) {
        predUnix = schedUnix + opts.inheritedDelayMin * 60;
        inherited = true;
      }
      // 記録済み実績（端末内観測＋サーバー蓄積）がある停留所は、
      // RT予測より実績を正とする。観測できなかった停留所は
      // 定刻のみ（推測しない）。
      if (!skipped && (opts.serverTrip || opts.obsTrip)) {
        const recordedOf = (s) => !s ? undefined
          : (i === 0 || isBoarding)
            ? (s.actuals || {})[String(e[1])]
            : ((s.arrivals || {})[String(e[1])] ?? (s.actuals || {})[String(e[1])]);
        const actual = recordedOf(opts.obsTrip) ?? recordedOf(opts.serverTrip);
        if (actual !== undefined && actual !== null && actual <= nowUnix) {
          predUnix = actual;
          inherited = false;
          fromServerActual = true;
        }
      }
    }
    let passed;
    if (vehicle && vehicle.index !== null && vehicle.index !== undefined) {
      passed = i < vehicle.index;
    } else if (opts.boardingIdx >= 0) {
      if (i < opts.boardingIdx) passed = (predUnix ?? schedUnix) < nowUnix;
      else if (isBoarding) passed = !!(opts.dep && opts.dep.departed);
      else passed = false;
    } else {
      passed = (predUnix ?? schedUnix) < nowUnix;
    }
    if (fromServerActual) passed = true;
    return {
      name: (typeof DATA_STOP_NAMES !== "undefined" ? DATA_STOP_NAMES[e[0]] : "") || e[0],
      stopId: e[0],
      schedSec: dispSec,
      predUnix,
      delayMin: predUnix !== null ? displayedDiffMin(predUnix, schedUnix, dayStart) : null,
      fare: opts.withFares && !isBoarding && opts.fareMap ? (opts.fareMap[e[0]] ?? null) : null,
      isBoarding,
      isTerminus: i === trip.seq.length - 1,
      isCurrent: !!(vehicle && vehicle.index === i),
      passed,
      skipped,
      inherited,
      noDropoff: !opts.suppressNoDropoff && nd.has(e[1]) && i > opts.boardingIdx,
      section: "current",
      vehicleAtStop: !!(vehicle && vehicle.status === "STOPPED_AT"),
      // 現在位置マークの置き場所（下の統一判定で確定する）:
      // currentBetween=true はこの停留所と次の停留所の間の線の途中
      // （走行中）、false はこの停留所の丸（停車中、または判定不能）。
      currentBetween: false,
      currentState: null, // "stopped" | "running" | "unknown" | null
    };
  });
  {
    // 通過済み・現在位置も、車両位置・記録済み実績・終点到着記録の
    // うち最も進んだ位置で統一判定する（車両が実績より遅れていても
    // 実績のある停留所は通過済みにする）。
    const obsLike = { actuals: {}, arrivals: {}, vehIndex: null,
      vehStatus: null, terminus: false };
    for (const s of [opts.serverTrip, opts.obsTrip]) {
      if (!s) continue;
      Object.assign(obsLike.actuals, s.actuals || {});
      Object.assign(obsLike.arrivals, s.arrivals || {});
      if (s.terminus) obsLike.terminus = true;
      if (s.vehIndex !== null && s.vehIndex !== undefined &&
          (obsLike.vehIndex === null || s.vehIndex > obsLike.vehIndex)) {
        obsLike.vehIndex = s.vehIndex;
        obsLike.vehStatus = s.vehStatus || null;
      }
      if (s.vehSeq !== null && s.vehSeq !== undefined) {
        const vi = trip.seq.findIndex((en) => en[1] === s.vehSeq);
        if (vi >= 0 && (obsLike.vehIndex === null || vi > obsLike.vehIndex)) {
          obsLike.vehIndex = vi;
          obsLike.vehStatus = s.vehStatus || null;
        }
      }
    }
    const f = furthestProgress(trip, rt, rawId, dayStart, nowUnix,
      vehicle, obsLike, {});
    if (f) {
      const lastIdx = trip.seq.length - 1;
      rows.forEach((row, i) => {
        if (f.state === "terminus") row.passed = true;
        else if (i < f.index) row.passed = true;
        else if (i === f.index && f.state === "departed" &&
            (f.source === "actual" || f.source === "rtActual")) row.passed = true;
        row.isCurrent = false;
        row.vehicleAtStop = false;
        row.currentBetween = false;
        row.currentState = null;
      });
      if (f.state !== "terminus") {
        // 現在位置マークを、バス停停車中なら停留所の丸に、バス停間
        // 走行中なら停留所間の線の途中に置く（2026-12-24 ユーザー指示）。
        // 判定は公式データのみ、優先順は次のとおり:
        // 1. 車両位置の current_status（STOPPED_AT / IN_TRANSIT_TO /
        //    INCOMING_AT）。ただしこのフィードは4事業者とも
        //    current_status を出していない（2026-12-24 実測）。
        // 2. 車両座標と停留所座標（data.json の stopCoords）の距離。
        //    到着・発車実績は同一時刻で刻印されるため、実績だけでは
        //    停車中（到着済み・発車前）を判定できない。座標が停留所から
        //    CURRENT_STOP_RADIUS_M 以内なら停車中、どの停留所からも
        //    離れていれば停留所間を走行中とする。古い座標は使わない。
        // 3. 到着・発車実績（発車実績があれば走行中、到着実績のみで
        //    発車前なら停車中）。デバッグ再現など座標が無い場合の判定。
        // どれでも判定できなければ推測せず停留所の丸に「現在位置」
        // だけを出す（unknown）。
        const eventUnixAt = (i, kind) => {
          const e = trip.seq[i];
          const upd = updFor(rt, rawId, e[1], dayStart + e[2]);
          if (!upd || !upd.hasStu || upd.tripCancelled || upd.stopSkipped) return null;
          if (kind === "dep") {
            return upd.depTime !== null && upd.depTime !== undefined ? upd.depTime
              : upd.depDelay !== null && upd.depDelay !== undefined
                ? dayStart + e[2] + upd.depDelay : null;
          }
          const arrSec = arrivalSecAt(trip, e);
          return upd.arrTime !== null && upd.arrTime !== undefined ? upd.arrTime
            : upd.arrDelay !== null && upd.arrDelay !== undefined &&
                arrSec !== null && arrSec !== undefined
              ? dayStart + arrSec + upd.arrDelay : null;
        };
        const recordedAt = (i, kind) => {
          const seq = String(trip.seq[i][1]);
          const rec = kind === "dep" ? obsLike.actuals[seq] : obsLike.arrivals[seq];
          if (rec !== null && rec !== undefined && rec <= nowUnix) return rec;
          const ev = eventUnixAt(i, kind);
          return ev !== null && ev <= nowUnix ? ev : null;
        };
        const depActual = recordedAt(f.index, "dep");
        const arrActual = f.index > 0 ? recordedAt(f.index, "arr") : null;
        // 車両座標による判定（鮮度切れ・停留所座標なしは null で実績判定へ）
        const coordVerdict = () => {
          if (!vehicle || vehicle.latitude === null ||
              vehicle.latitude === undefined ||
              vehicle.longitude === null || vehicle.longitude === undefined ||
              vehicle.positionTimestamp === null ||
              vehicle.positionTimestamp === undefined ||
              !opts.stopCoords) return null;
          const age = nowUnix - vehicle.positionTimestamp;
          if (age < -60 || age > CURRENT_POSITION_MAX_AGE_SEC) return null;
          const distAt = (i) => {
            if (i < 0 || i > lastIdx) return null;
            const c = opts.stopCoords[trip.seq[i][0]];
            if (!c) return null;
            return haversineMeters(vehicle.latitude, vehicle.longitude,
              c[0] / 100000, c[1] / 100000);
          };
          const dPrev = distAt(f.index - 1);
          const dCur = distAt(f.index);
          const dNext = distAt(f.index + 1);
          if (dCur === null) return null;
          // 発車実績がある停留所より手前で停車中にはならない
          // （古い座標が手前停留所付近に残っている場合の誤判定防止）
          const cands = [[f.index - 1, dPrev], [f.index, dCur],
            [f.index + 1, dNext]].filter(([i, d]) =>
              d !== null && !(depActual !== null && i < f.index));
          const nearest = cands.reduce((a, b) => (b[1] < a[1] ? b : a));
          if (nearest[1] <= CURRENT_STOP_RADIUS_M) {
            return { mode: "stopped", anchor: nearest[0] };
          }
          if (depActual !== null) {
            return f.index < lastIdx
              ? { mode: "running", anchor: f.index }
              : { mode: "unknown", anchor: lastIdx };
          }
          if (f.index === 0) {
            // 始発前（回送で接近中など）は走行区間を推測しない。
            // 次停留所の方が近ければ既に始発を出たものとして扱う。
            return dNext !== null && dNext < dCur
              ? { mode: "running", anchor: 0 }
              : { mode: "unknown", anchor: 0 };
          }
          if (f.index >= lastIdx) return { mode: "unknown", anchor: lastIdx };
          // どの停留所からも離れている: 手前区間か先区間かは
          // 前後の停留所までの距離の小さい方で分ける
          const ahead = dNext === null || dPrev === null || dNext < dPrev;
          return { mode: "running", anchor: ahead ? f.index : f.index - 1 };
        };
        let mode = "unknown";
        let anchor = f.index;
        const liveStatus = f.source === "vehicle" ? f.status : null;
        const coord = coordVerdict();
        if (liveStatus === "STOPPED_AT") {
          mode = "stopped";
        } else if (liveStatus === "INCOMING_AT" && f.index > 0 &&
            depActual === null && arrActual === null) {
          // 次停留所へ接近中: 手前停留所と当停留所の間を走行中
          mode = "running";
          anchor = f.index - 1;
        } else if (liveStatus === "IN_TRANSIT_TO" &&
            depActual === null && arrActual === null) {
          mode = "running";
        } else if (coord) {
          mode = coord.mode;
          anchor = coord.anchor;
        } else if (depActual !== null ||
            f.source === "actual" || f.source === "rtActual") {
          mode = "running";
        } else if (arrActual !== null || f.state === "stopped") {
          mode = "stopped";
        } else if (liveStatus === "INCOMING_AT" && f.index > 0) {
          mode = "running";
          anchor = f.index - 1;
        } else if (liveStatus === "IN_TRANSIT_TO") {
          mode = "running";
        }
        // 終点の先の線は無いので、終点アンカーの走行中は丸表示に戻す
        if (mode === "running" && anchor >= lastIdx) {
          mode = "unknown";
          anchor = lastIdx;
        }
        if (rows[anchor]) {
          rows[anchor].isCurrent = true;
          rows[anchor].vehicleAtStop = mode === "stopped";
          rows[anchor].currentBetween = mode === "running";
          rows[anchor].currentState = mode;
          if (mode === "running") rows[anchor].passed = true;
          else rows[anchor].passed = false;
        }
      }
    }
    if (opts.dep && opts.dep.departed && opts.boardingIdx >= 0 &&
        rows[opts.boardingIdx]) {
      rows[opts.boardingIdx].passed = true;
    }
  }
  return rows;
}

let DATA_STOP_NAMES = {};

function buildDetail(data, dep, rtByOp, dayStart, nowUnix, opts) {
  const options = opts || {};
  DATA_STOP_NAMES = data.stopNames || {};
  const trip = dep.trip;
  const rt = rtOf(rtByOp, trip.op);
  const base = {
    found: true, reference: !!trip.ref, route: dep.route, tokkai: dep.tokkai,
    headsign: dep.dest, op: dep.op,
    opName: ((data.operators || {})[dep.op] || {}).name || dep.op,
    stopName: ((data.stops || {})[parentOf(dep.stopId)] || {}).name || "",
    cancelled: dep.cancelled, realtime: dep.realtime,
    vehicleLabel: dep.vehicleLabel, includesPrevLoop: false,
    hasFares: false, stops: [],
    emphasis: emphasisState(dep, nowUnix),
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
      currentBetween: false,
      currentState: null,
      passStop: !!s.pass,
    }));
    base.hasFares = base.stops.some((s) => s.fare !== null && s.fare !== undefined);
    return base;
  }
  const fareMap = (data.fares || {})[trip.op + ":" + trip.rid + "|" + dep.stopId] || null;
  base.hasFares = !!fareMap && Object.keys(fareMap).length > 0;
  const prevId = dep.prevTripId || dep.approachPrevTripId;
  const prevTrip = prevId && dep.idx === 0
    ? data.trips.find((t) => t.id === prevId) : null;
  const connectPrev = !!(prevTrip && prevTrip.seq.length >= 2 &&
    O_LOOP_RAW.has(prevTrip.raw) && tripEndsAtStation(prevTrip));
  // 継承遅れ: 当便自身の予測が無い停留所だけ埋める。前周回運行中
  // （当便に車両もTripUpdateも無い間）は周回を越えた予測を出さず起点のみ。
  let inheritedDelayMin = null;
  let suppressBeyondOrigin = false;
  if (connectPrev && !dep.ownRealtime) {
    const prevArrPred = prevArrivalPredictedUnix(prevTrip, rt, dayStart);
    if (prevArrPred !== null) {
      const prevArrSched = dayStart + arrivalSecAt(prevTrip, prevTrip.seq[prevTrip.seq.length - 1]);
      inheritedDelayMin = displayedDiffMin(
        Math.max(dep.schedUnix, prevArrPred), dep.schedUnix, dayStart);
    }
    suppressBeyondOrigin = O_LOOP_RAW.has(trip.raw) &&
      (dep.vehicleIndex === null || dep.vehicleIndex === undefined);
  }
  const serverTrips = options.serverActuals && options.serverActuals.trips
    ? options.serverActuals.trips : null;
  const obsTrips = options.obs && options.obs.trips ? options.obs.trips : null;
  const rows = detailStopRows(trip, rt, dayStart, nowUnix, {
    boardingIdx: dep.idx, withFares: true, fareMap, suppressNoDropoff: false,
    dep, inheritedDelayMin, suppressInheritedBeyondOrigin: suppressBeyondOrigin,
    serverTrip: serverTrips ? serverTrips[trip.id] || null : null,
    obsTrip: obsTrips ? obsTrips[trip.id] || null : null,
    stopCoords: data.stopCoords || null,
  });
  if (connectPrev) {
    const prevRows = detailStopRows(prevTrip, rt, dayStart, nowUnix, {
      boardingIdx: -1, withFares: false, fareMap: null, suppressNoDropoff: true,
      dep: null, inheritedDelayMin: null, suppressInheritedBeyondOrigin: false,
      serverTrip: serverTrips ? serverTrips[prevTrip.id] || null : null,
      obsTrip: obsTrips ? obsTrips[prevTrip.id] || null : null,
      stopCoords: data.stopCoords || null,
    });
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
  base.stops = rows;
  return base;
}

// --- 任意停留所（停留所検索・お気に入り・ポールまとめ） ---
// データは静的ファイルの遅延読み込みのみ:
// stops-index.json（検索）/ trips-all.json（全便）/ stops/<基礎ID>.json
// （停留所シャード）。Durable Objects を読まないため rows_read 影響ゼロ。

// 検索用正規化: 全角半角・大小文字・カタカナ/ひらがな・小書きかな・
// 長音・空白の揺れを吸収する。漢字はそのまま部分一致させる。
function normalizeSearchText(s) {
  const small = { "ぁ": "あ", "ぃ": "い", "ぅ": "う", "ぇ": "え", "ぉ": "お",
    "っ": "つ", "ゃ": "や", "ゅ": "ゆ", "ょ": "よ", "ゎ": "わ" };
  return String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[ぁぃぅぇぉっゃゅょゎ]/g, (c) => small[c] || c)
    .replace(/[\s　・･\-ー]/g, "");
}
// 統合停留所の「異なるバス停名」判定（2026-12-28 ユーザー指示）。
// 括弧書きを除いた名前が統合元同士で一致しない場合だけ、検索画面に
// 統合元のバス停ごとに出す（例: 原水駅前・原水駅北口・
// 原水駅（終点））。括弧書きだけが違う同名統合（楠団地（楡木経由）
// 等）は検索1件のまま、区別はポールごとのタブの括弧内表示で示す。
// 前処理が distinctNames を付けるが、無い旧データでも統合元情報
// （members）があれば同じ判定をする。
function isDistinctNameGroup(stop) {
  if (!stop || !stop.merged) return false;
  if (typeof stop.distinctNames === "boolean") return stop.distinctNames;
  const members = stop.members || [];
  if (members.length < 2) return false;
  const mains = new Set(members.map((m) =>
    splitParenName(m && m.name).main + (splitParenName(m && m.name).rest || "")));
  return mains.size > 1;
}
// 検索候補への展開。異なるバス停名の統合は統合元ごとに候補を作り、
// 当日便数・事業者は統合元分（統合全体の便数を重複表示しない）。
// 検索キーは統合元の名前・読み・別名に加え、統合名・その読みでも
// 全統合元が候補に出るようにする（例: 「原水駅」「菊水IC」で
// それぞれのバス停が出る）。他の統合元の名前はキーにしないので、
// 「原水駅前」で原水駅北口は出ない。
function expandStopCandidates(stop) {
  if (isDistinctNameGroup(stop) && (stop.members || []).length > 1) {
    // 統合名が統合元のどれかと同じ場合は
    // 統合名を全統合元のキーにしない。そのバス停名で検索した時に
    // 他の統合元まで候補に出てしまうため
    const groupNameIsMember = stop.members.some(
      (m) => m && m.name === stop.name);
    return stop.members.map((member) => ({
      id: member.id,
      name: member.name,
      kana: member.kana || "",
      count: member.count || 0,
      ops: member.ops || [],
      groupId: stop.id,
      groupName: stop.name,
      memberId: member.id,
      _searchKeys: [
        normalizeSearchText(member.name),
        normalizeSearchText(member.kana),
        ...(groupNameIsMember ? [] : [
          normalizeSearchText(stop.name),
          normalizeSearchText(stop.kana),
        ]),
        ...((member.aliases) || []).flatMap((a) => [
          normalizeSearchText(a && a.name),
          normalizeSearchText(a && a.kana),
        ]),
      ].filter(Boolean),
    }));
  }
  return [{
    id: stop.id,
    name: stop.name,
    kana: stop.kana || "",
    count: stop.count || 0,
    ops: stop.ops || [],
    groupId: stop.id,
    groupName: stop.name,
    memberId: null,
    // 統合停留所の元の名前・別名（例: 楠団地（楡木経由）、
    // 植木インターチェンジ前）でも検索できる
    _searchKeys: [
      normalizeSearchText(stop.name),
      normalizeSearchText(stop.kana),
      ...(stop.aliases || []).flatMap((a) => [
        normalizeSearchText(a && a.name), normalizeSearchText(a && a.kana),
      ]),
    ].filter(Boolean),
  }];
}
// 停留所検索: 漢字部分一致＋かな読み。前方一致優先、その中では
// 当日便数の多い順。当日便が無い停留所も候補に含める。
// 検索キーの事前計算（索引読み込み時に1回だけ）。入力のたびに
// 全停留所の名前・読み・別名を正規化し直すと、候補表示まで
// 体感で重くなるため、正規化済みキーと並び順をキャッシュする。
// 並び順の当日便数は候補分（異なるバス停名の統合は統合元分）。
function prepareStopSearch(stops) {
  const list = stops || [];
  const candidates = [];
  for (const stop of list) {
    stop._candidates = expandStopCandidates(stop);
    stop._searchKeys = stop._candidates[0]
      ? stop._candidates[0]._searchKeys : [];
    candidates.push(...stop._candidates);
  }
  // 候補の並び（当日便数の多い順、同数は名前順）を先に決めておき、
  // 検索時は前方一致かどうかだけで安定ソートする
  const collator = new Intl.Collator("ja");
  candidates.sort((a, b) => (b.count || 0) - (a.count || 0) ||
    collator.compare(a.name || "", b.name || ""));
  candidates.forEach((candidate, i) => { candidate._searchRank = i; });
  list.sort((a, b) => (b.count || 0) - (a.count || 0) ||
    collator.compare(a.name || "", b.name || ""));
  list.forEach((stop, i) => { stop._searchRank = i; });
  return list;
}
function searchStops(stops, query, limit) {
  const q = normalizeSearchText(query);
  if (!q) return [];
  const hits = [];
  for (const stop of stops || []) {
    const candidates = stop._candidates || expandStopCandidates(stop);
    for (const candidate of candidates) {
      let prefix = false;
      let hit = false;
      for (const key of candidate._searchKeys || []) {
        if (key.startsWith(q)) { prefix = true; hit = true; break; }
        if (key.includes(q)) hit = true;
      }
      if (!hit) continue;
      hits.push({ stop: candidate, tier: prefix ? 0 : 1 });
    }
  }
  hits.sort((a, b) => a.tier - b.tier ||
    (a.stop._searchRank ?? Number.MAX_SAFE_INTEGER) -
      (b.stop._searchRank ?? Number.MAX_SAFE_INTEGER) ||
    (b.stop.count || 0) - (a.stop.count || 0) ||
    String(a.stop.name || "").localeCompare(String(b.stop.name || ""), "ja"));
  const max = limit === null || limit === undefined ? 100 : limit;
  return hits.slice(0, max).map((h) => h.stop);
}
// ポール記号: stop_id の枝番順に A, B, C…（27個目以降は AA, AB…）
function poleSymbol(index) {
  let n = index;
  let s = "";
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}
function poleSuffixNum(pole) {
  const raw = pole && pole.suffix !== null && pole.suffix !== undefined
    ? pole.suffix : platformOf(String((pole && pole.id) || ""));
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}
function sortedPoles(poles) {
  return [...(poles || [])].sort((a, b) => {
    // 統合停留所は前処理が付けた表示順（統合元の基礎ID順・枝番順）
    const ao = a && a.order !== null && a.order !== undefined ? a.order : null;
    const bo = b && b.order !== null && b.order !== undefined ? b.order : null;
    if (ao !== null && bo !== null && ao !== bo) return ao - bo;
    return poleSuffixNum(a) - poleSuffixNum(b) ||
      String(a.id || "").localeCompare(String(b.id || ""));
  });
}
// 選んだバス停（統合元の基礎ID）の乗り場を先頭にする
// （2026-12-28 ユーザー指示）。まとめセクションとのりばごとの
// タブの両方に効かせる。選んだバス停内・他のバス停同士の並びは
// 従来の表示順（sortedPoles）のまま安定に保つ。2文字記号・
// 上り／下り・○のりば・降車専用乗り場の非表示は変えない。
function orderPolesBySelectedBase(poles, selectedBaseId) {
  const sorted = sortedPoles(poles);
  if (!selectedBaseId) return sorted;
  const selected = sorted.filter((p) => p && p.base === selectedBaseId);
  if (!selected.length) return sorted;
  return [...selected,
    ...sorted.filter((p) => !p || p.base !== selectedBaseId)];
}
// 2点間の直線距離（m）。座標が無ければ null。
function haversineM(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return null;
  const r = 6371000;
  const p1 = lat1 * Math.PI / 180;
  const p2 = lat2 * Math.PI / 180;
  const dp = (lat2 - lat1) * Math.PI / 180;
  const dl = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dp / 2) ** 2 +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}
// 併記バス停までの距離: 前処理が付けた中心バス停の乗り場からの
// 道のり（walkM）のうち最も短いもの。表示は「道のり約○m」
// （1m単位に四捨五入。1m未満は「道のり約1m未満」）。walkM が
// 無い旧データではポール同士の最短直線距離で代用する。
// 選んだバス停自体には距離を出さない（呼び出し側で除外する）。
function memberDistanceM(poles, fromBaseId, toBaseId) {
  if (!fromBaseId || !toBaseId || fromBaseId === toBaseId) return null;
  let best = null;
  for (const q of poles || []) {
    if (!q || q.base !== toBaseId) continue;
    if (Number.isFinite(q.walkM) &&
        (best === null || q.walkM < best)) best = q.walkM;
  }
  if (best !== null) return best;
  for (const p of poles || []) {
    if (!p || p.base !== fromBaseId) continue;
    for (const q of poles || []) {
      if (!q || q.base !== toBaseId) continue;
      const d = haversineM(p.lat, p.lon, q.lat, q.lon);
      if (d !== null && (best === null || d < best)) best = d;
    }
  }
  return best;
}
function formatDistanceM(distanceM) {
  if (distanceM === null || distanceM === undefined ||
      !Number.isFinite(distanceM)) return "";
  const rounded = Math.round(distanceM);
  return rounded < 1 ? "道のり約1m未満" : `道のり約${rounded}m`;
}
// 統合元バス停名の表示名。区別（variant）がバス停名に含まれて
// いない場合だけ添える（例: 菊水ＩＣ・高速バス、新八代駅・
// 東口（高速バス）。原水駅前は区別「駅前」が名前内にあるので
// 添えない）。
function memberDisplayName(pole) {
  const name = String((pole && pole.baseName) || "");
  if (!name) return "";
  const variant = String((pole && pole.variant) || "");
  return variant && !name.includes(variant) ? `${name}・${variant}` : name;
}
// 中心乗り場の短い区別（道のり併記用）。上り／下りは「上」「下」、
// 番号付きは「○番」、乗り場再構成は記号・乗り場名、それ以外は
// まとめ記号の2文字目（A・B等）を使う。
function centerPoleShortLabel(pole, symbol) {
  if (!pole) return "";
  if (pole.dir) return [...String(pole.dir)][0];
  if (pole.platform !== null && pole.platform !== undefined &&
      String(pole.platform).trim()) {
    return `${String(pole.platform).trim()}番`;
  }
  if (pole.sym) return String(pole.sym);
  if (pole.label) return String(pole.label);
  const sym = String(symbol || "");
  return sym.length > 1 ? [...sym].slice(1).join("") : sym;
}
// 相手乗り場ごとの道のり表示（2027-01-02 ユーザー指示）。
// 中心側も上り・下りで乗り場位置が離れている場合があるため、
// 前処理が付けた中心乗り場別の道のり（pole.walkFrom）を
// 「上459m・下419m」のように併記する。中心乗り場が1つだけ
// なら従来どおり「道のり約○m」。walkFrom が無い旧データでは
// その乗り場の最短値 walkM で「道のり約○m」にする。
// style="tab" は乗り場別タブ用に「上459/下419m」と短くする。
function poleWalkDistanceText(pole, poles, selectedBaseId, style) {
  if (!pole || !selectedBaseId || !pole.base ||
      pole.base === selectedBaseId) return "";
  const centerPoles = sortedPoles((poles || []).filter(
    (q) => q && q.base === selectedBaseId));
  const symbols = poleSymbolsById(poles || []);
  const entries = Array.isArray(pole.walkFrom) ? pole.walkFrom : [];
  const byCenterId = new Map(entries
    .filter((e) => Array.isArray(e) && Number.isFinite(e[1]))
    .map((e) => [e[0], e[1]]));
  const parts = [];
  for (const centerPole of centerPoles) {
    if (!byCenterId.has(centerPole.id)) continue;
    const label = centerPoleShortLabel(
      centerPole, symbols[centerPole.id]);
    parts.push({ label, m: Math.round(byCenterId.get(centerPole.id)) });
  }
  if (parts.length && centerPoles.length >= 2) {
    if (style === "tab") {
      return parts.map((part, i) =>
        `${part.label}${part.m}${i === parts.length - 1 ? "m" : ""}`)
        .join("/");
    }
    return parts.map((part) => `${part.label}${part.m}m`).join("・");
  }
  if (parts.length) return formatDistanceM(parts[0].m);
  return Number.isFinite(pole.walkM) ? formatDistanceM(pole.walkM) : "";
}
// 併記バス停見出しの測り方注記（中心乗り場が複数ある場合のみ）。
// 例: 「道のり：春日五丁目 上り・下りから」
function memberWalkNoteText(poles, selectedBaseId) {
  const centerPoles = sortedPoles((poles || []).filter(
    (q) => q && q.base === selectedBaseId));
  if (centerPoles.length < 2) return "";
  const hasWalkFrom = (poles || []).some((q) => q &&
    q.base && q.base !== selectedBaseId &&
    Array.isArray(q.walkFrom) && q.walkFrom.length);
  if (!hasWalkFrom) return "";
  const symbols = poleSymbolsById(poles || []);
  const labels = centerPoles.map((pole) => pole.dir
    ? String(pole.dir)
    : centerPoleShortLabel(pole, symbols[pole.id]));
  const centerName = memberDisplayName(centerPoles[0]);
  return `道のり：${centerName} ${labels.join("・")}から`;
}
// 近隣バス停併記時の省略表示（2027-01-02 ユーザー指示）。
// 中心バス停を通る便は周囲のバス停のまとめでは既定で省略し、
// 中心を通らない便を優先表示する。「通る」は便の停車列に
// 中心バス停（統合バス停の全ポール）が含まれるかどうか。
const tripPassedBasesCache = new WeakMap();
function tripPassesBase(dep, baseId) {
  const trip = dep && dep.trip;
  if (!trip || !Array.isArray(trip.seq) || !baseId) return false;
  let bases = tripPassedBasesCache.get(trip);
  if (!bases) {
    bases = new Set(trip.seq.map((e) => parentOf(e && e[0])));
    tripPassedBasesCache.set(trip, bases);
  }
  return bases.has(baseId);
}
// まとめ表示用に、中心を通る便を分ける。omitted は未発車の
// 省略便（注記の「n本省略中」と時系列位置の判定用）。
// expanded 時は全便を pool に戻す（注記タップで解除・再度
// タップで省略）。
function partitionNearbySummary(group, centerBaseId, expanded) {
  const list = group || [];
  if (!centerBaseId) {
    return { pool: list, omitted: [], omittedCount: 0 };
  }
  const passing = list.filter((d) => tripPassesBase(d, centerBaseId));
  const omitted = passing.filter((d) => !d.departed);
  const omittedCount = omitted.length;
  if (expanded || !passing.length) {
    return { pool: list, omitted, omittedCount };
  }
  return {
    pool: list.filter((d) => !tripPassesBase(d, centerBaseId)),
    omitted,
    omittedCount,
  };
}
// 省略注記の時系列位置（2027-01-02 ユーザー指示）。
// まとめ枠で選ばれた通らない便（picked）の並びに対して、
// 省略便が時系列で入る位置へ注記を置く。表示中の便を
// 挟んで離れた省略便は塊ごとに注記を分け、各注記の本数は
// その塊の本数（合計は未発車の省略便数と一致）。最後の
// 表示便より後の省略便は末尾の1注記にまとめる。注記は
// まとめ枠の便数には数えない（枠は通らない便で埋める）。
function nearbySummaryItems(picked, omitted) {
  const byTime = (a, b) =>
    a.schedUnix - b.schedUnix || a.predictedUnix - b.predictedUnix;
  const shown = [...(picked || [])].sort(byTime);
  const hidden = [...(omitted || [])].sort(byTime);
  const items = [];
  let hi = 0;
  for (const dep of shown) {
    let count = 0;
    while (hi < hidden.length && byTime(hidden[hi], dep) < 0) {
      count += 1;
      hi += 1;
    }
    if (count) items.push({ type: "omit", count });
    items.push({ type: "dep", dep });
  }
  if (hi < hidden.length) {
    items.push({ type: "omit", count: hidden.length - hi });
  }
  return items;
}
// GTFS stops.txt の platform_code（前処理が pole.platform へ
// 収録）が設定された乗り場の表記。番号がある乗り場は見出しを
// 「○のりば」に統一し（上部ののりば別タブだけ「○番」
// 2026-12-30 ユーザー指示）、Aポール等の記号は使わない
// （2026-12-27 ユーザー指示。現行GTFSで番号があるのは桜町BT・
// 熊本駅前・水道町・上熊本駅前・水前寺駅通り・阿蘇くまもと空港の
// 6停留所48ポールのみで、統合停留所・上り／下り判定ポールとは
// 重ならない）。
function polePlatformLabel(pole) {
  const platform = pole && pole.platform !== null &&
    pole.platform !== undefined ? String(pole.platform).trim() : "";
  return platform ? `${platform}のりば` : "";
}
// 降車専用の乗り場判定（2026-12-27 ユーザー指示）: その運行日に
// その乗り場へ停まる便が1便以上あり、全て降車専用・終点到着
// （pickup_type=1 または終点。参考行は時刻表の降車のみ・終点）
// で、乗車できる発車便が1便も無い乗り場。当日便が無いだけの
// 乗り場や、発車便が一部でもある乗り場は降車専用にしない。
// 前処理が stops-index／シャードのポールへ arrivalOnly を付け、
// フロントはシャードの当日便からも同じ判定をして補う
// （旧データ・キャッシュでも効くように）。
function arrivalOnlyPoleIds(departures, arrivals) {
  const depPoles = new Set((departures || []).map((d) => d.stopId));
  const out = new Set();
  for (const a of arrivals || []) {
    if (a.stopId && !depPoles.has(a.stopId)) out.add(a.stopId);
  }
  return out;
}
function isArrivalOnlyPole(pole, arrivalOnlyIds) {
  return !!(pole && (pole.arrivalOnly ||
    (arrivalOnlyIds && arrivalOnlyIds.has(pole.id))));
}
// 着便OFFでは降車専用の乗り場をまとめセクション・タブとも
// 出さない。ONでは両方出す。並びは選んだバス停を先頭にする
// （selectedBaseId 指定時。まとめ表示便数のポール数判定は
// 表示する乗り場数で決まるため並び替えでは変わらない）。
function visiblePoles(poles, showArr, arrivalOnlyIds, selectedBaseId) {
  const sorted = orderPolesBySelectedBase(poles, selectedBaseId);
  if (showArr) return sorted;
  return sorted.filter((p) => !isArrivalOnlyPole(p, arrivalOnlyIds));
}
// まとめ／すべての乗場記号。乗り場番号があるポールは番号そのまま
// （すべて左端バッジ用。まとめ見出しは「○のりば」、上部の
// のりば別タブだけ「○番」。2026-12-30 ユーザー指示）、
// 通常停留所は A・B・C…、ポール2つで
// 上り／下りが判定できた停留所は原則1文字の「上」「下」（ポールごとのタブ
// では「上り」「下り」そのまま。判定できない停留所は A・B のまま）。
// 統合停留所は
// 「どのバス停かを示す頭1文字＋その停留所内のポール記号」の2文字
// （例: 楠団地は二A・二B・楡A・麻A、熊日前は旧A・国A、駅統合は
// 前A・北A・南A）。頭1文字は括弧内の一文字目で、括弧書きの無い
// 統合元（重富など）は「－」、手動統合（人吉IC・八代IC・
// 宇土市役所前・新八代駅・駅の8グループ（大津駅は肥後大津駅含む）、
// 両方に停まる路線が無い国立病院・再春医療センター・
// 天草中央総合病院・南熊本・藤崎宮前・阿蘇プラザホテル・菊水IC・
// 武蔵ヶ丘（熊本）の8グループ）は前処理が付けた sym
// （高・乗・入・行・東・西・前・北・南・終・駅・交・肥・構・玄・イ・熊）を使う。
// ポール記号は統合元の基礎IDごとに枝番順で A・B… と振るが、
// 上り／下りが判定できた統合ポールは2文字目が「上」「下」
// （例: 二上・楡下・前上・北下。判定できないポールは A・B）。
// 乗り場番号があるポール（再構成の山鹿・本渡バスセンター、
// 南熊本駅前・南熊本の共通番号等）は頭1文字＋番号（例: 駅1・南5）
// にし、番号が分かるようにする。
// ポールごとのタブは括弧内・区別をそのまま表示する（poleTabLabels）。
function poleSymbolsById(poles) {
  const out = {};
  const merged = (poles || []).some((p) => p && p.variant !== undefined);
  const countByBase = {};
  sortedPoles(poles).forEach((p, i) => {
    if (!merged) {
      // 乗り場番号があるポールは記号も番号そのまま（例: 1）にする。
      // 併記時はどのバス停かを示す頭1文字を落とさず、頭1文字＋
      // 番号にする（下記）。
      out[p.id] = polePlatformLabel(p)
        ? String(p.platform).trim()
        : p && p.sym ? String(p.sym)
        : p && p.dir ? [...String(p.dir)][0] : poleSymbol(i);
      return;
    }
    // 頭1文字は前処理の sym、無ければ区別（variant）、それも
    // 無ければバス停名の頭1文字（例: 水道町は「水」）。乗り場
    // 番号があるポールは頭1文字＋番号（水1・駅1・南5等。
    // ユーザー指示2026-12-31）にするため、頭文字が欠けても
    // 「水A」のような記号にならないようにする。
    const head = p && p.sym ? [...String(p.sym)][0]
      : (String((p && p.variant) || "") ? [...String(p.variant)][0]
        : (String((p && p.baseName) || "")
          ? [...String(p.baseName)][0] : "－"));
    const base = (p && p.base) || parentOf(String((p && p.id) || ""));
    const n = countByBase[base] || 0;
    countByBase[base] = n + 1;
    // 統合停留所も上り／下りが判定できたポールは2文字目を
    // 「上」「下」にする（例: 二上・楡下・前上・北下）。
    // 判定できないポールは従来通り A・B のまま。乗り場番号が
    // あるポールは頭1文字＋番号（例: 駅1・南5）にする。
    out[p.id] = head + (polePlatformLabel(p)
      ? String(p.platform).trim()
      : p && p.dir ? [...String(p.dir)][0] : poleSymbol(n));
  });
  return out;
}
// すべてタブ左端ののりば表示（2027-01-03 ユーザー指示）。
// 周辺バス停は表示領域（40px四方）のまま上段にバス停名（長い
// 名前は略称＋段階縮小）、下段にのりばを出す2段表示にし、
// バス停ごとに色分けする。中心バス停は塗りつぶしもバス停名も
// 無くし、のりば表示のみにする（数字割り付けは大きな数字＋
// 「のりば」、上り／下りは送り仮名付き、それ以外は
// アルファベットのみ。植木ＩＣ高速バス乗り場は「高速」）。
// 左端の色バーは付けない。
const STOP_BADGE_COLOR_COUNT = 8;
const STOP_BADGE_NAME_ALIASES = {
  "桜町バスターミナル": "桜町BT",
  "阿蘇くまもと空港": "くまもと空港",
  "光の森駅南口": "光の森南口",
  "光の森駅北口": "光の森北口",
};
// バッジ上段に入れるバス停名の候補（優先順）。6文字以内に収まる
// 形を先に並べ、併記中の他のバス停と重なる場合は次の候補へ
// 落とす（区別できる最短形）。括弧は外して中身を残す
// （例: 楠団地（楡木経由）→楠団地楡木経、熊日前（旧道）→熊日前旧道）。
function stopBadgeNameCandidates(name) {
  const raw = String(name || "").trim();
  if (!raw) return [""];
  const chars = (s) => [...s];
  const transformed = (STOP_BADGE_NAME_ALIASES[raw] || raw)
    .replace(/バスターミナル/g, "BT")
    .replace(/バスセンター/g, "BC")
    .replace(/駅(南口|北口|東口|西口)/g, "$1")
    .replace(/[（）()・\s]/g, "");
  const out = [];
  const push = (s) => {
    if (s && chars(s).length <= 6 && !out.includes(s)) out.push(s);
  };
  push(transformed);
  const t = chars(transformed);
  if (t.length > 6) {
    // 先頭6文字を第一候補にし、重なった場合は末尾側の区別文字を
    // 取り込む形へ順に落とす
    for (let head = 6; head >= 2; head--) {
      push(t.slice(0, head).join("") +
        t.slice(t.length - (6 - head)).join(""));
    }
    push(t.slice(0, 6).join(""));
  }
  if (!out.length) out.push(t.slice(0, 6).join(""));
  return out;
}
function shortStopBadgeName(name, peerNames) {
  const peers = new Set(peerNames || []);
  const candidates = stopBadgeNameCandidates(name);
  return candidates.find((c) => !peers.has(c)) || candidates[0];
}
// ポールごとのバッジ情報
// { name, poleLabel, centerLabel, colorIndex, center }。
// 色は中心バス停を除く併記バス停へ表示順に割り当てる
// （中心はバス停名を出さず色分け対象外）。selectedBaseId が
// 無い場合は先頭のバス停を中心とみなす。
function poleBadgeInfoById(poles, selectedBaseId, fallbackName) {
  const sorted = sortedPoles(poles || []);
  const bases = [];
  const nameByBase = new Map();
  for (const p of sorted) {
    const base = (p && p.base) || parentOf(String((p && p.id) || ""));
    if (!nameByBase.has(base)) {
      bases.push(base);
      nameByBase.set(base,
        memberDisplayName(p) || String(fallbackName || ""));
    }
  }
  const centerBase = selectedBaseId && nameByBase.has(selectedBaseId)
    ? selectedBaseId : bases[0];
  const badgeNameByBase = new Map();
  const usedNames = new Set();
  // 中心バス停の名前を先に確定し、周辺は重ならない略称を選ぶ
  for (const base of [centerBase,
      ...bases.filter((b) => b !== centerBase)]) {
    if (base === undefined) continue;
    const badgeName = shortStopBadgeName(nameByBase.get(base), usedNames);
    badgeNameByBase.set(base, badgeName);
    usedNames.add(badgeName);
  }
  const colorByBase = new Map();
  let colorIndex = 0;
  for (const base of bases) {
    if (base === centerBase) continue;
    colorByBase.set(base, colorIndex % STOP_BADGE_COLOR_COUNT);
    colorIndex++;
  }
  const out = {};
  const countByBase = {};
  for (const p of sorted) {
    const base = (p && p.base) || parentOf(String((p && p.id) || ""));
    const n = countByBase[base] || 0;
    countByBase[base] = n + 1;
    const platformLabel = polePlatformLabel(p);
    const poleLabel = platformLabel ||
      (p && p.id === "101378_3" ? "高速" : "") ||
      (p && p.dir ? String(p.dir) : "") ||
      (p && p.label ? String(p.label).replace(/[（）()]/g, "") : "") ||
      `${poleSymbol(n)}ポール`;
    // 中心バス停ののりば表示のみ（バス停名なし）。数字割り付け
    // （山鹿・本渡バスセンター、南熊本／南熊本駅前等の再構成
    // 番号含む）は「○のりば」、上り／下りは送り仮名付き、
    // 植木ＩＣ高速バス乗り場は「高速」、それ以外は
    // アルファベットのみ（A・B・C…）にする。
    let centerLabel = platformLabel ||
      (p && (p.dir === "上り" || p.dir === "下り") ? String(p.dir) : "") ||
      (p && p.id === "101378_3" ? "高速" : "") ||
      (p && p.sym === "上" ? "上り" : "") ||
      (p && p.sym === "下" ? "下り" : "") ||
      (p && (p.label === "上り" || p.label === "下り")
        ? String(p.label) : "");
    if (!centerLabel) centerLabel = poleSymbol(n);
    out[p.id] = {
      base,
      name: badgeNameByBase.get(base) || "",
      fullName: nameByBase.get(base) || "",
      poleLabel,
      centerLabel,
      colorIndex: colorByBase.has(base) ? colorByBase.get(base) : null,
      center: base === centerBase,
    };
  }
  return out;
}
// 凡例（色とバス停名の対応）用に、併記バス停を中心→周辺の順で
// 返す。バス停が1つだけなら空（凡例は不要）。
function poleBadgeLegend(poles, selectedBaseId, fallbackName) {
  const info = poleBadgeInfoById(poles, selectedBaseId, fallbackName);
  const seen = new Map();
  for (const p of sortedPoles(poles || [])) {
    const entry = info[p.id];
    if (!entry) continue;
    const key = entry.base || (entry.fullName + "|" + entry.center);
    if (!seen.has(key)) seen.set(key, entry);
  }
  const entries = [...seen.values()];
  if (entries.length < 2) return [];
  return entries.sort((a, b) =>
    (b.center ? 1 : 0) - (a.center ? 1 : 0));
}
// すべてタブで表示するバス停の並び（中心→周辺の併記順）。
// オン／オフ切替と重複排除の順序定義に使う。
function allTabBaseOrder(poles, selectedBaseId) {
  const bases = [];
  for (const pole of poles || []) {
    const base = (pole && pole.base) ||
      parentOf(String((pole && pole.id) || ""));
    if (base && !bases.includes(base)) bases.push(base);
  }
  if (selectedBaseId && bases.includes(selectedBaseId)) {
    return [selectedBaseId, ...bases.filter((b) => b !== selectedBaseId)];
  }
  return bases;
}
// すべてタブの重複排除（2027-01-03 ユーザー指示）。表示オンの
// バス停を複数通る同じ便は1回だけ表示する。表示するバス停は
// 原則中心バス停、中心を通らない便は表示オンのバス停の中で
// 便の停車順で最初に通る方（同順位は併記順で先の方）。
// 選んだバス停で複数回停まる便（環状線が同じバス停を2回通る等）
// はそのバス停分の行をすべて残す。発車便と着便を合わせて判定
// するため、片方で降車専用・もう片方で乗車可の便も1回だけになる。
function dedupeAllTabEntries(deps, arrivals, baseByPoleId,
    centerBase, baseOrder) {
  const orderIndex = new Map((baseOrder || []).map((b, i) => [b, i]));
  const baseOf = (d) => (baseByPoleId && baseByPoleId[d.stopId]) ||
    parentOf(String(d.stopId || ""));
  const groups = new Map();
  for (const d of [...(deps || []), ...(arrivals || [])]) {
    const key = d.trip && d.trip.id !== undefined && d.trip.id !== null
      ? "trip:" + d.trip.id : "dep:" + d.stopId + "|" + d.seq;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  const chosenBaseByKey = new Map();
  for (const [key, entries] of groups) {
    const bases = [...new Set(entries.map(baseOf))];
    let chosen;
    if (centerBase && bases.includes(centerBase)) {
      chosen = centerBase;
    } else {
      const rank = (d) => [
        Number.isFinite(d.idx) ? d.idx
          : Number.isFinite(d.seq) ? d.seq : Number.MAX_SAFE_INTEGER,
        orderIndex.has(baseOf(d)) ? orderIndex.get(baseOf(d))
          : Number.MAX_SAFE_INTEGER,
      ];
      chosen = entries.reduce((best, d) => {
        const r = rank(d);
        const br = rank(best);
        return r[0] < br[0] || (r[0] === br[0] && r[1] < br[1]) ? d : best;
      }, entries[0]);
      chosen = baseOf(chosen);
    }
    chosenBaseByKey.set(key, chosen);
  }
  const keep = (d) => {
    const key = d.trip && d.trip.id !== undefined && d.trip.id !== null
      ? "trip:" + d.trip.id : "dep:" + d.stopId + "|" + d.seq;
    return baseOf(d) === chosenBaseByKey.get(key);
  };
  return {
    deps: (deps || []).filter(keep),
    arrivals: (arrivals || []).filter(keep),
  };
}
// ポールごとのタブ（桜町BT・熊本駅前ののりば別タブと同じ形で、
// ポール1つにつきタブ1つ。スペース版の stopView="pole:<stop_id>" と
// 同じ仕様）のラベル。GTFSで乗り場番号（platform_code）が設定
// されているポールは「1のりば」等（上部タブ表示では「1番」。
// Aポールにはしない。
// 2026-12-27 ユーザー指示）。統合停留所は括弧内・区別をそのまま
// （例: 二里木経由、旧道。括弧書きの無い統合元は「無印」）、
// ポール2つで上り／下りが判定できた停留所は「上り」「下り」
// そのまま（まとめ／すべてでは「上」「下」の1文字）、それ以外の
// 通常停留所は「Aポール」「Bポール」…。同じラベルのポールが
// 複数ある場合（旧道が2ポール等）は方向ラベルで区別し、方向が
// 分からなければまとめ／すべての2文字記号で区別する。
// 異なるバス停名で統合している場合（opts.distinctNames）は、
// 違う名称のバス停が分かるよう統合元のバス停名を出し、選んだ
// バス停（opts.selectedBaseId）以外のバス停には選んだバス停から
// の距離（中心からの道のり「道のり約○m」）も付ける
// （2026-12-28 ユーザー指示。例: 原水駅前を選ぶとタブは
// 原水駅前（上り）・原水駅前（下り）・原水駅北口（約63m）…）。
function poleFullLabel(pole, symbol, opts) {
  const options = opts || {};
  const platformLabel = polePlatformLabel(pole);
  if (pole && pole.variant !== undefined) {
    if (options.distinctNames && pole.baseName) {
      const parts = [];
      if (platformLabel) parts.push(platformLabel);
      else if (pole.label) parts.push(String(pole.label));
      if (pole.dir && !pole.label) parts.push(String(pole.dir));
      const distance = options.distanceText ||
        formatDistanceM(options.distanceM);
      if (distance) parts.push(distance);
      const name = memberDisplayName(pole);
      if (!parts.length) return name;
      // 原水駅（終点）（約63m）のような二重括弧を避ける
      if (name.endsWith("）")) {
        return `${name.slice(0, -1)}・${parts.join("・")}）`;
      }
      return `${name}（${parts.join("・")}）`;
    }
    const variant = String(pole.variant || "無印");
    // 統合停留所のポールごとのタブは括弧内・区別＋上り／下りが
    // 分かる形（例: 二里木経由（上り）、駅前（下り））。
    // 番号付き統合ポールは現行GTFSに無いが、あれば区別に添える
    const base = platformLabel ? `${variant}（${platformLabel}）` : variant;
    return pole.dir ? `${base}（${pole.dir}）` : base;
  }
  if (platformLabel) {
    return pole.dir ? `${platformLabel}（${pole.dir}）` : platformLabel;
  }
  // 乗り場再構成ポール（植木ＩＣの一般／高速バス等）は乗り場名そのまま
  if (pole && pole.label) return String(pole.label);
  if (pole && pole.dir) return String(pole.dir);
  return `${symbol || "A"}ポール`;
}
function poleTabLabels(poles, directionByPoleId, opts) {
  const options = opts || {};
  const sorted = sortedPoles(poles);
  const symbols = poleSymbolsById(sorted);
  const base = {};
  const counts = {};
  sorted.forEach((p, i) => {
    // 道のりは相手乗り場ごと・中心乗り場別（2027-01-02
    // ユーザー指示。例: 熊本駅前（1番・上459/下419m））
    const distanceText = options.distinctNames &&
        options.selectedBaseId && p.base &&
        p.base !== options.selectedBaseId
      ? poleWalkDistanceText(p, sorted, options.selectedBaseId, "tab")
      : "";
    const label = poleFullLabel(p, poleSymbol(i), {
      distinctNames: !!options.distinctNames,
      selectedBaseId: options.selectedBaseId || null,
      distanceText,
    });
    base[p.id] = label;
    counts[label] = (counts[label] || 0) + 1;
  });
  const out = {};
  for (const p of sorted) {
    const label = base[p.id];
    if (counts[label] > 1) {
      const dir = directionByPoleId && directionByPoleId[p.id];
      if (dir) {
        out[p.id] = `${label}（${dir}）`;
      } else {
        // 記号まで同じ場合（駅前（上り）が2ポール等）は枝番も付ける
        const symbol = symbols[p.id] || "";
        const symbolDup = sorted.some((q) => q.id !== p.id &&
          base[q.id] === label && symbols[q.id] === symbol);
        const suffix = String(p.id || "").split("_").pop();
        out[p.id] = symbolDup
          ? `${label}（${symbol}・${suffix}）`
          : `${label}（${symbol}）`;
      }
    } else {
      out[p.id] = label;
    }
  }
  return out;
}
// まとめ表示便数（ポール数別）。予測5分以内の便は枠を超えて全部出す。
function summaryLimitForPoleCount(n) {
  if (n <= 1) return 10;
  if (n === 2) return 5;
  if (n === 3) return 3;
  if (n <= 5) return 2;
  return 1;
}
function pickStopSummary(group, nowUnix, limit) {
  const pool = group.filter((d) => !d.departed)
    .sort((a, b) => a.schedUnix - b.schedUnix || a.predictedUnix - b.predictedUnix);
  const picked = pool.filter((d, i) =>
    i < limit || d.predictedUnix <= nowUnix + SUMMARY_SOON_SEC);
  return { picked, upcomingCount: pool.length };
}
// 方向ラベル（2026-12-30 ユーザー指示で行先2件から変更）:
// 基本は「経由地1つ・最も多い行先1つ方面」。経由地はそのポール
// から出る当日便の経由地表示（dep.via。前処理 compute_via が
// 乗車停留所〜行先間に絞った経由地で、省略形・地区名
// セイラタウン・道路名東バイパス／菊陽バイパス／北バイパス／
// 託麻原本通等を含む）のうち便数が最も多いもの。区間フィルター
// の軸判定と違い、他経路も通る道路名（北バイパス・託麻原本通等）
// も方面表示では候補から外さない（方面表示はそのポールから出る
// 便がどちらへ向かうかを示すもので、経路同士の区別が目的では
// ないため）。
// ただし分岐点が近く、その経由地を通らない路線もある時は
// 「経由地2つ方面」（行先なし）にする。判定（2026-12-10生成
// データのポール分布で調整）: 最多経由地Pを通る便が当日便の
// 80%未満（2割以上がPを通らない）で、Pを通らない便の中で最も
// 多い経由地Qが当日便の15%以上かつPの便数の2割以上あり、
// P・Qとも乗車停留所からその経由地の停留所までの停留所数
// （dep.viaAt。前処理が対応付け位置から出す）の中央値が5停
// 以内（分岐が近い）の場合。PとQが前方一致する表記ゆれ
// （県庁／県庁前等）は同じ場所とみなし分岐にしない。
// 緩和（2026-12-30 ユーザー決定）: Qが当日便の30%以上で拮抗し、
// P・Qとも中央値7停以内なら、分岐後に合流しない場合に限り
// 経由地2つにする。分岐してもまた合流する場合は5停のまま
// （例: 保田窪入口（八反田）託麻原本通50%@1停／子飼50%@7停は
// 水道町で合流するため緩和しない）。合流判定は、Pを通ってQを
// 通らない便とQを通ってPを通らない便のそれぞれ代表停車列
// （最も多い乗車後の停留所列。基礎ID単位）について、共通する
// 先頭部分（分岐前の共通区間）を除いた後に、乗車から15停以内
// の範囲で共通停留所があれば合流とみなす。15停より先で合流
// するものは方面としては別方向とみなし緩和する。
// 経由地が無い場合は最も多い行先だけ、行先が経由地と同一の
// 場合は経由地だけを出す。
// 主要バス停（2026-12-30 ユーザー指示で候補に追加）: 経由地表示に
// 無い停留所も方面表示の候補に入れる。主要バス停は、現在の系統
// 番号が導入された時の一覧表（熊本県「9月11日(水)から案内番号が
// 変わります」2019年、https://www.pref.kumamoto.jp/uploaded/
// attachment/32723.pdf）に書かれているバス停名337件（運行ルート列
// と系統説明欄から抽出。北熊本を含む）。分岐が成立した場合、
// 次点経由地Qの先（中央値でQより下流、乗車から10停以内）にあり、
// Qを通る便とQを通らない便の両方を集約する主要バス停があれば、
// Qの代わりにその主要バス停で示す。条件: 通過便がQの8割以上・
// 当日便の15%以上・当日便の80%未満、Qを通らない便の通過が
// 当日便の10%以上かつその主要バス停通過便の2割以上、最多経由地P
// を通る便の通過が2割以下。例: 白川公園前（下り）は子飼134便に
// 対し三軒町111便@4停だが、三軒町回廊と坪井回廊が合流する
// 北熊本102便@9停（Qを通らない便35便を含む）で示し
// 「子飼・北熊本方面」になる。同じ回廊の先にあるだけの主要
// バス停（味噌天神の競輪場前等）は集約条件を満たさないため
// 置き換えない。
function directionDests(deps) {
  const counts = new Map();
  (deps || []).forEach((d, i) => {
    const dest = typeof d === "string" ? d : d && (d.destOrig || d.dest);
    if (!dest) return;
    const c = counts.get(dest) || { dest, count: 0, first: i };
    c.count += 1;
    counts.set(dest, c);
  });
  const ranked = [...counts.values()]
    .sort((a, b) => b.count - a.count || a.first - b.first);
  return ranked.length ? [ranked[0].dest] : [];
}
// 主要バス停リスト（出典は上の方向ラベル説明を参照）。
const DIRECTION_MAJOR_STOPS = new Set([
  "JA飽田支所前", "ゆめタウン光の森", "アクアドーム", "イオンモール熊本", "グランメッセ", "セイラタウン", "ソニーセミコンダクタ前", "テクノ",
  "トラックターミナル前", "ユウベルホテル", "リバグリーン八幡", "ルネサス入口", "ワンダーシティ前", "万楽寺", "三山荘", "三角",
  "三軒町", "三里木", "上六嘉", "上熊本", "上熊本営業所", "上熊本駅", "下安見", "下群",
  "下近見", "下通筋", "世安", "世安町", "並建", "中の瀬車庫", "中央病院", "中辺田見",
  "久木野", "乙女", "乙畠口", "二里木", "五丁", "五反田", "京塚", "京町",
  "京町本丁", "伊倉バイパス", "伊倉宮の前", "佐土原", "供合", "保田窪入口", "保田窪四ツ角", "健軍四ツ角",
  "健軍神社", "健軍電停", "光の森", "光の森産交", "光の森駅", "光の森駅南口", "免許センター", "八反田",
  "八王寺", "出仲間", "出水ふれあい通り", "出水中学", "動植物園", "動植物園前", "動植物園西口", "北バイパス",
  "北区役所", "北熊本", "北窪", "南区役所", "南原", "南熊本", "南関上町", "南高江",
  "原水駅北口", "合志市役所", "吹田団地", "和泉", "国町駐車場", "国立病院", "国道", "坪井横町",
  "城南", "城彩苑", "城西校", "城西校北", "堀川", "壺井橋", "変電所前", "大倉",
  "大学病院", "大学病院前", "大江", "大江六丁目", "大江四丁目", "大江川鶴", "大江渡鹿", "大津",
  "大津産交", "大津駅前", "大矢野", "大鳥居", "天水支所", "子飼", "子飼橋", "宇土",
  "宇土本町一丁目", "宇土駅", "宇土駅前", "宇土駅東口", "富尾団地", "寺原町", "小天温泉", "小山団地",
  "小山田", "小峯", "小峯営業所", "小島", "小島産交", "小楠記念館入口", "小野泉水", "尚絅校前",
  "尾ノ上小学校", "山室", "山鹿", "山鹿バスセンター", "山鹿大橋口", "岩倉台", "岩戸観音", "峠の茶屋",
  "島崎", "崇城大学", "川口", "川口二丁", "川尻", "川尻市道", "川尻駅前", "市役所",
  "市民病院", "帯山", "帯山中学校", "平成けやき通り", "平成町", "御代志", "御幸木部", "御幸病院",
  "御船", "御船恐竜博物館", "志導寺", "慈恵病院", "戸島", "戸島神社", "戸島駐車場", "打越",
  "新南部", "新地", "新地団地", "新外入口", "新山", "新市街", "新町", "新道",
  "日本ピラー前", "日置", "日赤北口", "日赤病院", "日赤病院北口", "明午橋", "春日校", "春日校前",
  "昭和町", "昭和町（東本町）", "木山", "木山産交", "木留", "本妙寺", "本妙寺電停", "本山営業所",
  "本渡", "本荘", "杉並台", "杉並台団地", "来民バイパス", "来民中町", "東バイパス", "東京エレクトロン前",
  "東区役所", "東木原", "東本町", "東無田", "東熊本第二病院", "東町団地", "東稜高校", "松の本",
  "松島", "松橋", "松橋産交", "松橋駅", "柿原", "柿原公民館", "桜木小入口", "桜木小学校入口",
  "桜木東小学校", "桜町バスターミナル", "梅林", "森都心プラザ", "植木", "植木温泉", "植木駐車場", "楠団地",
  "楡木", "機能病院", "武蔵ヶ丘", "武蔵ヶ丘中央", "武蔵ヶ丘車庫", "武蔵塚駅", "段鶴", "水前寺公園",
  "水前寺駅", "水前寺駅前", "水前寺駅北口", "水前寺鳥居", "水道町", "永江団地", "江津団地", "江田",
  "池の上", "河内", "河内温泉センター", "沼山津", "沼山津（小楠記念館入口）", "泉ヶ丘", "流通団地", "浄行寺",
  "浜町", "浜線バイパス", "海路口", "清水ヶ丘", "済生会病院", "渡鹿", "湧心館高校", "熊商前",
  "熊本城", "熊本大学", "熊本学園大学", "熊本市民病院", "熊本港", "熊本空港", "熊本農業高校", "熊本駅",
  "熊本駅・森都心プラザ", "熊本駅前", "熊高正門", "玉名", "玉名駅", "産業道路", "田原坂ニュータウン", "田崎市場",
  "田崎市場前", "田崎橋", "田迎", "田迎一里木", "甲佐", "画図小学校", "画図橋", "画図道",
  "畠口", "白山町", "白藤", "益城インター", "県会議事堂", "県庁", "県庁西門", "県立体育館",
  "県立体育館前", "県立劇場", "県立大通り", "県立技術短期大学前", "矢部", "砥用", "秋津団地", "秋津小楠記念館前",
  "秋津新町", "立石", "立石公民館前", "竜田口", "竜田口駅", "競輪場", "笛田神社前", "自衛隊前",
  "自衛隊通り", "船島", "花園", "花立", "芳野", "若葉小学校前", "草枕温泉", "荒尾橋",
  "菊池", "菊池プラザ", "菊池温泉", "菊陽バイパス入口", "蓮台寺", "蓮台寺入口", "薬園町", "藤崎宮前駅",
  "西区役所", "西原公園", "西原村", "西熊本駅", "西部車庫", "西里駅", "西高校前", "託麻まちづくりセンター前",
  "託麻南", "託麻原本通り", "警察学校", "谷尾崎", "走潟", "辺場", "辻久保", "迎宝町",
  "通潤山荘", "運輸支局入口", "道の駅すいかの里", "野口", "野越団地", "鉄工団地", "長嶺団地", "長嶺小学校",
  "長溝団地", "須屋駅", "高平", "高平南公園", "高森中央", "高橋中間", "鳥ヶ江", "鹿南中学前",
  "麻生田小",
]);
function isDirectionMajorStop(name) {
  if (!name) return false;
  const norm = String(name).replace(/[（(][^）)]*[）)]/g, "").trim();
  if (DIRECTION_MAJOR_STOPS.has(name) ||
      DIRECTION_MAJOR_STOPS.has(norm)) return true;
  // 一覧表の省略形と実停留所名の「前」の有無だけを吸収する
  // （前方一致全般は八王寺→八王寺公園前等を誤って拾うため使わない）
  for (const m of DIRECTION_MAJOR_STOPS) {
    if (norm === m + "前" || m === norm + "前") return true;
  }
  return false;
}
// 分岐の次点側を集約する主要バス停を探す。rest は最多経由地Pを
// 通らない便、pSide はPを通る便。見つからなければ null。
function directionMajorPoint(list, rest, pSide, p, q, qAt, stopNames) {
  if (!stopNames) return null;
  const counts = new Map();
  const passCount = (deps, point) => deps.filter((d) =>
    d.trip && Array.isArray(d.trip.seq) && Number.isFinite(d.idx) &&
    d.trip.seq.slice(d.idx + 1, d.idx + 11)
      .some((e) => (stopNames[e[0]] || "") === point)).length;
  for (const d of rest) {
    if (!d.trip || !Array.isArray(d.trip.seq) ||
        !Number.isFinite(d.idx)) continue;
    const seen = new Set();
    d.trip.seq.slice(d.idx + 1, d.idx + 11).forEach((e, k) => {
      const name = stopNames[e[0]] || "";
      if (!name || seen.has(name)) return;
      seen.add(name);
      if (!isDirectionMajorStop(name)) return;
      const c = counts.get(name) || { point: name, count: 0, ats: [] };
      c.count += 1;
      c.ats.push(k + 1);
      counts.set(name, c);
    });
  }
  const candidates = [...counts.values()]
    .map((c) => ({ ...c,
      at: [...c.ats].sort((a, b) => a - b)[Math.floor(c.ats.length / 2)] }))
    .sort((a, b) => b.count - a.count || a.at - b.at);
  for (const c of candidates) {
    if (c.count < q.count * 0.8) continue;
    if (c.count < list.length * 0.15) continue;
    if (c.count >= list.length * 0.8) continue;
    if (c.at <= qAt) continue;
    if (c.point.startsWith(p.point) || p.point.startsWith(c.point)) continue;
    if (c.point.startsWith(q.point) || q.point.startsWith(c.point)) continue;
    // Qを通らない便も集約していること（同じ回廊の先だけでは置換しない）
    let inQ = 0, outQ = 0;
    for (const d of rest) {
      if (!d.trip || !Array.isArray(d.trip.seq) ||
          !Number.isFinite(d.idx)) continue;
      if (!d.trip.seq.slice(d.idx + 1, d.idx + 11)
          .some((e) => (stopNames[e[0]] || "") === c.point)) continue;
      if ((Array.isArray(d.via) ? d.via : []).includes(q.point)) inQ++;
      else outQ++;
    }
    if (outQ < list.length * 0.10 || outQ < c.count * 0.2) continue;
    if (passCount(pSide, c.point) > c.count * 0.2) continue;
    return c.point;
  }
  return null;
}
function directionViaPoints(deps, stopNames) {
  const list = (deps || []).filter((d) => d && typeof d === "object");
  if (!list.length) return [];
  const statsOf = (subset) => {
    const counts = new Map();
    subset.forEach((d, i) => {
      const seen = new Set();
      (Array.isArray(d.via) ? d.via : []).forEach((point, k) => {
        if (!point || seen.has(point)) return;
        seen.add(point);
        const c = counts.get(point) ||
          { point, count: 0, first: i, ats: [] };
        c.count += 1;
        const at = Array.isArray(d.viaAt) ? d.viaAt[k] : null;
        if (Number.isFinite(at)) c.ats.push(at);
        counts.set(point, c);
      });
    });
    return [...counts.values()]
      .sort((a, b) => b.count - a.count || a.first - b.first);
  };
  const medianAt = (c) => {
    if (!c || !c.ats.length) return null;
    const sorted = [...c.ats].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  const ranked = statsOf(list);
  if (!ranked.length) return [];
  const p = ranked[0];
  // 分岐が近い場合だけ経由地2つにする
  if (p.count < list.length * 0.8) {
    const rest = list.filter((d) =>
      !(Array.isArray(d.via) && d.via.includes(p.point)));
    const q = statsOf(rest)[0] || null;
    const pAt = medianAt(p);
    const qAt = medianAt(q);
    if (q && q.count >= list.length * 0.15 &&
        q.count >= p.count * 0.2 &&
        pAt !== null && qAt !== null &&
        !q.point.startsWith(p.point) &&
        !p.point.startsWith(q.point)) {
      const near = pAt <= 5 && qAt <= 5;
      // 拮抗（Qが30%以上）で7停以内の場合は、合流しない時だけ緩和
      const relaxed = q.count >= list.length * 0.30 &&
        pAt <= 7 && qAt <= 7 &&
        !directionRoutesRejoin(list, p.point, q.point);
      if (near || relaxed) {
        const pSide = list.filter((d) =>
          (Array.isArray(d.via) ? d.via : []).includes(p.point));
        const major = directionMajorPoint(
          list, rest, pSide, p, q, qAt, stopNames);
        return [p.point, major || q.point];
      }
    }
  }
  return [p.point];
}
// P経由便とQ経由便が分岐後に合流するか。代表停車列（最も多い
// 乗車後の基礎ID列）同士で、共通する先頭部分を除いた後に
// 乗車から15停以内の共通停留所があれば合流とみなす。
// 停車列が取れない場合は合流あり（緩和しない）として扱う。
function directionRoutesRejoin(deps, pPoint, qPoint) {
  const representative = (own, other) => {
    const counts = new Map();
    for (const d of deps) {
      const via = Array.isArray(d.via) ? d.via : [];
      if (!via.includes(own) || via.includes(other)) continue;
      if (!d.trip || !Array.isArray(d.trip.seq) ||
          !Number.isFinite(d.idx)) continue;
      const seq = d.trip.seq.slice(d.idx + 1)
        .map((e) => parentOf(String(e[0])));
      const key = seq.join(",");
      const c = counts.get(key) || { seq, count: 0 };
      c.count += 1;
      counts.set(key, c);
    }
    let best = null;
    for (const c of counts.values()) {
      if (!best || c.count > best.count) best = c;
    }
    return best ? best.seq : null;
  };
  const pSeq = representative(pPoint, qPoint);
  const qSeq = representative(qPoint, pPoint);
  if (!pSeq || !qSeq) return true;
  let i = 0;
  while (i < pSeq.length && i < qSeq.length && pSeq[i] === qSeq[i]) i++;
  const qRest = new Set(qSeq.slice(i, 15));
  return pSeq.slice(i, 15).some((s) => qRest.has(s));
}
function directionLabel(deps, stopNames) {
  const points = directionViaPoints(deps, stopNames);
  if (points.length >= 2) return points.join("・") + "方面";
  const dests = directionDests(deps);
  const parts = [...points];
  if (dests.length && !parts.includes(dests[0])) parts.push(dests[0]);
  return parts.length ? parts.join("・") + "方面" : "";
}
// お気に入り（最大10件・登録順）。11件目は登録せず full を返す。
function toggleFavoriteList(list, id, max) {
  const cur = [...(list || [])];
  const limit = max || 10;
  const i = cur.indexOf(id);
  if (i >= 0) {
    cur.splice(i, 1);
    return { list: cur, added: false, removed: true, full: false };
  }
  if (cur.length >= limit) {
    return { list: cur, added: false, removed: false, full: true };
  }
  cur.push(id);
  return { list: cur, added: true, removed: false, full: false };
}
// 最近見た停留所（最大20件・新しい順・重複は先頭へ移動。
// 2026-12-30 ユーザー指示で5件から20件へ。保存キー
// board-recent-stops は従来どおりで、既存の保存分はそのまま読める）
const RECENT_STOPS_MAX = 20;
function pushRecentList(list, id, max) {
  const limit = max || RECENT_STOPS_MAX;
  return [id, ...(list || []).filter((x) => x !== id)].slice(0, limit);
}
// 停留所名の末尾括弧書きを分ける（発車案内画面では薄く小さく出す。
// 検索候補ではそのまま表示する）。
function splitParenName(name) {
  const s = String(name || "");
  const m = /^(.*?)([（(][^）)]*[）)])(.*)$/.exec(s);
  if (!m || !m[1]) return { main: s, paren: "", rest: "" };
  return { main: m[1], paren: m[2], rest: m[3] || "" };
}
function googleMapsUrl(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return "https://www.google.com/maps/search/?api=1&query=" +
    encodeURIComponent(lat + "," + lon);
}
// 基準位置からその乗り場へのGoogleマップ徒歩経路案内
// （2027-01-03 ユーザー指示。経路案内リンクは乗り場ごと）。
// 基準位置の座標がGoogleへ渡るのはこのリンクをタップした時だけ。
function googleMapsDirectionsUrl(fromLat, fromLon, toLat, toLon) {
  if (![fromLat, fromLon, toLat, toLon].every(Number.isFinite)) return null;
  return "https://www.google.com/maps/dir/?api=1&origin=" +
    encodeURIComponent(fromLat + "," + fromLon) +
    "&destination=" + encodeURIComponent(toLat + "," + toLon) +
    "&travelmode=walking";
}
// 位置基準の最寄りバス停（2027-01-03 ユーザー指示）。
// 道のり計算は外部API依存になるため直線距離基準とし、表示でも
// 「直線距離」と明示する。バス停ごとに、降車専用でない乗り場
// （ポール）のうち基準位置に最も近いものまでの直線距離で
// 並べ替える。降車専用ポールしか無いバス停は候補にしない。
// 基準位置は端末内だけで処理し、外部へ送らない。
function nearestStopsByLocation(stops, lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const out = [];
  for (const stop of stops || []) {
    if (!stop || !stop.id) continue;
    let best = null;
    for (const pole of stop.poles || []) {
      if (!pole || pole.arrivalOnly) continue;
      const d = haversineM(lat, lon, pole.lat, pole.lon);
      if (d !== null && (best === null || d < best)) best = d;
    }
    if (best === null) continue;
    out.push({ id: stop.id, name: stop.name || stop.id,
      count: stop.count || 0, distanceM: best });
  }
  out.sort((a, b) => a.distanceM - b.distanceM ||
    (b.count || 0) - (a.count || 0) ||
    String(a.name).localeCompare(String(b.name), "ja"));
  return out;
}
function formatStraightDistanceM(distanceM) {
  if (!Number.isFinite(distanceM)) return "";
  const rounded = Math.round(distanceM);
  if (rounded < 1000) return `${rounded}m`;
  return `${(distanceM / 1000).toFixed(distanceM < 10000 ? 2 : 1)}km`;
}
// 降車専用・終点到着エントリを data.trips から生成する
// （桜町BT・熊本駅前の着表示用。任意停留所はシャード側で判定済み）。
// 参考行は停車停留所ごとに複製され、降車専用は np=[1]。
function buildArrivals(data, parent) {
  const out = [];
  for (const trip of (data && data.trips) || []) {
    const np = new Set(trip.np || []);
    for (let i = 0; i < trip.seq.length; i++) {
      const e = trip.seq[i];
      if (parentOf(e[0]) !== parent) continue;
      const terminal = !trip.ref && i >= trip.seq.length - 1;
      if (!np.has(e[1]) && !terminal) continue;
      const arrSec = arrivalSecAt(trip, e);
      out.push({
        trip, stopId: e[0], seq: e[1], idx: i,
        platform: platformOf(e[0]),
        depSec: arrSec !== null && arrSec !== undefined ? arrSec : e[2],
        arrSec, isOrigin: false,
        pickup: false, terminal, arrivalOnly: true,
      });
    }
  }
  out.sort((a, b) => a.depSec - b.depSec);
  return out;
}
// 停留所シャードの departures を発車／到着エントリへ展開する。
// shard.departures: [{trip:index, idx, stopId, seq, depSec, arrSec?,
// pickup, terminal}]。降車専用（pickup=false）と終点到着は到着側。
function buildShardDepartures(shard, tripsAll) {
  const departures = [];
  const arrivals = [];
  const trips = (tripsAll && tripsAll.trips) || [];
  for (const e of (shard && shard.departures) || []) {
    const trip = trips[e.trip];
    if (!trip) continue;
    const arrivalOnly = !e.pickup || !!e.terminal;
    const entry = {
      trip, stopId: e.stopId, seq: e.seq, idx: e.idx,
      platform: platformOf(e.stopId || ""),
      depSec: arrivalOnly && e.arrSec !== null && e.arrSec !== undefined
        ? e.arrSec : e.depSec,
      arrSec: e.arrSec !== undefined ? e.arrSec : null,
      isOrigin: e.idx === 0 && !arrivalOnly,
      pickup: !!e.pickup, terminal: !!e.terminal, arrivalOnly,
      via: e.via || null, viaAt: e.viaAt || null,
      badge: e.badge || null,
    };
    (arrivalOnly ? arrivals : departures).push(entry);
  }
  departures.sort((a, b) => a.depSec - b.depSec);
  arrivals.sort((a, b) => a.depSec - b.depSec);
  return { departures, arrivals };
}
// 到着エントリの合体: 発車行と同じ判定（遅れ・位置・位置不明）を
// 流用し、時刻だけ到着定刻／到着予測へ差し替える。
function enrichArrival(dep, ctx) {
  const out = enrichDeparture({ ...dep, isOrigin: false }, ctx);
  out.arrivalOnly = true;
  out.origin = false;
  out.originStop = false;
  out.continuation = false;
  if (out.reference || out.cancelled || out.skipped) {
    out.departed = out.schedUnix < ctx.nowUnix;
    return out;
  }
  const rt = rtOf(ctx.rtByOp, dep.trip.op);
  const upd = updFor(rt, rawTripId(dep.trip), dep.seq, out.schedUnix);
  if (upd && upd.hasStu) {
    const arrUnix = upd.arrTime !== null && upd.arrTime !== undefined
      ? upd.arrTime
      : upd.arrDelay !== null && upd.arrDelay !== undefined
        ? out.schedUnix + upd.arrDelay : null;
    if (arrUnix !== null) {
      out.predictedUnix = arrUnix;
      out.delayMinutes = displayedDiffMin(arrUnix, out.schedUnix, ctx.dayStart);
      out.realtime = true;
    }
  }
  // 到着実績（記録済み）があれば発車実績より優先して実績表示にする
  const obsTrip = ctx.obs && ctx.obs.trips ? ctx.obs.trips[dep.trip.id] : null;
  const arrActual = obsTrip && obsTrip.arrivals
    ? obsTrip.arrivals[String(dep.seq)] : undefined;
  if (arrActual !== undefined && arrActual !== null && arrActual <= ctx.nowUnix) {
    out.actualUnix = arrActual;
  }
  out.departed = (out.actualUnix !== null && out.actualUnix !== undefined) ||
    !!out.progress || out.predictedUnix < ctx.nowUnix;
  return out;
}

// --- 遅延実績ランキング（2026-12-12 スペース版改良の移植） ---
// データは蓄積側（actuals-worker）が GET /api/ranking で配信する:
// {today: RankingDay|null, prev: RankingDay|null}
// RankingDay = {serviceDate, startedAt(unix秒|null), generatedAt(unix秒),
//   totalTrips(数|null), entries:[Entry]}
// Entry = {id, op, route(愛称変換済み表示名), routeRaw(生コード),
//   origin, originTime(運行日開始からの秒), dest, destTime(秒),
//   maxDelayMin(整数、0以下含む), maxStop, maxStopSched(秒),
//   maxKind:"arr"|"dep", running:bool,
//   nextStop, currentDelayMin(運行中便の次停留所と現在の遅れ分。
//     当日分未確定時のみ、他は null),
//   incFrom, incTo, incMin, incOrigin(始発区間か。いずれも先頭区間),
//   incSegments(同点最大の最大増加区間の全て、早い区間順。
//     [{from,to,origin,order,schedSec,schedTime,actualTime,pseudo}]。
//     表示は2ヶ所なら両方、3ヶ所以上なら先頭1ヶ所＋改行して
//     「他全○ヶ所」。2026-12-16 ユーザー指示）、incCount(そのヶ所数),
//   incSchedSec(最大増加区間の定刻所要秒。始発区間は null。
//     旧蓄積分は蓄積側がメタから補完する),
//   office(営業所名。産交バス・熊本都市バスのみ、他は null。
//     運行会社フィルターの営業所絞り込み用),
//   category(便の区分。"intercity"=都市間バス / "airport"=空港
//     リムジンバス / "city"=熊本市内を通る一般路線バス /
//     "noncity"=熊本市を通らない一般路線バス。前処理が愛称・
//     系統グループと停留所座標の熊本市域判定で決める。旧蓄積分は
//     null で区分フィルター対象外),
//   incSchedTime, incActualTime(最大増加区間終点の代表定刻・実績。
//     00:00からの秒、24時以降は86400超。時間帯フィルター用。
//     旧蓄積分は定刻のみ補完済みの場合があり、実績が無い便は
//     実績時刻基準の時間帯フィルター対象外),
//   anomalies:[{from,to,count,time(unix秒),spanSec}]（実績異常区間。
//     複数あり得る）、anomaly は先頭区間（旧形式互換）、
//     terminusInvalid（終点到着実績を無効化したか）、
//     terminusPseudo（終点到着を検知できず、最後に観測した運行中の
//     時刻を終点到着とみなして計算したか。実到着より早い側の値
//     なので遅れを過大評価しない）、maxPseudo / incPseudo
//     （最大遅れ・最大増加がその擬似終点由来か）、
//     shiftCorrected / shiftFromOriginTime / shiftToOriginTime /
//     shiftProvisional / shiftIncUnknown（1便ずれ修正。元データの
//     便紐付け誤りとみなし、実績を次便へ付け替えた便。便IDは実績
//     レコード側のIDを保持し、表示定刻は付け替え先のもの）、
//     earlyPseudoStops / maxEarlyPseudo / incEarlyPseudo
//     （みなし早着。都市間・空港リムジンの降車専用停で、公式
//     フィードの実績が定刻に張り付いていても車両位置が定刻前に
//     停留所より先にあったため、その位置時刻を通過時刻とみなして
//     計算した停留所の seq 一覧と、最大遅れ・最大増加がそれ由来か。
//     位置時刻は実際の通過より後なので早着を過小評価する安全側）}
// RankingDay には shiftCorrectedCount / shiftChainCount /
// shiftProvisionalCount（1便ずれ修正の便数・連鎖数・暫定便数）と
// anomalyExcludedCount（異常区間除外後に残る実績が
// 無くランキング・集計の対象外となった便数。注記カウントのみ）も付く。
// 便タップ詳細は GET /api/ranking/detail?date=YYYY-MM-DD&id=<便ID> で
// 便単位に取得する（2026-12-14 追加）: {detail:{serviceDate,id,op,
// route,routeRaw,origin,originTime,dest,destTime,vehicleLabel,
// finalized,terminusPseudo,earlyPseudoCount,maxSeq,maxDelayMin,
// incMin,incCount,
// incSegments(強調表示する最大増加区間。同点最大の全区間),
// stops:[{seq,name,sched,
// kind:"dep"|"arr",actual,delayMin,anomaly,invalid,pseudo,
// earlyPseudo,rollback,max,
// inc,incStart,incEnd,incOrigin(最大増加区間の始点・終点強調)}]}}。
// 代表実績は最大遅れと同基準（原則発車、降車専用停留所と終点は
// 到着）。未観測停留所は actual/delayMin が null（定刻のみ表示）。
// 車両番号は観測できた便だけ（vehicleLabel、無ければ null）。
// 2026-12-14 途中から記録開始のため完全な各停実績は2026-12-15
// 運行日から。過去日は detail=null（各停実績なしの旨を表示）。
// 応答には feedHealth（フィード鮮度。stale が非空なら異常表示）も付く。
// entries は実績を観測できた全便（定刻便含む）。便別一覧も
// 定刻・早着便（最大遅れ0分以下）を含め全便が表示対象
// （2026-12-16 ユーザー指示。実績が1度も取れなかった便は
// entries に含まれず従来どおり対象外）。集計は観測できた全便が
// 母数。実績異常区間が
// あった便（anomalies あり）は、通常日は異常区間だけを除外し
// 区間の最後の停留所を正常に戻った実績として数えて計算済みの
// 値が入っており（終点周りを除く。2026-12-26 ユーザー訂正で
// 従来仕様へ戻した）、通常どおり順位付け・集計に含める
// （便行に注記を付ける。2026-12-23 のバスロケサーバー不調は
// 同日分だけの特別処理で、区間末まで除外する。過去日の確定分
// は変更前計算のまま）。
// 異常区間が終点直前まで及んだ
// 場合等は終点到着実績も無効化済み（terminusInvalid）。
// 便別一覧の段階表示: 初期50件、「もっと表示」で50件ずつ増やす
// （当日分・前日分とも同じ。スペース版と同方式）
const RANKING_PAGE_SIZE = 50;

// 系統表示名の愛称変換（前処理・蓄積側と同判定）。愛称変換前の
// メタで蓄積された entry（route="産交"・routeRaw=null 等）や
// アーカイブ済みデータでも表示名を直すための保険。
function rankingDisplayRoute(e) {
  const route = e.route || "";
  const code = String(e.routeRaw ?? route).trim();
  const text = `${route} ${e.origin || ""} ${e.dest || ""}`;
  if (code === "AM") return "あまくさ号";
  if (code === "TM") return "たかもり号";
  if (code === "AP-1" || code === "AP-2" || code === "AP-3") return "空港リムジン";
  if (code === "SS") return "しろめぐりん";
  if (code === "産交" && (text.includes("西鉄天神") || text.includes("福岡空港"))) {
    return "ひのくに号";
  }
  if (code === "なんぷう号（各停）") return "なんぷう号";
  if (text.includes("延岡") && (text.includes("高千穂") || text.includes("高森"))) {
    return "たかちほ号";
  }
  if (route.includes("別府") || route.includes("由布院")) return "九州横断バス";
  if ((code === "特急" || route.includes("特急")) && text.includes("大分")) {
    return "やまびこ号";
  }
  return route || code;
}
function rankingValidEntries(day) {
  if (!day || !Array.isArray(day.entries)) return [];
  return day.entries
    .filter((e) => e &&
      Number.isFinite(e.maxDelayMin) && Number.isFinite(e.originTime))
    .map((e) => ({
      ...e,
      route: rankingDisplayRoute(e),
      // 生コードが無い旧 entry は元の route を生コードとして扱う
      // （系統別集計・フィルターの単位を保つ）
      routeRaw: e.routeRaw ?? e.route ?? "",
    }));
}
// 便別一覧: 定刻・早着便含む観測できた全便、最大遅れ降順、
// 同点は始発時刻順（2026-12-16 遅延無しの便も表示対象に変更）
function sortRankingEntries(entries) {
  return [...entries]
    .sort((a, b) => b.maxDelayMin - a.maxDelayMin ||
      a.originTime - b.originTime ||
      String(a.route || "").localeCompare(String(b.route || ""), "ja") ||
      String(a.dest || "").localeCompare(String(b.dest || ""), "ja") ||
      String(a.id || "").localeCompare(String(b.id || "")));
}
function aggregateRanking(entries, keyOf) {
  const groups = new Map();
  for (const e of entries) {
    const key = keyOf(e);
    let g = groups.get(key);
    if (!g) {
      g = { key, op: e.op || "", route: e.route || "",
        count: 0, sumMax: 0, delay5Count: 0, worst: null };
      groups.set(key, g);
    }
    const max = Math.max(0, e.maxDelayMin); // 定刻・早着は0として集計
    g.count += 1;
    g.sumMax += max;
    if (max >= 5) g.delay5Count += 1;
    if (g.worst === null || max > g.worst) g.worst = max;
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      avgMax: g.count ? g.sumMax / g.count : 0,
      delay5Rate: g.count ? g.delay5Count / g.count : 0,
    }))
    .sort((a, b) => b.avgMax - a.avgMax || b.worst - a.worst ||
      b.count - a.count || String(a.key).localeCompare(String(b.key), "ja"));
}
// 系統フィルターの単位は系統別集計と揃える（事業者＋生コード）。
// 表示名は愛称（route）を優先し、生コードと違う場合は併記する。
function rankingRouteKey(e) {
  return (e.op || "") + "|" + (e.routeRaw ?? e.route ?? "");
}
function rankingRouteLabel(e) {
  const raw = e.routeRaw ?? e.route ?? "";
  const label = e.route || raw;
  return label && raw && label !== raw ? `${label}（${raw}）` : label;
}
// 便別一覧（定刻便含む全便）に出る系統の一覧（件数付き、表示名順）。
function rankingRouteOptions(listEntries) {
  const map = new Map();
  for (const e of listEntries) {
    const key = rankingRouteKey(e);
    let o = map.get(key);
    if (!o) {
      o = { key, op: e.op || "", label: rankingRouteLabel(e),
        raw: e.routeRaw ?? e.route ?? "", count: 0 };
      map.set(key, o);
    }
    // 表示名は愛称を優先（生コードのままの便が先に来ても置き換える）
    if (o.label === o.raw && e.route && e.route !== o.raw) {
      o.label = rankingRouteLabel(e);
    }
    o.count += 1;
  }
  return [...map.values()].sort((a, b) =>
    String(a.label).localeCompare(String(b.label), "ja") ||
    String(a.op).localeCompare(String(b.op)));
}
// 最大増加区間の定刻所要時間の表示（秒→「○分」）。
function fmtRankingSchedDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return null;
  const min = sec / 60;
  const text = Number.isInteger(min) ? String(min)
    : String(Math.round(min * 10) / 10);
  return `${text}分`;
}
// 系統フィルター（複数選択可、OR条件。2026-12-16 ユーザー指示）。
// routeKeys は系統キーの配列／Set／Map、または {key} の配列。
// 旧形式の単一キー文字列も受け付ける。
function filterRankingEntries(entries, routeKeys) {
  if (!routeKeys) return entries;
  const keys = new Set();
  const add = (v) => {
    if (typeof v === "string" && v) keys.add(v);
    else if (v && typeof v.key === "string" && v.key) keys.add(v.key);
  };
  if (typeof routeKeys === "string") add(routeKeys);
  else if (routeKeys instanceof Map) for (const v of routeKeys.values()) add(v);
  else if (routeKeys instanceof Set || Array.isArray(routeKeys)) {
    for (const v of routeKeys) add(v);
  } else add(routeKeys);
  if (!keys.size) return entries;
  return entries.filter((e) => keys.has(rankingRouteKey(e)));
}
// 区分フィルター（2026-12-19 ユーザー指示）: 系統フィルターの
// パネル内ワンタッチボタンで、都市間バス／空港リムジンバス／
// 熊本市内を通る一般路線バス／熊本市を通らない一般路線バスを
// 選択できる。区分は便ごとに前処理で判定済み（entry.category）で、
// 同じ系統でも便によって区分が違う場合があるため、系統の
// 一括選択ではなく便単位の独立フィルターとして扱う。複数選択可
// （OR条件）、系統・時間帯・運行中・運行会社とはAND併用。
// 区分未記録の旧蓄積分は蓄積側が区分署名で補完して返すため過去日
// でも使える。署名で引けない便だけ category が無く対象外。
const RANKING_CATEGORIES = [
  { key: "intercity", label: "都市間バス" },
  { key: "airport", label: "空港リムジンバス" },
  { key: "city", label: "熊本市内を通る一般路線バス" },
  { key: "noncity", label: "熊本市を通らない一般路線バス" },
];
function rankingCategoryLabel(key) {
  const c = RANKING_CATEGORIES.find((x) => x.key === key);
  return c ? c.label : key;
}
function filterRankingCategory(entries, categories) {
  if (!categories || !categories.size) return entries;
  return entries.filter((e) => categories.has(e.category));
}
// 区分ごとの便数（定刻便含む全観測便ベース）と区分不明の便数。
function rankingCategoryOptions(entries) {
  const counts = new Map(RANKING_CATEGORIES.map((c) => [c.key, 0]));
  let unknown = 0;
  for (const e of entries || []) {
    if (counts.has(e.category)) counts.set(e.category, counts.get(e.category) + 1);
    else unknown += 1;
  }
  return {
    options: RANKING_CATEGORIES.map((c) => ({ ...c, count: counts.get(c.key) })),
    unknown,
  };
}
// 区間フィルター（2026-12-19 ユーザー要望）: 始点・終点の停留所名を
// 指定し、その順に両方を通る便だけを抽出する。区間実績は蓄積側
// （GET /api/ranking/section）が便ID→指標で返す。区間内の遅れ時間は
// 終点の遅れ分−始点の遅れ分（区間での遅れ増加）、所要時間は
// 終点通過実績−始点通過実績。実績が取れない便（未観測・異常区間・
// 巻き戻り等）は指標が null のまま抽出対象に残し、並び替えでは末尾。
// 並び替えは区間遅れ増加降順（標準）／区間所要時間降順／始点通過時刻昇順。
// 着目点は区間内の遅れ増加と区間内の所要時間で、便全体の最大遅れは
// 補助情報として小さく表示する。
const RANKING_SECTION_SORTS = [
  { key: "delay", label: "区間遅れ増加順" },
  { key: "travel", label: "区間所要時間順" },
  { key: "fromTime", label: "始点通過時刻順" },
];
function rankingSectionMetricOf(metrics, e) {
  if (!metrics || !e) return null;
  if (metrics instanceof Map) return metrics.get(e.id) || null;
  return metrics[e.id] || null;
}
function filterRankingSection(entries, metrics) {
  if (!metrics) return entries;
  return entries.filter((e) => rankingSectionMetricOf(metrics, e));
}
// 経路違いの選択（2026-12-19 ユーザー要望）: 経路は始点→終点間の
// 経由停留所の並びで区別し、蓄積側が経路一覧と便ごとの routeId を
// 返す。初期状態は便数が一番多い経路のみ選択で（2026-12-19
// ユーザー要望。全選択だと経路違いが混ざって区間指標が読みにくい
// ため）、手動で選択を変えたらその選択（外した経路IDの集合）を
// 保持する。区間実績が無い便も経路は停留所並びから決まるため、
// 同じ選択の対象になる。
function filterRankingSectionRoutes(entries, metrics, excludedRouteIds) {
  if (!metrics || !excludedRouteIds || !excludedRouteIds.size) {
    return entries;
  }
  return entries.filter((e) => {
    const m = rankingSectionMetricOf(metrics, e);
    return !m || !excludedRouteIds.has(m.routeId);
  });
}
// 便数が一番多い経路のID。counts は routeId -> {count} の Map
// （表示中ランキングの観測便ベース）で、無ければ経路一覧の count を
// 使う。同数は経路一覧の並び（蓄積側が便数降順）で先のものを採る。
function rankingSectionMostFrequentRouteId(routes, counts) {
  let bestId = null;
  let bestCount = -1;
  for (const r of routes || []) {
    if (!r || !r.id) continue;
    const c = counts && counts.get ? counts.get(r.id) : null;
    const n = c && Number.isFinite(c.count) ? c.count
      : (Number.isFinite(r.count) ? r.count : 0);
    if (n > bestCount) { bestCount = n; bestId = r.id; }
  }
  return bestId;
}
// 実際に除外する経路IDの集合。manualExcluded が null の間は初期状態
// （最多経路のみ選択）で、最多経路以外をすべて除外する。手動選択
// 後はその集合をそのまま使う（全選択は空集合）。
function rankingSectionEffectiveRouteExcluded(routes, counts,
    manualExcluded) {
  if (manualExcluded) return manualExcluded;
  const list = Array.isArray(routes) ? routes : [];
  if (list.length < 2) return new Set();
  const mostId = rankingSectionMostFrequentRouteId(list, counts);
  return new Set(list.filter((r) => r && r.id && r.id !== mostId)
    .map((r) => r.id));
}
// 経路違いの表記（2026-12-19 ユーザー要望）: 差分表示はどうしても
// 煩雑になるため、系統番号の方を目立つ表記にし、バス停表記は
// 経路が一意に定まるバス停だけにする。その経路だけが通る停留所が
// あれば、分岐直後ではなく経路単独区間のうち主要バス停を
// 「○○経由」と書く。重み付けは、その路線名の経由地表示に
// 載っているバス停（区間APIの routes[].viaPoints。前処理が省略
// 表記も含めて実際の停留所へ解決済み）を最重要とし、次に主要度
// （区間APIの stopImportance＝その日にその停留所を通る便数。
// 駅・バスターミナル・空港・大学・病院・県庁・市役所・ICは目印
// として少し重みを付ける）で選ぶ（2026-12-20 ユーザー要望。
// viaPoints・stopImportance が無い旧応答では従来どおり手前の
// 停留所）。経由地表示に載っていて他経路の過半数と区別できる
// 停留所がある場合は、それを軸に選ぶ（単独で一意に定まる小さな
// 停留所や「○○を通らない」より優先する。例: 桜町→武蔵ヶ丘北口
// のC5系は堀川が軸になり、堀川も通る1便の経路とは新地団地を
// 足して区別する）。軸だけで一意に定まらなければ停留所を足す。
// 「○○を通らない」は、通る停留所だけの組み合わせでは一意に
// 定まらない場合（他経路の停留所集合がこの経路を包含する場合等）
// にだけ使う（2026-12-20 ユーザー要望。それしか表現方法が無い
// とき以外は使わない。例: 桜町→小島産交のK3系は「下代入口を
// 通らない」ではなく通る停留所で示す）。途中停車なしの経路は
// その旨を書く
// （経由並びが空の経路は1つしか無いため一意に定まる）。
// 1停では一意に定まらない経路（岩倉台ループの有無のような包含
// 関係の経路等）は、一意に定まるまで停留所を2つ、3つと増やす
// （2026-12-19 ユーザー要望）。増やす停留所は「通る停留所」と
// 「通らない停留所」の組み合わせで、他経路すべてと区別できる
// 最小の組み合わせを選ぶ（区別できる他経路数が同点なら経由地
// 表示に載っている停留所・主要バス停・通る停留所・手前の停留所
// を優先）。停留所の集合自体が
// 他経路と同一（並び・繰り返しだけが
// 違う）場合は停留所の有無では区別できないため、最も他経路と
// 重ならない停留所1つで示し、系統番号と途中停数（選択肢の補足）
// で区別する。その場合も表記が他経路と重ならないよう、便数の
// 多い順に割り当てて重複を避ける。
// 道路名・地区名の経由地表示（2026-12-30 ユーザー整理）: 区間APIの
// routes[].viaWords（前処理メタ vw。言葉リスト埋め込み）の言葉
// そのものを表記候補にし、優先度は道路名・地区名＞停留所名・
// 省略形＞括弧内表記＞主要バス停＞「○○を通らない」とする。
// 地区名セイラタウンはセイラタウン北・南を通る意味で「セイラタウン
// 経由」とし、重富（セイラタウン）等の括弧内短縮には依存しない。
// K5-1はGTFS経由地表示に無いが実際の行先表示が東バイパス経由の
// ため例外的に言葉候補へ入る（前処理）。菊陽バイパスはE3-1単独
// 区間（東ヶ丘団地・石坂・廣街道。菊陽町コミュニティバスと共用）
// を区間内に含む場合だけ候補になる（req）。
// ガード: 他経路の停留所名にその道路名・「（バイパス）」・
// 「○○バイパス入口」等が含まれる場合は他経路もその道路を通ると
// みなし、言葉候補を軸にしない（北バイパス・託麻原本通等）。
// ただし req（単独区間・バイパス区間停留所）を自経路が区間内に
// 含む場合は、その区間を通ることが言葉の根拠になるため、req
// 停留所を含まない他経路についてはガードを外す（菊陽バイパス・
// 東バイパス）。方面表示（directionLabel）ではこのガードは使わず、
// 北バイパス・託麻原本通も経由地候補に残す（目的が違うため）。
// 停留所名の括弧内がカタカナの固有名（ヴィーブル等。バイパス等の
// 一般名詞と、地区名として別扱いのセイラタウンは除く）の場合は、
// 括弧内だけを表記する。短縮表記で他経路の表記と重なる場合は
// 元の停留所名に戻す。
// 戻り値は routes と同じ順の
// {id, text, stop, stops, kind, kinds, unique}。
function rankingSectionRouteStopLabels(routes, stopImportance) {
  const importanceOf = (stop) => {
    const n = stopImportance && Number.isFinite(stopImportance[stop])
      ? stopImportance[stop] : 0;
    const landmark = /駅|バスターミナル|空港|大学|病院|県庁|市役所|IC|ＩＣ/
      .test(stop || "") ? 1.25 : 1;
    return n * landmark;
  };
  const list = Array.isArray(routes) ? routes : [];
  const vias = list.map((r) =>
    (r && Array.isArray(r.via) ? r.via.filter(Boolean) : []));
  const sets = vias.map((via) => new Set(via));
  // 経路ごとに、路線名の経由地表示に載っている停留所の割合
  // （その停留所が経由地表示に載っている便数÷経路の便数）。
  // 経路内に系統が混在する場合は、多くの便で経由地表示に
  // 載っている停留所ほど重い
  const viaPointRatios = list.map((r) => {
    const map = new Map();
    const total = r && Number.isFinite(r.count) && r.count > 0
      ? r.count : 0;
    for (const x of (r && Array.isArray(r.viaPoints) ? r.viaPoints : [])) {
      const label = x && typeof x === "object" ? x.label : x;
      const count = x && typeof x === "object" &&
        Number.isFinite(x.count) ? x.count : total;
      if (label) map.set(label, total ? count / total : 1);
    }
    return map;
  });
  // 経路ごとに、経由地表示の道路名・地区名の言葉と割合
  // （その言葉が載っている便数÷経路の便数）。req は区間内で
  // 必須の停留所名（菊陽バイパスの単独区間・東バイパスの
  // バイパス区間停留所）
  const viaWordsOf = list.map((r) => {
    const total = r && Number.isFinite(r.count) && r.count > 0
      ? r.count : 0;
    const out = [];
    const seen = new Set();
    for (const x of (r && Array.isArray(r.viaWords) ? r.viaWords : [])) {
      const label = Array.isArray(x) ? x[0]
        : x && typeof x === "object" ? x.label : null;
      const kind = Array.isArray(x) ? x[1]
        : x && typeof x === "object" ? x.kind : null;
      const req = Array.isArray(x) ? x[2]
        : x && typeof x === "object" ? x.req : null;
      if (!label || (kind !== "road" && kind !== "area")) continue;
      const reqList = Array.isArray(req) ? req.filter(Boolean) : [];
      const key = [label, kind, reqList.join("\u001f")].join("\u001f");
      if (seen.has(key)) continue;
      seen.add(key);
      const count = x && !Array.isArray(x) &&
        Number.isFinite(x.count) ? x.count : total;
      out.push({ label, kind, req: reqList,
        ratio: total ? count / total : 1 });
    }
    return out;
  });
  const viaWordRatioOf = (ri, label) => {
    let best = 0;
    for (const w of viaWordsOf[ri] || []) {
      if (w.label === label) best = Math.max(best, w.ratio);
    }
    return best;
  };
  // 言葉ガード: 他経路の停留所名にその道路名等が含まれるか。
  // 地区名は括弧内だけの一致（重富（セイラタウン）等）では
  // ガードしない（本体に地区名を含むセイラタウン北・南を通る
  // 場合だけ他経路も地区を通るとみなす）
  const wordGuardedByStop = (word, stop) => {
    if (!stop) return false;
    if (word.kind === "area") {
      const body = stop.replace(/[（(][^）)]*[）)]/g, "");
      return body.includes(word.label);
    }
    if (stop.includes(word.label)) return true;
    if (word.label.endsWith("バイパス") &&
        (stop.includes("（バイパス）") ||
         stop.includes("バイパス入口"))) return true;
    return false;
  };
  // 各停留所を通る経路数と、他経路での平均出現位置
  const passCount = new Map();
  const posSum = new Map();
  vias.forEach((via) => {
    const seen = new Set();
    via.forEach((stop, k) => {
      if (seen.has(stop)) return;
      seen.add(stop);
      passCount.set(stop, (passCount.get(stop) || 0) + 1);
      posSum.set(stop, (posSum.get(stop) || 0) + k);
    });
  });
  const usedTexts = new Set();
  // 括弧内がカタカナの固有名なら括弧内だけを表記する
  // （ヴィーブル等。一般名詞のバイパスと、地区名として言葉候補で
  // 扱うセイラタウンは除く。重富（セイラタウン）を短縮して
  // 「セイラタウン経由」とは書かない）
  const displayStopName = (stop) => {
    const m = /^(.+?)[（(]([^（）()]+)[）)]$/.exec(stop || "");
    if (!m) return stop;
    const inside = m[2].trim();
    if (inside.length >= 3 && /^[ァ-ヶー]+$/.test(inside) &&
        inside !== "バイパス" && inside !== "セイラタウン") {
      return inside;
    }
    return stop;
  };
  const textOf = (chosen, useDisplay = true) => {
    const nameOf = useDisplay ? displayStopName : (stop) => stop;
    const viaStops = [...new Set(chosen
      .filter((c) => c.kind === "via" || c.kind === "word")
      .sort((a, b) => a.pos - b.pos).map((c) => nameOf(c.stop)))];
    const missingStops = [...new Set(
      chosen.filter((c) => c.kind === "missing")
        .sort((a, b) => a.pos - b.pos).map((c) => nameOf(c.stop)))];
    const parts = [];
    if (viaStops.length) parts.push(`${viaStops.join("・")}経由`);
    if (missingStops.length) {
      parts.push(`${missingStops.join("・")}を通らない`);
    }
    return parts.join("／");
  };
  const results = list.map((r, ri) => {
    const via = vias[ri];
    if (!via.length) {
      usedTexts.add("途中停車なし");
      return { id: r && r.id, text: "途中停車なし", stop: null,
        stops: [], kind: "none", kinds: [], unique: true, _chosen: [] };
    }
    if (list.length < 2) {
      // 経路が1つだけでも、道路名・地区名の経由地表示が半数
      // 以上の便に載っていれば言葉を優先する
      const word = (viaWordsOf[ri] || [])
        .filter((w) => w.ratio >= 0.5 &&
          (!w.req.length || w.req.some((stop) => sets[ri].has(stop))))
        .sort((a, b) => b.ratio - a.ratio)[0];
      if (word) {
        const pos = via.findIndex((stop) =>
          wordGuardedByStop(word, stop) ||
          word.req.includes(stop));
        const best = { stop: word.label, pos: pos < 0 ? 0 : pos,
          kind: "word", wordKind: word.kind, viaPoint: word.ratio,
          importance: 0 };
        return { id: r && r.id, text: textOf([best]), stop: best.stop,
          stops: [best.stop], kind: "word", kinds: ["word"],
          unique: true, _chosen: [best] };
      }
      const best = [...new Set(via)]
        .map((stop, pos) => ({ stop, pos, kind: "via",
          viaPoint: viaPointRatios[ri].get(stop) || 0,
          importance: importanceOf(stop) }))
        .sort((a, b) => b.viaPoint - a.viaPoint ||
          b.importance - a.importance || a.pos - b.pos)[0];
      return { id: r && r.id, text: textOf([best]), stop: best.stop,
        stops: [best.stop], kind: "via", kinds: ["via"], unique: true,
        _chosen: [best] };
    }
    // 候補: 道路名・地区名の言葉、通る停留所、通らない停留所。
    // distinguishes は、その候補でこの経路と区別できる他経路の
    // 集合。score は区別できない他経路数（0 ならその1つで
    // 一意に定まる）。
    const candidates = [];
    for (const word of viaWordsOf[ri] || []) {
      // 経路の便の半数未満にしか載っていない言葉は、その経路の
      // 代表にならないため候補にしない（軸条件と同じ割合）
      if (word.ratio < 0.5) continue;
      // req（単独区間・バイパス区間停留所）を区間内に含む
      // 場合だけ言葉候補が有効（菊陽バイパス・東バイパス）
      const reqInSection = word.req.length > 0 &&
        word.req.some((stop) => sets[ri].has(stop));
      if (word.req.length && !reqInSection) continue;
      const distinguishes = new Set();
      let guarded = false;
      sets.forEach((set, oi) => {
        if (oi === ri) return;
        // 他経路の過半数の便にも同じ言葉が載っていれば区別に
        // ならない
        if (viaWordRatioOf(oi, word.label) >= 0.5) return;
        const otherGuarded = [...set].some((stop) =>
          wordGuardedByStop(word, stop));
        if (otherGuarded && !reqInSection) {
          // req を含まない言葉でガードに触れる場合は言葉候補
          // 自体を無効にする（北バイパス・託麻原本通を軸に
          // しない）。req 停留所を含む区間を通る場合は、その
          // 区間を通ること自体が言葉の根拠になるため、他経路の
          // 「菊陽バイパス入口」等や req 停留所の共用（菊陽町
          // コミュニティバス、K5-2の帯山中学前（バイパス）等）
          // があってもガードを外す。同じ言葉が他経路の過半数の
          // 便に載っている場合は上の割合判定で区別にならない
          guarded = true;
          return;
        }
        distinguishes.add(oi);
      });
      if (guarded) continue;
      let pos = via.findIndex((stop) =>
        word.req.includes(stop) || wordGuardedByStop(word, stop));
      if (pos < 0) {
        // 道路名そのものを含む停留所が無い場合は、地名部分
        // （大浦旧道→大浦、上津浦新道→上津浦等）を含む停留所の
        // 位置で並びを決める（手前の区間の言葉を先にする）
        const stem = word.label.replace(
          /(旧道|新道|バイパス|市道|通)$/, "");
        pos = stem && stem !== word.label
          ? via.findIndex((stop) => stop.includes(stem)) : -1;
      }
      if (pos < 0) pos = 0;
      candidates.push({ stop: word.label, kind: "word",
        wordKind: word.kind, pos, distinguishes,
        viaPoint: word.ratio, importance: 0,
        score: (list.length - 1) - distinguishes.size });
    }
    const seen = new Set();
    via.forEach((stop, k) => {
      if (seen.has(stop)) return;
      seen.add(stop);
      const distinguishes = new Set();
      sets.forEach((set, oi) => {
        if (oi !== ri && !set.has(stop)) distinguishes.add(oi);
      });
      candidates.push({ stop, kind: "via", pos: k, distinguishes,
        viaPoint: viaPointRatios[ri].get(stop) || 0,
        importance: importanceOf(stop),
        score: (list.length - 1) - distinguishes.size });
    });
    for (const [stop, count] of passCount) {
      if (sets[ri].has(stop)) continue;
      const distinguishes = new Set();
      sets.forEach((set, oi) => {
        if (oi !== ri && set.has(stop)) distinguishes.add(oi);
      });
      // 通らない停留所は、その停留所を通る他経路で経由地表示に
      // 載っている割合の最大値を重みとする
      let viaPoint = 0;
      sets.forEach((set, oi) => {
        if (oi !== ri && set.has(stop)) {
          viaPoint = Math.max(viaPoint,
            viaPointRatios[oi].get(stop) || 0);
        }
      });
      candidates.push({ stop, kind: "missing",
        pos: (posSum.get(stop) || 0) / count, distinguishes, viaPoint,
        importance: importanceOf(stop),
        score: (list.length - 1) - distinguishes.size });
    }
    for (const c of candidates) c.text = textOf([c]);
    // 優先度（2026-12-30 ユーザー整理）: 道路名・地区名の言葉＞
    // 停留所名・省略形（経由地表示に載っている停留所）＞括弧内
    // 表記＞経由地表示に無い主要バス停＞「○○を通らない」。
    // ただし他経路と区別できることが前提のため、区別できない
    // 他経路数（score）を先に比べ、同点で優先度を使う。
    // 通らない停留所が他経路の経由地表示に載っていることは、
    // 通らない候補同士の同点解消にだけ使う
    const tierOf = (c) => {
      if (c.kind === "word") return 0;
      if (c.kind === "missing") return 4;
      if (displayStopName(c.stop) !== c.stop) return 2;
      return c.viaPoint > 0 ? 1 : 3;
    };
    for (const c of candidates) c.tier = tierOf(c);
    candidates.sort((a, b) => a.score - b.score ||
      a.tier - b.tier ||
      (b.kind === "missing" ? 0 : b.viaPoint) -
        (a.kind === "missing" ? 0 : a.viaPoint) ||
      b.importance - a.importance ||
      (b.kind === "missing" ? b.viaPoint : 0) -
        (a.kind === "missing" ? a.viaPoint : 0) ||
      a.pos - b.pos);
    const others = list.map((_, oi) => oi).filter((oi) => oi !== ri);
    // 停留所集合が同一の他経路があると、有無の組み合わせでは
    // 区別できない（最小組み合わせ探索をしない）
    const indistinguishable = others.some((oi) =>
      sets[oi].size === sets[ri].size &&
      [...sets[ri]].every((stop) => sets[oi].has(stop)));
    let chosen = null;
    if (!indistinguishable) {
      // 最小の組み合わせを厳密に探す（1停→2停→…と増やす）。
      // まだ区別できていない他経路を1つ選び、それと区別できる
      // 候補で分岐する。候補は優先順（score・経由地表示・主要
      // バス停・通る
      // 停留所・手前）
      // に試すため、同点では読みやすい組み合わせが残る。
      let nodes = 0;
      const search = (uncovered, picked, limit, pool) => {
        if (!uncovered.length) return picked;
        if (picked.length >= limit || nodes > 20000) return null;
        nodes += 1;
        const target = uncovered[0];
        for (const c of pool) {
          if (picked.includes(c)) continue;
          if (!c.distinguishes.has(target)) continue;
          const rest = uncovered.filter(
            (oi) => !c.distinguishes.has(oi));
          const found = search(rest, [...picked, c], limit, pool);
          if (found) return found;
          if (nodes > 20000) return null;
        }
        return null;
      };
      // 通る停留所・言葉だけの組み合わせを先に探し、それで一意に
      // 定まる場合は「○○を通らない」を使わない。通る候補
      // だけで区別できない他経路（この経路の停留所集合を包含
      // する経路）がある場合だけ、通らない停留所も候補に入れる
      const viaCandidates = candidates.filter(
        (c) => c.kind === "via" || c.kind === "word");
      const viaFeasible = (targets) => targets.every((oi) =>
        viaCandidates.some((c) => c.distinguishes.has(oi)));
      const searchPools = (targets, picked, maxLimit) => {
        const pools = viaFeasible(targets)
          ? [viaCandidates, candidates] : [candidates];
        for (const pool of pools) {
          for (let limit = Math.max(1, picked.length);
              limit <= maxLimit; limit++) {
            nodes = 0;
            const found = search(targets, picked, limit, pool);
            if (found) return found;
          }
        }
        return null;
      };
      // 軸になる候補: 経由地表示に載っている割合が半数以上で、
      // 他経路の過半数と区別できる候補。道路名・地区名の言葉を
      // 停留所より優先する（2026-12-30 ユーザー整理。ガードに
      // 触れた言葉は候補から外れている）。言葉同士・停留所
      // 同士は経由地表示の割合→主要度→区別できる他経路数→
      // 手前の順で選ぶ。これがある場合は、単独で一意に定まる
      // 小さな停留所や「○○を通らない」より軸を優先し、軸だけ
      // では区別できない他経路が残る場合だけ停留所を足して
      // 一意にする（2026-12-20 ユーザー指摘: C5系は
      // 「武蔵ヶ丘中央を通らない」ではなく「堀川経由」になる
      // はず）。
      const anchor = candidates
        .filter((c) => (c.kind === "via" || c.kind === "word") &&
          c.viaPoint >= 0.5 &&
          c.distinguishes.size * 2 > others.length)
        .sort((a, b) => a.tier - b.tier ||
          b.viaPoint - a.viaPoint ||
          b.importance - a.importance ||
          a.pos - b.pos ||
          b.distinguishes.size - a.distinguishes.size)[0] || null;
      if (anchor) {
        const rest = others.filter(
          (oi) => !anchor.distinguishes.has(oi));
        chosen = searchPools(rest, [anchor], others.length + 1);
      }
      if (!chosen) chosen = searchPools(others, [], others.length);
    }
    if (!chosen) {
      // 区別できない、または探索上限超過: 従来どおり最も他経路と
      // 重ならない停留所1つ（表記重複は避ける）
      const best = candidates.find((c) => !usedTexts.has(c.text)) ||
        candidates[0];
      chosen = [best];
    }
    const text = textOf(chosen);
    usedTexts.add(text);
    const ordered = [...chosen].sort((a, b) => {
      const rank = (c) => c.kind === "missing" ? 1 : 0;
      return rank(a) - rank(b) || a.pos - b.pos;
    });
    return { id: r && r.id, text,
      stop: ordered[0].stop, stops: ordered.map((c) => c.stop),
      kind: ordered[0].kind, kinds: ordered.map((c) => c.kind),
      unique: !indistinguishable &&
        others.every((oi) =>
          chosen.some((c) => c.distinguishes.has(oi))),
      _chosen: chosen };
  });
  // 短縮表記（ヴィーブル等）で他経路の表記と重なった場合は、
  // 元の停留所名の表記に戻して区別する
  const textCounts = new Map();
  for (const d of results) {
    textCounts.set(d.text, (textCounts.get(d.text) || 0) + 1);
  }
  for (const d of results) {
    if (textCounts.get(d.text) > 1 && d._chosen.length) {
      const fullText = textOf(d._chosen, false);
      if (fullText !== d.text) d.text = fullText;
    }
    delete d._chosen;
  }
  return results;
}
// 経路に含まれる種別バッジ（空港リムジンの特快、ひのくに号の
// SNS／植木IC経由／各停）の表示文字列。区間APIの routes[].badges
// （{label, count} の配列）を便数の多い順に並べる。経路内に
// 種別の違う便が混在する場合は複数出す。
function rankingSectionRouteBadgesText(route) {
  const badges = (route && Array.isArray(route.badges)
    ? route.badges : [])
    .map((x) => (x && typeof x === "object" ? x.label : x))
    .filter(Boolean);
  return badges.join("・");
}
// 経路を通る系統の表示文字列（便数の多い順。区間APIの routeLabels
// は最大5件で、総数は routeLabelCount）。max 件まで示し、残りは
// 「他○系統」とする。愛称（ひのくに号等）は系統表示名に含まれる。
function rankingSectionRouteSystemsText(route, max) {
  const labels = (route && Array.isArray(route.routeLabels)
    ? route.routeLabels : [])
    .map((x) => (x && typeof x === "object" ? x.label : x))
    .filter(Boolean);
  if (!labels.length) return "";
  const limit = Number.isFinite(max) && max > 0 ? max : 3;
  const total = Number.isFinite(route.routeLabelCount)
    ? route.routeLabelCount : labels.length;
  const shown = labels.slice(0, limit).join("・");
  return total > limit ? `${shown} 他${total - limit}系統` : shown;
}
function sortRankingSectionEntries(entries, metrics, mode) {
  const valueOf = (e) => {
    const m = rankingSectionMetricOf(metrics, e);
    if (!m) return null;
    if (mode === "travel") return Number.isFinite(m.travelSec) ? m.travelSec : null;
    if (mode === "fromTime") return Number.isFinite(m.fromActual) ? m.fromActual : null;
    return Number.isFinite(m.sectionDelayMin) ? m.sectionDelayMin : null;
  };
  return [...entries].sort((a, b) => {
    const va = valueOf(a), vb = valueOf(b);
    if (va === null && vb !== null) return 1;
    if (va !== null && vb === null) return -1;
    if (va !== null && vb !== null && va !== vb) {
      return mode === "fromTime" ? va - vb : vb - va;
    }
    // 同点・指標なし同士は始点通過時刻→始発時刻の順
    const ma = rankingSectionMetricOf(metrics, a);
    const mb = rankingSectionMetricOf(metrics, b);
    const fa = ma && Number.isFinite(ma.fromActual) ? ma.fromActual : Infinity;
    const fb = mb && Number.isFinite(mb.fromActual) ? mb.fromActual : Infinity;
    if (fa !== fb) return fa - fb;
    return (a.originTime || 0) - (b.originTime || 0) ||
      String(a.id || "").localeCompare(String(b.id || ""));
  });
}
// 区間フィルター適用時の折れ線グラフ用データ（2026-12-19 ユーザー
// 要望）: 横軸は始点の通過実績時間で、区間所要時間（分）と
// 区間遅れ時間＝区間内の遅れ増加（分）を別々の折れ線グラフにする。
// 区間実績が無い便
// （未観測・異常区間等で指標 null）はグラフに入れず件数だけ返す。
// 点は始点通過実績の昇順に並べる（折れ線はこの順に結ぶ）。
function rankingSectionChartPoints(entries, metrics) {
  const points = [];
  let noActualCount = 0;
  for (const e of entries || []) {
    const m = rankingSectionMetricOf(metrics, e);
    if (!m) continue;
    if (!Number.isFinite(m.fromActual) || !Number.isFinite(m.travelSec) ||
        !Number.isFinite(m.sectionDelayMin)) {
      noActualCount += 1;
      continue;
    }
    points.push({
      id: e.id,
      routeId: m.routeId || null,
      fromActual: m.fromActual,
      travelMin: m.travelSec / 60,
      sectionDelayMin: m.sectionDelayMin,
      schedTravelMin: Number.isFinite(m.schedTravelSec)
        ? m.schedTravelSec / 60 : null,
    });
  }
  points.sort((a, b) => a.fromActual - b.fromActual ||
    String(a.id || "").localeCompare(String(b.id || "")));
  return { points, noActualCount };
}
// 区間折れ線グラフの傾向線（2026-12-19 ユーザー要望）: 便数が多いと
// 各便を結ぶ生データの線が見にくいため、始点通過時刻順に並べた
// 便列の移動平均を太線で重ねる。窓幅（対象便数）は便数に応じて
// 自動で変える。移動平均は当該便を中心に前後同数を取るため、
// 窓幅は奇数（1・3・5…）のみとする: 6便以下は1便（移動平均
// なし＝生データそのもの。少ない便数では平均で潰さない）、
// それより多い場合は 0.8×√便数 に最も近い奇数へ丸め、
// 最大21便に制限する（例: 7〜24便→3便、25〜56便→5便、
// 57〜99便→7便、100〜156便→9便、157〜224便→11便、
// 225〜306便→13便、307〜399便→15便、400〜506便→17便、
// 507〜624便→19便、625便以上→21便）。
// 平方根比例なのは、便数が増えるほど窓を広げて滑らかにしつつ、
// 広げすぎて時間帯の変化（朝夕の山）を潰さないため。端の便は
// 取れる範囲で平均する。戻り値は便ごとの
// {t（その便の始点通過実績時刻）, value, count（平均した便数）}。
function rankingSectionChartTrendWindow(count) {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (n <= 6) return n ? 1 : 0;
  const target = 0.8 * Math.sqrt(n);
  return Math.min(21, Math.max(3, 2 * Math.round((target - 1) / 2) + 1));
}
function rankingSectionChartTrend(points, key) {
  const pts = (points || []).filter((p) => p &&
    Number.isFinite(p.fromActual) && Number.isFinite(p[key]));
  const windowSize = rankingSectionChartTrendWindow(pts.length);
  const half = (windowSize - 1) / 2;
  const before = half;
  const after = half;
  return pts.map((p, i) => {
    const from = Math.max(0, i - before);
    const to = Math.min(pts.length, i + after + 1);
    let sum = 0;
    for (let j = from; j < to; j++) sum += pts[j][key];
    return { t: p.fromActual, value: sum / (to - from), count: to - from };
  });
}
// 経路違いを含む場合の色分け（2026-12-19 ユーザー要望）: 選択中の
// 経路が複数あるときは、同じグラフに経路ごとに色の異なる線を重ねる。
// 色は経路番号（便数の多い順の並び。経路選択肢の「経路○」と共通）
// で決めるため、選択を変えても同じ経路は同じ色になる。移動平均の
// 窓幅は経路ごとの便数で決める（経路ごとに便数が大きく違うため）。
const RANKING_SECTION_ROUTE_COLORS = [
  "#4e79a7", "#e15759", "#59a14f", "#f28e2b", "#b07aa1",
  "#76b7b2", "#9c755f", "#ff9da7", "#edc948", "#8a8a8a",
];
// points を経路ごとにまとめる。routeInfos は選択中経路の
// {id, number, labelText}（便数の多い順。labelText は系統番号と
// 種別バッジと一意に定まるバス停の表記）。実績のある経路だけ返し、
// routeInfos に無い経路の点は末尾に番号順で付ける。
function rankingSectionChartSeries(points, routeInfos) {
  const byRoute = new Map();
  for (const pt of points || []) {
    const key = pt.routeId || "";
    if (!byRoute.has(key)) byRoute.set(key, []);
    byRoute.get(key).push(pt);
  }
  const series = [];
  const used = new Set();
  for (const info of routeInfos || []) {
    if (!info || !info.id || used.has(info.id)) continue;
    const pts = byRoute.get(info.id);
    if (!pts || !pts.length) continue;
    used.add(info.id);
    const number = Number.isFinite(info.number) && info.number >= 1
      ? info.number : series.length + 1;
    series.push({
      routeId: info.id, number,
      labelText: info.labelText || "",
      color: RANKING_SECTION_ROUTE_COLORS[
        (number - 1) % RANKING_SECTION_ROUTE_COLORS.length],
      points: pts,
      trendWindow: rankingSectionChartTrendWindow(pts.length),
    });
  }
  for (const [routeId, pts] of byRoute) {
    if (!routeId || used.has(routeId) || !pts.length) continue;
    const number = series.length + 1;
    series.push({
      routeId, number, labelText: "",
      color: RANKING_SECTION_ROUTE_COLORS[
        (number - 1) % RANKING_SECTION_ROUTE_COLORS.length],
      points: pts,
      trendWindow: rankingSectionChartTrendWindow(pts.length),
    });
  }
  return series;
}
// グラフ軸の目盛り（きりのよい刻み）。min/max を含む範囲を
// 4〜6目盛り程度に刻む。戻り値は {lo, hi, ticks}。
function rankingChartAxis(min, max, opts = {}) {
  let lo = Number.isFinite(min) ? min : 0;
  let hi = Number.isFinite(max) ? max : 1;
  if (opts.includeZero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (hi <= lo) { hi = lo + 1; }
  const span = hi - lo;
  const rawStep = span / 4;
  const steps = [0.5, 1, 2, 2.5, 5, 10, 15, 20, 30, 60, 120];
  const step = steps.find((s) => s >= rawStep) || 120;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  if (hi <= lo) hi = lo + step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 1000; v += step) {
    ticks.push(Math.round(v * 1000) / 1000);
  }
  return { lo, hi, step, ticks };
}
// 同点最大の最大増加区間（早い区間順）。incSegments が無い旧形式
// 応答では先頭区間だけを復元する。最大増加が無い・0以下の便は
// 表示対象外のため空配列を返す。
function rankingIncSegments(e) {
  if (!e || !Number.isFinite(e.incMin) || e.incMin <= 0) return [];
  if (Array.isArray(e.incSegments) && e.incSegments.length) {
    return e.incSegments.filter((seg) => seg && seg.to);
  }
  if (!e.incTo) return [];
  return [{ from: e.incFrom ?? null, to: e.incTo,
    origin: !!e.incOrigin, order: null,
    schedSec: e.incSchedSec ?? null,
    schedTime: e.incSchedTime ?? null,
    actualTime: e.incActualTime ?? null,
    pseudo: !!e.incPseudo }];
}
function rankingIncCount(e) {
  const segments = rankingIncSegments(e);
  if (!segments.length) return 0;
  return Number.isFinite(e.incCount) && e.incCount >= segments.length
    ? e.incCount : segments.length;
}
// 便行に表示する区間（2ヶ所なら両方、3ヶ所以上・1ヶ所なら先頭のみ。
// 3ヶ所以上の場合は呼び出し側で改行して「他全○ヶ所」を付ける）
function rankingIncDisplaySegments(e) {
  const segments = rankingIncSegments(e);
  return rankingIncCount(e) === 2 ? segments.slice(0, 2)
    : segments.slice(0, 1);
}
// 時間帯フィルター: 最大増加区間の終点時刻（始発区間は始発発車時刻）が
// 選択した時間帯（1時間刻み、複数選択可）に入る便を抜き出す。
// 同点区間が複数ある場合は、いずれかの区間の終点時刻が入れば対象。
// 基準は定刻（schedTime）か実績（actualTime）かを選択できる。
// 最大増加が無い・0以下の便と、基準側の時刻がどの区間にも記録
// されていない便（旧蓄積分の実績時刻など）は、時間帯フィルター
// 適用時は対象外。
// 時刻は00:00からの秒で、24時以降は24・25…時台として扱う。
function rankingIncHours(e, basis) {
  const hours = new Set();
  for (const seg of rankingIncSegments(e)) {
    const t = basis === "actual" ? seg.actualTime : seg.schedTime;
    if (!Number.isFinite(t) || t < 0) continue;
    hours.add(Math.floor(t / 3600));
  }
  return [...hours].sort((a, b) => a - b);
}
function rankingIncHour(e, basis) {
  const hours = rankingIncHours(e, basis);
  return hours.length ? hours[0] : null;
}
function filterRankingByHours(entries, hours, basis) {
  if (!hours || !hours.size) return entries;
  return entries.filter((e) =>
    rankingIncHours(e, basis).some((h) => hours.has(h)));
}
// 時間帯の選択肢（便別一覧に出る便の時間帯別件数、時間帯順）。
// 同点区間が複数時間帯にまたがる便は各時間帯に1件ずつ数える
// （同じ時間帯内の複数区間は1件）。
function rankingHourOptions(listEntries, basis) {
  const map = new Map();
  for (const e of listEntries) {
    for (const h of rankingIncHours(e, basis)) {
      map.set(h, (map.get(h) || 0) + 1);
    }
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0])
    .map(([hour, count]) => ({ hour, count }));
}
// 運行中フィルター: 運行中の便のみに絞り込む（2026-12-14 ユーザー指示）。
// 系統・時間帯フィルターと併用できる。過去日付・確定済みの日には
// 運行中便が存在しないため、表示側で無効化する。
function filterRankingRunning(entries, runningOnly) {
  if (!runningOnly) return entries;
  return entries.filter((e) => e.running);
}
// 運行会社フィルター（2026-12-16 ユーザー指示）: 運行会社で
// 絞り込み、産交バス・熊本都市バスは営業所でも絞り込める
// （営業所名は entry.office。GTFS trips.jp_office_id を
// office_jp.txt で解決したもの）。会社・営業所とも複数選択可
// （OR条件）。会社全体とその営業所の両方を選んだ場合は会社全体が
// 対象になり（営業所選択は冗長だが破綻しない）、会社全体だけを
// 解除すると営業所選択が残ってその営業所に絞り込まれる。
// 営業所情報が無い旧蓄積分は営業所選択では対象にならない
// （会社全体の選択では対象になる）。
function rankingOperatorOptions(entries) {
  const map = new Map();
  for (const e of entries || []) {
    const op = e.op || "";
    let o = map.get(op);
    if (!o) { o = { op, count: 0, offices: new Map() }; map.set(op, o); }
    o.count += 1;
    if (e.office) {
      o.offices.set(e.office, (o.offices.get(e.office) || 0) + 1);
    }
  }
  const order = ["sankobus", "dentetsu", "kumabus", "toshibus"];
  return [...map.values()]
    .sort((a, b) => {
      const ia = order.indexOf(a.op), ib = order.indexOf(b.op);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) ||
        String(a.op).localeCompare(String(b.op));
    })
    .map((o) => ({
      op: o.op, count: o.count,
      offices: [...o.offices.entries()]
        .map(([office, count]) => ({ office, count }))
        .sort((a, b) => String(a.office).localeCompare(String(b.office), "ja")),
    }));
}
// filters は {op, office|null} の配列／Set／Map（旧形式の単一
// オブジェクトも可）。いずれか1つに合えば対象（OR条件）。
function filterRankingOperator(entries, filters) {
  if (!filters) return entries;
  let list;
  if (filters instanceof Map) list = [...filters.values()];
  else if (filters instanceof Set || Array.isArray(filters)) list = [...filters];
  else list = [filters];
  list = list.filter((f) => f && f.op);
  if (!list.length) return entries;
  return entries.filter((e) => list.some((f) =>
    (e.op || "") === f.op && (!f.office || e.office === f.office)));
}
// 運行会社フィルター選択のキー（会社全体は office 空）。
function rankingOperatorFilterKey(op, office) {
  return (op || "") + "|" + (office || "");
}
function rankingHourLabel(hour) {
  return hour < 24 ? `${hour}時台` : `${hour}時台（翌${hour - 24}時台）`;
}
// 最大遅れ時間の頻度分布（円グラフ用）。母数は渡された entries
// （定刻便含む全観測便、フィルター適用時はフィルター後の便）。
// 実績が1度も取れなかった便は entries に含まれないため母数に入らない。
// 区分は0〜2分（遅延なし・早着含む）、3〜5分、以降は5分ずつ
// （6〜10分、11〜15分、…）で、最大値に応じて伸ばす。
// 少なくとも0〜2分と3〜5分の2区分は表示する。
// 末尾の小さい区分は「○分以上」にまとめる（2026-12-13 ユーザー指示
// 「末尾の小さい区分をまとめるのは残りが2%未満の時に変えて」）:
// 末尾側の残りの合計が2%未満になる範囲（その範囲で最も広いもの）を
// 集約して1区分にする。集約後の割合は2%未満に収まる。
// 集約対象のうち便のある区分が1つだけの場合は範囲表示のままにする。
const RANKING_PIE_COLORS = [
  "#59a14f", "#edc948", "#f28e2b", "#e15759", "#b07aa1",
  "#4e79a7", "#76b7b2", "#ff9da7", "#9c755f", "#8a8a8a",
];
function rankingDelayPie(entries) {
  const list = (entries || []).filter((e) => Number.isFinite(e.maxDelayMin));
  const values = list.map((e) => Math.max(0, e.maxDelayMin));
  const total = values.length;
  const maxDelay = total ? Math.max(...values) : 0;
  const ranges = [{ from: 0, to: 2 }, { from: 3, to: 5 }];
  while (ranges[ranges.length - 1].to < maxDelay) {
    const from = ranges[ranges.length - 1].to + 1;
    ranges.push({ from, to: from + 4 });
  }
  const bins = ranges.map((r, i) => ({
    ...r,
    label: `${r.from}〜${r.to}分`,
    color: RANKING_PIE_COLORS[i % RANKING_PIE_COLORS.length],
    count: 0,
  }));
  for (const v of values) {
    const bin = bins.find((b) => v >= b.from && v <= b.to);
    if (bin) bin.count += 1;
  }
  for (const b of bins) b.percent = total ? (b.count / total) * 100 : 0;
  // 末尾の小さい区分を「○分以上」に集約する。
  // 末尾側の残りの合計が2%未満になる範囲（最も広いもの）だけを
  // 取り込む。最初の2区分（0〜2分・3〜5分）は集約対象にしない。
  if (total > 0 && bins.length > 2) {
    let start = -1;
    let tailPercent = 0;
    for (let i = bins.length - 1; i >= 2; i -= 1) {
      tailPercent += bins[i].percent;
      if (tailPercent >= 2) break;
      start = i;
    }
    if (start >= 0) {
      // 集約範囲の先頭が0便区分なら、便のある区分まで進める
      while (start < bins.length - 1 && bins[start].count === 0) start += 1;
    }
    if (start >= 0 && bins.slice(start).filter((b) => b.count > 0).length >= 2) {
      const tail = bins.splice(start);
      const count = tail.reduce((s, b) => s + b.count, 0);
      bins.push({
        from: tail[0].from,
        to: null,
        label: `${tail[0].from}分以上`,
        color: tail[0].color,
        count,
        percent: (count / total) * 100,
      });
    }
  }
  return { bins, total, maxDelay };
}
// 1日分のランキング表示モデル。day が null なら null。
function buildRankingView(day) {
  if (!day || typeof day !== "object") return null;
  const entries = rankingValidEntries(day);
  const sorted = sortRankingEntries(entries);
  const onTimeCount = entries.filter((e) => e.maxDelayMin < 1).length;
  const totalTrips = Number.isFinite(day.totalTrips) ? day.totalTrips : null;
  return {
    serviceDate: day.serviceDate || null,
    startedAt: Number.isFinite(day.startedAt) ? day.startedAt : null,
    generatedAt: Number.isFinite(day.generatedAt) ? day.generatedAt : null,
    totalTrips,
    observedCount: entries.length,
    delayedCount: entries.filter((e) => e.maxDelayMin >= 1).length,
    onTimeCount,
    anomalyCount: entries.filter((e) =>
      (Array.isArray(e.anomalies) && e.anomalies.length) || e.anomaly).length,
    anomalyExcludedCount: Number.isFinite(day.anomalyExcludedCount)
      ? day.anomalyExcludedCount : 0,
    pseudoTerminusCount: Number.isFinite(day.pseudoTerminusCount)
      ? day.pseudoTerminusCount : 0,
    pseudoEarlyCount: Number.isFinite(day.pseudoEarlyCount)
      ? day.pseudoEarlyCount : 0,
    pseudoEarlyTripCount: Number.isFinite(day.pseudoEarlyTripCount)
      ? day.pseudoEarlyTripCount : 0,
    shiftCorrectedCount: Number.isFinite(day.shiftCorrectedCount)
      ? day.shiftCorrectedCount
      : entries.filter((e) => e.shiftCorrected).length,
    shiftProvisionalCount: Number.isFinite(day.shiftProvisionalCount)
      ? day.shiftProvisionalCount
      : entries.filter((e) => e.shiftProvisional).length,
    runningCount: entries.filter((e) => e.running).length,
    // 未観測便数（totalTrips が無ければ注記を出さない）
    unobservedCount: totalTrips === null
      ? null : Math.max(0, totalTrips - entries.length -
          (Number.isFinite(day.anomalyExcludedCount)
            ? day.anomalyExcludedCount : 0)),
    finalized: !!day.finalized,
    finalizedAt: Number.isFinite(day.finalizedAt) ? day.finalizedAt : null,
    health: day.health && typeof day.health === "object" ? day.health : null,
    entries: sorted, // 定刻便含む全観測便（便別一覧の表示対象）
    allEntries: entries, // 定刻便含む全観測便（頻度グラフの母数）
    routes: rankingRouteOptions(sorted),
    operators: rankingOperatorOptions(entries),
    // 系統別は事業者が違えば別系統として集計し、表示は生コード
    // （愛称は便行のみ。スペース版と同方式）
    byRoute: aggregateRanking(
      entries.map((e) => ({ ...e, route: e.routeRaw ?? e.route })),
      (e) => (e.op || "") + "|" + (e.route || "")),
    byOperator: aggregateRanking(entries, (e) => e.op || ""),
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    buildDepartures, buildBoard, buildFeatured, buildTransfers, buildDetail,
    enrichDeparture, accumulateObservations, loadObservations, mergeServerActuals,
    delayState, delayDisplay, departurePredicted, delayTier, delayLabel,
    measuredLabel, isHeldUnknown, isDimmedDeparture, isDepartedAt, emphasisState,
    pickSummary, pickFeatured, featuredEligible,
    measuredDelayMinutes, positionFor, compactPositionLabel,
    compactPositionText, decodeDebugSnapshotPayload, nextMinuteBoundary, splitIntoColumns,
    furthestProgress, positionLabelFromFurthest, progressLabelFromFurthest,
    progressLabelFor, observedProgressFor,
    buildRankingView, sortRankingEntries, aggregateRanking, RANKING_PAGE_SIZE,
    rankingRouteKey, rankingRouteLabel, rankingRouteOptions, filterRankingEntries,
    rankingDisplayRoute, rankingValidEntries, fmtRankingSchedDuration,
    rankingIncHour, rankingIncHours, rankingIncSegments, rankingIncCount,
    rankingIncDisplaySegments, filterRankingByHours, rankingHourOptions,
    rankingHourLabel, filterRankingRunning, rankingDelayPie, RANKING_PIE_COLORS,
    rankingOperatorOptions, filterRankingOperator, rankingOperatorFilterKey,
    RANKING_CATEGORIES, rankingCategoryLabel, filterRankingCategory,
    rankingCategoryOptions, RANKING_SECTION_SORTS, filterRankingSection,
    sortRankingSectionEntries, rankingSectionMetricOf,
    rankingSectionChartPoints, rankingSectionChartTrend,
    rankingSectionChartTrendWindow, rankingChartAxis,
    rankingSectionChartSeries,
    RANKING_SECTION_ROUTE_COLORS,
    filterRankingSectionRoutes, rankingSectionRouteStopLabels,
    rankingSectionRouteSystemsText, rankingSectionRouteBadgesText,
    rankingSectionMostFrequentRouteId,
    rankingSectionEffectiveRouteExcluded,
    dayStartUnix, operatingDayStartUnix, isBeforeOperatingDay,
    fmtTime, fmtDayTime, FEATURED_DESTINATIONS,
    normalizeSearchText, searchStops, prepareStopSearch, poleSymbol, sortedPoles,
    isDistinctNameGroup, expandStopCandidates, orderPolesBySelectedBase,
    haversineM, memberDistanceM, formatDistanceM, memberDisplayName,
    centerPoleShortLabel, poleWalkDistanceText, memberWalkNoteText,
    tripPassesBase, partitionNearbySummary,
    visiblePoles, poleSymbolsById, poleFullLabel, poleTabLabels,
    stopBadgeNameCandidates, shortStopBadgeName, poleBadgeInfoById,
    poleBadgeLegend, allTabBaseOrder, dedupeAllTabEntries,
    summaryLimitForPoleCount, pickStopSummary,
    directionDests, directionViaPoints, directionLabel, destLabelAt,
    DIRECTION_MAJOR_STOPS, isDirectionMajorStop,
    directionRoutesRejoin,
    toggleFavoriteList, pushRecentList,
    splitParenName, googleMapsUrl, googleMapsDirectionsUrl,
    nearestStopsByLocation, formatStraightDistanceM,
    buildArrivals, buildShardDepartures,
    enrichArrival,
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
  // ヘッダー4択（桜町バスターミナル／熊本駅前／その他の停留所／
  // 遅延ランキング）。ランキング・その他の停留所の表示中も
  // currentStop / currentTab は保持し、元のバス停へ戻ると見ていた
  // タブのままになる。選択は端末に保存する（既存キー board-view /
  // board-terminal の意味は変えず、board-view に "other" を追加）。
  let viewMode = localStorage.getItem("board-view") === "ranking" ? "ranking"
    : localStorage.getItem("board-view") === "other" ? "other" : "stop";
  // その他の停留所: 検索画面／停留所ページ。前回開いていた停留所を
  // 復元し、初回は検索画面。お気に入り最大10件・登録順、最近見た20件。
  function loadIdList(key, max) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(v)) {
        return [...new Set(v.filter((x) => typeof x === "string" && x))]
          .slice(0, max);
      }
    } catch (e) { /* ignore */ }
    return [];
  }
  function saveIdList(key, list) {
    try { localStorage.setItem(key, JSON.stringify(list)); } catch (e) {}
  }
  let otherStopId = localStorage.getItem("board-other-stop") || null;
  let otherScreen = otherStopId &&
      localStorage.getItem("board-other-screen") === "page" ? "page" : "search";
  let otherTab = "summary"; // summary | all | pole:<ポールID>（ポールごとのタブ）
  // 位置基準の最寄りバス停（2027-01-03 ユーザー指示）。
  // otherScreen は search | page | map（地図で位置を指定） |
  // nearest（最寄りの発車案内）。基準位置・最寄り一覧は端末内
  // だけで保持し、保存も外部送信もしない（経路案内タップ時だけ
  // Googleへ座標が渡る）。
  let nearestBasis = null; // {lat, lon, label, accuracy}
  let nearestList = []; // nearestStopsByLocation の結果
  let nearestShown = 1; // 続きへで増やす表示件数
  let nearestNotice = "";
  let locating = false;
  // 地図指定の状態（中心・ピン・ズーム）。初期表示は基準位置が
  // あればそこ、無ければ熊本市中心部。
  let mapPick = null; // {centerLat, centerLon, pinLat, pinLon, zoom}
  // 近隣バス停併記時の省略解除（乗り場ごと。端末保存はしない。
  // 2027-01-02 ユーザー指示）
  const otherOmitExpanded = new Set();
  // すべてタブで表示するバス停のオン／オフ（停留所ページごと。
  // 初期設定は中心バス停のみオン、中心バス停はオフにできない。
  // 端末保存はしない。2027-01-03 ユーザー指示）
  const otherAllEnabledBases = new Map(); // otherStopId -> Set(base)
  let favoriteStops = loadIdList("board-favorite-stops", 10);
  let recentStops = loadIdList("board-recent-stops", RECENT_STOPS_MAX);
  let stopQuery = "";
  let favNotice = "";
  let focusSearchInput = false;
  // 降車専用・終点到着の表示切替（停留所ページ内・端末保存・既定OFF。
  // 桜町BT・熊本駅前にも同じ切替を付ける）
  let showArrivals = localStorage.getItem("board-show-arrivals") === "1";
  // 任意停留所の静的データ（遅延読み込み。取得失敗時はエラー表示し
  // 既存表示を壊さない）
  let stopsIndexState = { status: "idle", data: null }; // idle|loading|ok|error
  let tripsAllState = { status: "idle", data: null };
  let shardStates = new Map(); // 基礎ID -> {status, data}
  let detailData = null; // 便詳細に渡す data（ターミナル=data.json／任意=合成）
  // 静的データの置き場所。02:40の先行デプロイ後は通常分が翌運行日分に
  // なるため、04:00前は前運行日分（prev/）を読む。判定は
  // data-version.json の serviceDate と現在の運行日（04:00境界）の
  // 比較で行い、prev/ が現在の運行日分でない場合は通常分へ戻す。
  const CUSTOM_DATA_URL = new URLSearchParams(location.search).has("data");
  let staticBase = "";
  let staticBaseDate = null; // staticBase を決めた現在の運行日
  let staticBasePromise = null; // {date, promise, startedAt}
  let staticBaseWaited = null;
  // 静的JSON取得は必ず期限付きにする。期限が無い取得が1つでも
  // 止まると、後段の取得が始まらないまま「読み込み中…」で
  // 固定される（2026-12-27 停留所一覧で報告。data-version.json
  // の判定取得に期限が無く、停留所一覧の取得自体が始まらない
  // 経路が残っていた）。AbortController で打ち切るのに加え、
  // 打ち切りが効かない環境でも Promise.race で必ず決着させる。
  async function fetchJsonWithTimeout(url, timeoutMs) {
    const ctrl = typeof AbortController !== "undefined"
      ? new AbortController() : null;
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } }
        reject(new Error(url + " timeout"));
      }, timeoutMs);
    });
    try {
      return await Promise.race([(async () => {
        const res = await fetch(url, {
          cache: "no-cache",
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (!res.ok) throw new Error(url + " " + res.status);
        return res.json();
      })(), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function fetchStaticVersionDate(base) {
    // 小さいファイルなので短い期限で2回まで。失敗・期限切れは
    // null として通常分へフォールバックし、表示を止めない。
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const json = await fetchJsonWithTimeout(
          base + "data-version.json", 5000);
        return json && json.serviceDate ? json.serviceDate : null;
      } catch (e) { /* 次の試行へ */ }
    }
    return null;
  }
  function resolveStaticBase() {
    const operating = currentServiceDateStr();
    if (staticBaseDate === operating) return Promise.resolve(staticBase);
    if (staticBasePromise && staticBasePromise.date === operating &&
        Date.now() - staticBasePromise.startedAt < 12000) {
      return staticBasePromise.promise;
    }
    // 期限を過ぎても決着しない判定は捨ててやり直す
    // （古い判定が後から staticBase を上書きしないよう、
    // 完了時に自分が現行かどうかを確認する）
    let promise;
    promise = (async () => {
      let base = "";
      if (!CUSTOM_DATA_URL) {
        const legacyDate = await fetchStaticVersionDate("");
        if (legacyDate && legacyDate > operating) {
          const prevDate = await fetchStaticVersionDate("prev/");
          if (prevDate === operating) base = "prev/";
        }
      }
      if (staticBasePromise && staticBasePromise.promise === promise) {
        staticBase = base;
        staticBaseDate = operating;
      }
      return base;
    })();
    staticBasePromise = { date: operating, promise, startedAt: Date.now() };
    return promise;
  }
  // URLパラメータ ?stop=基礎ID で直接開く
  {
    const stopParam = new URLSearchParams(location.search).get("stop");
    if (stopParam && /^[0-9A-Za-z_-]+$/.test(stopParam)) {
      if (stopParam === "100002" || stopParam === "100339") {
        viewMode = "stop";
        currentStop = stopParam;
        localStorage.setItem("board-view", "stop");
        localStorage.setItem("board-terminal",
          currentStop === "100339" ? "ekimae" : "sakuramachi");
      } else {
        viewMode = "other";
        otherStopId = stopParam;
        otherScreen = "page";
        localStorage.setItem("board-view", "other");
        localStorage.setItem("board-other-stop", otherStopId);
        localStorage.setItem("board-other-screen", "page");
        recentStops = pushRecentList(recentStops, otherStopId, RECENT_STOPS_MAX);
        saveIdList("board-recent-stops", recentStops);
      }
    }
  }
  function updateStopUrl(id) {
    try {
      const url = new URL(location.href);
      if (id) url.searchParams.set("stop", id);
      else url.searchParams.delete("stop");
      history.replaceState(null, "", url);
    } catch (e) { /* URL更新失敗でも表示は続ける */ }
  }
  // 静的JSON取得はタイムアウト付きで再試行する。モバイル回線で
  // 接続が止まったまま返らないと、状態が loading のまま固定され
  // 「発車情報を読み込み中…」から進まなくなるため（2026-12-27
  // 八反田入口で報告。本番の trips-all／シャード自体は正常で
  // どちらも200で取得できた）。1回10秒で打ち切り、失敗が続く場合は下の自動再取得
  // （10秒間隔・最大5回）でも回復を試みる。
  async function fetchStaticJson(url) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
      try {
        return await fetchJsonWithTimeout(url, 10000);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error(url);
  }
  const otherRetryCounts = { index: 0, trips: 0, shard: 0 };
  function scheduleOtherRetry(kind, id) {
    if (otherRetryCounts[kind] >= 5) return;
    otherRetryCounts[kind]++;
    setTimeout(() => {
      if (viewMode !== "other") return;
      if (kind === "index" && stopsIndexState.status === "error") {
        ensureStopsIndex(true);
      } else if (kind === "trips" && tripsAllState.status === "error") {
        ensureTripsAll(true);
      } else if (kind === "shard" &&
          ((otherScreen === "page" && otherStopId === id) ||
            (otherScreen === "nearest" &&
              nearestList.slice(0, nearestShown).some((n) => n.id === id)))) {
        const st = shardStates.get(id);
        if (st && st.status === "error") ensureShard(id, true);
      }
    }, 10000);
  }
  function ensureStopsIndex(force) {
    // 置き場所判定中のプレースホルダ（tokenなしloading）は
    // 取得が始まっていないため、ここで取得を開始する
    if (!force && stopsIndexState.status !== "idle" &&
        !(stopsIndexState.status === "loading" &&
          !stopsIndexState.token)) return;
    const token = {};
    stopsIndexState = { status: "loading", data: stopsIndexState.data, token, startedAt: Date.now() };
    fetchStaticJson(staticBase + "stops-index.json").then((json) => {
      if (stopsIndexState.token !== token) return;
      if (!json || !Array.isArray(json.stops)) throw new Error("stops-index format");
      prepareStopSearch(json.stops);
      json._byId = new Map();
      for (const stop of json.stops) {
        json._byId.set(stop.id, stop);
        for (const memberId of stop.memberIds || []) {
          if (!json._byId.has(memberId)) json._byId.set(memberId, stop);
        }
      }
      otherRetryCounts.index = 0;
      stopsIndexState = { status: "ok", data: json };
    }).catch(() => {
      if (stopsIndexState.token !== token) return;
      stopsIndexState = { status: "error", data: stopsIndexState.data };
      scheduleOtherRetry("index");
    }).finally(() => {
      if (stopsIndexState.token && stopsIndexState.token !== token) return;
      migrateStopIds();
      if (viewMode === "other" && otherScreen === "nearest" &&
          nearestBasis && stopsIndexState.status === "ok") {
        if (!nearestList.length) {
          nearestList = nearestStopsByLocation(
            stopsIndexState.data.stops, nearestBasis.lat, nearestBasis.lon);
        }
        ensureOtherData();
        render();
      }
      if (viewMode === "other" && otherScreen === "search") {
        if (!updateSearchResults()) render();
        // 一覧が出た後に trips-all を先読みする（同時取得で
        // 一覧側の帯域を奪わない。停留所選択直後の待ちは減らす）
        if (stopsIndexState.status === "ok") ensureTripsAll(false);
      }
    });
  }
  // trips-all 軽量形式（poleIds 辞書＋seq 時刻差分、raw/dest 省略）を
  // 従来の便オブジェクト形へ展開する。旧形式はそのまま通す。
  function expandTripsAll(json) {
    if (!json || !Array.isArray(json.poleIds)) return json;
    const poleIds = json.poleIds;
    for (const trip of json.trips || []) {
      if (trip.raw === undefined) trip.raw = trip.route;
      if (trip.dest === undefined) trip.dest = trip.headsign;
      if (Array.isArray(trip.seq)) {
        let sec = 0;
        trip.seq = trip.seq.map((e) => {
          sec += e[2];
          return [poleIds[e[0]], e[1], sec];
        });
      }
    }
    return json;
  }
  function ensureTripsAll(force) {
    if (!force && tripsAllState.status !== "idle" &&
        !(tripsAllState.status === "loading" &&
          !tripsAllState.token)) return;
    const token = {};
    tripsAllState = { status: "loading", data: tripsAllState.data, token, startedAt: Date.now() };
    fetchStaticJson(staticBase + "trips-all.json").then((json) => {
      if (tripsAllState.token !== token) return;
      if (!json || !Array.isArray(json.trips) || !json.serviceDate) {
        throw new Error("trips-all format");
      }
      otherRetryCounts.trips = 0;
      tripsAllState = { status: "ok", data: expandTripsAll(json) };
    }).catch(() => {
      if (tripsAllState.token !== token) return;
      tripsAllState = { status: "error", data: tripsAllState.data };
      scheduleOtherRetry("trips");
    }).finally(() => {
      if (tripsAllState.token && tripsAllState.token !== token) return;
      if (viewMode === "other" &&
          (otherScreen === "page" || otherScreen === "nearest")) render();
    });
  }
  function ensureShard(id, force) {
    if (!id) return;
    const cur = shardStates.get(id);
    if (!force && cur && cur.status !== "idle") return;
    const token = {};
    shardStates.set(id, {
      status: "loading", data: cur ? cur.data : null, token,
      startedAt: Date.now(),
    });
    fetchStaticJson(staticBase + "stops/" + encodeURIComponent(id) + ".json").then((json) => {
      const prev = shardStates.get(id);
      if (!prev || prev.token !== token) return;
      if (!json || !json.stop || !Array.isArray(json.departures)) {
        throw new Error("shard format");
      }
      otherRetryCounts.shard = 0;
      shardStates.set(id, { status: "ok", data: json });
    }).catch(() => {
      const prev = shardStates.get(id);
      if (!prev || prev.token !== token) return;
      shardStates.set(id, { status: "error", data: prev ? prev.data : null });
      scheduleOtherRetry("shard", id);
    }).finally(() => {
      const curState = shardStates.get(id);
      if (curState && curState.token && curState.token !== token) return;
      // シャードは中心バス停ごとに内容が違う（道のり500m以内の
      // 近接乗り場を持つバス停を全乗り場併せて表示する中心方式。
      // 2026-12-30
      // ユーザー指示）。他IDで開き直すと表示範囲が変わるため、
      // 他IDへキャッシュを共有しない。
      // 開いた基礎IDは「選んだバス停」として保持し、代表IDへ
      // 寄せない（2026-12-28 ユーザー指示）。
      if (viewMode === "other" && otherScreen === "page" &&
          otherStopId === id) {
        renderTabs();
        render();
      }
      if (viewMode === "other" && otherScreen === "nearest" &&
          nearestList.slice(0, nearestShown).some((n) => n.id === id)) {
        render();
      }
    });
  }
  let otherRefetchAtMs = 0;
  function ensureOtherData(force) {
    const today = currentServiceDateStr();
    if (staticBaseDate !== today) {
      // 置き場所（通常分／prev/）が決まるまで取得を始めない
      // （04:00前は前運行日分、04:00以降は通常分）
      if (otherScreen === "search" && !stopsIndexState.data &&
          stopsIndexState.status !== "loading") {
        stopsIndexState = { status: "loading", data: null, startedAt: Date.now() };
      }
      if ((otherScreen === "page" || otherScreen === "nearest") &&
          !tripsAllState.data && tripsAllState.status !== "loading") {
        tripsAllState = { status: "loading", data: null, startedAt: Date.now() };
      }
      const promise = resolveStaticBase();
      if (staticBaseWaited !== promise) {
        staticBaseWaited = promise;
        promise.then(() => {
          ensureOtherData(force);
          if (viewMode === "other") render();
        });
      }
      return;
    }
    // 運行日が替わったら静的データを1回取り直す（開きっぱなし対策。
    // サーバー側が未更新の間は5分間隔まで）
    const stale = (st) => st && st.status === "ok" && st.data &&
      st.data.serviceDate && st.data.serviceDate < today;
    if (!debugMode && Date.now() - otherRefetchAtMs > 5 * 60 * 1000 &&
        (stale(tripsAllState) || stale(stopsIndexState))) {
      otherRefetchAtMs = Date.now();
      if (stale(stopsIndexState)) ensureStopsIndex(true);
      if (stale(tripsAllState)) {
        ensureTripsAll(true);
        if (otherStopId) ensureShard(otherStopId, true);
        for (const n of nearestList.slice(0, nearestShown)) {
          ensureShard(n.id, true);
        }
      }
    }
    // 読み込み中のまま期限を過ぎた取得は捨てて取り直す
    // （どの経路で止まっても「読み込み中…」で固定されないため。
    // 15秒ごとの再描画でここを通る）
    const stuck = (st) => st && st.status === "loading" && st.startedAt &&
      Date.now() - st.startedAt > 35000;
    if (stuck(stopsIndexState)) ensureStopsIndex(true);
    if (stuck(tripsAllState)) ensureTripsAll(true);
    if (otherStopId && stuck(shardStates.get(otherStopId))) {
      ensureShard(otherStopId, true);
    }
    for (const n of nearestList.slice(0, nearestShown)) {
      if (stuck(shardStates.get(n.id))) ensureShard(n.id, true);
    }
    if (otherScreen === "search" || otherScreen === "map") {
      ensureStopsIndex(!!force);
      // trips-all の先読みは停留所一覧の取得が終わってから
      // （同時取得だとモバイル回線で一覧表示が遅れるため。
      // 一覧取得完了時にも先読みを開始する）
      if (viewMode === "other" && stopsIndexState.status === "ok") {
        ensureTripsAll(!!force);
      }
    }
    else if (otherScreen === "nearest") {
      ensureStopsIndex(!!force);
      ensureTripsAll(!!force);
      for (const n of nearestList.slice(0, nearestShown)) {
        const shardStale = stale(shardStates.get(n.id));
        ensureShard(n.id, !!force || shardStale);
      }
    }
    else if (otherStopId) {
      ensureTripsAll(!!force);
      // 運行日切替後に前運行日分のシャードが残っていたら取り直す
      const shardStale = stale(shardStates.get(otherStopId));
      ensureShard(otherStopId, !!force || shardStale);
    }
  }
  let debugMode = false; // 非永続。開くたびOFF
  let vehHistory = {};
  try {
    const h = JSON.parse(localStorage.getItem("kumamoto-board-veh-history") || "{}");
    for (const [k, v] of Object.entries(h)) if (v && v.trip) vehHistory[k] = v;
  } catch (e) { vehHistory = {}; }
  let obs = null;
  // サーバー蓄積実績（/api/actuals）。15秒ポーリングには相乗りさせず、
  // 初回・詳細を開いた時・5分間隔でのみ取得する。
  let serverActuals = null;
  let actualsFetchedAtMs = 0;
  async function loadActuals(force) {
    if (debugMode) return;
    if (!force && Date.now() - actualsFetchedAtMs < 60 * 1000) return;
    actualsFetchedAtMs = Date.now();
    try {
      const res = await fetch("/api/actuals", { cache: "no-store" });
      if (!res.ok) return; // 未設定（404）等は実績なしで継続
      const json = await res.json();
      if (json && json.trips) {
        serverActuals = json;
        render();
      }
    } catch (e) { /* 実績なしで表示継続 */ }
  }
  // デバッグモード（非永続・開くたびOFF）: 蓄積側が15秒間隔で
  // 記録した実際の表示状態（13時間保持）から、現在−12時間以前で
  // 最も近い記録を再現する。表示経路は通常モードと共通で、入力
  // （DATA/RT/obs/vehHistory/serverActuals）だけを記録時点のものへ
  // 差し替える。通常モードの入力は live* に退避し、戻す時に復元する。
  // 記録が無い時間帯（記録開始前・深夜スリープ中）は近似で埋めず
  // 明示する。遅延ランキングには適用しない。
  let liveDATA = null;
  let liveRT = {};
  let liveObs = null;
  let liveVehHistory = null;
  let liveServerActuals = null;
  let debugSnapshot = null; // {t, serviceDate, dataVersion, target}
  let debugDataCache = null; // {version, data}
  let debugStatus = "idle"; // idle|loading|ready|none|error
  let debugMeta = null; // {target, earliest, latest}
  let debugFetchError = false;
  let debugLoading = false;
  let debugFetchSeq = 0;
  function debugTargetUnix() {
    return Math.floor((Math.floor(Date.now() / 1000) - DEBUG_REPLAY_SEC) / 15) * 15;
  }
  function fmtJstDateTimeSec(unix) {
    const parts = new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).formatToParts(new Date(unix * 1000));
    const p = {};
    for (const part of parts) p[part.type] = part.value;
    return `${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`;
  }
  function applyDebugSnapshot(snapshot, data, target) {
    const decoded = decodeDebugSnapshotPayload(snapshot.payload, data);
    const debugObs = { serviceDate: snapshot.serviceDate, trips: {} };
    mergeServerActuals(debugObs, decoded.serverActuals, data);
    for (const [id, predDeps] of Object.entries(decoded.predDepsByTrip)) {
      let e = debugObs.trips[id];
      if (!e) {
        e = { actuals: {}, arrivals: {}, vehIndex: null, vehStatus: null,
          terminus: false, terminusInferred: false, terminusEta: null,
          predDeps: {} };
        debugObs.trips[id] = e;
      }
      e.predDeps = { ...(e.predDeps || {}), ...predDeps };
    }
    DATA = data;
    RT = decoded.rtByOp;
    obs = debugObs;
    vehHistory = decoded.vehHistory;
    serverActuals = decoded.serverActuals;
    debugSnapshot = { t: snapshot.t, serviceDate: snapshot.serviceDate,
      dataVersion: snapshot.dataVersion, target };
    debugStatus = "ready";
    debugFetchError = false;
    if (currentTab.startsWith("pf") && DATA.stops[currentStop] &&
        !DATA.stops[currentStop].platforms.includes(currentTab.slice(2))) {
      currentTab = "summary";
    }
    renderStopTabs(); renderTabs(); renderLegendTerminal();
    syncDebugUi();
    render();
  }
  async function loadDebugSnapshot() {
    if (!debugMode || debugLoading) return;
    debugLoading = true;
    const seq = ++debugFetchSeq;
    const target = debugTargetUnix();
    if (!debugSnapshot) debugStatus = "loading";
    try {
      const res = await fetch(`/api/debug/snapshot?target=${target}`,
        { cache: "no-store" });
      if (!res.ok) throw new Error("debug snapshot " + res.status);
      const json = await res.json();
      if (!debugMode || seq !== debugFetchSeq) return;
      debugMeta = { target, earliest: json.earliest ?? null,
        latest: json.latest ?? null };
      if (json.snapshot) {
        if (debugSnapshot && debugSnapshot.t === json.snapshot.t &&
            debugSnapshot.dataVersion === json.snapshot.dataVersion) {
          debugSnapshot.target = target;
          debugStatus = "ready";
          debugFetchError = false;
          syncDebugUi();
          return;
        }
        let data = null;
        if (debugDataCache &&
            debugDataCache.version === json.snapshot.dataVersion) {
          data = debugDataCache.data;
        } else {
          const dres = await fetch(
            `/api/debug/data?version=${encodeURIComponent(json.snapshot.dataVersion)}`);
          if (!dres.ok) throw new Error("debug data " + dres.status);
          data = await dres.json();
          if (!debugMode || seq !== debugFetchSeq) return;
          debugDataCache = { version: json.snapshot.dataVersion, data };
        }
        applyDebugSnapshot(json.snapshot, data, target);
      } else if (debugSnapshot) {
        // 直前の記録へのフォールバックを維持し、再現時刻を明示する
        debugSnapshot.target = target;
        debugStatus = "ready";
        syncDebugUi();
        render();
      } else {
        debugStatus = "none";
        syncDebugUi();
        render();
      }
    } catch (e) {
      if (!debugMode || seq !== debugFetchSeq) return;
      debugFetchError = true;
      if (!debugSnapshot) debugStatus = "error";
      syncDebugUi();
      render();
    } finally {
      debugLoading = false;
    }
  }
  // 遅延実績ランキング（/api/ranking）。15秒ポーリングには相乗りさせず、
  // ランキング表示を開いた時と、表示中の定期更新（60秒スロットル）のみ
  // 取得する。デバッグモードはランキングには適用せず、取得もしない。
  const RANKING_URL = new URLSearchParams(location.search).get("ranking") || "/api/ranking";
  let rankingData = null; // {today, prev}（buildRankingView 済み）
  let rankingError = false;
  let rankingLoading = false;
  let rankingFetchedAtMs = 0;
  let rankingDay = "today"; // today | prev | date（日付指定）
  let rankingShowCount = {}; // 表示キー（today/prev/日付）ごとの段階表示件数
  let rankingExplainOpen = false; // 説明書きは初期折りたたみ、タップで開く
  // 実績異常区間除外の詳細を開いている便（"運行日|便ID"）。
  // 再描画（定期更新等）でも開閉状態を保つため描画外に保持する
  let rankingAnomalyOpen = new Set();
  let rankingFeedHealth = null; // 蓄積側のフィード鮮度（異常時のみ表示）
  // 日付指定表示（90日保持。2026-12-13以降・当日まで）
  const RANKING_EARLIEST_DATE = "2026-12-13";
  let rankingDateStr = ""; // 指定日 "YYYY-MM-DD"
  let rankingCustom = null; // {date, view}（buildRankingView 済み、view null はデータなし）
  let rankingCustomLoading = false;
  let rankingCustomError = false;
  let rankingAvailableDates = []; // アーカイブ済み日付（/api/ranking の dates）
  // 系統フィルター（便別一覧のみ。集計は全便のまま。複数選択可・OR条件）
  let rankingRouteFilters = new Map(); // key -> {key, label, op}
  // 区分フィルター（系統パネル内のワンタッチボタン。複数選択可・OR条件）
  let rankingCategoryFilters = new Set(); // "intercity"|"airport"|"city"|"noncity"
  let rankingFilterOpen = false;
  let rankingFilterQuery = "";
  // 時間帯フィルター: 最大増加区間の終点時刻が選択時間帯に入る便のみ。
  // 基準は定刻（sched）／実績（actual）を選択でき、時間帯は複数選択可
  let rankingHourBasis = "sched";
  let rankingHours = new Set(); // 選択中の時間帯（時の数値、24以降含む）
  let rankingHourFilterOpen = false;
  // 運行中フィルター: 運行中の便のみ表示。系統・時間帯フィルターと
  // 併用可。過去日付・確定済みの日では無効（トグルも無効化し、
  // 前日分・過去日付へ切り替えた時点で解除する）
  let rankingRunningOnly = false;
  // 運行会社フィルター: {op, office|null} を複数選択可（OR条件）。
  // 産交バス・熊本都市バスは営業所でも絞り込める。他フィルターと併用可
  let rankingOperatorFilters = new Map(); // "op|office" -> {op, office}
  let rankingOperatorFilterOpen = false;
  // 区間フィルター: 始点→終点の順に両方を通る便のみ。区間実績は
  // 蓄積側で計算して便ID→指標で受け取る（日付ごとにキャッシュ）。
  // 並び替えは区間遅れ降順（標準）／所要時間降順／始点通過時刻昇順
  let rankingSectionOpen = false;
  let rankingSectionFrom = ""; // 入力中の始点名
  let rankingSectionTo = ""; // 入力中の終点名
  let rankingSectionApplied = null; // {from, to}（適用中）
  let rankingSectionSort = "delay"; // delay | travel | fromTime
  // 経路違いの選択: null は初期状態（便数が一番多い経路のみ選択）。
  // 手動で選択を変えたら、選択を外した経路IDの集合を保持する
  // （全選択は空集合）。始点・終点が変わったら初期状態に戻し、
  // 日付切替では初期状態ならその日の最多経路を選び直し、手動選択
  // なら同じ経路IDで引き継ぐ（経路IDは経由並びのハッシュで
  // 日付によらない）
  let rankingSectionRouteExcluded = null;
  // 区間折れ線グラフの表示: both（生データ＋移動平均）／raw／trend
  let rankingSectionChartMode = "both";
  let rankingSectionChartWidthBucket = null; // 横幅に応じた viewBox 幅の区分
  // グラフ画像化（共有用PNG）のメタ情報。グラフ描画時に更新する
  let rankingChartExportInfo = null; // {kind, title, lines, serviceDate}
  let rankingSectionCache = new Map(); // "日付|始点|終点" -> {status, trips, routes}
  let rankingStopsCache = new Map(); // 日付 -> {status, stops}
  // 直通候補キャッシュ: "日付|from|停留所名"（始点確定→終点候補）／
  // "日付|to|停留所名"（終点確定→始点候補） -> {status, stops, counts}
  let rankingSectionReachCache = new Map();
  const RANKING_SECTION_URL = "/api/ranking/section";
  const RANKING_STOPS_URL = "/api/ranking/stops";
  function rankingSectionKey(dateStr, from, to) {
    return `${dateStr}|${from}|${to}`;
  }
  async function loadRankingSection(dateStr) {
    if (!rankingSectionApplied || !dateStr) return;
    const { from, to } = rankingSectionApplied;
    const key = rankingSectionKey(dateStr, from, to);
    const cur = rankingSectionCache.get(key);
    if (cur && (cur.status === "loading" || cur.status === "ok" ||
        cur.status === "unavailable")) return;
    rankingSectionCache.set(key, { status: "loading", trips: null });
    try {
      const res = await fetch(
        `${RANKING_SECTION_URL}?date=${encodeURIComponent(dateStr)}` +
        `&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (json && json.section && json.section.trips) {
        rankingSectionCache.set(key,
          { status: "ok", trips: json.section.trips,
            routes: Array.isArray(json.section.routes)
              ? json.section.routes : [],
            stopImportance: json.section.stopImportance || null });
      } else if (res.status === 404) {
        rankingSectionCache.set(key, { status: "unavailable", trips: null });
      } else {
        rankingSectionCache.set(key, { status: "error", trips: null });
      }
    } catch (e) {
      rankingSectionCache.set(key, { status: "error", trips: null });
    } finally {
      // 自動適用直後は入力欄にフォーカスが戻っており、通常の render()
      // は入力保護のためランキングを再描画しない。そのままだと区間
      // データが届いても「読み込み中…」のまま止まって見える
      // （2026-12-19 実機指摘）ため、フォーカスを保って強制再描画する
      if (viewMode === "ranking") renderPreservingRankingInputFocus();
    }
  }
  async function loadRankingStops(dateStr) {
    if (!dateStr) return;
    const cur = rankingStopsCache.get(dateStr);
    if (cur && (cur.status === "loading" || cur.status === "ok" ||
        cur.status === "unavailable")) return;
    rankingStopsCache.set(dateStr, { status: "loading", stops: null });
    try {
      const res = await fetch(
        `${RANKING_STOPS_URL}?date=${encodeURIComponent(dateStr)}`);
      const json = await res.json().catch(() => null);
      if (json && Array.isArray(json.stops)) {
        rankingStopsCache.set(dateStr, { status: "ok", stops: json.stops });
      } else if (res.status === 404) {
        rankingStopsCache.set(dateStr, { status: "unavailable", stops: null });
      } else {
        rankingStopsCache.set(dateStr, { status: "error", stops: null });
      }
    } catch (e) {
      rankingStopsCache.set(dateStr, { status: "error", stops: null });
    } finally {
      // 候補一覧の取得前に両方入力済みだった場合も自動適用する
      if (!maybeAutoApplyRankingSection()) {
        if (viewMode === "ranking" && rankingSectionOpen &&
            !rankingInputFocused()) render();
        else updateRankingSectionDatalists();
      }
    }
  }
  // 表示中ランキングの運行日（区間候補の取得日付用）
  function rankingViewServiceDate() {
    if (rankingDay === "date") {
      return rankingCustom && rankingCustom.date === rankingDateStr &&
        rankingCustom.view ? rankingCustom.view.serviceDate : rankingDateStr;
    }
    const view = rankingData ? rankingData[rankingDay] : null;
    return view ? view.serviceDate : null;
  }
  // 表示中ランキングの view（区間経路の手動選択の材料取得用）
  function currentRankingView() {
    if (rankingDay === "date") {
      return rankingCustom && rankingCustom.date === rankingDateStr
        ? rankingCustom.view : null;
    }
    return rankingData ? rankingData[rankingDay] : null;
  }
  // 経路ごとの便数（表示中ランキングの観測便ベース。他フィルターは
  // 含めない）と、実際に除外する経路IDの集合・最多経路ID。
  // 初期状態（手動選択前）は最多経路のみ選択になる。
  function rankingSectionRouteState(view, sec) {
    const routes = sec && Array.isArray(sec.routes) ? sec.routes : [];
    const counts = new Map(); // routeId -> {count, measured}
    for (const e of (view && view.entries) || []) {
      const m = rankingSectionMetricOf(sec && sec.trips, e);
      if (!m || !m.routeId) continue;
      const c = counts.get(m.routeId) || { count: 0, measured: 0 };
      c.count += 1;
      if (Number.isFinite(m.sectionDelayMin)) c.measured += 1;
      counts.set(m.routeId, c);
    }
    return {
      routes, counts,
      mostId: rankingSectionMostFrequentRouteId(routes, counts),
      excluded: rankingSectionEffectiveRouteExcluded(routes, counts,
        rankingSectionRouteExcluded),
    };
  }
  // 現在表示中の区間経路状態（手動選択の開始点として使う）
  function currentRankingSectionRouteState() {
    const view = currentRankingView();
    if (!view || !view.serviceDate || !rankingSectionApplied) return null;
    const sec = rankingSectionCache.get(rankingSectionKey(
      view.serviceDate, rankingSectionApplied.from,
      rankingSectionApplied.to));
    if (!sec || sec.status !== "ok") return null;
    return rankingSectionRouteState(view, sec);
  }
  // 入力値が停留所名として確定しているか（候補一覧に完全一致）。
  // 候補一覧が未取得の間は確定扱いしない（絞り込みを誤らないため）。
  function rankingSectionStopConfirmed(dateStr, name) {
    const info = dateStr ? rankingStopsCache.get(dateStr) : null;
    return !!(info && info.status === "ok" && name &&
      info.stops.includes(name));
  }
  function rankingSectionReachKey(dateStr, side, name) {
    return `${dateStr}|${side}|${name}`;
  }
  // 始点（side="from"）または終点（side="to"）を確定したとき、
  // もう片方の直通候補を取得する。取得後は入力フォーカスを保った
  // まま datalist と注記だけを直接書き換える（再描画しない）。
  async function loadRankingSectionReach(dateStr, side, name) {
    if (!dateStr || !name) return;
    const key = rankingSectionReachKey(dateStr, side, name);
    const cur = rankingSectionReachCache.get(key);
    if (cur && (cur.status === "loading" || cur.status === "ok" ||
        cur.status === "unavailable")) return;
    rankingSectionReachCache.set(key,
      { status: "loading", stops: null, counts: null });
    try {
      const res = await fetch(
        `${RANKING_STOPS_URL}?date=${encodeURIComponent(dateStr)}` +
        `&${side}=${encodeURIComponent(name)}`);
      const json = await res.json().catch(() => null);
      if (json && Array.isArray(json.stops)) {
        rankingSectionReachCache.set(key, { status: "ok",
          stops: json.stops, counts: json.counts || {} });
      } else if (res.status === 404) {
        rankingSectionReachCache.set(key,
          { status: "unavailable", stops: null, counts: null });
      } else {
        rankingSectionReachCache.set(key,
          { status: "error", stops: null, counts: null });
      }
    } catch (e) {
      rankingSectionReachCache.set(key,
        { status: "error", stops: null, counts: null });
    } finally {
      updateRankingSectionDatalists();
    }
  }
  // 始点・終点それぞれの候補（名前配列＋直通便数）を決める。
  // 相手側が確定していれば直通候補だけ、そうでなければ全停留所。
  // 直通候補が取得中・取得失敗の間は全停留所のままにし、注記で示す。
  function rankingSectionCandidates(view) {
    const dateStr = view ? view.serviceDate : null;
    const stopsInfo = dateStr ? rankingStopsCache.get(dateStr) : null;
    const all = stopsInfo && stopsInfo.status === "ok" ? stopsInfo.stops : [];
    const fromName = rankingSectionFrom.trim();
    const toName = rankingSectionTo.trim();
    const fromConfirmed = rankingSectionStopConfirmed(dateStr, fromName);
    const toConfirmed = rankingSectionStopConfirmed(dateStr, toName);
    const sideCandidates = (anchorSide, anchorName, anchorConfirmed) => {
      if (!anchorConfirmed) return { stops: all, counts: null, state: "all" };
      if (dateStr) loadRankingSectionReach(dateStr, anchorSide, anchorName);
      const reach = rankingSectionReachCache.get(
        rankingSectionReachKey(dateStr, anchorSide, anchorName));
      if (reach && reach.status === "ok") {
        return { stops: reach.stops, counts: reach.counts, state: "reach" };
      }
      return { stops: all, counts: null,
        state: reach && reach.status === "error" ? "error" : "loading" };
    };
    return {
      dateStr, all, fromName, toName, fromConfirmed, toConfirmed,
      // 始点候補は終点確定時に、終点候補は始点確定時に絞る
      from: sideCandidates("to", toName, toConfirmed),
      to: sideCandidates("from", fromName, fromConfirmed),
    };
  }
  function rankingSectionOptionsHtml(cand) {
    return cand.stops.map((name) => {
      const count = cand.counts ? cand.counts[name] : null;
      const label = Number.isFinite(count) ? ` label="${count}便"` : "";
      return `<option value="${escapeHtml(name)}"${label}></option>`;
    }).join("");
  }
  function rankingSectionReachNote(cand) {
    const parts = [];
    if (cand.fromConfirmed) {
      parts.push(cand.to.state === "reach"
        ? `始点「${cand.fromName}」から直通バスがある終点だけを候補に出しています（${cand.to.stops.length}停留所）。`
        : cand.to.state === "error"
          ? "直通候補を取得できませんでした（候補は全停留所のままです）。"
          : "直通候補を取得中です…");
    }
    if (cand.toConfirmed) {
      parts.push(cand.from.state === "reach"
        ? `終点「${cand.toName}」へ直通バスがある始点だけを候補に出しています（${cand.from.stops.length}停留所）。`
        : cand.from.state === "error"
          ? "直通候補を取得できませんでした（候補は全停留所のままです）。"
          : "直通候補を取得中です…");
    }
    return parts.join("");
  }
  // 入力中の再描画を避け、datalist と注記だけを直接更新する
  function updateRankingSectionDatalists() {
    const fromList = document.getElementById("rank-section-stops-from");
    const toList = document.getElementById("rank-section-stops-to");
    if (!fromList && !toList) return;
    const dateStr = rankingViewServiceDate();
    const cand = rankingSectionCandidates(
      dateStr ? { serviceDate: dateStr } : null);
    if (fromList) fromList.innerHTML = rankingSectionOptionsHtml(cand.from);
    if (toList) toList.innerHTML = rankingSectionOptionsHtml(cand.to);
    const note = document.getElementById("rank-section-reach-note");
    if (note) note.textContent = rankingSectionReachNote(cand);
  }
  // ランキング再描画で経路選択リストとページのスクロール位置を
  // 保つ。content の innerHTML を丸ごと差し替えると、スクロール
  // 可能な経路リスト（.rank-section-routes）の scrollTop が 0 に
  // 戻り、選択操作や分境界の定期再描画のたびにリストが上へ
  // 戻って見える（2026-12-19 実機指摘）。経路リストが表示されて
  // いた場合だけ、リスト内位置とページ位置を復元する。
  function replaceRankingContent(html) {
    const content = $("content");
    const prevList = content.querySelector(".rank-section-routes");
    const prevListTop = prevList ? prevList.scrollTop : null;
    const prevY = window.scrollY;
    content.innerHTML = html;
    if (prevList) {
      const nextList = content.querySelector(".rank-section-routes");
      if (nextList) nextList.scrollTop = prevListTop;
      if (window.scrollY !== prevY) window.scrollTo(0, prevY);
    }
  }
  // render() は入力フォーカス中はランキングを再描画しない（入力を
  // 消さないため）ので、区間データ取得完了のような「表示を更新
  // しなければならない」場面では、一度フォーカスを外して描画し、
  // 入力欄へフォーカスとカーソル位置を戻す。
  function renderPreservingRankingInputFocus(focusId) {
    const active = document.activeElement;
    const restoreId = focusId ||
      (active && (active.id === "rank-section-from" ||
        active.id === "rank-section-to") ? active.id : null);
    let selStart = null, selEnd = null;
    if (active && restoreId === active.id) {
      try {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      } catch (e) { /* search入力等では取れない場合がある */ }
    }
    if (active && rankingInputFocused()) active.blur();
    render();
    if (restoreId) {
      const el = $(restoreId);
      if (el) {
        el.focus();
        try {
          const len = el.value.length;
          el.setSelectionRange(
            selStart === null ? len : Math.min(selStart, len),
            selEnd === null ? len : Math.min(selEnd, len));
        } catch (e) { /* 失敗しても表示は更新済み */ }
      }
    }
  }
  // 始点・終点の両方が停留所名として確定したら自動で適用する
  // （2026-12-19 ユーザー要望。「区間フィルターを適用」ボタンは
  // 候補一覧が未取得等で確定判定できない場合の予備として残す）。
  function maybeAutoApplyRankingSection(focusId) {
    const dateStr = rankingViewServiceDate();
    const from = rankingSectionFrom.trim();
    const to = rankingSectionTo.trim();
    if (!dateStr || !from || !to || from === to) return false;
    if (rankingSectionApplied && rankingSectionApplied.from === from &&
        rankingSectionApplied.to === to) return false;
    if (!rankingSectionStopConfirmed(dateStr, from) ||
        !rankingSectionStopConfirmed(dateStr, to)) return false;
    rankingSectionFrom = from;
    rankingSectionTo = to;
    rankingSectionApplied = { from, to };
    rankingSectionRouteExcluded = null;
    rankingShowCount = {};
    renderPreservingRankingInputFocus(focusId);
    return true;
  }
  // 便タップ詳細（各停留所の定刻・通過時刻・遅れ、車両番号）。
  // スペース版と同じく全画面パネル（詳細オーバーレイ）で表示する。
  // 選択中の便と取得済み詳細は描画外に保持し、定期更新の再描画でも
  // 開いたままにする。当日分の詳細はランキング再取得のたびに
  // 破棄して取り直す（運行中便の追随）。
  let rankingDetailSelection = null; // {key, entry, rank, serviceDate}
  let rankingEntryByKey = new Map(); // key -> {entry, rank, serviceDate}
  let rankingDetailCache = new Map(); // key -> {status, detail}
  let rankingDetailTimer = null; // 当日分詳細の15秒再取得
  const RANKING_DETAIL_URL = new URLSearchParams(location.search).get("rankingDetail")
    || "/api/ranking/detail";
  async function loadRankingDetail(serviceDate, id, force) {
    const key = `${serviceDate}|${id}`;
    const cur = rankingDetailCache.get(key);
    if (cur && cur.status === "loading") return;
    if (!force && cur && (cur.status === "ok" ||
        cur.status === "unavailable" || cur.status === "notfound")) return;
    if (!cur || cur.status !== "ok") {
      rankingDetailCache.set(key, { status: "loading", detail: null });
    }
    try {
      const res = await fetch(
        `${RANKING_DETAIL_URL}?date=${encodeURIComponent(serviceDate)}&id=${encodeURIComponent(id)}`,
        { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (json && json.detail) {
        rankingDetailCache.set(key, { status: "ok", detail: json.detail });
      } else if (res.status === 404 && json &&
          json.error === "trip not found") {
        rankingDetailCache.set(key, { status: "notfound", detail: null });
      } else if (res.status === 404) {
        rankingDetailCache.set(key, { status: "unavailable", detail: null });
      } else if (!cur || cur.status !== "ok") {
        rankingDetailCache.set(key, { status: "error", detail: null });
      }
    } catch (e) {
      if (!cur || cur.status !== "ok") {
        rankingDetailCache.set(key, { status: "error", detail: null });
      }
    } finally {
      if (rankingDetailSelection && rankingDetailSelection.key === key) {
        renderRankingDetailPanel(true);
      }
    }
  }
  async function loadRanking(force) {
    if (debugMode || rankingLoading) return;
    if (!force && Date.now() - rankingFetchedAtMs < 60 * 1000) return;
    rankingFetchedAtMs = Date.now();
    rankingLoading = true;
    try {
      const res = await fetch(RANKING_URL, { cache: "no-store" });
      if (!res.ok) throw new Error("ranking " + res.status);
      const json = await res.json();
      if (!json || typeof json !== "object" ||
          (!("today" in json) && !("prev" in json))) {
        throw new Error("ranking format");
      }
      rankingData = {
        today: buildRankingView(json.today),
        prev: buildRankingView(json.prev),
      };
      rankingFeedHealth = json.feedHealth || null;
      if (Array.isArray(json.dates)) rankingAvailableDates = json.dates;
      // 当日分の便詳細は運行中便の実績が進むため取り直す
      const todayKey = `${currentServiceDateStr()}|`;
      for (const key of [...rankingDetailCache.keys()]) {
        if (key.startsWith(todayKey)) rankingDetailCache.delete(key);
      }
      // 詳細パネルを開いたまま当日分を見ている場合は取り直す
      if (rankingDetailSelection &&
          rankingDetailSelection.key.startsWith(todayKey)) {
        loadRankingDetail(rankingDetailSelection.serviceDate,
          rankingDetailSelection.entry.id);
      }
      rankingError = false;
    } catch (e) {
      // 404等は空表示で継続（既に取得済みのデータがあればそれを残す）
      if (!rankingData) rankingError = true;
    } finally {
      rankingLoading = false;
      if (viewMode === "ranking") render();
    }
  }
  // 指定日のランキングを取得する（確定済み日付は長期キャッシュが効く）。
  async function loadRankingDate(dateStr) {
    if (debugMode || !dateStr) return;
    rankingCustomLoading = true;
    rankingCustomError = false;
    try {
      const sep = RANKING_URL.includes("?") ? "&" : "?";
      const res = await fetch(`${RANKING_URL}${sep}date=${encodeURIComponent(dateStr)}`);
      if (!res.ok) throw new Error("ranking date " + res.status);
      const json = await res.json();
      rankingCustom = { date: dateStr, view: buildRankingView(json.day) };
      if (json.feedHealth) rankingFeedHealth = json.feedHealth;
    } catch (e) {
      rankingCustomError = true;
      if (!rankingCustom || rankingCustom.date !== dateStr) {
        rankingCustom = { date: dateStr, view: null };
      }
    } finally {
      rankingCustomLoading = false;
      if (viewMode === "ranking") render();
    }
  }
  // 現在の運行日（JST 04:00境界）。日付入力の上限に使う。
  function currentServiceDateStr() {
    const jst = new Date(Date.now() + 9 * 3600 * 1000 - 4 * 3600 * 1000);
    const y = jst.getUTCFullYear();
    const m = String(jst.getUTCMonth() + 1).padStart(2, "0");
    const d = String(jst.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  let depCache = new Map();
  let arrivalInputsCache = { data: null, stop: null, inputs: [] };
  let terminalPlatformCache = { data: null, stop: null, info: null };
  let detailKey = null;
  let lastMinute = null;
  let lastBlinkPhase = null;
  let pendingAnchor = false;
  let renderNowUnix = Math.floor(Date.now() / 1000);
  let renderDayStart = 0;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (localStorage.getItem("board-theme") === "light") {
    document.documentElement.setAttribute("data-theme", "light");
  }

  const $ = (id) => document.getElementById(id);
  // 取得時刻の表示は端末のタイムゾーンによらず常にJSTで出す
  // （ヘッダーの時計と揃える。ローカルTZ任せだとUTC環境で9時間ずれる）。
  function fmtJstMonthDayTime(ms) {
    const parts = new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date(ms));
    const p = {};
    for (const part of parts) p[part.type] = part.value;
    return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>\"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function depKeyOf(d) { return d.trip.id + "|" + d.stopId + "|" + d.seq; }
  function effectiveNowUnix() {
    const now = Math.floor(Date.now() / 1000);
    if (!debugMode) return now;
    // 再現時刻は記録時刻そのもの（記録が無い間は12時間前を表示）
    return debugSnapshot ? debugSnapshot.t : now - DEBUG_REPLAY_SEC;
  }
  function opShort(op) {
    const o = DATA && DATA.operators ? DATA.operators[op] : null;
    if (o && o.short) return o.short;
    const fallback = { sankobus: "産交", dentetsu: "電鉄",
      kumabus: "熊本", toshibus: "都市" }[op];
    if (fallback) return fallback;
    const name = (o && o.name) || op || "";
    return String(name).replace(/バス$/, "");
  }
  function opName(op) {
    const o = DATA && DATA.operators ? DATA.operators[op] : null;
    if (o && o.name) return o.name;
    return { sankobus: "産交バス", dentetsu: "熊本電鉄バス",
      kumabus: "熊本バス", toshibus: "熊本都市バス" }[op] || op || "";
  }
  function opChip(op, compact, extraClass) {
    return `<span class="op-chip${compact ? " compact" : ""}${extraClass ? " " + extraClass : ""}">${escapeHtml(opShort(op))}</span>`;
  }
  function tierClass(m) {
    const t = delayTier(m ?? 0);
    return t === "large" ? "tier-lg" : t === "mid" ? "tier-md"
      : t === "small" ? "tier-sm" : t === "pale" ? "tier-xs" : "";
  }
  // 予測=定刻は遅れ情報の「定刻」と同じ緑。遅延時は段階色。
  function predTimeClass(delay) {
    return delay === 0 ? "pred-ontime" : tierClass(delay);
  }
  function isIntercity(dep) { return dep.reference || INTERCITY_OR_LIMO.has(dep.route); }
  function emphClass(dep, nowUnix) {
    const e = emphasisState(dep, nowUnix);
    return e === "soon" ? " emph-soon" : e === "maybe" ? " emph-maybe" : "";
  }
  function watermarkHtml(dep) {
    return dep.reference ? `<span class="ref-wm" aria-hidden="true">時刻表読み取り便</span>` : "";
  }

  // --- 遅れバッジ（全日行/詳細ヘッダー） ---
  function delayBadgeHtml(dep, nowUnix, dayStart) {
    if (dep.reference) return `<span class="rt-badge">RTなし</span>`;
    const disp = delayDisplay(dep, nowUnix, dayStart);
    if (!disp) return "";
    if (disp.kind === "cancelled" || disp.kind === "skipped") {
      return `<span class="alert-chip">${disp.label}</span>`;
    }
    if (disp.kind === "live") {
      if (disp.measured === null || disp.measured === undefined) return "";
      if (disp.measured > 0) {
        const tc = tierClass(disp.measured);
        return `<span class="${tc ? "delay-chip " + tc : "delay-plain"}">${delayLabel(disp.measured)}</span>`;
      }
      return `<span class="delay-plain st-ontime">${delayLabel(disp.measured)}</span>`;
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
      if (disp.measured === null || disp.measured === undefined) return null;
      if (disp.measured > 0) {
        return `<span class="c-delay ${tierClass(disp.measured)}">${delayLabel(disp.measured)}</span>`;
      }
      return `<span class="c-delay st-ontime">${delayLabel(disp.measured)}</span>`;
    }
    if (disp.kind === "delayed") {
      return `<span class="c-delay ${tierClass(dep.delayMinutes)}">${disp.label}</span>`;
    }
    const cls = disp.kind === "onTime" ? "st-ontime" : disp.kind === "unknown" ? "st-unknown" : "st-notstarted";
    return `<span class="c-delay ${cls}">${disp.label}</span>`;
  }
  function positionHtml(dep) {
    const t = compactPositionText(dep);
    if (!t) return null;
    if (t === "始発") return `<span class="origin-badge" style="font-size:var(--route-fs);line-height:1rem">始発</span>`;
    return `<span class="c-pos">${escapeHtml(t)}</span>`;
  }
  // まとめタブ（まとめ行・主な行先チャンク）の状態表示は2段固定:
  // 上段が現在位置、下段が遅れ表示（2026-12-31 ユーザー指示で
  // 交互表示から変更）。片方しか無い便は該当段だけに出し、
  // もう一方は空段にして行の高さを揃える。
  function statusStackHtml(dep) {
    const nowUnix = renderNowUnix;
    const dayStart = renderDayStart;
    const disp = dep.reference ? null : delayDisplay(dep, nowUnix, dayStart);
    // 運行前で始発の便は「始発」だけを表示（下段は空）
    const delay = disp && disp.kind === "notStarted" && dep.origin
      ? null
      : dep.reference ? `<span class="c-rt">RTなし</span>` : compactDelayHtml(dep, nowUnix, dayStart);
    const pos = positionHtml(dep);
    return `<span class="status-stack">` +
      `<span class="status-stack-line">${pos || ""}</span>` +
      `<span class="status-stack-line">${delay || ""}</span></span>`;
  }

  // --- 時刻表示 ---
  // 2行スタック: 上段 定刻 / 下段 予測。
  // 発車実績が記録されている便は、まとめ行・主な行先チャンク・全日行の
  // すべてで「定刻→実績」表示にする（未観測なら従来どおり予測。
  // 実績を推測で作らない）。遅れ分・色は表示時刻同士の差で決める。
  function actualDelayOf(dep, dayStart) {
    if (dep.actualUnix === null || dep.actualUnix === undefined) return null;
    return predictedDelayMinutes(fmtDayTime(dep.actualUnix, dayStart), dep.schedTime);
  }
  function timeStackHtml(dep, dayStart, variant) {
    const showActual = !dep.cancelled && !dep.skipped &&
      dep.actualUnix !== null && dep.actualUnix !== undefined;
    const pred = !showActual && !dep.departed && !dep.cancelled
      ? departurePredicted(dep, dayStart) : null;
    const actualDelay = showActual ? actualDelayOf(dep, dayStart) : null;
    const schedCls = dep.cancelled ||
      (showActual && actualDelay !== null && actualDelay > 0) ||
      (pred && pred.delay > 0) ? "thin-strike" : "";
    const schedStyle = dep.cancelled ? ' style="color:var(--dim)"' : "";
    let line2;
    const hasLine2 = showActual || !!pred;
    if (showActual) {
      const cls = actualDelay === null ? "" : " " + predTimeClass(actualDelay);
      line2 = `<div class="ts-line2"><span class="vlabel">実績</span><span class="ts-pred tnum${cls}">${fmtDayTime(dep.actualUnix, dayStart)}</span></div>`;
    } else if (pred) {
      line2 = `<div class="ts-line2"><span class="vlabel">予測</span><span class="ts-pred tnum ${predTimeClass(pred.delay)}">${pred.time}</span></div>`;
    } else {
      line2 = `<div class="ts-line2"></div>`;
    }
    return `<div class="time-stack ${variant}${hasLine2 ? "" : " single"}"><div class="ts-line"><span class="vlabel">定刻</span><span class="ts-sched tnum ${schedCls}"${schedStyle}>${dep.schedTime}</span></div>${line2}</div>`;
  }
  // 1行表示（詳細ヘッダー。矢印あり）。
  // 発車実績が記録されていれば「定刻→実績」、未観測なら予測。
  function mainTimeInline(dep, dayStart) {
    const showActual = !dep.cancelled && !dep.skipped &&
      dep.actualUnix !== null && dep.actualUnix !== undefined;
    const pred = dep.cancelled || showActual ? null : departurePredicted(dep, dayStart);
    const actualDelay = showActual ? actualDelayOf(dep, dayStart) : null;
    const strike = dep.cancelled ||
      (showActual && actualDelay !== null && actualDelay > 0) ||
      (pred && pred.delay > 0);
    const schedCls = strike ? "ctime thin-strike" : "ctime";
    const schedStyle = dep.cancelled ? ' style="color:var(--dim)"' : "";
    let html = `<span class="vlabel">定刻</span><span class="${schedCls} tnum"${schedStyle}>${dep.schedTime}</span>`;
    if (showActual) {
      const cls = actualDelay === null ? "" : " " + predTimeClass(actualDelay);
      html += `<span style="color:var(--dim)">→</span><span class="vlabel">実績</span><span class="ctime-pred tnum${cls}">${fmtDayTime(dep.actualUnix, dayStart)}</span>`;
    } else if (pred) {
      html += `<span style="color:var(--dim)">→</span><span class="vlabel">予測</span><span class="ctime-pred tnum ${predTimeClass(pred.delay)}">${pred.time}</span>`;
    }
    return html;
  }

  function marquee(text, cls) {
    return `<span class="mq ${cls || ""}"><span class="mq-inner">${escapeHtml(text)}</span></span>`;
  }
  // マーキーは画面近傍のものだけ計測・アニメーションする。
  // すべてタブは全日分（桜町BTで約1,900行、行先＋経由で
  // マーキー約2,800件）を一度に描画するため、全件に
  // will-change付きアニメーションを付けるとコンポジタレイヤーが
  // 数千枚になり、スクロール時に行先だけ描画がワンテンポ遅れる
  // （2026-12-26 ユーザー指摘。スクショでも行先だけ空白）。
  // IntersectionObserver で近傍（上下800px）に入ったものだけ
  // 開始し、外れたものは止める。
  let marqueeObserver = null;
  function stopMarquee(el) {
    if (!el.dataset.mqOn) return;
    delete el.dataset.mqOn;
    const inner = el.firstElementChild;
    if (!inner) return;
    inner.getAnimations().forEach((a) => a.cancel());
    inner.style.transform = "";
    inner.classList.remove("mq-anim");
  }
  function startMarquees(els) {
    // 計測（読み取り）とアニメーション開始（書き込み）を分けて
    // 強制同期レイアウトの繰り返しを避ける
    const jobs = [];
    for (const el of els) {
      const inner = el.firstElementChild;
      if (!inner) continue;
      jobs.push({ el, inner, overflow: inner.scrollWidth - el.clientWidth });
    }
    for (const { el, inner, overflow } of jobs) {
      inner.getAnimations().forEach((a) => a.cancel());
      if (overflow <= 2) {
        inner.style.transform = "";
        inner.classList.remove("mq-anim");
        delete el.dataset.mqOn;
        continue;
      }
      el.dataset.mqOn = "1";
      inner.classList.add("mq-anim");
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
  function setupMarquees() {
    if (reducedMotion) return;
    const els = document.querySelectorAll(".mq");
    if (!("IntersectionObserver" in window)) {
      startMarquees(els);
      return;
    }
    if (!marqueeObserver) {
      marqueeObserver = new IntersectionObserver((entries) => {
        const entering = [];
        for (const entry of entries) {
          if (entry.isIntersecting) entering.push(entry.target);
          else stopMarquee(entry.target);
        }
        if (entering.length) startMarquees(entering);
      }, { rootMargin: "800px 0px" });
    }
    // 再描画でDOMが差し替わるため毎回登録し直す。近傍のものは
    // 初回コールバックで再計測される（ローテーションで幅が
    // 変わった場合の追随もこれで済む）。
    marqueeObserver.disconnect();
    for (const el of els) marqueeObserver.observe(el);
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
    if (dep.tokkai) segs.push(`<span class="seg b">特快</span>`);
    const cb = compactBadge(dep.badge);
    if (cb) segs.push(`<span class="seg b">${escapeHtml(cb)}</span>`);
    // 運賃2倍の深夜バス（凡例で運賃2倍と明記）
    if (dep.lateNight) segs.push(`<span class="seg b late">深夜バス</span>`);
    return segs.length ? `<span class="seg-chip">${segs.join("")}</span>` : "";
  }

  // のりば表示バッジ（すべてタブ左端・まとめ見出し・まとめ
  // レール・主な行先チャンクで共通。2027-01-03 ユーザー指示）。
  // 周辺バス停は上段バス停名・下段のりばの2段表示＋色分け。
  // 中心バス停は塗りつぶしもバス停名も無くし、のりば表示のみ
  // （数字は大きな数字＋「のりば」、上り／下り／高速はそのまま、
  // それ以外はアルファベットのみ）。
  function poleBadgeHtml(badgeInfo, extraClass) {
    if (!badgeInfo) return "";
    const extra = extraClass ? " " + extraClass : "";
    if (badgeInfo.center) {
      const label = badgeInfo.centerLabel || badgeInfo.poleLabel || "";
      const number = /^(\d+)のりば$/.exec(label);
      const inner = number
        ? `<span class="num tnum">${escapeHtml(number[1])}</span><span class="cap">のりば</span>`
        : label === "上り" || label === "下り" || label === "高速"
          ? `<span class="only-dir">${escapeHtml(label)}</span>`
          : `<span class="only-alpha">${escapeHtml(label)}</span>`;
      return `<span class="pole-badge pole-center${extra}" title="${escapeHtml(badgeInfo.fullName)}（中心バス停）">${inner}</span>`;
    }
    const nameClass = "n" +
      Math.min(6, Math.max(1, [...badgeInfo.name].length));
    const poleClass = "n" +
      Math.min(6, Math.max(1, [...badgeInfo.poleLabel].length));
    return `<span class="pole-badge pole-stop${extra} stop-c${badgeInfo.colorIndex}" title="${escapeHtml(badgeInfo.fullName)}"><span class="stop-name ${nameClass}">${escapeHtml(badgeInfo.name)}</span><span class="stop-pole ${poleClass}">${escapeHtml(badgeInfo.poleLabel)}</span></span>`;
  }

  // --- 全日行 ---
  function rowHtml(dep, showPole, nowUnix, dayStart, opts) {
    const options = opts || {};
    const emph = emphClass(dep, nowUnix);
    let dim = isDimmedDeparture(dep, nowUnix);
    if (emph) dim = false;
    const cls = "row" + (dim ? " departed" : "") + emph +
      (options.isNext && !emph ? " next-frame" : "") +
      (dep.reference ? " ref-row" : "") +
      (dep.arrivalOnly ? " arrival-row" : "");
    let line2Left = "";
    let line2Marquee = false;
    if (isIntercity(dep)) {
      if (dep.badge) line2Left = `<span class="badge-outline">${escapeHtml(dep.badge)}</span>`;
    } else if (dep.via && dep.via.length) {
      line2Left = marquee(dep.via.join("・") + "経由", "via");
      line2Marquee = true;
    } else if (dep.badge) {
      line2Left = `<span class="badge-outline">${escapeHtml(dep.badge)}</span>`;
    }
    if (dep.continuation) line2Left += `<span class="cont-badge">連続運行</span>`;
    let posSlot = "";
    if (dep.departed && !dep.cancelled && !dep.skipped) {
      posSlot = dep.progress
        ? escapeHtml(dep.progress)
        : `<span class="departed-badge">${dep.arrivalOnly ? "到着済み" : "発車済み"}</span>`;
    } else if (!dep.cancelled && !dep.skipped) {
      const posText = compactPositionText(dep);
      posSlot = posText === "始発"
        ? `<span class="origin-badge">始発</span>`
        : posText ? escapeHtml(posText) : "";
    }
    const disp = dep.reference ? null : delayDisplay(dep, nowUnix, dayStart);
    const delaySlot = dep.departed && disp && disp.kind === "unknown"
      ? "" : delayBadgeHtml(dep, nowUnix, dayStart);
    // すべてタブ左端は、周辺バス停が上段バス停名・下段のりばの
    // 2段表示＋色分け、中心バス停はのりば表示のみ
    // （2027-01-03 ユーザー指示）。色バーは付けない。
    const badgeInfo = options.poleBadge || null;
    const poleBadge = badgeInfo
      ? poleBadgeHtml(badgeInfo)
      : options.poleSymbol
        ? `<span class="pole-badge pole-symbol"><span class="num">${escapeHtml(options.poleSymbol)}</span></span>`
        : showPole
          ? `<span class="pole-badge"><span class="num tnum">${escapeHtml(dep.platform)}</span><span class="cap">のりば</span></span>`
          : "";
    const poleHtml = poleBadge && options.mapUrl
      ? `<a class="pole-map-link" href="${escapeHtml(options.mapUrl)}" target="_blank" rel="noopener" aria-label="のりばの位置をGoogleマップで開く">${poleBadge}</a>`
      : poleBadge;
    return `<div class="${cls}" data-dep="${escapeHtml(depKeyOf(dep))}"${options.anchor ? ' data-anchor="1"' : ""}>` +
      watermarkHtml(dep) +
      poleHtml +
      `<div class="main-col">` +
        `<div class="line1">${dep.route ? `<span class="route-chip">${escapeHtml(dep.route)}</span>` : ""}${dep.tokkai ? `<span class="tokkai">特快</span>` : ""}${dep.lateNight ? `<span class="late-badge">深夜バス</span>` : ""}${dep.arrivalOnly ? `<span class="arr-badge">着</span>` : ""}${marquee(dep.dest, "dest")}${options.isNext ? `<span class="next-chip">次発</span>` : ""}</div>` +
        `<div class="line2">${line2Left}${line2Marquee ? "" : `<span style="flex:1 1 auto"></span>`}<span class="pos-slot">${posSlot}</span><span class="delay-slot">${delaySlot}</span></div>` +
      `</div>` +
      timeStackHtml(dep, dayStart, "row-time") +
      `<div class="op-col"><div class="time-line">${opChip(dep.op, false)}</div><div class="veh-num tnum">${dep.vehicleLabel ? escapeHtml(dep.vehicleLabel) : ""}</div></div>` +
    `</div>`;
  }

  // --- まとめ行 ---
  function compactRowHtml(dep, nowUnix, dayStart) {
    const emph = emphClass(dep, nowUnix);
    let dim = isDimmedDeparture(dep, nowUnix);
    if (emph) dim = false;
    const cls = "crow" + (dim ? " departed" : "") + emph + (dep.reference ? " ref-row" : "") +
      (dep.arrivalOnly ? " arrival-row" : "");
    return `<div class="${cls}" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      watermarkHtml(dep) +
      segChip(dep) +
      (dep.arrivalOnly ? `<span class="arr-badge">着</span>` : "") +
      (dep.continuation ? `<span class="cont-badge">連続運行</span>` : "") +
      marquee(dep.dest, "dest") +
      `<div class="status-col">${statusStackHtml(dep)}</div>` +
      timeStackHtml(dep, dayStart, "crow-time") +
      opChip(dep.op, true) +
    `</div>`;
  }

  // --- 主な行先チャンク ---
  function chunkHtml(entry, nowUnix, dayStart) {
    const dep = entry.dep;
    const emph = emphClass(dep, nowUnix);
    let dim = isDimmedDeparture(dep, nowUnix);
    if (emph) dim = false;
    const cls = "chunk" + (dim ? " departed" : "") + emph;
    const arrSched = fmtDayTime(entry.arrUnix, dayStart);
    const hasArrPred = entry.arrPredUnix !== null && entry.arrPredUnix !== undefined;
    const arrPred = hasArrPred ? fmtDayTime(entry.arrPredUnix, dayStart) : null;
    const arrDelay = hasArrPred
      ? displayedDiffMin(entry.arrPredUnix, entry.arrUnix, dayStart) : null;
    const arrSchedCls = arrDelay !== null && arrDelay > 0 ? "tnum thin-strike" : "tnum";
    const arrPredCls = arrDelay === 0 ? "tnum pred-ontime" : "tnum";
    const arrStack = !hasArrPred
      ? `<div class="arr-stack"><div class="arr-line tall"><span class="vlabel">定刻</span><span class="tnum">${arrSched}</span></div></div>`
      : `<div class="arr-stack"><div class="arr-line"><span class="vlabel">定刻</span><span class="${arrSchedCls}">${arrSched}</span></div>` +
        (hasArrPred
          ? `<div class="arr-line pred"><span class="vlabel">予測</span><span class="${arrPredCls}">${arrPred}</span></div>`
          : `<div class="arr-line"></div>`) +
        `</div>`;
    const posSaysPrevLoop = dep.position &&
      (dep.position.startsWith("前の周回") || dep.position === "到着");
    return `<div class="${cls}" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      poleBadgeHtml({
        name: shortStopBadgeName(
          (DATA.stops[currentStop] || {}).name || ""),
        fullName: (DATA.stops[currentStop] || {}).name || "",
        poleLabel: `${dep.platform}のりば`,
        centerLabel: `${dep.platform}のりば`,
        colorIndex: null, center: true,
      }, "chunk-pf-badge") +
      (dep.route ? `<span class="mini-chip route">${escapeHtml(dep.route)}</span>` : "") +
      (dep.lateNight ? `<span class="mini-chip late">深夜バス</span>` : "") +
      (dep.continuation && !posSaysPrevLoop ? `<span class="cont-badge">連続運行</span>` : "") +
      marquee(dep.dest, "dest") +
      `<span class="chunk-status">${statusStackHtml(dep)}</span>` +
      `<span class="tlabel">発車</span>` + timeStackHtml(dep, dayStart, "chunk-time") +
      `<span class="tlabel">到着</span>` + arrStack +
    `</div>`;
  }
  function transferHtml(entry, nowUnix, dayStart) {
    const dep = entry.dep;
    const arrSched = fmtDayTime(entry.arrUnix, dayStart);
    // 桜町BT始発の未来便なので発車・到着とも定刻のみ表示。
    // 他の主な行先チャンクと同一の固定列・縦ラベル・文字サイズで揃える。
    const depStack = `<div class="time-stack chunk-time single">` +
      `<div class="ts-line"><span class="vlabel">定刻</span><span class="ts-sched tnum">${dep.schedTime}</span></div>` +
      `<div class="ts-line2"></div></div>`;
    const arrStack = `<div class="arr-stack">` +
      `<div class="arr-line tall"><span class="vlabel">定刻</span><span class="tnum">${arrSched}</span></div></div>`;
    return `<div class="tchunk${emphClass(dep, nowUnix)}" data-dep="${escapeHtml(depKeyOf(dep))}">` +
      `<span class="bt-chip">桜町BT発</span>` +
      (dep.route ? `<span class="mini-chip route">${escapeHtml(dep.route)}</span>` : "") +
      `<span class="tokkai">特快</span>` +
      marquee(dep.dest, "dest") +
      `<span class="tlabel">発車</span>` + depStack +
      `<span class="tlabel">到着</span>` + arrStack +
    `</div>`;
  }
  // ヘッダー4択セグメント: 桜町バスターミナル／熊本駅前／その他の
  // 停留所／遅延ランキング（停留所切替と同階層。スマホ幅では
  // 桜町BT／熊本駅前／停留所検索／ランキングと短縮）。
  // ランキング・その他の停留所から元のバス停へ戻ると、見ていた
  // タブ（currentTab）のまま表示する。
  function renderStopTabs() {
    const el = $("stop-tabs");
    const labels = {
      "100002": ["桜町バスターミナル", "桜町BT"],
      "100339": ["熊本駅前", "熊本駅前"],
    };
    const labelHtml = (full, short) =>
      `<span class="term-full">${escapeHtml(full)}</span>` +
      `<span class="term-short">${escapeHtml(short)}</span>`;
    el.innerHTML = TERMINALS.map((t) => {
      const active = viewMode === "stop" && t.parent === currentStop;
      return `<button class="chip term${active ? " active" : ""}" data-stop="${t.parent}">${labelHtml(labels[t.parent][0], labels[t.parent][1])}</button>`;
    }).join("") +
      `<button class="chip term${viewMode === "other" ? " active" : ""}" data-other="1">${labelHtml("その他の停留所", "停留所検索")}</button>` +
      `<button class="chip term${viewMode === "ranking" ? " active" : ""}" data-ranking="1">${labelHtml("遅延ランキング", "ランキング")}</button>`;
    for (const b of el.querySelectorAll("button")) {
      b.onclick = () => {
        if (b.getAttribute("data-ranking")) {
          if (viewMode === "ranking") return;
          viewMode = "ranking";
          localStorage.setItem("board-view", "ranking");
          updateStopUrl(null);
          pendingAnchor = false;
          renderStopTabs(); renderLegendTerminal(); render();
          window.scrollTo(0, 0);
          return;
        }
        if (b.getAttribute("data-other")) {
          // 停留所ページ表示中に押したら停留所検索へ戻る
          // （お気に入り・最近見た停留所も検索画面に並ぶ。
          // 2026-12-31 ユーザー指示）
          if (viewMode === "other" && otherScreen !== "search") {
            openStopSearch();
            return;
          }
          if (viewMode === "other" && otherScreen === "search") return;
          // 前回開いていた停留所ページを復元する（初回は検索画面）
          viewMode = "other";
          otherScreen = otherStopId ? "page" : "search";
          localStorage.setItem("board-view", "other");
          localStorage.setItem("board-other-screen", otherScreen);
          if (otherScreen === "page") updateStopUrl(otherStopId);
          else updateStopUrl(null);
          pendingAnchor = false;
          ensureOtherData();
          renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
          window.scrollTo(0, 0);
          return;
        }
        const nextStop = b.getAttribute("data-stop");
        const returning = viewMode !== "stop" && nextStop === currentStop;
        viewMode = "stop";
        localStorage.setItem("board-view", "stop");
        updateStopUrl(null);
        if (!returning) {
          currentStop = nextStop;
          currentTab = "summary";
          pendingAnchor = false;
          localStorage.setItem("board-terminal", currentStop === "100339" ? "ekimae" : "sakuramachi");
        } else {
          // 元のバス停へ戻る: 見ていたタブのまま
          pendingAnchor = currentTab !== "summary";
        }
        renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
        if (!pendingAnchor) window.scrollTo(0, 0);
      };
    }
  }
  let suppressTabClickUntil = 0;
  // 表示中の停留所の統合グループ情報（シャード優先、無ければ索引）。
  // シャード・索引とも members / distinctNames を持つ。
  function otherGroupStop() {
    const shard = otherStopId ? shardStates.get(otherStopId) : null;
    const shardStop = shard && shard.data && shard.data.stop
      ? shard.data.stop : null;
    const indexStop = otherStopId ? indexStopById(otherStopId) : null;
    if (!shardStop) return indexStop;
    // 版のずれた旧シャードに統合元情報が無ければ索引分で補う
    if (!shardStop.members && indexStop && indexStop.members) {
      return { ...shardStop, members: indexStop.members,
        distinctNames: indexStop.distinctNames };
    }
    return shardStop;
  }
  function otherDistinctNames() {
    const group = otherGroupStop();
    return !!(group && isDistinctNameGroup(group));
  }
  // 選んだバス停（統合元の基礎ID）。検索候補・URL（?stop=）・
  // お気に入り・最近見た停留所で開いた基礎IDをそのまま使う。
  // 代表IDで開いた場合（旧お気に入り等）は代表の統合元バス停を
  // 選んだものとして先頭に出す（従来の並びと同じ）。
  function otherSelectedBaseId(poles) {
    const bases = [...new Set((poles || [])
      .map((p) => p && p.base).filter(Boolean))];
    if (!bases.length) return null;
    if (otherStopId && bases.includes(otherStopId)) return otherStopId;
    const group = otherGroupStop();
    if (group && bases.includes(group.id)) return group.id;
    return bases[0];
  }
  function otherPoles() {
    const shard = otherStopId ? shardStates.get(otherStopId) : null;
    let poles = [];
    if (shard && shard.data && shard.data.stop &&
        Array.isArray(shard.data.stop.poles) &&
        shard.data.stop.poles.length) {
      poles = shard.data.stop.poles;
    } else {
      const stop = otherStopId ? indexStopById(otherStopId) : null;
      poles = stop && Array.isArray(stop.poles) ? stop.poles : [];
    }
    // 選んだバス停の乗り場を先頭にする（タブの並び）
    return orderPolesBySelectedBase(poles, otherSelectedBaseId(poles));
  }
  // 降車専用ポール（当日便が全て降車専用・終点到着）のID集合。
  // 前処理の arrivalOnly フラグに加え、シャード取得後は当日便
  // からも判定して補う（旧データでもタブ・セクションを隠す）。
  function otherArrivalOnlyIds() {
    const ids = new Set(otherPoles()
      .filter((p) => p.arrivalOnly).map((p) => p.id));
    const shardState = otherStopId ? shardStates.get(otherStopId) : null;
    const shard = shardState ? shardState.data : null;
    const tripsAll = tripsAllState.data;
    if (shard && tripsAll &&
        shard.serviceDate === tripsAll.serviceDate) {
      const { departures, arrivals } =
        buildShardDepartures(shard, tripsAll);
      for (const id of arrivalOnlyPoleIds(departures, arrivals)) {
        ids.add(id);
      }
    }
    return ids;
  }
  function otherVisiblePoles() {
    const poles = otherPoles();
    return visiblePoles(poles, showArrivals,
      otherArrivalOnlyIds(), otherSelectedBaseId(poles));
  }
  // 同じタブラベルのポールが複数ある場合だけ、シャードの当日便の
  // 経由地表示から方向ラベルを作って区別する（スペース版と同じ区別）。
  function otherPoleDirections(poles) {
    const shardState = otherStopId ? shardStates.get(otherStopId) : null;
    const shard = shardState ? shardState.data : null;
    const tripsAll = tripsAllState.data;
    if (!shard || !tripsAll) return {};
    const { departures } = buildShardDepartures(shard, tripsAll);
    const out = {};
    for (const pole of poles) {
      const group = departures
        .filter((d) => d.stopId === pole.id)
        .map((d) => ({ dest: d.trip.dest || d.trip.headsign || "",
          via: d.via || [], viaAt: d.viaAt || [],
          trip: d.trip, idx: d.idx, stopId: d.stopId }));
      const label = directionLabel(group, tripsAll.stopNames) || pole.direction || "";
      if (label) out[pole.id] = label;
    }
    return out;
  }
  function otherTabLabels(poles) {
    const opts = {
      distinctNames: otherDistinctNames(),
      selectedBaseId: otherSelectedBaseId(poles),
    };
    const baseLabels = poleTabLabels(poles, null, opts);
    const duplicated = Object.values(baseLabels)
      .some((label, i, arr) => arr.indexOf(label) !== i);
    const tabLabels = duplicated
      ? poleTabLabels(poles, otherPoleDirections(poles), opts)
      : baseLabels;
    // 上部ののりば別タブだけ「1番」「2番」と「番」を付ける
    // （見出し・レール・バッジは「1のりば」「のりば」の番なし。
    // 2026-12-30 ユーザー指示。ターミナルのタブも p + "番"）
    return Object.fromEntries(Object.entries(tabLabels).map(
      ([k, v]) => [k, String(v).replace(/(\d+)のりば/g, "$1番")]));
  }
  // シャード取得後にポールが判明したらタブを作り直す
  // （キー・ラベルが今の表示と違う場合のみ。タブのスクロール
  // 位置を毎描画で戻さないため）
  function syncOtherTabs(poles) {
    if (viewMode !== "other" || otherScreen !== "page") return;
    const labels = otherTabLabels(poles);
    // 着便OFFでは降車専用の乗り場のタブ自体を出さない。
    // 並びは選んだバス停を先頭にする
    const visible = visiblePoles(poles, showArrivals,
      otherArrivalOnlyIds(), otherSelectedBaseId(poles));
    const expected = [["summary", "まとめ"], ["all", "すべて"],
      ...visible.map((pole) => ["pole:" + pole.id, labels[pole.id]])];
    const current = [...$("tabs").querySelectorAll("[data-other-tab]")]
      .map((b) => [b.getAttribute("data-other-tab"), b.textContent]);
    if (JSON.stringify(current) !== JSON.stringify(expected)) renderTabs();
  }
  // 桜町BT・熊本駅前の降車専用のりば。data.json の platforms は
  // 前処理が乗車可能な発車便のあるのりばだけに絞っている
  // （桜町BTは23→17のりば。降車専用は9・11・13・23・27・29番等）。
  // その他停留所と揃え、着便OFFでは従来どおり出さず、ONでは
  // 降車専用のりばのタブ・まとめセクションも出す
  // （2026-12-27 ユーザー指示）。
  function terminalArrivalInputs() {
    if (!DATA) return [];
    if (arrivalInputsCache.data !== DATA ||
        arrivalInputsCache.stop !== currentStop) {
      arrivalInputsCache = {
        data: DATA, stop: currentStop,
        inputs: buildArrivals(DATA, currentStop),
      };
    }
    return arrivalInputsCache.inputs;
  }
  function terminalPlatformInfo() {
    if (terminalPlatformCache.data === DATA &&
        terminalPlatformCache.stop === currentStop &&
        terminalPlatformCache.info) {
      const cached = terminalPlatformCache.info;
      return { ...cached, visible: showArrivals
        ? cached.visibleAll : cached.boarding };
    }
    const boarding = DATA && DATA.stops[currentStop]
      ? [...DATA.stops[currentStop].platforms] : [];
    const arrivalInputs = terminalArrivalInputs();
    const depPlatforms = new Set();
    for (const trip of (DATA && DATA.trips) || []) {
      const np = new Set(trip.np || []);
      (trip.seq || []).forEach((e, i) => {
        if (parentOf(e[0]) !== currentStop) return;
        const arrivalOnly = np.has(e[1]) ||
          (!trip.ref && i >= trip.seq.length - 1);
        if (!arrivalOnly) depPlatforms.add(platformOf(e[0]));
      });
    }
    const byNum = (a, b) =>
      (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0) ||
      String(a).localeCompare(String(b));
    const arrivalOnly = [...new Set(
      arrivalInputs.map((a) => a.platform))]
      .filter((p) => p && !depPlatforms.has(p) &&
        !boarding.includes(p))
      .sort(byNum);
    const info = {
      boarding, arrivalOnly, arrivalInputs,
      visibleAll: [...boarding, ...arrivalOnly].sort(byNum),
    };
    terminalPlatformCache = { data: DATA, stop: currentStop, info };
    return { ...info, visible: showArrivals
      ? info.visibleAll : boarding };
  }
  function renderTabs() {
    const el = $("tabs");
    if (viewMode === "other") {
      if (otherScreen !== "page") { el.innerHTML = ""; updateTabScrollButtons(); return; }
      const mkOther = (key, label) =>
        `<button class="chip${key === otherTab ? " active" : ""}" data-other-tab="${escapeHtml(key)}" aria-label="${escapeHtml(label)}を表示">${escapeHtml(label)}</button>`;
      // 停留所検索へすぐ戻れる動線（2026-12-31 ユーザー指示）:
      // スクロールしても残る固定ヘッダーのタブ列先頭に置く。
      // 検索画面にはお気に入り・最近見た停留所も並ぶ
      let html = `<button class="chip" type="button" data-other-back="1" aria-label="停留所検索へ戻る（お気に入り・最近見た停留所）">← 検索</button>` +
        mkOther("summary", "まとめ") + mkOther("all", "すべて");
      // 桜町BT・熊本駅前ののりば別タブと同じ形で、ひとつの乗場に
      // 対してタブを1つずつ出す（乗場が1つの停留所でもその乗場の
      // タブを出す）。以前の「乗り場別」1タブに全ポールを縦積み
      // する形は、のりばごとのタブではなかった。降車専用の乗り場
      // は着便ONの時だけタブを出す（2026-12-27 ユーザー指示）。
      const poles = otherPoles();
      const visible = otherVisiblePoles();
      if (poles.length >= 1) {
        const labels = otherTabLabels(poles);
        for (const pole of visible) {
          html += mkOther("pole:" + pole.id, labels[pole.id]);
        }
        if (otherTab.startsWith("pole:") &&
            !visible.some((p) => "pole:" + p.id === otherTab)) {
          otherTab = "summary";
        }
      } else if (otherTab.startsWith("pole:") || otherTab === "poles") {
        otherTab = "summary";
      }
      el.innerHTML = html;
      for (const b of el.querySelectorAll("button")) {
        b.onclick = () => {
          if (Date.now() < suppressTabClickUntil) return;
          if (b.getAttribute("data-other-back")) {
            openStopSearch();
            return;
          }
          otherTab = b.getAttribute("data-other-tab");
          pendingAnchor = otherTab !== "summary";
          renderTabs(); render();
        };
      }
      updateTabScrollButtons();
      return;
    }
    if (!DATA) { el.innerHTML = ""; return; }
    const mk = (key, label) =>
      `<button class="chip${key === currentTab ? " active" : ""}" data-tab="${key}">${label}</button>`;
    let html = mk("summary", "まとめ") + mk("all", "すべて");
    const { visible: visiblePlatforms } = terminalPlatformInfo();
    if (currentTab.startsWith("pf") &&
        !visiblePlatforms.includes(currentTab.slice(2))) {
      currentTab = "summary";
    }
    for (const p of visiblePlatforms) html += mk("pf" + p, p + "番");
    el.innerHTML = html;
    for (const b of el.querySelectorAll("button")) {
      b.onclick = () => {
        if (Date.now() < suppressTabClickUntil) return;
        currentTab = b.getAttribute("data-tab");
        pendingAnchor = currentTab !== "summary";
        renderTabs(); render();
      };
    }
    updateTabScrollButtons();
  }
  function updateTabScrollButtons() {
    const el = $("tabs");
    const prev = $("tabs-prev"), next = $("tabs-next");
    if (!el || !prev || !next) return;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    prev.style.display = overflow ? "" : "none";
    next.style.display = overflow ? "" : "none";
    prev.disabled = el.scrollLeft <= 0;
    next.disabled = el.scrollLeft >= el.scrollWidth - el.clientWidth - 1;
  }
  function setupTabBar() {
    const el = $("tabs");
    let dragging = false, startX = 0, startScroll = 0, moved = false;
    el.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType !== "mouse") return;
      dragging = true; moved = false;
      startX = ev.clientX; startScroll = el.scrollLeft;
    });
    window.addEventListener("pointermove", (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - startX;
      if (Math.abs(dx) > 4) moved = true;
      if (moved) el.scrollLeft = startScroll - dx;
    });
    window.addEventListener("pointerup", () => {
      if (dragging && moved) suppressTabClickUntil = Date.now() + 200;
      dragging = false;
    });
    el.addEventListener("wheel", (ev) => {
      if (el.scrollWidth <= el.clientWidth) return;
      const delta = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
      const atStart = el.scrollLeft <= 0 && delta < 0;
      const atEnd = el.scrollLeft >= el.scrollWidth - el.clientWidth - 1 && delta > 0;
      if (atStart || atEnd) return; // 端ではページスクロールへ
      ev.preventDefault();
      el.scrollLeft += delta;
    }, { passive: false });
    el.addEventListener("scroll", updateTabScrollButtons);
    window.addEventListener("resize", updateTabScrollButtons);
    $("tabs-prev").onclick = () => el.scrollBy({ left: -160, behavior: "smooth" });
    $("tabs-next").onclick = () => el.scrollBy({ left: 160, behavior: "smooth" });
  }
  function renderLegendTerminal() {
    // 凡例・データ説明はタブで分ける（発車標／遅延ランキング）。
    // 共通クレジットと折りたたみ自体はフッターに常時置く
    const ranking = viewMode === "ranking";
    $("legend-board").style.display = ranking ? "none" : "";
    $("legend-ranking").style.display = ranking ? "" : "none";
    $("debug-note").style.display = ranking ? "none" : "";
    const feat = $("legend-featured");
    const common = "まとめタブで、{DESTS}へ降車できる次のバスと到着時刻を表示（基本は到着予測順2便。発車予測5分以内は全便。表示中より早く着く便があれば最速便を追加する場合あり。位置不明も2便に数え、発車時刻後は表示しません。予測はその停留所自身のRT予測がある場合のみ）。";
    if (viewMode === "other") {
      feat.innerHTML = "<strong>その他の停留所：</strong>" +
        escapeHtml("まとめは乗り場（ポール）ごとに分け、記号（A・B・C…。ポール2つの停留所で桜町バスターミナル・熊本駅前方面が判定できる場合は「上」「下」、ポールごとのタブでは「上り」「下り」。両方向とも中心経由で判定できない場合は桜町バスターミナルまでのバス停数が少ない方を上りとします。判定できない郊外同士・環状／循環などはA・Bのまま）と方向ラベル（その乗り場から出る当日便で最も多い経由地と最も多い行先。分岐が近く、その経由地を通らない路線もある場合は経由地2つ。分岐先の回廊が合流する主要バス停がある場合はその主要バス停で示します）で表示します。調べたバス停の乗り場から道のり500m以内にある他のバス停の乗り場のうち、調べたバス停を通らない路線がある乗り場を持つバス停も併せて表示し、そのバス停の乗り場は500mを超えるものも含めて全て出します。まとめではバス停名を見出しにして、その下に乗り場ごとの方面表示を並べます。すべてタブでは左端に、周辺バス停はバス停名（長い名前は略称）と乗り場を2段で出してバス停ごとに色分けし、調べたバス停（中心）はバス停名を出さず乗り場のみ（数字割り付けは大きな数字＋「のりば」、上り／下りは送り仮名付き、植木ＩＣ高速バス乗り場は「高速」、それ以外はアルファベットのみ）で示します。まとめタブの乗り場見出し（桜町バスターミナル・熊本駅前のレールと主な行先も含む）にも同じ表示を付けます。すべてタブで表示するバス停は一覧の上の凡例でオン／オフを切り替えられます（初期設定は中心バス停のみ表示、中心バス停はオフにできません）。すべてタブでは停留所見出しから表示バス停選択までを固定表示し、便一覧だけをスクロールさせます。表示オンのバス停を複数通る同じ便は1回だけ表示し、表示するバス停は原則中心バス停、中心を通らない便は表示オンの中で便の停車順で最初に通る方にします。同一名称のバス停でも固定して統合はしません（駅前・駅北口などの駅周辺、括弧書きで区別される停留所も同じです）。表示範囲は調べたバス停が中心で、例えばAB間300m・BC間400m・AC間650mの時はBで調べるとAとCも出ますが、Aで調べるとBだけでCは出ません。候補同士で、調べたバス停を通らない系統が近い候補でカバーできる候補は出しませんが、近い候補を通らない系統も持つ候補は併せて出します（例: 子飼橋で調べると薬園町と浄行寺の両方が出ます）。空港リムジン・都市間バスは併記の判定から除きますが、停車系統がそれらのみのバス停は、調べたバス停を通らない場合に併せて出します（例: 南小学校前で調べると西合志が出ます）。併記するバス停の乗り場には、調べたバス停の乗り場ごとの道のりを表示します（中心側も上り・下りで乗り場位置が離れている場合があるため。例: 上459m・下419m）。近隣バス停のまとめでは、調べたバス停を通る便は既定で省略し、通らない便を優先表示します（省略中の注記は省略した便が時系列で入る位置に塊ごとに置き、注記をタップすると表示でき、再度タップで省略に戻ります。乗り場別タブではその乗り場の全便を表示します）。道のりはOpenStreetMapの道路網で計算しています（© OpenStreetMap contributors、ODbL 1.0）。自作停留所（益城・人吉IC・八代IC・新八代駅東口）は併記の対象外です。桜町バスターミナル・熊本駅前ののりば別タブと同じように、ひとつの乗場に対してタブが1つずつあります（乗場が1つの停留所でもその乗場のタブがあります）。表示便数は表示する乗り場数で変わり、発車予測5分以内の便は枠を超えて全部出します。GTFSで乗り場番号が設定されている乗り場（水道町・上熊本駅前・水前寺駅通り・阿蘇くまもと空港など）は「1のりば」のように番号で表示します。降車専用・終点到着便は既定では出さず、件数注記の切替で「着」バッジ付きで表示できます。当日便が全て降車専用・終点到着の乗り場は、切替OFFではまとめのセクションも乗り場タブも出さず、ONで両方出します（桜町バスターミナル・熊本駅前も同じ）。植木ＩＣ・山鹿バスセンター・本渡バスセンター・南熊本駅前・南熊本はGTFSのポール配置が実際の乗り場配置と合わないため、実態の乗り場へ自作で再構成して表示します（植木ＩＣは桜町方面・山鹿方面の一般路線バスと高速バスの3乗り場、山鹿バスセンターは1〜5のりばで1・5のりばは降車専用、本渡バスセンターは1〜4のりばで4のりばは到着・天草産交方面、南熊本駅前と南熊本は共通の乗り場番号で南熊本駅前が1〜4のりば、南熊本が5〜6のりば）。便の振り分けは事業者・系統・行先・乗降区分によるため、実際の乗り場と異なる場合があります。停留所ページのタブ列先頭の「← 検索」やヘッダーの「その他の停留所」を押すと、停留所検索（お気に入り・最近見た停留所を含む）へすぐ戻れます。都市バスの第一環状線・中央環状線（一周する便）・島崎保田窪線（荒尾橋を通る便）・八王寺環状線は、運行経路に合わせて乗車位置で変わる行先表示にしています（環状線は先にある近い2地点を組み合わせた方面表示で、熊本駅止め便は熊本駅が入ると「止め」表示）。停留所検索の「現在位置から探す」「地図で位置を指定」では、基準位置から直線距離で近い順にバス停の発車案内を直接表示し、「続きへ」で次のバス停を追加します（距離は直線距離で、実際の歩行距離とは異なります。乗り場ごとの「経路」で基準位置からその乗り場へのGoogleマップ徒歩経路案内を開けます。位置情報は端末内だけで処理し、経路案内を開いた時だけ基準位置と乗り場の座標がGoogleへ渡ります。地図はOpenStreetMapのタイルを使っています（© OpenStreetMap contributors）。");
    } else if (currentStop === "100002") {
      feat.innerHTML = "<strong>主な行先への次のバス：</strong>" +
        escapeHtml(common.replace("{DESTS}", "熊本駅前・通町筋・熊本城・二の丸駐車場・阿蘇くまもと空港")) +
        escapeHtml("しろめぐりんは周遊後に桜町へ再停車するため、熊本駅行きは2回目、熊本城行きは1回目の停車が乗車機会です。");
    } else {
      feat.innerHTML = "<strong>主な行先への次のバス：</strong>" +
        escapeHtml(common.replace("{DESTS}", "桜町バスターミナル・通町筋・熊本城・二の丸駐車場・阿蘇くまもと空港"));
    }
    $("legend-transfer").style.display =
      viewMode === "stop" && currentStop === "100339" ? "" : "none";
    $("legend-continuation-wrap").style.display =
      viewMode === "stop" && currentStop === "100339" ? "" : "none";
    $("legend-kirishima").style.display =
      viewMode === "stop" && currentStop === "100002" ? "" : "none";
  }

  // --- 遅延実績ランキング表示 ---
  function fmtServiceDate(serviceDate) {
    if (!serviceDate) return "";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(serviceDate);
    if (!m) return serviceDate;
    const dow = ["日", "月", "火", "水", "木", "金", "土"][
      new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()];
    return `${+m[1]}年${+m[2]}月${+m[3]}日（${dow}）`;
  }
  // 便タップ詳細: スペース版と同じモーダル表示（2026-12-18
  // ユーザー指示でスペース版に統一）。固定ヘッダー（順位・事業者・
  // 系統・運行中／始発→終点／日付・営業所・車両番号・最大遅れ・
  // 「最大遅れ地点へ」）＋スクロール領域（説明文＋停留所／定刻／
  // 通過／遅れの表）。順位・系統・始発終着・最大遅れは便行
  // スナップショット値、運行中・車両・営業所は詳細レスポンス優先。
  // 代表実績は最大遅れと同基準（原則発車、降車専用停留所と終点は
  // 到着）で発／着を併記する。最大増加区間は左端の赤帯＋始点の
  // 「→」／終点の「最大増加+○分」チップ（同点最大の全区間を同じ
  // ように強調。便行の「他全○ヶ所」ルールは各停詳細には適用
  // しない。始発発車時点で最大の区間は始発に表示）。最大遅れ地点は
  // 背景強調＋チップ。チップは固定順で該当するものを全て停留所名の
  // 横に並べる。未観測停留所は通過・遅れとも「—」（推定で埋め
  // ない）。運行中便は観測済みまで実績、未通過は定刻のみ（予測
  // なし）。当日分は15秒ごとに再取得する。
  function rankingDetailDelayHtml(min, cls) {
    if (!Number.isFinite(min)) return "";
    if (min > 0) {
      const tc = tierClass(min);
      return `<span class="${tc ? "delay-chip " + tc : "delay-plain"} ${cls} tnum">${min}分遅れ</span>`;
    }
    if (min < 0) {
      return `<span class="rank-detail-early ${cls} tnum">${-min}分早い</span>`;
    }
    return `<span class="rank-detail-ontime ${cls}">定刻</span>`;
  }
  function rankingDetailPanelHtml(sel) {
    const e = sel.entry;
    const serviceDate = sel.serviceDate;
    let cached = rankingDetailCache.get(sel.key);
    if (!cached) {
      loadRankingDetail(serviceDate, e.id);
      cached = { status: "loading", detail: null };
    }
    const d = cached.status === "ok" ? cached.detail : null;
    const stops = d && Array.isArray(d.stops) ? d.stops : [];
    const maxStop = stops.find((st) => st.max) || null;
    const office = d ? (d.office || null) : (e.office || null);
    const running = d ? !!d.running : !!e.running;
    const vehicleLabel = d ? d.vehicleLabel : null;
    const maxDelayMin = Number.isFinite(e.maxDelayMin)
      ? e.maxDelayMin : (d ? d.maxDelayMin : null);
    const maxKind = maxStop ? maxStop.kind : e.maxKind;
    const pseudoStop = stops.find((st) => st.pseudo) || null;
    const maxPseudo = !!(e.maxPseudo ||
      (maxStop && maxStop.pseudo));
    const metaParts = [
      `<span class="tnum">${escapeHtml(fmtServiceDate(serviceDate))}</span>`,
    ];
    if (office && office !== opName(e.op)) {
      metaParts.push(
        `<span>営業所 <strong class="rank-detail-office">${escapeHtml(office)}</strong></span>`);
    }
    metaParts.push(vehicleLabel
      ? `<span>車両番号 <span class="tnum">${escapeHtml(vehicleLabel)}</span></span>`
      : `<span>車両番号 不明</span>`);
    metaParts.push(
      `<span>最大遅れ：${rankingDetailDelayHtml(maxDelayMin, "rank-detail-max-chip")} ` +
      `<strong class="rank-detail-max-stop">${escapeHtml(e.maxStop || (maxStop && maxStop.name) || "")}</strong> ` +
      `定刻<span class="tnum">${fmtTime(e.maxStopSched ?? (maxStop && maxStop.sched))}</span>${maxKind === "arr" ? "着" : "発"}` +
      (maxPseudo && pseudoStop && Number.isFinite(pseudoStop.actual)
        ? `（終点到着みなし<span class="tnum">${fmtTime(pseudoStop.actual)}</span>）`
        : "") +
      `</span>`);
    if (maxStop) {
      metaParts.push(
        `<button class="rank-detail-jump" data-rank-detail-jump="1" type="button">最大遅れ地点へ</button>`);
    }
    const head = `<div class="rank-detail-head">` +
      `<div class="rank-detail-top">` +
        `<span class="rank-detail-rank tnum">${sel.rank}位</span>` +
        opChip(e.op, false, "rank-detail-op") +
        (e.route
          ? `<span class="route-chip rank-detail-route">${escapeHtml(e.route)}</span>`
          : "") +
        (running
          ? `<span class="rank-detail-running">運行中</span>` : "") +
        `<button class="rank-detail-close" data-rank-detail-close="1" type="button">閉じる</button>` +
      `</div>` +
      `<div class="rank-detail-title">` +
        `<strong>${escapeHtml(e.origin || "")}</strong> ` +
        `<span class="rank-detail-nowrap"><span class="tnum">${fmtTime(e.originTime)}</span>発</span> → ` +
        `<strong>${escapeHtml(e.dest || "")}</strong> ` +
        `<span class="rank-detail-nowrap"><span class="tnum">${fmtTime(e.destTime)}</span>着</span>` +
      `</div>` +
      `<div class="rank-detail-meta">${metaParts.join(" ")}</div>` +
      `</div>`;
    const wrap = (body) =>
      head + `<div class="rank-detail-scroll">${body}</div>`;
    if (cached.status === "loading") {
      return wrap(
        `<div class="rank-detail-note">各停留所の実績を読み込み中…</div>`);
    }
    if (cached.status === "notfound") {
      return wrap(
        `<div class="rank-detail-note">この便の各停留所情報は取得できませんでした。</div>`);
    }
    if (cached.status === "unavailable") {
      // 各停実績なし（記録開始前等）は説明文のみで表・ボタンなし
      const msg = serviceDate < "2026-12-14"
        ? "この日は各停実績の記録開始前のため、各停留所の通過時刻・遅れはありません。"
        : "この便の各停実績は記録されていません（記録開始前に終了した便など）。";
      return wrap(
        `<div class="rank-detail-explain"><p><strong>${msg}</strong></p></div>`);
    }
    if (!d) {
      return wrap(
        `<div class="rank-detail-note">各停留所の実績を読み込めませんでした。` +
        `<button class="rank-detail-retry" data-rank-detail-retry="1" type="button">再読み込み</button></div>`);
    }
    if (!stops.length) {
      return wrap(
        `<div class="rank-detail-note">この便の各停留所情報は取得できませんでした。</div>`);
    }
    const incMin = Number.isFinite(d.incMin) ? d.incMin : e.incMin;
    const hasInc = Number.isFinite(incMin) && incMin > 0 &&
      stops.some((st) => st.inc);
    const anomalies = (Array.isArray(d.anomalies) && d.anomalies.length)
      ? d.anomalies
      : (Array.isArray(e.anomalies) ? e.anomalies.map((a) => ({
          ...a,
          // 便行スナップショットの時刻はunix秒。運行日00:00からの
          // 秒へ直す（詳細レスポンスの anomalies は変換済み）
          time: Number.isFinite(a.time)
            ? a.time - dayStartUnix(serviceDate) : null,
          endTime: Number.isFinite(a.endTime)
            ? a.endTime - dayStartUnix(serviceDate) : null,
        })) : []);
    const explain = [];
    explain.push(running
      ? "時刻は発車（降車専用・終点は到着）。未観測は定刻のみ（運行中は観測済みまで・予測なし）。"
      : "時刻は発車（降車専用・終点は到着）。未観測は定刻のみ。");
    if (hasInc) {
      explain.push("赤帯＝最大増加区間（同点全区間・「→」から次停留所へ、始発時点は始発に表示）／背景＝最大遅れ地点。");
    }
    if (d.shiftCorrected || e.shiftCorrected) {
      const fromTime = Number.isFinite(d.shiftFromOriginTime)
        ? d.shiftFromOriginTime : e.shiftFromOriginTime;
      explain.push(
        `1便ずれ修正${(d.shiftProvisional || e.shiftProvisional) ? "（暫定）" : ""}：元データでは${fmtTime(fromTime)}発の便として記録された実績ですが、始発・次停留所の実績が次便の定刻に一致し、吸収境界の便が未観測のため、便の紐付けが1便ずれているとみなして${fmtTime(e.originTime)}発の便の実績として付け替え、定刻・遅れを付け替え先で計算しています。`);
    }
    if (stops.some((st) => st.earlyPseudo)) {
      explain.push("「みなし早着」は、公式フィードの実績が定刻に張り付いていても車両位置が定刻前に停留所より先にあったため、その位置時刻を通過時刻とみなして計算した停留所です。実際の通過はこれより前です。");
    }
    if (anomalies.length) {
      const basis = (src) => src === "pos"
        ? "位置記録で裏取りして判定"
        : src === "stamp"
          ? "同一秒刻印で判定"
          : src === "incident"
            ? "2026年12月23日のバスロケサーバー不調への特別処理で無効化"
          : src === "restamp"
            ? "保存済み各停実績（秒）から同一秒刻印で再判定"
          : "旧仕様で判定（秒未保存のため再判定不可）";
      const notes = anomalies.map((a) => {
        const excluded = stops.filter((st) => st.anomaly &&
          (!Number.isFinite(a.fs) || st.seq >= a.fs) &&
          (!Number.isFinite(a.ts) || st.seq <= a.ts));
        const exCount = excluded.length ||
          Math.max(0, (a.count || 0) - (a.lastCounted ? 1 : 0));
        const exFrom = excluded.length ? excluded[0].name : (a.from || "");
        const exTo = excluded.length
          ? excluded[excluded.length - 1].name : (a.to || "");
        const when = Number.isFinite(a.time)
          ? (Number.isFinite(a.endTime) && a.endTime !== a.time
            ? `${fmtTime(a.time)}〜${fmtTime(a.endTime)}`
            : fmtTime(a.time))
          : "";
        let note = `<strong>${escapeHtml(exFrom)}</strong>〜` +
          `<strong>${escapeHtml(exTo)}</strong>の${exCount}停留所・` +
          `実績時刻 ${when}（${basis(a.source)}`;
        if (a.lastCounted) {
          const rec = stops.find((st) => st.seq === a.ts) ||
            stops.find((st) => st.anomalyEnd);
          note += `。最後の<strong>${escapeHtml(rec ? rec.name : (a.to || ""))}</strong>は正常に戻った実績として集計`;
        }
        return note + "）";
      });
      explain.push(
        `実績異常区間 ${notes.join("、")} の停留所にチップ表示。` +
        `除外した実績は計算対象外です。` +
        (((e.terminusInvalid && !e.running) ||
            stops.some((st) => st.invalid &&
              Number.isFinite(st.actual)))
          ? "終点到着実績も無効化しています。" : ""));
    } else if (stops.some((st) => st.invalid &&
        Number.isFinite(st.actual))) {
      explain.push("終点到着実績は、刻印時刻の車両位置が終点バス停近くになく、終点到着後の到着前・回送後の測定とみられるため無効化しています（位置記録で判定できない場合は、ひとつ前からの所要が定刻に対して極端に長い場合のみ無効化します）。最大遅れ・最大増加はひとつ前までの実績で計算しています。");
    }
    const rows = stops.map((st, i) => {
      const kindLabel = st.kind === "arr" ? "着" : "発";
      const actual = Number.isFinite(st.actual)
        ? `<span class="tnum">${fmtTime(st.actual)}</span>`
        : `<span class="rank-detail-none">—</span>`;
      const delay = Number.isFinite(st.delayMin)
        ? rankingDetailDelayHtml(st.delayMin, "rank-detail-delay")
        : `<span class="rank-detail-none">—</span>`;
      // チップは固定順で該当するものを全て停留所名の横に並べる
      const chips = [];
      const chip = (cls, label, title) =>
        `<span class="rank-detail-chip ${cls}"${title ? ` title="${escapeHtml(title)}"` : ""}>${label}</span>`;
      if (i === 0) chips.push(chip("rank-detail-chip-origin", "始発"));
      if (i === stops.length - 1 && stops.length > 1) {
        chips.push(chip("rank-detail-chip-terminus", "終点"));
      }
      if (st.max) {
        chips.push(chip("rank-detail-chip-max", "最大遅れ"));
      }
      if (st.incOrigin) {
        chips.push(chip("rank-detail-chip-inc", `最大増加+${incMin}分`,
          "始発発車時点で最大増加になりました"));
      } else if (st.incEnd) {
        chips.push(chip("rank-detail-chip-inc", `最大増加+${incMin}分`,
          "最大増加区間の終点側の停留所です"));
      }
      if (st.incStart && !st.incOrigin) {
        chips.push(chip("rank-detail-chip-inc", "→",
          "最大増加区間はこの停留所から次の停留所までです"));
      }
      if (st.anomaly) {
        chips.push(chip("rank-detail-chip-rt", "異常区間・除外",
          "実績異常区間（一括刻印の証拠がある実績・最大遅れ／最大増加の計算対象外）"));
      }
      if (st.anomalyEnd) {
        chips.push(chip("rank-detail-chip-rt", "異常区間末・集計対象",
          "実績異常区間の最後の停留所（正常に戻った実績として最大遅れ／最大増加の計算対象）"));
      }
      if (st.invalid && Number.isFinite(st.actual)) {
        chips.push(chip("rank-detail-chip-rt", "終点実績無効化・除外",
          "終点到着実績は無効化（最大遅れ／最大増加の計算対象外）"));
      }
      const isPseudo = st.pseudo ||
        (i === stops.length - 1 && e.terminusPseudo && !st.invalid);
      if (isPseudo) {
        chips.push(chip("rank-detail-chip-pseudo", "みなし終点到着",
          "みなし終点到着（ひとつ前通過記録あり。最後に観測した運行中の時刻と、ひとつ前実績＋同区間観測所要時間の最小値のうち大きい方の値）"));
      }
      if (st.earlyPseudo) {
        chips.push(chip("rank-detail-chip-pseudo", "みなし早着",
          "車両位置が定刻前に停留所より先にあったため、その位置時刻を通過時刻とみなして計算。実際の通過はこれより前"));
      }
      if (isPseudo && Number.isFinite(st.excludedActual)) {
        chips.push(chip("rank-detail-chip-rt",
          `実績${fmtTime(st.excludedActual)}除外`,
          "終点到着実績は除外し（巻き戻り、または刻印時刻の車両位置が終点近くになかったため）、最後に観測した運行中の時刻を到着とみなしています"));
      }
      if (st.rollback && !Number.isFinite(st.excludedActual)) {
        {
          chips.push(chip("rank-detail-chip-rt", "巻き戻り・除外",
            "通過時刻が前停留所より早いため最大遅れ／最大増加の計算から除外"));
        }
      }
      const strong = i === 0 || i === stops.length - 1 || st.max;
      return `<div class="rank-detail-row${st.max ? " rank-detail-max" : ""}${st.inc ? " rank-detail-inc" : ""}">` +
        `<span class="rank-detail-stop">` +
        `<span class="${strong ? "rank-detail-stop-strong" : "rank-detail-stop-name"}">${escapeHtml(st.name || "")}</span>` +
        chips.join("") +
        `</span>` +
        `<span class="rank-detail-sched tnum">${fmtTime(st.sched)}<span class="rank-detail-kind">${kindLabel}</span></span>` +
        `<span class="rank-detail-actual">${actual}</span>` +
        `<span class="rank-detail-delaycell">${delay}</span>` +
        `</div>`;
    }).join("");
    return wrap(
      `<div class="rank-detail-explain">` +
      explain.map((t) => `<p>${t}</p>`).join("") +
      `</div>` +
      `<div class="rank-detail-row rank-detail-cols"><span>停留所</span><span>定刻</span><span>通過</span><span>遅れ</span></div>` +
      rows);
  }
  // 詳細パネルの再描画。preserveScroll の場合はオーバーレイの
  // スクロール位置を保つ（当日分の取り直しで位置を失わないため）
  function renderRankingDetailPanel(preserveScroll) {
    if (!rankingDetailSelection) return;
    const panel = $("detail-panel");
    const scroller = panel.querySelector(".rank-detail-scroll");
    const top = preserveScroll && scroller ? scroller.scrollTop : 0;
    panel.classList.add("rank-detail-panel");
    panel.innerHTML =
      rankingDetailPanelHtml(rankingDetailSelection);
    bindRankingDetailButtons();
    const next = panel.querySelector(".rank-detail-scroll");
    if (next) next.scrollTop = top;
  }
  function openRankingDetail(key) {
    const sel = rankingEntryByKey.get(key);
    if (!sel) return;
    detailKey = null;
    rankingDetailSelection = sel;
    const cached = rankingDetailCache.get(key);
    if (!cached || cached.status === "error") {
      rankingDetailCache.delete(key);
      loadRankingDetail(sel.serviceDate, sel.entry.id);
    }
    renderRankingDetailPanel(false);
    $("detail-overlay").classList.add("open");
    $("detail-overlay").classList.add("rank-detail-open");
    document.body.style.overflow = "hidden";
    // 当日分は15秒ごとに再取得して運行中便に追随する
    if (rankingDetailTimer) clearInterval(rankingDetailTimer);
    rankingDetailTimer = null;
    if (sel.serviceDate === currentServiceDateStr()) {
      rankingDetailTimer = setInterval(() => {
        if (!rankingDetailSelection || document.hidden) return;
        loadRankingDetail(rankingDetailSelection.serviceDate,
          rankingDetailSelection.entry.id, true);
      }, 15000);
    }
  }
  function bindRankingDetailButtons() {
    const panel = $("detail-panel");
    const closeBtn = panel.querySelector("[data-rank-detail-close]");
    if (closeBtn) closeBtn.onclick = closeDetail;
    const retryBtn = panel.querySelector("[data-rank-detail-retry]");
    if (retryBtn && rankingDetailSelection) {
      retryBtn.onclick = () => {
        rankingDetailCache.delete(rankingDetailSelection.key);
        loadRankingDetail(rankingDetailSelection.serviceDate,
          rankingDetailSelection.entry.id);
        renderRankingDetailPanel(false);
      };
    }
    const jumpBtn = panel.querySelector("[data-rank-detail-jump]");
    if (jumpBtn) {
      jumpBtn.onclick = () => {
        const target = panel.querySelector(".rank-detail-max");
        if (target) {
          target.scrollIntoView({ behavior: "auto", block: "center" });
        }
      };
    }
  }
  function rankingEntryHtml(e, rank, serviceDate, sectionMetric) {
    // 3行構成: 1行目 順位・運行会社・系統番号・始発→終点（マーキーなし、
    // 横幅が足りなければ改行）／2行目 遅れ分数＋最大遅れ地点／3行目
    // 最大増加（ある場合のみ）。運行中便は現在の遅れ分数の後で必ず
    // 改行し、遅れ分数＋最大遅れ地点は次の行から始める。
    // 実績異常区間除外の詳細は初期非表示で、バッジのタップで開閉する
    const headLine = [];
    const maxLine = [];
    let anomalyHtml = "";
    const anomalies = (Array.isArray(e.anomalies) && e.anomalies.length)
      ? e.anomalies : (e.anomaly ? [e.anomaly] : []);
    if (anomalies.length) {
      const key = `${serviceDate || ""}|${e.id || ""}`;
      const open = rankingAnomalyOpen.has(key);
      const details = anomalies.map((a) => {
        const when = a.endTime && a.endTime !== a.time
          ? `${fmtJstMonthDayTime(a.time * 1000)}〜${fmtJstMonthDayTime(a.endTime * 1000)}`
          : fmtJstMonthDayTime(a.time * 1000);
        const how = a.source === "pos"
          ? "通過実績が車両の位置記録と合わない"
          : a.source === "win"
            ? "通過実績が短時間に集中している（旧条件で判定）"
            : "通過実績が秒まで同じ時刻に刻印されるなど、一括刻印とみられる形で記録されている";
        if (a.source === "incident") {
          return `${a.from || ""}〜${a.to || ""}の${a.count}停留所は、2026年12月23日のバスロケサーバー不調による一斉刻印のため、同日だけの特別処理として、明らかに正常と思われる実績（遅れ15分以内で前後と連続する実績など）以外を無効化して除いて計算（09:10までのデータが対象で、異常な遅れのまま09:10を跨いだ区間も除き、同日の一括刻印区間は区間の最後の停留所も除きます。前日までの確定分は変更していません）`;
        }
        if (Number.isFinite(a.invalidUntil)) {
          return `${a.from || ""}〜${a.to || ""}の${a.count}停留所は${how}（${when}）ため、異常区間の開始以降で一斉刻印の時刻までの実績を異常として除いて計算（2026年12月23〜25日の旧計算。区間より前と、それより後の実績は通常どおり）`;
        }
        return a.lastCounted
          ? `${a.from || ""}〜${a.to || ""}の${a.count}停留所は${how}（${when}）ため、最後の${a.to || ""}だけ正常な実績として数え、それより前を除いて計算（前後の実績は通常どおり）`
          : `${a.from || ""}〜${a.to || ""}の${a.count}停留所は${how}（${when}）ため、その区間だけ除いて計算（前後の実績は通常どおり）`;
      }).join("。");
      const termNote = e.terminusInvalid && !e.running
        ? "。終点到着実績も除外（異常区間の影響、または刻印時刻の車両位置が終点バス停近くになく到着前・回送後の測定とみられるため。位置記録で判定できない場合はひとつ前からの所要が極端に長い場合のみ）"
        : "";
      anomalyHtml =
        `<div class="rank-sub">` +
        `<button class="rank-ref-badge" data-rank-anomaly="${escapeHtml(key)}" type="button" aria-expanded="${open}">実績異常区間を除外 ${open ? "△" : "▽"}</button>` +
        `</div>` +
        (open
          ? `<div class="rank-sub"><span>${escapeHtml(details + termNote)}</span></div>`
          : "");
    } else if (e.terminusInvalid && !e.running) {
      anomalyHtml =
        `<div class="rank-sub">終点到着実績を除外（刻印時刻の車両位置が終点バス停近くになく、到着前・回送後の測定とみられるため。位置記録で判定できない場合はひとつ前からの所要が極端に長い場合のみ）</div>`;
    }
    if (e.running) headLine.push(`<span class="rank-running">運行中</span>`);
    if (e.running && e.nextStop) {
      const cur = Number.isFinite(e.currentDelayMin)
        ? `・現在${delayLabel(e.currentDelayMin)}` : "";
      headLine.push(`<span>次は${escapeHtml(e.nextStop)}${cur}</span>`);
    }
    const sectionApplied = !!(sectionMetric && rankingSectionApplied);
    const tc = tierClass(e.maxDelayMin);
    maxLine.push(`<span class="${tc ? "delay-chip " + tc : "delay-plain"} rank-delay">${delayLabel(e.maxDelayMin)}</span>`);
    const kindLabel = e.maxKind === "arr" ? "着" : "発";
    maxLine.push(`<span>${sectionApplied ? "全区間最大遅れ" : "最大遅れ"}：${escapeHtml(e.maxStop || "")} 定刻<span class="tnum">${fmtTime(e.maxStopSched)}</span>${kindLabel}${e.maxPseudo ? "（最後に観測した運行中の時刻を到着とみなして計算）" : ""}${e.maxEarlyPseudo ? "（みなし早着で計算）" : ""}</span>`);
    // 最大増加（始発発車遅れも候補として競わせ済み）。同点最大が
    // 2ヶ所なら両区間を載せ、3ヶ所以上なら先頭1ヶ所だけを載せて
    // 改行し「他全○ヶ所」と表記する
    const incCount = rankingIncCount(e);
    const incLines = rankingIncDisplaySegments(e).map((seg) => {
      if (seg.origin) {
        return `<span>${sectionApplied ? "全区間最大増加" : "最大増加"}：始発${escapeHtml(seg.to)}発車時点で<span class="tnum">+${e.incMin}分</span>（定刻比）</span>`;
      }
      const schedDur = fmtRankingSchedDuration(seg.schedSec);
      return `<span>${sectionApplied ? "全区間最大増加" : "最大増加"}：${escapeHtml(seg.from || "")}→${escapeHtml(seg.to)} <span class="tnum">+${e.incMin}分</span>${schedDur ? `（定刻<span class="tnum">${schedDur}</span>）` : ""}${seg.pseudo && !e.maxPseudo ? "（終点は最後に観測した運行中の時刻を到着とみなして計算）" : ""}${seg.earlyPseudo ? "（みなし早着で計算）" : ""}</span>`;
    });
    if (incCount >= 3) {
      incLines.push(`<span>他全${incCount}ヶ所</span>`);
    }
    const auxCls = sectionApplied ? " rank-sub-aux" : "";
    const incHtml = incLines
      .map((line) => `<div class="rank-sub${auxCls}">${line}</div>`).join("");
    // 区間フィルター適用中の区間実績。着目点は区間内の遅れ増加と
    // 区間内の所要時間なので、主指標として便行の先頭側に大きく出し、
    // 便全体の最大遅れ・最大増加は補助情報として後に小さく出す。
    let sectionHtml = "";
    if (sectionMetric && rankingSectionApplied) {
      const m = sectionMetric;
      if (Number.isFinite(m.sectionDelayMin)) {
        const travelMin = Math.round(m.travelSec / 60);
        const schedTravel = fmtRankingSchedDuration(m.schedTravelSec);
        const secTc = tierClass(m.sectionDelayMin);
        const secDelayLabel = m.sectionDelayMin > 0
          ? `区間遅れ増加 +${m.sectionDelayMin}分`
          : m.sectionDelayMin < 0
            ? `区間遅れ増加 ${m.sectionDelayMin}分（回復）`
            : "区間遅れ増加 ±0分";
        sectionHtml =
          `<div class="rank-sub rank-section-main">` +
          `<span class="${secTc ? "delay-chip " + secTc : "delay-plain"} rank-delay">${secDelayLabel}</span>` +
          `<span class="rank-section-travel">区間所要 ${travelMin}分${schedTravel ? `（定刻${schedTravel}）` : ""}</span>` +
          `</div>` +
          `<div class="rank-sub"><span>${escapeHtml(rankingSectionApplied.from)} 定刻<span class="tnum">${fmtTime(m.fromSched)}</span>${m.fromKind === "arr" ? "着" : "発"}→実績<span class="tnum">${fmtTime(m.fromActual)}</span>（${m.fromDelayMin < 0 ? `${-m.fromDelayMin}分早い` : delayLabel(m.fromDelayMin)}）→ ${escapeHtml(rankingSectionApplied.to)} 定刻<span class="tnum">${fmtTime(m.toSched)}</span>${m.toKind === "arr" ? "着" : "発"}→実績<span class="tnum">${fmtTime(m.toActual)}</span>（${m.toDelayMin < 0 ? `${-m.toDelayMin}分早い` : delayLabel(m.toDelayMin)}）${m.toPseudo ? "（終点はみなし到着）" : ""}${m.fromEarlyPseudo || m.toEarlyPseudo ? "（みなし早着含む）" : ""}</span></div>`;
      } else {
        sectionHtml = `<div class="rank-sub rank-section-main"><span>区間：${escapeHtml(rankingSectionApplied.from)}→${escapeHtml(rankingSectionApplied.to)} 区間実績なし（未観測・異常区間等のため）</span></div>`;
      }
    }
    const shiftHtml = e.shiftCorrected
      ? `<div class="rank-sub"><span class="rank-ref-badge">1便ずれ修正${e.shiftProvisional ? "（暫定）" : ""}</span>` +
        `<span>元データの${escapeHtml(e.origin || "")} <span class="tnum">${fmtTime(e.shiftFromOriginTime)}</span>発の実績を次便 <span class="tnum">${fmtTime(e.originTime)}</span>発へ付け替え${e.shiftIncUnknown ? "。各停実績が無いため最大増加は表示しません" : ""}</span></div>`
      : "";
    const detailKey = `${serviceDate || ""}|${e.id || ""}`;
    rankingEntryByKey.set(detailKey, { key: detailKey, entry: e, rank, serviceDate });
    return `<div class="rank-row rank-row-tap" data-rank-trip="${escapeHtml(detailKey)}" data-rank-trip-date="${escapeHtml(serviceDate || "")}" data-rank-trip-id="${escapeHtml(e.id || "")}" title="タップで各停留所の定刻・通過時刻・遅れを表示">` +
      `<div class="rank-main">` +
        `<span class="rank-no tnum">${rank}</span>` +
        opChip(e.op, true) +
        (e.route ? `<span class="route-chip rank-route">${escapeHtml(e.route)}</span>` : "") +
        // バス停名は太字、時刻は標準表示。マーキーは使わず改行する
        `<span class="rank-line">` +
        `<span class="rank-stop">${escapeHtml(e.origin || "")}</span> <span class="tnum">${fmtTime(e.originTime)}</span>発 → ` +
        `<span class="rank-stop">${escapeHtml(e.dest || "")}</span> <span class="tnum">${fmtTime(e.destTime)}</span>着` +
        `</span>` +
      `</div>` +
      anomalyHtml +
      shiftHtml +
      // 運行中便は現在の遅れ分数の後で改行（headLine と maxLine を別行に）。
      // 運行中でない便は従来どおり1行にまとめる
      sectionHtml +
      (e.running
        ? `<div class="rank-sub">${headLine.join("")}</div>` +
          `<div class="rank-sub${auxCls}">${maxLine.join("")}</div>`
        : `<div class="rank-sub${auxCls}">${headLine.concat(maxLine).join("")}</div>`) +
      incHtml +
      `<div class="rank-sub"><button class="rank-ref-badge" data-rank-detail-toggle="${escapeHtml(detailKey)}" type="button">各停実績</button></div>` +
    `</div>`;
  }
  function rankingAggHtml(title, groups, isRoute, id) {
    if (!groups.length) return "";
    const rows = groups.map((g) => {
      const name = isRoute
        ? `${g.route ? `<span class="route-chip rank-route">${escapeHtml(g.route)}</span>` : ""}<span class="rank-op-mini">${escapeHtml(opShort(g.op))}</span>`
        : `${opChip(g.op, true)}<span class="rank-agg-name">${escapeHtml(opName(g.op))}</span>`;
      const worstTc = tierClass(g.worst);
      return `<div class="rank-agg-row">` +
        `<span class="rank-agg-route">${name}</span>` +
        `<span class="tnum">${g.count.toLocaleString("ja-JP")}便</span>` +
        `<span class="tnum">${g.avgMax.toFixed(1)}分</span>` +
        `<span class="tnum">${(g.delay5Rate * 100).toFixed(1)}%</span>` +
        `<span class="tnum ${worstTc} rank-worst">${g.worst}分</span>` +
      `</div>`;
    }).join("");
    return `<div class="rank-agg" id="${id}"><h3>${title}</h3>` +
      `<div class="rank-agg-row rank-agg-head"><span>${isRoute ? "系統" : "事業者"}</span><span>便数</span><span>平均最大遅れ</span><span>5分以上率</span><span>ワースト</span></div>` +
      rows + `</div>`;
  }
  // 説明書き（対象範囲・定義・便数の注記・集計開始時刻など）は
  // 初期状態で折りたたみ、タップで開く。日付と「○○時点」は常時表示。
  function rankingExplainHtml(view) {
    const notes = [];
    notes.push("対象は4事業者（産交・電鉄・熊本バス・都市バス）フィード全便で、桜町BT・熊本駅前を通らない便も含みます。実績を観測できた便だけが対象です。");
    notes.push("最大遅れは各停発車実績と定刻の差の最大（降車専用・終点は到着実績）。観測できた範囲での最大で、未観測区間は含みません。予測時刻が過ぎただけでは実績にせず、車両が停留所を通過したこと（後続停留所への進行・車両位置・便の終了確認）で裏取りでき、時刻順が矛盾しない停留所だけを実績として数えます。裏取りできない停留所は未観測として扱います。運行中は途中経過です。");
    notes.push("終点前に運行情報から消えた便は、終点のひとつ前を通過した記録がある場合に限り、最後に観測した運行中時刻と、ひとつ前実績にその日の同区間（他路線含む）で実際に観測された所要時間の最小値を加えた時刻のうち大きい方を終点到着とみなし、最大遅れ・最大増加の候補に含めます（同区間観測値が無い場合は最後に観測した時刻のみ。中央値等では遅れを過大評価し得るため最小値）。ひとつ前の通過記録が無い便はデータ欠測扱いで適用せず、観測済み実績のみで計算します（終点行は未観測表示）。下限適用後も終点定刻より15分以上早い便は途中消失とみなして適用しません。運休便と異常区間で終点実績を除外した便には適用しません（刻印時刻の車両位置が終点近くになく到着前・回送後の刻印と分かった便は、刻印実績を除外したうえでみなし終点到着を適用します）。ひとつ前必須は過去日にも適用するため、2026年12月19日の変更を境にみなし終点の件数は減ります。2026年12月24日より前の運行日は、従来の距離補正を含めた確定当時の計算のままです。");
    notes.push("都市間バス・空港リムジンバスの降車専用停では、公式フィードの実績が定刻より早い時刻を返さず定刻に張り付くため、早着・定刻前発車も定刻表示になる場合があります。車両位置が定刻前に停留所より先にあったことが座標で示せる場合は、その位置時刻を通過時刻とみなして計算します（みなし早着）。位置時刻は実際の通過より後なので、早着を過小評価する安全側です。異常区間・巻き戻り・運休の停留所には適用せず、過去日には遡って適用できません。");
    notes.push("最大増加は遅れが最も増えた区間と増加分（定刻所要時間併記）。各停の遅れは発車実績、降車専用・終点は到着実績。始発発車時の遅れも候補。同点2ヶ所は両方、3ヶ所以上は先頭1ヶ所＋改行「他全○ヶ所」。追加前の過去日は先頭区間のみ保存のため他区間は出ません（当日分は各停実績から補います）。");
    notes.push("運行中便は次停と現在遅れ（直近通過実績）も表示。終点到着済みは運行中とみなさず、過去日・確定日は表示しません。");
    notes.push("便別一覧は定刻・早着便含む観測全便を最大遅れ降順（同点は始発時刻順）。実績が1度も取れなかった便は対象外。系統別・事業者別集計（平均最大遅れ・5分以上率・ワースト）も観測全便が母数です。");
    notes.push("実績異常区間は欠測で実際と異なる時刻に刻印された場合の対策です。一括刻印の証拠（秒まで同一時刻、間隔に対してあり得ない速さなど）があり定刻合計3分以上の区間（始発と次停留所、終点直前と終点の2停だけの刻印も含む）が検知された便は、異常区間そのものだけを除外し、区間の最後の停留所は正常に戻った実績として数えます（区間が終点直前・終点まで及ぶ場合は最後まで除外。始発と次停留所の2停刻印は始発だけ除外、終点直前と終点の2停刻印は2停とも除外）。最大増加は異常区間をまたいで判定しませんが、区間末から次停留所の区間は候補になります。証拠に届かない形でも位置記録がその時刻に停留所近くでなかったことを示せば同じく除外します。終点付近の末尾停留所がまとめて極端に遅れて刻印された便も、位置記録で車両が刻印より前に終点へ着いていたことが示せる場合だけ、その末尾停留所を除外します。終点到着が異常実績から約3分以内なら終点実績も除外します。残る実績がある便は通常どおり含め（バッジ詳細はタップ時）、無い便は対象外で件数のみ注記します。予測時刻が過ぎた時点で実績として数えた停留所にラベルが付き、後から実際の通過時刻へ修正された場合は、現在の実績で再判定して区間を縮小・取り消しして回復します。当日蓄積分は再判定して修復し、過去確定分は変更前計算のままです。");
    notes.push("2026年12月23日はバスロケサーバーの不調で一斉刻印が起き、元データ（GTFS-RT）の異常が9時過ぎまで続いたため、同日だけの特別処理として、同日09:10までのデータ（定刻または通過実績が09:10以前の停留所）は明らかに正常と思われる実績以外を全て無効化しています。明らかに正常とは、遅れ15分以内で、一括刻印の証拠が無く、前後の停留所と通過時刻・遅れの増減が連続し、単独の突出でない実績です。異常な遅れのまま09:10を跨いだ区間は跨いだ先も無効化し、同日の一括刻印区間は区間の最後の停留所も除外します。正常な区間から遅れが増えて跨いだ便は通常どおり数えます。前日までの確定分は変更していません。通常日は異常区間だけを除外して区間末を数え、実際の通過時刻を異常扱いしません。");
    notes.push("1便ずれ修正：同じ系統・始発地で連続する便の始発・次停留所の実績が次便の定刻に一致し、最後の付け替え先の便が未観測（吸収境界）で正常に戻る形は、元データで車両実績の便紐付けが1便ずれているとみなし、実績を1便あとの便へ付け替えて最大遅れ・最大増加・区間指標を計算します（2026年12月19日決定。過去日・当日分の双方に読み出し時に適用し、観測便数は変わりません）。運行間隔8〜60分、付け替え後の始発遅れ-1〜5分、次停留所実績も付け替え先定刻に近接すること等を条件とし、単発ずれは吸収境界が確定し近接が厳しい場合に修正し、当日分では吸収便の始発定刻から60分以上経っても未観測でフィードが正常な場合も暫定修正として表示します（吸収便が後から現れれば取り消します）。当日運行中で吸収境界が未確定の連鎖は3便以上の場合に暫定修正として表示します。各停実績が無い日は最大遅れを定刻差分で直しますが、始発区間が単独最大だった最大増加は次点が不明なため表示しません。修正した便には便行と各停詳細に注記します。");
    notes.push("当日・前日のほか2026年12月13日以降は日付指定可（90日保持、古い分は削除）。確定済みは「確定」表示。フィルター並びは運行中・時間帯・運行会社・区間・系統で、異種同士はAND。系統・運行会社は複数選択（いずれかに合う便が対象）、産交・都市バスは営業所でも可。会社全体＋その営業所は会社全体が対象。営業所情報なしは営業所選択時に対象外、会社全体選択時に対象。集計はフィルターにかかわらず全便が母数です。");
    notes.push("系統フィルターのパネル内の区分ボタンで、都市間バス（ひのくに号・やまびこ号・九州横断バス・あまくさ号・たかもり号・たかちほ号・あまぽ・阿蘇山上特急・高千穂〜阿蘇線等）／空港リムジンバス（AP系統と空港直行便）／熊本市内を通る一般路線バス／熊本市を通らない一般路線バスをワンタッチで選択できます（複数選択可）。一般路線の市内・市外は停留所座標が熊本市域内にあるかで判定します。区分が記録されていない過去日の便も、事業者・系統・始発終着・時刻の照合で区分付けして対象にします（照合できない便だけ対象外）。");
    notes.push("区間フィルターは始点と終点の停留所名を指定し、その順に両方を通る便だけを抽出します（逆方向は対象外。同名の停留所は名前単位で扱い、同じ便で複数回現れる場合は両端とも実績が使える最も早い組み合わせを使います）。着目点は区間内で遅れがどのくらい増えたかと区間内の所要時間で、並び替えは区間遅れ増加順（標準。終点の遅れ分−始点の遅れ分の降順）、区間所要時間順（終点通過実績−始点通過実績の降順）、始点通過時刻順（昇順）から選べます。便全体の最大遅れ・最大増加は補助情報として小さく表示します。代表実績は最大遅れと同基準（原則発車、降車専用・終点は到着。みなし終点・みなし早着含む）で、未観測・異常区間・巻き戻りの実績は使わず、その便は区間実績なしとして抽出対象に残り並び替えでは末尾になります。始点・終点のどちらかを確定すると、もう片方は直通バスがある停留所だけが候補に出て、両方を確定すると自動で適用されます。経路違い（始点→終点間の経由停留所の並びが違う便）がある場合は、表示する経路を複数選択できます（初期状態は便数が一番多い経路のみ選択。選択肢にはその経路を通る系統番号（事業者・愛称含む）を目立つ表記で出し、バス停表記は経路が一意に定まるものだけにします（経由地表示の道路名・地区名（東バイパス・セイラタウン等）を優先し、次に経由地表示に載っている停留所、括弧内表記、主要バス停（その日にその停留所を通る便数が多い停留所）の順で「○○経由」とし、「○○を通らない」は通る停留所だけでは一意に定まらない場合にだけ使います。途中停車なしはその旨。1つでは一意に定まらない経路は一意に定まるまで2つ、3つと増やします）。空港リムジンの特快、ひのくに号のSNS／植木IC経由／各停は種別バッジを付けます（経路内に種別の違う便が混在する場合は複数表示）。全経由は選択肢にマウスを重ねると確認できます。区間実績が無い便も経路選択の対象です）。区間フィルター適用中は円グラフの代わりに、横軸が始点の通過実績時間の折れ線グラフを2つ（区間所要時間と区間遅れ時間＝区間内の遅れ増加、画面の横幅いっぱいに表示）表示します。太線は当該便の前後同数を取る移動平均で、窓幅は奇数のみ（6便以下は移動平均なし、39便前後で5便、360便で15便、最大21便）、細線・点は各便の生データで、表示は「両方／生データのみ／移動平均のみ」を切り替えられます。経路違いを複数選択している場合は同じグラフに経路ごとに色の異なる線を出し、移動平均の窓幅は経路ごとの便数で決まります（凡例の経路番号は経路選択肢の番号と共通）。区間実績が無い便はグラフに入れず件数だけ注記します。折れ線グラフと円グラフは「画像で共有／保存」で、対象日と適用中フィルターを埋め込んだPNG画像にできます。各停実績の記録が無い日（2026年12月13日等）は使えません。");
    notes.push("時間帯フィルターは最大増加区間の終点時刻（始発最大は始発時刻、同点はいずれかの終点）が選択時間帯（1時間刻み・複数可）に入る便のみ。定刻／実績基準を選択可。最大増加なし・基準時刻なし（追加前の実績時刻など）は対象外です。");
    notes.push("運行中フィルターは現在運行中の便のみ。系統・時間帯・運行会社と併用可。過去日・確定日は使えず、前日・過去日へ切替で自動解除されます。");
    notes.push("便タップで全停の定刻・通過時刻・遅れ・営業所・車両番号を全画面パネルで表示。通過は発車実績、降車専用・終点は到着実績（発／着併記）。最大遅れ地点は背景で強調し「最大遅れ地点へ」で移動でき、最大増加区間は赤帯と始点「→」・終点「最大増加+○分」で同点全区間を強調（始発時点は始発に表示）。異常区間・終点実績無効化・みなし終点到着・みなし早着は注記。時刻順が矛盾する候補は実績化せず未観測として扱います。過去確定分の巻き戻り実績は予測固定とみなして除外・注記します（終点巻き戻りはみなし対象に戻すが、最後の観測が手前実績より早ければみなしません）。未観測は通過・遅れとも「—」（推定しません）。運行中は観測済み実績・未通過は定刻のみ（予測なし）。車両番号は観測できなければ「不明」。各停記録は2026年12月14日途中から、完全な記録は12月15日からで、それ以前は表示できません。");
    notes.push("円グラフは0〜2分（遅延なし含む、実績なし除く）・3〜5分・以降5分ずつ。末尾は残り合計2%未満の範囲を「○分以上」に集約。母数は観測全便、フィルター時はフィルター後（時間帯時は最大増加時刻がない便は母数外）。系統別・事業者別集計は全便が母数です。円グラフと区間折れ線グラフは「画像で共有／保存」で対象日・適用中フィルター入りのPNG画像にできます。");
    if (view) {
      if (view.health && view.health.staleObservations > 0) {
        notes.push(`この日はフィード更新が止まっていた可能性がある時間帯がありました（鮮度異常${view.health.staleObservations.toLocaleString("ja-JP")}回、最大${view.health.maxStaleFeeds}件）。その間の実績は欠けている場合があります。`);
      }
      let counts = `観測できた便は${view.observedCount.toLocaleString("ja-JP")}便（うち最大遅れ1分以上が${view.delayedCount.toLocaleString("ja-JP")}便、定刻便が${view.onTimeCount.toLocaleString("ja-JP")}便`;
      if (view.anomalyCount > 0) counts += `、実績異常区間を除外した便が${view.anomalyCount.toLocaleString("ja-JP")}便`;
      if (view.anomalyExcludedCount > 0) counts += `、異常区間除外後に残る実績が無く対象外となった便が${view.anomalyExcludedCount.toLocaleString("ja-JP")}便`;
      if (view.pseudoTerminusCount > 0) counts += `、終点到着を検知できずひとつ前通過記録のある便で到着とみなした便が${view.pseudoTerminusCount.toLocaleString("ja-JP")}便`;
      if (view.pseudoEarlyCount > 0) counts += `、みなし早着を適用した降車専用停が${view.pseudoEarlyCount.toLocaleString("ja-JP")}停（${view.pseudoEarlyTripCount.toLocaleString("ja-JP")}便）`;
      if (view.shiftCorrectedCount > 0) counts += `、1便ずれを修正した便が${view.shiftCorrectedCount.toLocaleString("ja-JP")}便${view.shiftProvisionalCount > 0 ? `（うち暫定${view.shiftProvisionalCount.toLocaleString("ja-JP")}便）` : ""}`;
      if (view.runningCount > 0) counts += `、運行中が${view.runningCount.toLocaleString("ja-JP")}便`;
      counts += "）です。";
      if (view.unobservedCount !== null) {
        counts += `未観測は${view.unobservedCount.toLocaleString("ja-JP")}便で、集計に含みません。`;
      }
      notes.push(counts);
      notes.push(view.startedAt !== null
        ? `集計開始は${fmtJstMonthDayTime(view.startedAt * 1000)}です。それ以前の便は欠けている場合があります。`
        : "集計開始時刻は未記録です。途中から観測した場合、それ以前の便は含まれていないことがあります。");
    }
    return `<button class="rank-explain-toggle" type="button" aria-expanded="${rankingExplainOpen}">ランキングの見方 ${rankingExplainOpen ? "△ 閉じる" : "▽ 開く"}</button>` +
      (rankingExplainOpen
        ? `<div class="rank-explain">${notes.map((n) => `<p>${escapeHtml(n)}</p>`).join("")}</div>`
        : "");
  }
  // 運行中・時間帯・運行会社・系統フィルターはこの順にトグルを横並びにし、
  // 開いたパネルは全幅で下に出す（2026-12-13・12-14・12-16 ユーザー指示。
  // 狭幅でも崩れない）
  function rankingFilterToggleHtml() {
    const active = rankingRouteFilters.size > 0 || rankingCategoryFilters.size > 0;
    return `<button class="chip rank-filter-toggle${active ? " active" : ""}" data-rank-filter-toggle="1" type="button">系統フィルター${active ? "：適用中" : ""} ${rankingFilterOpen ? "△" : "▽"}</button>`;
  }
  function rankingFilterPanelHtml(view) {
    const active = rankingRouteFilters.size > 0;
    if (!rankingFilterOpen) return "";
    const options = view ? view.routes : [];
    // 区分ワンタッチボタン（都市間／空港リムジン／市内一般／市外一般）
    const catInfo = rankingCategoryOptions(view ? view.entries : []);
    const catButtons = catInfo.options.map((c) =>
      `<button class="chip rank-hour-chip${rankingCategoryFilters.has(c.key) ? " active" : ""}" data-rank-category="${c.key}" type="button" aria-pressed="${rankingCategoryFilters.has(c.key)}">${escapeHtml(c.label)} <span class="tnum">${c.count.toLocaleString("ja-JP")}件</span></button>`
    ).join("");
    const catHtml = `<div class="rank-count">区分でワンタッチ選択（複数選択できます）：</div>` +
      `<div class="rank-hour-chips">${catButtons}</div>` +
      (catInfo.unknown > 0
        ? `<div class="rank-count">区分を照合できない便 ${catInfo.unknown.toLocaleString("ja-JP")}件は、区分フィルター適用時の対象になりません。</div>`
        : "");
    const q = rankingFilterQuery.trim().toLowerCase();
    const rows = options.map((o) => {
      const search = `${o.label} ${o.raw} ${opName(o.op)}`.toLowerCase();
      const hidden = q && !search.includes(q) ? ` style="display:none"` : "";
      const sel = rankingRouteFilters.has(o.key) ? " active" : "";
      return `<button class="rank-filter-option${sel}" data-rank-route="${escapeHtml(o.key)}" data-rank-route-label="${escapeHtml(o.label)}" data-rank-route-op="${escapeHtml(o.op)}" data-search="${escapeHtml(search)}" type="button" aria-pressed="${!!sel}"${hidden}>` +
        `<span class="route-chip rank-route">${escapeHtml(o.label)}</span>` +
        `<span class="rank-op-mini">${escapeHtml(opShort(o.op))}</span>` +
        `<span class="tnum">${o.count.toLocaleString("ja-JP")}件</span></button>`;
    }).join("");
    return `<div class="rank-filter-panel">` + catHtml +
      `<input id="rank-filter-search" class="rank-filter-search" type="search" placeholder="系統名で検索（例：ひのくに号、AP-3）" value="${escapeHtml(rankingFilterQuery)}" autocomplete="off">` +
      (active
        ? `<button class="rank-filter-option" data-rank-route-clear="1" type="button">フィルターを解除して全系統を表示（現在${rankingRouteFilters.size}系統を選択中。系統は複数選択できます）</button>`
        : `<div class="rank-count">系統は複数選択できます（選んだ系統のいずれかに合う便が対象です）。</div>`) +
      `<div class="rank-filter-list">${rows || `<div class="empty">表示できる系統がありません。</div>`}</div>` +
      `</div>`;
  }
  function rankingHourFilterToggleHtml() {
    const active = rankingHours.size > 0;
    return `<button class="chip rank-filter-toggle${active ? " active" : ""}" data-rank-hour-toggle="1" type="button">時間帯フィルター${active ? "：適用中" : ""} ${rankingHourFilterOpen ? "△" : "▽"}</button>`;
  }
  function rankingHourFilterPanelHtml(view) {
    const active = rankingHours.size > 0;
    if (!rankingHourFilterOpen) return "";
    const options = view ? rankingHourOptions(view.entries, rankingHourBasis) : [];
    const counts = new Map(options.map((o) => [o.hour, o.count]));
    // 選択中の時間帯は、この日・この基準で0件でも解除できるよう残す
    for (const h of rankingHours) if (!counts.has(h)) counts.set(h, 0);
    const hours = [...counts.keys()].sort((a, b) => a - b);
    const chips = hours.map((h) =>
      `<button class="chip rank-hour-chip${rankingHours.has(h) ? " active" : ""}" data-rank-hour="${h}" type="button" aria-pressed="${rankingHours.has(h)}">${rankingHourLabel(h)} <span class="tnum">${counts.get(h).toLocaleString("ja-JP")}件</span></button>`
    ).join("");
    const unknown = view
      ? view.entries.filter((e) => rankingIncHours(e, rankingHourBasis).length === 0).length
      : 0;
    return `<div class="rank-filter-panel">` +
      `<div class="rank-hour-basis">最大増加区間の時刻の基準：` +
      `<button class="chip${rankingHourBasis === "sched" ? " active" : ""}" data-rank-hour-basis="sched" type="button">定刻基準</button>` +
      `<button class="chip${rankingHourBasis === "actual" ? " active" : ""}" data-rank-hour-basis="actual" type="button">実績時刻基準</button></div>` +
      (chips
        ? `<div class="rank-hour-chips">${chips}</div>`
        : `<div class="empty">選択できる時間帯がありません。</div>`) +
      (unknown > 0
        ? `<div class="rank-count">最大増加区間が無い・時刻が記録されていない便 ${unknown.toLocaleString("ja-JP")}件は、時間帯フィルター適用時の対象になりません。</div>`
        : "") +
      (active
        ? `<button class="rank-filter-option" data-rank-hour-clear="1" type="button">フィルターを解除して全時間帯を表示</button>`
        : "") +
      `</div>`;
  }
  // 運行中フィルターのトグル。過去日付・確定済みの日（view.finalized）
  // では運行中便が存在しないため無効化する。当日分でも運行終了が
  // 確定した後は同じ扱い。
  function rankingRunningFilterToggleHtml(view) {
    const disabled = !!(view && view.finalized);
    const active = rankingRunningOnly && !disabled;
    return `<button class="chip rank-filter-toggle${active ? " active" : ""}" data-rank-running-toggle="1" type="button" aria-pressed="${active}"${disabled ? ` disabled title="過去日付・確定済みの日には運行中の便がありません"` : ""}>運行中のみ${active ? "：適用中" : ""}</button>`;
  }
  // 運行会社フィルターのトグルとパネル。会社全体・産交バスと
  // 熊本都市バスの営業所を複数選択できる（OR条件）。件数は定刻便含む
  // 全観測便ベース。
  function rankingOperatorFilterToggleHtml() {
    const active = rankingOperatorFilters.size > 0;
    return `<button class="chip rank-filter-toggle${active ? " active" : ""}" data-rank-operator-toggle="1" type="button">運行会社フィルター${active ? "：適用中" : ""} ${rankingOperatorFilterOpen ? "△" : "▽"}</button>`;
  }
  function rankingOperatorFilterPanelHtml(view) {
    if (!rankingOperatorFilterOpen) return "";
    const active = rankingOperatorFilters.size > 0;
    const options = view ? (view.operators || []) : [];
    const rows = [];
    for (const o of options) {
      const selCompany = rankingOperatorFilters.has(rankingOperatorFilterKey(o.op, null));
      rows.push(`<button class="rank-filter-option${selCompany ? " active" : ""}" data-rank-operator="${escapeHtml(o.op)}" type="button" aria-pressed="${selCompany}">` +
        opChip(o.op, true) +
        `<span class="rank-agg-name">${escapeHtml(opName(o.op))}</span>` +
        `<span class="tnum">${o.count.toLocaleString("ja-JP")}件</span></button>`);
      for (const off of o.offices) {
        const sel = rankingOperatorFilters.has(
          rankingOperatorFilterKey(o.op, off.office));
        rows.push(`<button class="rank-filter-option rank-office-option${sel ? " active" : ""}" data-rank-operator="${escapeHtml(o.op)}" data-rank-office="${escapeHtml(off.office)}" type="button" aria-pressed="${sel}">` +
          `<span class="rank-office-name">${escapeHtml(off.office)}</span>` +
          `<span class="tnum">${off.count.toLocaleString("ja-JP")}件</span></button>`);
      }
    }
    return `<div class="rank-filter-panel">` +
      (active
        ? `<button class="rank-filter-option" data-rank-operator-clear="1" type="button">フィルターを解除して全運行会社を表示（現在${rankingOperatorFilters.size}件を選択中）</button>`
        : "") +
      `<div class="rank-filter-list">${rows.join("") || `<div class="empty">表示できる運行会社がありません。</div>`}</div>` +
      `<div class="rank-count">会社・営業所とも複数選択できます（いずれかに合う便が対象です）。会社全体とその営業所の両方を選んだ場合は会社全体が対象になり、会社全体だけを解除すると営業所の選択が残ります。産交バスと熊本都市バスは営業所でも絞り込めます。営業所情報が記録されていない便は、営業所を選んだ場合の対象になりません（会社全体を選んだ場合は対象になります）。</div>` +
      `</div>`;
  }
  // 区間フィルターのトグルとパネル。始点・終点の停留所名を指定し、
  // その順に両方を通る便だけを抽出する。停留所名は候補一覧
  // （datalist）から選ぶか直接入力する。同名停留所は名前単位で扱う。
  function rankingSectionToggleHtml() {
    const active = !!rankingSectionApplied;
    return `<button class="chip rank-filter-toggle${active ? " active" : ""}" data-rank-section-toggle="1" type="button">区間フィルター${active ? "：適用中" : ""} ${rankingSectionOpen ? "△" : "▽"}</button>`;
  }

  // 経路違いの選択肢。区間フィルター適用中で経路が複数ある場合のみ
  // 表示する。複数選択可で、初期状態は便数が一番多い経路のみ選択。
  // 選択を外した経路の便は便一覧・グラフ・件数から外れる。便数は
  // 表示中ランキングの観測便ベースで数え直す（他フィルターは
  // 含めない）。選択肢は便数の多い順に並べ、最多経路を先頭に置く。
  function rankingSectionRoutesHtml(view) {
    if (!rankingSectionApplied || !view || !view.serviceDate) return "";
    const sec = rankingSectionCache.get(rankingSectionKey(
      view.serviceDate, rankingSectionApplied.from,
      rankingSectionApplied.to));
    if (!sec || sec.status !== "ok" || !Array.isArray(sec.routes) ||
        sec.routes.length < 2) return "";
    const state = rankingSectionRouteState(view, sec);
    const counts = state.counts;
    const stopLabels = rankingSectionRouteStopLabels(sec.routes,
      sec.stopImportance);
    const stopLabelById = new Map(stopLabels.map((d) => [d.id, d]));
    const orderedRoutes = [...sec.routes].sort((a, b) => {
      const ca = counts.get(a.id), cb = counts.get(b.id);
      return ((cb && cb.count) || 0) - ((ca && ca.count) || 0);
    });
    const rows = orderedRoutes.map((r, routeIndex) => {
      const selected = !state.excluded.has(r.id);
      const c = counts.get(r.id) || { count: r.count || 0,
        measured: r.measuredCount || 0 };
      const sched = Number.isFinite(r.schedTravelMinMin)
        ? (r.schedTravelMinMin === r.schedTravelMinMax
          ? `定刻${r.schedTravelMinMin}分`
          : `定刻${r.schedTravelMinMin}〜${r.schedTravelMinMax}分`)
        : "";
      // 系統番号を目立つ表記にし、バス停表記は経路が一意に
      // 定まるバス停だけにする（2026-12-19 ユーザー要望。
      // 1停で定まらなければ一意に定まるまで増やす）。空港
      // リムジンの特快、ひのくに号のSNS／植木IC経由／各停は
      // 種別バッジを付ける（混在経路は複数出す）
      const opChips = (r.operators || [])
        .map((op) => opChip(op, true)).join("");
      const systemChips = (r.routeLabels || []).slice(0, 3)
        .map((x) => `<span class="route-chip rank-section-route-system">${escapeHtml(x.label)}</span>`)
        .join("") +
        (r.routeLabelCount > 3
          ? `<span class="rank-section-route-more">他${r.routeLabelCount - 3}系統</span>`
          : "");
      const badgeChips = (r.badges || [])
        .map((x) => {
          const label = x && typeof x === "object" ? x.label : x;
          if (!label) return "";
          return label === "特快"
            ? `<span class="tokkai rank-section-route-badge">${escapeHtml(label)}</span>`
            : `<span class="badge-outline rank-section-route-badge">${escapeHtml(label)}</span>`;
        }).join("");
      const viaCount = r.via && r.via.length
        ? `途中${r.via.length}停` : "途中0停";
      const sub = [sched, viaCount].filter(Boolean).join("／");
      const viaTitle = r.via && r.via.length
        ? `${rankingSectionApplied.from}→${r.via.join("→")}→${rankingSectionApplied.to}`
        : `${rankingSectionApplied.from}→${rankingSectionApplied.to}（途中停車なし）`;
      const stopLabel = stopLabelById.get(r.id);
      return `<button class="rank-filter-option rank-section-route-option${selected ? " active" : ""}" data-rank-section-route="${escapeHtml(r.id)}" type="button" aria-pressed="${selected}" title="${escapeHtml(viaTitle)}">` +
        `<span class="rank-section-route-main"><span class="rank-section-route-no">${selected ? "☑" : "☐"} 経路${routeIndex + 1}</span>${opChips}${systemChips}${badgeChips}` +
        (stopLabel
          ? `<span class="rank-section-route-stop">${escapeHtml(stopLabel.text)}</span>`
          : "") +
        `</span>` +
        `<span class="tnum rank-section-route-count">${c.count.toLocaleString("ja-JP")}便（区間実績あり${c.measured.toLocaleString("ja-JP")}便）</span>` +
        (sub ? `<span class="rank-section-route-sub">${escapeHtml(sub)}</span>` : "") +
        `</button>`;
    }).join("");
    const selectedCount = sec.routes.filter(
      (r) => !state.excluded.has(r.id)).length;
    return `<div class="rank-count">経路違いが${sec.routes.length}経路あります。表示する経路を選べます（複数選択可・初期状態は便数が一番多い経路のみ選択。現在${selectedCount}/${sec.routes.length}経路を選択中）。経路は始点→終点間の経由停留所の並びで区別し、選択肢にはその経路を通る系統番号と種別バッジ（空港リムジンの特快、ひのくに号のSNS／植木IC経由／各停）と、経路が一意に定まるバス停（その経路だけが通る区間のうち主要バス停。「○○を通らない」は通る停留所だけでは一意に定まらない場合のみ。1停で定まらなければ一意に定まるまで増やします）を表示します。全経由は選択肢にマウスを重ねると確認できます。</div>` +
      `<div class="rank-hour-chips">` +
      (state.excluded.size
        ? `<button class="chip" data-rank-section-routes-all="1" type="button">全経路を選択</button>`
        : "") +
      (rankingSectionRouteExcluded !== null
        ? `<button class="chip" data-rank-section-routes-most="1" type="button">最多経路のみ選択</button>`
        : "") +
      `</div>` +
      `<div class="rank-filter-list rank-section-routes">${rows}</div>`;
  }
  function rankingSectionPanelHtml(view) {
    if (!rankingSectionOpen) return "";
    if (view && view.serviceDate) loadRankingStops(view.serviceDate);
    const stopsInfo = view && view.serviceDate
      ? rankingStopsCache.get(view.serviceDate) : null;
    // 始点・終点のどちらかを確定したら、もう片方は直通バスがある
    // 区間の停留所だけを候補に出す
    const cand = rankingSectionCandidates(view);
    const fromOptions = rankingSectionOptionsHtml(cand.from);
    const toOptions = rankingSectionOptionsHtml(cand.to);
    const reachNote = rankingSectionReachNote(cand);
    const sortChips = RANKING_SECTION_SORTS.map((s) =>
      `<button class="chip${rankingSectionSort === s.key ? " active" : ""}" data-rank-section-sort="${s.key}" type="button" aria-pressed="${rankingSectionSort === s.key}">${s.label}</button>`
    ).join("");
    const unavailable = stopsInfo && stopsInfo.status === "unavailable"
      ? `<div class="rank-count">この日は各停実績の記録が無いため、区間フィルターは使えません（各停記録は2026年12月14日途中から、完全な記録は12月15日からです）。</div>`
      : "";
    return `<div class="rank-filter-panel">` +
      `<div class="rank-count">始点と終点を指定すると、その順に両方を通るバスだけを抽出します（逆方向は対象外）。同名の停留所は名前単位で扱います。始点・終点のどちらかを確定すると、もう片方は直通バスがある停留所だけが候補に出ます。両方を確定すると自動で適用されます。</div>` +
      unavailable +
      `<div class="rank-section-inputs">` +
      `<label>始点 <input id="rank-section-from" class="rank-filter-search rank-section-input" type="search" list="rank-section-stops-from" placeholder="停留所名（例：桜町バスターミナル）" value="${escapeHtml(rankingSectionFrom)}" autocomplete="off"></label>` +
      `<button class="chip" data-rank-section-swap="1" type="button" title="始点と終点を入れ替える">⇄ 入れ替え</button>` +
      `<label>終点 <input id="rank-section-to" class="rank-filter-search rank-section-input" type="search" list="rank-section-stops-to" placeholder="停留所名（例：熊本駅前）" value="${escapeHtml(rankingSectionTo)}" autocomplete="off"></label>` +
      `<datalist id="rank-section-stops-from">${fromOptions}</datalist>` +
      `<datalist id="rank-section-stops-to">${toOptions}</datalist>` +
      `</div>` +
      `<div class="rank-count" id="rank-section-reach-note">${escapeHtml(reachNote)}</div>` +
      `<div class="rank-hour-basis">並び替え：${sortChips}</div>` +
      `<div class="rank-hour-chips">` +
      `<button class="chip" data-rank-section-apply="1" type="button">区間フィルターを適用</button>` +
      (rankingSectionApplied
        ? `<button class="chip" data-rank-section-clear="1" type="button">解除（現在 ${escapeHtml(rankingSectionApplied.from)}→${escapeHtml(rankingSectionApplied.to)}）</button>`
        : "") +
      `</div>` +
      rankingSectionRoutesHtml(view) +
      `<div class="rank-count">着目点は区間内の遅れ増加（終点の遅れ分−始点の遅れ分）と区間内の所要時間（終点通過実績−始点通過実績）です。便全体の最大遅れは補助情報として小さく表示します。実績が取れない便は抽出対象に残り、並び替えでは末尾になります。</div>` +
      `</div>`;
  }
  // グラフ画像化（共有用PNG）に埋め込む対象日・フィルター条件の
  // 説明行（2026-12-19 ユーザー要望）。グラフだけが共有されても
  // 何の日・どの条件の図か分かるようにする。
  function rankingChartMetaLines(view, populationCount, chartNote) {
    // 画像の説明は簡潔に（2026-12-19 ユーザー要望）: 対象日・母数と
    // 適用中フィルターの名前だけ。並び替え・経路選択の詳細は入れない
    const lines = [];
    lines.push(`${fmtServiceDate(view.serviceDate)}分` +
      (view.finalized ? "（確定）"
        : (view.generatedAt !== null && view.generatedAt !== undefined
          ? `・${fmtJstMonthDayTime(view.generatedAt * 1000)}時点` : "")) +
      `・母数${populationCount.toLocaleString("ja-JP")}便`);
    const filters = [];
    if (rankingRunningOnly && !view.finalized) filters.push("運行中のみ");
    if (rankingHours.size) {
      filters.push("時間帯 " +
        [...rankingHours].sort((a, b) => a - b)
          .map(rankingHourLabel).join("・"));
    }
    if (rankingOperatorFilters.size) {
      filters.push([...rankingOperatorFilters.values()]
        .map((f) => opName(f.op) + (f.office ? `（${f.office}）` : ""))
        .join("、"));
    }
    if (rankingSectionApplied) {
      filters.push(`区間 ${rankingSectionApplied.from}→` +
        `${rankingSectionApplied.to}`);
    }
    if (rankingCategoryFilters.size) {
      filters.push([...rankingCategoryFilters]
        .map(rankingCategoryLabel).join("、"));
    }
    if (rankingRouteFilters.size) {
      filters.push("系統 " + [...rankingRouteFilters.values()]
        .map((f) => f.label).join("、"));
    }
    if (filters.length) lines.push(`フィルター：${filters.join("／")}`);
    if (chartNote) lines.push(chartNote);
    return lines;
  }
  function rankingChartExportButtonHtml() {
    return `<button class="chip rank-chart-export" ` +
      `data-rank-chart-export="1" type="button">画像で共有／保存</button>`;
  }
  // 区間フィルター適用時の折れ線グラフ（2026-12-19 ユーザー要望）:
  // 縦2軸ではなく、区間所要時間と区間遅れ時間（区間内の遅れ増加）を
  // 別々の折れ線グラフで表示する。横軸はどちらも始点の通過実績時間。
  // 区間実績が無い便は点を打たず件数だけ注記する。定刻所要が全便
  // 同じ場合は所要時間グラフに破線で示す。選択中の経路が複数あり
  // 実績のある経路が2つ以上ある場合は、同じグラフに経路ごとに色の
  // 異なる複数の線を出す（太線＝経路ごとの移動平均で窓幅は経路ごとの
  // 便数で決め、細線・点＝経路色の生データ。凡例の経路番号は
  // 経路選択肢の番号と共通）。経路が1つの場合は従来表示のまま。
  function rankingSectionChartHtml(view, population, metrics, routeInfos) {
    const { points, noActualCount } =
      rankingSectionChartPoints(population, metrics);
    const mode = rankingSectionChartMode;
    const series = rankingSectionChartSeries(points, routeInfos);
    const multi = series.length >= 2;
    const trendWindow = rankingSectionChartTrendWindow(points.length);
    const trendLabel = trendWindow <= 1
      ? "移動平均なし" : `${trendWindow}便移動平均`;
    const modeNote = multi
      ? (mode === "raw"
        ? "経路ごとに色分けして各便の生データを表示しています。"
        : mode === "trend"
          ? "経路ごとに色分けした移動平均（太線、窓幅は経路ごとの便数で決定）だけを表示しています。"
          : "経路ごとに色分けし、太線は経路ごとの移動平均（窓幅は経路ごとの便数で決定）、細線・点は各便の生データです。")
      : mode === "raw"
        ? "各便の生データを表示しています。"
        : trendWindow <= 1
          ? "便数が少ないため移動平均は掛けず、太線も各便の生データです。"
          : mode === "trend"
            ? `${trendWindow}便の移動平均（太線）だけを表示しています。`
            : `太線は${trendWindow}便の移動平均、細線・点は各便の生データです。`;
    const head = `<div class="rank-pie" id="rank-distribution">` +
      `<h3>区間所要時間・区間遅れ時間の推移</h3>` +
      `<div class="rank-count">${escapeHtml(rankingSectionApplied.from)}→${escapeHtml(rankingSectionApplied.to)}。横軸はどちらも始点の通過実績時間で、上が区間所要時間（分）、下が区間遅れ時間（区間内で増えた遅れ・分）の折れ線グラフです。${modeNote}母数 ${population.length.toLocaleString("ja-JP")}便（フィルター後の便）` +
      (noActualCount
        ? `、うち区間実績が無い${noActualCount.toLocaleString("ja-JP")}便はグラフに入れていません`
        : "") +
      `。</div>`;
    if (!points.length) {
      rankingChartExportInfo = null;
      return head +
        `<div class="empty">区間実績がある便が無いため、グラフは表示できません。</div></div>`;
    }
    rankingChartExportInfo = {
      kind: "section",
      title: `区間所要時間・区間遅れ時間の推移` +
        `（${rankingSectionApplied.from}→${rankingSectionApplied.to}）`,
      serviceDate: view.serviceDate,
      lines: rankingChartMetaLines(view, population.length,
        (multi
          ? (mode === "raw" ? "経路ごとに色分け（各便の生データ）"
            : mode === "trend" ? "経路ごとに色分け／太線：経路ごとの移動平均"
            : "経路ごとに色分け／太線：経路ごとの移動平均／細線：各便")
          : mode === "raw" ? "各便の生データ"
          : trendWindow <= 1 ? "移動平均なし（各便の生データ）"
          : mode === "trend" ? `太線：${trendWindow}便移動平均`
          : `太線：${trendWindow}便移動平均／細線：各便`) +
        (noActualCount
          ? `（実績なし${noActualCount.toLocaleString("ja-JP")}便除く）`
          : "")),
    };
    const modeChips = [["both", "両方"], ["raw", "生データのみ"],
      ["trend", "移動平均のみ"]].map(([key, label]) =>
      `<button class="chip${mode === key ? " active" : ""}" ` +
      `data-rank-section-chart-mode="${key}" type="button" ` +
      `aria-pressed="${mode === key}">${label}</button>`).join("");
    const actions = `<div class="rank-chart-actions">表示：${modeChips}` +
      rankingChartExportButtonHtml() + `</div>`;
    // 横軸を画面の横幅いっぱいまで広げる（2026-12-19 ユーザー要望）。
    // CSS で本文の左右余白を打ち消して全幅にし、広い画面では
    // viewBox 自体も広げて縦に伸びすぎないようにする
    const vw = typeof window !== "undefined" ? window.innerWidth : 640;
    const W = vw >= 1280 ? 1200 : vw >= 900 ? 960 : 640;
    rankingSectionChartWidthBucket = W;
    const ml = 48, mr = 12, mb = 48;
    const pw = W - ml - mr;
    const xMin0 = Math.min(...points.map((p) => p.fromActual));
    const xMax0 = Math.max(...points.map((p) => p.fromActual));
    const xPad = Math.max(900, (xMax0 - xMin0) * 0.02);
    const xMin = xMin0 - xPad, xMax = xMax0 + xPad;
    const x = (v) => ml + ((v - xMin) / (xMax - xMin)) * pw;
    const fmtTick = (v) => Number.isInteger(v) ? String(v)
      : String(Math.round(v * 10) / 10);
    // 定刻所要が全便ほぼ同じなら所要時間グラフに破線で示す
    const schedVals = points.map((p) => p.schedTravelMin)
      .filter((v) => Number.isFinite(v));
    const schedSame = schedVals.length === points.length && schedVals.length &&
      Math.max(...schedVals) - Math.min(...schedVals) < 0.01;
    // 便数が多いほど生データの点は小さく・薄くする
    const dotR = points.length > 200 ? 1.6
      : points.length > 80 ? 2.2 : 3.5;
    // 凡例（表示中の線だけ出す。経路が複数ある場合は経路ごとの
    // 色と番号・短い経路名・便数・窓幅を示し、行が増えた分だけ
    // グラフ上部を広げる）
    const legendItemsFor = (cfg) => {
      const items = [];
      if (multi) {
        for (const s of series) {
          items.push({
            color: s.color,
            label: `経路${s.number}` +
              (s.labelText ? ` ${s.labelText}` : "") +
              `（${s.points.length}便` +
              (mode !== "raw"
                ? (s.trendWindow <= 1 ? "・移動平均なし"
                  : `・${s.trendWindow}便移動平均`)
                : "") + `）`,
          });
        }
      } else {
        if (mode !== "raw") {
          items.push({ cls: cfg.trendCls, label: trendLabel });
        }
        if (mode !== "trend") {
          items.push({ cls: mode === "raw" ? cfg.rawOnlyCls : cfg.rawCls,
            label: "各便（生データ）" });
        }
      }
      if (cfg.sched && schedSame) {
        items.push({ cls: "rank-chart-sched",
          label: `定刻所要 ${Math.round(schedVals[0])}分` });
      }
      return items;
    };
    const textWidth = (label) => [...label].reduce((sum, ch) =>
      sum + (ch.codePointAt(0) > 0xff ? 14 : 7.5), 0);
    const layoutLegend = (items) => {
      const placed = [];
      let lx = ml, row = 0;
      for (const item of items) {
        const w = 34 + textWidth(item.label) + 18;
        if (lx > ml && lx + w > ml + pw) { row += 1; lx = ml; }
        placed.push({ ...item, x: lx, y: 16 + row * 20 });
        lx += w;
      }
      return { placed, rows: items.length ? row + 1 : 0 };
    };
    const singleChart = (cfg) => {
      const { placed, rows } = layoutLegend(legendItemsFor(cfg));
      const mt = 16 + rows * 20;
      const H = 320 + (mt - 36);
      const ph = H - mt - mb;
      const axis = rankingChartAxis(
        Math.min(...points.map((p) => p[cfg.key])),
        Math.max(...points.map((p) => p[cfg.key])),
        { includeZero: true });
      const y = (v) => mt + ph -
        ((v - axis.lo) / (axis.hi - axis.lo)) * ph;
      // 横軸目盛り（1時間刻みを基本に、範囲に応じて間引く）
      const spanH = (xMax - xMin) / 3600;
      const xStepH = spanH <= 6 ? 1 : spanH <= 12 ? 2 : spanH <= 18 ? 3 : 6;
      const xTicks = [];
      for (let t = Math.ceil(xMin / 3600) * 3600; t <= xMax; t += 3600) {
        if ((t / 3600) % xStepH === 0) xTicks.push(t);
      }
      if (!xTicks.length) xTicks.push(xMin0);
      const xTickHtml = xTicks.map((t) =>
        `<line class="rank-chart-grid" x1="${x(t).toFixed(1)}" y1="${mt}" x2="${x(t).toFixed(1)}" y2="${mt + ph}"/>` +
        `<text class="rank-chart-tick" x="${x(t).toFixed(1)}" y="${mt + ph + 22}" text-anchor="middle">${fmtTime(t)}</text>`
      ).join("");
      const grid = axis.ticks.map((v) =>
        `<line class="rank-chart-grid" x1="${ml}" y1="${y(v).toFixed(1)}" x2="${ml + pw}" y2="${y(v).toFixed(1)}"/>` +
        `<text class="rank-chart-tick ${cfg.tickCls}" x="${ml - 6}" y="${(y(v) + 5).toFixed(1)}" text-anchor="end">${fmtTick(v)}</text>`
      ).join("");
      const zeroLine = cfg.zero && axis.lo < 0 && axis.hi > 0
        ? `<line class="rank-chart-zero" x1="${ml}" y1="${y(0).toFixed(1)}" x2="${ml + pw}" y2="${y(0).toFixed(1)}"/>`
        : "";
      const schedLine = cfg.sched && schedSame
        ? `<line class="rank-chart-sched" x1="${ml}" y1="${y(schedVals[0]).toFixed(1)}" x2="${ml + pw}" y2="${y(schedVals[0]).toFixed(1)}"/>`
        : "";
      const dotTitle = (p, routeNumber) =>
        `<title>${routeNumber ? `経路${routeNumber}／` : ""}始点通過 ${fmtTime(p.fromActual)}／区間所要 ${Math.round(p.travelMin)}分／区間遅れ ${p.sectionDelayMin > 0 ? "+" : ""}${p.sectionDelayMin}分</title>`;
      let rawHtml = "";
      let trendHtml = "";
      if (multi) {
        // 経路ごとに色分け。生データも経路色で出し（両方表示では
        // 薄く、生データのみでは色を戻す）、太線は経路ごとの
        // 移動平均（窓幅は経路ごとの便数で決定）
        if (mode !== "trend") {
          rawHtml = series.map((s) => {
            const line = s.points.length < 2 ? "" :
              `<polyline points="${s.points.map((p) =>
                `${x(p.fromActual).toFixed(1)},${y(p[cfg.key]).toFixed(1)}`).join(" ")}" fill="none" stroke="${s.color}" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round" opacity="${mode === "raw" ? 1 : 0.35}"/>`;
            const dots = s.points.map((p) =>
              `<circle cx="${x(p.fromActual).toFixed(1)}" cy="${y(p[cfg.key]).toFixed(1)}" r="${dotR}" fill="${s.color}" opacity="${mode === "raw" ? 1 : 0.45}">${dotTitle(p, s.number)}</circle>`
            ).join("");
            return line + dots;
          }).join("");
        }
        if (mode !== "raw") {
          trendHtml = series.map((s) => {
            const trend = rankingSectionChartTrend(s.points, cfg.key);
            if (!trend.length) return "";
            if (trend.length < 2) {
              return `<circle cx="${x(trend[0].t).toFixed(1)}" cy="${y(trend[0].value).toFixed(1)}" r="3.5" fill="${s.color}"/>`;
            }
            return `<polyline points="${trend.map((tp) =>
              `${x(tp.t).toFixed(1)},${y(tp.value).toFixed(1)}`).join(" ")}" fill="none" stroke="${s.color}" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round"/>`;
          }).join("");
        }
      } else {
        // 生データ（各便を結ぶ細線＋点）。生データのみ表示では
        // 線の太さはそのままで、色は薄くする前に戻す
        // （2026-12-19 ユーザー要望）
        if (mode !== "trend") {
          const rawCls = mode === "raw" ? cfg.rawOnlyCls : cfg.rawCls;
          const dotCls = mode === "raw" ? cfg.dotOnlyCls : cfg.dotCls;
          const line = points.length < 2 ? "" :
            `<polyline class="${rawCls}" points="${points.map((p) =>
              `${x(p.fromActual).toFixed(1)},${y(p[cfg.key]).toFixed(1)}`).join(" ")}" fill="none"/>`;
          const dots = points.map((p) =>
            `<circle class="${dotCls}" cx="${x(p.fromActual).toFixed(1)}" cy="${y(p[cfg.key]).toFixed(1)}" r="${dotR}">${dotTitle(p, null)}</circle>`
          ).join("");
          rawHtml = line + dots;
        }
        // 傾向線（便数に応じた窓幅の移動平均。便の間隔が空いても
        // 線は切らずにつなぐ。点は打たない）
        if (mode !== "raw") {
          const trend = rankingSectionChartTrend(points, cfg.key);
          trendHtml = trend.length < 2 ? "" :
            `<polyline class="${cfg.trendCls}" points="${trend.map((tp) =>
              `${x(tp.t).toFixed(1)},${y(tp.value).toFixed(1)}`).join(" ")}" fill="none"/>`;
        }
      }
      const legend = placed.map((item) => {
        const lineAttrs = item.color
          ? `stroke="${item.color}" stroke-width="3.5" stroke-linecap="round"`
          : `class="${item.cls}"`;
        return `<line ${lineAttrs} x1="${item.x}" y1="${item.y}" x2="${item.x + 28}" y2="${item.y}"/>` +
          `<text class="rank-chart-legend" x="${item.x + 34}" y="${item.y + 5}">${escapeHtml(item.label)}</text>`;
      }).join("");
      return `<svg class="rank-section-chart" viewBox="0 0 ${W} ${H}" role="img" ` +
        `aria-label="${escapeHtml(rankingSectionApplied.from)}から${escapeHtml(rankingSectionApplied.to)}の${cfg.label}の推移グラフ">` +
        legend + grid + xTickHtml + zeroLine + schedLine +
        `<line class="rank-chart-axis" x1="${ml}" y1="${mt}" x2="${ml}" y2="${mt + ph}"/>` +
        `<line class="rank-chart-axis" x1="${ml}" y1="${mt + ph}" x2="${ml + pw}" y2="${mt + ph}"/>` +
        rawHtml + trendHtml +
        `<text class="rank-chart-axis-title ${cfg.tickCls}" transform="rotate(-90 14 ${mt + ph / 2})" x="14" y="${mt + ph / 2}" text-anchor="middle">${cfg.label}</text>` +
        `<text class="rank-chart-axis-title" x="${ml + pw / 2}" y="${H - 6}" text-anchor="middle">始点の通過実績時間</text>` +
        `</svg>`;
    };
    const travelChart = singleChart({
      key: "travelMin", label: "区間所要時間（分）", sched: true,
      rawCls: "rank-chart-line-travel-raw",
      rawOnlyCls: "rank-chart-line-travel-rawonly",
      trendCls: "rank-chart-line-travel",
      dotCls: "rank-chart-dot-travel",
      dotOnlyCls: "rank-chart-dot-travel-rawonly",
      tickCls: "rank-chart-travel" });
    const delayChart = singleChart({
      key: "sectionDelayMin", label: "区間遅れ時間（分）", zero: true,
      rawCls: "rank-chart-line-delay-raw",
      rawOnlyCls: "rank-chart-line-delay-rawonly",
      trendCls: "rank-chart-line-delay",
      dotCls: "rank-chart-dot-delay",
      dotOnlyCls: "rank-chart-dot-delay-rawonly",
      tickCls: "rank-chart-delay" });
    return head + actions + travelChart + delayChart + `</div>`;
  }
  // 最大遅れ時間の頻度別円グラフ（系統別集計の手前）。
  // 区分は0〜2分（遅延なし含む）、3〜5分、以降5分ずつ。
  // 母数は定刻便含む全観測便、フィルター適用中はフィルター後の便。
  // 区間フィルター適用時は円グラフではなく区間の折れ線グラフを出す。
  function rankingDelayPieHtml(view) {
    let population = view.allEntries || [];
    population = filterRankingEntries(population, rankingRouteFilters);
    population = filterRankingCategory(population, rankingCategoryFilters);
    population = filterRankingByHours(population, rankingHours, rankingHourBasis);
    population = filterRankingRunning(population,
      rankingRunningOnly && !view.finalized);
    population = filterRankingOperator(population, rankingOperatorFilters);
    if (rankingSectionApplied && view.serviceDate) {
      const sec = rankingSectionCache.get(rankingSectionKey(
        view.serviceDate, rankingSectionApplied.from,
        rankingSectionApplied.to));
      if (sec && sec.status === "ok") {
        const routeState = rankingSectionRouteState(view, sec);
        population = filterRankingSectionRoutes(
          filterRankingSection(population, sec.trips), sec.trips,
          routeState.excluded);
        // 選択中経路（便数の多い順。番号は経路選択肢と共通）を
        // グラフへ渡し、複数経路なら経路ごとに色分けする
        const stopLabelById = new Map(
          rankingSectionRouteStopLabels(sec.routes, sec.stopImportance)
            .map((d) => [d.id, d]));
        const routeInfos = [...(sec.routes || [])]
          .sort((a, b) => {
            const ca = routeState.counts.get(a.id);
            const cb = routeState.counts.get(b.id);
            return ((cb && cb.count) || 0) - ((ca && ca.count) || 0);
          })
          .map((r, routeIndex) => {
            if (routeState.excluded.has(r.id)) return null;
            // 凡例も系統番号＋種別バッジ＋一意に定まるバス停で示す
            const systems = rankingSectionRouteSystemsText(r, 2);
            const badges = rankingSectionRouteBadgesText(r);
            const stopLabel = stopLabelById.get(r.id);
            return { id: r.id, number: routeIndex + 1,
              labelText: [systems, badges,
                stopLabel ? stopLabel.text : ""]
                .filter(Boolean).join(" ") };
          })
          .filter(Boolean);
        // 区間フィルター適用時は円グラフではなく、区間所要時間と
        // 区間遅れ時間の折れ線グラフを2つ出す
        return rankingSectionChartHtml(view, population, sec.trips,
          routeInfos);
      }
      // 区間データ取得中・取得不可の間は円グラフも出さない
      // （区間フィルター未適用の母数で誤解させないため）
      rankingChartExportInfo = null;
      return "";
    }
    if (!population.length) { rankingChartExportInfo = null; return ""; }
    const pie = rankingDelayPie(population);
    if (!pie.total) { rankingChartExportInfo = null; return ""; }
    // 円を大きくし、凡例は各スライスの外周にラベルとして置く
    // （2026-12-13 ユーザー指示）。ラベルは引き出し線付きで
    // 左右に振り分け、同側で重ならないよう縦位置をずらす。
    const W = 680, H = 420, cx = W / 2, cy = H / 2, r = 152;
    let angle = -Math.PI / 2;
    const drawn = pie.bins.filter((b) => b.count > 0).map((b) => {
      const sweep = (b.count / pie.total) * Math.PI * 2;
      const mid = angle + sweep / 2;
      const item = { b, start: angle, sweep, mid };
      angle += sweep;
      return item;
    });
    const slices = drawn.map(({ b, start, sweep }) => {
      const title = `<title>最大遅れ${b.label}：${b.count.toLocaleString("ja-JP")}便（${b.percent.toFixed(1)}%）</title>`;
      if (b.count === pie.total) {
        return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${b.color}">${title}</circle>`;
      }
      const x1 = cx + r * Math.cos(start), y1 = cy + r * Math.sin(start);
      const x2 = cx + r * Math.cos(start + sweep), y2 = cy + r * Math.sin(start + sweep);
      const large = sweep > Math.PI ? 1 : 0;
      return `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${b.color}">${title}</path>`;
    }).join("");
    // 外周ラベル: 左右それぞれ縦位置の重なりを避ける（2行分=36確保）
    const labels = drawn.map(({ b, mid }) => {
      const side = Math.cos(mid) >= 0 ? 1 : -1;
      return {
        b, side,
        px: cx + r * Math.cos(mid), py: cy + r * Math.sin(mid),
        lx: cx + side * (r + 26),
        ly: cy + (r + 18) * Math.sin(mid),
      };
    });
    for (const side of [1, -1]) {
      const col = labels.filter((l) => l.side === side)
        .sort((a, b2) => a.ly - b2.ly);
      for (let i = 1; i < col.length; i++) {
        if (col[i].ly - col[i - 1].ly < 36) col[i].ly = col[i - 1].ly + 36;
      }
      const overflow = col.length ? col[col.length - 1].ly - (H - 20) : 0;
      if (overflow > 0) for (const l of col) l.ly -= overflow;
      for (let i = col.length - 2; i >= 0; i--) {
        if (col[i + 1].ly - col[i].ly < 36) col[i].ly = col[i + 1].ly - 36;
      }
      for (const l of col) l.ly = Math.max(20, Math.min(H - 20, l.ly));
    }
    const labelHtml = labels.map(({ b, side, px, py, lx, ly }) => {
      const anchor = side > 0 ? "start" : "end";
      const tx = lx + side * 4;
      // 1行目=区分、2行目=便数（割合）。1行にまとめると左右の
      // ラベルが viewBox 端からはみ出し、先頭文字が切れて円に
      // 重なって見える（2026-12-14 実機確認）ため2行に分ける。
      return `<polyline class="rank-pie-leader" points="${px.toFixed(1)},${py.toFixed(1)} ${(cx + side * (r + 16)).toFixed(1)},${ly.toFixed(1)} ${lx.toFixed(1)},${ly.toFixed(1)}" fill="none"/>` +
        `<text class="rank-pie-label" x="${tx.toFixed(1)}" y="${(ly - 3).toFixed(1)}" text-anchor="${anchor}">${escapeHtml(b.label)}</text>` +
        `<text class="rank-pie-label-sub" x="${tx.toFixed(1)}" y="${(ly + 16).toFixed(1)}" text-anchor="${anchor}">${b.count.toLocaleString("ja-JP")}便（${b.percent.toFixed(1)}%）</text>`;
    }).join("");
    const filteredNote = (rankingRouteFilters.size || rankingHours.size ||
        rankingOperatorFilters.size || rankingCategoryFilters.size ||
        rankingSectionApplied ||
        (rankingRunningOnly && !view.finalized))
      ? "フィルター適用中のため、フィルター後の便が母数です。"
      : "定刻便を含む観測できた全便が母数です。";
    rankingChartExportInfo = {
      kind: "pie",
      title: "最大遅れ時間の頻度",
      serviceDate: view.serviceDate,
      lines: rankingChartMetaLines(view, pie.total, null),
    };
    return `<div class="rank-pie" id="rank-distribution"><h3>最大遅れ時間の頻度</h3>` +
      `<div class="rank-count">母数 ${pie.total.toLocaleString("ja-JP")}便。区分は0〜2分（遅延なし含む）、3〜5分、以降5分ずつで、末尾の小さい区分は「○分以上」にまとめます。実績が1度も取れなかった便は含みません。${filteredNote}</div>` +
      `<div class="rank-chart-actions">${rankingChartExportButtonHtml()}</div>` +
      `<svg class="rank-pie-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="最大遅れ時間の頻度円グラフ">${slices}${labelHtml}</svg></div>`;
  }
  // グラフの画像化（2026-12-19 ユーザー要望）: 区間折れ線グラフ・
  // 円グラフを、対象日と適用中フィルターを埋め込んだPNGにして
  // 共有シート（対応端末）またはダウンロードで渡す。グラフSVGは
  // CSSクラスで色付けされているため、複製に計算済みスタイルを
  // インライン化してから画像化する。
  async function exportRankingChartImage() {
    const info = rankingChartExportInfo;
    const container = $("rank-distribution");
    if (!info || !container) return;
    const svgs = [...container.querySelectorAll("svg")];
    if (!svgs.length) return;
    const urls = [];
    let blob = null;
    const filename = `kumamoto-bus-ranking_${info.serviceDate || ""}_` +
      `${info.kind}.png`;
    try {
      const images = [];
      for (const svg of svgs) {
        const vb = (svg.getAttribute("viewBox") || "0 0 640 320")
          .split(/\s+/).map(Number);
        const clone = svg.cloneNode(true);
        const origEls = [svg, ...svg.querySelectorAll("*")];
        const cloneEls = [clone, ...clone.querySelectorAll("*")];
        const props = ["fill", "stroke", "stroke-width", "stroke-dasharray",
          "stroke-linejoin", "stroke-linecap", "opacity", "font-size",
          "font-weight", "font-family"];
        origEls.forEach((orig, i) => {
          const cs = getComputedStyle(orig);
          cloneEls[i].setAttribute("style",
            props.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";"));
        });
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", String(vb[2]));
        clone.setAttribute("height", String(vb[3]));
        clone.removeAttribute("class");
        const url = URL.createObjectURL(new Blob(
          [new XMLSerializer().serializeToString(clone)],
          { type: "image/svg+xml;charset=utf-8" }));
        urls.push(url);
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = url;
        });
        images.push({ img, w: vb[2], h: vb[3] });
      }
      const rootStyle = getComputedStyle(document.documentElement);
      const bg = rootStyle.getPropertyValue("--bg").trim() || "#101214";
      const textColor = rootStyle.getPropertyValue("--text").trim() || "#f2f0e9";
      const dimColor = rootStyle.getPropertyValue("--dim").trim() || "#9aa0a3";
      const fontFamily = rootStyle.getPropertyValue("--font-sans").trim() ||
        "sans-serif";
      const W = 1200, margin = 48, contentW = W - margin * 2;
      const lines = [...info.lines];
      const footer = "熊本 バス発車案内（kumamoto-board.pages.dev）／" +
        "データ：バスきたくまさん オープンデータ（CC BY 4.0）";
      // 見出し・説明行の高さを先に測る（canvas で折り返す）
      const measure = document.createElement("canvas").getContext("2d");
      const wrap = (text, font) => {
        measure.font = font;
        const out = [];
        let cur = "";
        for (const ch of text) {
          if (cur && measure.measureText(cur + ch).width > contentW) {
            out.push(cur);
            cur = ch;
          } else {
            cur += ch;
          }
        }
        if (cur) out.push(cur);
        return out;
      };
      const titleFont = `900 42px ${fontFamily}`;
      const lineFont = `400 28px ${fontFamily}`;
      const titleLines = wrap(info.title, titleFont);
      const bodyLines = lines.flatMap((l) => wrap(l, lineFont));
      const footerLines = wrap(footer, `400 24px ${fontFamily}`);
      const headerH = margin + titleLines.length * 54 + 12 +
        bodyLines.length * 40 + 24;
      const chartHeights = images.map(({ w, h }) => contentW * h / w);
      const footerH = 20 + footerLines.length * 34 + margin;
      const H = Math.ceil(headerH +
        chartHeights.reduce((a, b) => a + b, 0) + footerH);
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);
      let y = margin;
      ctx.fillStyle = textColor;
      ctx.font = titleFont;
      ctx.textBaseline = "top";
      for (const l of titleLines) { ctx.fillText(l, margin, y); y += 54; }
      y += 12;
      ctx.font = lineFont;
      for (const l of bodyLines) { ctx.fillText(l, margin, y); y += 40; }
      y += 24;
      images.forEach(({ img }, i) => {
        ctx.drawImage(img, margin, y, contentW, chartHeights[i]);
        y += chartHeights[i];
      });
      y += 20;
      ctx.fillStyle = dimColor;
      ctx.font = `400 24px ${fontFamily}`;
      for (const l of footerLines) { ctx.fillText(l, margin, y); y += 34; }
      blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("toBlob failed");
      const file = new File([blob], filename, { type: "image/png" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: info.title,
          text: `${info.title}\n${lines.join("\n")}` });
        return;
      }
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      if (e && e.name === "AbortError") return; // 共有シートを閉じただけ
      // 共有に失敗したらダウンロードに倒す
      if (blob) {
        const url = URL.createObjectURL(blob);
        urls.push(url);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        alert("グラフ画像を作成できませんでした。");
      }
    } finally {
      setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 60000);
    }
  }
  function renderRanking() {
    // 表示を開いた時・表示中の定期更新で取得（60秒スロットル。
    // デバッグモードでは取得しない）
    loadRanking(false);
    const todayStr = currentServiceDateStr();
    const dayButtons =
      `<div class="rank-days">` +
      `<button class="chip${rankingDay === "today" ? " active" : ""}" data-rank-day="today" type="button">当日分</button>` +
      `<button class="chip${rankingDay === "prev" ? " active" : ""}" data-rank-day="prev" type="button">前日分</button>` +
      `<label class="rank-date-label">日付指定 <input id="rank-date-input" class="rank-date-input" type="date" min="${RANKING_EARLIEST_DATE}" max="${todayStr}" value="${escapeHtml(rankingDateStr)}"></label>` +
      `</div>`;
    if (debugMode) {
      return `<div class="rank-head"><h2>遅延ランキング</h2>${dayButtons}</div>` +
        `<div class="empty">デバッグモードは遅延ランキングには適用しません（12時間前のランキングは表示しません）。通常モードに戻すと表示されます。</div>` +
        rankingExplainHtml(null);
    }
    const isCustom = rankingDay === "date";
    const view = isCustom
      ? (rankingCustom && rankingCustom.date === rankingDateStr ? rankingCustom.view : null)
      : (rankingData ? rankingData[rankingDay] : null);
    const showKey = isCustom ? rankingDateStr : rankingDay;
    // 日付と「○○時点」は常時表示。確定済みの日は確定扱いと分かる表示
    const dateLine = view
      ? `<div class="rank-date">${escapeHtml(fmtServiceDate(view.serviceDate))}分` +
        (view.finalized ? `（確定）` : "") +
        (view.generatedAt !== null
          ? `・${fmtJstMonthDayTime(view.generatedAt * 1000)}時点` : "") +
        `</div>`
      : "";
    let body = "";
    if (isCustom && rankingCustomLoading && !view) {
      body = `<div class="loading">ランキングを読み込み中…</div>`;
    } else if (isCustom && rankingCustomError && !view) {
      body = `<div class="empty">指定日のランキングデータを取得できませんでした。しばらくしてから「更新」を押してください。</div>`;
    } else if (!isCustom && !rankingData && rankingError) {
      body = `<div class="empty">ランキングデータを取得できませんでした。しばらくしてから「更新」を押してください。</div>`;
    } else if (!isCustom && !rankingData) {
      body = `<div class="loading">ランキングを読み込み中…</div>`;
    } else if (!view) {
      body = `<div class="empty">${isCustom
        ? `${escapeHtml(fmtServiceDate(rankingDateStr))}分のランキングデータはありません（保持範囲は2026年12月13日以降の90日分です）。`
        : `${rankingDay === "today" ? "当日分" : "前日分"}のランキングデータはまだありません。`}</div>`;
    } else if (view.observedCount === 0) {
      body = `<div class="empty">まだ実績を観測できた便がありません。</div>`;
    } else {
      const runningOnlyActive = rankingRunningOnly && !view.finalized;
      let filtered = filterRankingOperator(filterRankingRunning(
        filterRankingByHours(
          filterRankingCategory(
            filterRankingEntries(view.entries, rankingRouteFilters),
            rankingCategoryFilters),
          rankingHours, rankingHourBasis), runningOnlyActive),
        rankingOperatorFilters);
      // 区間フィルター: 区間実績は蓄積側で計算して受け取る。
      // 読み込み中・取得不可の間は誤解を避けるため一覧を出さない
      let sectionMetrics = null;
      let sectionRoutes = [];
      let sectionRouteState = null;
      let sectionState = null; // loading | unavailable | error | ok
      if (rankingSectionApplied && view.serviceDate) {
        loadRankingSection(view.serviceDate);
        const sec = rankingSectionCache.get(rankingSectionKey(
          view.serviceDate, rankingSectionApplied.from,
          rankingSectionApplied.to));
        sectionState = sec ? sec.status : "loading";
        if (sec && sec.status === "ok") {
          sectionMetrics = sec.trips;
          sectionRoutes = Array.isArray(sec.routes) ? sec.routes : [];
          sectionRouteState = rankingSectionRouteState(view, sec);
          filtered = sortRankingSectionEntries(
            filterRankingSectionRoutes(
              filterRankingSection(filtered, sectionMetrics),
              sectionMetrics, sectionRouteState.excluded),
            sectionMetrics, rankingSectionSort);
        } else {
          filtered = [];
        }
      }
      const showCount = rankingShowCount[showKey] || RANKING_PAGE_SIZE;
      const show = Math.min(showCount, filtered.length);
      const rows = filtered.slice(0, show)
        .map((e, i) => rankingEntryHtml(e, i + 1, view.serviceDate,
          sectionMetrics ? rankingSectionMetricOf(sectionMetrics, e) : null))
        .join("");
      const more = show < filtered.length
        ? `<button class="rank-more" data-rank-more="1" type="button">もっと表示（残り${(filtered.length - show).toLocaleString("ja-JP")}件）</button>`
        : "";
      const runningLine = runningOnlyActive
        ? `<div class="rank-count">運行中フィルター適用中：運行中の便のみ ${filtered.length.toLocaleString("ja-JP")}件／全${view.observedCount.toLocaleString("ja-JP")}件 <button class="chip" data-rank-running-clear="1" type="button">解除</button></div>`
        : "";
      const hourLine = rankingHours.size
        ? `<div class="rank-count">時間帯フィルター適用中：最大増加区間が${[...rankingHours].sort((a, b) => a - b).map(rankingHourLabel).join("・")}（${rankingHourBasis === "actual" ? "実績時刻" : "定刻"}基準） ${filtered.length.toLocaleString("ja-JP")}件／全${view.observedCount.toLocaleString("ja-JP")}件 <button class="chip" data-rank-hour-clear="1" type="button">解除</button></div>`
        : "";
      const operatorLine = rankingOperatorFilters.size
        ? `<div class="rank-count">運行会社フィルター適用中：${[...rankingOperatorFilters.values()].map((f) => escapeHtml(opName(f.op)) + (f.office ? `（${escapeHtml(f.office)}）` : "")).join("、")} ${filtered.length.toLocaleString("ja-JP")}件／全${view.observedCount.toLocaleString("ja-JP")}件 <button class="chip" data-rank-operator-clear="1" type="button">解除</button></div>`
        : "";
      const categoryLine = rankingCategoryFilters.size
        ? `<div class="rank-count">区分フィルター適用中：${[...rankingCategoryFilters].map((k) => escapeHtml(rankingCategoryLabel(k))).join("、")} ${filtered.length.toLocaleString("ja-JP")}件／全${view.observedCount.toLocaleString("ja-JP")}件 <button class="chip" data-rank-category-clear="1" type="button">解除</button></div>`
        : "";
      const filterLine = rankingRouteFilters.size
        ? `<div class="rank-count">系統フィルター適用中：${[...rankingRouteFilters.values()].map((f) => `${escapeHtml(f.label)}（${escapeHtml(opShort(f.op))}）`).join("、")} ${filtered.length.toLocaleString("ja-JP")}件／全${view.observedCount.toLocaleString("ja-JP")}件 <button class="chip" data-rank-route-clear="1" type="button">解除</button></div>`
        : "";
      const sectionRouteNote = sectionRoutes.length > 1 && sectionRouteState
        ? `・経路${sectionRoutes.filter((r) =>
            !sectionRouteState.excluded.has(r.id)).length}/${sectionRoutes.length}選択中`
        : "";
      const sectionLine = rankingSectionApplied
        ? `<div class="rank-count">区間フィルター適用中：${escapeHtml(rankingSectionApplied.from)}→${escapeHtml(rankingSectionApplied.to)}（${escapeHtml((RANKING_SECTION_SORTS.find((s) => s.key === rankingSectionSort) || {}).label || "")}${sectionRouteNote}） ${sectionState === "ok" ? `${filtered.length.toLocaleString("ja-JP")}件／全${view.observedCount.toLocaleString("ja-JP")}件` : sectionState === "unavailable" ? "この日は各停実績が無いため使えません" : sectionState === "error" ? "区間データを読み込めませんでした" : "区間データを読み込み中…"} <button class="chip" data-rank-section-clear="1" type="button">解除</button></div>`
        : "";
      body =
        runningLine + hourLine + operatorLine + sectionLine + categoryLine + filterLine +
        `<div class="rank-count" id="rank-trips">観測できた便 ${filtered.length.toLocaleString("ja-JP")}件中 ${show.toLocaleString("ja-JP")}件を表示（定刻便含む）</div>` +
        (filtered.length
          ? `<div class="rank-list">${rows}</div>${more}`
          : `<div class="empty">${rankingSectionApplied && sectionState !== "ok"
              ? (sectionState === "unavailable"
                ? "この日は各停実績の記録が無いため、区間フィルターは使えません。"
                : sectionState === "error"
                  ? "区間データを読み込めませんでした。しばらくしてから「更新」を押してください。"
                  : "区間データを読み込み中…")
              : (rankingRouteFilters.size || rankingCategoryFilters.size || rankingHours.size || runningOnlyActive || rankingOperatorFilters.size || rankingSectionApplied)
              ? "フィルター条件に合う便はありませんでした。"
              : "表示できる便はありませんでした。"}</div>`) +
        rankingDelayPieHtml(view) +
        `<div class="rank-aggs">` +
          rankingAggHtml("系統別集計", view.byRoute, true, "rank-routes") +
          rankingAggHtml("事業者別集計", view.byOperator, false, "rank-operators") +
        `</div>`;
    }
    // フィード鮮度異常（古い応答に固定されている疑い）は常時表示する
    const staleFeeds = rankingFeedHealth && Array.isArray(rankingFeedHealth.stale)
      ? rankingFeedHealth.stale : [];
    const healthLine = staleFeeds.length && !isCustom
      ? `<div class="rank-date">注意：運行情報フィードの更新が止まっている可能性があります（${staleFeeds.length}件）。表示は古い情報に基づく場合があります。</div>`
      : "";
    const pastHealthLine = view && view.health && view.health.staleObservations > 0
      ? `<div class="rank-date">この日はフィード鮮度異常の観測がありました（${view.health.staleObservations.toLocaleString("ja-JP")}回）。欠測区間の遅れは含みません。</div>`
      : "";
    // 便別／分布／系統別／事業者別へのジャンプ（スペース版と同じ並び）
    const jumpHtml = view && view.observedCount > 0
      ? `<div class="rank-jump" role="group" aria-label="遅延ランキング内の移動">` +
        [["rank-trips", "便別"], ["rank-distribution", "分布"],
         ["rank-routes", "系統別"], ["rank-operators", "事業者別"]]
          .map(([id, label]) =>
            `<button class="chip" data-rank-jump="${id}" type="button" aria-label="${label}へ移動">${label}</button>`)
          .join("") +
        `</div>`
      : "";
    return `<div class="rank-head"><h2>遅延ランキング</h2>${dayButtons}</div>` +
      dateLine + healthLine + pastHealthLine + jumpHtml +
      `<div class="rank-filters">${rankingRunningFilterToggleHtml(view)}${rankingHourFilterToggleHtml()}${rankingOperatorFilterToggleHtml()}${rankingSectionToggleHtml()}${rankingFilterToggleHtml()}</div>` +
      rankingHourFilterPanelHtml(view) + rankingOperatorFilterPanelHtml(view) +
      rankingSectionPanelHtml(view) + rankingFilterPanelHtml(view) +
      rankingExplainHtml(view) + body;
  }

  // 系統検索・日付入力中は分境界再描画で入力を消さない
  function rankingInputFocused() {
    const a = document.activeElement;
    return !!a && (a.id === "rank-filter-search" || a.id === "rank-date-input" ||
      a.id === "rank-section-from" || a.id === "rank-section-to");
  }

  // --- その他の停留所（検索・停留所ページ） ---
  function arrivalNoteHtml(count) {
    if (!count) return "";
    const note = showArrivals
      ? `降車専用・終点到着 ${count}便を表示中`
      : `降車専用・終点到着 ${count}便は表示していません`;
    return `<div class="arrival-note"><span>${escapeHtml(note)}</span>` +
      `<button class="chip arrival-toggle${showArrivals ? " active" : ""}" type="button" data-arrival-toggle="1" aria-pressed="${showArrivals ? "true" : "false"}">着便 ${showArrivals ? "ON" : "OFF"}</button></div>`;
  }
  // 桜町BT・熊本駅前ののりば地図リンク（data.json の stopCoords。
  // 座標は [緯度×100000, 経度×100000]。無ければリンクなし）
  function terminalMapUrl(platform) {
    const c = DATA && DATA.stopCoords
      ? DATA.stopCoords[currentStop + "_" + platform] : null;
    if (!c) return null;
    return googleMapsUrl(c[0] / 100000, c[1] / 100000);
  }
  function indexStopById(id) {
    const idx = stopsIndexState.data;
    if (!idx) return null;
    if (idx._byId) return idx._byId.get(id) || null;
    return idx.stops.find((s) => s.id === id) ||
      idx.stops.find((s) => (s.memberIds || []).includes(id)) || null;
  }
  // 基礎IDから検索候補表示用オブジェクトを引く。異なるバス停名の
  // 統合は統合元バス停の候補（名前・当日便数・事業者は統合元分）、
  // それ以外は停留所そのものの候補。お気に入り・最近見た停留所の
  // 表示に使う。括弧書き同名統合の統合元IDは、候補表示は統合名の
  // まま開くIDだけ統合元を保持する（選んだバス停を先頭に出すため）。
  function candidateForId(id) {
    const group = indexStopById(id);
    if (!group) return { id, name: id };
    const candidates = group._candidates || expandStopCandidates(group);
    const found = candidates.find((c) => c.id === id);
    if (found) return found;
    return { ...candidates[0], id, memberId: id };
  }
  // 統合前の基礎ID（検索で選んだ統合元・旧URL・お気に入り・最近
  // 見た停留所）は代表IDへ寄せず、そのまま保持する
  // （2026-12-28 ユーザー指示。選んだバス停を先頭に出すため）。
  // ここでは重複だけを取り除く。
  function migrateStopIds() {
    const fav = [...new Set(favoriteStops)].slice(0, 10);
    if (JSON.stringify(fav) !== JSON.stringify(favoriteStops)) {
      favoriteStops = fav;
      saveIdList("board-favorite-stops", favoriteStops);
    }
    const rec = [...new Set(recentStops)].slice(0, RECENT_STOPS_MAX);
    if (JSON.stringify(rec) !== JSON.stringify(recentStops)) {
      recentStops = rec;
      saveIdList("board-recent-stops", recentStops);
    }
  }
  function starButtonHtml(id) {
    const fav = favoriteStops.includes(id);
    return `<button class="star-btn${fav ? " fav" : ""}" type="button" data-fav-toggle="${escapeHtml(id)}" aria-pressed="${fav ? "true" : "false"}" aria-label="${fav ? "お気に入りから外す" : "お気に入りに登録"}">${fav ? "★" : "☆"}</button>`;
  }
  function stopCandidateHtml(stop) {
    const ops = (stop.ops || []).map((op) => {
      const info = stopsIndexState.data && stopsIndexState.data.operators
        ? stopsIndexState.data.operators[op] : null;
      const short = (info && info.short) || opShort(op);
      return `<span class="stop-op-chip">${escapeHtml(short)}</span>`;
    }).join("");
    const count = stop.count === null || stop.count === undefined
      ? "" : stop.count > 0 ? `当日${stop.count}便` : "当日便なし";
    return `<div class="stop-result" data-stop-select="${escapeHtml(stop.id)}" role="button" tabindex="0">` +
      `<span class="stop-result-main"><span class="stop-result-name">${escapeHtml(stop.name || stop.id)}</span>` +
      `<span class="stop-result-meta">${ops}${count ? `<span class="stop-result-count">${escapeHtml(count)}</span>` : ""}</span></span>` +
      starButtonHtml(stop.id) + `</div>`;
  }
  function searchResultsHtml() {
    let html = favNotice
      ? `<div class="fav-notice">${escapeHtml(favNotice)}</div>` : "";
    const query = stopQuery.trim();
    if (query) {
      if (stopsIndexState.status === "loading" && !stopsIndexState.data) {
        return html + `<div class="loading">停留所一覧を読み込み中…<button class="chip" type="button" data-other-retry="1">再取得</button></div>`;
      }
      if (stopsIndexState.status === "error" && !stopsIndexState.data) {
        return html + `<div class="empty">停留所一覧を取得できませんでした。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`;
      }
      const stops = stopsIndexState.data ? stopsIndexState.data.stops : [];
      const all = searchStops(stops, query, Number.MAX_SAFE_INTEGER);
      const shown = all.slice(0, 100);
      if (!shown.length) {
        return html + `<div class="empty">「${escapeHtml(query)}」に一致する停留所はありません。</div>`;
      }
      html += shown.map(stopCandidateHtml).join("");
      if (all.length > shown.length) {
        html += `<div class="stop-search-note">上位${shown.length}件を表示しています（全${all.length}件）。前方一致・当日便数の多い順です。</div>`;
      }
      return html;
    }
    const rowFor = (id) => stopCandidateHtml(candidateForId(id));
    html += `<div class="stop-section-head">お気に入り（${favoriteStops.length}/10）</div>`;
    html += favoriteStops.length
      ? favoriteStops.map(rowFor).join("")
      : `<div class="empty">お気に入りはまだありません。停留所ページや検索候補の☆で登録できます（最大10件）。</div>`;
    if (recentStops.length) {
      html += `<div class="stop-section-head">最近見た停留所</div>` +
        recentStops.map(rowFor).join("");
    }
    if (stopsIndexState.status === "error" && !stopsIndexState.data) {
      html += `<div class="empty">停留所一覧を取得できませんでした。検索は使えませんが、お気に入り・最近見た停留所は開けます。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`;
    } else {
      html += `<div class="stop-search-note">停留所名または読み（ひらがな・カタカナ）で検索できます。</div>`;
    }
    return html;
  }
  function updateSearchResults() {
    const el = $("stop-search-results");
    if (!el) return false;
    el.innerHTML = searchResultsHtml();
    return true;
  }
  function toggleFavorite(id) {
    const r = toggleFavoriteList(favoriteStops, id, 10);
    if (r.full) {
      favNotice = "お気に入りは最大10件までです。登録するには、どれか1件を☆で外してください。";
    } else {
      favoriteStops = r.list;
      saveIdList("board-favorite-stops", favoriteStops);
      favNotice = "";
    }
    if (viewMode === "other" && otherScreen === "search") {
      if (!updateSearchResults()) render();
    } else {
      render();
    }
  }
  // poleId 指定時は、その乗り場のタブを開いた扱いにする
  // （最寄り表示ののりばタップ。2027-01-03 ユーザー指示）。
  // バス停名タップ（poleId なし）はそのバス停を中心バス停に
  // したまとめ表示を開く。
  function selectOtherStop(id, poleId) {
    if (id === "100002" || id === "100339") {
      // 既存2ターミナルは従来の発車案内で表示する
      viewMode = "stop";
      currentStop = id;
      const platform = poleId ? platformOf(poleId) : "";
      currentTab = platform ? "pf" + platform : "summary";
      localStorage.setItem("board-view", "stop");
      localStorage.setItem("board-terminal",
        id === "100339" ? "ekimae" : "sakuramachi");
      updateStopUrl(null);
      pendingAnchor = currentTab !== "summary";
      renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
      if (!pendingAnchor) window.scrollTo(0, 0);
      return;
    }
    viewMode = "other";
    otherStopId = id;
    otherScreen = "page";
    otherTab = poleId ? "pole:" + poleId : "summary";
    favNotice = "";
    localStorage.setItem("board-view", "other");
    localStorage.setItem("board-other-stop", id);
    localStorage.setItem("board-other-screen", "page");
    recentStops = pushRecentList(recentStops, id, RECENT_STOPS_MAX);
    saveIdList("board-recent-stops", recentStops);
    updateStopUrl(id);
    pendingAnchor = otherTab !== "summary";
    ensureOtherData();
    renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
    if (!pendingAnchor) window.scrollTo(0, 0);
  }
  function openStopSearch() {
    viewMode = "other";
    otherScreen = "search";
    localStorage.setItem("board-view", "other");
    localStorage.setItem("board-other-screen", "search");
    updateStopUrl(null);
    pendingAnchor = false;
    focusSearchInput = true;
    ensureOtherData();
    renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
    window.scrollTo(0, 0);
  }
  // --- 位置基準の最寄りバス停（2027-01-03 ユーザー指示） ---
  // 検索画面の「現在位置から探す」「地図で位置を指定」から入る。
  // 基準位置は端末内だけで処理する。距離は直線距離基準で明示し、
  // バス停リストではなく最寄りの発車案内（まとめ）を直接出し、
  // 「続きへ」で2番目、3番目…を追加する。乗り場ごとの表示
  // 本数は最低2本、経路案内リンクは乗り場ごとに置く。
  function startNearest(basis) {
    nearestBasis = basis;
    nearestShown = 1;
    nearestNotice = "";
    nearestList = stopsIndexState.data
      ? nearestStopsByLocation(
          stopsIndexState.data.stops, basis.lat, basis.lon)
      : [];
    viewMode = "other";
    otherScreen = "nearest";
    localStorage.setItem("board-view", "other");
    localStorage.setItem("board-other-screen", "search");
    updateStopUrl(null);
    pendingAnchor = false;
    ensureOtherData();
    renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
    window.scrollTo(0, 0);
  }
  function locateAndStartNearest() {
    if (locating) return;
    if (!navigator.geolocation) {
      nearestNotice =
        "この端末・ブラウザでは位置情報を取得できません。" +
        "「地図で位置を指定」をご利用ください。";
      render();
      return;
    }
    locating = true;
    nearestNotice = "現在位置を取得中…";
    render();
    navigator.geolocation.getCurrentPosition((pos) => {
      locating = false;
      startNearest({
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        label: "現在位置",
        accuracy: Number.isFinite(pos.coords.accuracy)
          ? Math.round(pos.coords.accuracy) : null,
      });
    }, () => {
      locating = false;
      nearestNotice =
        "現在位置を取得できませんでした。位置情報の許可を確認するか、" +
        "「地図で位置を指定」をご利用ください。";
      if (viewMode === "other" && otherScreen === "search") render();
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  }
  function openMapPick() {
    const base = nearestBasis ||
      { lat: 32.8031, lon: 130.7079 }; // 熊本市中心部
    mapPick = {
      centerLat: base.lat, centerLon: base.lon,
      pinLat: base.lat, pinLon: base.lon, zoom: 15,
    };
    viewMode = "other";
    otherScreen = "map";
    localStorage.setItem("board-view", "other");
    localStorage.setItem("board-other-screen", "search");
    updateStopUrl(null);
    pendingAnchor = false;
    ensureOtherData();
    renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
    window.scrollTo(0, 0);
  }
  // 地図タイル（OpenStreetMap標準タイル。自前描画でCDN依存なし。
  // 帰属表示を常時出し、タイルは表示範囲分だけ取得する）
  function lonToTileX(lon, zoom) {
    return (lon + 180) / 360 * Math.pow(2, zoom);
  }
  function latToTileY(lat, zoom) {
    const rad = lat * Math.PI / 180;
    return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) /
      2 * Math.pow(2, zoom);
  }
  function tileXToLon(x, zoom) {
    return x / Math.pow(2, zoom) * 360 - 180;
  }
  function tileYToLat(y, zoom) {
    const n = Math.PI - 2 * Math.PI * y / Math.pow(2, zoom);
    return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }
  function updateMapPickTiles() {
    const box = $("map-pick");
    if (!box || !mapPick) return;
    const w = box.clientWidth, h = box.clientHeight;
    if (!w || !h) return;
    const zoom = mapPick.zoom;
    const cx = lonToTileX(mapPick.centerLon, zoom) * 256;
    const cy = latToTileY(mapPick.centerLat, zoom) * 256;
    const x0 = Math.floor((cx - w / 2) / 256);
    const x1 = Math.floor((cx + w / 2) / 256);
    const y0 = Math.floor((cy - h / 2) / 256);
    const y1 = Math.floor((cy + h / 2) / 256);
    const maxTile = Math.pow(2, zoom) - 1;
    let html = "";
    for (let ty = y0; ty <= y1; ty++) {
      if (ty < 0 || ty > maxTile) continue;
      for (let tx = x0; tx <= x1; tx++) {
        const wrapped = ((tx % (maxTile + 1)) + maxTile + 1) % (maxTile + 1);
        html += `<img class="map-tile" alt="" draggable="false" ` +
          `src="https://tile.openstreetmap.org/${zoom}/${wrapped}/${ty}.png" ` +
          `style="left:${Math.round(tx * 256 - (cx - w / 2))}px;` +
          `top:${Math.round(ty * 256 - (cy - h / 2))}px">`;
      }
    }
    $("map-tiles").innerHTML = html;
    const pin = $("map-pin");
    if (pin) {
      const px = lonToTileX(mapPick.pinLon, zoom) * 256 - (cx - w / 2);
      const py = latToTileY(mapPick.pinLat, zoom) * 256 - (cy - h / 2);
      pin.style.left = Math.round(px) + "px";
      pin.style.top = Math.round(py) + "px";
    }
  }
  function bindMapPick() {
    const box = $("map-pick");
    if (!box || !mapPick) return;
    updateMapPickTiles();
    const pointers = new Map();
    let dragStart = null;
    let pinchStart = null;
    const toLatLon = (ev) => {
      const rect = box.getBoundingClientRect();
      const zoom = mapPick.zoom;
      const cx = lonToTileX(mapPick.centerLon, zoom) * 256;
      const cy = latToTileY(mapPick.centerLat, zoom) * 256;
      const px = cx - rect.width / 2 + (ev.clientX - rect.left);
      const py = cy - rect.height / 2 + (ev.clientY - rect.top);
      return { lat: tileYToLat(py / 256, zoom),
        lon: tileXToLon(px / 256, zoom) };
    };
    box.addEventListener("pointerdown", (ev) => {
      box.setPointerCapture(ev.pointerId);
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pointers.size === 1) {
        dragStart = { x: ev.clientX, y: ev.clientY,
          centerLat: mapPick.centerLat, centerLon: mapPick.centerLon,
          moved: false, t: Date.now() };
        pinchStart = null;
      } else if (pointers.size === 2) {
        const pts = [...pointers.values()];
        pinchStart = {
          dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
          zoom: mapPick.zoom,
        };
        dragStart = null;
      }
    });
    box.addEventListener("pointermove", (ev) => {
      if (!pointers.has(ev.pointerId)) return;
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pinchStart && pointers.size === 2) {
        const pts = [...pointers.values()];
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (dist > 0 && pinchStart.dist > 0) {
          const zoom = Math.max(10, Math.min(18,
            pinchStart.zoom + Math.round(Math.log2(dist / pinchStart.dist))));
          if (zoom !== mapPick.zoom) {
            mapPick.zoom = zoom;
            updateMapPickTiles();
          }
        }
        return;
      }
      if (!dragStart) return;
      const dx = ev.clientX - dragStart.x;
      const dy = ev.clientY - dragStart.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) dragStart.moved = true;
      if (!dragStart.moved) return;
      const zoom = mapPick.zoom;
      const cx = lonToTileX(dragStart.centerLon, zoom) * 256 - dx;
      const cy = latToTileY(dragStart.centerLat, zoom) * 256 - dy;
      mapPick.centerLon = tileXToLon(cx / 256, zoom);
      mapPick.centerLat = Math.max(-85, Math.min(85,
        tileYToLat(cy / 256, zoom)));
      updateMapPickTiles();
    });
    const finish = (ev) => {
      const wasTap = dragStart && !dragStart.moved &&
        Date.now() - dragStart.t < 600 && pointers.size === 1;
      pointers.delete(ev.pointerId);
      if (pointers.size < 2) pinchStart = null;
      if (wasTap) {
        const ll = toLatLon(ev);
        mapPick.pinLat = ll.lat;
        mapPick.pinLon = ll.lon;
        updateMapPickTiles();
      }
      if (!pointers.size) dragStart = null;
    };
    box.addEventListener("pointerup", finish);
    box.addEventListener("pointercancel", finish);
    box.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const zoom = Math.max(10, Math.min(18,
        mapPick.zoom + (ev.deltaY < 0 ? 1 : -1)));
      if (zoom !== mapPick.zoom) {
        mapPick.zoom = zoom;
        updateMapPickTiles();
      }
    }, { passive: false });
  }
  // すべて／のりば別／ポールごとのタブの行一覧（発車＋着便を定刻順に混ぜる）。
  // 次発・初期アンカーは乗車できる便だけで決める。
  function allRowsHtml(boarding, arrivals, nowUnix, dayStart, opts) {
    const options = opts || {};
    const rows = [...boarding, ...arrivals]
      .sort((a, b) => a.schedUnix - b.schedUnix ||
        (a.arrivalOnly ? 1 : 0) - (b.arrivalOnly ? 1 : 0));
    const upcoming = boarding.filter((d) => !d.departed && !d.cancelled && !d.skipped);
    const nextMinute = upcoming.length
      ? Math.min(...upcoming.map((d) => Math.floor(d.predictedUnix / 60))) : null;
    const nextKeys = new Set(upcoming
      .filter((d) => Math.floor(d.predictedUnix / 60) === nextMinute)
      .map(depKeyOf));
    const anchorDep = boarding.find((d) => !d.departed &&
        (d.predictedUnix >= nowUnix ||
          (d.originStop &&
            Math.floor(departureBasisUnix(d) / 60) === Math.floor(nowUnix / 60)))) ||
      rows.find((d) => !d.departed && d.predictedUnix >= nowUnix) || null;
    const html = rows.map((d) => rowHtml(d, !!options.showPole, nowUnix, dayStart, {
      isNext: nextKeys.has(depKeyOf(d)),
      anchor: anchorDep === d,
      poleSymbol: options.poleSymbols && options.poleCount > 1
        ? options.poleSymbols[d.stopId] : null,
      poleBadge: options.poleBadges ? options.poleBadges[d.stopId] : null,
      mapUrl: options.mapUrlFor ? options.mapUrlFor(d) : null,
    })).join("");
    return { html, anchorDep, rowCount: rows.length };
  }
  // すべてタブの色とバス停名の対応凡例＋表示オン／オフ切替
  // （2027-01-03 ユーザー指示）。中心バス停は枠線のみのチップで
  // オフにできず、周辺バス停はタップで表示を切り替える
  // （初期設定は中心バス停のみオン）。
  function poleBadgeLegendHtml(poles, selectedBaseId, fallbackName,
      enabledBases) {
    const entries = poleBadgeLegend(poles, selectedBaseId, fallbackName);
    if (!entries.length) return "";
    return `<div class="pole-badge-legend" role="group" aria-label="表示するバス停の切替">` +
      entries.map((entry) => {
        if (entry.center) {
          return `<span class="pole-badge-legend-item is-center" title="中心バス停はオフにできません">${escapeHtml(entry.fullName)}（中心）</span>`;
        }
        const enabled = !enabledBases || enabledBases.has(entry.base);
        return `<button class="pole-badge-legend-item pole-badge-toggle stop-c${entry.colorIndex}${enabled ? "" : " is-off"}" type="button" data-all-base-toggle="${escapeHtml(entry.base)}" aria-pressed="${enabled ? "true" : "false"}" title="${escapeHtml(entry.fullName)}の便を${enabled ? "非表示" : "表示"}にする">${enabled ? "●" : "○"}${escapeHtml(entry.fullName)}</button>`;
      }).join("") + `</div>`;
  }
  // 04:00前は前運行日分（prev/）を表示するのが通常で、この注記は
  // prev/ が無く翌運行日分へフォールバックした場合だけ出す。
  // その場合も終了画面はまとめタブのみで、すべて／ポールごとの
  // タブ／のりば別は翌運行日分の時刻表としてタブを機能させる。
  function nextDayNoticeHtml(serviceDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(serviceDate || "");
    const label = m ? `${Number(m[2])}/${Number(m[3])}` : serviceDate;
    return `<div class="empty">翌運行日（${escapeHtml(label)}）分の時刻表です。発車案内は午前4時に切り替わります（前日発車済みの便は表示できません）。</div>`;
  }
  // 最寄りの発車案内（まとめ表示を直接出す）。バス停名タップで
  // そのバス停を中心バス停にした停留所ページ、のりば見出し
  // タップでそののりばのタブを開く。経路案内は乗り場ごと。
  function renderNearest(nowUnix, content) {
    const basis = nearestBasis;
    const headHtml = `<div class="stop-page-head">` +
      `<button class="chip" type="button" data-other-back="1">← 停留所検索</button>` +
      `<h2>位置から最寄りのバス停</h2></div>`;
    if (!basis) {
      content.innerHTML = headHtml +
        `<div class="empty">基準位置が指定されていません。停留所検索から「現在位置から探す」または「地図で位置を指定」を選んでください。</div>`;
      return;
    }
    const basisHtml = `<div class="nearest-basis">基準：<strong>${escapeHtml(basis.label)}</strong>` +
      (basis.accuracy !== null && basis.accuracy !== undefined
        ? `（精度約${basis.accuracy}m）` : "") +
      `<br>距離は<strong>直線距離</strong>です。実際の歩行距離は乗り場ごとの「経路」で確認できます。` +
      `<div class="loc-btns nearest-basis-btns">` +
      `<button class="loc-btn" type="button" data-locate-nearest="1"${locating ? " disabled" : ""}>現在位置から探す</button>` +
      `<button class="loc-btn" type="button" data-map-pick="1">地図で位置を指定</button>` +
      `</div></div>` +
      (nearestNotice
        ? `<div class="fav-notice">${escapeHtml(nearestNotice)}</div>` : "");
    if (!stopsIndexState.data) {
      content.innerHTML = headHtml + basisHtml +
        (stopsIndexState.status === "error"
          ? `<div class="empty">停留所一覧を取得できませんでした。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`
          : `<div class="loading">停留所一覧を読み込み中…<button class="chip" type="button" data-other-retry="1">再取得</button></div>`);
      return;
    }
    if (!nearestList.length) {
      nearestList = nearestStopsByLocation(
        stopsIndexState.data.stops, basis.lat, basis.lon);
    }
    const tripsAll = tripsAllState.data;
    if (!tripsAll) {
      content.innerHTML = headHtml + basisHtml +
        (tripsAllState.status === "error"
          ? `<div class="empty">発車情報を取得できませんでした。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`
          : `<div class="loading">発車情報を読み込み中…<button class="chip" type="button" data-other-retry="1">再取得</button></div>`);
      return;
    }
    if (debugMode && debugSnapshot &&
        debugSnapshot.serviceDate !== tripsAll.serviceDate) {
      content.innerHTML = headHtml + basisHtml +
        `<div class="empty">記録なし（デバッグ対象日 ${escapeHtml(debugSnapshot.serviceDate)} の停留所データが保持されていないため、最寄りの発車案内は再現できません）。</div>`;
      return;
    }
    if (!debugMode && (!obs || obs.serviceDate !== tripsAll.serviceDate)) {
      obs = loadObservations(tripsAll.serviceDate);
    }
    const obsForBoard = obs && obs.serviceDate === tripsAll.serviceDate
      ? obs : null;
    const shown = nearestList.slice(0, nearestShown);
    const fares = {};
    const sections = [];
    const newDepCache = new Map();
    let arrivalTotal = 0;
    shown.forEach((near, rank) => {
      const shardState = shardStates.get(near.id);
      const shard = shardState ? shardState.data : null;
      const stopHead = `<button class="nearest-stop-head" type="button" ` +
        `data-nearest-stop="${escapeHtml(near.id)}" ` +
        `aria-label="${escapeHtml(near.name)}を中心バス停にして表示">` +
        `<span class="nearest-rank">${rank + 1}番目</span>` +
        `<span class="nearest-stop-name">${escapeHtml(near.name)}</span>` +
        `<span class="nearest-dist"><span class="nearest-dist-m">${escapeHtml(formatStraightDistanceM(near.distanceM))}</span>` +
        `<span class="nearest-dist-kind">直線距離</span></span></button>`;
      if (!shard || shard.serviceDate !== tripsAll.serviceDate) {
        sections.push(`<div class="nearest-section" id="nearest-${rank}">` +
          stopHead +
          (shardState && shardState.status === "error"
            ? `<div class="empty">この停留所の発車情報を取得できませんでした。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`
            : `<div class="loading">発車情報を読み込み中…</div>`) +
          `</div>`);
        return;
      }
      Object.assign(fares, shard.fares || {});
      const allPoles = (shard.stop && shard.stop.poles) || [];
      // 最寄り表示はそのバス停自身の乗り場だけを出す（近隣併記は
      // バス停名タップで中心バス停にした停留所ページ側）
      const ownPoles = allPoles.filter(
        (pole) => !pole.base || pole.base === near.id);
      const { departures, arrivals: arrivalInputs } =
        buildShardDepartures(shard, tripsAll);
      arrivalTotal += arrivalInputs.filter(
        (d) => ownPoles.some((pole) => pole.id === d.stopId)).length;
      const boardData = {
        ...tripsAll,
        stops: { [near.id]: { name: near.name, platforms: [] } },
        fares: shard.fares || {},
      };
      if (!debugMode && obsForBoard && serverActuals) {
        const merged = mergeServerActuals(obsForBoard, serverActuals, boardData);
        if (merged) saveObservations(obsForBoard);
      }
      const board = buildBoard(boardData, near.id, RT, nowUnix, vehHistory, {
        obs: obsForBoard,
        departures,
        arrivals: showArrivals ? arrivalInputs : [],
        skipAccumulate: true,
      });
      const deps = board.deps;
      const arrivals = board.arrivals;
      const dayStart = board.dayStart;
      renderDayStart = dayStart;
      for (const d of [...deps, ...arrivals]) {
        newDepCache.set(depKeyOf(d), d);
      }
      const arrivalOnlyIds = new Set([
        ...ownPoles.filter((pole) => pole.arrivalOnly).map((pole) => pole.id),
        ...arrivalOnlyPoleIds(departures, arrivalInputs),
      ]);
      const visiblePoleList = visiblePoles(
        ownPoles, showArrivals, arrivalOnlyIds, near.id);
      const poleSymbols = poleSymbolsById(allPoles);
      // 乗り場ごとの表示本数は最低2本（2027-01-03 ユーザー指示）
      const limit = Math.max(2,
        summaryLimitForPoleCount(visiblePoleList.length));
      const upcomingArrivals = showArrivals
        ? arrivals.filter((d) => !d.departed && !d.cancelled && !d.skipped &&
            ownPoles.some((pole) => pole.id === d.stopId))
        : [];
      const ownDeps = deps.filter(
        (d) => ownPoles.some((pole) => pole.id === d.stopId));
      let body;
      if (isBeforeOperatingDay(tripsAll.serviceDate, nowUnix)) {
        body = `<div class="group-end">本日の運行は終了しました（発車案内は午前4時に切り替わります）</div>`;
      } else if (!ownDeps.length && !upcomingArrivals.length) {
        body = `<div class="group-end">${arrivalInputs.length ? "本日の発車はありません" : "本日の運行はありません"}</div>`;
      } else if (ownDeps.length &&
          ownDeps.every((d) => d.departed || d.cancelled || d.skipped) &&
          !upcomingArrivals.length) {
        body = `<div class="group-end">本日の運行は終了しました</div>`;
      } else {
        const nearestBadges = poleBadgeInfoById(
          visiblePoleList, near.id, near.name);
        const poleSections = visiblePoleList.map((pole) => {
          const arrivalOnly = isArrivalOnlyPole(pole, arrivalOnlyIds);
          const group = arrivalOnly && showArrivals
            ? arrivals.filter((d) => d.stopId === pole.id)
            : deps.filter((d) => d.stopId === pole.id);
          const { picked } = pickStopSummary(group, nowUnix, limit);
          const label = arrivalOnly
            ? "降車専用"
            : directionLabel(group, tripsAll.stopNames) ||
              pole.direction || "";
          const platformLabel = polePlatformLabel(pole) ||
            (pole.label ? String(pole.label) : "");
          const routeUrl = googleMapsDirectionsUrl(
            basis.lat, basis.lon, pole.lat, pole.lon);
          const rowsHtml = picked.length
            ? picked.map((d) => compactRowHtml(d, nowUnix, dayStart)).join("")
            : `<div class="group-end">${group.length ? "本日分は終了しました" : "本日の運行はありません"}</div>`;
          return `<div class="pf-section pole-section"><div class="pf-rows">` +
            `<div class="pole-head">` +
            `<button class="pole-head-btn" type="button" ` +
            `data-nearest-pole="${escapeHtml(near.id)}|${escapeHtml(pole.id)}" ` +
            `aria-label="${escapeHtml(near.name)}のこの乗り場のタブを開く">` +
            poleBadgeHtml(nearestBadges[pole.id], "pole-stop-summary") +
            (platformLabel
              ? `<span class="pole-platform">${escapeHtml(platformLabel)}</span>` : "") +
            (pole.dir && !platformLabel
              ? `<span class="pole-platform">${escapeHtml(pole.dir)}</span>` : "") +
            (label ? `<span class="pole-dir">${escapeHtml(label)}</span>` : "") +
            `</button>` +
            (routeUrl
              ? `<a class="pole-map" href="${escapeHtml(routeUrl)}" target="_blank" rel="noopener" aria-label="基準位置からこの乗り場へのGoogleマップ徒歩経路案内を開く">経路</a>` : "") +
            `</div>${rowsHtml}</div></div>`;
        });
        body = columnGridHtml(poleSections);
      }
      sections.push(`<div class="nearest-section" id="nearest-${rank}">` +
        stopHead + body + `</div>`);
    });
    detailData = { ...tripsAll, stops: {}, fares };
    const prevDetailDep = detailKey ? depCache.get(detailKey) : null;
    depCache = newDepCache;
    if (detailKey && prevDetailDep && !depCache.has(detailKey)) {
      depCache.set(detailKey, prevDetailDep);
    }
    const moreHtml = nearestShown < nearestList.length
      ? `<button class="nearest-more" type="button" data-nearest-more="1">続きへ` +
        `<small>${nearestShown + 1}番目に近いバス停の発車案内を表示</small></button>`
      : `<div class="stop-search-note">最寄りのバス停はここまでです（全${nearestList.length}件）。</div>`;
    content.innerHTML = headHtml + basisHtml +
      arrivalNoteHtml(arrivalTotal) + sections.join("") + moreHtml;
  }
  // すべてタブの固定表示（停留所見出し〜表示バス停選択）は
  // 固定ヘッダーの直下に貼り付く。ヘッダー高さはデバッグ
  // バナーやタブ列の有無・画面幅で変わるため実測して渡す。
  function syncHeaderHeight() {
    const header = document.querySelector("header");
    if (header) {
      const value = `${header.offsetHeight}px`;
      if (document.documentElement.style.getPropertyValue("--header-h") !==
          value) {
        document.documentElement.style.setProperty("--header-h", value);
      }
    }
  }
  function renderOther(nowUnix) {
    renderNowUnix = nowUnix;
    $("clock").textContent = new Date(nowUnix * 1000).toLocaleTimeString("ja-JP",
      { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });
    $("status").textContent = debugMode && debugSnapshot
      ? `デバッグモード（${fmtJstDateTimeSec(debugSnapshot.t)}の記録を再現中）`
      : debugMode ? "デバッグモード（12時間前の記録）"
      : rtFetchedAtMs
        ? `${fmtJstMonthDayTime(rtFetchedAtMs)}時点・${anyRt ? "RTあり" : "時刻表のみ"}`
        : "時刻表のみ";
    $("stale").innerHTML = !debugMode && rtFetchedAtMs &&
        Date.now() - rtFetchedAtMs > 10 * 60 * 1000
      ? `<div class="stale">情報が古くなっています（最終取得 ${new Date(rtFetchedAtMs).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}）。「更新」で最新情報を取得できます。</div>`
      : "";
    const caution = (DATA && DATA.referenceCaution) ||
      (tripsAllState.data && tripsAllState.data.referenceCaution);
    $("caution").innerHTML = caution
      ? `<div class="caution">${escapeHtml(caution)}</div>` : "";
    ensureOtherData();
    const content = $("content");
    if (otherScreen === "search") {
      $("tabs-wrap").style.display = "none";
      $("alerts").style.display = "none";
      const input = $("stop-search-input");
      if (input && document.activeElement === input) {
        // 入力中は再描画しない（候補だけ input イベントで更新する）
        lastMinute = Math.floor(nowUnix / 60);
        return;
      }
      content.innerHTML =
        `<div class="stop-search"><input id="stop-search-input" type="search" ` +
        `placeholder="停留所名・読みで検索" value="${escapeHtml(stopQuery)}" ` +
        `autocomplete="off" enterkeyhint="search">` +
        `<div class="loc-btns">` +
        `<button class="loc-btn" type="button" data-locate-nearest="1"${locating ? " disabled" : ""}>現在位置から探す<small>端末の位置情報を使う</small></button>` +
        `<button class="loc-btn" type="button" data-map-pick="1">地図で位置を指定<small>地図をタップして決める</small></button>` +
        `</div>` +
        (nearestNotice
          ? `<div class="fav-notice">${escapeHtml(nearestNotice)}</div>` : "") +
        `<div id="stop-search-results">${searchResultsHtml()}</div></div>`;
      if (focusSearchInput) {
        focusSearchInput = false;
        const el = $("stop-search-input");
        if (el) el.focus();
      }
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    if (otherScreen === "map") {
      $("tabs-wrap").style.display = "none";
      $("alerts").style.display = "none";
      if (!mapPick) openMapPick();
      content.innerHTML =
        `<div class="stop-page-head">` +
        `<button class="chip" type="button" data-other-back="1">← 停留所検索</button>` +
        `<h2>位置を指定</h2></div>` +
        `<div class="stop-search-note">地図をタップするとピンが移動します。ドラッグで地図移動、＋－・ピンチ・ホイールで拡大縮小できます。探す基準の位置にピンを合わせてください。</div>` +
        `<div id="map-pick" class="map-pick">` +
        `<div id="map-tiles"></div>` +
        `<div id="map-pin" class="map-pin"><div class="map-pin-dot"></div><div class="map-pin-label">この位置</div></div>` +
        `<div class="map-zoom"><button type="button" data-map-zoom="1" aria-label="地図を拡大">＋</button><button type="button" data-map-zoom="-1" aria-label="地図を縮小">－</button></div>` +
        `<div class="map-attr">© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors</div>` +
        `</div>` +
        `<button class="nearest-confirm" type="button" data-map-confirm="1">この位置から探す</button>`;
      bindMapPick();
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    if (otherScreen === "nearest") {
      $("tabs-wrap").style.display = "none";
      $("alerts").style.display = "";
      renderNearest(nowUnix, content);
      renderAlerts();
      setupMarquees();
      lastMinute = Math.floor(nowUnix / 60);
      if (detailKey) renderDetail();
      return;
    }
    $("tabs-wrap").style.display = "";
    $("alerts").style.display = "";
    syncHeaderHeight();
    const shardState = otherStopId ? shardStates.get(otherStopId) : null;
    const shard = shardState ? shardState.data : null;
    const tripsAll = tripsAllState.data;
    const indexStop = otherStopId ? indexStopById(otherStopId) : null;
    const groupStop = otherGroupStop() || indexStop;
    // 異なるバス停名の統合は、選んだバス停名を見出しにする
    // （例: 原水駅前を選ぶと見出しは「原水駅前」。代表IDで開いた
    // 場合は代表の統合元バス停名）。括弧書き同名統合は従来どおり
    // 統合名（例: 楠団地）。
    const selectedMember = groupStop && isDistinctNameGroup(groupStop)
      ? (groupStop.members || []).find((m) => m.id === otherStopId) ||
        (groupStop.members || []).find((m) => m.id === groupStop.id)
      : null;
    const stopName = (selectedMember && selectedMember.name) ||
      (groupStop && groupStop.name) || otherStopId || "";
    const nameParts = splitParenName(stopName);
    const headHtml = `<div class="stop-page-head">` +
      `<button class="chip" type="button" data-other-back="1">← 停留所検索</button>` +
      `<h2>${escapeHtml(nameParts.main)}${nameParts.paren ? `<span class="stop-paren">${escapeHtml(nameParts.paren)}</span>` : ""}${escapeHtml(nameParts.rest || "")}</h2>` +
      (otherStopId ? starButtonHtml(otherStopId) : "") + `</div>` +
      (favNotice ? `<div class="fav-notice">${escapeHtml(favNotice)}</div>` : "");
    let bodyHtml = "";
    // すべてタブだけ、停留所見出し〜表示バス停選択までを
    // 固定表示にする（2027-01-03 ユーザー指示）
    let allTabStickyHtml = "";
    const loading = tripsAllState.status === "loading" ||
      (shardState && shardState.status === "loading");
    if (!tripsAll || !shard) {
      bodyHtml = loading
        ? `<div class="loading">発車情報を読み込み中…<button class="chip" type="button" data-other-retry="1">再取得</button></div>`
        : `<div class="empty">この停留所の発車情報を取得できませんでした。既存の表示には影響ありません。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`;
      content.innerHTML = headHtml + bodyHtml;
      renderAlerts();
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    if (shard.serviceDate !== tripsAll.serviceDate) {
      content.innerHTML = headHtml +
        `<div class="empty">停留所データを更新中のため表示できません。少し待って再取得してください。<button class="chip" type="button" data-other-retry="1">再取得</button></div>`;
      renderAlerts();
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    if (debugMode && debugSnapshot &&
        debugSnapshot.serviceDate !== tripsAll.serviceDate) {
      // デバッグ対象日の全便データが無い範囲は近似で埋めず明示する
      content.innerHTML = headHtml +
        `<div class="empty">記録なし（デバッグ対象日 ${escapeHtml(debugSnapshot.serviceDate)} の停留所データが保持されていないため、この停留所は再現できません）。</div>`;
      renderAlerts();
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    // 便詳細・運賃用に trips-all へシャードの運賃表を合成する。
    // 並びは選んだバス停の乗り場を先頭にする（まとめセクション・
    // のりばごとのタブ共通。2文字記号は従来の表示順で決まるため
    // 並び替えでは変わらない）
    let rawPoles = (shard.stop && shard.stop.poles) ||
      (indexStop && indexStop.poles) || [];
    if (!rawPoles.length) {
      // ポール一覧が無いシャードでも発車一覧の停車ポールから組み立てる
      const seen = new Map();
      for (const e of shard.departures || []) {
        if (e.stopId && !seen.has(e.stopId)) {
          seen.set(e.stopId, { id: e.stopId, suffix: platformOf(e.stopId) });
        }
      }
      rawPoles = [...seen.values()];
    }
    const selectedBaseId = otherSelectedBaseId(rawPoles);
    const distinctNames = !!(groupStop && isDistinctNameGroup(groupStop));
    const poles = orderPolesBySelectedBase(rawPoles, selectedBaseId);
    const poleSymbols = poleSymbolsById(poles);
    syncOtherTabs(poles);
    detailData = {
      ...tripsAll,
      stops: { [otherStopId]: { name: stopName, platforms: [] } },
      fares: shard.fares || {},
    };
    if (!debugMode && (!obs || obs.serviceDate !== tripsAll.serviceDate)) {
      obs = loadObservations(tripsAll.serviceDate);
    }
    if (!debugMode && obs && obs.serviceDate === tripsAll.serviceDate &&
        serverActuals) {
      const merged = mergeServerActuals(obs, serverActuals, detailData);
      if (merged) saveObservations(obs);
    }
    const obsForBoard = obs && obs.serviceDate === tripsAll.serviceDate
      ? obs : null;
    const { departures, arrivals: arrivalInputs } =
      buildShardDepartures(shard, tripsAll);
    const board = buildBoard(detailData, otherStopId, RT, nowUnix, vehHistory, {
      obs: obsForBoard,
      departures,
      arrivals: showArrivals ? arrivalInputs : [],
      skipAccumulate: true,
    });
    const deps = board.deps;
    const arrivals = board.arrivals;
    const dayStart = board.dayStart;
    renderDayStart = dayStart;
    const prevDetailDep = detailKey ? depCache.get(detailKey) : null;
    depCache = new Map([...deps, ...arrivals].map((d) => [depKeyOf(d), d]));
    if (detailKey && prevDetailDep && !depCache.has(detailKey)) {
      depCache.set(detailKey, prevDetailDep);
    }
    // 降車専用の乗り場（当日便が全て降車専用・終点到着）は
    // 着便OFFではまとめセクション・タブとも出さない
    const arrivalOnlyIds = new Set([
      ...poles.filter((p) => p.arrivalOnly).map((p) => p.id),
      ...arrivalOnlyPoleIds(departures, arrivalInputs),
    ]);
    const visiblePoleList = visiblePoles(
      poles, showArrivals, arrivalOnlyIds, selectedBaseId);
    if (otherTab.startsWith("pole:") &&
        !visiblePoleList.some((p) => "pole:" + p.id === otherTab)) {
      otherTab = "summary";
    }
    const beforeOperatingDay = isBeforeOperatingDay(tripsAll.serviceDate, nowUnix);
    const noteHtml = arrivalNoteHtml(arrivalInputs.length) +
      (beforeOperatingDay && otherTab !== "summary"
        ? nextDayNoticeHtml(tripsAll.serviceDate) : "");
    if (beforeOperatingDay && otherTab === "summary") {
      bodyHtml = noteHtml +
        `<div class="ended"><h2>本日の運行は終了しました</h2><p>本日の最終便は発車しました。発車案内は午前4時に翌日分へ切り替わります。</p></div>`;
    } else if (!deps.length && !arrivalInputs.length) {
      bodyHtml = `<div class="ended"><h2>本日の運行はありません</h2></div>`;
    } else if (otherTab === "summary") {
      const upcomingArrivals = showArrivals
        ? arrivals.filter((d) => !d.departed && !d.cancelled && !d.skipped)
        : [];
      const serviceEnded = deps.length > 0 &&
        deps.every((d) => d.departed || d.cancelled || d.skipped) &&
        !upcomingArrivals.length;
      if (!deps.length && !upcomingArrivals.length) {
        bodyHtml = noteHtml +
          `<div class="ended"><h2>本日の発車はありません</h2></div>`;
      } else if (serviceEnded) {
        bodyHtml = noteHtml +
          `<div class="ended"><h2>本日の運行は終了しました</h2><p>本日の最終便は発車しました。発車案内は午前4時に翌日分へ切り替わります。</p></div>`;
      } else {
        // 表示便数は表示する乗り場数で決める（降車専用を隠した
        // 分だけ他の乗り場を多く出す）
        const limit = summaryLimitForPoleCount(visiblePoleList.length);
        // 中心バス停名（省略注記・道のり注記用）
        const centerPole = poles.find(
          (q) => q && q.base === selectedBaseId);
        const centerName = centerPole
          ? memberDisplayName(centerPole) || stopName : stopName;
        const summaryBadges = poleBadgeInfoById(
          visiblePoleList, selectedBaseId, stopName);
        const poleSectionHtml = (pole) => {
          const arrivalOnly = isArrivalOnlyPole(pole, arrivalOnlyIds);
          // 降車専用の乗り場は着便ONの時だけセクションを出し、
          // 次の着便を「着」バッジ付きで出す。発車便のある
          // 乗り場のまとめは従来どおり発車便のみ
          const group = arrivalOnly && showArrivals
            ? arrivals.filter((d) => d.stopId === pole.id)
            : deps.filter((d) => d.stopId === pole.id);
          // 近隣バス停の乗り場では、中心バス停を通る便を既定で
          // 省略し、通らない便でまとめ枠を埋める（2027-01-02
          // ユーザー指示）。注記タップで解除・再度タップで省略。
          // すべて／乗り場別タブは全日確認用のため省略しない。
          const isNearbyPole = !!(selectedBaseId && pole.base &&
            pole.base !== selectedBaseId);
          const omitKey = `${otherStopId}|${pole.id}`;
          const omitExpanded = otherOmitExpanded.has(omitKey);
          const { pool, omitted, omittedCount } = isNearbyPole
            ? partitionNearbySummary(group, selectedBaseId, omitExpanded)
            : { pool: group, omitted: [], omittedCount: 0 };
          const { picked } = pickStopSummary(pool, nowUnix, limit);
          const label = arrivalOnly
            ? "降車専用"
            : directionLabel(pool.length ? pool : group,
                tripsAll.stopNames) ||
              pole.direction || "";
          const mapUrl = googleMapsUrl(pole.lat, pole.lon);
          const platformLabel = polePlatformLabel(pole) ||
            (pole.label ? String(pole.label) : "");
          // 道のりは相手乗り場ごと・中心乗り場別に乗り場見出しへ
          // （2027-01-02 ユーザー指示。例: 上459m・下419m）
          const walkText = isNearbyPole
            ? poleWalkDistanceText(pole, poles, selectedBaseId) : "";
          // 省略注記は省略便が時系列で入る位置に塊ごとに置く
          // （2027-01-02 ユーザー指示）。解除後は表示便の末尾に
          // 1つだけ置く。どの注記をタップしても乗り場単位で
          // 解除／省略が切り替わる。
          const omitNoteButton = (text) =>
            `<button class="omit-note" type="button" data-omit-toggle="${escapeHtml(pole.id)}" aria-expanded="${omitExpanded ? "true" : "false"}">${escapeHtml(text)}</button>`;
          let rowsHtml;
          let omitNoteHtml = "";
          if (isNearbyPole && omittedCount > 0 && !omitExpanded) {
            const items = nearbySummaryItems(picked, omitted);
            rowsHtml = (picked.length
              ? ""
              : `<div class="group-end">${escapeHtml(centerName)}を通らない便はありません</div>`) +
              items.map((item) => item.type === "omit"
                ? omitNoteButton(
                    `${centerName}を通る便を${item.count}本省略中（タップで表示）`)
                : compactRowHtml(item.dep, nowUnix, dayStart)).join("");
          } else {
            rowsHtml = picked.length
              ? picked.map((d) => compactRowHtml(d, nowUnix, dayStart)).join("")
              : `<div class="group-end">${group.length ? "本日分は終了しました" : "本日の運行はありません"}</div>`;
            omitNoteHtml = isNearbyPole && omittedCount > 0 && omitExpanded
              ? omitNoteButton(`${centerName}を通る便も表示中（タップで省略）`)
              : "";
          }
          return `<div class="pf-section pole-section"><div class="pf-rows">` +
            `<div class="pole-head">` +
            // まとめ見出しにもすべてタブと同じのりば表示を
            // 付ける（見出しの高さに収まる小さい版。中心は
            // のりば表示のみ、周辺はバス停名＋色分け。
            // 2027-01-03 ユーザー指示）
            poleBadgeHtml(summaryBadges[pole.id], "pole-stop-summary") +
            (platformLabel
              ? `<span class="pole-platform">${escapeHtml(platformLabel)}</span>` : "") +
            (pole.dir && !platformLabel
              ? `<span class="pole-platform">${escapeHtml(pole.dir)}</span>` : "") +
            (label ? `<span class="pole-dir">${escapeHtml(label)}</span>` : "") +
            (walkText
              ? `<span class="pole-distance">${escapeHtml(walkText)}</span>` : "") +
            (mapUrl
              ? `<a class="pole-map" href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener">地図</a>` : "") +
            `</div>${rowsHtml}${omitNoteHtml}</div></div>`;
        };
        // 統合バス停は、統合元のバス停名を乗り場表示の1段階上の
        // 見出しにし、その下に乗り場（ポール）ごとの方面表示を
        // 並べる階層表示にする（2026-12-30 ユーザー指示）。
        // 選んだバス停以外には選んだバス停からの距離（ポール同士
        // の道のり）を見出しに付ける。並びは選んだバス停が
        // 先頭（visiblePoleList の順序を保つ）。
        const mergedGroup = poles.some((p) => p.variant !== undefined);
        let sections;
        if (mergedGroup) {
          const memberGroups = [];
          const byBase = new Map();
          for (const pole of visiblePoleList) {
            const base = pole.base || parentOf(pole.id);
            if (!byBase.has(base)) {
              const entry = { base, poles: [] };
              byBase.set(base, entry);
              memberGroups.push(entry);
            }
            byBase.get(base).poles.push(pole);
          }
          sections = memberGroups.map((entry) => {
            const memberName = memberDisplayName(entry.poles[0]);
            // 道のりは乗り場見出しに乗り場ごとに出すため、見出し
            // には測り方の注記だけ添える（2027-01-02 ユーザー指示）
            const walkNote = distinctNames && selectedBaseId &&
                entry.base !== selectedBaseId
              ? memberWalkNoteText(poles, selectedBaseId) : "";
            return `<div class="member-section">` +
              `<div class="member-head">` +
              `<span class="member-name">${escapeHtml(memberName)}</span>` +
              (walkNote
                ? `<span class="pole-distance">${escapeHtml(walkNote)}</span>` : "") +
              `</div>` +
              entry.poles.map(poleSectionHtml).join("") +
              `</div>`;
          });
        } else {
          sections = visiblePoleList.map(poleSectionHtml);
        }
        bodyHtml = noteHtml + columnGridHtml(sections);
      }
    } else if (otherTab.startsWith("pole:") && poles.length >= 1) {
      // ポールごとのタブ: 選んだポールの全日分だけを、桜町BT・
      // 熊本駅前ののりば別タブと同じ形で表示する（発車済み便は
      // 上スクロール、初期位置は次発、全部発車済みなら最終便
      // 通知が初期位置）。着便切替もこのタブに効く。
      const pole = visiblePoleList.find(
        (p) => "pole:" + p.id === otherTab);
      if (!pole) {
        otherTab = "summary";
        bodyHtml = noteHtml +
          `<div class="empty">この乗り場は表示できません。まとめタブをご覧ください。</div>`;
      } else {
        const arrivalOnly = isArrivalOnlyPole(pole, arrivalOnlyIds);
        const group = deps.filter((d) => d.stopId === pole.id);
        const groupArr = arrivals.filter((d) => d.stopId === pole.id);
        const label = arrivalOnly
          ? "降車専用"
          : directionLabel(group, tripsAll.stopNames) ||
            pole.direction || "";
        const mapUrl = googleMapsUrl(pole.lat, pole.lon);
        const { html, anchorDep } = allRowsHtml(
          group, groupArr, nowUnix, dayStart, {});
        const tabLabels = poleTabLabels(poles, { [pole.id]: label }, {
          distinctNames, selectedBaseId,
        });
        const allDone = group.length > 0 &&
          group.every((d) => d.departed || d.cancelled || d.skipped) &&
          group.some((d) => d.departed && !d.cancelled && !d.skipped);
        bodyHtml = noteHtml +
          `<div class="pole-block"><div class="pole-head">` +
          // タブ表記そのまま（番号付きは「1のりば」）を見出しに
          // 使い、乗り場番号を重ねて出さない
          `<span class="pole-sym pole-variant">${escapeHtml(tabLabels[pole.id])}</span>` +
          (label ? `<span class="pole-dir">${escapeHtml(label)}</span>` : "") +
          `<span class="pole-count">${arrivalOnly ? `着便${groupArr.length}本` : `${group.length}本`}</span>` +
          (mapUrl
            ? `<a class="pole-map" href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener">地図</a>` : "") +
          `</div>` +
          (html || `<div class="group-end">本日の運行はありません</div>`) +
          `</div>`;
        if (allDone) {
          bodyHtml += `<div class="final-notice"${anchorDep ? "" : ' data-anchor="1"'}>` +
            `<div class="final-msg">この乗り場からの本日の最終便は発車しました</div>` +
            `<div class="final-sub">上にスクロールすると、本日発車済みの便を確認できます</div></div>`;
        }
      }
    } else {
      // 表示するバス停のオン／オフ（初期設定は中心バス停のみ
      // オン、中心バス停はオフにできない）と、同じ便の重複排除
      // （原則中心バス停、中心を通らない便は表示オンの中で便の
      // 停車順で最初に通る方。2027-01-03 ユーザー指示）
      const baseOrder = allTabBaseOrder(visiblePoleList, selectedBaseId);
      const centerBase = selectedBaseId &&
          baseOrder.includes(selectedBaseId)
        ? selectedBaseId : baseOrder[0];
      let enabledBases = otherAllEnabledBases.get(otherStopId);
      if (!enabledBases) {
        enabledBases = new Set(centerBase ? [centerBase] : []);
        otherAllEnabledBases.set(otherStopId, enabledBases);
      }
      if (centerBase) enabledBases.add(centerBase);
      const baseByPoleId = {};
      for (const pole of poles) {
        baseByPoleId[pole.id] = pole.base || parentOf(pole.id);
      }
      const enabledDeps = deps.filter(
        (d) => enabledBases.has(baseByPoleId[d.stopId] ||
          parentOf(d.stopId)));
      const enabledArrivals = arrivals.filter(
        (d) => enabledBases.has(baseByPoleId[d.stopId] ||
          parentOf(d.stopId)));
      const deduped = dedupeAllTabEntries(
        enabledDeps, enabledArrivals, baseByPoleId, centerBase, baseOrder);
      const { html, anchorDep } = allRowsHtml(
        deduped.deps, deduped.arrivals, nowUnix, dayStart, {
        poleSymbols, poleCount: poles.length,
        poleBadges: poles.length > 1
          ? poleBadgeInfoById(visiblePoleList, selectedBaseId, stopName)
          : null,
      });
      const allDone = deduped.deps.length > 0 &&
        deduped.deps.every((d) => d.departed || d.cancelled || d.skipped) &&
        deduped.deps.some((d) => d.departed && !d.cancelled && !d.skipped);
      // 停留所見出し・着便切替・表示バス停選択までを固定表示し、
      // 便一覧だけをスクロールさせる（2027-01-03 ユーザー指示）
      allTabStickyHtml = headHtml + noteHtml +
        poleBadgeLegendHtml(
          visiblePoleList, selectedBaseId, stopName, enabledBases);
      bodyHtml = (html ||
        `<div class="empty">${deduped.deps.length ? "現在、表示できる発車情報はありません。" : "本日の発車はありません。"}</div>`);
      if (allDone) {
        bodyHtml += `<div class="final-notice"${anchorDep ? "" : ' data-anchor="1"'}>` +
          `<div class="final-msg">${escapeHtml(stopName)}の本日の最終便は発車しました</div>` +
          `<div class="final-sub">上にスクロールすると、本日発車済みの便を確認できます</div></div>`;
      }
    }
    content.innerHTML = allTabStickyHtml
      ? `<div class="all-tab-sticky">${allTabStickyHtml}</div>` + bodyHtml
      : headHtml + bodyHtml;
    if (pendingAnchor) {
      pendingAnchor = false;
      const el = content.querySelector('[data-anchor="1"]');
      if (el) {
        const header = document.querySelector("header");
        // 次発が固定表示（ヘッダー＋見出し〜表示バス停選択）の
        // 下に隠れないよう、その高さ分だけ手前に止める
        const sticky = content.querySelector(".all-tab-sticky");
        const offset = (header ? header.offsetHeight : 0) +
          (sticky ? sticky.offsetHeight : 0);
        const y = el.getBoundingClientRect().top + window.scrollY - offset;
        window.scrollTo(0, Math.max(0, y));
      } else {
        window.scrollTo(0, 0);
      }
    }
    renderAlerts();
    setupMarquees();
    lastMinute = Math.floor(nowUnix / 60);
    if (detailKey) renderDetail();
  }
  function render() {
    const nowUnix = effectiveNowUnix();
    if (viewMode === "other" &&
        (otherScreen === "search" || otherScreen === "map")) {
      // 検索画面・地図指定はデバッグ記録の有無によらず使える
      renderOther(nowUnix);
      return;
    }
    if (debugMode && viewMode !== "ranking" && debugStatus !== "ready") {
      // 記録が無い・取得中・取得失敗は、近似で埋めず明示する
      renderNowUnix = nowUnix;
      $("clock").textContent = new Date(nowUnix * 1000).toLocaleTimeString("ja-JP",
        { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });
      $("status").textContent = "デバッグモード（12時間前の記録）";
      $("tabs-wrap").style.display = "";
      $("alerts").style.display = "none";
      $("stale").innerHTML = "";
      $("caution").innerHTML = "";
      const target = debugMeta ? debugMeta.target : debugTargetUnix();
      let msg;
      if (debugStatus === "none") {
        const range = debugMeta && debugMeta.earliest !== null
          ? `保持している記録は ${fmtJstDateTimeSec(debugMeta.earliest)} 〜 ${fmtJstDateTimeSec(debugMeta.latest)} です。`
          : "まだ記録がありません。";
        msg = `12時間前（${fmtJstDateTimeSec(target)}）以前の記録がありません。` +
          `記録開始前、または深夜の運行終了後で記録していない時間帯のため、再現できません。${range}` +
          "記録が貯まると表示できるようになります。";
      } else if (debugStatus === "error") {
        msg = "12時間前の記録を取得できませんでした。「更新」で再取得できます。";
      } else {
        msg = "12時間前の記録を読み込み中…";
      }
      $("content").innerHTML = `<div class="empty">${escapeHtml(msg)}</div>` +
        (viewMode === "other"
          ? `<div><button class="chip" type="button" data-other-back="1">← 停留所検索</button></div>`
          : "");
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    if (viewMode === "other") {
      renderOther(nowUnix);
      return;
    }
    if (!DATA) {
      // 時刻表JSONが無くてもランキングだけは表示できる
      renderNowUnix = nowUnix;
      $("clock").textContent = new Date(nowUnix * 1000).toLocaleTimeString("ja-JP",
        { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });
      const ranking = viewMode === "ranking";
      $("tabs-wrap").style.display = ranking ? "none" : "";
      $("alerts").style.display = ranking ? "none" : "";
      if (ranking && !rankingInputFocused()) {
        replaceRankingContent(renderRanking());
        setupMarquees();
      }
      lastMinute = Math.floor(nowUnix / 60);
      return;
    }
    renderNowUnix = nowUnix;
    if (!debugMode && (!obs || obs.serviceDate !== DATA.serviceDate)) {
      obs = loadObservations(DATA.serviceDate);
    }
    if (serverActuals && obs) {
      const merged = mergeServerActuals(obs, serverActuals, DATA);
      if (merged && !debugMode) saveObservations(obs);
    }
    detailData = DATA;
    // 降車専用・終点到着（着表示）は data.json の trips から生成する
    // （data 版×停留所でキャッシュし、毎描画の全便走査を避ける）
    const arrivalInputs = viewMode === "stop"
      ? terminalArrivalInputs() : [];
    const board = buildBoard(DATA, currentStop, RT, nowUnix, vehHistory,
      { obs, arrivals: showArrivals ? arrivalInputs : [] });
    // デバッグ再現では記録時点の車両履歴を毎回そのまま使う
    // （更新後の履歴で再描画すると観測リンク判定が変わってしまう）
    if (!debugMode) {
      vehHistory = board.vehHistory;
      try { localStorage.setItem("kumamoto-board-veh-history", JSON.stringify(vehHistory)); } catch (e) {}
      if (board.obsChanged) saveObservations(obs);
    }
    const deps = board.deps;
    const arrivals = board.arrivals || [];
    const dayStart = board.dayStart;
    renderDayStart = dayStart;
    const prevDetailDep = detailKey ? depCache.get(detailKey) : null;
    depCache = new Map([...deps, ...arrivals].map((d) => [depKeyOf(d), d]));
    if (detailKey && prevDetailDep && !depCache.has(detailKey)) {
      depCache.set(detailKey, prevDetailDep);
    }

    $("clock").textContent = new Date(nowUnix * 1000).toLocaleTimeString("ja-JP",
      { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" });
    $("status").textContent = debugMode && debugSnapshot
      ? `デバッグモード（${fmtJstDateTimeSec(debugSnapshot.t)}の記録を再現中）`
      : rtFetchedAtMs
        ? `${fmtJstMonthDayTime(rtFetchedAtMs)}時点・${anyRt ? "RTあり" : "時刻表のみ"}`
        : "時刻表のみ";
    const ranking = viewMode === "ranking";
    $("stale").innerHTML = !ranking && !debugMode && rtFetchedAtMs && Date.now() - rtFetchedAtMs > 10 * 60 * 1000
      ? `<div class="stale">情報が古くなっています（最終取得 ${new Date(rtFetchedAtMs).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}）。「更新」で最新情報を取得できます。</div>`
      : "";
    $("caution").innerHTML = !ranking && DATA.referenceCaution
      ? `<div class="caution">${escapeHtml(DATA.referenceCaution)}</div>` : "";
    // ランキング表示中はのりばタブ群・まとめ／チャンク・運行情報を出さず
    // ランキング専用表示にする（元のバス停へ戻ると見ていたタブのまま）
    $("tabs-wrap").style.display = ranking ? "none" : "";
    $("alerts").style.display = ranking ? "none" : "";

    const content = $("content");
    if (ranking) {
      if (!rankingInputFocused()) replaceRankingContent(renderRanking());
    } else if (isBeforeOperatingDay(DATA.serviceDate, nowUnix) &&
        currentTab === "summary") {
      // 04:00前は前運行日分（prev/）を表示する。prev/ が無く
      // 翌運行日分へフォールバックした場合だけ、終了画面はまとめ
      // タブのみ維持する（すべて／のりば別は翌運行日分の時刻表を
      // 表示）。04:00の切替は checkOperatingDayRollover が行う。
      content.innerHTML = arrivalNoteHtml(arrivalInputs.length) +
        `<div class="ended"><h2>本日の運行は終了しました</h2><p>本日の最終便は発車しました。発車案内は午前4時に翌日分へ切り替わります。</p></div>`;
    } else if (currentTab === "summary") {
      const upcomingArrivals = showArrivals
        ? arrivals.filter((d) => !d.departed && !d.cancelled && !d.skipped)
        : [];
      const serviceEnded = deps.length > 0 &&
        deps.every((d) => d.departed || d.cancelled || d.skipped) &&
        !upcomingArrivals.length;
      content.innerHTML = serviceEnded
        ? arrivalNoteHtml(arrivalInputs.length) +
          `<div class="ended"><h2>本日の運行は終了しました</h2><p>本日の最終便は発車しました。発車案内は午前4時に翌日分へ切り替わります。</p></div>`
        : renderSummary(deps, nowUnix, dayStart, arrivalInputs.length,
            arrivals);
    } else {
      const rows = currentTab === "all"
        ? deps
        : deps.filter((d) => d.platform === currentTab.slice(2));
      const arrRows = currentTab === "all"
        ? arrivals
        : arrivals.filter((d) => d.platform === currentTab.slice(2));
      // ターミナルのすべてタブも中心バス停扱いで、バス停名を
      // 出さず大きな数字＋「のりば」のみにする
      // （2027-01-03 ユーザー指示）
      const terminalName = (DATA.stops[currentStop] || {}).name || "";
      const terminalBadges = {};
      if (currentTab === "all") {
        for (const d of [...rows, ...arrRows]) {
          if (!terminalBadges[d.stopId]) {
            terminalBadges[d.stopId] = {
              name: shortStopBadgeName(terminalName),
              fullName: terminalName,
              poleLabel: `${d.platform}のりば`,
              centerLabel: `${d.platform}のりば`,
              colorIndex: null,
              center: true,
            };
          }
        }
      }
      const { html: rowsHtml, anchorDep } = allRowsHtml(
        rows, arrRows, nowUnix, dayStart, {
          showPole: currentTab === "all",
          poleBadges: currentTab === "all" ? terminalBadges : null,
          mapUrlFor: currentTab === "all"
            ? (d) => terminalMapUrl(d.platform) : null,
        });
      const allDone = rows.length > 0 &&
        rows.every((d) => d.departed || d.cancelled || d.skipped) &&
        rows.some((d) => d.departed && !d.cancelled && !d.skipped);
      let html = rowsHtml;
      if (allDone) {
        const terminalName = (DATA.stops[currentStop] || {}).name || "";
        const msg = currentTab === "all"
          ? `${terminalName}の本日の最終便は発車しました`
          : "こののりばからの本日の最終便は発車しました";
        html += `<div class="final-notice"${anchorDep ? "" : ' data-anchor="1"'}>` +
          `<div class="final-msg">${escapeHtml(msg)}</div>` +
          `<div class="final-sub">上にスクロールすると、本日発車済みの便を確認できます</div></div>`;
      }
      const pfMapUrl = currentTab === "all"
        ? null : terminalMapUrl(currentTab.slice(2));
      const pfArrivalOnly = currentTab !== "all" &&
        terminalPlatformInfo().arrivalOnly.includes(currentTab.slice(2));
      const pfHead = currentTab === "all" ? ""
        : `<div class="pole-head"><span class="pole-dir">${escapeHtml(currentTab.slice(2))}のりば</span>` +
          (pfArrivalOnly
            ? `<span class="pole-dir">降車専用</span>` : "") +
          (pfMapUrl
            ? `<a class="pole-map" href="${escapeHtml(pfMapUrl)}" target="_blank" rel="noopener">地図</a>` : "") +
          `</div>`;
      content.innerHTML = arrivalNoteHtml(arrivalInputs.length) +
        (isBeforeOperatingDay(DATA.serviceDate, nowUnix)
          ? nextDayNoticeHtml(DATA.serviceDate) : "") + pfHead +
        (html || `<div class="empty">現在、表示できる発車情報はありません。</div>`);
    }
    if (pendingAnchor) {
      pendingAnchor = false;
      const el = content.querySelector('[data-anchor="1"]');
      if (el) {
        const header = document.querySelector("header");
        const offset = header ? header.offsetHeight : 0;
        const y = el.getBoundingClientRect().top + window.scrollY - offset;
        window.scrollTo(0, Math.max(0, y));
      } else {
        window.scrollTo(0, 0);
      }
    }
    renderAlerts();
    setupMarquees();
    lastMinute = Math.floor(nowUnix / 60);
    if (detailKey) renderDetail();
  }

  function summaryColumnCount() {
    // 2列化は1280pxから、3列化は1920pxから。それ未満で複数列にすると
    // 主な行先チャンクの行先マーキーが狭くなりすぎるため1列表示にする
    // （1列の幅帯はCSS側でフォント大きめ版＋最大幅52rem）
    if (window.matchMedia("(min-width: 1920px)").matches) return 3;
    if (window.matchMedia("(min-width: 1280px)").matches) return 2;
    return 1;
  }
  let lastSummaryColumns = null;
  function columnGridHtml(items) {
    const cols = summaryColumnCount();
    lastSummaryColumns = cols;
    return `<div class="summary-grid">` +
      splitIntoColumns(items, cols)
        .map((col) => `<div class="summary-col">${col.join("")}</div>`)
        .join("") +
      `</div>`;
  }

  function renderSummary(deps, nowUnix, dayStart, arrivalCount, arrivals) {
    const parts = [];
    if (arrivalCount) parts.push(arrivalNoteHtml(arrivalCount));
    const sections = [];
    // 降車専用のりばは着便ONの時だけセクションを出し、次の着便を
    // 「着」バッジ付きで出す（その他停留所と同仕様）。OFFでは
    // 従来どおり乗車可能なのりばだけ
    const platformInfo = terminalPlatformInfo();
    for (const p of platformInfo.visible) {
      const arrivalOnly = platformInfo.arrivalOnly.includes(p);
      const group = arrivalOnly && showArrivals
        ? (arrivals || []).filter((d) => d.platform === p)
        : deps.filter((d) => d.platform === p);
      const { picked } = pickSummary(group, nowUnix);
      const rowsHtml = picked.length
        ? picked.map((d) => compactRowHtml(d, nowUnix, dayStart)).join("")
        : `<div class="group-end">本日分は終了しました</div>`;
      const mapUrl = terminalMapUrl(p);
      // レールはすべてタブと同じ中心バス停表示（バス停名なし、
      // 大きな数字＋「のりば」。2027-01-03 ユーザー指示）。
      // 「地図」「残り1本」の表記は
      // 無く、タップで地図を開くリンクと降車専用の明示は残す
      const terminalName = (DATA.stops[currentStop] || {}).name || "";
      const railInner = poleBadgeHtml({
        name: shortStopBadgeName(terminalName),
        fullName: terminalName,
        poleLabel: `${p}のりば`,
        centerLabel: `${p}のりば`,
        colorIndex: null, center: true,
      }, "pole-stop-rail") +
        (arrivalOnly ? `<div class="rest1">降車専用</div>` : "");
      const rail = mapUrl
        ? `<a class="pf-rail rail-link" href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener" aria-label="${escapeHtml(p)}のりばの位置をGoogleマップで開く">${railInner}</a>`
        : `<div class="pf-rail">${railInner}</div>`;
      sections.push(
        `<div class="pf-section">${rail}` +
        `<div class="pf-rows">${rowsHtml}</div></div>`);
    }
    parts.push(columnGridHtml(sections));

    const featured = buildFeatured(DATA, currentStop, deps, RT, dayStart, nowUnix);
    let featHtml = `<div class="feat-head">主な行先への次のバス</div><div class="feat-sub">のりば 系統 行先 現在位置／遅れ（2段） 発車 到着（定刻／予測）</div>`;
    const groups = [];
    for (const g of featured) {
      let rowsHtml = g.picked.length
        ? g.picked.map((e) => chunkHtml(e, nowUnix, dayStart)).join("")
        : `<div class="group-end">本日分は終了しました</div>`;
      if (currentStop === "100339" && g.def.key === "kumamoto-airport") {
        const tr = buildTransfers(DATA, RT, dayStart, nowUnix, { obs });
        for (const e of tr.picked) depCache.set(depKeyOf(e.dep), e.dep);
        if (tr.exists) {
          rowsHtml += `<div class="transfer-head">桜町バスターミナルで乗り換え（特快）</div>`;
          if (tr.picked.length) {
            rowsHtml += tr.picked.map((e) => transferHtml(e, nowUnix, dayStart)).join("");
          } else if (tr.upcomingCount === 0) {
            rowsHtml += `<div class="group-end">特快は本日分は終了しました</div>`;
          }
          // 残りはあるが全部10分以内なら見出しのみ
        }
      }
      groups.push(`<div class="feat-group"><h3>${escapeHtml(g.def.label)}</h3>${rowsHtml}</div>`);
    }
    featHtml += columnGridHtml(groups);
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
    rankingDetailSelection = null;
    if (rankingDetailTimer) clearInterval(rankingDetailTimer);
    rankingDetailTimer = null;
    detailKey = key;
    loadActuals(false); // 詳細を開いた時に実績を最新化（60秒スロットル）
    renderDetail();
    $("detail-panel").classList.remove("rank-detail-panel");
    $("detail-overlay").classList.remove("rank-detail-open");
    $("detail-overlay").classList.add("open");
    document.body.style.overflow = "hidden";
  }
  function closeDetail() {
    detailKey = null;
    rankingDetailSelection = null;
    if (rankingDetailTimer) clearInterval(rankingDetailTimer);
    rankingDetailTimer = null;
    $("detail-overlay").classList.remove("open");
    $("detail-overlay").classList.remove("rank-detail-open");
    $("detail-panel").classList.remove("rank-detail-panel");
    document.body.style.overflow = "";
  }
  function predText(row, dayStart) {
    if (row.predUnix === null || row.predUnix === undefined) return "";
    const t = fmtDayTime(row.predUnix, dayStart);
    const label = row.passed ? "実績" : "予測";
    if (row.delayMin !== null && row.delayMin > 0) {
      return `<span class="late">${label} ${t}（${delayLabel(row.delayMin)}）</span>`;
    }
    return `<span>${label} ${t}（定刻）</span>`;
  }
  function renderDetail() {
    const dep = depCache.get(detailKey);
    const panel = $("detail-panel");
    if (!dep) { panel.innerHTML = `<div class="detail-head"><div class="l1"><span class="dest">この便の停車バス停情報は取得できませんでした。</span><button id="detail-close" type="button">閉じる</button></div></div>`; bindDetailClose(); return; }
    const nowUnix = renderNowUnix;
    const dataForDetail = detailData || DATA;
    const dayStart = renderDayStart ||
      dayStartUnix(dataForDetail.serviceDate);
    const det = buildDetail(dataForDetail, dep, RT, dayStart, nowUnix,
      { serverActuals, obs });
    const fetchedTxt = debugMode && debugSnapshot
      ? `デバッグモード（${fmtJstDateTimeSec(debugSnapshot.t)}の記録）`
      : rtFetchedAtMs
        ? `${fmtJstMonthDayTime(rtFetchedAtMs)}時点の情報`
        : "";
    let html = `<div class="detail-head${emphClass(dep, nowUnix)}${dep.reference ? " ref-row" : ""}">` +
      watermarkHtml(dep) +
      `<div class="l1">` +
      (det.route ? `<span class="route-chip">${escapeHtml(det.route)}</span>` : "") +
      (det.tokkai ? `<span class="tokkai">特快</span>` : "") +
      `<span class="dest">${escapeHtml(det.headsign)}</span>` + opChip(dep.op, false) +
      `<button id="detail-close" type="button">閉じる</button></div>` +
      `<div class="l2">${dep.lateNight ? `<span class="late-badge">深夜バス</span>` : ""}<span>${escapeHtml(det.stopName)}</span>` +
      `<span style="display:inline-flex;align-items:center;gap:0.125rem">${mainTimeInline(dep, dayStart)}</span><span>${dep.arrivalOnly ? "着" : "発"}</span>` +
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
    for (let ri = 0; ri < det.stops.length; ri++) {
      const row = det.stops[ri];
      if (row.section === "prev" && !prevLabelShown) {
        html += `<div class="section-label">前の周回</div>`;
        prevLabelShown = true;
      }
      // 走行中（currentBetween）は停留所の丸ではなく、次の停留所との
      // 間の線の途中にマークとバッジを置く（下の挿入行）。
      const dotCls = row.isBoarding ? "dot boarding"
        : row.isCurrent && !row.currentBetween ? "dot current" : "dot";
      const badges = [];
      if (row.isBoarding) {
        badges.push(dep.arrivalOnly
          ? `<span class="d-badge">着</span>`
          : `<span class="d-badge accent">乗車</span>`);
      }
      if (row.isTerminus) badges.push(`<span class="d-badge">終点</span>`);
      if (row.noDropoff) badges.push(`<span class="d-badge nodrop">降車不可</span>`);
      if (row.isCurrent && !row.currentBetween) badges.push(`<span class="d-badge accent">${row.vehicleAtStop ? "現在位置・停車中" : "現在位置"}</span>`);
      if (row.skipped && !row.passStop) badges.push(`<span class="d-badge skip">通過</span>`);
      let times = "";
      if (row.arrivalSchedSec !== undefined && row.arrivalSchedSec !== null) {
        const arrPred = row.arrivalPredUnix !== null && row.arrivalPredUnix !== undefined
          ? (row.arrivalDelayMin > 0
            ? `<span class="late">${row.arrivalPassed ? "実績" : "予測"} ${fmtDayTime(row.arrivalPredUnix, dayStart)}（${delayLabel(row.arrivalDelayMin)}）</span>`
            : `<span>${row.arrivalPassed ? "実績" : "予測"} ${fmtDayTime(row.arrivalPredUnix, dayStart)}（定刻）</span>`)
          : "";
        times += `<div class="boundary-arr"><span class="blabel">前の周回 着</span><strong class="tnum">${fmtTime(row.arrivalSchedSec)}</strong>${arrPred}</div>`;
      }
      const schedTxt = row.schedSec === null || row.schedSec === undefined ? "時刻なし" : fmtTime(row.schedSec);
      const depLabel = row.arrivalSchedSec !== undefined && row.arrivalSchedSec !== null ? "発 " : "";
      times += `<div class="dstop-times"><strong class="tnum">${depLabel}${schedTxt}</strong>${predText(row, dayStart)}` +
        (row.fare !== null && row.fare !== undefined ? `<span class="fare">¥${Number(row.fare).toLocaleString("ja-JP")}${dep.lateNight ? `<span class="fare-late">（運賃2倍）</span>` : ""}</span>` : "") +
        `</div>`;
      html += `<div class="dstop${row.passed && !row.isBoarding ? " passed" : ""}"><div class="rail"><span class="${dotCls}"></span><span class="rail-line"></span></div>` +
        `<div class="dstop-body"><div class="dstop-name${row.isBoarding || row.isTerminus ? " strong" : ""}">${escapeHtml(row.name)}${badges.join("")}</div>${times}</div></div>`;
      if (row.currentBetween && ri < det.stops.length - 1) {
        html += `<div class="dstop current-between"><div class="rail"><span class="rail-line"></span><span class="dot current between"></span><span class="rail-line"></span></div>` +
          `<div class="dstop-body"><span class="d-badge accent">現在位置・走行中</span></div></div>`;
      }
    }
    panel.innerHTML = html;
    bindDetailClose();
  }
  function bindDetailClose() {
    const b = $("detail-close");
    if (b) b.onclick = closeDetail;
  }

  // 04:00の運行日切替（開きっぱなし対策）。切替前は前運行日分
  // （prev/ または先行デプロイ前の通常分）、切替後は通常分の
  // 翌運行日分へ取り直す。先行デプロイ分を既に保持している場合は
  // 取り直さずゲート解除だけ。サーバー側が未更新の間は5分間隔で
  // 取り直す。
  let lastOperatingDate = currentServiceDateStr();
  let staticReloadAtMs = 0;
  function checkOperatingDayRollover() {
    const operating = currentServiceDateStr();
    const rolled = operating !== lastOperatingDate;
    if (rolled) lastOperatingDate = operating;
    if (debugMode) return;
    const dataStale = DATA && DATA.serviceDate &&
      DATA.serviceDate < operating;
    const otherStale = tripsAllState.data &&
      tripsAllState.data.serviceDate < operating;
    if (!rolled && !dataStale && !otherStale) return;
    if (!rolled && Date.now() - staticReloadAtMs < 5 * 60 * 1000) return;
    staticReloadAtMs = Date.now();
    otherRefetchAtMs = 0;
    if (!DATA || DATA.serviceDate !== operating) loadData();
    if (viewMode === "other") ensureOtherData();
  }
  async function loadData() {
    try {
      await resolveStaticBase();
      const url = CUSTOM_DATA_URL ? DATA_URL : staticBase + DATA_URL;
      const res = await fetch(url, { cache: "no-cache" });
      liveDATA = await res.json();
      if (!debugMode) {
        DATA = liveDATA;
        renderStopTabs(); renderTabs(); renderLegendTerminal();
      }
      render();
    } catch (e) {
      if (!debugMode) {
        if (viewMode === "ranking" || viewMode === "other") render();
        else {
          $("status").textContent = "発車情報を読み込めませんでした。";
          $("content").innerHTML = `<div class="empty">発車情報を読み込めませんでした。</div>`;
        }
      }
    }
  }
  async function loadRt() {
    try {
      const res = await fetch(RT_URL, { cache: "no-store" });
      if (!res.ok) throw new Error("RT " + res.status);
      const json = await res.json();
      liveRT = window.GtfsRt.parseRtBundle(json);
      if (!debugMode) RT = liveRT;
      rtFetchedAtMs = Date.now();
      anyRt = Object.values(liveRT).some((r) => r.tripUpdates.size > 0 || r.vehicles.size > 0);
    } catch (e) {
      // RT取得失敗時は時刻表のみで表示継続
    }
    render();
  }
  function syncDebugUi() {
    $("debug-banner").style.display = debugMode ? "" : "none";
    const b = $("debug-btn");
    b.textContent = debugMode ? "デバッグモード ON" : "デバッグモード OFF";
    b.className = debugMode ? "on" : "";
    const text = $("debug-banner-text");
    if (text) {
      if (debugMode && debugSnapshot) {
        const gap = debugSnapshot.target - debugSnapshot.t;
        text.textContent =
          `デバッグモード：${fmtJstDateTimeSec(debugSnapshot.t)} の記録を再現しています` +
          (gap > 60
            ? `（12時間前 ${fmtJstDateTimeSec(debugSnapshot.target)} 以前で最も近い記録です）`
            : "（12時間前の状態です）") +
          (debugFetchError ? "。記録の更新取得に失敗しています" : "");
      } else if (debugMode && debugStatus === "none") {
        text.textContent = "デバッグモード：12時間前の記録がありません";
      } else if (debugMode && debugStatus === "error") {
        text.textContent = "デバッグモード：12時間前の記録を取得できませんでした";
      } else if (debugMode) {
        text.textContent = "デバッグモード：12時間前の記録を読み込み中…";
      }
    }
    // デバッグバナーの表示・文言の折り返しでヘッダー高さが
    // 変わるため、すべてタブ固定表示の貼り付き位置を即座に
    // 追随させる（再描画を伴わない文言更新でもずらさない）
    syncHeaderHeight();
  }
  function setDebugMode(on) {
    if (on === debugMode) return;
    closeDetail();
    if (on) {
      // 通常モードの入力を退避してから記録入力へ差し替える
      liveDATA = DATA; liveRT = RT; liveObs = obs;
      liveVehHistory = vehHistory; liveServerActuals = serverActuals;
      debugMode = true;
      debugSnapshot = null;
      debugStatus = "loading";
      debugMeta = null;
      debugFetchError = false;
      syncDebugUi();
      pendingAnchor = (viewMode === "stop" && currentTab !== "summary") ||
        (viewMode === "other" && otherScreen === "page" &&
          otherTab !== "summary");
      ensureOtherData();
      render();
      loadDebugSnapshot();
    } else {
      debugMode = false;
      debugFetchSeq++;
      debugSnapshot = null;
      debugStatus = "idle";
      DATA = liveDATA; RT = liveRT; obs = liveObs;
      vehHistory = liveVehHistory || {}; serverActuals = liveServerActuals;
      if (currentTab.startsWith("pf") && DATA && DATA.stops[currentStop] &&
          !DATA.stops[currentStop].platforms.includes(currentTab.slice(2))) {
        currentTab = "summary";
      }
      syncDebugUi();
      renderStopTabs(); renderTabs(); renderLegendTerminal();
      pendingAnchor = (viewMode === "stop" && currentTab !== "summary") ||
        (viewMode === "other" && otherScreen === "page" &&
          otherTab !== "summary");
      ensureOtherData();
      render();
      loadRt();
      loadActuals(true);
      if (viewMode === "ranking") loadRanking(true);
    }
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
    $("debug-btn").onclick = () => setDebugMode(!debugMode);
    $("debug-exit").onclick = () => setDebugMode(false);
    syncDebugUi();
    renderLegendTerminal();
    $("legend-toggle").onclick = () => {
      const lg = $("legend");
      const open = lg.classList.toggle("open");
      $("legend-toggle").textContent = open ? "凡例とデータについて △ 閉じる" : "凡例とデータについて ▽ 開く";
    };
    $("refresh").onclick = () => {
      loadRt();
      if (debugMode) loadDebugSnapshot();
      if (viewMode === "other") {
        // 置き場所判定で止まっている場合も含め、判定からやり直す
        if (staticBaseDate !== currentServiceDateStr()) {
          staticBasePromise = null;
          staticBaseWaited = null;
        }
        ensureOtherData(true);
        render();
      }
      if (viewMode === "ranking") {
        loadRanking(true);
        if (rankingDay === "date" && rankingDateStr) loadRankingDate(rankingDateStr);
        // 当日分の区間実績は運行中便で進むため取り直す
        for (const key of [...rankingSectionCache.keys()]) {
          if (key.startsWith(`${currentServiceDateStr()}|`)) {
            rankingSectionCache.delete(key);
          }
        }
        render();
      }
    };
    $("content").addEventListener("click", (ev) => {
      if (ev.target.closest("a")) return; // 地図リンク等は通常遷移
      const favBtn = ev.target.closest("[data-fav-toggle]");
      if (favBtn) {
        toggleFavorite(favBtn.getAttribute("data-fav-toggle"));
        return;
      }
      if (ev.target.closest("[data-other-back]")) {
        openStopSearch();
        return;
      }
      if (ev.target.closest("[data-locate-nearest]")) {
        locateAndStartNearest();
        return;
      }
      if (ev.target.closest("[data-map-pick]")) {
        openMapPick();
        return;
      }
      const zoomBtn = ev.target.closest("[data-map-zoom]");
      if (zoomBtn && mapPick) {
        mapPick.zoom = Math.max(10, Math.min(18,
          mapPick.zoom + Number(zoomBtn.getAttribute("data-map-zoom"))));
        updateMapPickTiles();
        return;
      }
      if (ev.target.closest("[data-map-confirm]") && mapPick) {
        startNearest({ lat: mapPick.pinLat, lon: mapPick.pinLon,
          label: "指定した位置", accuracy: null });
        return;
      }
      if (ev.target.closest("[data-nearest-more]")) {
        nearestShown += 1;
        ensureOtherData();
        render();
        const el = document.getElementById(
          "nearest-" + (nearestShown - 1));
        if (el) el.scrollIntoView({ behavior: "auto", block: "start" });
        return;
      }
      const nearestPoleBtn = ev.target.closest("[data-nearest-pole]");
      if (nearestPoleBtn) {
        const [stopId, poleId] = String(
          nearestPoleBtn.getAttribute("data-nearest-pole")).split("|");
        selectOtherStop(stopId, poleId);
        return;
      }
      const nearestStopBtn = ev.target.closest("[data-nearest-stop]");
      if (nearestStopBtn) {
        selectOtherStop(nearestStopBtn.getAttribute("data-nearest-stop"));
        return;
      }
      const allBaseBtn = ev.target.closest("[data-all-base-toggle]");
      if (allBaseBtn) {
        const base = allBaseBtn.getAttribute("data-all-base-toggle");
        let enabled = otherAllEnabledBases.get(otherStopId);
        if (!enabled) {
          enabled = new Set();
          otherAllEnabledBases.set(otherStopId, enabled);
        }
        if (enabled.has(base)) enabled.delete(base);
        else enabled.add(base);
        render();
        return;
      }
      const omitBtn = ev.target.closest("[data-omit-toggle]");
      if (omitBtn) {
        const key = `${otherStopId}|${omitBtn.getAttribute("data-omit-toggle")}`;
        if (otherOmitExpanded.has(key)) otherOmitExpanded.delete(key);
        else otherOmitExpanded.add(key);
        render();
        return;
      }
      if (ev.target.closest("[data-arrival-toggle]")) {
        showArrivals = !showArrivals;
        localStorage.setItem("board-show-arrivals", showArrivals ? "1" : "0");
        // 降車専用の乗り場タブの出し入れがあるためタブも作り直す
        renderTabs();
        render();
        return;
      }
      if (ev.target.closest("[data-other-retry]")) {
        staticBaseDate = null; // 置き場所も判定し直す
        staticBasePromise = null;
        staticBaseWaited = null;
        otherRetryCounts.index = 0;
        otherRetryCounts.trips = 0;
        otherRetryCounts.shard = 0;
        ensureOtherData(true);
        render();
        return;
      }
      const stopBtn = ev.target.closest("[data-stop-select]");
      if (stopBtn) {
        selectOtherStop(stopBtn.getAttribute("data-stop-select"));
        return;
      }
      const jumpBtn = ev.target.closest("[data-rank-jump]");
      if (jumpBtn) {
        const el = document.getElementById(jumpBtn.getAttribute("data-rank-jump"));
        if (el) el.scrollIntoView({ behavior: "auto", block: "start" });
        return;
      }
      const dayBtn = ev.target.closest("[data-rank-day]");
      if (dayBtn) {
        closeDetail();
        rankingDay = dayBtn.getAttribute("data-rank-day") === "prev" ? "prev" : "today";
        // 前日分には運行中便が無いため運行中フィルターを解除する
        if (rankingDay === "prev") rankingRunningOnly = false;
        render();
        return;
      }
      if (ev.target.closest("[data-rank-running-toggle]")) {
        rankingRunningOnly = !rankingRunningOnly;
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-running-clear]")) {
        rankingRunningOnly = false;
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-filter-toggle]")) {
        rankingFilterOpen = !rankingFilterOpen;
        render();
        return;
      }
      if (ev.target.closest("[data-rank-category-clear]")) {
        rankingCategoryFilters = new Set();
        rankingShowCount = {};
        render();
        return;
      }
      const categoryBtn = ev.target.closest("[data-rank-category]");
      if (categoryBtn) {
        // 複数選択（トグル）。パネルは開いたままにする
        const key = categoryBtn.getAttribute("data-rank-category");
        if (rankingCategoryFilters.has(key)) rankingCategoryFilters.delete(key);
        else rankingCategoryFilters.add(key);
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-route-clear]")) {
        rankingRouteFilters = new Map();
        rankingShowCount = {};
        render();
        return;
      }
      const routeBtn = ev.target.closest("[data-rank-route]");
      if (routeBtn) {
        // 複数選択（トグル）。パネルは開いたままにする
        const key = routeBtn.getAttribute("data-rank-route");
        if (rankingRouteFilters.has(key)) rankingRouteFilters.delete(key);
        else {
          rankingRouteFilters.set(key, {
            key,
            label: routeBtn.getAttribute("data-rank-route-label") || "",
            op: routeBtn.getAttribute("data-rank-route-op") || "",
          });
        }
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-hour-toggle]")) {
        rankingHourFilterOpen = !rankingHourFilterOpen;
        render();
        return;
      }
      const basisBtn = ev.target.closest("[data-rank-hour-basis]");
      if (basisBtn) {
        rankingHourBasis = basisBtn.getAttribute("data-rank-hour-basis") === "actual"
          ? "actual" : "sched";
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-hour-clear]")) {
        rankingHours = new Set();
        rankingShowCount = {};
        render();
        return;
      }
      const hourBtn = ev.target.closest("[data-rank-hour]");
      if (hourBtn) {
        const h = Number(hourBtn.getAttribute("data-rank-hour"));
        if (rankingHours.has(h)) rankingHours.delete(h);
        else rankingHours.add(h);
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-operator-toggle]")) {
        rankingOperatorFilterOpen = !rankingOperatorFilterOpen;
        render();
        return;
      }
      if (ev.target.closest("[data-rank-operator-clear]")) {
        rankingOperatorFilters = new Map();
        rankingShowCount = {};
        render();
        return;
      }
      const operatorBtn = ev.target.closest("[data-rank-operator]");
      if (operatorBtn) {
        // 複数選択（トグル）。会社全体とその営業所は独立に保持し、
        // OR条件で判定する。パネルは開いたままにする
        const op = operatorBtn.getAttribute("data-rank-operator") || "";
        const office = operatorBtn.getAttribute("data-rank-office") || null;
        const key = rankingOperatorFilterKey(op, office);
        if (rankingOperatorFilters.has(key)) rankingOperatorFilters.delete(key);
        else rankingOperatorFilters.set(key, { op, office });
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-section-toggle]")) {
        rankingSectionOpen = !rankingSectionOpen;
        render();
        return;
      }
      if (ev.target.closest("[data-rank-section-clear]")) {
        rankingSectionApplied = null;
        rankingSectionSort = "delay";
        rankingSectionRouteExcluded = null;
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-section-swap]")) {
        const fromEl = $("rank-section-from");
        const toEl = $("rank-section-to");
        rankingSectionFrom = toEl ? toEl.value : rankingSectionTo;
        rankingSectionTo = fromEl ? fromEl.value : rankingSectionFrom;
        if (rankingSectionApplied) {
          rankingSectionApplied = {
            from: rankingSectionApplied.to, to: rankingSectionApplied.from };
          rankingSectionRouteExcluded = null;
          rankingShowCount = {};
          render();
        } else if (!maybeAutoApplyRankingSection()) {
          render();
        }
        return;
      }
      if (ev.target.closest("[data-rank-section-apply]")) {
        const fromEl = $("rank-section-from");
        const toEl = $("rank-section-to");
        const from = (fromEl ? fromEl.value : rankingSectionFrom).trim();
        const to = (toEl ? toEl.value : rankingSectionTo).trim();
        rankingSectionFrom = from;
        rankingSectionTo = to;
        if (from && to && from !== to) {
          if (!rankingSectionApplied ||
              rankingSectionApplied.from !== from ||
              rankingSectionApplied.to !== to) {
            rankingSectionRouteExcluded = null;
          }
          rankingSectionApplied = { from, to };
          rankingShowCount = {};
        }
        render();
        return;
      }
      if (ev.target.closest("[data-rank-section-routes-all]")) {
        // 全選択は手動選択として空集合で保持する（初期状態の
        // 最多経路のみ選択とは区別する）
        rankingSectionRouteExcluded = new Set();
        rankingShowCount = {};
        render();
        return;
      }
      if (ev.target.closest("[data-rank-section-routes-most]")) {
        rankingSectionRouteExcluded = null;
        rankingShowCount = {};
        render();
        return;
      }
      const sectionRouteBtn = ev.target.closest("[data-rank-section-route]");
      if (sectionRouteBtn) {
        const routeId = sectionRouteBtn.getAttribute(
          "data-rank-section-route") || "";
        if (routeId) {
          // 初期状態（最多経路のみ選択）から触った場合は、現在の
          // 実効選択を起点に手動選択へ移す
          if (rankingSectionRouteExcluded === null) {
            const state = currentRankingSectionRouteState();
            rankingSectionRouteExcluded = state
              ? new Set(state.excluded) : new Set();
          }
          if (rankingSectionRouteExcluded.has(routeId)) {
            rankingSectionRouteExcluded.delete(routeId);
          } else {
            rankingSectionRouteExcluded.add(routeId);
          }
        }
        rankingShowCount = {};
        render();
        // 再描画でボタン要素が作り直されフォーカスが外れるため、
        // 同じ経路のボタンへスクロールさせずに戻す（スクロール
        // 位置自体は replaceRankingContent が保持する）
        const nextBtn = document.querySelector(
          `[data-rank-section-route="${routeId}"]`);
        if (nextBtn) {
          try { nextBtn.focus({ preventScroll: true }); }
          catch (e) { nextBtn.focus(); }
        }
        return;
      }
      const sectionSortBtn = ev.target.closest("[data-rank-section-sort]");
      if (sectionSortBtn) {
        rankingSectionSort = sectionSortBtn.getAttribute("data-rank-section-sort");
        rankingShowCount = {};
        render();
        return;
      }
      const chartModeBtn = ev.target.closest(
        "[data-rank-section-chart-mode]");
      if (chartModeBtn) {
        rankingSectionChartMode =
          chartModeBtn.getAttribute("data-rank-section-chart-mode");
        render();
        return;
      }
      if (ev.target.closest("[data-rank-chart-export]")) {
        exportRankingChartImage();
        return;
      }
      if (ev.target.closest("[data-rank-more]")) {
        const key = rankingDay === "date" ? rankingDateStr : rankingDay;
        rankingShowCount[key] = (rankingShowCount[key] || RANKING_PAGE_SIZE) + RANKING_PAGE_SIZE;
        render();
        return;
      }
      if (ev.target.closest(".rank-explain-toggle")) {
        rankingExplainOpen = !rankingExplainOpen;
        render();
        return;
      }
      const anomalyBtn = ev.target.closest("[data-rank-anomaly]");
      if (anomalyBtn) {
        const key = anomalyBtn.getAttribute("data-rank-anomaly");
        if (rankingAnomalyOpen.has(key)) rankingAnomalyOpen.delete(key);
        else rankingAnomalyOpen.add(key);
        render();
        return;
      }
      const tripRow = ev.target.closest("[data-rank-trip]");
      if (tripRow) {
        // 便タップでスペース版と同じ全画面の便詳細パネルを開く
        openRankingDetail(tripRow.getAttribute("data-rank-trip"));
        return;
      }
      const el = ev.target.closest("[data-dep]");
      if (el) openDetail(el.getAttribute("data-dep"));
    });
    $("content").addEventListener("change", (ev) => {
      if (ev.target.id === "rank-date-input") {
        const v = ev.target.value;
        if (v && v >= RANKING_EARLIEST_DATE && v <= currentServiceDateStr()) {
          closeDetail();
          rankingDateStr = v;
          rankingDay = "date";
          // 過去日付には運行中便が無いため運行中フィルターを解除する
          if (v !== currentServiceDateStr()) rankingRunningOnly = false;
          rankingShowCount = {};
          loadRankingDate(v);
          render();
        }
      }
    });
    $("content").addEventListener("input", (ev) => {
      if (ev.target.id === "stop-search-input") {
        stopQuery = ev.target.value;
        favNotice = "";
        updateSearchResults();
        return;
      }
      if (ev.target.id === "rank-section-from" ||
          ev.target.id === "rank-section-to") {
        if (ev.target.id === "rank-section-from") {
          rankingSectionFrom = ev.target.value;
        } else {
          rankingSectionTo = ev.target.value;
        }
        // 停留所名が確定したら、もう片方の候補を直通区間だけに
        // 絞る（再描画せず datalist と注記だけ更新して入力を保つ）。
        // 両方が確定したら自動で適用する
        updateRankingSectionDatalists();
        maybeAutoApplyRankingSection(ev.target.id);
        return;
      }
      if (ev.target.id === "rank-filter-search") {
        // 再描画せず候補だけ絞る（入力フォーカスを保つ）
        rankingFilterQuery = ev.target.value;
        const q = rankingFilterQuery.trim().toLowerCase();
        document.querySelectorAll(".rank-filter-option[data-search]").forEach((el) => {
          el.style.display = !q || el.getAttribute("data-search").includes(q) ? "" : "none";
        });
      }
    });
    $("content").addEventListener("keydown", (ev) => {
      const stopBtn = ev.target.closest
        ? ev.target.closest("[data-stop-select]") : null;
      if (stopBtn && (ev.key === "Enter" || ev.key === " ")) {
        ev.preventDefault();
        selectOtherStop(stopBtn.getAttribute("data-stop-select"));
      }
    });
    $("detail-overlay").addEventListener("click", (ev) => {
      if (ev.target === $("detail-overlay")) closeDetail();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" &&
          $("detail-overlay").classList.contains("open")) closeDetail();
    });
    setupTabBar();
    // ヘッダー高さが変わるたびに（デバッグバナー表示・文言の
    // 折り返し・タブ列の増減・フォント読み込み等）すべてタブ
    // 固定表示の貼り付き位置を追随させる。描画経路に依らず
    // --header-h を実測値に保つための保険
    syncHeaderHeight();
    if (typeof ResizeObserver !== "undefined") {
      const headerEl = document.querySelector("header");
      if (headerEl) new ResizeObserver(syncHeaderHeight).observe(headerEl);
    }
    window.addEventListener("resize", () => {
      syncHeaderHeight();
      if (((DATA && viewMode === "stop" && currentTab === "summary") ||
            (viewMode === "other" && otherScreen === "page" &&
              otherTab === "summary")) &&
          lastSummaryColumns !== null &&
          summaryColumnCount() !== lastSummaryColumns) render();
      // 区間折れ線グラフは画面幅で viewBox 幅を変えるため、区分が
      // 変わったら描き直す
      if (viewMode === "ranking" && rankingSectionApplied) {
        const bucket = window.innerWidth >= 1280 ? 1200
          : window.innerWidth >= 900 ? 960 : 640;
        if (rankingSectionChartWidthBucket !== null &&
            bucket !== rankingSectionChartWidthBucket) {
          renderPreservingRankingInputFocus();
        }
      }
    });
    // 時刻表JSONの取得前から4択セグメントを出す（ランキング・
    // その他の停留所の初期表示対応。任意停留所データは遅延読み込み）
    ensureOtherData();
    renderStopTabs(); renderTabs(); renderLegendTerminal(); render();
    await loadData();
    await loadRt();
    loadActuals(true);
    setInterval(() => { if (!document.hidden) loadRt(); }, 15000);
    // デバッグ再現は15秒ごとに次の記録へ進める
    setInterval(() => {
      if (!document.hidden && debugMode) loadDebugSnapshot();
    }, 15000);
    setInterval(() => { if (!document.hidden) loadActuals(true); }, 5 * 60 * 1000);
    setInterval(() => {
      // 点滅位相（壁時計基準で全便同期。表示0.5秒/非表示0.5秒）
      const blink = Math.floor(Date.now() / 500) % 2;
      if (blink !== lastBlinkPhase) {
        lastBlinkPhase = blink;
        document.documentElement.setAttribute("data-blink", String(blink));
      }
      // 分境界で再描画（表示分と分単位判定をずらさない）。
      // 04:00の運行日切替もここで拾う
      if (Math.floor(effectiveNowUnix() / 60) !== lastMinute) {
        checkOperatingDayRollover();
        render();
      }
    }, 100);
  });
}
