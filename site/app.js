"use strict";
/*
 * 熊本駅前／桜町BT バス発車案内ボード（外部公開版）フロントロジック。
 * 日次JSON（data.json）＋ GTFS-RT（Worker中継 /api/rt）を合体して描画する。
 *
 * 合体ロジック（buildBoard）はDOMから分離してあり、Nodeでの単体検証も可能。
 *
 * 重要: TripUpdateの対応付けは stop_sequence キー（gtfsrt.js 側で Map 化済み）。
 * stop_id で引くと環状便で終点側エントリが始発側を上書きする実バグになる。
 */

const O_LOOP_RAW = new Set(["O1-0", "O2-0", "O3-0", "O4-0"]);
// 主な行先（外部版の定義）: 停留所ごとに「次に着ける主な行先」
const MAIN_DESTINATIONS = {
  "100339": [
    { parent: "100002", label: "桜町BT" },
    { stopIdPrefix: "100003", label: "通町筋" },
    { stopId: "100534_1", label: "熊本城・二の丸" },
    { parent: "102112", label: "熊本空港" },
  ],
  "100002": [
    { parent: "100339", label: "熊本駅前" },
    { parent: "102112", label: "熊本空港" },
  ],
};

function dayStartUnix(serviceDate) {
  return Date.parse(serviceDate + "T00:00:00+09:00") / 1000;
}
function fmtTime(sec) {
  if (sec === null || sec === undefined) return "--:--";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return String(h % 24).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}
function parentOf(stopId) {
  return stopId.split("_")[0];
}
function platformOf(stopId) {
  const parts = stopId.split("_");
  return parts.length > 1 ? parts[1] : "";
}

// 便×対象停留所の発車エントリ一覧を作る
function buildDepartures(data, parent) {
  const out = [];
  for (const trip of data.trips) {
    const np = new Set(trip.np || []);
    for (let i = 0; i < trip.seq.length; i++) {
      const e = trip.seq[i];
      if (parentOf(e[0]) !== parent) continue;
      if (i >= trip.seq.length - 1) continue; // 最終停車は到着のみ
      if (np.has(e[1])) continue; // 乗車不可
      out.push({
        trip,
        stopId: e[0],
        seq: e[1],
        idx: i,
        platform: platformOf(e[0]),
        depSec: e[2],
        isOrigin: i === 0,
      });
    }
  }
  out.sort((a, b) => a.depSec - b.depSec);
  return out;
}

function arrivalSecAt(trip, entry) {
  if (trip.arr && trip.arr[String(entry[1])] !== undefined) return trip.arr[String(entry[1])];
  return entry[2];
}

