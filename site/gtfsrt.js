"use strict";
/*
 * GTFS-RT protobuf 最小デコーダ（依存なし・手書き）。
 * 汎用のワイヤ形式パーサでフィールド番号→値のマップを作り、
 * 必要なフィールドだけを解釈する。
 *
 * 重要: TripUpdate の stop_time_update の対応付けは stop_id ではなく
 * stop_sequence をキーにすること。環状便は同じ stop_id（例: 熊本駅前）を
 * 始発（seq小）と終点（seq大）の2回通るため、stop_id キーだと
 * 終点側のエントリが始発側を上書きする（現行ボードで発生・修正済みの実バグ）。
 */

// ---------- 汎用 protobuf ワイヤパーサ ----------
function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
  }
  return [result, pos];
}

function toSigned(v) {
  // int32/int64 は64bit 2の補数でエンコードされる
  if (v >= (1n << 63n)) v -= 1n << 64n;
  return Number(v);
}

// 戻り値: Map<fieldNumber, Array<{t:'varint'|'bytes'|'fixed64'|'fixed32', v}>>
function parseMessage(buf) {
  const fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    let entry;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      entry = { t: "varint", v };
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const n = Number(len);
      entry = { t: "bytes", v: buf.subarray(pos, pos + n) };
      pos += n;
    } else if (wire === 1) {
      entry = { t: "fixed64", v: buf.subarray(pos, pos + 8) };
      pos += 8;
    } else if (wire === 5) {
      entry = { t: "fixed32", v: buf.subarray(pos, pos + 4) };
      pos += 4;
    } else {
      break; // 未知のワイヤ型は打ち切り
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(entry);
  }
  return fields;
}