// 1発車エントリにRT（遅れ・位置）を合体する
// vehHistory: {label: {tripId, lastSeen}} 端末内観測（O系統連続運行用）
// labelIndex: Map<label, {tripId, vp}> 現在のRTスナップショット
function applyRt(dep, rtByOp, dayStart, nowUnix, tripById, vehHistory, labelIndex) {
  const trip = dep.trip;
  const rawTripId = trip.id.split(":").slice(1).join(":");
  const rt = rtByOp[trip.op] || { tripUpdates: new Map(), vehicles: new Map(), alerts: [] };
  const tu = rt.tripUpdates.get(rawTripId);
  const vp = rt.vehicles.get(rawTripId);
  const stu = tu ? tu.updates.get(dep.seq) : undefined; // ★ stop_sequenceキー

  let delaySec = null;
  if (stu) {
    const ev = stu.departure || stu.arrival;
    if (ev) {
      if (ev.delay !== null && ev.delay !== undefined) delaySec = ev.delay;
      else if (ev.time !== null && ev.time !== undefined) delaySec = ev.time - (dayStart + dep.depSec);
    }
  }
  const schedDepUnix = dayStart + dep.depSec;
  let state, stateKind;
  if (tu && tu.canceled) {
    state = "運休"; stateKind = "canceled";
  } else if (delaySec !== null) {
    const delayMin = Math.round(delaySec / 60);
    if (delayMin >= 1) { state = delayMin + "分遅れ"; stateKind = "delayed"; }
    else { state = "定刻"; stateKind = "ontime"; }
  } else if (dayStart + trip.origin > nowUnix) {
    state = "運行前"; stateKind = "notstarted";
  } else {
    state = "運行不明"; stateKind = "unknown";
  }
  const predictedDepUnix = delaySec !== null ? schedDepUnix + delaySec : null;

  // --- 位置ラベル ---
  let position = null;
  let continuation = false;
  if (vp) {
    let vpIdx = null;
    if (vp.currentStopSequence !== null && vp.currentStopSequence !== undefined) {
      vpIdx = trip.seq.findIndex((e) => e[1] === vp.currentStopSequence);
      if (vpIdx < 0) vpIdx = null;
    }
    if (vpIdx === null && vp.stopId) {
      const j = trip.seq.findIndex((e) => e[0] === vp.stopId);
      if (j >= 0) vpIdx = j;
    }
    if (dep.isOrigin) {
      position = "始発";
    } else if (vpIdx !== null) {
      const dist = dep.idx - vpIdx;
      if (dist > 0) position = vp.currentStatus === 1 ? dist + "つ前に停車中" : dist + "つ前を出発";
      else if (dist === 0 && vp.currentStatus === 1) position = "停車中";
    }
  } else if (dep.isOrigin) {
    position = "始発";
  }

  // --- 環状O系統の連続運行（端末内観測） ---
  // 同じ車両番号が、直前に「この停留所を終点とする別のO-0便」で観測され、
  // その車両が今も前の周回にいる（または履歴が2時間以内）場合に連続運行とする。
  // 未観測なら推測せず始発扱いのまま（現行ボードのフォールバック仕様と同じ）。
  if (trip.op === "toshibus" && O_LOOP_RAW.has(trip.raw) && dep.isOrigin && vehHistory && labelIndex) {
    for (const [label, cur] of labelIndex.entries()) {
      if (cur.tripId === rawTripId) continue;
      const hist = vehHistory[label];
      if (!hist || hist.tripId !== cur.tripId) continue;
      if (nowUnix - hist.lastSeen > 2 * 3600) continue;
      const prevTrip = tripById.get(trip.op + ":" + cur.tripId);
      if (!prevTrip || !O_LOOP_RAW.has(prevTrip.raw)) continue;
      const lastEntry = prevTrip.seq[prevTrip.seq.length - 1];
      if (parentOf(lastEntry[0]) !== parentOf(dep.stopId)) continue;
      // 前の周回に同じ車両がいることを確認できた → 連続運行
      continuation = true;
      position = "連続運行";
      const pv = cur.vp;
      if (pv && pv.currentStopSequence !== null && pv.currentStopSequence !== undefined) {
        const pIdx = prevTrip.seq.findIndex((e) => e[1] === pv.currentStopSequence);
        if (pIdx >= 0) {
          const remain = prevTrip.seq.length - 1 - pIdx;
          if (remain === 0 && pv.currentStatus === 1) position = "連続運行・前の周回 到着";
          else if (remain > 0) position = "連続運行・前の周回 " + remain + "つ前に" + (pv.currentStatus === 1 ? "停車中" : "出発");
        }
      }
      break;
    }
  }

  return {
    ...dep,
    route: trip.route,
    rawRoute: trip.raw,
    dest: trip.dest,
    op: trip.op,
    state, stateKind, delaySec,
    schedDepUnix, predictedDepUnix,
    effectiveUnix: predictedDepUnix !== null ? predictedDepUnix : schedDepUnix,
    position, continuation,
    vehicleLabel: vp ? vp.vehicleLabel : null,
  };
}

function buildBoard(data, parent, rtByOp, nowUnix, vehHistory) {
  const dayStart = dayStartUnix(data.serviceDate);
  const tripById = new Map(data.trips.map((t) => [t.id, t]));
  // 車両番号→現在の便（O系統連続運行の検出用）
  const labelIndex = new Map();
  for (const [op, rt] of Object.entries(rtByOp || {})) {
    for (const [tripId, vp] of rt.vehicles.entries()) {
      if (vp.vehicleLabel) labelIndex.set(vp.vehicleLabel, { tripId, vp, op });
    }
  }
  const deps = buildDepartures(data, parent).map((d) =>
    applyRt(d, rtByOp || {}, dayStart, nowUnix, tripById, vehHistory || {}, labelIndex)
  );
  const upcoming = deps.filter((d) => d.effectiveUnix >= nowUnix - 30 && d.stateKind !== "canceled");
  return { deps, upcoming, dayStart };
}

// 主な行先への次のバス（到着時刻は定刻＋その停留所自身のSTU遅延のみで予測）
function nextToDestination(data, parent, destSpec, rtByOp, nowUnix, limit) {
  const dayStart = dayStartUnix(data.serviceDate);
  const results = [];
  for (const dep of buildDepartures(data, parent)) {
    const trip = dep.trip;
    let destEntry = null;
    for (let i = dep.idx + 1; i < trip.seq.length; i++) {
      const e = trip.seq[i];
      if (destSpec.stopId && e[0] === destSpec.stopId) { destEntry = e; break; }
      if (destSpec.stopIdPrefix && e[0].startsWith(destSpec.stopIdPrefix + "_")) { destEntry = e; break; }
      if (destSpec.parent && parentOf(e[0]) === destSpec.parent) { destEntry = e; break; }
    }
    if (!destEntry) continue;
    const arrSec = arrivalSecAt(trip, destEntry);
    const schedArrUnix = dayStart + arrSec;
    // 予測: その停留所自身の stop_time_update（stop_sequenceキー）だけを使う
    let predictedArrUnix = null;
    const rawTripId = trip.id.split(":").slice(1).join(":");
    const rt = (rtByOp || {})[trip.op];
    const tu = rt ? rt.tripUpdates.get(rawTripId) : undefined;
    const stu = tu ? tu.updates.get(destEntry[1]) : undefined;
    if (stu) {
      const ev = stu.arrival || stu.departure;
      if (ev) {
        if (ev.time !== null && ev.time !== undefined) predictedArrUnix = ev.time;
        else if (ev.delay !== null && ev.delay !== undefined) predictedArrUnix = schedArrUnix + ev.delay;
      }
    }
    const depUnix = dayStart + dep.depSec;
    if (depUnix < nowUnix - 30) continue;
    results.push({
      depSec: dep.depSec, platform: dep.platform, route: trip.route, dest: trip.dest,
      schedArrSec: arrSec, schedArrUnix, predictedArrUnix,
    });
  }
  results.sort((a, b) => a.depSec - b.depSec);
  return results.slice(0, limit || 2);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { buildDepartures, buildBoard, applyRt, nextToDestination, dayStartUnix, fmtTime, MAIN_DESTINATIONS };
}