const dec = new TextDecoder("utf-8");
function getStr(fields, num) {
  const e = (fields.get(num) || []).find((x) => x.t === "bytes");
  return e ? dec.decode(e.v) : null;
}
function getVar(fields, num) {
  const e = (fields.get(num) || []).find((x) => x.t === "varint");
  return e ? e.v : null;
}
function getSub(fields, num) {
  return (fields.get(num) || []).filter((x) => x.t === "bytes").map((x) => parseMessage(x.v));
}
function getSubOne(fields, num) {
  const s = getSub(fields, num);
  return s.length ? s[0] : null;
}
// fixed32 の float（VehiclePosition.position の latitude/longitude 用）
function getFloat32(fields, num) {
  const e = (fields.get(num) || []).find((x) => x.t === "fixed32");
  if (!e || e.v.length < 4) return null;
  const view = new DataView(e.v.buffer, e.v.byteOffset, 4);
  const v = view.getFloat32(0, true);
  return Number.isFinite(v) ? v : null;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- GTFS-RT 解釈 ----------
function parseTripDescriptor(fields) {
  if (!fields) return {};
  // TripDescriptor: 1=trip_id, 2=start_time, 3=start_date,
  // 4=schedule_relationship, 5=route_id, 6=direction_id
  return {
    tripId: getStr(fields, 1),
    startTime: getStr(fields, 2),
    startDate: getStr(fields, 3),
    scheduleRelationship: getVar(fields, 4) !== null ? Number(getVar(fields, 4)) : 0,
    routeId: getStr(fields, 5),
  };
}

function parseStopTimeEvent(fields) {
  if (!fields) return null;
  const delay = getVar(fields, 1);
  const time = getVar(fields, 2);
  return {
    delay: delay !== null ? toSigned(delay) : null,
    time: time !== null ? Number(time) : null,
  };
}

// FeedMessage(bytes) -> { tripUpdates: Map<tripId, {...}>, vehicles: Map<tripId, {...}>,
//   alerts: [...], headerTimestamp: <unix秒|null> }
// headerTimestamp は FeedHeader.timestamp（フィールド3）。取得した
// フィードが古い応答に固定されていないか（鮮度）の判定に使う。
function parseFeed(bytes) {
  const root = parseMessage(bytes);
  const header = getSubOne(root, 1);
  const headerTs = header ? getVar(header, 3) : null;
  const result = { tripUpdates: new Map(), vehicles: new Map(), alerts: [],
    headerTimestamp: headerTs !== null ? Number(headerTs) : null };
  for (const entity of getSub(root, 2)) {
    // FeedEntity: 3=trip_update, 4=vehicle, 5=alert
    const tu = getSubOne(entity, 3);
    if (tu) {
      const trip = parseTripDescriptor(getSubOne(tu, 1));
      if (trip.tripId) {
        const updates = new Map(); // ★キー: stop_sequence（stop_idではない）
        for (const stu of getSub(tu, 2)) {
          const seq = getVar(stu, 1);
          if (seq === null) continue;
          updates.set(Number(seq), {
            stopId: getStr(stu, 4),
            arrival: parseStopTimeEvent(getSubOne(stu, 2)),
            departure: parseStopTimeEvent(getSubOne(stu, 3)),
            scheduleRelationship: getVar(stu, 5) !== null ? Number(getVar(stu, 5)) : 0,
          });
        }
        result.tripUpdates.set(trip.tripId, {
          trip,
          updates,
          canceled: trip.scheduleRelationship === 3,
        });
      }
      continue;
    }
    const vp = getSubOne(entity, 4);
    if (vp) {
      // VehiclePosition: 1=trip, 2=position, 3=current_stop_sequence,
      // 4=current_status, 5=timestamp, 6=congestion_level, 7=stop_id, 8=vehicle
      const trip = parseTripDescriptor(getSubOne(vp, 1));
      const veh = getSubOne(vp, 8);
      // Position: 1=latitude, 2=longitude（どちらも float）。
      // 座標は遅延ランキングの実績異常区間の座標裏取りに使う
      // （actuals-worker 側。フロント表示では使わない）。
      const pos = getSubOne(vp, 2);
      if (trip.tripId) {
        result.vehicles.set(trip.tripId, {
          trip,
          currentStopSequence: getVar(vp, 3) !== null ? Number(getVar(vp, 3)) : null,
          stopId: getStr(vp, 7),
          currentStatus: getVar(vp, 4) !== null ? Number(getVar(vp, 4)) : null, // 0=INCOMING_AT 1=STOPPED_AT 2=IN_TRANSIT_TO
          vehicleLabel: veh ? getStr(veh, 2) || getStr(veh, 1) : null,
          // 位置時刻（timestamp）。欠測車両は古い座標・時刻のまま
          // 残るため、使う側で鮮度チェックが必須
          latitude: pos ? getFloat32(pos, 1) : null,
          longitude: pos ? getFloat32(pos, 2) : null,
          positionTimestamp: getVar(vp, 5) !== null ? Number(getVar(vp, 5)) : null,
        });
      }
      continue;
    }
    const alert = getSubOne(entity, 5);
    if (alert) {
      const pickJa = (translated) => {
        if (!translated) return null;
        const trs = getSub(translated, 1);
        if (!trs.length) return null;
        const ja = trs.find((t) => (getStr(t, 2) || "").startsWith("ja"));
        return getStr(ja || trs[0], 1);
      };
      // Alert: 1=active_period, 5=informed_entity, 8=url,
      // 10=header_text, 11=description_text
      const header = pickJa(getSubOne(alert, 10));
      const descText = pickJa(getSubOne(alert, 11));
      if (header || descText) result.alerts.push({ header, description: descText });
    }
  }
  return result;
}

// Workerの /api/rt 応答JSON -> 事業者別の parseFeed 結果
function parseRtBundle(json) {
  const out = {};
  if (!json || !json.feeds) return out;
  for (const [op, kinds] of Object.entries(json.feeds)) {
    // tuOk/vpOk: そのフィードが取得・解読できたか。消失推定
    // （両フィードから消えた便の終点到着判定）に使う。
    const merged = { tripUpdates: new Map(), vehicles: new Map(), alerts: [],
      tuOk: false, vpOk: false, ok: false,
      tuHeaderTs: null, vpHeaderTs: null, alHeaderTs: null };
    for (const kind of ["trip_update", "vpos_update", "alrt_update"]) {
      const b64 = kinds ? kinds[kind] : null;
      if (!b64) continue;
      try {
        const parsed = parseFeed(base64ToBytes(b64));
        for (const [k, v] of parsed.tripUpdates) merged.tripUpdates.set(k, v);
        for (const [k, v] of parsed.vehicles) merged.vehicles.set(k, v);
        merged.alerts.push(...parsed.alerts);
        if (kind === "trip_update") {
          merged.tuOk = true; merged.tuHeaderTs = parsed.headerTimestamp;
        }
        if (kind === "vpos_update") {
          merged.vpOk = true; merged.vpHeaderTs = parsed.headerTimestamp;
        }
        if (kind === "alrt_update") merged.alHeaderTs = parsed.headerTimestamp;
      } catch (e) {
        console.warn("GTFS-RT decode failed", op, kind, e);
      }
    }
    merged.ok = merged.tuOk && merged.vpOk;
    out[op] = merged;
  }
  return out;
}

if (typeof window !== "undefined") {
  window.GtfsRt = { parseFeed, parseRtBundle, base64ToBytes };
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseFeed, parseRtBundle, base64ToBytes };
}