// ================= DOM描画（ブラウザのみ） =================
if (typeof document !== "undefined") {
  const RT_URL = new URLSearchParams(location.search).get("rt") || "/api/rt";
  const DATA_URL = new URLSearchParams(location.search).get("data") || "data.json";
  let DATA = null;
  let RT = {};
  let currentStop = "100339";
  let currentTab = "summary"; // summary | all | platform番号
  let vehHistory = {};
  try { vehHistory = JSON.parse(localStorage.getItem("kumamoto-board-veh-history") || "{}"); } catch (e) { vehHistory = {}; }

  const $ = (id) => document.getElementById(id);

  function recordVehicleHistory() {
    const now = Math.floor(Date.now() / 1000);
    for (const rt of Object.values(RT)) {
      for (const [tripId, vp] of rt.vehicles.entries()) {
        if (vp.vehicleLabel) vehHistory[vp.vehicleLabel] = { tripId, lastSeen: now };
      }
    }
    try { localStorage.setItem("kumamoto-board-veh-history", JSON.stringify(vehHistory)); } catch (e) {}
  }

  async function loadData() {
    const res = await fetch(DATA_URL, { cache: "no-cache" });
    DATA = await res.json();
    renderStopTabs();
  }
  async function loadRt() {
    try {
      const res = await fetch(RT_URL, { cache: "no-store" });
      if (!res.ok) throw new Error("RT " + res.status);
      const json = await res.json();
      RT = window.GtfsRt.parseRtBundle(json);
      recordVehicleHistory();
      $("status").textContent = "更新 " + new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch (e) {
      $("status").textContent = "RT取得失敗（時刻表のみ表示）";
    }
    render();
  }

  function renderStopTabs() {
    const el = $("stop-tabs");
    el.innerHTML = "";
    for (const [parent, info] of Object.entries(DATA.stops)) {
      const b = document.createElement("button");
      b.textContent = info.name;
      b.className = "chip" + (parent === currentStop ? " active" : "");
      b.onclick = () => { currentStop = parent; currentTab = "summary"; renderStopTabs(); renderTabs(); render(); };
      el.appendChild(b);
    }
  }
  function renderTabs() {
    const el = $("tabs");
    el.innerHTML = "";
    const mk = (key, label) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.className = "chip" + (key === currentTab ? " active" : "");
      b.onclick = () => { currentTab = key; renderTabs(); render(); };
      el.appendChild(b);
    };
    mk("summary", "まとめ");
    mk("all", "すべて");
    for (const p of DATA.stops[currentStop].platforms) mk("pf" + p, p + "番");
  }

  function depRow(d, compact) {
    const op = DATA.operators[d.op];
    const div = document.createElement("div");
    div.className = "row" + (compact ? " compact" : "");
    const delayHtml = `<span class="state st-${d.stateKind}">${d.state}</span>`;
    div.innerHTML =
      `<span class="time">${fmtTime(d.depSec)}</span>` +
      (compact ? "" : `<span class="pf">${d.platform}番のりば</span>`) +
      `<span class="route">${escapeHtml(d.route || "")}</span>` +
      `<span class="dest">${escapeHtml(d.dest)}</span>` +
      `<span class="op">${escapeHtml(op ? op.short : d.op)}</span>` +
      delayHtml +
      (d.position ? `<span class="pos">${escapeHtml(d.position)}</span>` : "") +
      (d.vehicleLabel && !compact ? `<span class="veh">${escapeHtml(d.vehicleLabel)}</span>` : "");
    return div;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function render() {
    if (!DATA) return;
    const nowUnix = Math.floor(Date.now() / 1000);
    const { upcoming } = buildBoard(DATA, currentStop, RT, nowUnix, vehHistory);
    const all = buildBoard(DATA, currentStop, RT, nowUnix, vehHistory).deps;
    $("clock").textContent = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

    // ヒーロー: 次のバス
    const hero = $("hero");
    const next = upcoming[0];
    if (next) {
      const op = DATA.operators[next.op];
      hero.innerHTML =
        `<div class="hero-label">次のバス（${escapeHtml(DATA.stops[currentStop].name)}）</div>` +
        `<div class="hero-time">${fmtTime(next.depSec)}<span class="hero-state st-${next.stateKind}">${next.state}</span></div>` +
        `<div class="hero-main"><span class="route">${escapeHtml(next.route || "")}</span> <span class="dest">${escapeHtml(next.dest)}</span></div>` +
        `<div class="hero-sub">${next.platform}番のりば・${escapeHtml(op ? op.name : next.op)}${next.position ? "・" + escapeHtml(next.position) : ""}</div>`;
    } else {
      hero.innerHTML = `<div class="hero-label">本日の運行は終了しました</div>`;
    }

    // 一覧
    const list = $("list");
    list.innerHTML = "";
    let rows = [];
    if (currentTab === "summary") {
      const byPf = new Map();
      for (const d of upcoming) {
        if (!byPf.has(d.platform)) byPf.set(d.platform, []);
        if (byPf.get(d.platform).length < 2) byPf.get(d.platform).push(d);
      }
      for (const p of DATA.stops[currentStop].platforms) {
        const items = byPf.get(p) || [];
        if (!items.length) continue;
        const h = document.createElement("div");
        h.className = "pf-head";
        h.textContent = p + "番のりば";
        list.appendChild(h);
        for (const d of items) list.appendChild(depRow(d, true));
      }
      renderDestinations(nowUnix);
    } else {
      $("destinations").innerHTML = "";
      rows = currentTab === "all" ? all : all.filter((d) => d.platform === currentTab.slice(2));
      const showPast = $("show-past") && $("show-past").checked;
      if (!showPast) rows = rows.filter((d) => d.effectiveUnix >= nowUnix - 30);
      for (const d of rows.slice(0, 400)) list.appendChild(depRow(d, false));
      if (!rows.length) list.innerHTML = "<div class='empty'>表示できるバスがありません</div>";
    }

    // 運行情報
    const alertsEl = $("alerts");
    const seen = new Set();
    const alerts = [];
    for (const rt of Object.values(RT)) {
      for (const a of rt.alerts) {
        const key = (a.header || "") + "|" + (a.description || "");
        if (!seen.has(key)) { seen.add(key); alerts.push(a); }
      }
    }
    alertsEl.innerHTML = alerts.length
      ? alerts.map((a) => `<div class="alert"><strong>${escapeHtml(a.header || "運行情報")}</strong>${a.description ? `<div>${escapeHtml(a.description)}</div>` : ""}</div>`).join("")
      : "<div class='alert-none'>運行情報はありません</div>";
  }

  function renderDestinations(nowUnix) {
    const specs = MAIN_DESTINATIONS[currentStop] || [];
    const el = $("destinations");
    if (!specs.length) { el.innerHTML = ""; return; }
    let html = `<div class="dest-head">主な行先への次のバス</div>`;
    for (const spec of specs) {
      const items = nextToDestination(DATA, currentStop, spec, RT, nowUnix, 2);
      const chunks = items.map((it) => {
        const pred = it.predictedArrUnix !== null && it.predictedArrUnix !== it.schedArrUnix
          ? `（${fmtTime(it.predictedArrUnix - dayStartUnix(DATA.serviceDate))}）` : "";
        return `${fmtTime(it.depSec)} ${it.platform}番 ${escapeHtml(it.route || "")} ${escapeHtml(it.dest)} →${fmtTime(it.schedArrSec)}着${pred}`;
      });
      html += `<div class="dest-row"><span class="dest-label">${escapeHtml(spec.label)}</span> ${chunks.join(" ／ ") || "本日の運行は終了しました"}</div>`;
    }
    el.innerHTML = html;
  }

  document.addEventListener("DOMContentLoaded", async () => {
    await loadData();
    renderTabs();
    await loadRt();
    // 表示中のみ15秒自動更新（非表示時は止める）
    setInterval(() => { if (!document.hidden) loadRt(); else render(); }, 15000);
    $("refresh").onclick = () => loadRt();
  });
}
