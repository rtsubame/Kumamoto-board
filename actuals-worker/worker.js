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
//   （原則各停の発車実績、降車専用停留所と終点は到着実績、の最大）、
//   その停留所・定刻・種別、代表遅れ（同基準）の隣接差の最大
//   （最大増加区間）、
//   始発発車遅れ、運行中かどうかを保持し、/ranking で当日分・前日分を
//   返す。系統別・事業者別集計はフロント側で計算する。
//   静的メタ情報（系統名・始発／行先・各停の定刻と名前）は前処理が
//   出力する ranking.json を DO 内に保持する。同日中に前処理・表示名の
//   修正がデプロイされても古いメタに固定されないよう、保持分は
//   30分ごとに再取得し、蓄積済み entry の表示用フィールドも毎回
//   メタで上書きする（2026-12-13、愛称変換前のメタを保持し続けて
//   ひのくに号が「産交」表示になった障害への対策）。
//   取得できるまでは seq と遅れ（秒）・時刻だけを最新値で記録し、
//   取得後に表示用フィールドを補完する。遅れ（分）は表示時刻同士の差
//   floor((定刻+遅れ秒)/60)-floor(定刻/60)。
//   実績はスペース版と同方式で、毎回の観測でフィード内の過去候補を
//   再評価して最大遅れ・最大増加だけを単調更新する（フィードの上方
//   修正に追随する）。ただし TripUpdate の時刻は予測であり、時刻が
//   過ぎただけでは実績にしない（2027-01-02 ユーザー指示。遅延
//   ランキングは実績値のみ）。車両が停留所を通過したこと
//   （current_stop_sequence がその停留所より先、車両座標が停留所より
//   先／終点近く、または便の終了確認）で裏取りでき、かつ前後の
//   確定実績と時刻順が矛盾しない候補だけを実績化する。裏取り
//   できない候補は保留し、詳細では未観測として扱う。予測が未来へ
//   修正された場合や、確定後に矛盾が判明した場合は実績を撤回して
//   最大値・最大増加を作り直す。巻き戻り検出は旧蓄積分・確定済み
//   過去日への保険として残す。系統表示名は愛称
//   変換済み（r）、系統別集計用の
//   生コードは rr に分けて保持する。
//   保存キー: "ranking"（当日分の作業コピー）、
//   "rankingDay:<運行日>"（確定済み過去日付のアーカイブ。1日1コピー）、
//   "rankingMeta"（ranking.json の保持コピー）、
//   "rankingCatSig"（区分署名→区分の蓄積マップ。区分が記録されて
//   いない旧蓄積分を読み出し時に区分付けする用で、ranking.json の
//   catSig（GTFS収録全便分）をマージして蓄積する。ダイヤ改正で
//   署名が消えても過去日分が引けるよう消さない）。いずれも大きな JSON の
//   ためチャンク分割して kv に保存する（putJsonChunked 参照）。
//   アーカイブは 2026-12-13 分から90日分保持し、それより古いものと
//   2026-12-12 の部分データは削除する（90日保持・日付指定表示）。
//   アーカイブ時は作業用フィールド（p/vs/eta 等）とメタ未補完・
//   実績未観測の便を落とし、startedAt とフィード鮮度異常の要約
//   （health）を日単位で残す。
//
// 便タップ詳細（各停留所の定刻・通過時刻・遅れ、2026-12-14 追加）:
//   当日分は実績ブロブ＋当日メタ＋ランキング entry から便単位で生成し、
//   確定アーカイブ時に停留所別詳細を圧縮形式（名前辞書＋並列配列）で
//   便ごとの行 detailDay:<運行日>:<便ID>（＋名前辞書
//   detailDay:<運行日>:__names）へ追加保存して90日保持する。
//   代表実績は最大遅れと同基準（原則発車、降車専用停留所と終点は
//   到着）。異常区間内の停留所・無効化した終点・みなし終点到着には
//   注記フラグを付け、未観測停留所は定刻のみ（推定で埋めない）。
//   車両番号（vehicleLabel）も観測できた便だけ保持する。
//   2026-12-14 途中から記録開始のため、完全な各停実績は
//   2026-12-15 運行日から。過去日への遡及はできない
//   （各停実績が無い旨を返す）。
//
// デバッグモード用12時間前再現記録（2026-12-16 変更）:
//   従来の疑似ランダム遅れ再現を廃止し、実際の表示状態を15秒間隔で
//   コンパクト記録して13時間ローリング保持する。DOアラームを15秒化し、
//   軽い記録ティック3回＋従来の重い1分観測1回を交互に回す。
//   記録は表示用RT中継（/api/rt、共有キャッシュで上流取得を一本化）
//   経由で取得したRTを、data.json の便index参照＋定刻比遅れ秒へ
//   圧縮符号化し、観測派生状態（実績ブロブの対象便分・最後の捕捉
//   発車予測・環状線の車両履歴）と一緒に gzip+base64 化して
//   1スナップショット=1行（debugSnap:<unix秒>）で保存する。
//   読み出しはスロット直接アクセス／範囲検索の LIMIT 1 のみで、
//   全表走査はしない（rows_read 超過の再発防止）。
//   data.json は版（運行日+生成時刻+SHA-256先頭）ごとに DO 内へ
//   保持し、スナップショットに版を紐付けるため、前運行日の
//   data.json でも再現できる。版確認は data-version.json を
//   重いティック（1分）ごとに確認し、変わった時だけ本体を取得する。
//   運行終了後のスリープ中は記録しない（記録なし時間帯はフロントが
//   明示し、ランダムや近似では埋めない）。

import { parseFeed, parseRtBundle } from "./gtfsrt.js";

const OPERATORS = ["sankobus", "dentetsu", "kumabus", "toshibus"];
const UPSTREAM_BASE = "https://km.bus-vision.jp/realtime";
const DEBUG_TICK_MS = 15 * 1000; // DOアラーム間隔（記録ティック）
const HEAVY_INTERVAL_SEC = 55; // 重い1分観測をこの間隔以上空けて実行
const DEBUG_RETENTION_SEC = 13 * 3600; // 12時間前再現用の保持（13時間）
const DEBUG_RELAY_URL = "https://kumamoto-board.pages.dev/api/rt";
const DEBUG_DATA_URL = "https://kumamoto-board.pages.dev/data.json";
const DEBUG_DATA_VERSION_URL =
  "https://kumamoto-board.pages.dev/data-version.json";
const RESUME_HOUR_JST = 4; // 翌運行日の観測再開時刻（始発04:35の前）
const RESUME_MINUTE_JST = 25;
const EMPTY_CONFIRM_COUNT = 5; // 運行中0便を何回連続で確認したら終了とみなすか
const AFTER_LAST_ETA_SEC = 15 * 60; // 最後の終点到着予測から何秒後に止めてよいか
const JST_OFFSET_SEC = 9 * 3600;
const RANKING_META_URL = "https://kumamoto-board.pages.dev/ranking.json";
// ranking.json 保持分の再取得間隔。同日中のデプロイ（愛称変換の
// 追加等）を最大この間隔で取り込む。取得時刻が記録されていない
// 旧保持分は即座に再取得する。
const RANKING_META_REFRESH_SEC = 30 * 60;
// 大きな JSON を kv へ保存するときのチャンク文字数。ranking.json は
// 平日で約3.7MB、ランキング要約は全便観測時で約1.6MBあり、1行に
// 収めるには大きいため分割する（1チャンク≦約1.3MB）。
const KV_CHUNK_CHARS = 1000000;
// フィード鮮度: FeedHeader.timestamp がこれより古い応答は、古い .bin が
// キャッシュに固定されている疑いとして蓄積に使わない（2026-12-13 の
// フィード凍結障害。実測では通常ヘッダーは約20秒前）。異常は
// state.feedHealth とログ、/api/ranking の feedHealth で可視化する。
const STALE_FEED_SEC = 180;
// 遅延ランキングの保持: 2026-12-13 分から90日分（当日含む）。
// 2026-12-12 の部分データは保持・表示対象にしない。
const RANKING_EARLIEST_DATE = "2026-12-13";
const RANKING_RETENTION_DAYS = 90;

// kv の前方一致検索は LIKE 'prefix%' を使わないこと。k は COLLATE
// BINARY のため SQLite が LIKE に主キー索引を使えず全表走査になり、
// detailDay の便別行（1日約4,000行、90日保持）が増えるほど
// rows_read が膨らむ（2026-12-15 朝、無料枠 5,000,000/日を超過し
// 07:33〜09:00 JST に DO がブロックされた）。代わりに
// k >= prefix AND k < prefixUpperBound(prefix) の範囲検索で索引を使う。
// 同じ理由で、detailDay の日付一覧を取る SELECT DISTINCT substr(k,...)
// のような保持中全行の走査も禁止（2026-12-17〜18、掃除の再実行と
// 合わさって再び rows_read 無料枠を超過した）。日付で掃除する場合は
// キーの日付順を使った範囲削除にすること。
function prefixUpperBound(prefix) {
  return prefix.slice(0, -1) +
    String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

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
  return addDaysStr(serviceDate, -1);
}
// 運行日に日数を加減した日付（"YYYY-MM-DD"）。
function addDaysStr(serviceDate, days) {
  const d = new Date((dayStartUnix(serviceDate) + days * 24 * 3600 + JST_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}
// 保持範囲内か（2026-12-13 以降、かつ当日から90日分以内）。
function rankingDateRetained(dateStr, todayStr) {
  return typeof dateStr === "string" &&
    dateStr >= RANKING_EARLIEST_DATE &&
    dateStr <= todayStr &&
    dateStr >= addDaysStr(todayStr, -(RANKING_RETENTION_DAYS - 1));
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
function accumulate(blob, feeds, nowUnix, meta = null) {
  const sd = blob.serviceDate;
  const dayStart = dayStartUnix(sd);
  const windowLo = dayStart - 3600; // 妥当性ウィンドウ（別運行日の混入防止）
  const windowHi = dayStart + 28 * 3600;
  const plausible = (t) => t !== null && t !== undefined && t >= windowLo && t <= windowHi;
  let activeTrips = 0;
  let lastEta = null;
  const seenNow = new Set();
  // 旧方式で予測時刻が実績として蓄積された当日分を、観測のたびに
  // 裏取り済み実績と保留候補へ分け直す（2027-01-02 修正）。
  for (const bt of Object.values(blob.trips || {})) {
    gateBlobTripActuals(bt);
  }

  for (const op of OPERATORS) {
    const feed = feeds[op];
    if (!feed) continue;
    // 鮮度切れフィードは蓄積に使わない（古い予測が時刻経過で
    // 「実績」化するのを防ぐ）。車両位置が新鮮なら運行中判定だけ使う。
    if (feed.tuStale) {
      recordVehiclePositions(blob, op, feed, nowUnix, windowLo, windowHi);
      if (!feed.vpStale) {
        for (const rawId of feed.vehicles.keys()) {
          seenNow.add(`${op}:${rawId}`);
          activeTrips++;
        }
      }
      continue;
    }
    for (const [rawId, tu] of feed.tripUpdates) {
      // start_date が運行日と違う便は対象外（深夜に翌日分が混ざる対策）
      const startDate = tu.trip && tu.trip.startDate;
      if (startDate && startDate !== sd.replaceAll("-", "")) continue;
      const id = `${op}:${rawId}`;
      seenNow.add(id);
      let maxSeq = null;
      for (const seq of tu.updates.keys()) {
        if (maxSeq === null || seq > maxSeq) maxSeq = seq;
      }
      let tripActive = false;
      let tripEta = null;
      const veh = feed.vpStale ? null : feed.vehicles.get(rawId);
      const vehSeq = veh && veh.currentStopSequence !== null &&
        veh.currentStopSequence !== undefined
        ? veh.currentStopSequence : null;
      const candidateEvents = [];
      const futureKeys = new Set();
      for (const [seq, u] of tu.updates) {
        const dep = u.departure ? u.departure.time : null;
        const arr = u.arrival ? u.arrival.time : null;
        if ((plausible(dep) && dep > nowUnix) || (plausible(arr) && arr > nowUnix)) {
          tripActive = true;
        }
        if (plausible(arr) && (tripEta === null || arr > tripEta)) tripEta = arr;
        if (tu.canceled || u.scheduleRelationship === 1) continue; // 運休・通過は実績にしない
        // TripUpdate の時刻は予測であり、現在時刻を過ぎただけでは
        // 実績にしない。過去候補として集め、車両通過・座標・便終了の
        // 裏取りと時刻順の整合が取れたものだけを実績へ昇格させる。
        // 未来へ修正された候補は実績・保留とも撤回する。
        for (const [kind, t] of [["dep", dep], ["arr", arr]]) {
          if (plausible(t) && t <= nowUnix) {
            candidateEvents.push({ seq, kind, time: t });
          } else if (plausible(t) && t > nowUnix) {
            futureKeys.add(actualEventKey(seq, kind));
          }
        }
      }
      if (candidateEvents.length || futureKeys.size) {
        const bt = ensureTrip(blob, id);
        normalizeBlobTripActuals(bt);
        const mt = meta && meta.serviceDate === sd && meta.trips
          ? meta.trips[id] : null;
        const terminusSeq = mt && mt.s && mt.s.length
          ? mt.s[mt.s.length - 1][0] : maxSeq;
        const positionKeys = mt
          ? positionConfirmedActualKeys(candidateEvents, meta, mt, veh,
              vehSeq, terminusSeq)
          : new Set();
        const gated = filterConfirmedActualEvents(candidateEvents, vehSeq, {
          originSeq: mt && mt.s && mt.s.length ? mt.s[0][0] : null,
          vehStopped: !!veh && veh.currentStatus === 1,
          positionConfirmedKeys: positionKeys,
        });
        for (const ev of gated.events) {
          const src = ev.kind === "arr" ? bt.arrivals : bt.actuals;
          const pend = ev.kind === "arr" ? bt.pendArrivals : bt.pendActuals;
          src[String(ev.seq)] = ev.time;
          delete pend[String(ev.seq)];
        }
        for (const key of gated.withdrawnKeys) {
          const [seqStr, kind] = key.split(":");
          const src = kind === "arr" ? bt.arrivals : bt.actuals;
          const pend = kind === "arr" ? bt.pendArrivals : bt.pendActuals;
          const ev = candidateEvents.find((x) =>
            actualEventKey(x.seq, x.kind) === key);
          delete src[seqStr];
          if (ev) pend[seqStr] = ev.time;
        }
        for (const key of futureKeys) {
          const [seqStr, kind] = key.split(":");
          delete (kind === "arr" ? bt.arrivals : bt.actuals)[seqStr];
          delete (kind === "arr" ? bt.pendArrivals : bt.pendActuals)[seqStr];
        }
        // フィードから落ちた保留候補も、車両が先へ進んでいれば昇格する
        gateBlobTripActuals(bt, {
          originSeq: mt && mt.s && mt.s.length ? mt.s[0][0] : null,
          vehSeq,
        });
      }
      if (tripEta !== null && (lastEta === null || tripEta > lastEta)) lastEta = tripEta;
      if (veh) tripActive = true;
      if (tripActive) activeTrips++;
      if (maxSeq !== null || veh) {
        const e = ensureTrip(blob, id);
        if (veh && veh.vehicleLabel) e.vehLabel = veh.vehicleLabel;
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
        // または車両が最終停留所に停車中。終点到着時刻が未来へ
        // 修正された場合は到着済み判定も撤回する（上記の予測固定対策）
        const lastArr = e.arrivals[String(maxSeq)];
        const lastUpdate = tu.updates.get(maxSeq);
        const lastArrFuture = lastUpdate && lastUpdate.arrival &&
          plausible(lastUpdate.arrival.time) &&
          lastUpdate.arrival.time > nowUnix;
        // 終点到着候補の時刻が過ぎただけでは到着実績にしない。
        // 座標で終点近くにいることが裏取りできて実績へ昇格した
        // 場合、または終点で停車中と分かる場合だけ直接観測とする。
        // それ以外は便の消失＋終点到着予測経過で終了確認し、その
        // 時点で保留候補を時刻順が矛盾しない範囲で昇格させる。
        if ((lastArr !== undefined && lastArr <= nowUnix) ||
            (veh && veh.currentStopSequence >= maxSeq && veh.currentStatus === 1)) {
          e.terminus = true;
          e.terminusInferred = false;
          gateBlobTripActuals(e, { finished: true });
        } else if (lastArrFuture || tripActive || veh) {
          e.terminus = false;
          e.terminusInferred = false;
          gateBlobTripActuals(e, { vehSeq });
        }
      }
    }
    recordVehiclePositions(blob, op, feed, nowUnix, windowLo, windowHi);
    // TripUpdate に無く車両だけある便も運行中として数える
    for (const rawId of feed.vpStale ? [] : feed.vehicles.keys()) {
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
        // 便終了で裏取りできた保留候補を昇格させる。時刻順が
        // 矛盾する候補（定刻のまま残った予測等）は保留のまま残し、
        // 詳細・ランキングでは未観測として扱う。
        gateBlobTripActuals(e, { finished: true });
      }
    }
  }
  blob.generatedAt = nowUnix;
  const freshOk = OPERATORS.every((op) => feeds[op] && feeds[op].tuOk &&
    feeds[op].vpOk && !feeds[op].tuStale && !feeds[op].vpStale);
  return { activeTrips, lastEta, allOk, freshOk };
}

function ensureTrip(blob, id) {
  let e = blob.trips[id];
  if (!e) {
    e = { actuals: {}, arrivals: {}, pendActuals: {}, pendArrivals: {},
      terminus: false, terminusInferred: false,
      terminusEta: null, vehSeq: null, vehStatus: null, maxSeq: null,
      vehLabel: null, pos: null, pl: null };
    blob.trips[id] = e;
  }
  return e;
}

// 車両位置（座標）の当日分記録。遅延ランキングの実績異常区間の
// 座標裏取り用で、位置時刻が変わった分だけを便ごとに残す
// （実測見込み約26万件/日）。形式は差分符号化した平坦配列
// pos=[初回時刻, 緯度*100000, 経度*100000, 時刻差分, 緯度差分,
// 経度差分, ...] と、追記用の最終点 pl=[時刻, 緯度*100000,
// 経度*100000]。当日ブロブに相乗りさせ、運行日リセットで破棄する
// （確定アーカイブには判定結果の異常区間フラグだけが残る）。
// /api/actuals 配信時は pos/pl を落とす（フロント表示に不要で、
// 容量も大きいため）。欠測車両は古い座標・位置時刻のまま残るが、
// 位置時刻が変わらなければ追記されないため重複しない。
function recordVehiclePositions(blob, op, feed, nowUnix, windowLo, windowHi) {
  if (!feed || feed.vpStale) return;
  for (const [rawId, veh] of feed.vehicles) {
    const ts = veh ? veh.positionTimestamp : null;
    const lat = veh ? veh.latitude : null;
    const lon = veh ? veh.longitude : null;
    if (!Number.isFinite(ts) || !Number.isFinite(lat) ||
        !Number.isFinite(lon)) continue;
    if (ts < windowLo || ts > windowHi || ts > nowUnix + 120) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180 ||
        (lat === 0 && lon === 0)) continue;
    const bt = ensureTrip(blob, `${op}:${rawId}`);
    if (veh.vehicleLabel) bt.vehLabel = veh.vehicleLabel;
    if (bt.pl && ts <= bt.pl[0]) continue; // 同じ位置時刻は記録済み
    const latE5 = Math.round(lat * 100000);
    const lonE5 = Math.round(lon * 100000);
    if (!Array.isArray(bt.pos) || !bt.pos.length || !bt.pl) {
      bt.pos = [ts, latE5, lonE5];
    } else {
      bt.pos.push(ts - bt.pl[0], latE5 - bt.pl[1], lonE5 - bt.pl[2]);
    }
    bt.pl = [ts, latE5, lonE5];
  }
}

// ---------- 遅延ランキング蓄積ロジック（テスト可能な純粋部分） ----------
// 状態: { serviceDate, startedAt, updatedAt, totalTrips,
//         entries: { "<op>:<trip_id>": entry } }
// entry（内部形式。API 形式への変換は rankingDayToApi）:
//   op                    事業者キー
//   r, rr, o, ot, d, dt   系統表示名（愛称変換済み）・系統生コード・
//                         始発地名・始発発車秒・行先名・終着到着秒
//                         （メタ取得前は null）
//   of                    営業所名（産交バス・熊本都市バスのみ。
//                         メタ ranking.json の of 由来。運行会社
//                         フィルターの営業所絞り込み用。他事業者・
//                         旧メタでは null）
//   cat                   便の区分（メタ ranking.json の cat 由来。
//                         "intercity"=都市間バス / "airport"=空港
//                         リムジンバス / "city"=熊本市内を通る一般
//                         路線バス / "noncity"=熊本市を通らない一般
//                         路線バス。区分フィルター用。旧メタ・旧
//                         蓄積分では null だが、API 変換時に区分署名
//                         （rankingCatSig）で補完する。署名で引けない
//                         便だけ区分フィルター対象外）
//   md, ms, mn, msc, mk   最大遅れ分・その seq・停留所名・定刻秒・種別
//                         ("arr"|"dep")。実績未観測なら md=null
//   iF, iT, iM, iO, iOrd, iSched, iST, iAT
//                         最大増加区間の始点名・終点名・増加分・
//                         始発区間か（iO=true のとき iF=null、始発発車
//                         遅れを定刻比で数えたもの）・終点側 seq
//                         （同点は早い区間優先の判定キー）・区間の
//                         定刻所要秒（代表時刻同士の差。始発区間と
//                         旧蓄積分はメタから補完、
//                         補完できない場合のみ null）・区間終点の
//                         代表定刻秒と代表実績秒（いずれも運行日開始
//                         00:00からの秒。時間帯フィルター用。始発区間は
//                         始発発車の定刻・実績。旧蓄積分は定刻をメタ
//                         から補完し、実績は始発区間のみ表示分から
//                         補完、他はフィード再評価で付くまで null）。
//                         iF/iT/iO/iOrd/iSched/iST/iAT は同点最大区間の
//                         うち最も早い区間（先頭区間）の値で、旧形式
//                         互換と時間帯フィルターのフォールバック用
//   iSegs                 同点最大の最大増加区間を全て保持する配列
//                         （2026-12-16 ユーザー指示）。要素は
//                         [終点側 seq, 始発区間か(0/1), 始点名, 終点名,
//                          定刻所要秒, 区間終点の代表定刻秒,
//                          区間終点の代表実績秒] で、早い区間順。
//                         表示は2ヶ所なら両方、3ヶ所以上なら先頭
//                         1ヶ所＋改行して「他全○ヶ所」。時間帯
//                         フィルターはいずれかの区間の終点時刻で判定
//                         する。最大増加が0分以下の便は表示対象外の
//                         ため先頭区間だけを保持する（容量節約）。
//                         この機能の追加前に蓄積された便は先頭区間
//                         しか無く、当日分は各停実績ブロブから同点
//                         区間を補う（repairRankingIncTies）。過去日の
//                         確定分は遡って補えないため1ヶ所表示のまま
//                         （便タップ詳細の強調は各停実績から再計算
//                         できるため過去日でも同点区間を強調する）
//   iv                    最大増加区間の保持方式の版（2=同点区間を
//                         全て保持）。版が無い旧蓄積分は当日分だけ
//                         ブロブから同点区間を補って2にする
//   nx, cd                運行中便の次に停車するバス停名と現在の
//                         遅れ分（直近観測の公式予測／実績 delay 由来。
//                         終了・消失・鮮度切れ時は null に戻す。
//                         アーカイブには保持しない）
//   fin, canc, termObs    終了／運休／終点到着の直接観測
//                         （運行中 = !fin && !canc。車両位置が残って
//                          いても終点到着を観測していれば終了）
//   eta                   最後に観測した終点到着予測（unix秒、消失推定用）
//   run                   運行中か（fin/canc から導出して保持）
//   p                     メタ未取得の間に記録した
//                         { "<seq>": [到着遅れ秒, 発車遅れ秒,
//                                      到着時刻, 発車時刻] }。
//                         毎回最新の観測値で上書きし、メタ取得後に
//                         補完して null に戻す
//   vs                    最後に観測した車両の current_stop_sequence
//                         （メタ未取得時の始発発車判定用）
//   ans                   実績異常区間の判定結果の配列
//                         [{fs,ts,f,t,n,tm,te,sp,src,inv}]（開始・終了
//                         seq、開始・終了停名、停留所数、区間実績の
//                         最初・最後の unix 秒、定刻所要秒、検知
//                         方式 src="stamp"（一括刻印の証拠）/"pos"
//                         （座標裏取り）。旧蓄積分は te/src 無し、
//                         av=4 の蓄積分は src="win"（時間窓）の場合が
//                         ある。無ければ []。
//                         detectRankingAnomalies 参照）。除外するのは
//                         異常区間の範囲内の実績だけ（区間の前後の
//                         実績は通常どおり数える。2026-12-14 変更）
//   rb                    通過時刻が巻き戻って計算から除外した seq の
//                         配列（detectRollbackSeqs 参照。無ければ []）
//   tb                    終点到着実績を無効化したか（異常区間が終点の
//                         直前停留所まで及んだ、または終点到着時刻が
//                         異常区間の実績時刻から約3分以内）
//   ep                    みなし早着（2026-12-19 ユーザー指示）:
//                         { "<seq>": 位置時刻unix秒 }。公式フィードの
//                         実績は遅れ0秒未満にならず定刻に張り付くため、
//                         都市間・空港リムジンの降車専用停で実績が
//                         定刻ちょうどでも、車両位置が定刻前に停留所
//                         より先にあったことが座標で示せる場合は、
//                         最初に「先」と判定できた位置時刻を通過時刻
//                         とみなす。位置時刻は実際の通過より後なので、
//                         早着を過小評価する安全側（現行の定刻扱いと
//                         真値の間）になる。補間はしない。過去日は
//                         座標軌跡が残っていないため遡及できない
//                         （確定アーカイブには ep と詳細フラグが残る）
//   lo, tsq, pv           終点到着の擬似実績用（2026-12-14 ユーザー指示）:
//                         lo=最後に観測した運行中の時刻（unix秒。
//                         新鮮な trip_update に便がいて、終点到着予測
//                         より前だった最後の観測のフィード生成時刻）、
//                         tsq=終点 seq、pv=終点直前停留所の代表遅れ
//                         {seq,name,min,sched,time}（最大増加の終点
//                         区間と、みなし終点が手前実績より早い場合の
//                         guard 用）。
//                         終点到着を検知できなかった便（消失推定で終了）
//                         は lo を終点到着とみなして最大遅れ・最大増加
//                         の候補にする。lo は実到着より早い側の値なので
//                         遅れが過大評価されることはない（安全側）。
//                         単調更新アキュムレータ（md/iM）には混ぜず、
//                         API 変換時に合成する（フィード再出現で消失
//                         推定が撤回されれば自動で外れる）。運休便・
//                         終点無効化（tb）便・鮮度切れフィード由来は
//                         対象外。lo はこの機能の追加前は保存されて
//                         いないため、過去日への遡及はできない
//   av                    異常区間除外ルールの版（13=末尾群遅刻印の位置証拠に「終点付近を通過して離れた」形を追加（2027-01-01、到着後に離れた車庫へ回送・休憩し再び終点へ回送して発車する運用では終点付近の位置記録が短時間だけになるため。detectLateTailStamp 参照）、12=末尾群遅刻印の位置証拠を手前停留所→終点軸＋終点300m以内へ緩和（2027-01-01 本番で牛深市民病院行きが検知できなかったため）、11=終点付近の
//                         末尾停留所群が遅れて刻印された形を、
//                         停数・終点実績の有無によらず位置証拠で
//                         除外する一般ルールへ統合（2027-01-01。
//                         detectLateTailStamp 参照）、
//                         10=終点直前だけが遅れて刻印された形の
//                         検知を追加（2026-12-31）、
//                         9=ゆめタウン（八代）・イオンモール宇城を
//                         ランキング集計候補から外す（2026-12-30）、
//                         8=通常日は異常区間だけを除外し、区間の
//                         最後の停留所は正常に戻った実績として
//                         数える。終点周りを除く。2026-12-26
//                         ユーザー訂正で通常日を従来仕様へ戻した。
//                         7=2026-12-23 の
//                         バスロケサーバー不調への特別処理
//                         （09:10までの一時無効化＋同日の一括刻印
//                         区間は区間末も除外）、6=一斉刻印の時刻
//                         までの実績を無効化する旧通常日仕様
//                         （2026-12-23〜25 蓄積分。当日分は av=8
//                         へ再判定して修復する）、2=区間のみ除外＋
//                         終点無効化、3=区間の最後の停留所は正常に
//                         戻った実績として数える。終点周りを除く、
//                         4=時間窓＋座標裏取り検知、5=一括刻印の
//                         証拠必須＋座標裏取り。検知は一括刻印の
//                         証拠がある場合に限る）。
//                         旧ルールで蓄積された便は、フィードに
//                         残っていれば初回再評価で作り直し、当日分は
//                         ブロブから再判定して誤って異常扱いになった
//                         便も回復する（repairRankingAnomalyWindow）
//   mv                    最大遅れ計算方式の版（2=発車原則・降車専用
//                         と終点は到着）。旧方式で蓄積された到着最大が
//                         新方式の候補外なら、フィードに残っている便は
//                         初回再評価で無効化して作り直す
//
// 実績の採用はスペース版（参照実装）と同方式: 水位で固定せず、毎回の
// 観測でフィード内の過去実績を全て再評価し、最大遅れ・最大増加だけを
// 単調に更新する（フィードが過去停の時刻を後から上方修正すれば追随
// する。下方修正には追随しない＝「観測できた範囲での最大」）。
// - 最大遅れの候補は原則として各停留所の発車実績のみ。例外として
//   降車専用停留所（pickup_type=1、メタの np）と終点では到着実績も
//   候補とする（終点は到着のみ。始発到着・終点発車は除外）。
//   降車専用停で到着・発車の両方がある場合は両方を候補とし、同点は
//   発車ラベルを残す
// - delay の無いイベントは数えない（定刻からの逆算はしない）
// - 始発発車は、車両位置が始発を過ぎたか表示分の終了で確定するまで
//   数えない（origin departed rule）
// - 最大増加は代表遅れ（原則発車、降車専用停留所と終点は到着）の
//   隣接 seq 差と、始発発車遅れ（定刻比）を候補として競わせ、同点
//   最大の区間を全て保持する（早い区間順。2026-12-16 ユーザー指示）。
//   隣接でない seq 同士は区間を作らない。同点区間が下方修正・
//   巻き戻り・異常区間除外・未来修正で無効になった場合は、その
//   区間だけを取り除き、残る同点区間があれば最大増加はそのまま
//   維持する（全て無くなればこの観測の候補から作り直す）
function emptyRanking(serviceDate) {
  return { serviceDate, startedAt: null, updatedAt: null, totalTrips: null,
    entries: {}, health: null, finalized: false, finalizedAt: null };
}
// フィード鮮度異常の日単位要約を更新する（欠測があった日の注記用）。
// health: { staleObservations, maxStaleFeeds, firstStaleAt, lastStaleAt }
function noteRankingHealth(state, feedHealth, nowUnix) {
  if (!feedHealth || !Array.isArray(feedHealth.stale) || !feedHealth.stale.length) return;
  if (!state.health) {
    state.health = { staleObservations: 0, maxStaleFeeds: 0,
      firstStaleAt: null, lastStaleAt: null };
  }
  state.health.staleObservations += 1;
  state.health.maxStaleFeeds = Math.max(state.health.maxStaleFeeds, feedHealth.stale.length);
  if (state.health.firstStaleAt === null) state.health.firstStaleAt = nowUnix;
  state.health.lastStaleAt = nowUnix;
}
// 確定アーカイブ用に作業用フィールドを落としたコピーを作る。
// メタ補完済みで実績を観測できた便だけを残す（API に出ない便は落とす）。
// 前提: アーカイブ前に collapsePendingRanking でメタ補完を済ませること。
function archiveRankingState(state, nowUnix) {
  const entries = {};
  // 異常区間除外後に残る実績が無く対象外となった便は、注記カウント
  // だけを日単位で残す（entry 自体はアーカイブに保持しない）
  let anomalyExcludedCount = state.anomalyExcludedCount || 0;
  for (const [id, e] of Object.entries(state.entries)) {
    normalizeRankingEntry(e);
    if (e.md === null && ((e.ans && e.ans.length) || e.an)) {
      anomalyExcludedCount += 1;
    }
    if (e.md === null || e.r === null) continue;
    entries[id] = {
      op: e.op, r: e.r, rr: e.rr, o: e.o, ot: e.ot, d: e.d, dt: e.dt,
      of: e.of ?? null, cat: e.cat ?? null,
      md: e.md, ms: e.ms, mn: e.mn, msc: e.msc, mk: e.mk,
      iF: e.iF, iT: e.iT, iM: e.iM, iO: !!e.iO, iOrd: e.iOrd,
      iSched: e.iSched ?? null, iST: e.iST ?? null, iAT: e.iAT ?? null,
      iSegs: Array.isArray(e.iSegs) ? e.iSegs : [], iv: e.iv ?? null,
      fin: true, canc: !!e.canc, termObs: !!e.termObs,
      veh: e.veh ?? null,
      ep: e.ep && Object.keys(e.ep).length ? { ...e.ep } : null,
      lo: e.lo ?? null, tsq: e.tsq ?? null, pv: e.pv || null,
      segMinSec: Number.isFinite(e.segMinSec) ? e.segMinSec : null,
      lp: Array.isArray(e.lp) ? [...e.lp] : null,
      fs: Array.isArray(e.fs) ? [...e.fs] : null,
      run: false, ans: e.ans || [], tb: !!e.tb, tbHow: e.tbHow || null,
      rb: e.rb || [],
      av: e.av ?? null,
      an: e.an || null, ab: e.ab ?? null, mv: e.mv ?? null,
    };
  }
  return {
    serviceDate: state.serviceDate,
    startedAt: state.startedAt ?? null,
    updatedAt: state.updatedAt ?? null,
    totalTrips: state.totalTrips ?? null,
    entries,
    health: state.health || null,
    anomalyExcludedCount,
    finalized: true,
    finalizedAt: nowUnix,
  };
}
function emptyRankingEntry(op) {
  return { op, r: null, rr: null, o: null, ot: null, d: null, dt: null,
    of: null, cat: null,
    md: null, ms: null, mn: null, msc: null, mk: null,
    iF: null, iT: null, iM: null, iO: false, iOrd: null, iSched: null,
    iST: null, iAT: null, iSegs: [], iv: 2,
    nx: null, cd: null,
    fin: false, canc: false, termObs: false, eta: null, veh: null,
    ep: null, lo: null, tsq: null, pv: null, segMinSec: null,
    lp: null, fs: null,
    run: false, p: null, vs: null, ans: [], tb: false, tbHow: null,
    rb: [],
    av: 14, mv: 2 };
}

// ---------- 最大増加区間（同点区間を全て保持） ----------
// 区間は [終点側 seq, 始発区間か(0/1), 始点名, 終点名, 定刻所要秒,
// 区間終点の代表定刻秒, 区間終点の代表実績秒] の配列で保持する。
// 始発区間は便に1つしか無いため、同一性は seq ではなく始発区間か
// どうかで判定する（旧形式では終点側 seq が null の場合がある）。
function incSegKey(seg) {
  return seg && seg[1] ? "origin" : String(seg ? seg[0] : null);
}
function sortIncSegs(segs) {
  const orderOf = (seg) => seg[1] ? -Infinity
    : (Number.isFinite(seg[0]) ? seg[0] : Infinity);
  return [...segs].sort((a, b) => orderOf(a) - orderOf(b));
}
// 先頭区間（最も早い区間）の値を旧形式フィールドへ反映する。
function syncIncPrimary(e) {
  e.iSegs = sortIncSegs(Array.isArray(e.iSegs) ? e.iSegs : []);
  const first = e.iSegs[0];
  if (first) {
    e.iOrd = first[0] ?? null;
    e.iO = !!first[1];
    e.iF = first[2] ?? null;
    e.iT = first[3] ?? null;
    e.iSched = first[4] ?? null;
    e.iST = first[5] ?? null;
    e.iAT = first[6] ?? null;
  } else if (e.iM === null || e.iM === undefined) {
    e.iF = null; e.iT = null; e.iO = false; e.iOrd = null;
    e.iSched = null; e.iST = null; e.iAT = null;
  }
  // iM があるのに区間が無い旧形式は、区間を特定できないため
  // 旧形式フィールドをそのまま残す（表示は先頭区間として扱う）
  return e.iSegs;
}
function resetRankingInc(e) {
  e.iM = null;
  e.iSegs = [];
  syncIncPrimary(e);
}
// iSegs を正規化する。iSegs が無い旧蓄積分は旧形式フィールドから
// 先頭区間だけを復元する（同点の他区間は当日分のみブロブから補う）。
function normalizeIncSegs(e) {
  const seen = new Set();
  const segs = [];
  for (const seg of Array.isArray(e.iSegs) ? e.iSegs : []) {
    if (!Array.isArray(seg)) continue;
    const norm = [seg[0] ?? null, seg[1] ? 1 : 0, seg[2] ?? null,
      seg[3] ?? null, seg[4] ?? null, seg[5] ?? null, seg[6] ?? null];
    const key = incSegKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    segs.push(norm);
  }
  e.iSegs = segs;
  if (!e.iSegs.length && e.iM !== null && e.iM !== undefined && e.iT) {
    e.iSegs = [[e.iOrd ?? null, e.iO ? 1 : 0, e.iF ?? null, e.iT,
      e.iSched ?? null, e.iST ?? null, e.iAT ?? null]];
  }
  return syncIncPrimary(e);
}
function incSegStartSeq(seg, originSeq) {
  if (seg[1]) return originSeq ?? null;
  return Number.isFinite(seg[0]) ? seg[0] - 1 : null;
}
function incSegEndSeq(seg, originSeq) {
  if (seg[1]) return Number.isFinite(seg[0]) ? seg[0] : (originSeq ?? null);
  return seg[0] ?? null;
}
// 無効になった同点区間だけを取り除く。全て無くなれば最大増加自体を
// 無効化し、呼び出し側の再評価で作り直せるようにする。
function pruneIncSegments(e, shouldRemove) {
  normalizeIncSegs(e);
  if (e.iM === null || e.iM === undefined || !e.iSegs.length) return false;
  const kept = e.iSegs.filter((seg) => !shouldRemove(seg));
  if (kept.length === e.iSegs.length) return false;
  if (!kept.length) {
    resetRankingInc(e);
  } else {
    e.iSegs = kept;
    syncIncPrimary(e);
  }
  return true;
}
// 最大増加候補を単調更新へ取り込む。候補が現在の最大を上回れば
// 同点区間を置き換え、同点なら区間を合流させる（フィードから
// 一時的に消えた区間も保持する）。保持中の区間が下方修正されて
// いた場合はその区間だけを取り除く。最大増加が0分以下の便は
// 表示・フィルター対象外のため先頭区間だけを保持する。
// candidates: [{inc, from, to, origin, order, schedSec, schedTime,
//               actualTime}]
function mergeIncCandidates(e, candidates) {
  if (!candidates || !candidates.length) return false;
  normalizeIncSegs(e);
  const candKey = (c) => c.origin ? "origin" : String(c.order);
  const candMax = Math.max(...candidates.map((c) => c.inc));
  if (e.iM !== null && e.iM !== undefined) {
    const byKey = new Map(candidates.map((c) => [candKey(c), c]));
    pruneIncSegments(e, (seg) => {
      const cand = byKey.get(incSegKey(seg));
      return !!cand && cand.inc < e.iM;
    });
  }
  const toSeg = (c) => [c.order ?? null, c.origin ? 1 : 0,
    c.from ?? null, c.to ?? null, c.schedSec ?? null,
    c.schedTime ?? null, c.actualTime ?? null];
  if (e.iM === null || e.iM === undefined || candMax > e.iM) {
    const ties = candidates.filter((c) => c.inc === candMax);
    e.iM = candMax;
    e.iSegs = (candMax > 0 ? ties : ties.slice(0, 1)).map(toSeg);
    syncIncPrimary(e);
    return true;
  }
  if (candMax === e.iM && candMax > 0) {
    const byKey = new Map(e.iSegs.map((seg) => [incSegKey(seg), seg]));
    for (const cand of candidates.filter((c) => c.inc === candMax)) {
      const existing = byKey.get(candKey(cand));
      if (existing) {
        if (Number.isFinite(cand.order)) existing[0] = cand.order;
        if (cand.from !== null && cand.from !== undefined) existing[2] = cand.from;
        if (cand.to !== null && cand.to !== undefined) existing[3] = cand.to;
        if (cand.schedSec !== null && cand.schedSec !== undefined) {
          existing[4] = cand.schedSec;
        }
        if (cand.schedTime !== null && cand.schedTime !== undefined) {
          existing[5] = cand.schedTime;
        }
        if (cand.actualTime !== null && cand.actualTime !== undefined) {
          existing[6] = cand.actualTime;
        }
      } else {
        const seg = toSeg(cand);
        e.iSegs.push(seg);
        byKey.set(candKey(cand), seg);
      }
    }
    syncIncPrimary(e);
    return true;
  }
  if (candMax === e.iM && e.iSegs.length) {
    // 0分以下は先頭区間だけ保持。同じ区間の再評価で欠けた
    // 定刻所要秒・区間時刻だけを補完する
    const cand = candidates.find((c) =>
      c.inc === candMax && candKey(c) === incSegKey(e.iSegs[0]));
    if (cand) {
      const seg = e.iSegs[0];
      if (seg[4] === null || seg[4] === undefined) seg[4] = cand.schedSec ?? null;
      if (seg[5] === null || seg[5] === undefined) seg[5] = cand.schedTime ?? null;
      if (seg[6] === null || seg[6] === undefined) seg[6] = cand.actualTime ?? null;
      syncIncPrimary(e);
      return true;
    }
  }
  return false;
}

// 旧形式（水位 ws/wk・始発遅れ od・直近代表 lr/pr）で蓄積済みの
// entry を新形式へ寄せる。蓄積済みの最大値自体は書き換えられない
// （反映した運行日から再評価で一致し始める）が、始発遅れの別行併記は
// 最大増加の候補として競わせ直す。
function normalizeRankingEntry(e) {
  if (e.fin === undefined) {
    e.fin = !e.run;
    e.canc = false;
    e.termObs = false;
    e.eta = null;
  }
  if (e.iO === undefined) {
    e.iO = false;
    e.iOrd = null;
    if (e.od !== null && e.od !== undefined &&
        (e.iM === null || e.iM === undefined || e.od >= e.iM)) {
      // 始発区間は最も早い区間なので同点でも始発側が先頭になる
      e.iM = e.od; e.iF = null; e.iT = e.o; e.iO = true; e.iSched = null;
      e.iST = null; e.iAT = null;
      e.iSegs = [[null, 1, null, e.o, null, null, null]];
    }
  }
  if (e.iSched === undefined) e.iSched = null;
  if (e.iST === undefined) e.iST = null;
  if (e.iAT === undefined) e.iAT = null;
  if (e.nx === undefined) e.nx = null;
  if (e.cd === undefined) e.cd = null;
  if (e.rr === undefined) e.rr = null;
  if (e.of === undefined) e.of = null; // 営業所名。旧蓄積分には無い
  if (e.cat === undefined) e.cat = null; // 便の区分。旧蓄積分には無い
  if (e.vs === undefined) e.vs = null;
  if (e.ans === undefined) e.ans = [];
  if (e.tb === undefined) e.tb = false;
  if (e.tbHow === undefined) e.tbHow = null;
  if (!Array.isArray(e.rb)) e.rb = []; // 巻き戻り除外 seq（旧蓄積分には無い）
  if (e.veh === undefined) e.veh = null; // 車両番号。旧蓄積分には無い
  // みなし早着 {seq: 位置時刻}。旧蓄積分には無い。空・不正は null
  if (!e.ep || typeof e.ep !== "object" || Array.isArray(e.ep)) {
    e.ep = null;
  } else {
    const ep = {};
    for (const [seq, t] of Object.entries(e.ep)) {
      if (/^\d+$/.test(seq) && Number.isFinite(t)) ep[seq] = t;
    }
    e.ep = Object.keys(ep).length ? ep : null;
  }
  if (e.lo === undefined) e.lo = null; // 擬似終点用。旧蓄積分には無い
  if (e.tsq === undefined) e.tsq = null;
  if (e.pv === undefined) e.pv = null;
  // その日の同区間（ひとつ前→終点、他路線含む）で実際に観測された
  // 所要時間の最小値（秒。みなし終点到着の下限用）。旧蓄積分・
  // 過去確定分には無い（遡及しない）
  if (!Number.isFinite(e.segMinSec) || e.segMinSec <= 0) {
    e.segMinSec = null;
  }
  // lp / fs は旧距離補正用（2026-12-24 より前の運行日の
  // 読み出し専用。新規には記録しない）
  if (!Array.isArray(e.lp) || e.lp.length < 3 ||
      !e.lp.slice(0, 3).every(Number.isFinite)) e.lp = null;
  if (!Array.isArray(e.fs) || e.fs.length < 6 ||
      !e.fs.slice(0, 6).every(Number.isFinite)) e.fs = null;
  // av が無いのは旧ルール（an/ab）で蓄積された entry。an/ab は
  // フィードに残っている便の初回再評価で新ルールへ移行するまで残す
  if (e.an === undefined) e.an = null;
  if (e.ab === undefined) e.ab = null;
  if (e.mv === undefined) e.mv = null; // 旧方式（到着・発車両方）で蓄積済み
  if (e.iv === undefined) e.iv = null; // 同点区間保持の版。旧蓄積分には無い
  delete e.od; delete e.lr; delete e.pr; delete e.ws; delete e.wk;
  normalizeIncSegs(e);
  e.run = !e.fin && !e.canc;
  return e;
}

// 系統表示名の愛称変換（前処理 ranking_route_label と同判定）。
// 愛称変換前のメタで蓄積された entry（r="産交"・rr=null 等）や
// アーカイブ済みデータでも、API 変換時に表示名を直すための保険。
// 生コードが無い旧 entry は r 自体を生コードとして扱う。
function rankingDisplayRoute(route, raw, origin, dest) {
  const code = String(raw ?? route ?? "").trim();
  const text = `${route || ""} ${origin || ""} ${dest || ""}`;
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
  if (String(route || "").includes("別府") || String(route || "").includes("由布院")) {
    return "九州横断バス";
  }
  if ((code === "特急" || String(route || "").includes("特急")) && text.includes("大分")) {
    return "やまびこ号";
  }
  return route || code;
}

// 最大増加区間の定刻所要秒をメタから引く。定刻所要時間の併記を
// 入れる前に蓄積された entry は iSched が null のまま残る（最大増加は
// 単調更新で、同点の再評価では上書きされず、終了済み便は再評価自体
// されない）ため、区間（iOrd の前後停留所、無ければ停留所名の隣接
// ペア）から代表時刻同士の差（原則発車、降車専用停留所と終点は
// 到着）を補完する。候補が一意に決まらない場合は推測せず null。
function rankingIncSchedSecFromMeta(meta, mt, e) {
  const info = rankingIncInfoFromMeta(meta, mt, e);
  return info ? info.dur : null;
}
// 最大増加区間の定刻所要秒と区間終点の代表定刻秒をメタから引く。
// 始発区間は所要時間なし（null）だが、終点＝始発地の発車定刻は
// mt.ot で引けるため、ここでは通常区間のみを対象とする。
function rankingIncInfoFromMeta(meta, mt, e) {
  if (!mt || !mt.s || !mt.s.length || !Array.isArray(meta.names)) return null;
  if (e.iO || !e.iF || !e.iT) return null; // 始発区間は所要時間なし
  const terminusSeq = mt.s[mt.s.length - 1][0];
  const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
  const repSched = (st) =>
    (st[0] === terminusSeq || noPickup.has(st[0])) ? st[2] : st[3];
  const nameOf = (st) => meta.names[st[1]] ?? "";
  const pairs = [];
  if (Number.isFinite(e.iOrd)) {
    const a = metaStopOf(mt, e.iOrd - 1);
    const b = metaStopOf(mt, e.iOrd);
    if (a && b && nameOf(a) === e.iF && nameOf(b) === e.iT) pairs.push([a, b]);
  }
  if (!pairs.length) {
    for (let i = 1; i < mt.s.length; i++) {
      const a = mt.s[i - 1], b = mt.s[i];
      if (b[0] !== a[0] + 1) continue;
      if (nameOf(a) === e.iF && nameOf(b) === e.iT) pairs.push([a, b]);
    }
  }
  const infos = new Map();
  for (const [a, b] of pairs) {
    const sec = repSched(b) - repSched(a);
    if (sec >= 0) infos.set(sec + "|" + repSched(b),
      { dur: sec, schedTime: repSched(b) });
  }
  return infos.size === 1 ? [...infos.values()][0] : null;
}

// 蓄積済み entry の表示用フィールドを現在のメタで上書きする。
// フィードから消えた終了済み便は processRankingEvents が呼ばれない
// ため、ここで直さないと古いメタ由来の表示名（愛称変換前の
// 「産交」等）が残り続ける。最大増加区間の定刻所要秒（iSched）が
// 無い旧蓄積分も、運行中・終了済みを問わずここで補完する。
// 更新した便数を返す。
function refreshRankingDisplayFields(state, meta) {
  if (!meta || meta.serviceDate !== state.serviceDate || !meta.trips) return 0;
  let refreshed = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    const mt = meta.trips[id];
    if (!mt) continue;
    normalizeRankingEntry(e);
    let changed = false;
    const rr = mt.rr !== undefined ? mt.rr : null;
    const of = mt.of !== undefined ? mt.of : null;
    const cat = mt.cat !== undefined ? mt.cat : null;
    if (e.r !== mt.r || e.rr !== rr || e.o !== mt.o || e.ot !== mt.ot ||
        e.d !== mt.d || e.dt !== mt.dt || e.of !== of || e.cat !== cat) {
      e.r = mt.r; e.rr = rr; e.o = mt.o; e.ot = mt.ot; e.d = mt.d; e.dt = mt.dt;
      e.of = of; e.cat = cat;
      changed = true;
    }
    if (e.iM !== null && e.iM !== undefined && e.iM > 0) {
      // 同点区間ごとに定刻所要秒・区間終点時刻を補完する
      for (const seg of normalizeIncSegs(e)) {
        if (seg[1]) {
          // 始発区間: 定刻は始発発車定刻、実績は表示分（定刻表示分＋
          // 最大増加分。同点区間は全て同じ増加分）で分単位まで
          // 正確に補完できる
          if (seg[3] !== mt.o) { seg[3] = mt.o; changed = true; }
          if ((seg[5] === null || seg[5] === undefined) &&
              Number.isFinite(mt.ot)) { seg[5] = mt.ot; changed = true; }
          if ((seg[6] === null || seg[6] === undefined) &&
              Number.isFinite(mt.ot)) {
            seg[6] = (Math.floor(mt.ot / 60) + e.iM) * 60;
            changed = true;
          }
        } else if ((seg[4] === null || seg[4] === undefined) ||
            (seg[5] === null || seg[5] === undefined)) {
          const info = rankingIncInfoFromMeta(meta, mt,
            { iO: false, iF: seg[2], iT: seg[3], iOrd: seg[0] });
          if (info) {
            if (seg[4] === null || seg[4] === undefined) {
              seg[4] = info.dur; changed = true;
            }
            if (seg[5] === null || seg[5] === undefined) {
              seg[5] = info.schedTime; changed = true;
            }
          }
        }
      }
      syncIncPrimary(e);
    }
    if (changed) refreshed++;
  }
  return refreshed;
}

// 遅れ（分）は表示時刻同士の差。メタ（定刻）が無い場合は
// floor(遅れ秒/60) を仮値とする（メタ取得後の補完で再計算される）。
function delayMinutes(schedSec, delaySec) {
  if (schedSec === null || schedSec === undefined) return Math.floor(delaySec / 60);
  return Math.floor((schedSec + delaySec) / 60) - Math.floor(schedSec / 60);
}

// みなし終点到着の妥当性（2026-12-19 ユーザー指摘）。途中で
// フィードから消えた便（例: 阿蘇駅前16:00発→高千穂18:08着が
// 16:26に消失）にも、確定日というだけで最後の観測時刻が終点
// 到着とみなされ「102分早い」のような極端な早着になっていた。
// 最後の観測が終点定刻より15分以上早い場合は、到着ではなく
// 途中消失とみなしてみなし終点到着を適用しない（観測済み実績
// のみで計算する）。根拠: 2026-12-14確定分のみなし終点1,936便
// では早着幅の中央値約1.5分・99%点約7.2分で、15分以上早いのは
// 11便（0.6%）だけだった（阿蘇〜高千穂等、途中消失が疑われる
// 便が中心）。遅い側には上限を置かない（遅延便が終点手前で
// 消えた場合も、最後の観測は実到着より早い側で安全側のため）。
// 読み出し時（API変換・詳細生成・アーカイブ詳細読み出し）に
// 判定するため、確定アーカイブ済みの過去日にもそのまま効く。
const PSEUDO_TERMINUS_MAX_EARLY_SEC = 15 * 60;
function pseudoTerminusPlausible(pseudoSec, destSchedSec) {
  return Number.isFinite(pseudoSec) && Number.isFinite(destSchedSec) &&
    pseudoSec >= destSchedSec - PSEUDO_TERMINUS_MAX_EARLY_SEC;
}

// みなし終点到着の条件変更（2026-12-19 ユーザー決定）:
// - 終点のひとつ前を通過した記録（pv）が無ければ、みなし終点
//   到着を適用しない（データ欠測扱い。観測済み実績のみで最大
//   遅れ・最大増加を計算し、終点行は未観測表示）。2026-12-14
//   確定分ではみなし終点1,936便中319便が欠測扱いになるが、
//   15分以上早い極端な早着11便は全てこの319便に含まれ、
//   ひとつ前の記録がある1,617便では最大でも12.0分早いまで。
//   読み出し時判定のため過去日にも適用する
// - 距離補正は廃止（2026-12-24 ユーザー指示）。みなし到着 =
//   max(最後の観測 lo, ひとつ前実績 + 同区間観測最小所要時間)。
//   同区間観測値が無い場合は最後の観測のみ
// - 同区間観測所要時間の下限（2026-12-24 ユーザー指示）:
//   バス停間の距離が長い最終区間では、最後の観測だけでは
//   ひとつ前からの所要時間が実際より短くなりすぎる場合がある。
//   その日の同区間（ひとつ前→終点、他路線含む。終点でない便の
//   途中区間も含む）で実際に観測された所要時間と比較し、みなし
//   値の所要時間がそれより短い場合は観測所要時間を採用する。
//   代表値は観測値の最小値とする。中央値等を採用すると、その日
//   速く走れた便の実到着より遅い値になり遅れを過大評価し得る
//   ためで、最小値が観測に基づく最も安全側の下限になる
//   （それでも当該便がその日最速だった場合は実到着を超え得る）。
//   観測値は当日ブロブから集計し（buildSegmentTravelMin）、
//   entry の segMinSec に保持してアーカイブにも残すため、
//   確定後も同じ値になる。segMinSec が無い過去確定分には
//   遡及しない
// - 15分条件は下限適用後の値で判定する
// - 過去確定分（2026-12-24 より前の運行日）は遡及しないため、
//   旧距離補正（最後の位置記録の時刻 + 終点までの直線距離 /
//   係数速度30・50km/h）の読み出しだけを残す。当日以降の計算と
//   新規記録（lp / fs）からは距離補正を削除した
// entry の lp / fs は旧距離補正用（2026-12-24 より前の運行日の
// 読み出し専用。新規には記録しない）
// segMinOverride は当日集計マップから引いた値（undefined なら
// entry の segMinSec を使う。マップに区間が無い場合は null を
// 渡し、古い保持値で下限を掛けない）
function pseudoTerminusSec(e, dayStart, fsOverride = null,
    segMinOverride = undefined) {
  if (!e || !Number.isFinite(e.lo) || !Number.isFinite(e.dt) ||
      !Number.isFinite(e.tsq) || dayStart === null ||
      dayStart === undefined) return null;
  // ひとつ前を通過した記録が必須（データ欠測扱い）
  if (!e.pv || e.pv.seq !== e.tsq - 1) return null;
  let pseudoSec = e.lo - dayStart;
  const fs = fsOverride || e.fs;
  const lp = e.lp;
  // 旧距離補正は過去確定分（2026-12-24 より前）だけに残す
  if (dayStart < dayStartUnix("2026-12-24") && Array.isArray(fs) && fs.length >= 6 && Array.isArray(lp) &&
      lp.length >= 3 && fs.every(Number.isFinite) &&
      lp.every(Number.isFinite) &&
      lp[0] >= dayStart - 3600 && lp[0] <= dayStart + 28 * 3600 &&
      lp[0] <= e.lo + 120 && lp[0] >= e.lo - 1800) {
    const [segDistM, segSchedSec, prevLat, prevLon, termLat, termLon] = fs;
    // ひとつ前を原点とする局所平面（m）で射影し、終点を通り
    // 過ぎていないか・大きく外れていないかを確認する
    const lat0 = prevLat / 100000 * Math.PI / 180;
    const toXY = (lat, lon) => [
      (lon - prevLon) / 100000 * 111320 * Math.cos(lat0),
      (lat - prevLat) / 100000 * 110540,
    ];
    const [vx, vy] = toXY(lp[1], lp[2]);
    const [wx, wy] = toXY(termLat, termLon);
    const segLen = Math.hypot(wx, wy);
    const distToTermM = haversineM(lp[1], lp[2], termLat, termLon);
    if (segLen > 0 && segDistM > 0) {
      const projection = (vx * wx + vy * wy) / segLen;
      // segDistM は丸め済みのため距離比較には50mの許容を持たせる
      if (projection >= 0 && projection < segLen &&
          distToTermM <= segDistM + 50) {
        const speedKmh = (segDistM >= 1000 || segSchedSec >= 300)
          ? 30 : 50;
        const corrected = Math.floor(lp[0] - dayStart +
          distToTermM / (speedKmh * 1000 / 3600));
        if (corrected > pseudoSec) pseudoSec = corrected;
      }
    }
  }
  // 同区間観測所要時間の下限（2026-12-24 ユーザー指示）。
  // ひとつ前実績からの所要時間が、その日の同区間観測最小値より
  // 短い場合は観測最小値を採用する
  const segMinSec = segMinOverride !== undefined
    ? segMinOverride : e.segMinSec;
  if (Number.isFinite(segMinSec) && segMinSec > 0 &&
      e.pv && Number.isFinite(e.pv.time)) {
    const floorSec = e.pv.time - dayStart + segMinSec;
    if (floorSec > pseudoSec) pseudoSec = floorSec;
  }
  // 15分条件は下限適用後の値で判定する
  if (!pseudoTerminusPlausible(pseudoSec, e.dt)) return null;
  return pseudoSec;
}
// 同区間のキー（停留所名の順序対。他路線・他事業者でも同名区間は
// 同じ区間として扱う。区間フィルターの名前単位の扱いと同基準）
function segmentTravelKey(fromName, toName) {
  return `${fromName}\u0001${toName}`;
}
// その日の同区間観測所要時間の最小値を、当日メタ＋各停実績
// ブロブから集計する（キー: segmentTravelKey、値: 最小所要秒）。
// 代表実績は最大遅れと同基準（原則発車、降車専用・終点は到着）。
// 異常区間（区間末は通常日は集計対象）・巻き戻り・みなし早着・無効化した
// 終点の実績は観測値として使わない。所要時間が定刻所要より
// 1時間以上長い観測は刻印汚染の疑いとして除く（最小値を取る
// ため、短い側の汚染は下限を弱めるだけで過大評価にはならない）。
// 読み込み済みメタ・ブロブのメモリ内処理のみで、追加の行読みは
// 無い（rows_read 影響なし）
function buildSegmentTravelMin(meta, blob, entries, dayStart) {
  const map = new Map();
  if (!meta || !Array.isArray(meta.names) || !meta.trips ||
      !blob || !blob.trips || !Number.isFinite(dayStart)) return map;
  for (const [id, mt] of Object.entries(meta.trips)) {
    let bt = blob.trips[id];
    if (!bt || !mt || !Array.isArray(mt.s) || mt.s.length < 2) continue;
    const entry = entries ? entries[id] : null;
    // 予測時刻が実績として残った旧蓄積分は下限集計へ入れない
    if (!rankingIncidentFor(meta.serviceDate)) {
      bt = { ...bt,
        actuals: { ...(bt.actuals || {}) },
        arrivals: { ...(bt.arrivals || {}) },
        pendActuals: { ...(bt.pendActuals || {}) },
        pendArrivals: { ...(bt.pendArrivals || {}) } };
      gateBlobTripActuals(bt, {
        originSeq: mt.s[0][0],
        finished: !!((entry && entry.fin) || bt.terminus),
      });
    }
    const ansRanges = entry && Array.isArray(entry.ans) ? entry.ans : [];
    const rollbackSeqs = new Set(
      entry && Array.isArray(entry.rb) ? entry.rb : []);
    const terminusSeq = mt.s[mt.s.length - 1][0];
    const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
    const reps = mt.s.map((st) => {
      const seq = st[0];
      const kind = (seq === terminusSeq || noPickup.has(seq))
        ? "arr" : "dep";
      const sched = kind === "arr" ? st[2] : st[3];
      const src = kind === "arr" ? bt.arrivals : bt.actuals;
      const t = src ? src[String(seq)] : undefined;
      const usable = Number.isFinite(t) &&
        t >= dayStart - 3600 && t <= dayStart + 28 * 3600 &&
        !anomalyStampExcludes(seq, t, ansRanges) &&
        !inAnomalyExclusion(seq, ansRanges, terminusSeq, t) &&
        !rollbackSeqs.has(seq) &&
        !rankingExcludedStop(meta.names[st[1]] ?? "") &&
        !(entry && entry.ep &&
          Number.isFinite(entry.ep[String(seq)])) &&
        !(seq === terminusSeq && entry && entry.tb);
      return { seq, name: meta.names[st[1]] ?? "", sched,
        actual: usable ? t : null };
    });
    for (let i = 1; i < reps.length; i++) {
      const a = reps[i - 1], b = reps[i];
      if (a.actual === null || b.actual === null ||
          !a.name || !b.name || a.name === b.name) continue;
      const travelSec = b.actual - a.actual;
      const schedTravelSec = b.sched - a.sched;
      if (!(travelSec > 0) || !(schedTravelSec >= 0) ||
          travelSec > schedTravelSec + 3600) continue;
      const key = segmentTravelKey(a.name, b.name);
      const prev = map.get(key);
      if (prev === undefined || travelSec < prev) {
        map.set(key, travelSec);
      }
    }
  }
  return map;
}
// 当日集計マップから各 entry の segMinSec（ひとつ前→終点の
// 同区間観測最小所要秒）を更新する。アーカイブ前に呼ぶことで
// 確定後も同じ下限が効く。メタ・ブロブが当日分でない場合は
// 保持値を消さない
function repairRankingSegmentTravel(state, meta, blob, nowUnix) {
  if (!state || !state.entries || !meta || !blob ||
      meta.serviceDate !== state.serviceDate ||
      blob.serviceDate !== state.serviceDate) return 0;
  const dayStart = dayStartUnix(state.serviceDate);
  const map = buildSegmentTravelMin(meta, blob, state.entries, dayStart);
  let changed = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    if (!e) continue;
    const mt = meta.trips ? meta.trips[id] : null;
    let segMinSec = null;
    if (mt && Array.isArray(mt.s) && mt.s.length >= 2 &&
        Array.isArray(meta.names)) {
      const prevSt = mt.s[mt.s.length - 2];
      const termSt = mt.s[mt.s.length - 1];
      const fromName = meta.names[prevSt[1]];
      const toName = meta.names[termSt[1]];
      if (fromName && toName) {
        segMinSec = map.get(segmentTravelKey(fromName, toName)) ?? null;
      }
    } else if (e.pv && e.pv.name && e.d) {
      segMinSec = map.get(segmentTravelKey(e.pv.name, e.d)) ?? null;
    }
    if ((e.segMinSec ?? null) !== segMinSec) {
      e.segMinSec = segMinSec;
      changed += 1;
    }
  }
  return changed;
}
// メタから最終区間情報 fs を作る（旧距離補正の過去日読み出し
// 専用）。座標が引けない場合は null
function finalSegmentInfo(meta, mt, terminusSeq, noPickup) {
  if (!meta || !Array.isArray(meta.pts) || !mt) return null;
  const prevSt = metaStopOf(mt, terminusSeq - 1);
  const termSt = metaStopOf(mt, terminusSeq);
  if (!prevSt || !termSt) return null;
  const prevPt = (Number.isInteger(prevSt[4]) && prevSt[4] >= 0)
    ? meta.pts[prevSt[4]] : null;
  const termPt = (Number.isInteger(termSt[4]) && termSt[4] >= 0)
    ? meta.pts[termSt[4]] : null;
  if (!prevPt || !termPt) return null;
  const prevSched = noPickup && noPickup.has(terminusSeq - 1)
    ? prevSt[2] : prevSt[3];
  const segSchedSec = termSt[2] - prevSched;
  if (!Number.isFinite(segSchedSec)) return null;
  return [Math.round(haversineM(prevPt[0], prevPt[1], termPt[0], termPt[1])),
    segSchedSec, prevPt[0], prevPt[1], termPt[0], termPt[1]];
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
  } else if (min === e.md && seq === e.ms && kind === "dep" && e.mk === "arr") {
    // 同点は発車ラベル（旧形式で到着ラベルが残った分もここで寄せる）
    e.mk = "dep"; e.msc = schedSec; e.mn = stopName;
  }
  return min;
}

// 実績異常区間の検出（主判定は「一括刻印の証拠」、2026-12-17 修正）:
// 実績異常区間は、欠測によりバス停通過が実際と異なる時刻で刻印
// されてしまう問題への対策であり、実際の通過時刻が刻印されている
// 実績を異常扱いにしてはいけない（ユーザー指示）。そのため、単に
// 「短時間に集中している」だけでは検知せず、欠測復旧時の一括刻印
// の証拠がある場合に限る。
// 経緯: 当初は「連続3停以上が同一表示分＋定刻スパン表示分3分以上」
// だったが、表示分の境界でランが割れるとすり抜けた（2026-12-17
// 牛深市民病院08:00発・本渡バスセンター行きで、天草中央総合病院前
// 09:58:52・太田町09:58:52・本渡バスセンター09:59:36、定刻スパン
// 3分の3停が44秒に圧縮されていたのに同一表示分は2停だけだった）。
// 次に「60秒以内の時間窓」へ一般化したが、定刻1分間隔の停留所を
// 20秒間隔で実際に通過したような正常な実績まで拾い、2026-12-14
// 実データで異常区間ありが大きく増えたため、証拠必須へ修正した。
// 旧「同一表示分」条件も、停留所間隔が短く定刻に余裕がある区間を
// 実際に速く通過した場合（例: グランド北入口→グランド前187mを
// 23秒、→熊本テルサ前208mを22秒）を拾っていたため、そのままでは
// 使わない。
// 刻印の証拠は隣接する2停留所の代表実績（発車、終点は到着）の組で
// 判定する。いずれも実際の通過では説明できない形に限る。
// - 秒まで同一時刻で、定刻間隔が60秒以上（停留所座標が分かる場合は
//   直線距離50m以上。同一地点のポール違い等を除く）。2026-12-14
//   実データでは該当404組の停留所間距離は最小91m・中央値408mで、
//   同一秒の通過は物理的にあり得ない
// - 1〜2秒差で、定刻間隔60秒以上、停留所間直線距離200m以上
//   （直線距離で360km/h以上。座標が無い場合は1秒差まで）
// - 停留所間直線距離200m以上で、直線距離から求めた速度が
//   120km/h超（実際の走行距離は直線より長いため、実速度はこれより
//   さらに速くなる。2026-12-14実データの隣接組の直線速度は中央値
//   約20km/h、99%点約61km/hで、120km/h超は刻印様の圧縮に限られる）
// 証拠のある組を核に、その実績時刻から60秒以内にある前後の連続
// 停留所まで区間を広げる（刻印ラン全体と、正常に戻った直後の
// 停留所を区間の最後として含めるため。広げた先でさらに連鎖は
// させない）。区間が3停以上で定刻表示分スパン3分以上の場合だけ
// 異常区間とする。例外として始発＋次停留所の2停だけの刻印も
// 異常区間とする（2026-12-19 追加。始発発車が検知できず、次停留所
// の通過時刻が始発にも刻印される便が多く、例: ひのくに号 熊本駅前
// 07:19発で熊本駅前・桜町バスターミナルとも07:30:55。証拠の組
// 自体が物理的にあり得ない形に限るため、定刻スパン条件は付けない。
// 通常日は始発だけを除外し、次停留所は区間の最後として数える）。
// 終点直前＋終点の2停だけの刻印も同じく異常区間とする
// （2026-12-30 追加。例: 産交L2 八代産交07:40発→八代産交
// 08:45着は、八代小学校入口定刻08:38発・実績08:39の1分遅れ
// まで正常だったのに、ゆめタウン（八代）定刻08:42発と終点
// 八代産交定刻08:45着が09:13:32／09:13:35に刻印され、最大
// 遅れ31分になっていた。定刻3分・直線約420mの最終区間を
// 3秒で通過した形で一括刻印の証拠はあるのに、2停のため
// 3停以上条件で漏れていた。終点周りの区間として2停とも
// 除外し、終点到着実績も無効化する。みなし終点到着でも
// 復活させない）。
// 除外範囲は通常日は異常区間そのものだけとし、区間の最後の
// 停留所は正常に戻った実績として数える（2026-12-16 の扱い。
// 2026-12-23 に通常日へ広げた「一斉刻印の時刻までの実績を
// 無効化する」扱いは、同日のバスロケサーバー不調への特別処理
// として 2026-12-23 分だけに限り、2026-12-26 ユーザー訂正で
// 通常日は従来仕様へ戻した。同日は一時無効化の仕組み
// （incidentExcludedSeqs）で一括刻印区間の区間末も含めて除外する）。
// 終点周り（区間が終点の直前停留所または終点まで及ぶ場合）は
// 区間の最後まで除外し、終点到着実績の無効化も維持する。
// 最大増加区間は異常区間を
// またぐ区間は判定しない（隣接 seq の代表遅れ差で作るため、除外された
// 停留所を挟む区間は自動的に作られない）。始発発車時点の増加は、
// 始発が異常区間より前（区間内ではない）なら候補にする。
// （2026-12-14 変更。従来は「異常区間とそれ以前」を除外していたが、
// 2026-12-13 下田温泉17:10発・本渡バスセンター行きで迫公民館前〜
// 太田町の21停が全部18:17通過として記録され、位置情報の途切れ前に
// 観測できていた手前区間の実績まで捨てられていた。加えて復旧が
// 終点到着後で終点実績18:19（25分遅れ）まで刻印に汚染されていた
// ため、終点到着実績の無効化条件を追加した。processRankingEvents
// 参照。）
// 複数の異常区間が検知された場合はそれぞれの範囲を除外する。判定は
// 観測のたびに再評価する。記録した区間は、現在の実績で再判定でき
// ない停留所（フィードから落ちた手前停留所）については当日内に
// 後退しないが、区間の全停留所の現在の実績が取れていて現在の検知
// で再現しない区間は取り消して回復する（2026-12-23 修正。予測
// 時刻が過ぎた時点で実績として数えた停留所にラベルが付き、
// フィードが実際の通過時刻へ修正しても残る形への対応。実際の
// 通過時刻を異常扱いしない原則を優先する）。
// 証拠の組に届かない境界ケース（2停同一分＋終点近接など）は、車両
// 座標による裏取りで追加検知する（detectCoordinateAnomalies 参照。
// 座標が矛盾を示す場合だけ拾う片方向で、誤検知抑制には使わない）。
// reps: seq昇順 [{seq, time(unix秒), sched(運行日開始からの秒), name,
// pt([緯度*100000, 経度*100000]、無ければ null)}]
// 異常区間の配列 [{fs, ts, f, t, n, tm, te, sp, src}]（fs/ts は
// 開始・終了 seq、tm/te は区間実績の最初・最後の unix 秒、sp は
// 定刻所要秒、src は "stamp"（一括刻印の証拠）/ "pos"（座標裏取り））
// を返す。
// 実績時刻が通過実態と合わないため、遅延ランキングの集計候補
// （最大遅れ・最大増加・区間指標・みなし終点のひとつ前通過記録）
// から外す停留所（2026-12-30 ユーザー情報）。表示文言には出さず、
// 異常区間の検知材料としては使う（終点直前＋終点の刻印判定に
// 必要なため）。過去日の確定分には遡及しない。
const RANKING_EXCLUDED_STOP_NAMES = new Set([
  "ゆめタウン（八代）", "イオンモール宇城",
]);
function rankingExcludedStop(name) {
  return RANKING_EXCLUDED_STOP_NAMES.has(name);
}
function stampEvidencePair(a, b) {
  const gap = b.time - a.time;
  const schedGap = b.sched - a.sched;
  const dist = (a.pt && b.pt)
    ? haversineM(a.pt[0], a.pt[1], b.pt[0], b.pt[1]) : null;
  if (gap === 0 && schedGap >= 60 && (dist === null || dist >= 50)) {
    return true;
  }
  if (gap > 0 && gap <= 2 && schedGap >= 60 &&
      (dist !== null ? dist >= 200 : gap <= 1)) {
    return true;
  }
  if (gap > 0 && dist !== null && dist >= 200 &&
      dist / gap * 3.6 > 120) {
    return true;
  }
  return false;
}
function detectRankingAnomalies(reps, originSeq = null,
    terminusSeq = null) {
  const dispMin = (sec) => Math.floor(sec / 60);
  const intervals = []; // reps の index 区間 [i, j]
  let segStart = 0;
  const scanSegment = (segEnd) => { // [segStart, segEnd)
    for (let i = segStart; i + 1 < segEnd; i++) {
      if (!stampEvidencePair(reps[i], reps[i + 1])) continue;
      const mn = Math.min(reps[i].time, reps[i + 1].time);
      const mx = Math.max(reps[i].time, reps[i + 1].time);
      let lo = i, hi = i + 1;
      while (lo > segStart &&
          reps[lo - 1].time >= mn - 60 && reps[lo - 1].time <= mx + 60) {
        lo--;
      }
      while (hi + 1 < segEnd &&
          reps[hi + 1].time >= mn - 60 && reps[hi + 1].time <= mx + 60) {
        hi++;
      }
      const originPair = hi - lo + 1 === 2 &&
        originSeq !== null && originSeq !== undefined &&
        reps[lo].seq === originSeq && reps[hi].seq === originSeq + 1;
      const terminusPair = hi - lo + 1 === 2 &&
        terminusSeq !== null && terminusSeq !== undefined &&
        reps[lo].seq === terminusSeq - 1 &&
        reps[hi].seq === terminusSeq;
      if (hi - lo + 1 < 3 && !originPair && !terminusPair) continue;
      if (!originPair && !terminusPair &&
          dispMin(reps[hi].sched) - dispMin(reps[lo].sched) < 3) continue;
      intervals.push([lo, hi]);
    }
  };
  for (let i = 1; i <= reps.length; i++) {
    if (i === reps.length || reps[i].seq !== reps[i - 1].seq + 1) {
      scanSegment(i);
      segStart = i;
    }
  }
  // 重なる区間は1区間にまとめる（刻印ラン全体を1区間として扱う）
  const hits = [];
  for (const [i, j] of intervals) {
    const first = reps[i], last = reps[j];
    const prev = hits[hits.length - 1];
    if (prev && first.seq <= prev.ts) {
      if (last.seq > prev.ts) {
        prev.ts = last.seq;
        prev.t = last.name;
        prev.n = prev.ts - prev.fs + 1;
        prev.sp = last.sched - reps[prev._i].sched;
      }
      prev.tm = Math.min(prev.tm,
        ...reps.slice(i, j + 1).map((r) => r.time));
      prev.te = Math.max(prev.te,
        ...reps.slice(i, j + 1).map((r) => r.time));
      continue;
    }
    const times = reps.slice(i, j + 1).map((r) => r.time);
    hits.push({ fs: first.seq, ts: last.seq, f: first.name, t: last.name,
      n: last.seq - first.seq + 1,
      tm: Math.min(...times), te: Math.max(...times),
      sp: last.sched - first.sched, src: "stamp", _i: i });
  }
  for (const hit of hits) delete hit._i;
  return hits;
}

// 異常区間の実績時刻の上限（区間実績の最後の時刻 te の最大）。
// 2026-12-23 の一斉刻印（バスロケサーバー不調）では、区間末の
// 通町筋58分遅れが最大遅れとして残り、後続の正しい実績が
// 巻き戻り除外になっていたため、同日分だけ一時無効化の仕組み
// （incidentExcludedSeqs）で区間末まで除外する特別処理にした。
// 通常日は異常区間そのものだけを除外し、区間の最後の停留所は
// 正常に戻った実績として数える（2026-12-26 ユーザー訂正で
// 従来仕様へ戻した。2026-12-23〜25 蓄積分の inv 付き区間は
// anomalyStampExcludes で旧計算のまま読む）。
function anomalyStampUntil(ranges) {
  if (!ranges || !ranges.length) return null;
  // 元データ異常の一時無効化（src="incident"）は停留所単位で
  // 除外し、時刻で一律に切らない（明らかに正常な実績を残すため）
  const times = ranges.filter((r) => r.src !== "incident")
    .map((r) => r.te ?? r.tm)
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : null;
}
function anomalyInvalidUntil(ranges) {
  if (!ranges || !ranges.length) return null;
  const times = ranges.map((r) => r.inv)
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : null;
}
// 旧仕様（av=6、2026-12-23〜25 蓄積分）の「一斉刻印の時刻までの
// 実績を無効化する」区間（inv あり）に該当するか。通常日は
// 2026-12-26 ユーザー訂正で従来仕様へ戻し、異常区間そのもの
// だけを除外して区間の最後の停留所を数えるため、新規区間には
// inv を付けない。inv 付き区間は、修復前の当日蓄積分と確定済み
// 過去日（変更前計算のまま）を読むためだけに残す。無効化は
// 異常区間の開始停留所以降に限る（区間より前の実績は刻印時刻
// より前にあるというだけでは異常とは言えない。2026-12-26 修正）。
function anomalyStampExcludes(seq, time, ranges) {
  if (!Number.isFinite(seq) || !Number.isFinite(time) ||
      !ranges || !ranges.length) return false;
  return ranges.some((r) => r.src !== "incident" &&
    Number.isFinite(r.inv) && seq >= r.fs && time <= r.inv);
}
// 異常区間の除外範囲の終端 seq。通常日は異常区間そのものだけを
// 除外し、区間の最後の停留所を正常に戻った実績として数えるため
// 除外は ts-1 まで（終点周りは ts まで）。旧仕様の刻印時刻まで
// の無効化が適用された区間（inv あり、av=6 蓄積分）と、
// 2026-12-23 特別処理の区間（src="incident"）は ts まで除外する。
// terminusSeq が分からない場合は安全側で ts まで除外する。
function anomalyExclusionEnd(range, terminusSeq) {
  if (Number.isFinite(range.inv) || range.src === "incident") {
    return range.ts;
  }
  if (!Number.isFinite(terminusSeq)) return range.ts;
  return range.ts >= terminusSeq - 1 ? range.ts : range.ts - 1;
}
function inAnomalyExclusion(seq, ranges, terminusSeq, time = null) {
  if (!ranges || !ranges.length) return false;
  if (seq === null || seq === undefined) return false;
  if (Number.isFinite(time) && ranges.some((r) =>
      Number.isFinite(r.inv) && seq >= r.fs && time <= r.inv)) {
    return true;
  }
  return ranges.some((r) =>
    seq >= r.fs && seq <= anomalyExclusionEnd(r, terminusSeq));
}
// 区間の最後の停留所を正常な実績として数えるか（バッジ詳細・
// 説明表示用）。旧仕様の刻印時刻までの無効化区間（inv あり）と
// 2026-12-23 特別処理の区間、終点周りまで及ぶ区間では数えない。
function anomalyLastCounted(range, terminusSeq) {
  if (Number.isFinite(range.inv) || range.src === "incident") return false;
  return Number.isFinite(terminusSeq) && range.ts < terminusSeq - 1;
}
// 重なる検知区間を1区間にまとめる（蓄積側のマージと揃える。
// 修復・詳細の再判定結果を記録済み区間と比較・置換するために使う）
function mergeAnomalyRanges(ranges, nameOfSeq = null, repSchedOf = null) {
  const sorted = [...(ranges || [])]
    .sort((a, b) => a.fs - b.fs || a.ts - b.ts);
  const merged = [];
  for (const range of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && range.fs <= prev.ts) {
      if (range.ts > prev.ts) {
        prev.ts = range.ts;
        prev.t = nameOfSeq ? nameOfSeq(prev.ts) : range.t;
        prev.n = prev.ts - prev.fs + 1;
        const spFrom = repSchedOf ? repSchedOf(prev.fs) : null;
        const spTo = repSchedOf ? repSchedOf(prev.ts) : null;
        if (spFrom !== null && spTo !== null) prev.sp = spTo - spFrom;
      }
      prev.tm = Math.min(prev.tm, range.tm);
      prev.te = Math.max(prev.te ?? prev.tm, range.te ?? range.tm);
      if (range.src === "stamp") prev.src = "stamp";
      else if (!prev.src) prev.src = range.src;
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}
// 終点到着実績を無効化するか。異常区間が終点の一つ前（終点の
// 直前停留所）まで及んだ場合と、終点到着時刻が異常区間の実績
// 時刻（tm〜te）から約3分以内（従来の表示分差3分以内を包含する
// ±240秒で判定）の場合は、復旧が終点到着後で終点実績まで刻印に
// 汚染されているとみなして無効化する（2026-12-13 下田温泉発の
// 事例への対応。例: 2026-12-23 産交5 松島14:10発→本渡バス
// センター15:16着は seq30〜52 が15:56:10に一斉刻印され、終点
// だけ刻印時刻＋定刻の最終区間120秒＝15:58:10で42分遅れとして
// 数えられていた）。
// 元データ異常の一時無効化対象日（2026-12-23）でも、一括刻印・
// 座標裏取り由来（how="stamp"/"pos"）の区間についてはこの判定を
// 通常日と同じく適用する。対象日であることを理由に判定を外すと、
// 午後の通常検知で終点直前まで及んだ区間でも終点実績が残って
// しまう（2026-12-23 修正。従来は対象日は終点自体が無効化
// された場合だけ tb を立てていた）。純粋な一時無効化由来
// （how="incident"）の区間は対象外とし、終点自体が無効化された
// 場合だけ呼び出し側で無効化する（朝の無効化区間の手前にあって
// 正常に到着した終点実績まで落とさないため）。how が無い旧形式の
// 区間は src で判定し、src も無い旧蓄積分は通常検知として扱う。
function anomalyInvalidatesTerminus(ranges, terminusSeq,
    termTime = null) {
  if (!ranges || !ranges.length || !Number.isFinite(terminusSeq)) {
    return false;
  }
  return ranges.some((r) => {
    const how = r.how ?? r.src ?? null;
    if (how === "incident") return false;
    return r.ts >= terminusSeq - 1 ||
      (Number.isFinite(termTime) && Number.isFinite(r.tm) &&
        termTime >= r.tm - 240 &&
        termTime <= (r.te ?? r.tm) + 240);
  });
}

// 終点到着実績だけが極端に遅れて刻印された便の無効化
// （2026-12-23 ユーザー指摘）。例: 産交 松橋駅09:00発→
// 八代市役所前09:45着は、ひとつ前の総合病院前（定刻09:44発）を
// 09:49:01に通過して5分遅れだったのに、終点だけ10:32:23・
// 47分遅れで記録されていた。最終区間は定刻1分・直線約200mで、
// 同じ区間を通る他便の所要は3〜117秒（中央値60秒）だった。
// 終点到着後に回送で営業所（八代営業所は終点から約1.1km）へ
// 入り、構内で位置測定・運転終了処理が再開した時刻が終点到着
// として刻印された形とみられる。同日朝の産交 松橋駅08:55発→
// 八代産交10:05着も、ゆめタウン（八代）定刻10:02発・通過
// 10:02:00の後、定刻3分・約420mの最終区間だけ18分15秒
// かかったことになって終点15分遅れだった。
// 一括刻印の証拠は無いため、実際の通過時刻を異常扱いしない
// 原則との境界として、条件は極端な形だけに絞る:
// - 最終区間の定刻所要が5分以内で、停留所間直線距離が
//   分かる場合は1km以内
// - ひとつ前の実績から終点実績までの間隔が、定刻所要より
//   15分以上長く、かつ定刻所要（最低1分として扱う）の4倍以上
// この形では終点実績を無効化し、みなし終点到着でも復活させない
// （最大遅れ・最大増加はひとつ前までの実績で計算する）。
// ひとつ前の実績が異常区間・巻き戻りで除外されている便には
// 適用しない（呼び出し側で確認する）。当日蓄積分は修復で
// 再判定し、過去日の確定分は変更前計算のまま遡及しない。
// 2026-12-23 追記: ユーザーの指摘で、刻印時刻の車両位置による
// 判定（terminusStampPositionVerdict）を主とし、この極端な形は
// 位置記録で判定できない場合だけの判定として残す
// （terminusStampSuspect 参照）。位置が終点近くにあった便は
// 極端な形でも数え、位置が終点近くになかった便は定刻所要・
// 距離によらず無効化する。
function lateTerminusStampSuspect(prevSched, prevTime, termSched,
    termTime, distM = null) {
  if (![prevSched, prevTime, termSched, termTime]
      .every(Number.isFinite)) return false;
  const schedGap = termSched - prevSched;
  if (schedGap < 0 || schedGap > 300) return false;
  if (Number.isFinite(distM) && distM > 1000) return false;
  const actualGap = termTime - prevTime;
  return actualGap - schedGap >= 900 &&
    actualGap >= 4 * Math.max(schedGap, 60);
}
// 終点刻印時刻の車両位置判定（2026-12-23 ユーザー質問への対応。
// 極端な形だけの無効化ではなく、終点バス停の時刻刻印の時に
// 位置情報を参照して、本当にバス停で刻印されたかどうかで判断
// できないか、という指摘）。
// 車両座標は当日ブロブに位置時刻が変わった分だけ便ごとに記録され
// （recordVehiclePositions）、makePosContext が同じ車両番号の便
// （終点到着後の回送・次便を含む）の軌跡も合流して引ける。その
// ため、刻印時刻に車両が終点停留所近くにいたか／いなかったかを
// 当日分については判定できる。確定アーカイブには座標が残らない
// ため、過去日の確定分には適用できない（判定結果の tb フラグ
// だけが残る。座標裏取りの異常区間検知と同じ制約）。
// 判定は3値:
// - "near": 刻印時刻±120秒以内に終点から500m以内の位置記録が
//   ある、または前後120秒以内の位置記録を刻印時刻へ補間した
//   位置が500m以内。バス停で刻印されたとみなし、最終区間が
//   極端に長くても終点実績を数える（実際に最終区間で長時間
//   止まっていた便の実際の到着時刻を異常扱いしない）
// - "away": 近くにいた証拠が無く、位置記録が刻印時刻に終点近く
//   にいなかったことを示す（coordContradiction と同条件。前後
//   120秒以内の補間位置が500m超、または直近位置が1km以上
//   離れていて両立に直線速度120km/h超が必要）。回送・入庫先等
//   で刻印された形として、最終区間の定刻所要・距離によらず
//   終点実績を無効化する
// - "unknown": 刻印時刻の前後に使える位置記録が無い（欠測・
//   電源断・車両番号不明・停留所座標なし等）。位置では判定
//   できないため、従来の極端な形（lateTerminusStampSuspect）
//   だけを残す。回送後に位置測定が再開せず刻印だけが届く便は
//   この形になり、位置判定だけに置換すると無効化できなくなる
// 位置時刻の鮮度は時刻窓で担保する（古い座標が残っていても、
// 位置時刻が刻印時刻から離れていれば近傍証拠にはならない）。
function terminusStampPositionVerdict(track, pt, t) {
  if (!track || !track.length || !pt || !Number.isFinite(t)) {
    return "unknown";
  }
  let lo = 0, hi = track.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid][0] < t - 600) lo = mid + 1;
    else hi = mid;
  }
  let nearest = null, nearestDt = Infinity;
  let prev = null, next = null;
  for (let i = lo; i < track.length && track[i][0] <= t + 600; i++) {
    const p = track[i];
    const dt = Math.abs(p[0] - t);
    if (dt <= 120 && haversineM(p[1], p[2], pt[0], pt[1]) <= 500) {
      return "near";
    }
    if (dt < nearestDt) { nearestDt = dt; nearest = p; }
    if (p[0] <= t) prev = p;
    if (p[0] >= t && next === null) next = p;
  }
  if (prev && next && next[0] > prev[0] && next[0] - prev[0] <= 120) {
    const ratio = (t - prev[0]) / (next[0] - prev[0]);
    const lat = prev[1] + (next[1] - prev[1]) * ratio;
    const lon = prev[2] + (next[2] - prev[2]) * ratio;
    return haversineM(lat, lon, pt[0], pt[1]) <= 500
      ? "near" : "away";
  }
  if (!nearest || nearestDt > 600) return "unknown";
  const nearestDist = haversineM(nearest[1], nearest[2], pt[0], pt[1]);
  return nearestDist >= 1000 &&
    nearestDist / Math.max(nearestDt, 1) * 3.6 > 120
    ? "away" : "unknown";
}
// 終点停留所の座標（ranking.json の pts）。無ければ null。
function terminusStopPt(meta, mt, terminusSeq) {
  if (!meta || !Array.isArray(meta.pts) || !mt) return null;
  const termSt = metaStopOf(mt, terminusSeq);
  if (!termSt) return null;
  return (Number.isInteger(termSt[4]) && termSt[4] >= 0)
    ? meta.pts[termSt[4]] : null;
}
// 終点実績を回送・入庫時の測定とみなして無効化するか。位置判定を
// 主とし、判定不能（"unknown"）の場合だけ極端な形で判定する。
// prevSched/prevTime/termSched/termTime は同じ基準（運行日00:00
// からの秒、または unix 秒）で渡すこと。ひとつ前の実績が無い便は
// prevSched/prevTime に null を渡し、位置判定 "away" の場合だけ
// 無効化する（極端な形はひとつ前が無いと判定できない）。
function terminusStampSuspect(prevSched, prevTime, termSched,
    termTime, distM, verdict) {
  if (verdict === "away") return true;
  if (verdict === "near") return false;
  return lateTerminusStampSuspect(prevSched, prevTime, termSched,
    termTime, distM);
}
// 位置判定のために軌跡を復号する価値があるか（全便の終点実績に
// ついて毎観測・毎修復で軌跡を復号しないためのゲート。追加の
// 行読みは無いが、DO の CPU を無駄に使わない）。最終区間の
// 所要が定刻より3分以上長い便（回送・入庫時の刻印なら遅れの
// 跳ね上がりとして現れる。跳ね上がりが3分未満なら過大評価も
// その範囲に収まる）、既に終点無効化されている便（位置証拠で
// 回復できるか再判定する）、ひとつ前の実績が無く終点遅れが
// 10分以上の便だけ位置判定する。
function terminusPositionCheckWorth(prevSched, prevTime, termSched,
    termTime, alreadyInvalid) {
  if (!Number.isFinite(termTime)) return false;
  if (alreadyInvalid) return true;
  // 終点遅れ10分以上でも位置判定する（2026-12-24 修正。
  // ひのくに号桜町15:35発→福岡空港国際線17:52着は終点刻印
  // 18:56:53時点で車両がまだ走行中だった。最終区間の所要は
  // 定刻どおり10分で跳ね上がりが無く、刻印が早い段階で現れた
  // ためだけに判定できていた。away は刻印時刻に終点近くに
  // いなかった証拠がある場合だけなので、通常到着を誤って
  // 無効化しない）
  if (Number.isFinite(termSched) && termTime - termSched >= 600) {
    return true;
  }
  if (![prevSched, prevTime, termSched].every(Number.isFinite)) {
    return false;
  }
  return (termTime - prevTime) - (termSched - prevSched) >= 180;
}
// 最終区間の停留所間直線距離（m）。座標が無ければ null。
function finalSegmentDistM(meta, mt, terminusSeq) {
  if (!meta || !Array.isArray(meta.pts) || !mt) return null;
  const prevSt = metaStopOf(mt, terminusSeq - 1);
  const termSt = metaStopOf(mt, terminusSeq);
  if (!prevSt || !termSt) return null;
  const prevPt = (Number.isInteger(prevSt[4]) && prevSt[4] >= 0)
    ? meta.pts[prevSt[4]] : null;
  const termPt = (Number.isInteger(termSt[4]) && termSt[4] >= 0)
    ? meta.pts[termSt[4]] : null;
  if (!prevPt || !termPt) return null;
  return haversineM(prevPt[0], prevPt[1], termPt[0], termPt[1]);
}

// ---------- 元データ異常の一時無効化（2026-12-23 ユーザー指示） ----------
// 2026-12-23 朝は元データ（GTFS-RT）の異常が9時過ぎまで続き、
// 一斉刻印の証拠がある区間だけでなく、刻印後の停留所まで大きな
// 遅れのまま連続する便（都市B1-2 桜町BT06:55発で最大遅れ131分、
// 都市L0-0 桜町BT06:58発で78分等）が残った。ユーザーの指示で、
// 本日分2026-12-23の09:10までのデータは「明らかに正常だと
// 思われるもの以外全て無効化」する。前日までの確定分は一切
// 変更しない（対象日を明示した一時措置。仕組み自体は対象日と
// 時刻を追加すれば再利用できるが、通常日の判定には使わない。
// 実際の通過時刻を異常扱いしない原則は通常日では維持し、今回は
// 元データ異常が明らかなためユーザーが無効化を指示した例外）。
//
// 対象範囲: 定刻が09:10以前、または通過実績が09:10以前の
// 停留所。定刻・実績とも09:10より後の停留所は通常どおり数えるが、
// 異常な遅れのまま連続して09:10を跨いだ区間（B1-2の09:11以降
// 129〜131分遅れ等）は、異常の継続として跨いだ先も無効化する。
// 逆に、正常な区間から遅れが増えて09:10を跨いだ便（ひのくに号の
// 高速区間等）は跨いだ先を通常どおり数える。
//
// 「明らかに正常」の判定（代表実績の連続区間ごと）:
// - 遅れ15分以内（朝の通常の遅れの範囲。16分以上は正常とは
//   言い切れないため無効化する保守側）
// - 一括刻印の証拠・座標裏取りで異常区間と判定された停留所でない
// - 前後の停留所と連続している（通過時刻が単調で、隣接停留所
//   間の遅れの増減が-5〜+9分、通過間隔が定刻間隔+10分以内。
//   遅れが10分以上跳ね上がる・6分以上戻る形は連続とみなさない）
// - 連続区間内に上記を満たす停留所が2停以上ある。単独1停だけの
//   場合は遅れ10分以内で、前後停留所の実績と時刻順序が矛盾
//   しない場合だけ正常とする（前後と矛盾する単独の突出は除く）
// 上記を満たさない対象範囲内の停留所は全て無効化する。無効化した
// 停留所は異常区間（src="incident"）として記録し、最大遅れ・
// 最大増加・区間フィルター・各停詳細・みなし終点／みなし早着の
// 判定から一貫して外す。巻き戻り判定も無効化した実績を基準に
// しないため、刻印の後に残っていた正しい実績（遅れ0〜4分等）は
// 巻き戻り除外から回復する。
const RANKING_INCIDENT_INVALIDATIONS = [
  { serviceDate: "2026-12-23", untilSec: 9 * 3600 + 10 * 60 },
];
function rankingIncidentFor(serviceDate) {
  return RANKING_INCIDENT_INVALIDATIONS.find(
    (x) => x.serviceDate === serviceDate) || null;
}
// reps: seq昇順 [{seq, time(unix秒), sched, name}]、hitRanges は
// 一括刻印・座標裏取りの検知区間（無効化範囲へ拡張する前のもの）。
// 無効化する seq の集合を返す。集合の sources プロパティに
// seq -> 由来（"stamp" 一括刻印 / "pos" 座標裏取り /
// "incident" 一時無効化）の Map を付ける（2026-12-23 修正。
// 従来は通常検知由来の除外も全て src="incident" になり、午後の
// 便にまで朝の一時措置の説明文が出ていた）。
function incidentExcludedSeqs(reps, hitRanges, incident, dayStart) {
  const excluded = new Set();
  excluded.sources = new Map();
  if (!incident || !reps || !reps.length) return excluded;
  const stampSeqs = new Set();
  const stampSource = new Map();
  for (const r of hitRanges || []) {
    for (let seq = r.fs; seq <= r.ts; seq++) {
      stampSeqs.add(seq);
      if (!stampSource.has(seq)) {
        stampSource.set(seq, r.src === "pos" ? "pos" : "stamp");
      }
    }
  }
  const items = reps.map((rep) => {
    const actualSec = rep.time - dayStart;
    const delayMin = delayMinutes(rep.sched, actualSec - rep.sched);
    return { ...rep, actualSec, delayMin,
      inScope: rep.sched <= incident.untilSec ||
        actualSec <= incident.untilSec,
      candidate: false, segment: -1 };
  });
  for (const item of items) {
    item.candidate = item.inScope && !stampSeqs.has(item.seq) &&
      item.delayMin <= 15 && item.delayMin >= -10;
  }
  // 連続区間へ分割する（seq が隣接し、通過時刻が単調で、遅れの
  // 増減と通過間隔が通常の範囲にある間だけ同じ区間とする）
  let segment = 0;
  for (let i = 0; i < items.length; i++) {
    if (i > 0) {
      const prev = items[i - 1], cur = items[i];
      const continuous = cur.seq === prev.seq + 1 &&
        cur.time >= prev.time &&
        cur.delayMin - prev.delayMin >= -5 &&
        cur.delayMin - prev.delayMin <= 9 &&
        cur.time - prev.time <= (cur.sched - prev.sched) + 600;
      if (!continuous) segment++;
    }
    items[i].segment = segment;
  }
  const segCandidateCount = new Map();
  const segHasInScopeNonCandidate = new Map();
  for (const item of items) {
    if (item.candidate) {
      segCandidateCount.set(item.segment,
        (segCandidateCount.get(item.segment) || 0) + 1);
    } else if (item.inScope) {
      segHasInScopeNonCandidate.set(item.segment, true);
    }
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (stampSeqs.has(item.seq)) {
      // 一括刻印・座標裏取りの区間は対象範囲の内外を問わず除外する
      // （通常日の異常区間検知と同じ扱い）
      excluded.add(item.seq);
      continue;
    }
    if (item.inScope) {
      if (!item.candidate) {
        excluded.add(item.seq);
        continue;
      }
      // 前後停留所より5分以上突出した単独の山は、連続区間の中でも
      // 明らかに正常とは言えないため除外する
      const spikePrev = items[i - 1], spikeNext = items[i + 1];
      if (spikePrev && spikeNext &&
          spikePrev.seq === item.seq - 1 &&
          spikeNext.seq === item.seq + 1 &&
          item.delayMin - spikePrev.delayMin >= 5 &&
          item.delayMin - spikeNext.delayMin >= 5) {
        excluded.add(item.seq);
        continue;
      }
      if ((segCandidateCount.get(item.segment) || 0) >= 2) continue;
      // 単独1停だけが候補の場合は、遅れ10分以内で前後と矛盾
      // しない場合だけ明らかに正常とする
      const prev = items[i - 1], next = items[i + 1];
      const contradiction =
        (prev && prev.seq === item.seq - 1 &&
          prev.time > item.time + 60 &&
          prev.delayMin - item.delayMin >= 5) ||
        (next && next.seq === item.seq + 1 &&
          next.time < item.time - 60 &&
          item.delayMin - next.delayMin >= 5);
      if (item.delayMin > 10 || contradiction) excluded.add(item.seq);
      continue;
    }
    // 対象範囲より後: 異常な遅れのまま連続して跨いだ区間だけ
    // 無効化する（正常な区間から遅れが増えた便は通常どおり）。
    // 汚染区間の末尾で前停留所より早く通過したことになっている
    // 実績（終点だけ定刻等）も、明らかに正常とは言えないため除く
    const contaminated = segHasInScopeNonCandidate.get(item.segment) &&
      !(segCandidateCount.get(item.segment) > 0);
    const prevItem = items[i - 1];
    const nextItem = items[i + 1];
    if ((contaminated && item.delayMin > 15) ||
        // 無効化した前停留所より早く通過したことになっている
        // 末尾の単独実績（終点だけ定刻等）は正常とは言えない
        (!(segCandidateCount.get(item.segment) > 0) &&
          prevItem && excluded.has(prevItem.seq) &&
          prevItem.seq === item.seq - 1 &&
          prevItem.time > item.time + 60 &&
          prevItem.delayMin - item.delayMin >= 5 &&
          (!nextItem || nextItem.seq !== item.seq + 1))) {
      excluded.add(item.seq);
    }
  }
  for (const seq of excluded) {
    excluded.sources.set(seq, stampSource.get(seq) || "incident");
  }
  return excluded;
}
// 無効化する seq 集合を異常区間レンジ列へ変換する（連続する seq は
// 1区間にまとめる。時刻で一律に切らないため inv は付けない）。
// 除外の意味付けは src="incident" のまま（区間末も含めて除外し、
// 時刻での一律無効化はしない）とし、由来は how に持つ
// （"stamp" 一括刻印 / "pos" 座標裏取り / "incident" 一時無効化。
// 2026-12-23 修正。表示の説明文は how で出し分ける）。
// sourceOfSeq が無ければ excludedSeqs.sources を使う。
function incidentRangesFromExcluded(excludedSeqs, reps,
    nameOfSeq = null, repSchedOf = null, sourceOfSeq = null) {
  if (!excludedSeqs || !excludedSeqs.size) return [];
  const repBySeq = new Map((reps || []).map((r) => [r.seq, r]));
  const seqs = [...excludedSeqs].sort((a, b) => a - b);
  const howOf = (seq) => {
    const how = sourceOfSeq ? sourceOfSeq(seq)
      : (excludedSeqs.sources ? excludedSeqs.sources.get(seq) : null);
    return how === "stamp" || how === "pos" ? how : "incident";
  };
  const ranges = [];
  let start = seqs[0], prev = seqs[0];
  const flush = () => {
    const members = seqs.filter((s) => s >= start && s <= prev);
    const times = members.map((s) => repBySeq.get(s))
      .filter(Boolean).map((r) => r.time);
    const spFrom = repSchedOf ? repSchedOf(start) : null;
    const spTo = repSchedOf ? repSchedOf(prev) : null;
    ranges.push({
      fs: start, ts: prev,
      f: nameOfSeq ? nameOfSeq(start)
        : (repBySeq.get(start) ? repBySeq.get(start).name : ""),
      t: nameOfSeq ? nameOfSeq(prev)
        : (repBySeq.get(prev) ? repBySeq.get(prev).name : ""),
      n: prev - start + 1,
      tm: times.length ? Math.min(...times) : null,
      te: times.length ? Math.max(...times) : null,
      sp: (spFrom !== null && spTo !== null) ? spTo - spFrom : 0,
      src: "incident",
      how: howOf(start),
    });
  };
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] === prev + 1 && howOf(seqs[i]) === howOf(start)) {
      prev = seqs[i]; continue;
    }
    flush();
    start = prev = seqs[i];
  }
  flush();
  return ranges;
}

// ---------- 実績異常区間の座標裏取り（2026-12-17 追加） ----------
// 一括刻印の証拠（秒まで同一等）に届かない境界ケースを対象に、
// 車両座標が
// 刻印時刻の停留所位置と矛盾する場合に追加で異常区間とみなす。
// 座標が矛盾を示す場合だけ拾う片方向とし、刻印証拠ヒットの
// 誤検知抑制には使わない（欠測時は座標自体が来ないため、抑制
// 条件にすると検知が漏れる。2026-12-17 実データ検証の結論）。
// 候補: 連続2〜3停の代表実績で、定刻表示分スパン3分以上、実績の
// 幅が120秒以内（終点で終わる区間は180秒以内。2停同一分＋終点が
// 少し後、のような形を含む）。短時間に集中しているだけでは候補に
// 過ぎず、候補の全停留所について、次のいずれかで「その時刻に
// その停留所近くにいなかった」ことが示せた場合だけ異常とする。
// - 刻印時刻±120秒以内に停留所500m以内の位置記録が無く、かつ
//   最も近い時刻の位置記録が停留所から1km以上離れていて、その
//   位置記録と刻印時刻に停留所を通過したことの両立に直線速度
//   120km/h超が必要な場合（2026-12-23 修正。従来は直近位置が
//   600秒以内で1km以上離れていれば矛盾としていたが、数分前後の
//   位置が1km以上離れているのは通常運行でも当たり前で、実際に
//   通過した停留所まで異常扱いになり得た。直近位置が600秒より
//   離れている場合は判定不能として拾わない）
// - 前後の位置記録の間隔が120秒以内で、刻印時刻へ線形補間した
//   位置が停留所から500m超離れている（前後間隔120秒超の補間は
//   判定不能として使わない）
// 位置時刻の鮮度は上記の時刻窓で担保する（古い座標が残っていても、
// 位置時刻が刻印時刻から離れていれば近傍証拠にはならない）。
// 停留所座標は ranking.json の pts（[緯度*100000, 経度*100000]）と
// 各停 s の第5要素 index。座標が無い旧メタでは裏取りしない。
function haversineM(lat1E5, lon1E5, lat2E5, lon2E5) {
  const rad = Math.PI / 180;
  const lat1 = lat1E5 / 100000 * rad, lat2 = lat2E5 / 100000 * rad;
  const dLat = lat2 - lat1;
  const dLon = (lon2E5 - lon1E5) / 100000 * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// 当日ブロブの差分符号化座標を [[時刻, 緯度*100000, 経度*100000], ...]
// へ復号する。
function decodePosTrack(bt) {
  const pos = bt && Array.isArray(bt.pos) ? bt.pos : null;
  if (!pos || pos.length < 3) return [];
  const out = [[pos[0], pos[1], pos[2]]];
  let ts = pos[0], lat = pos[1], lon = pos[2];
  for (let i = 3; i + 2 < pos.length; i += 3) {
    ts += pos[i]; lat += pos[i + 1]; lon += pos[i + 2];
    out.push([ts, lat, lon]);
  }
  return out;
}
// 座標参照用コンテキスト。便ID直接と、事業者＋車両番号（終点到着後に
// 次便・回送へ切り替わった車両の位置も引けるように）の両方で
// 軌跡を引ける。復号は候補便についてだけ遅延実行し、結果を保持する。
function makePosContext(blob) {
  const cache = new Map();
  const decodeCache = new Map(); // 便ID -> 復号済み軌跡
  let byVeh = null; // "op:車両番号" -> [便ID, ...]
  return {
    getTrack(id, op, label) {
      const key = `${id || ""}|${op || ""}:${label || ""}`;
      if (cache.has(key)) return cache.get(key);
      const byTs = new Map();
      const addTrip = (tripId) => {
        if (!decodeCache.has(tripId)) {
          const bt = blob && blob.trips ? blob.trips[tripId] : null;
          decodeCache.set(tripId, decodePosTrack(bt));
        }
        for (const pt of decodeCache.get(tripId)) {
          if (!byTs.has(pt[0])) byTs.set(pt[0], pt);
        }
      };
      if (id) addTrip(id);
      if (label && blob && blob.trips) {
        if (!byVeh) {
          byVeh = new Map();
          for (const [tripId, bt] of Object.entries(blob.trips)) {
            if (!bt || !bt.vehLabel || !Array.isArray(bt.pos)) continue;
            const vehKey = `${tripId.split(":")[0]}:${bt.vehLabel}`;
            if (!byVeh.has(vehKey)) byVeh.set(vehKey, []);
            byVeh.get(vehKey).push(tripId);
          }
        }
        for (const tripId of byVeh.get(`${op}:${label}`) || []) {
          if (tripId !== id) addTrip(tripId);
        }
      }
      const track = [...byTs.values()].sort((a, b) => a[0] - b[0]);
      cache.set(key, track);
      return track;
    },
  };
}
// 刻印時刻 t に停留所 pt（[緯度*100000, 経度*100000]）近くに
// いなかったことが座標で示せるか。示せない・判定不能なら false。
function coordContradiction(track, pt, t) {
  if (!track || !track.length || !pt) return false;
  // 判定に使うのは刻印時刻±600秒の位置記録だけ（二分探索で絞る。
  // 候補区間が多い日でも全軌跡を走査しない）
  let lo = 0, hi = track.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid][0] < t - 600) lo = mid + 1;
    else hi = mid;
  }
  let nearest = null, nearestDt = Infinity;
  let prev = null, next = null;
  for (let i = lo; i < track.length && track[i][0] <= t + 600; i++) {
    const p = track[i];
    const dt = Math.abs(p[0] - t);
    if (dt <= 120 && haversineM(p[1], p[2], pt[0], pt[1]) <= 500) {
      return false; // 近くにいた証拠がある（片方向: 拾わない）
    }
    if (dt < nearestDt) { nearestDt = dt; nearest = p; }
    if (p[0] <= t) prev = p;
    if (p[0] >= t && next === null) next = p;
  }
  // 前後間隔120秒以内の補間（間隔が広い補間は判定不能として使わない）
  if (prev && next && next[0] > prev[0] && next[0] - prev[0] <= 120) {
    const ratio = (t - prev[0]) / (next[0] - prev[0]);
    const lat = prev[1] + (next[1] - prev[1]) * ratio;
    const lon = prev[2] + (next[2] - prev[2]) * ratio;
    return haversineM(lat, lon, pt[0], pt[1]) > 500;
  }
  if (!nearest || nearestDt > 600) return false; // 判定不能
  const nearestDist = haversineM(nearest[1], nearest[2], pt[0], pt[1]);
  // 直近位置が離れているだけでは矛盾と言えない（位置記録の間隔が
  // 開けば、実際に停留所を通過していても数分前後の位置は1km以上
  // 離れる）。刻印時刻に停留所にいて直近位置へ移るのに直線速度
  // 120km/h超が必要な場合だけ矛盾とする（2026-12-23 修正）
  return nearestDist >= 1000 &&
    nearestDist / Math.max(nearestDt, 1) * 3.6 > 120;
}
// 座標裏取りの候補区間（連続2〜3停）を列挙する。座標軌跡の復号は
// 候補がある便についてだけ行うため、呼び出し側でも使う。
function coordinateCandidates(reps, terminusSeq) {
  const dispMin = (sec) => Math.floor(sec / 60);
  const out = [];
  for (let len = 2; len <= 3; len++) {
    for (let i = 0; i + len <= reps.length; i++) {
      const seg = reps.slice(i, i + len);
      if (seg[len - 1].seq !== seg[0].seq + len - 1) continue;
      if (dispMin(seg[len - 1].sched) - dispMin(seg[0].sched) < 3) continue;
      const times = seg.map((r) => r.time);
      const span = Math.max(...times) - Math.min(...times);
      const limit = seg[len - 1].seq === terminusSeq ? 180 : 120;
      if (span > limit) continue;
      out.push(seg);
    }
  }
  return out;
}
function detectCoordinateAnomalies(reps, meta, mt, track, terminusSeq) {
  if (!meta || !Array.isArray(meta.pts) || !track || !track.length) return [];
  const hits = [];
  for (const seg of coordinateCandidates(reps, terminusSeq)) {
    const len = seg.length;
    const times = seg.map((r) => r.time);
    const contradicted = seg.every((rep) => {
      const st = metaStopOf(mt, rep.seq);
      const ptIdx = st ? st[4] : null;
      const pt = Number.isInteger(ptIdx) && ptIdx >= 0
        ? meta.pts[ptIdx] : null;
      return coordContradiction(track, pt, rep.time);
    });
    if (!contradicted) continue;
    hits.push({ fs: seg[0].seq, ts: seg[len - 1].seq,
      f: seg[0].name, t: seg[len - 1].name, n: len,
      tm: Math.min(...times), te: Math.max(...times),
      sp: seg[len - 1].sched - seg[0].sched, src: "pos" });
  }
  // 重なる候補（2停と3停など）は1区間にまとめる
  hits.sort((a, b) => a.fs - b.fs || a.ts - b.ts);
  const merged = [];
  for (const hit of hits) {
    const prev = merged[merged.length - 1];
    if (prev && hit.fs <= prev.ts) {
      if (hit.ts > prev.ts) {
        prev.ts = hit.ts; prev.t = hit.t;
        prev.n = prev.ts - prev.fs + 1;
        prev.sp = Math.max(prev.sp, hit.sp);
      }
      prev.tm = Math.min(prev.tm, hit.tm);
      prev.te = Math.max(prev.te, hit.te);
      continue;
    }
    merged.push({ ...hit });
  }
  return merged;
}

// 終点付近の末尾停留所群が遅れて刻印された便の検知
// （2026-12-31・2027-01-01 ユーザー指摘で一般ルール化）。
// 終点到着後にフィードから消えた便が、次便の運行開始準備の
// タイミングで復活し、未刻印だった末尾停留所の通過時刻が
// その時刻でまとめて刻印される形。停数や終点実績の有無で
// 形が変わるため、個別形ではなく「末尾群」として判定する:
// - 例1（2026-12-31 都市 H1-1/W1-1 小峯営業所11:10発→
//   小峯営業所13:32着）: 月出小学校入口13:34:28・9分遅れの
//   後、終点直前の西小峯だけ14:34:06・67分遅れ、終点実績は
//   無くみなし終点到着14:35・63分遅れ。車両は13:37頃に
//   終点（営業所）付近へ到着していた。
// - 例2（2027-01-01 産交 本渡バスセンター12:20発→牛深市民
//   病院13:55着）: 加世浦13:57:14・5分遅れの後、宮崎・
//   鬼塚（牛深）・牛深市民病院（終点）が15:45:50／
//   15:45:50／15:46:50・111〜112分遅れ。車両は13:58頃に
//   終点近くにいた。宮崎・鬼塚は同秒刻印で一括刻印の証拠は
//   あるが、定刻スパンが2分で3停以上・定刻3分以上の条件に
//   落ち、座標裏取り候補も同じスパン条件で落ち、終点刻印の
//   位置判定は刻印時刻に車両が終点近く（次便準備中）にいる
//   ため near になって捕まらなかった。
// 判定（形と位置証拠の両方がある場合だけ末尾群を異常区間
// src="pos" として除外する。実際の通過時刻を異常扱いしない
// 原則との境界で、位置証拠が無い・判定できない場合は
// 拾わない片方向）:
// - 末尾群は終点（実績が無ければ終点直前）で終わる連続した
//   代表実績で、その手前の代表実績がある
// - 手前→末尾群先頭で遅れが15分以上跳ね上がる
//   （実績間隔が定刻間隔より15分以上長い）
// - 末尾群の刻印がまとまっている（実績の幅が、定刻の幅
//   +120秒と300秒の大きい方以内。定刻間隔を保ったまま
//   遅れて刻印された形と、ほぼ同刻に一括刻印された形の
//   両方を含む）
// - 車両位置記録が、手前の実績時刻（300秒の許容）以降・
//   末尾群先頭の刻印時刻の15分以上前に、終点から300m以内、
//   または終点から500m以内で手前停留所→終点ベクトルの
//   中点より終点側にあったことを示す（末尾群を通過して
//   終点へ着いていた証拠。手前区間で実際に長時間止まって
//   いた便は、位置が末尾群より手前にあるためこの証拠に
//   ならない。軸を末尾群先頭ではなく手前停留所から取るのは、
//   末尾群先頭と終点が近い便で到着後の待機位置が軸の手前側
//   に来て証拠にならなかったため。2027-01-01 本番確認）
// 証拠は単発のGPS跳びで拾わないよう、30秒以上離れた2点
// 以上、または終点から200m以内の1点とする。
// 到着後に終点付近へ短時間だけいて離れた車庫へ回送・休憩し、
// 再び終点へ回送して次の便を発車する運用（2027-01-01
// ユーザー情報、牛深市民病院行き）では、終点付近の位置記録が
// 通過の短時間だけになり、1分間隔の観測では上記の2点に
// 届かない場合がある。そのため「終点付近を通過して離れた」
// 形も証拠にする（av=13）: 手前の実績の60秒前以降・刻印の
// 15分以上前に終点付近（上記と同じ300m以内／500m以内で軸
// 中点より終点側）の記録があり、その後・刻印の15分以上前に
// 終点から1km以上離れた記録があり、接近・離脱とも直線速度
// 80km/h以下で軌跡が連続している場合。手前→終点の定刻が
// 10分を超える便（終点付近を通ってから大きく回る環状的な
// 経路があり得る）にはこの形を使わない。実際に手前区間で
// 長時間止まっていた便は終点付近の記録自体が無く、単発の
// GPS跳びは接近・離脱の連続性で落ちる。
// 候補が複数ある場合は、形と位置証拠の両方を満たす最も
// 手前から始まる末尾群を除外する（跳ね上がりの境界より
// 手前の正常な実績は数える）。
// 除外すると異常区間が終点直前・終点まで及ぶため終点
// 無効化が立ち、みなし終点到着でも復活しない（最大遅れ・
// 最大増加は手前までの実績で計算する。遅れを過大評価
// しない安全側）。当日蓄積分はブロブと座標記録から再判定
// して修復し、過去日の確定分は座標が残っていないため
// 遡及しない。
function lateTailStampCandidates(reps, terminusSeq) {
  if (!Array.isArray(reps) || !Number.isFinite(terminusSeq)) return [];
  const bySeq = new Map(reps.map((r) => [r.seq, r]));
  const endSeq = bySeq.has(terminusSeq) ? terminusSeq
    : (bySeq.has(terminusSeq - 1) ? terminusSeq - 1 : null);
  if (endSeq === null) return [];
  const out = [];
  // 末尾群の開始位置を手前へ広げながら候補を集める
  for (let startSeq = endSeq; bySeq.has(startSeq); startSeq--) {
    const prev = bySeq.get(startSeq - 1);
    if (!prev) break;
    const tail = [];
    for (let seq = startSeq; seq <= endSeq; seq++) {
      tail.push(bySeq.get(seq));
    }
    const first = tail[0], last = tail[tail.length - 1];
    const jump = (first.time - prev.time) - (first.sched - prev.sched);
    if (jump < 900) continue;
    const times = tail.map((r) => r.time);
    const span = Math.max(...times) - Math.min(...times);
    const schedSpan = last.sched - first.sched;
    if (span > Math.max(300, schedSpan + 120)) continue;
    out.push({ prev, tail, first, last });
  }
  // 最も手前から始まる候補を先に判定する
  return out.reverse();
}
function lateTailStampCandidate(reps, terminusSeq) {
  const cands = lateTailStampCandidates(reps, terminusSeq);
  return cands.length ? cands[0] : null;
}
function detectLateTailStamp(reps, meta, mt, track, terminusSeq) {
  if (!track || !track.length) return null;
  const termPt = terminusStopPt(meta, mt, terminusSeq);
  if (!termPt) return null;
  for (const cand of lateTailStampCandidates(reps, terminusSeq)) {
    const { prev, tail, first, last } = cand;
    const firstPt = first.pt || null;
    if (!firstPt) continue;
    // 接近方向の軸は手前停留所→終点で取る（2027-01-01 修正。
    // 末尾群先頭と終点が100m程度しか離れていない便では、
    // 末尾群先頭→終点軸の中点判定だと、終点到着後に待機場所
    // へ回った車両が軸の手前側に来て証拠にならなかった。
    // 牛深市民病院行きは宮崎〜終点が約95mで、到着後の待機
    // 位置が終点の西側にあり本番で検知できなかった）。
    // 手前停留所の座標が無い場合は末尾群先頭で代用する。
    // 緯度・経度*100000の平面近似で射影比だけを見る
    const axisPt = prev.pt || firstPt;
    const vx = termPt[1] - axisPt[1];
    const vy = termPt[0] - axisPt[0];
    const segLen2 = vx * vx + vy * vy;
    const evidence = [];
    for (const p of track) {
      // 手前の実績より前に終点付近へ着いている場合もあるため
      // 窓の開始は手前実績の300秒前まで許容する
      if (p[0] < prev.time - 300) continue;
      if (p[0] > first.time - 900) break;
      const distTerm = haversineM(p[1], p[2], termPt[0], termPt[1]);
      if (distTerm > 500) continue;
      // 終点から300m以内は接近方向によらず到着証拠にする
      // （終点の待機場所が接近方向の反対側にある場合への対応）。
      // それより遠い場合は手前停留所→終点軸の中点より終点側
      // にあること。軸が短すぎて射影で分けられない場合は
      // 300m以内だけを証拠にする
      if (distTerm > 300) {
        if (segLen2 < 2500) continue;
        const ratio = ((p[2] - axisPt[1]) * vx +
          (p[1] - axisPt[0]) * vy) / segLen2;
        if (ratio < 0.5) continue;
      }
      evidence.push({ t: p[0], distTerm, lat: p[1], lon: p[2] });
    }
    if (!evidence.length) continue;
    const span = evidence[evidence.length - 1].t - evidence[0].t;
    // 位置記録は1分間隔の観測で拾うため、2点の間隔が60秒に
    // 届かない場合がある。30秒以上離れた2点、または終点から
    // 200m以内の1点を証拠とする（単発GPS跳び対策は維持）
    let evidenced = span >= 30 ||
      evidence.some((e) => e.distTerm <= 200);
    if (!evidenced) {
      // 「終点付近を通過して離れた」形（av=13、上記コメント
      // 参照）。到着後に離れた車庫へ回送する運用では終点付近
      // の記録が短時間だけになるため、離脱側の記録と合わせて
      // 証拠にする。手前→終点の定刻10分超（終点付近を通って
      // から大きく回る経路があり得る）では使わない
      evidenced = last.sched - prev.sched <= 600 &&
        evidence.some((e) => {
          if (e.t < prev.time - 60) return false;
          // 接近側の連続性: 直前の位置記録（300秒以内）から
          // 直線速度80km/h以下で来ていること（単発GPS跳び除外）。
          // 終点200m以内なら単独でも証拠になるためここでは
          // 200m超の点だけが対象
          let before = null;
          for (const p of track) {
            if (p[0] >= e.t) break;
            before = p;
          }
          if (!before || e.t - before[0] > 300) return false;
          const approachM = haversineM(before[1], before[2],
            e.lat, e.lon);
          if (approachM / Math.max(e.t - before[0], 1) * 3.6 > 80) {
            return false;
          }
          // 離脱側: その後・刻印の15分以上前に終点から1km以上
          // 離れた記録があり、直線速度80km/h以下で移れること
          for (const p of track) {
            if (p[0] <= e.t) continue;
            if (p[0] > first.time - 900) break;
            if (p[0] - e.t < 60 || p[0] - e.t > 1800) continue;
            if (haversineM(p[1], p[2], termPt[0], termPt[1]) < 1000) {
              continue;
            }
            const leaveM = haversineM(e.lat, e.lon, p[1], p[2]);
            if (leaveM / (p[0] - e.t) * 3.6 <= 80) return true;
          }
          return false;
        });
    }
    if (!evidenced) continue;
    const times = tail.map((r) => r.time);
    return { fs: first.seq, ts: last.seq,
      f: first.name, t: last.name, n: last.seq - first.seq + 1,
      tm: Math.min(...times), te: Math.max(...times),
      sp: last.sched - first.sched, src: "pos" };
  }
  return null;
}

// 通過時刻の巻き戻り検出（2026-12-14 追加）。
// 代表実績時刻は停留所順に単調非減少のはずだが、予測時刻が過ぎた
// 時点で「実績」として固定され、その後フィードが予測を未来へ修正
// しても撤回されなかった便では、後の停留所の時刻が手前より早い
// 「巻き戻り」が残る（実測: 2026-12-14 当日分で89便・90組、うち
// 終点が巻き戻る便47便。例: 福岡空港国内線18:16実績に対し終点
// 福岡空港国際線18:09。終点到着予測は後に18:28へ修正されていた）。
// 巻き戻った側（後の停留所の早い時刻）は楽観的な予測の固定とみなし、
// 最大遅れ・最大増加の計算から除外する（手前の実績は通常どおり
// 数える）。始発だけは逆で、始発発車予測が遅い側に固定されて次の
// 停留所より遅くなる事例があるため、始発が次の停留所より遅い
// 場合は始発側を除外する。どちらを除外しても、残る実績同士は
// 単調になり、除外した時刻で遅れを過大評価することはない。
// reps: seq昇順 [{seq, time(unix秒)}]。除外する seq の集合を返す。
function detectRollbackSeqs(reps, originSeq) {
  const excluded = new Set();
  if (!reps || reps.length < 2) return excluded;
  let start = 0;
  if (reps[0].seq === originSeq && reps[1].time < reps[0].time) {
    excluded.add(reps[0].seq);
    start = 1;
  }
  let maxTime = -Infinity;
  for (let i = start; i < reps.length; i++) {
    if (reps[i].time < maxTime) excluded.add(reps[i].seq);
    else maxTime = reps[i].time;
  }
  return excluded;
}

// ---------- 予測時刻を実績にしないための裏取り（2027-01-02） ----------
// TripUpdate の stop_time_update は予測であり、予測時刻を過ぎた
// だけでは通過実績にならない。一部停留所の予測が定刻のまま更新
// されないと、手前停留所より早い「巻き戻り」や、定刻ちょうどの
// まま残る予測固定が実績として残る（事例: 2027-01-02 ひのくに号
// 熊本駅前07:19発、自衛隊前08:03実績に対し益城インター口が
// 定刻08:00、武蔵ヶ丘08:18実績に対し西合志が定刻08:12）。
// 一般ルールとして、過去候補は次の裏取りがある場合だけ実績化する:
// - 車両の current_stop_sequence がその停留所より先にある
//   （後続停留所へ進んだ＝通過した）
// - 車両座標が停留所より先（発車）／停留所近く（到着）にある
// - 便の終了確認（両フィードから消え終点到着予測を過ぎた等）
// 加えて、確定実績同士の時刻順が矛盾する候補は実績化しない
// （始発だけは次の実績より遅い候補を外す。detectRollbackSeqs と
// 同じ向き）。裏取りできない候補は保留し、詳細では未観測として
// 扱う。巻き戻り検出自体は、旧蓄積分と確定済み過去日への保険
// として残す。
function actualEventKey(seq, kind) {
  return `${seq}:${kind}`;
}
function filterConfirmedActualEvents(events, vehSeq, opts = {}) {
  const sorted = [...(events || [])]
    .filter((ev) => ev && Number.isFinite(ev.seq) &&
      Number.isFinite(ev.time) && (ev.kind === "arr" || ev.kind === "dep"))
    .sort((a, b) => a.seq - b.seq ||
      (a.kind === "arr" ? 0 : 1) - (b.kind === "arr" ? 0 : 1));
  const positionKeys = opts.positionConfirmedKeys || new Set();
  const kept = [];
  const withdrawnKeys = new Set();
  for (const ev of sorted) {
    const confirmed = !!opts.finished ||
      (Number.isFinite(vehSeq) && ev.seq < vehSeq) ||
      positionKeys.has(actualEventKey(ev.seq, ev.kind)) ||
      (ev.kind === "arr" && Number.isFinite(vehSeq) &&
        ev.seq === vehSeq && opts.vehStopped);
    if (confirmed) kept.push(ev);
    else withdrawnKeys.add(actualEventKey(ev.seq, ev.kind));
  }
  // 時刻順の整合。始発発車候補が次の確定実績より遅い場合は始発側を
  // 外し、それ以外は手前より早い候補を外す。外した候補は保留へ戻し、
  // フィードが実際の通過時刻へ修正すれば改めて実績化できる。
  const result = [];
  let start = 0;
  // 始発 seq が分からない場合は先頭候補を始発扱いしない
  // （途中停留所の実績を始発の巻き戻りとして外してしまうため）
  const originSeq = Number.isFinite(opts.originSeq) ? opts.originSeq : null;
  if (kept.length >= 2 && kept[0].seq === originSeq &&
      kept[0].kind === "dep" && kept[1].seq > originSeq &&
      kept[1].time < kept[0].time) {
    withdrawnKeys.add(actualEventKey(kept[0].seq, kept[0].kind));
    start = 1;
  }
  let maxTime = -Infinity;
  for (let i = start; i < kept.length; i++) {
    const ev = kept[i];
    if (ev.time < maxTime) {
      withdrawnKeys.add(actualEventKey(ev.seq, ev.kind));
    } else {
      result.push(ev);
      maxTime = ev.time;
    }
  }
  return { events: result, withdrawnKeys };
}
// 車両座標による通過裏取り。候補時刻の前後で、発車は停留所より
// 先、到着は停留所近くに車両があった場合だけ確定する。位置時刻が
// 候補から大きく離れている場合は使わない（古い座標で予測を
// 実績化しない）。
function positionConfirmedActualKeys(events, meta, mt, veh, vehSeq,
    terminusSeq) {
  const keys = new Set();
  if (!veh || !Number.isFinite(veh.latitude) ||
      !Number.isFinite(veh.longitude) ||
      !Number.isFinite(veh.positionTimestamp) ||
      !meta || !Array.isArray(meta.pts) || !mt) return keys;
  const point = [Math.round(veh.latitude * 100000),
    Math.round(veh.longitude * 100000)];
  const stopPtOf = (seq) => {
    const st = metaStopOf(mt, seq);
    return st && Number.isInteger(st[4]) && st[4] >= 0
      ? meta.pts[st[4]] : null;
  };
  const terminusPt = Number.isFinite(terminusSeq)
    ? stopPtOf(terminusSeq) : null;
  for (const ev of events || []) {
    if (Number.isFinite(vehSeq) && ev.seq < vehSeq) continue;
    const posTs = veh.positionTimestamp;
    if (posTs < ev.time - 120 || posTs > ev.time + 900) continue;
    const stopPt = stopPtOf(ev.seq);
    const nextPt = stopPtOf(ev.seq + 1);
    let confirmed = false;
    if (stopPt && nextPt &&
        earlyPseudoBeyond(point, stopPt, nextPt)) {
      confirmed = true; // 停留所より先へ進んでいる
    } else if (ev.kind === "arr" && stopPt &&
        haversineM(point[0], point[1], stopPt[0], stopPt[1]) <= 500) {
      confirmed = true; // 到着停留所の近くにいる
    } else if (terminusPt &&
        (ev.seq === terminusSeq || ev.seq === terminusSeq - 1) &&
        haversineM(point[0], point[1],
          terminusPt[0], terminusPt[1]) <= 500) {
      confirmed = true; // 終点近く＝ひとつ前を通過し終点へ着いた
    }
    if (confirmed) keys.add(actualEventKey(ev.seq, ev.kind));
  }
  return keys;
}
function normalizeBlobTripActuals(bt) {
  if (!bt.actuals || typeof bt.actuals !== "object") bt.actuals = {};
  if (!bt.arrivals || typeof bt.arrivals !== "object") bt.arrivals = {};
  if (!bt.pendActuals || typeof bt.pendActuals !== "object") {
    bt.pendActuals = {};
  }
  if (!bt.pendArrivals || typeof bt.pendArrivals !== "object") {
    bt.pendArrivals = {};
  }
  return bt;
}
// ブロブの実績・保留候補を裏取り済み実績と保留へ分け直す。
// 旧方式で予測が実績として入った当日分の修復と、便終了時の
// 保留昇格の両方に使う。追加の行読みは無く、メモリ内処理のみ。
function gateBlobTripActuals(bt, opts = {}) {
  if (!bt) return bt;
  normalizeBlobTripActuals(bt);
  const byKey = new Map();
  const collect = (src, kind, pending) => {
    for (const [seqStr, t] of Object.entries(src)) {
      const seq = Number(seqStr);
      if (!Number.isFinite(seq) || !Number.isFinite(t)) continue;
      const key = actualEventKey(seq, kind);
      // 保留側が最新候補。実績側に古い値が残っていても保留を優先し、
      // 裏取りできればその値で実績化、できなければ実績から外す。
      if (pending || !byKey.has(key)) {
        byKey.set(key, { seq, kind, time: t });
      }
    }
  };
  collect(bt.actuals, "dep", false);
  collect(bt.arrivals, "arr", false);
  collect(bt.pendActuals, "dep", true);
  collect(bt.pendArrivals, "arr", true);
  const vehSeq = Number.isFinite(opts.vehSeq) ? opts.vehSeq : bt.vehSeq;
  const gated = filterConfirmedActualEvents([...byKey.values()], vehSeq, {
    originSeq: opts.originSeq ?? null,
    finished: opts.finished ?? !!bt.terminus,
    vehStopped: bt.vehStatus === "STOPPED_AT",
    positionConfirmedKeys: opts.positionConfirmedKeys || new Set(),
  });
  bt.actuals = {};
  bt.arrivals = {};
  bt.pendActuals = {};
  bt.pendArrivals = {};
  for (const ev of gated.events) {
    (ev.kind === "arr" ? bt.arrivals : bt.actuals)[String(ev.seq)] =
      ev.time;
  }
  for (const key of gated.withdrawnKeys) {
    const ev = byKey.get(key);
    if (!ev) continue;
    (ev.kind === "arr" ? bt.pendArrivals : bt.pendActuals)[String(ev.seq)] =
      ev.time;
  }
  return bt;
}

// ---------- みなし早着（2026-12-19 ユーザー指示） ----------
// 公式フィードの実績・予測は遅れ0秒未満にならず定刻に張り付くため、
// 都市間・空港リムジンの降車専用停で早着・定刻前発車しても定刻
// 扱いになる。車両位置が停留所より先にある時刻 T は実際の通過
// より後なので、T を通過時刻とみなすと早着を過小評価する安全側に
// なる（みなし終点到着と同種で、現行の定刻扱いと真値の間に必ず
// 収まる）。補間までやると真値より早い側に出る可能性があるため
// せず、最初に「先」と判定できた位置記録の時刻そのものを使う。
// 判定条件（全て満たす場合のみ。誤判定すると安全側が崩れるため
// 厳しくする）:
// 1. フィード実績が定刻ちょうど（秒まで一致＝張り付けの証拠）で、
//    都市間・空港リムジンの降車専用停、終点・始発でない、
//    異常区間・巻き戻り・運休でない
// 2. 同一便IDの位置軌跡（車両番号経由の他便軌跡は使わない）で、
//    位置時刻 T が定刻より30秒以上早く、表示分でも負になる
// 3. 停留所→次停留所方向への射影が200m以上先、方向の余弦0.5以上、
//    次停留所までの距離が停留所間距離より150m以上縮んでいる
// 4. 直前の位置記録（180秒以内）ではまだ先でなく、2点間の推定
//    速度が120km/h以下（GPS飛び除外）
// 5. 前停留所の実績≦T、かつ次停留所の実績≧T（実績が取れている
//    場合。矛盾したらみなしを取り消す）。フィード実績が後から
//    定刻超へ修正された場合もみなしと由来区間を取り消す
// 巻き戻り検出にはみなし値を入れない（代表実績の生時刻で判定する）。
function earlyPseudoBeyond(point, stopPt, nextPt) {
  if (!point || !stopPt || !nextPt) return false;
  // 停留所を原点とする局所平面（m）へ変換して射影する
  const lat0 = stopPt[0] / 100000 * Math.PI / 180;
  const toXY = (pt) => [
    (pt[1] - stopPt[1]) / 100000 * 111320 * Math.cos(lat0),
    (pt[0] - stopPt[0]) / 100000 * 110540,
  ];
  const [vx, vy] = toXY(point);
  const [wx, wy] = toXY(nextPt);
  const wLen = Math.hypot(wx, wy);
  const vLen = Math.hypot(vx, vy);
  if (!(wLen > 0) || !(vLen > 0)) return false;
  const projection = (vx * wx + vy * wy) / wLen;
  const cosine = (vx * wx + vy * wy) / (vLen * wLen);
  if (projection < 200 || cosine < 0.5) return false;
  const stopNextDist = haversineM(stopPt[0], stopPt[1], nextPt[0], nextPt[1]);
  const pointNextDist = haversineM(point[0], point[1], nextPt[0], nextPt[1]);
  return pointNextDist <= stopNextDist - 150;
}
// 軌跡からみなし早着の位置時刻 T を探す。無ければ null。
// track: [[時刻, 緯度*100000, 経度*100000], ...]（時刻昇順）
function earlyPseudoTime(track, stopPt, nextPt, schedUnix, schedSec, dayStart) {
  if (!track || !track.length || !stopPt || !nextPt) return null;
  for (let i = 0; i < track.length; i++) {
    const p = track[i];
    const t = p[0];
    if (t > schedUnix - 30) break; // 以降は定刻30秒前より後
    // 表示分でも負になること（遅れ分が0に丸まらない）
    if (Math.floor((t - dayStart) / 60) >= Math.floor(schedSec / 60)) {
      continue;
    }
    if (!earlyPseudoBeyond([p[1], p[2]], stopPt, nextPt)) continue;
    // 最初に「先」と判定できた記録。直前記録が無い・180秒より
    // 離れている・直前も先だった・推定速度が速すぎる場合は、
    // 後続の記録では直前が「先」になってしまうため不採用で確定
    const prev = i > 0 ? track[i - 1] : null;
    if (!prev || t - prev[0] <= 0 || t - prev[0] > 180) return null;
    if (earlyPseudoBeyond([prev[1], prev[2]], stopPt, nextPt)) return null;
    const speedKmh = haversineM(prev[1], prev[2], p[1], p[2]) /
      (t - prev[0]) * 3.6;
    if (speedKmh > 120) return null;
    return t;
  }
  return null;
}
// みなし早着の対象区分か（都市間・空港リムジンのみ。一般路線は
// 停留所間隔が短く幾何判定が不安定なため対象外）
function earlyPseudoCategory(cat) {
  return cat === "intercity" || cat === "airport";
}
// 現在の観測・軌跡からみなし早着マップ {seq: 位置時刻} を決める。
// 既存のみなしは、実績がフィードから落ちただけでは取り消さない
// （未来修正・定刻超への修正・前後実績との矛盾・異常区間・
// 巻き戻り・運休・区分変更の場合だけ取り消す）。
function determineEarlyPseudo(e, meta, mt, events, rollbackSeqs,
    revisedKeys, opts, dayStart) {
  const originSeq = mt.s[0][0];
  const terminusSeq = mt.s[mt.s.length - 1][0];
  const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
  const result = {};
  if (e.canc || !earlyPseudoCategory(mt.cat)) return result;
  const arrBySeq = new Map();
  const repTimeBySeq = new Map();
  for (const ev of events) {
    if (ev.kind === "arr") arrBySeq.set(ev.seq, ev);
    const isRep = (ev.seq === terminusSeq || noPickup.has(ev.seq))
      ? ev.kind === "arr" : ev.kind === "dep";
    if (isRep && Number.isFinite(ev.time)) repTimeBySeq.set(ev.seq, ev.time);
  }
  const candidateSeqs = new Set();
  for (const seq of noPickup) {
    if (seq !== originSeq && seq !== terminusSeq) candidateSeqs.add(seq);
  }
  for (const seq of Object.keys(e.ep || {}).map(Number)) {
    candidateSeqs.add(seq);
  }
  let track = null;
  const getTrack = () => {
    if (track === null) {
      // 同一便IDの軌跡だけを使う（車両番号経由の他便軌跡は使わない）
      track = (opts && opts.posCtx && opts.id)
        ? opts.posCtx.getTrack(opts.id, e.op, null) : [];
    }
    return track;
  };
  for (const seq of [...candidateSeqs].sort((a, b) => a - b)) {
    if (!noPickup.has(seq) || seq === originSeq || seq === terminusSeq) {
      continue;
    }
    if (rollbackSeqs.has(seq)) continue;
    if (inAnomalyExclusion(seq, e.ans || [], terminusSeq)) continue;
    if (e.ep && Number.isFinite(e.ep[String(seq)]) &&
        anomalyStampExcludes(seq, e.ep[String(seq)], e.ans || [])) {
      continue;
    }
    const st = metaStopOf(mt, seq);
    const nextSt = metaStopOf(mt, seq + 1);
    if (!st || !nextSt) continue;
    const schedSec = st[2]; // 降車専用停の代表は到着
    const schedUnix = dayStart + schedSec;
    const arrEv = arrBySeq.get(seq);
    const existing = e.ep && Number.isFinite(e.ep[String(seq)])
      ? e.ep[String(seq)] : null;
    if (arrEv) {
      // 実績が定刻ちょうど（秒まで一致）でなければ張り付けでは
      // ない。定刻超へ修正された場合もここでみなしが外れる
      if (arrEv.time !== schedUnix || arrEv.delaySec !== 0) continue;
    } else if (revisedKeys && (revisedKeys.has(`${seq}:arr`) ||
        revisedKeys.has(`${seq}:dep`))) {
      continue; // 未来へ修正された（予測固定の撤回）
    } else if (existing === null) {
      continue; // 実績未観測の停留所には付けない
    }
    const prevTime = repTimeBySeq.get(seq - 1);
    const nextTime = repTimeBySeq.get(seq + 1);
    const contradicts = (t) =>
      (Number.isFinite(prevTime) && prevTime > t) ||
      (Number.isFinite(nextTime) && nextTime < t);
    if (existing !== null && !contradicts(existing)) {
      result[String(seq)] = existing;
      continue;
    }
    if (existing !== null) continue; // 前後実績と矛盾したら取り消す
    const stopPt = (Array.isArray(meta.pts) && Number.isInteger(st[4]) &&
      st[4] >= 0) ? meta.pts[st[4]] : null;
    const nextPt = (Array.isArray(meta.pts) &&
      Number.isInteger(nextSt[4]) && nextSt[4] >= 0)
      ? meta.pts[nextSt[4]] : null;
    const t = earlyPseudoTime(getTrack(), stopPt, nextPt,
      schedUnix, schedSec, dayStart);
    if (t === null || contradicts(t) ||
        anomalyStampExcludes(seq, t, e.ans || [])) continue;
    result[String(seq)] = t;
  }
  return result;
}

// 実績イベント列を要約へ反映する（毎回全件再評価）。
// events: [{ seq, kind: "arr"|"dep", delaySec, time }]（過去分のみ、
// delay 必須）。vehSeq: 車両の current_stop_sequence（無ければ null）。
// revisedKeys: 今回の観測で未来へ修正されたイベントの
// "seq:kind" 集合（予測固定の撤回。該当実績で作られた最大値・
// 最大増加は無効化して再計算する）。
// opts: { id, label, posCtx }（座標裏取り用。id は便ID、label は
// 車両番号、posCtx は makePosContext の戻り値。無ければ座標裏取りは
// しないが、記録済みの異常区間は粘着性により保持される）。
// 終点到着を直接観測したら true を返す。
function processRankingEvents(e, meta, mt, events, vehSeq, nowUnix,
    revisedKeys = null, opts = null) {
  e.r = mt.r; e.rr = mt.rr !== undefined ? mt.rr : null;
  e.o = mt.o; e.ot = mt.ot; e.d = mt.d; e.dt = mt.dt;
  e.of = mt.of !== undefined ? mt.of : null;
  e.cat = mt.cat !== undefined ? mt.cat : null;
  if (!mt.s || !mt.s.length) return false;
  const originSeq = mt.s[0][0];
  const terminusSeq = mt.s[mt.s.length - 1][0];
  // 降車専用停留所（pickup_type=1）の seq 集合。メタに np が無い
  // （旧 ranking.json）場合は降車専用なしとして扱う
  const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
  const excludedSeqs = new Set((mt.s || [])
    .filter((st) => rankingExcludedStop(meta.names[st[1]] ?? ""))
    .map((st) => st[0]));
  if (excludedSeqs.size) {
    if (e.md !== null && excludedSeqs.has(e.ms)) {
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
    }
    pruneIncSegments(e, (seg) => {
      const segStart = incSegStartSeq(seg, originSeq);
      const segEnd = incSegEndSeq(seg, originSeq);
      return excludedSeqs.has(segStart) || excludedSeqs.has(segEnd);
    });
    if (e.pv && excludedSeqs.has(e.pv.seq)) e.pv = null;
  }
  // 旧方式（到着・発車両方が候補）で蓄積された最大遅れが新方式の
  // 候補外（通常停の到着）なら無効化し、この観測の実績から作り直す。
  // フィードから消えた便は再評価されず旧値が残る
  if (e.mv !== 2) {
    if (e.md !== null && e.mk === "arr" && e.ms !== terminusSeq &&
        !noPickup.has(e.ms)) {
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
    }
    e.mv = 2;
  }
  // 同停留所は発車を先に判定する（同点は発車ラベルを残す）
  const ordered = [...events].sort((a, b) =>
    a.seq - b.seq || (a.kind === "dep" ? 0 : 1) - (b.kind === "dep" ? 0 : 1));
  const repBySeq = new Map(); // seq -> { name, min }（代表遅れ）
  // 旧ルールで蓄積された便は、新ルールで作り直す。旧ルールで
  // 捨てられていた実績（区間より前、区間の最後の停留所）や、汚染
  // された終点実績が最大値・最大増加に残っている可能性があるため、
  // 異常区間があった便は最大値・最大増加を無効化してこの観測の
  // 実績から再計算する。av=4（時間窓）の蓄積分は、実際の通過時刻が
  // 刻印されている実績まで異常扱いになっている可能性があるため、
  // 記録済み区間・終点無効化もいったん取り消して証拠必須の条件で
  // 再判定する。フィードから消えた便はここを通らず旧値が残る
  // （当日分の蓄積済み便は repairRankingAnomalyWindow がブロブから
  // 再判定して回復する。過去日の確定分は遡って再計算できない）。
  if (!(e.av >= 5)) {
    if (e.an || (e.ab !== null && e.ab !== undefined) ||
        (e.ans && e.ans.length) || e.tb) {
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
      resetRankingInc(e);
    }
    e.ans = [];
    e.tb = false;
    delete e.an;
    delete e.ab;
  }
  // 元データ異常の一時無効化対象日は av=7（2026-12-23 の
  // バスロケサーバー不調への特別処理。09:10までの一時無効化＋
  // 同日の一括刻印区間は区間末も除外。incidentExcludedSeqs
  // 参照）。通常日は av=8（異常区間だけを除外し、区間の最後の
  // 停留所は正常に戻った実績として数える。終点周りを除く。
  // 2026-12-26 ユーザー訂正で従来仕様へ戻した）
  const incident = rankingIncidentFor(meta && meta.serviceDate);
  const prevAv = e.av;
  e.av = incident ? 7 : 14;
  // 通過時刻の巻き戻り検出と、予測固定の撤回（未来へ修正された
  // イベント）への追随。巻き戻った停留所の実績と、未来へ修正された
  // 実績で作られた蓄積済みの最大値・最大増加は無効化し、この観測の
  // 残りの実績から作り直す（自己修復）。代表実績は最大遅れと同基準
  // （原則発車、降車専用停留所と終点は到着）で時刻が取れたもの。
  let rollbackReps = [];
  let rollbackSeqs = (() => {
    const repTime = new Map();
    for (const ev of ordered) {
      if (ev.seq < originSeq || ev.seq > terminusSeq) continue;
      if (excludedSeqs.has(ev.seq)) continue;
      const isRep = (ev.seq === terminusSeq || noPickup.has(ev.seq))
        ? ev.kind === "arr" : ev.kind === "dep";
      if (!isRep || ev.time === null || ev.time === undefined) continue;
      if (ev.seq === originSeq) {
        const proven = (vehSeq !== null && vehSeq !== undefined &&
            vehSeq > originSeq) ||
          !!(opts && (opts.blobActuals || opts.confirmedEvents));
        if (!proven) continue;
      }
      repTime.set(ev.seq, ev.time);
    }
    rollbackReps = [...repTime.entries()]
      .map(([seq, time]) => ({ seq, time }))
      .sort((a, b) => a.seq - b.seq);
    return detectRollbackSeqs(rollbackReps, originSeq);
  })();
  e.rb = [...rollbackSeqs].sort((a, b) => a - b);
  {
    const revisedSeqs = new Set();
    if (revisedKeys) {
      for (const key of revisedKeys) revisedSeqs.add(Number(key.split(":")[0]));
    }
    const resetMax = () => {
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
    };
    if (e.md !== null && e.ms !== null &&
        (rollbackSeqs.has(e.ms) ||
          (revisedKeys && revisedKeys.has(`${e.ms}:${e.mk}`)))) {
      resetMax();
    }
    // 同じ停留所・種別の実績が下方修正されていたら、単調更新で残った
    // 旧最大値も作り直す（予測固定が下方修正された場合の自己修復）
    if (e.md !== null && e.ms !== null) {
      const cur = ordered.find((ev) => ev.seq === e.ms && ev.kind === e.mk);
      const st = cur ? metaStopOf(mt, cur.seq) : null;
      if (cur && st) {
        const schedSec = cur.kind === "arr" ? st[2] : st[3];
        if (delayMinutes(schedSec, cur.delaySec) < e.md) resetMax();
      }
    }
    // 巻き戻り・未来修正に触れた同点区間だけを取り除く
    // （残る同点区間があれば最大増加は維持する）
    pruneIncSegments(e, (seg) => {
      const segStart = incSegStartSeq(seg, originSeq);
      const segEnd = incSegEndSeq(seg, originSeq);
      return (segStart !== null &&
          (rollbackSeqs.has(segStart) || revisedSeqs.has(segStart))) ||
        (segEnd !== null &&
          (rollbackSeqs.has(segEnd) || revisedSeqs.has(segEnd)));
    });
  }
  // 実績異常区間の検出と除外範囲の更新（観測のたびに再評価）。
  // 代表実績（発車、終点は到着）が取れていない停留所はランを切る
  // （スペース版と同方式。始発発車の確定待ちも同じく適用する）。
  // 記録した区間は現在の実績で再判定できない分だけ粘着し、
  // 現在の実績で証拠が再現しない区間は回復する（下記）。
  {
    const repTimeBySeq = new Map(); // seq -> {seq, time, sched, name}
    for (const ev of ordered) {
      if (ev.seq < originSeq || ev.seq > terminusSeq) continue;
      const isRep = ev.seq === terminusSeq ? ev.kind === "arr" : ev.kind === "dep";
      if (!isRep) continue;
      if (ev.time === null || ev.time === undefined) continue;
      if (ev.seq === originSeq) {
        const proven = (vehSeq !== null && vehSeq !== undefined && vehSeq > originSeq) ||
          !!(opts && (opts.blobActuals || opts.confirmedEvents));
        if (!proven) continue;
      }
      const st = metaStopOf(mt, ev.seq);
      if (!st) continue;
      repTimeBySeq.set(ev.seq, {
        seq: ev.seq, time: ev.time,
        sched: ev.seq === terminusSeq ? st[2] : st[3],
        name: meta.names[st[1]] ?? "",
        pt: (Array.isArray(meta.pts) && Number.isInteger(st[4]) &&
          st[4] >= 0) ? meta.pts[st[4]] : null,
      });
    }
    const reps = [...repTimeBySeq.values()].sort((a, b) => a.seq - b.seq);
    const repSchedOf = (seq) => {
      const st = metaStopOf(mt, seq);
      if (!st) return null;
      return seq === terminusSeq ? st[2] : st[3];
    };
    const nameOfSeq = (seq) => {
      const st = metaStopOf(mt, seq);
      return st ? (meta.names[st[1]] ?? "") : "";
    };
    const windowHits = (opts && opts.skipAnomalyDetection)
      ? [] : detectRankingAnomalies(reps, originSeq, terminusSeq);
    let coordHits = [];
    if (!(opts && opts.skipAnomalyDetection) && opts && opts.posCtx &&
        (coordinateCandidates(reps, terminusSeq).length ||
          lateTailStampCandidate(reps, terminusSeq))) {
      const track = opts.posCtx.getTrack(opts.id || null, e.op,
        opts.label || e.veh || null);
      coordHits = detectCoordinateAnomalies(reps, meta, mt, track,
        terminusSeq)
        .filter((hit) => !windowHits.some((w) =>
          hit.fs >= w.fs && hit.ts <= w.ts));
      // 終点付近の末尾群が遅れて刻印された形（detectLateTailStamp
      // 参照）。一括刻印の証拠の組が作れない形も含むため、
      // 位置証拠がある場合だけ座標裏取りとして追加する
      const lateTail = detectLateTailStamp(reps, meta, mt,
        track, terminusSeq);
      if (lateTail && !windowHits.some((w) =>
          lateTail.fs >= w.fs && lateTail.ts <= w.ts) &&
          !coordHits.some((w) =>
            lateTail.fs >= w.fs && lateTail.ts <= w.ts)) {
        coordHits.push(lateTail);
      }
    }
    if (incident) {
      // 一時無効化対象日（2026-12-23 特別処理）は、明らかに
      // 正常な実績だけを残してそれ以外を停留所単位で無効化する。
      // av=7 で記録済みの無効化範囲は、現在の
      // 実績で再判定できない停留所（フィードから落ちた手前停留所）
      // だけ引き継ぐ。現在の実績が取れていて、現在の検知
      // （一括刻印・座標裏取り・一時無効化）で除外されない停留所は
      // 回復させる（2026-12-23 修正。予測時刻が過ぎた時点で実績と
      // して数えた停留所に異常区間ラベルが付き、フィードが実際の
      // 通過時刻へ修正しても粘着性でラベルが残る事例への対応。
      // 実際の通過時刻を異常扱いしない原則を優先する）
      const dayStart = dayStartUnix(meta.serviceDate);
      const excluded = incidentExcludedSeqs(reps,
        [...windowHits, ...coordHits], incident, dayStart);
      if (prevAv >= 7) {
        for (const r of e.ans || []) {
          for (let seq = r.fs; seq <= r.ts; seq++) {
            if (repTimeBySeq.has(seq) || excluded.has(seq)) continue;
            excluded.add(seq);
            excluded.sources.set(seq,
              r.how === "stamp" || r.how === "pos" ? r.how
                : (r.src === "stamp" || r.src === "pos"
                  ? r.src : "incident"));
          }
        }
      }
      e.ans = incidentRangesFromExcluded(excluded, reps,
        nameOfSeq, repSchedOf);
      rollbackSeqs = detectRollbackSeqs(
        rollbackReps.filter((rep) =>
          !inAnomalyExclusion(rep.seq, e.ans, terminusSeq, rep.time)),
        originSeq);
      e.rb = [...rollbackSeqs].sort((a, b) => a - b);
      // 終点自体が無効化された便は終点到着実績も無効化する
      // （みなし終点到着で復活させない）。加えて、一括刻印・座標
      // 裏取り由来の区間が終点直前まで及んだ場合と、終点到着時刻
      // が刻印時刻から約3分以内の場合は、通常日と同じく終点実績
      // を無効化する（2026-12-23 修正。対象日でも午後の通常検知
      // には終点無効化を適用する。純粋な一時無効化由来の区間だけ
      // が手前にある便は、正常な終点実績を数える）
      const termRep0 = repTimeBySeq.get(terminusSeq);
      e.tb = excluded.has(terminusSeq) ||
        anomalyInvalidatesTerminus(e.ans, terminusSeq,
          termRep0 ? termRep0.time : null);
    } else {
      // 記録済み区間の回復（2026-12-23 修正）: 区間の全停留所の
      // 現在の実績が取れていて、現在の検知（一括刻印・座標裏取り）
      // で再現しない区間は取り消す。予測時刻が過ぎた時点で実績と
      // して数えた停留所にラベルが付き、フィードが実際の通過時刻へ
      // 修正しても粘着性で残る形を防ぐ（実際の通過時刻を異常扱い
      // しない原則）。実績がフィードから落ちて再判定できない区間は
      // 粘着性を維持する
      if (!(opts && opts.skipAnomalyDetection) && e.ans.length) {
        const hitsNow = [...windowHits, ...coordHits];
        // 区間の全停留所の現在の実績が取れている記録済み区間は、
        // 現在の検知結果で置き換える（重なる検知がある場合に旧区間
        // の範囲をそのまま残すと、暫定実績で付いた区間末や旧仕様で
        // 区間より前まで広げた範囲が、実績が実際の通過時刻へ修正
        // された後も粘着する。2026-12-26 修正。事例: 辻久保17:34発
        // は原口公民館・合志小前の実績が17:51・17:52へ修正された
        // 後も異常区間・除外のままだった）。座標裏取り由来の区間は
        // 位置記録で再判定できない観測では置き換えず粘着させる
        e.ans = e.ans.filter((r) => {
          if ((r.src === "pos" || r.how === "pos") &&
              !(opts && opts.posCtx)) return true;
          for (let seq = r.fs; seq <= r.ts; seq++) {
            if (!repTimeBySeq.has(seq)) return true;
          }
          return false;
        });
        if (!e.ans.length && !hitsNow.length) e.tb = false;
      }
      for (const hit of [...windowHits, ...coordHits]) {
      // 既記録の区間に包含される検知は粘着性によりそのまま。
      // 重なる区間は範囲を広げて1区間にまとめる。
      if (e.ans.some((r) => hit.fs >= r.fs && hit.ts <= r.ts)) continue;
      const same = e.ans.find((r) => hit.fs <= r.ts && hit.ts >= r.fs);
      if (same) {
        same.fs = Math.min(same.fs, hit.fs);
        same.ts = Math.max(same.ts, hit.ts);
        same.f = nameOfSeq(same.fs);
        same.t = nameOfSeq(same.ts);
        same.n = same.ts - same.fs + 1;
        same.tm = Math.min(same.tm, hit.tm);
        same.te = Math.max(same.te ?? same.tm, hit.te ?? hit.tm);
        if (hit.src === "stamp") same.src = "stamp";
        else if (!same.src) same.src = hit.src;
        const spFrom = repSchedOf(same.fs), spTo = repSchedOf(same.ts);
        if (spFrom !== null && spTo !== null) same.sp = spTo - spFrom;
      } else {
        e.ans.push(hit);
      }
      }
    }
    e.ans.sort((a, b) => a.fs - b.fs || (a.tm || 0) - (b.tm || 0));
    // 通常日は異常区間そのものだけを除外し、区間の最後の停留所は
    // 正常に戻った実績として数える（終点周りを除く。2026-12-26
    // ユーザー訂正で従来仕様へ戻した。2026-12-23 の一斉刻印は
    // バスロケサーバー不調による特別な事象で、同日分だけ一時
    // 無効化の仕組みで区間末まで除外する）。除外された実績は
    // 巻き戻り判定の基準からも外し、区間末を含む残りの実績で
    // 巻き戻りを判定し直す。一時無効化対象日は上で停留所単位に
    // 判定済み
    if (!incident && e.ans.length) {
      rollbackSeqs = detectRollbackSeqs(
        rollbackReps.filter((rep) =>
          !inAnomalyExclusion(rep.seq, e.ans, terminusSeq, rep.time)),
        originSeq);
      e.rb = [...rollbackSeqs].sort((a, b) => a - b);
    }
    // 終点到着実績の無効化（判定は anomalyInvalidatesTerminus と
    // terminusStampSuspect 参照。刻印時刻の車両位置判定を主とし、
    // 位置記録で判定できない場合だけ極端な形で判定する。
    // 2026-12-23 ユーザー指摘）。一時無効化対象日は上で
    // 再計算済みだが、ここでも同じ判定を通して漏れを防ぐ。
    // 終点の現在の実績が取れている場合は毎回再判定し、
    // フィードが終点実績を実際の到着時刻へ修正したら無効化を
    // 取り消して回復する（粘着ラベル回復と同方針）。実績が
    // フィードから落ちて再判定できない場合は粘着性を維持する。
    // ただし終点到着時刻が未来へ修正されて実績自体が撤回された
    // 場合と、車両がまだ終点手前にいる場合は、無効化すべき終点
    // 実績が存在しないため無効化も取り消す（2026-12-25 修正。
    // 到着予測時刻が過ぎて早刻印になり位置判定 away で無効化
    // された後、フィードが到着予測を未来へ修正して運行中に
    // 戻っても、終点実績無効化バッジだけが粘着していた事例への
    // 対応。異常区間が終点直前まで及んで根拠が残る場合は、
    // 終点実績が現れた時点で無効化できるよう保持し、表示側で
    // 運行中・実績なしの間はバッジを出さない）
    {
      const termRep = repTimeBySeq.get(terminusSeq);
      const prevRep = repTimeBySeq.get(terminusSeq - 1);
      let suspect = false;
      let verdict = "unknown";
      if (termRep && !rollbackSeqs.has(terminusSeq)) {
        const termSt = metaStopOf(mt, terminusSeq);
        const dayStart = dayStartUnix(meta.serviceDate);
        let prevSched = null, prevTime = null;
        if (prevRep && !rollbackSeqs.has(terminusSeq - 1) &&
            !inAnomalyExclusion(terminusSeq - 1, e.ans, terminusSeq,
              prevRep.time)) {
          const prevSt = metaStopOf(mt, terminusSeq - 1);
          if (prevSt) {
            const prevKind = noPickup.has(terminusSeq - 1)
              ? "arr" : "dep";
            const prevEv = ordered.find((ev) =>
              ev.seq === terminusSeq - 1 && ev.kind === prevKind &&
              Number.isFinite(ev.time));
            prevSched = prevKind === "arr" ? prevSt[2] : prevSt[3];
            prevTime = (prevEv ? prevEv.time : prevRep.time) - dayStart;
          }
        }
        if (termSt) {
          const termTime = termRep.time - dayStart;
          if (opts && opts.posCtx &&
              terminusPositionCheckWorth(prevSched, prevTime,
                termSt[2], termTime, !!e.tb)) {
            const track = opts.posCtx.getTrack(opts.id || null, e.op,
              opts.label || e.veh || null);
            verdict = terminusStampPositionVerdict(track,
              terminusStopPt(meta, mt, terminusSeq), termRep.time);
          }
          suspect = terminusStampSuspect(prevSched, prevTime,
            termSt[2], termTime,
            finalSegmentDistM(meta, mt, terminusSeq), verdict);
        }
      }
      const termWithdrawn = !!(revisedKeys &&
        revisedKeys.has(`${terminusSeq}:arr`));
      const termNotYet = !termRep &&
        ((Number.isFinite(vehSeq) && vehSeq < terminusSeq) ||
          // ブロブの各停実績から作り直す修復経路では、ブロブに
          // 終点実績が無ければ撤回済み・未到着として扱う
          !!(opts && opts.blobActuals));
      if ((termWithdrawn || termNotYet) &&
          !anomalyInvalidatesTerminus(e.ans, terminusSeq, null)) {
        e.tb = false;
      } else if (incident) {
        e.tb = !!e.tb || suspect;
      } else if (termRep && (prevRep || verdict !== "unknown")) {
        e.tb = anomalyInvalidatesTerminus(e.ans, terminusSeq,
          termRep.time) || suspect;
      } else if (!e.tb && e.ans.length) {
        e.tb = anomalyInvalidatesTerminus(e.ans, terminusSeq,
          termRep ? termRep.time : null);
      }
      // 無効化の由来。位置判定 away（刻印時刻に車両が終点近くに
      // おらず、到着前・回送後の刻印と分かる）だけ、みなし終点
      // 到着での復活を許す（2026-12-24 修正。到着前の早刻印では
      // 実到着が刻印より後で、無効化したままだと最大遅れが
      // 過小評価になる。みなし値は最後の観測と同区間観測最小
      // 所要時間の下限の大きい方で安全側）。判定不能で粘着
      // している分は由来を保持する
      if (!e.tb) e.tbHow = null;
      else if (verdict === "away") e.tbHow = "away";
      else if (verdict === "near") e.tbHow = null;
    }
    // 除外範囲内（または無効化した終点）の実績で作られた蓄積済みの
    // 最大値・最大増加は無効化し、この観測の除外範囲外の実績から
    // 作り直す（異常区間が確定する前の観測で汚染された分の自己修復。
    // 区間より前・後の実績で作られた分はそのまま保持する）
    const inAnomaly = (seq) =>
      inAnomalyExclusion(seq, e.ans, terminusSeq);
    if (e.md !== null && (inAnomaly(e.ms) ||
        (e.tb && e.ms === terminusSeq) ||
        (e.ms === null && e.ans.length))) {
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
    }
    if (e.ans.length || e.tb) {
      // 異常区間の除外範囲に触れた同点区間だけを取り除く
      // （区間を特定できない旧形式の区間は安全側で取り除く）
      pruneIncSegments(e, (seg) => {
        const segStart = incSegStartSeq(seg, originSeq);
        const segEnd = incSegEndSeq(seg, originSeq);
        return segEnd === null || segEnd === undefined ||
          inAnomaly(segStart) || inAnomaly(segEnd) ||
          (e.tb && segEnd === terminusSeq);
      });
    }
  }
  // みなし早着の判定と注入（2026-12-19 ユーザー指示）。異常区間・
  // 巻き戻りの判定は生の代表実績で済ませた後で行い、みなし値は
  // 巻き戻り検出には入れない。対象停留所の到着イベントを負遅れへ
  // 差し替え、発車イベントは抑止する（位置が先にあることは発車済み
  // を意味し、実際の発車遅れはみなし到着遅れ以下なので、定刻に
  // 張り付いた発車実績を残すと最大遅れが0に張り付いてしまう）。
  // みなしが付いた・外れた停留所に触れる蓄積済みの最大値・同点区間
  // は無効化し、この観測の実績から作り直す（由来区間の取り消し）。
  const epDayStart = meta && meta.serviceDate
    ? dayStartUnix(meta.serviceDate) : null;
  const newEp = epDayStart !== null
    ? determineEarlyPseudo(e, meta, mt,
        (opts && opts.candidateEvents) || ordered, rollbackSeqs,
        revisedKeys, opts, epDayStart)
    : (e.ep || {});
  {
    const oldEp = e.ep || {};
    const changedSeqs = new Set();
    for (const seq of new Set([...Object.keys(oldEp),
        ...Object.keys(newEp)])) {
      if (oldEp[seq] !== newEp[seq]) changedSeqs.add(Number(seq));
    }
    if (changedSeqs.size) {
      if (e.md !== null && changedSeqs.has(e.ms)) {
        e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
      }
      pruneIncSegments(e, (seg) => {
        const segStart = incSegStartSeq(seg, originSeq);
        const segEnd = incSegEndSeq(seg, originSeq);
        return (segStart !== null && changedSeqs.has(segStart)) ||
          (segEnd !== null && changedSeqs.has(segEnd));
      });
    }
    e.ep = Object.keys(newEp).length ? newEp : null;
  }
  const epBySeq = new Map(Object.entries(e.ep || {})
    .map(([seq, t]) => [Number(seq), t]));
  let termObs = false;
  for (const rawEv of ordered) {
    let ev = rawEv;
    if (epBySeq.has(ev.seq)) {
      if (ev.kind === "dep") continue; // 張り付いた発車実績は抑止
      const st0 = metaStopOf(mt, ev.seq);
      if (st0 && epDayStart !== null) {
        const t = epBySeq.get(ev.seq);
        ev = { ...ev, time: t,
          delaySec: t - (epDayStart + st0[2]) };
      }
    }
    // 始発到着・終点発車は運行範囲外
    if (ev.seq === originSeq && ev.kind === "arr") continue;
    if (ev.seq === terminusSeq && ev.kind === "dep") continue;
    if (ev.seq < originSeq || ev.seq > terminusSeq) continue;
    // 始発発車は通過裏取りで確定するまで数えない
    if (ev.seq === originSeq && ev.kind === "dep") {
      const proven = (vehSeq !== null && vehSeq !== undefined && vehSeq > originSeq) ||
        !!(opts && (opts.blobActuals || opts.confirmedEvents));
      if (!proven) continue;
    }
    // 巻き戻った終点到着は到着の直接観測とみなさない（みなし終点
    // 到着の対象に戻す）
    if (ev.seq === terminusSeq && ev.kind === "arr" &&
        !rollbackSeqs.has(ev.seq)) termObs = true;
    // 異常区間の範囲内の実績だけを最大遅れ・最大増加の計算から除外
    // する（区間の前後は通常どおり数える。終点到着の観測自体は
    // 運行終了判定のため上記で拾う）。無効化した終点到着実績も除外。
    // 巻き戻った停留所の実績も計算から除外する。
    if (rollbackSeqs.has(ev.seq)) continue;
    if (excludedSeqs.has(ev.seq)) continue;
    if (inAnomalyExclusion(ev.seq, e.ans, terminusSeq, ev.time)) continue;
    if (e.tb && ev.seq === terminusSeq && ev.kind === "arr") continue;
    const st = metaStopOf(mt, ev.seq);
    if (!st) continue; // 静的データに無い seq は名前・定刻が引けないため対象外
    const schedSec = ev.kind === "arr" ? st[2] : st[3];
    const stopName = meta.names[st[1]] ?? "";
    const min = delayMinutes(schedSec, ev.delaySec);
    // 最大遅れ候補: 原則発車実績のみ。降車専用停留所と終点では
    // 到着実績も候補（終点発車・始発到着は上で除外済み）
    if (ev.kind === "dep" || ev.seq === terminusSeq || noPickup.has(ev.seq)) {
      applyRankingEvent(e, ev.seq, ev.kind, ev.delaySec, schedSec, stopName);
    }
    // 最大増加の代表遅れ: 原則発車、降車専用停留所と終点は到着
    const isRep = (ev.seq === terminusSeq || noPickup.has(ev.seq))
      ? ev.kind === "arr" : ev.kind === "dep";
    if (isRep) repBySeq.set(ev.seq, { name: stopName, min, sched: schedSec,
      time: (ev.time === null || ev.time === undefined) ? null : ev.time });
  }
  // 終点到着の擬似実績用に、終点 seq と終点直前停留所の代表遅れを
  // 保持する（消失推定で終了した便の最大増加・終点区間判定に使う。
  // 異常区間内の代表は repBySeq に入らないため、区間が終点直前を
  // 含むようになったら保持分も消す）
  e.tsq = terminusSeq;
  {
    const prevRep = repBySeq.get(terminusSeq - 1);
    if (prevRep) {
      e.pv = { seq: terminusSeq - 1, name: prevRep.name,
        min: prevRep.min, sched: prevRep.sched,
        time: prevRep.time ?? null };
    } else if (rollbackSeqs.has(terminusSeq - 1) ||
        excludedSeqs.has(terminusSeq - 1) ||
        inAnomalyExclusion(terminusSeq - 1, e.ans, terminusSeq) ||
        (e.pv && Number.isFinite(e.pv.time) &&
          anomalyStampExcludes(e.pv.seq, e.pv.time, e.ans))) {
      e.pv = null;
    }
  }
  // 最大増加区間: 始発発車遅れ（定刻比）と隣接 seq の代表遅れ差を
  // 候補として競わせ、同点最大の区間を全て単調更新で保持する
  // （早い区間順。下方修正された区間だけを取り除く処理は
  // mergeIncCandidates 内）。
  if (repBySeq.size > 0 && originSeq < terminusSeq) {
    const dayStart = meta && meta.serviceDate
      ? dayStartUnix(meta.serviceDate) : null;
    const actualSecOf = (rep) => (rep && rep.time !== null &&
      rep.time !== undefined && dayStart !== null)
      ? rep.time - dayStart : null;
    const candidates = [];
    const originRep = repBySeq.get(originSeq);
    if (originRep) {
      candidates.push({ inc: originRep.min, from: null, to: originRep.name,
        origin: true, order: originSeq, schedSec: null,
        schedTime: originRep.sched, actualTime: actualSecOf(originRep) });
    }
    const seqs = [...repBySeq.keys()].sort((a, b) => a - b);
    for (let i = 1; i < seqs.length; i++) {
      const a = seqs[i - 1], b = seqs[i];
      if (b !== a + 1) continue; // 隣接でない区間は作らない
      const schedSec = repBySeq.get(b).sched - repBySeq.get(a).sched;
      candidates.push({ inc: repBySeq.get(b).min - repBySeq.get(a).min,
        from: repBySeq.get(a).name, to: repBySeq.get(b).name,
        origin: false, order: b,
        schedSec: schedSec >= 0 ? schedSec : null,
        schedTime: repBySeq.get(b).sched,
        actualTime: actualSecOf(repBySeq.get(b)) });
    }
    mergeIncCandidates(e, candidates);
  }
  return termObs;
}


// 運行中便の現在位置（次に停車するバス停・現在の遅れ分）を、直近の
// TripUpdate と車両位置から判定して entry へ保持する。
// - 次停留所: 通過済みでない最初の停留所。発車時刻を過ぎた停留所と
//   車両位置より手前の停留所は通過済み、到着済みで発車前の停留所
//   （停車中）と車両が停車中の停留所は「次」ではなくその次を指す。
//   通過（scheduleRelationship=1）停留所は飛ばす
// - 現在の遅れ分: 直近の通過済み停留所の実績 delay のみ（予測は使わない。
//   実績が無ければ null で遅れ分数を出さない）
// - 終点に到着済みで次停留所が無い場合は terminusArrived=true を返し、
//   呼び出し側で運行終了（運行中バッジなし）にする
function clearRankingPosition(e) { e.nx = null; e.cd = null; }
function updateRankingPosition(e, meta, mt, tu, veh, nowUnix, dayStart,
    confirmedKeys = null) {
  clearRankingPosition(e);
  if (!mt || !mt.s || !mt.s.length || tu.canceled) return { terminusArrived: false };
  const originSeq = mt.s[0][0];
  const terminusSeq = mt.s[mt.s.length - 1][0];
  const vehSeq = veh && veh.currentStopSequence !== null &&
    veh.currentStopSequence !== undefined ? veh.currentStopSequence : null;
  const vehStopped = !!veh && veh.currentStatus === 1;
  const plausible = (t) => t !== null && t !== undefined &&
    t >= dayStart - 3600 && t <= dayStart + 28 * 3600;
  let lastDelayMin = null; // 直近の通過済み停留所の実績 delay（分）
  let terminusArrived = false;
  for (const st of mt.s) {
    const seq = st[0];
    const u = tu.updates.get(seq);
    if (u && u.scheduleRelationship === 1) continue; // 通過停留所
    const arr = u && u.arrival ? u.arrival.time : null;
    const dep = u && u.departure ? u.departure.time : null;
    const arrDelay = u && u.arrival ? u.arrival.delay : null;
    const depDelay = u && u.departure ? u.departure.delay : null;
    // 予測時刻が過ぎただけでは到着・発車済みにしない。通過裏取り
    // （車両が先の停留所へ進んだ／座標で先・近くにいる）が取れた
    // 候補だけを実績として扱う。
    const confirmed = (kind) => !!confirmedKeys &&
      confirmedKeys.has(actualEventKey(seq, kind));
    const arrived = plausible(arr) && arr <= nowUnix && confirmed("arr");
    const departed = plausible(dep) && dep <= nowUnix && confirmed("dep");
    if (seq === terminusSeq && (arrived ||
        (vehSeq !== null && vehSeq >= terminusSeq && vehStopped))) {
      terminusArrived = true;
      break;
    }
    const passed = departed || (vehSeq !== null &&
      (seq < vehSeq || (seq === vehSeq && vehStopped && seq !== originSeq)));
    if (passed || (arrived && plausible(dep) && dep > nowUnix)) {
      // 通過済み／停車中: 裏取り済み実績 delay を直近値として控える。
      // 始発地の到着は実績にしない（発車実績のみ）
      if (departed && depDelay !== null && depDelay !== undefined && Math.abs(depDelay) <= 6 * 3600 &&
          !anomalyStampExcludes(seq, dep, e.ans || []) &&
          !inAnomalyExclusion(seq, e.ans || [], terminusSeq, dep)) {
        lastDelayMin = delayMinutes(st[3], depDelay);
      } else if (arrived && seq !== originSeq &&
          arrDelay !== null && arrDelay !== undefined && Math.abs(arrDelay) <= 6 * 3600 &&
          !anomalyStampExcludes(seq, arr, e.ans || []) &&
          !inAnomalyExclusion(seq, e.ans || [], terminusSeq, arr)) {
        lastDelayMin = delayMinutes(st[2], arrDelay);
      }
      continue;
    }
    // ここが次に停車するバス停。現在の遅れ分は直近の実績のみ
    e.nx = meta.names[st[1]] ?? "";
    e.cd = lastDelayMin;
    return { terminusArrived: false };
  }
  // 次停留所が無い。終点到着が確認できた場合だけ運行終了とみなす
  // （フィードが途中で切れている等、確認できない場合は位置不明のまま
  // 運行中バッジだけ残す）
  clearRankingPosition(e);
  return { terminusArrived };
}

// メタ未取得の間に seq と遅れだけ記録した分を、メタ取得後に補完する。
// 静的データに無い便（フィードのみの便）は補完できず p のまま残る
// （API には出さない）。補完した便数を返す。
function collapsePendingRanking(state, meta, nowUnix, blob = null) {
  if (!meta || meta.serviceDate !== state.serviceDate ||
      !Array.isArray(meta.names) || !meta.trips) return 0;
  let collapsed = 0;
  const posCtx = blob ? makePosContext(blob) : null;
  for (const [id, e] of Object.entries(state.entries)) {
    normalizeRankingEntry(e);
    if (!e.p) continue;
    const mt = meta.trips[id];
    if (!mt) continue;
    const events = [];
    const seqs = Object.keys(e.p).map(Number).sort((a, b) => a - b);
    for (const seq of seqs) {
      const rec = e.p[String(seq)];
      if (rec[0] !== null && rec[0] !== undefined) {
        events.push({ seq, kind: "arr", delaySec: rec[0], time: rec[2] ?? null });
      }
      if (rec[1] !== null && rec[1] !== undefined) {
        events.push({ seq, kind: "dep", delaySec: rec[1], time: rec[3] ?? null });
      }
    }
    // 旧方式で予測候補が p に残っていた場合も、時刻順が矛盾する
    // 候補は実績化しない
    const gated = filterConfirmedActualEvents(events, e.vs, {
      originSeq: mt.s[0][0], finished: true,
    });
    if (processRankingEvents(e, meta, mt, gated.events, e.vs, nowUnix,
        null,
        { id, posCtx, candidateEvents: events,
          confirmedEvents: true })) {
      e.termObs = true;
      e.fin = true;
    }
    e.run = !e.fin && !e.canc;
    e.p = null;
    collapsed++;
  }
  return collapsed;
}

// 1回分の観測をランキング状態へ反映する。accumulate と同じ feeds を使う。
// meta: ranking.json の内容（serviceDate が一致しない場合は無しとして扱う）
// 運休便・通過停留所は実績にしない。start_date が運行日と違う便は対象外。
// 鮮度切れ（ヘッダータイムスタンプが古い）フィードは、古い予測が
// 時刻経過で「実績」化するのを防ぐため蓄積に使わない。
function accumulateRanking(state, feeds, nowUnix, meta, blob = null) {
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
    collapsePendingRanking(state, metaOk, nowUnix, blob);
    // 終了済み便も含め、表示用フィールドを現在のメタに揃える
    refreshRankingDisplayFields(state, metaOk);
  }
  let anyTuOk = false;
  const posCtx = blob && blob.serviceDate === sd
    ? makePosContext(blob) : null;

  for (const op of OPERATORS) {
    const feed = feeds[op];
    if (!feed) continue;
    if (feed.tuOk) anyTuOk = true;
    const seen = new Set();
    if (feed.tuStale) {
      // 鮮度切れフィードでは現在位置を表示しない（古い位置を出さない）
      for (const e of Object.values(state.entries)) {
        if (e.op === op) { normalizeRankingEntry(e); clearRankingPosition(e); }
      }
    }
    if (!feed.tuStale) {
      for (const [rawId, tu] of feed.tripUpdates) {
        const startDate = tu.trip && tu.trip.startDate;
        if (startDate && startDate !== sd.replaceAll("-", "")) continue;
        const id = `${op}:${rawId}`;
        seen.add(id);
        const veh = feed.vpStale ? null : feed.vehicles.get(rawId);
        const vehSeq = veh && veh.currentStopSequence !== null &&
          veh.currentStopSequence !== undefined ? veh.currentStopSequence : null;
        const mt = metaOk ? metaOk.trips[id] : null;
        const terminusSeq = mt && mt.s && mt.s.length
          ? mt.s[mt.s.length - 1][0]
          : (tu.updates.size ? Math.max(...tu.updates.keys()) : null);
        const candidateEvents = [];
        const revisedKeys = new Set(); // 未来へ修正されたイベント
        let eta = null;
        const seqs = [...tu.updates.keys()].sort((a, b) => a - b);
        for (const seq of seqs) {
          const u = tu.updates.get(seq);
          // 終点到着予測（消失推定のゲート）。60秒以上動いたときだけ更新
          if (terminusSeq !== null && seq === terminusSeq) {
            const t = (u.arrival && u.arrival.time) ?? (u.departure && u.departure.time);
            if (plausible(t)) eta = t;
          }
          if (tu.canceled || u.scheduleRelationship === 1) continue; // 運休・通過
          for (const kind of ["arr", "dep"]) {
            const ev = kind === "arr" ? u.arrival : u.departure;
            const t = ev ? ev.time : null;
            if (plausible(t) && t > nowUnix) {
              // 未来へ修正された時刻は予測。過去に「実績」として
              // 固定した分があれば撤回対象にする（巻き戻り対策）
              revisedKeys.add(`${seq}:${kind}`);
              continue;
            }
            if (!plausible(t)) continue;
            // delay の無いイベントは数えない（スペース版と同方式）
            if (ev.delay === null || ev.delay === undefined) continue;
            if (Math.abs(ev.delay) > 6 * 3600) continue;
            const sched = t - ev.delay;
            if (sched < dayStart - 2 * 3600 || sched > dayStart + 32 * 3600) continue;
            candidateEvents.push({ seq, kind, delaySec: ev.delay, time: t });
          }
        }
        // 予測時刻が過ぎた候補だけでは実績にしない。通過裏取りと
        // 時刻順の整合が取れた候補だけをランキングへ入れる。
        // 裏取りできない候補は撤回対象として扱い、以前に実績化
        // していた最大値・最大増加があれば作り直す。
        const originSeq0 = mt && mt.s && mt.s.length ? mt.s[0][0] : null;
        const positionKeys = mt
          ? positionConfirmedActualKeys(candidateEvents, metaOk, mt, veh,
              vehSeq, terminusSeq)
          : new Set();
        const gated = filterConfirmedActualEvents(candidateEvents, vehSeq, {
          originSeq: originSeq0,
          vehStopped: !!veh && veh.currentStatus === 1,
          positionConfirmedKeys: positionKeys,
        });
        const events = gated.events;
        const confirmedKeys = new Set(events.map((ev) =>
          actualEventKey(ev.seq, ev.kind)));
        for (const key of gated.withdrawnKeys) revisedKeys.add(key);
        let e = state.entries[id];
        if (!e && !candidateEvents.length) continue; // 候補を1停も観測していない便は作らない
        if (!e) { e = emptyRankingEntry(op); state.entries[id] = e; }
        normalizeRankingEntry(e);
        // 終点到着時刻が未来へ修正されたら、到着の直接観測判定を
        // 撤回する（みなし終点到着用 lo の記録も再開できる）
        if (terminusSeq !== null &&
            revisedKeys.has(`${terminusSeq}:arr`) && e.termObs) {
          e.termObs = false;
          if (!e.canc) e.fin = false;
        }
        // 過去イベントがフィードから落ちていて再評価できない場合でも、
        // 未来へ修正された実績で作られた最大値・最大増加は撤回する
        if (e.md !== null && e.ms !== null &&
            revisedKeys.has(`${e.ms}:${e.mk}`)) {
          e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
        }
        {
          // 未来修正に触れた同点区間だけを撤回する
          const originSeq = mt && mt.s && mt.s.length ? mt.s[0][0] : null;
          const revisedSeqs = new Set(
            [...revisedKeys].map((k) => Number(k.split(":")[0])));
          pruneIncSegments(e, (seg) => {
            const segStart = incSegStartSeq(seg, originSeq);
            const segEnd = incSegEndSeq(seg, originSeq);
            return (segStart !== null && revisedSeqs.has(segStart)) ||
              (segEnd !== null && revisedSeqs.has(segEnd));
          });
        }
        if (!mt && e.p) {
          for (const key of revisedKeys) {
            const [seqStr, kind] = key.split(":");
            const rec = e.p[seqStr];
            if (rec) {
              const idx = kind === "arr" ? 0 : 1;
              rec[idx] = null; rec[idx + 2] = null;
            }
          }
        }
        if (vehSeq !== null) e.vs = vehSeq;
        if (veh && veh.vehicleLabel) e.veh = veh.vehicleLabel;
        if (eta !== null && (e.eta === null || Math.abs(eta - e.eta) >= 60)) e.eta = eta;
        // 最後に観測した運行中の時刻（擬似終点用）。新鮮な
        // trip_update（鮮度切れフィードはこのループ自体に入らない）に
        // 便がいて、運休でなく、終点到着を直接観測しておらず、
        // 終点到着予測より前だった観測だけを数える。時刻は観測時刻
        // ではなくフィード生成時刻（ヘッダー）を使い、実到着より
        // 後ろにならないようにする（遅れを過大評価しない安全側）。
        // 終点到着予測を過ぎてフィードに残っている便では更新しない
        // （到着後の残存を運行中と誤認しないため）。
        if (!tu.canceled && !e.termObs &&
            (eta === null || nowUnix < eta) &&
            !candidateEvents.some((ev) => terminusSeq !== null &&
              ev.seq === terminusSeq && ev.kind === "arr")) {
          const seenAt = Math.min(nowUnix,
            Number.isFinite(feed.tuHeaderTs) ? feed.tuHeaderTs : nowUnix);
          if (e.lo === null || seenAt > e.lo) {
            e.lo = seenAt;
          }
        }
        if (tu.canceled) {
          e.canc = true;
          if (!e.termObs) e.fin = true;
        } else {
          if (e.canc) { e.canc = false; e.fin = e.termObs; }
          // フィードに再出現したら消失推定は撤回する
          if (!e.termObs && !e.canc) e.fin = false;
        }
        if (events.length && !tu.canceled) {
          if (mt) {
            if (processRankingEvents(e, metaOk, mt, events, vehSeq, nowUnix,
                revisedKeys,
                { id, posCtx, candidateEvents, confirmedEvents: true })) {
              e.termObs = true;
              e.fin = true;
            }
          } else {
            // メタ未取得（または静的データに無い便）: seq と遅れ・時刻を
            // 毎回最新の観測値で記録し、メタ取得後に補完する。
            if (!e.p) e.p = {};
            for (const ev of events) {
              const key = String(ev.seq);
              const rec = e.p[key] || [null, null, null, null];
              const idx = ev.kind === "arr" ? 0 : 1;
              rec[idx] = ev.delaySec;
              rec[idx + 2] = ev.time;
              e.p[key] = rec;
            }
          }
        }
        // 現在位置（次停留所・現在の遅れ分）。終点到着済みで次停留所が
        // 無い便は運行終了とし、運行中バッジを付けない
        if (mt && !tu.canceled) {
          const pos = updateRankingPosition(e, metaOk, mt, tu, veh, nowUnix,
            dayStart, confirmedKeys);
          if (pos.terminusArrived) { e.termObs = true; e.fin = true; }
        } else {
          clearRankingPosition(e);
        }
        if (e.fin || e.canc) clearRankingPosition(e);
        e.run = !e.fin && !e.canc;
      }
    }
    // 車両だけの存在も消失推定を撤回する（鮮度切れの車両位置は使わない）
    if (!feed.vpStale) {
      for (const rawId of feed.vehicles.keys()) {
        if (feed.tripUpdates.has(rawId) && !feed.tuStale) continue;
        const id = `${op}:${rawId}`;
        seen.add(id);
        const e = state.entries[id];
        if (e) {
          normalizeRankingEntry(e);
          const vehOnly = feed.vehicles.get(rawId);
          if (vehOnly && vehOnly.vehicleLabel) e.veh = vehOnly.vehicleLabel;
          clearRankingPosition(e); // TripUpdate が無い間は位置を出さない
          if (e.fin && !e.termObs && !e.canc) e.fin = false;
          e.run = !e.fin && !e.canc;
        }
      }
    }
    // 消失推定: 両フィードから消え、終点到着予測を過ぎたら終了。
    // 車両位置が残っているだけでは運行中にしない（終点到着の直接
    // 観測・消失推定・運休でのみ終了する）。取得失敗の回は判定しない。
    if (feed.tuOk && feed.vpOk) {
      for (const [id, e] of Object.entries(state.entries)) {
        if (e.op !== op) continue;
        normalizeRankingEntry(e);
        if (!seen.has(id)) clearRankingPosition(e); // 消失便の位置は出さない
        if (e.fin || e.canc || seen.has(id)) continue;
        if (e.eta !== null && nowUnix >= e.eta) {
          e.fin = true;
          e.run = false;
          // 便終了で裏取りできた保留候補をブロブから昇格し、
          // ランキングへ反映する。時刻順が矛盾する候補は
          // 保留のまま未観測として残る。
          const mt2 = metaOk ? metaOk.trips[id] : null;
          const bt2 = blob && blob.serviceDate === sd && blob.trips
            ? blob.trips[id] : null;
          if (mt2 && bt2) {
            gateBlobTripActuals(bt2, { finished: true });
            const finEvents = [];
            for (const st of mt2.s) {
              for (const kind of ["arr", "dep"]) {
                const src = kind === "arr" ? bt2.arrivals : bt2.actuals;
                const t = src ? src[String(st[0])] : undefined;
                if (!Number.isFinite(t)) continue;
                const sched = kind === "arr" ? st[2] : st[3];
                finEvents.push({ seq: st[0], kind,
                  delaySec: t - (dayStart + sched), time: t });
              }
            }
            if (finEvents.length &&
                processRankingEvents(e, metaOk, mt2, finEvents, e.vs,
                  nowUnix, null,
                  { id, posCtx, candidateEvents: finEvents,
                    blobActuals: true })) {
              e.termObs = true;
            }
            e.fin = true;
            e.run = false;
          }
        }
      }
    }
  }

  if (anyTuOk) {
    if (state.startedAt === null) state.startedAt = nowUnix;
    state.updatedAt = nowUnix;
  }
  return { anyTuOk };
}

// 蓄積済み entry の巻き戻り修復（2026-12-14 追加）。
// 巻き戻り対策の追加前に蓄積され、既にフィードから消えた便は
// processRankingEvents の再評価を通らないため、各停実績ブロブから
// 巻き戻りを検出して entry を直す。最大値・最大増加が巻き戻り
// 停留所由来の場合だけブロブの実績から作り直し（delay の無い
// 実績もブロブにはあるため、汚染されていない便の最大値は触らない）、
// 終点が巻き戻った便は到着の直接観測判定を外してみなし終点到着の
// 対象に戻す。修復した便数を返す。
//
// 2027-01-02（av=14）: 予測時刻を実績にしない一般ルールへの
// 当日分修復もここで行う。ブロブの実績・保留候補を裏取り済み
// 実績と保留へ分け直し、av が古い entry は確定実績だけで
// 最大値・最大増加・異常区間・みなし終点を作り直す。当日ブロブが
// 残っている運行日だけが対象で、確定済み過去日は座標・車両 seq・
// 保留候補の由来が残っていないため遡及しない（巻き戻り注記と
// 最大値計算からの除外は従来どおり）。
function repairRankingRollbacks(state, meta, blob, nowUnix) {
  if (!state || !meta || meta.serviceDate !== state.serviceDate ||
      !meta.trips || !Array.isArray(meta.names) ||
      !blob || blob.serviceDate !== state.serviceDate || !blob.trips) {
    return 0;
  }
  const dayStart = dayStartUnix(state.serviceDate);
  let repaired = 0;
  for (const [id, bt] of Object.entries(blob.trips)) {
    const e = state.entries[id];
    const mt = meta.trips[id];
    if (!e || !mt || !mt.s || !mt.s.length) continue;
    normalizeRankingEntry(e);
    const originSeq = mt.s[0][0];
    const terminusSeq = mt.s[mt.s.length - 1][0];
    const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
    const incident = rankingIncidentFor(state.serviceDate);
    gateBlobTripActuals(bt, {
      originSeq,
      finished: !!(e.fin || bt.terminus),
    });
    if (!incident && (e.av ?? 0) < 14) {
      const gatedEvents = [];
      const candidateEvents = [];
      for (const st of mt.s) {
        for (const kind of ["arr", "dep"]) {
          const sched = kind === "arr" ? st[2] : st[3];
          const src = kind === "arr" ? bt.arrivals : bt.actuals;
          const pend = kind === "arr" ? bt.pendArrivals : bt.pendActuals;
          const t = src ? src[String(st[0])] : undefined;
          if (Number.isFinite(t) && t >= dayStart - 3600 &&
              t <= dayStart + 28 * 3600) {
            const ev = { seq: st[0], kind,
              delaySec: t - (dayStart + sched), time: t };
            gatedEvents.push(ev);
            candidateEvents.push(ev);
          }
          const pt = pend ? pend[String(st[0])] : undefined;
          if (Number.isFinite(pt) && pt >= dayStart - 3600 &&
              pt <= dayStart + 28 * 3600) {
            candidateEvents.push({ seq: st[0], kind,
              delaySec: pt - (dayStart + sched), time: pt });
          }
        }
      }
      const wasFin = e.fin;
      const wasCanc = e.canc;
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
      e.iM = null; e.iF = null; e.iT = null; e.iO = false;
      e.iS = null; e.iA = null; e.isg = null;
      e.pv = null; e.tsq = null; e.tb = null;
      e.ans = []; e.an = false; e.ep = null; e.rb = [];
      e.termObs = false;
      if (gatedEvents.length &&
          processRankingEvents(e, meta, mt, gatedEvents,
            bt.vehSeq ?? null, nowUnix, null,
            { id, label: e.veh || bt.vehLabel || null,
              posCtx: makePosContext(blob), blobActuals: true,
              candidateEvents })) {
        e.termObs = true;
      }
      e.av = 14;
      e.fin = wasFin || e.termObs;
      e.canc = wasCanc;
      e.run = !e.fin && !e.canc;
      repaired++;
      continue;
    }
    const reps = [];
    const events = [];
    for (const st of mt.s) {
      const seq = st[0];
      const repKind = (seq === terminusSeq || noPickup.has(seq))
        ? "arr" : "dep";
      for (const kind of ["arr", "dep"]) {
        const src = kind === "arr" ? bt.arrivals : bt.actuals;
        const t = src ? src[String(seq)] : undefined;
        if (!Number.isFinite(t) || t < dayStart - 3600 ||
            t > dayStart + 28 * 3600) continue;
        const sched = kind === "arr" ? st[2] : st[3];
        events.push({ seq, kind, delaySec: t - (dayStart + sched), time: t });
        if (kind === repKind) reps.push({ seq, time: t });
      }
    }
    // 異常区間で除外された実績は巻き戻り判定の基準にしない
    // （通常日は区間の最後の停留所は集計対象なので基準に使う。
    // 旧仕様 inv 区間・2026-12-23 特別処理の区間は区間末も
    // 除外されるため基準にしない。inAnomalyExclusion が両方を
    // 判定する）
    const rollbackSeqs = detectRollbackSeqs(
      reps.filter((r) =>
        !inAnomalyExclusion(r.seq, e.ans, terminusSeq, r.time)),
      originSeq);
    if (!rollbackSeqs.size) {
      if (e.rb && e.rb.length) e.rb = [];
      continue;
    }
    e.rb = [...rollbackSeqs].sort((a, b) => a - b);
    const maxContaminated = e.md !== null && rollbackSeqs.has(e.ms);
    const incContaminated = e.iM !== null &&
      normalizeIncSegs(e).some((seg) => {
        const segStart = incSegStartSeq(seg, originSeq);
        const segEnd = incSegEndSeq(seg, originSeq);
        return (segStart !== null && rollbackSeqs.has(segStart)) ||
          (segEnd !== null && rollbackSeqs.has(segEnd));
      });
    const terminusRollback = rollbackSeqs.has(terminusSeq);
    if (!maxContaminated && !incContaminated && !terminusRollback) continue;
    if (terminusRollback) e.termObs = false;
    if (maxContaminated || incContaminated) {
      const wasFin = e.fin;
      if (processRankingEvents(e, meta, mt, events,
          bt.vehSeq ?? null, nowUnix, null,
          { id, label: e.veh || bt.vehLabel || null,
            posCtx: makePosContext(blob), blobActuals: true })) {
        e.termObs = true;
      }
      // 終了判定は修復で戻さない（消失推定で終了した便はみなし
      // 終点到着の対象として終了のままにする）
      e.fin = wasFin || e.termObs;
      e.run = !e.fin && !e.canc;
    } else if (terminusRollback) {
      // 最大値・最大増加は汚染されていない。みなし終点到着の
      // guard 用に終点直前の実績時刻だけ補う
      const prev = reps.find((r) => r.seq === terminusSeq - 1);
      const prevStop = metaStopOf(mt, terminusSeq - 1);
      if (prev && prevStop && !rollbackSeqs.has(terminusSeq - 1)) {
        const kind = noPickup.has(terminusSeq - 1) ? "arr" : "dep";
        const sched = kind === "arr" ? prevStop[2] : prevStop[3];
        e.pv = { seq: terminusSeq - 1,
          name: meta.names[prevStop[1]] ?? "",
          min: delayMinutes(sched, prev.time - (dayStart + sched)),
          sched, time: prev.time };
      }
      e.tsq = terminusSeq;
    }
    repaired++;
  }
  return repaired;
}

// 異常区間の最後の停留所を数える新ルール（av=3、2026-12-16）の
// 蓄積済み当日分への補修。フィードに残っている便は
// processRankingEvents の再評価で作り直されるが、既にフィードから
// 消えた便は通らないため、各停実績ブロブから区間の最後の停留所
// （終点周りを除く）の代表実績を拾って最大遅れ・最大増加へ
// 単調に足す（既存の最大値は下げない）。最大増加は区間最後→次
// 停留所の区間だけが新たに候補になる（区間内側の隣接区間は
// 除外範囲をまたぐため作らない）。過去日の確定分はブロブが
// 残っていないため遡及できない。補修した便数を返す。
function repairRankingAnomalyLast(state, meta, blob, nowUnix) {
  if (!state || !meta || meta.serviceDate !== state.serviceDate ||
      !meta.trips || !Array.isArray(meta.names) ||
      !blob || blob.serviceDate !== state.serviceDate || !blob.trips) {
    return 0;
  }
  const dayStart = dayStartUnix(state.serviceDate);
  let repaired = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    normalizeRankingEntry(e);
    if ((e.av >= 3) || !e.ans || !e.ans.length) continue;
    const mt = meta.trips[id];
    const bt = blob.trips[id];
    if (!mt || !mt.s || !mt.s.length || !bt) continue;
    const originSeq = mt.s[0][0];
    const terminusSeq = mt.s[mt.s.length - 1][0];
    const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
    const repOf = (seq) => {
      const st = metaStopOf(mt, seq);
      if (!st) return null;
      const kind = (seq === terminusSeq || noPickup.has(seq))
        ? "arr" : "dep";
      const src = kind === "arr" ? bt.arrivals : bt.actuals;
      const t = src ? src[String(seq)] : undefined;
      if (!Number.isFinite(t) || t < dayStart - 3600 ||
          t > dayStart + 28 * 3600) return null;
      const sched = kind === "arr" ? st[2] : st[3];
      return { seq, kind, sched, time: t,
        name: meta.names[st[1]] ?? "",
        min: delayMinutes(sched, t - (dayStart + sched)) };
    };
    let touched = false;
    for (const range of e.ans) {
      if (!anomalyLastCounted(range, terminusSeq)) continue;
      const last = repOf(range.ts);
      if (!last) continue;
      if (inAnomalyExclusion(last.seq, e.ans.filter((r) => r !== range),
          terminusSeq)) continue;
      if (Array.isArray(e.rb) && e.rb.includes(last.seq)) continue;
      // 最大遅れ候補（降車専用停留所の到着・発車は代表のみで近似。
      // ブロブには発車実績も残るため発車も候補にする）
      const depSt = metaStopOf(mt, last.seq);
      const depT = bt.actuals ? bt.actuals[String(last.seq)] : undefined;
      if (depSt && Number.isFinite(depT) &&
          last.seq !== terminusSeq && last.seq !== originSeq) {
        applyRankingEvent(e, last.seq, "dep",
          depT - (dayStart + depSt[3]), depSt[3], last.name);
      }
      applyRankingEvent(e, last.seq, last.kind,
        last.time - (dayStart + last.sched), last.sched, last.name);
      touched = true;
      // 最大増加: 区間最後→次停留所（次が除外範囲・巻き戻りでない場合）。
      // 同点なら既存の同点区間に合流させる
      const next = repOf(range.ts + 1);
      if (next && !inAnomalyExclusion(next.seq, e.ans, terminusSeq) &&
          !(Array.isArray(e.rb) && e.rb.includes(next.seq)) &&
          !(e.tb && next.seq === terminusSeq)) {
        mergeIncCandidates(e, [{
          inc: next.min - last.min, from: last.name, to: next.name,
          origin: false, order: next.seq,
          schedSec: next.sched >= last.sched
            ? next.sched - last.sched : null,
          schedTime: next.sched, actualTime: next.time - dayStart,
        }]);
      }
    }
    e.av = Math.max(e.av || 0, 3);
    if (touched) repaired++;
  }
  return repaired;
}

// 一括刻印の証拠必須＋座標裏取り検知（av=5、2026-12-17 修正）と、
// 通常日は異常区間だけを除外して区間末を数える従来仕様への
// 復帰（av=8、2026-12-26 ユーザー訂正。av=6 の一斉刻印時刻
// までの無効化は 2026-12-23 のバスロケサーバー不調への特別
// 処理として同日分だけに限る）の、蓄積済み当日分への再判定。フィードに残っている便は
// processRankingEvents の再評価で再判定されるが、既にフィードから
// 消えた便は通らないため、各停実績ブロブと座標記録から再判定する。
// - 新たな異常区間が見つかった便は、ブロブの実績で作り直す
//   （最大値・最大増加が新たに除外される区間由来なら無効化して
//   再計算する処理は processRankingEvents 内）
// - av=5 より前の蓄積分で、証拠必須の条件では異常区間にならない
//   区間が記録されている便（時間窓・同一表示分で実際の通過時刻まで
//   異常扱いになった便）は、記録済み区間・終点無効化を取り消し、
//   最大値・最大増加をブロブの実績から作り直して回復する
// - 現在の各停実績で再判定できて現在の検知で再現しない記録済み
//   区間（予測固定後にフィードが実際の通過時刻へ修正した便等）も
//   同様に取り消して回復する（2026-12-23 修正）
// 座標の証拠は刻印時刻の後に届くこともあるため、av の版で
// 打ち切らず観測ごとに再判定する（候補パターンが無い便は代表実績の
// 走査だけで終わる）。過去日の確定分はブロブ・座標が残っていない
// ため遡及できない。修復した便数を返す。
function repairRankingAnomalyWindow(state, meta, blob, nowUnix) {
  if (!state || !meta || meta.serviceDate !== state.serviceDate ||
      !meta.trips || !Array.isArray(meta.names) ||
      !blob || blob.serviceDate !== state.serviceDate || !blob.trips) {
    return 0;
  }
  const dayStart = dayStartUnix(state.serviceDate);
  const posCtx = makePosContext(blob);
  // 元データ異常の一時無効化対象日（2026-12-23）は、av=7 未満の
  // 蓄積分を全便ブロブから作り直す（フィードから消えた便も含む。
  // 明らかに正常な実績の回復と、異常な遅れのまま残った最大値・
  // 最大増加の除去を同時に行うため、単調更新では直せない）。
  // 対象日以外・過去日の確定分には一切触れない
  const incident = rankingIncidentFor(state.serviceDate);
  let repaired = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    normalizeRankingEntry(e);
    const mt = meta.trips[id];
    const bt = blob.trips[id];
    if (!mt || !mt.s || !mt.s.length || !bt) continue;
    const terminusSeq = mt.s[mt.s.length - 1][0];
    const reps = [];
    for (const st of mt.s) {
      const seq = st[0];
      const kind = seq === terminusSeq ? "arr" : "dep";
      const src = kind === "arr" ? bt.arrivals : bt.actuals;
      const t = src ? src[String(seq)] : undefined;
      if (!Number.isFinite(t) || t < dayStart - 3600 ||
          t > dayStart + 28 * 3600) continue;
      reps.push({ seq, time: t,
        sched: kind === "arr" ? st[2] : st[3],
        name: meta.names[st[1]] ?? "",
        pt: (Array.isArray(meta.pts) && Number.isInteger(st[4]) &&
          st[4] >= 0) ? meta.pts[st[4]] : null });
    }
    const incidentRepair = !!incident && !(e.av >= 7);
    if (reps.length < 2 && !incidentRepair) {
      if (!e.ans || !e.ans.length) e.av = incident ? 7 : 14;
      continue;
    }
    const hits = detectRankingAnomalies(reps, mt.s[0][0], terminusSeq);
    // 軌跡の復号は座標裏取り候補がある便と、終点刻印の位置判定が
    // 必要な便（terminusPositionCheckWorth 参照）だけに限る
    const termRep0 = reps.find((r) => r.seq === terminusSeq);
    const prevRep0 = reps.find((r) => r.seq === terminusSeq - 1);
    const termSt0 = metaStopOf(mt, terminusSeq);
    const prevSt0 = metaStopOf(mt, terminusSeq - 1);
    const noPickup0 = new Set(Array.isArray(mt.np) ? mt.np : []);
    const prevSched0 = prevRep0 && prevSt0
      ? (noPickup0.has(terminusSeq - 1) ? prevSt0[2] : prevSt0[3])
      : null;
    const prevTime0 = prevRep0
      ? ((noPickup0.has(terminusSeq - 1) && bt.arrivals &&
          Number.isFinite(bt.arrivals[String(terminusSeq - 1)]))
        ? bt.arrivals[String(terminusSeq - 1)] : prevRep0.time) -
        dayStart
      : null;
    const needTerminusTrack = !!(termRep0 && termSt0 &&
      terminusPositionCheckWorth(prevSched0, prevTime0, termSt0[2],
        termRep0.time - dayStart, !!e.tb));
    const track = (coordinateCandidates(reps, terminusSeq).length ||
        needTerminusTrack ||
        lateTailStampCandidate(reps, terminusSeq))
      ? posCtx.getTrack(id, e.op, e.veh || bt.vehLabel || null) : [];
    for (const hit of detectCoordinateAnomalies(reps, meta, mt, track,
        terminusSeq)) {
      if (!hits.some((w) => hit.fs >= w.fs && hit.ts <= w.ts)) {
        hits.push(hit);
      }
    }
    // 終点付近の末尾群が遅れて刻印された形（detectLateTailStamp
    // 参照）。フィードから消えた便も当日ブロブと座標記録から
    // 再判定して修復する
    const lateTail = detectLateTailStamp(reps, meta, mt,
      track, terminusSeq);
    if (lateTail && !hits.some((w) =>
        lateTail.fs >= w.fs && lateTail.ts <= w.ts)) {
      hits.push(lateTail);
    }
    hits.sort((a, b) => a.fs - b.fs || a.ts - b.ts);
    const oldAns = Array.isArray(e.ans) ? e.ans : [];
    const hasNew = hits.some((hit) =>
      !oldAns.some((r) => hit.fs >= r.fs && hit.ts <= r.ts));
    // 旧条件で記録された区間のうち、証拠必須の再判定で再現しない
    // ものは、実際の通過時刻まで異常扱いになった区間として取り消す。
    // 加えて2026-12-23 修正: 現在の各停実績で再判定できて、現在の
    // 検知（一括刻印・座標裏取り。一時無効化対象日は一時無効化も
    // 含む）で除外されない停留所を含む記録済み区間は、フィードが
    // 実際の通過時刻へ修正した後の粘着ラベルとして取り消し、
    // 最大値・最大増加をブロブから作り直す。実績が取れていない
    // 停留所だけの区間は再判定できないため粘着性を維持する。
    // 追加の行読みは無く、読み込み済みブロブ・メタのメモリ内処理
    // のみ（rows_read 影響なし）
    const repSeqs = new Set(reps.map((r) => r.seq));
    // 現在の実績で再判定できる記録済み区間が、現在の検知区間と
    // 一致しない場合は粘着ラベルとして作り直す（2026-12-26
    // 修正。旧仕様で区間より前まで広げた範囲と、暫定実績で付いた
    // 区間末が実績修正後も残る形への対応。av=6 の inv 付き区間も
    // 現在の検知区間と一致しないため、通常日の従来仕様
    // （区間末を数える）へここで作り直される）
    const expectedAns = incident ? null
      : mergeAnomalyRanges(hits,
        (seq) => {
          const st = metaStopOf(mt, seq);
          return st ? (meta.names[st[1]] ?? "") : "";
        },
        (seq) => {
          const st = metaStopOf(mt, seq);
          return st ? (seq === terminusSeq ? st[2] : st[3]) : null;
        });
    const ansMismatch = !!expectedAns && oldAns.length > 0 &&
      oldAns.every((r) => {
        for (let seq = r.fs; seq <= r.ts; seq++) {
          if (!repSeqs.has(seq)) return false;
        }
        return true;
      }) &&
      JSON.stringify(oldAns.map((r) =>
        [r.fs, r.ts, r.inv ?? null, r.src ?? null])) !==
      JSON.stringify(expectedAns.map((r) =>
        [r.fs, r.ts, r.inv ?? null, r.src ?? null]));
    const incidentExcluded = incident && oldAns.length
      ? incidentExcludedSeqs(reps, hits, incident, dayStart) : null;
    const hasStale = oldAns.some((r) => {
      if (!(e.av >= 5) &&
          !hits.some((h) => r.fs >= h.fs && r.ts <= h.ts)) return true;
      if (incidentExcluded) {
        for (let seq = r.fs; seq <= r.ts; seq++) {
          if (repSeqs.has(seq) && !incidentExcluded.has(seq)) {
            return true;
          }
        }
        return false;
      }
      for (let seq = r.fs; seq <= r.ts; seq++) {
        if (!repSeqs.has(seq)) return false;
      }
      return ansMismatch ||
        !hits.some((h) => h.fs <= r.ts && h.ts >= r.fs);
    });
    // 由来（how）が無い旧形式の区間は一度作り直して、一括刻印・
    // 座標裏取り由来と一時無効化由来を出し分ける（2026-12-23 修正。
    // 午後の通常検知に朝の一時措置の説明文が出ていたため）
    const hasOldHow = !!incident &&
      oldAns.some((r) => r.how === undefined);
    const termRep = reps.find((r) => r.seq === terminusSeq);
    const prevRep = reps.find((r) => r.seq === terminusSeq - 1);
    // 終点刻印が回送・入庫時の測定とみられる形も終点無効化の
    // 根拠にする。刻印時刻の車両位置判定を主とし、位置記録で
    // 判定できない場合だけ極端な形で判定する（2026-12-23
    // ユーザー指摘。terminusStampSuspect 参照）。ひとつ前が
    // 異常区間・巻き戻りで除外されている場合は極端な形を
    // 適用しないが、位置判定 "away" はひとつ前の状態によらず
    // 根拠になる
    let lateTerminusSuspect = false;
    let termVerdict = "unknown";
    if (termRep &&
        !(Array.isArray(e.rb) && e.rb.includes(terminusSeq))) {
      const verdict = termVerdict = needTerminusTrack
        ? terminusStampPositionVerdict(track,
            terminusStopPt(meta, mt, terminusSeq), termRep.time)
        : "unknown";
      const prevUsable = !!(prevRep &&
        !(Array.isArray(e.rb) && e.rb.includes(terminusSeq - 1)) &&
        !inAnomalyExclusion(terminusSeq - 1, hits, terminusSeq,
          prevRep.time));
      lateTerminusSuspect = terminusStampSuspect(
        prevUsable ? prevSched0 : null,
        prevUsable ? prevTime0 : null,
        termSt0 ? termSt0[2] : null, termRep.time - dayStart,
        finalSegmentDistM(meta, mt, terminusSeq), verdict);
    }
    const tbJustified = anomalyInvalidatesTerminus(hits, terminusSeq,
      termRep ? termRep.time : null) || lateTerminusSuspect;
    const tbStale = !(e.av >= 5) && !!e.tb && !tbJustified;
    // 終点無効化の付け漏れ・付け過ぎの修復（2026-12-23 修正）。
    // 一時無効化対象日は終点自体が無効化された場合だけ tb を
    // 立てていたため、午後に一括刻印区間が終点直前まで及んだ便
    // （産交5 松島14:10発→本渡バスセンター15:16着、seq30〜52が
    // 15:56:10一斉刻印・終点15:58:10で最大遅れ42分）で終点実績
    // が残っていた。区間自体は正しく記録済みで新規検知・粘着
    // ラベルにも触れないため、tb の不整合自体を修復条件にする。
    // フィードから消えた便もブロブから作り直して直す。逆に
    // 対象日で根拠が再現しない tb は、現在の実績で再判定できる
    // 場合に限り取り消して回復する（粘着ラベル回復と同方針）
    const hasTbMismatch =
      (tbJustified && (!e.tb || e.ms === terminusSeq ||
        (termVerdict === "away" && e.tbHow !== "away"))) ||
      (!!e.tb && !!termRep && (!!prevRep || termVerdict === "near") &&
        !tbJustified &&
        !(incidentExcluded && incidentExcluded.has(terminusSeq))) ||
      // 終点実績がブロブに無い（未来へ修正されて撤回された／
      // まだ到着していない）のに無効化だけ残っている分も直す
      // （2026-12-25 修正。運行中なのに終点実績無効化バッジが
      // 付く事例。異常区間が終点直前まで及んで根拠が残る場合は
      // tbJustified 側で保持する）
      (!!e.tb && !termRep && !tbJustified &&
        !(incidentExcluded && incidentExcluded.has(terminusSeq)));
    // av=8 より前の通常日蓄積分で異常区間がある便は、当日ブロブ
    // から再判定して最大値・最大増加を作り直す（av=6 の一斉刻印
    // 時刻までの無効化で除外されていた区間末・後続実績を回復
    // させる。フィードから消えた便もここで修復する。過去日の
    // 確定分はブロブが残っていないため遡及できない）
    const hasInv = !incident && !(e.av >= 8) &&
      (hits.length > 0 || oldAns.length > 0);
    const hasExcludedStop = !incident && !(e.av >= 9) &&
      (rankingExcludedStop(e.mn) ||
        normalizeIncSegs(e).some((seg) =>
          rankingExcludedStop(seg[2]) || rankingExcludedStop(seg[3])));
    e.av = incident ? 7 : 14;
    if (!hasNew && !hasStale && !tbStale && !hasInv &&
        !incidentRepair && !hasOldHow && !hasTbMismatch &&
        !hasExcludedStop) continue;
    const events = [];
    for (const st of mt.s) {
      const seq = st[0];
      for (const kind of ["arr", "dep"]) {
        const src = kind === "arr" ? bt.arrivals : bt.actuals;
        const t = src ? src[String(seq)] : undefined;
        if (!Number.isFinite(t) || t < dayStart - 3600 ||
            t > dayStart + 28 * 3600) continue;
        const sched = kind === "arr" ? st[2] : st[3];
        events.push({ seq, kind, delaySec: t - (dayStart + sched), time: t });
      }
    }
    const wasFin = e.fin;
    if (hasStale || tbStale || incidentRepair || hasOldHow) {
      // 誤って異常扱いになった区間を取り消し、除外されていた実績を
      // 含めて最大値・最大増加を作り直す（単調更新のままでは
      // 回復しないため、ここでいったん無効化する）。一時無効化
      // 対象日も、明らかに正常な実績の回復と異常な最大値の除去を
      // 同時に行うため全便作り直す
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
      resetRankingInc(e);
      e.ans = [];
      e.tb = false;
      e.rb = [];
      e.ep = null;
      e.pv = null;
    } else if (hasTbMismatch) {
      // 終点無効化の付け漏れ・付け過ぎだけを直す場合は、記録済み
      // 区間（再判定できない停留所の粘着分を含む）は残したまま
      // 最大値・最大増加だけ作り直す
      e.md = null; e.ms = null; e.mn = null; e.msc = null; e.mk = null;
      resetRankingInc(e);
      e.pv = null;
    }
    if (processRankingEvents(e, meta, mt, events, bt.vehSeq ?? null,
        nowUnix, null,
        { id, label: e.veh || bt.vehLabel || null, posCtx,
          blobActuals: true })) {
      e.termObs = true;
    }
    // 終了判定は修復で戻さない（消失推定で終了した便はみなし
    // 終点到着の対象として終了のままにする）
    e.fin = wasFin || e.termObs;
    e.run = !e.fin && !e.canc;
    repaired++;
  }
  return repaired;
}

// 同点最大区間を全て保持する新方式（iv=2、2026-12-16）の
// 蓄積済み当日分への補修。この機能の追加前に蓄積された便は先頭
// 区間しか保持していないため、各停実績ブロブから代表遅れを再構成し、
// 現在の最大増加と同点の区間だけを合流させる（最大増加自体は
// 上げも下げもしない。ブロブには delay の無い実績も含まれるため、
// 最大値を新たに作ることはしない）。異常区間・巻き戻り・無効化
// 終点の除外と始発発車の確定判定は通常の再評価と揃える。
// 対象は iv が2でない便だけとし、補修後は iv=2 にして毎回の
// 観測で繰り返さない（追加後に生じた同点区間は通常の再評価で
// 合流する）。過去日の確定分はブロブが残っていないため遡及できず、
// 先頭区間だけの表示のままになる。補修した便数を返す。
function repairRankingIncTies(state, meta, blob, nowUnix) {
  if (!state || !meta || meta.serviceDate !== state.serviceDate ||
      !meta.trips || !Array.isArray(meta.names) ||
      !blob || blob.serviceDate !== state.serviceDate || !blob.trips) {
    return 0;
  }
  const dayStart = dayStartUnix(state.serviceDate);
  let repaired = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    normalizeRankingEntry(e);
    if (e.iv === 2) continue;
    e.iv = 2;
    if (e.iM === null || e.iM === undefined || e.iM <= 0) continue;
    const mt = meta.trips[id];
    const bt = blob.trips[id];
    if (!mt || !mt.s || !mt.s.length || !bt) continue;
    const originSeq = mt.s[0][0];
    const terminusSeq = mt.s[mt.s.length - 1][0];
    const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
    const repBySeq = new Map();
    for (const st of mt.s) {
      const seq = st[0];
      const kind = (seq === terminusSeq || noPickup.has(seq))
        ? "arr" : "dep";
      const src = kind === "arr" ? bt.arrivals : bt.actuals;
      const t = src ? src[String(seq)] : undefined;
      if (!Number.isFinite(t) || t < dayStart - 3600 ||
          t > dayStart + 28 * 3600) continue;
      const sched = kind === "arr" ? st[2] : st[3];
      repBySeq.set(seq, { seq, name: meta.names[st[1]] ?? "", sched,
        time: t, min: delayMinutes(sched, t - (dayStart + sched)) });
    }
    const rollbackSeqs = detectRollbackSeqs(
      [...repBySeq.values()]
        .filter((r) =>
          !inAnomalyExclusion(r.seq, e.ans, terminusSeq, r.time))
        .map((r) => ({ seq: r.seq, time: r.time })),
      originSeq);
    for (const seq of Array.isArray(e.rb) ? e.rb : []) {
      const rep = repBySeq.get(seq);
      if (rep && inAnomalyExclusion(rep.seq, e.ans, terminusSeq,
          rep.time)) continue;
      rollbackSeqs.add(seq);
    }
    const usable = (rep) => rep && !rollbackSeqs.has(rep.seq) &&
      !anomalyStampExcludes(rep.seq, rep.time, e.ans) &&
      !inAnomalyExclusion(rep.seq, e.ans || [], terminusSeq, rep.time) &&
      !(e.tb && rep.seq === terminusSeq);
    const candidates = [];
    const originRep = repBySeq.get(originSeq);
    if (usable(originRep)) {
      const proven = (bt.vehSeq !== null && bt.vehSeq !== undefined &&
          bt.vehSeq > originSeq) ||
        nowUnix >= Math.floor(originRep.time / 60) * 60 + 60;
      if (proven) {
        candidates.push({ inc: originRep.min, from: null,
          to: originRep.name, origin: true, order: originSeq,
          schedSec: null, schedTime: originRep.sched,
          actualTime: originRep.time - dayStart });
      }
    }
    const seqs = [...repBySeq.keys()].sort((a, b) => a - b);
    for (let i = 1; i < seqs.length; i++) {
      const a = seqs[i - 1], b = seqs[i];
      if (b !== a + 1) continue;
      const fromRep = repBySeq.get(a), toRep = repBySeq.get(b);
      if (!usable(fromRep) || !usable(toRep)) continue;
      if (a === originSeq && !candidates.some((c) => c.origin)) {
        continue; // 始発発車が未確定なら始発を始点とする区間も作らない
      }
      const schedSec = toRep.sched - fromRep.sched;
      candidates.push({ inc: toRep.min - fromRep.min,
        from: fromRep.name, to: toRep.name, origin: false, order: b,
        schedSec: schedSec >= 0 ? schedSec : null,
        schedTime: toRep.sched, actualTime: toRep.time - dayStart });
    }
    const before = normalizeIncSegs(e).length;
    mergeIncCandidates(e,
      candidates.filter((c) => c.inc === e.iM));
    if (e.iSegs.length > before) repaired++;
  }
  return repaired;
}

// みなし早着の蓄積済み当日分への適用・再判定（2026-12-19 追加）。
// フィードに残っている便は processRankingEvents の再評価で付くが、
// 既にフィードから消えた便や、この機能のデプロイ前に終了した便は
// 通らないため、各停実績ブロブと座標記録から再判定する（実装当日
// 分はブロブが残っている間に遡って付く。過去日は座標軌跡が
// 残っていないため遡及できない）。対象は都市間・空港リムジンで、
// 定刻ちょうどの降車専用停実績がある便と、既にみなしが付いている
// 便（取り消し判定のため）だけに絞り、座標軌跡の復号もその便
// についてだけ行う。修復した便数を返す。
function repairRankingEarlyPseudo(state, meta, blob, nowUnix) {
  if (!state || !meta || meta.serviceDate !== state.serviceDate ||
      !meta.trips || !Array.isArray(meta.names) ||
      !blob || blob.serviceDate !== state.serviceDate || !blob.trips) {
    return 0;
  }
  const dayStart = dayStartUnix(state.serviceDate);
  const posCtx = makePosContext(blob);
  let repaired = 0;
  for (const [id, e] of Object.entries(state.entries)) {
    normalizeRankingEntry(e);
    const mt = meta.trips[id];
    const bt = blob.trips[id];
    if (!mt || !mt.s || !mt.s.length || !bt) continue;
    if (!earlyPseudoCategory(mt.cat) && !e.ep) continue;
    const originSeq = mt.s[0][0];
    const terminusSeq = mt.s[mt.s.length - 1][0];
    const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
    const events = [];
    let hasPinnedCandidate = false;
    for (const st of mt.s) {
      const seq = st[0];
      for (const kind of ["arr", "dep"]) {
        const src = kind === "arr" ? bt.arrivals : bt.actuals;
        const t = src ? src[String(seq)] : undefined;
        if (!Number.isFinite(t) || t < dayStart - 3600 ||
            t > dayStart + 28 * 3600) continue;
        const sched = kind === "arr" ? st[2] : st[3];
        events.push({ seq, kind, delaySec: t - (dayStart + sched),
          time: t });
        if (kind === "arr" && noPickup.has(seq) &&
            seq !== originSeq && seq !== terminusSeq &&
            t === dayStart + sched) {
          hasPinnedCandidate = true;
        }
      }
    }
    if (!hasPinnedCandidate && !e.ep) continue;
    const before = JSON.stringify(e.ep || null);
    const wasFin = e.fin;
    if (processRankingEvents(e, meta, mt, events, bt.vehSeq ?? null,
        nowUnix, null, { id, posCtx, blobActuals: true })) {
      e.termObs = true;
    }
    // 終了判定は修復で戻さない（消失推定で終了した便はみなし
    // 終点到着の対象として終了のままにする）
    e.fin = wasFin || e.termObs;
    e.run = !e.fin && !e.canc;
    if (JSON.stringify(e.ep || null) !== before) repaired++;
  }
  return repaired;
}

// 内部状態を API 契約の RankingDay へ変換する。
// メタ未取得で表示フィールドを補完できていない便は出さない
// （通常は運行日最初の観測でメタが取れるため全便出る）。
// live: 当日分の未確定作業コピーか。過去日付・確定済み日では運行中
// バッジと現在位置を出さない（アーカイブには位置を保持していないが、
// 切替直後の前日分作業コピー等でも出ないようここで落とす）。
// 区分署名（前処理 build_data.py の ranking_cat_signature と揃える）。
// 便IDは曜日パターンごとに変わるため、事業者・系統生コード・
// 始発地・始発発車秒・終着地・終着到着秒の組で照合する。
// 2026-12-19 実測: GTFS収録全便の署名マップ（9,551署名・区分の
// 食い違い0件）で、区分未記録の2026-12-13〜18分は全便一致した。
const RANKING_CATEGORIES = new Set(
  ["intercity", "airport", "city", "noncity"]);
function rankingCatSignature(op, rawCode, origin, originTime, dest, destTime) {
  if (!op || typeof origin !== "string" || typeof dest !== "string" ||
      !Number.isFinite(originTime) || !Number.isFinite(destTime)) {
    return null;
  }
  return [op, rawCode || "", origin, String(originTime), dest,
    String(destTime)].join("\u001f");
}
function rankingEntryCategory(e, catSig) {
  if (RANKING_CATEGORIES.has(e.cat)) return e.cat;
  if (!catSig) return null;
  const sig = rankingCatSignature(e.op, e.rr, e.o, e.ot, e.d, e.dt);
  const cat = sig ? catSig[sig] : null;
  return RANKING_CATEGORIES.has(cat) ? cat : null;
}
// ---------- 1便ずれ修正（2026-12-19 ユーザー決定） ----------
// 元データで車両実績の trip_id 紐付けが1便ずれる形を、遅延
// ランキングでは「紐付けが誤っている」とみなして修正する。過去確定
// 日・当日蓄積分の双方へ読み出し時に適用し、蓄積済み生データは
// 書き換えない（便IDは実績レコード側のIDを保持し、表示上の始発・
// 終着定刻、最大遅れ、最大増加、各停定刻、区間指標を付け替え先の
// 便へ合わせる。観測便数は変わらない）。
//
// 実例: 土日 2026-12-13・12-19 の熊本駅前発ひのくに号は、始発・
// 桜町バスターミナルの実績が次便定刻スロットに一致する便が連続し、
// 09:19発が未観測で吸収されて正常に戻った。平日 12-16・12-18 は
// 05:59発の実績が次便06:14発スロットに一致し、06:14発が欠落する
// 単発ずれ。物理的には1便分の出発が欠け、以降の車両は次便スロット
// どおり走り、紐付けだけが1便ずれている。
//
// 検知条件（実際の遅れを誤って修正しないための安全側条件）:
// - 同一事業者・系統生コード・始発地・終着地・所要時間（各停記録が
//   ある場合は停車パターンも同じ）の便群を始発定刻順に並べる。
// - 運行間隔（付け替え先との定刻差）が8〜60分で分単位に一致する。
// - 始発実績が付け替え先の始発定刻の-1〜+5分にあり、付け替え後の
//   始発遅れが-1〜5分に収まる。次停留所実績がある場合は、付け替え
//   先の次停留所定刻の-2〜+6分にも一致する（渋滞で始発だけ次便時刻
//   に偶然一致した便を拾わない）。各停実績が無い旧日は始発最大増加
//   区間の実績時刻（分精度）だけで判定し、許容幅を-1〜+3分に絞る。
// - 候補便が連続する連鎖として現れ、連鎖の最後の付け替え先が
//   未観測便（吸収境界）であること。単発ずれは吸収境界が確定して
//   いる場合だけ（確定日、または吸収便の次の便が観測できている
//   場合）に限り、始発・次停留所とも付け替え先定刻+3分以内の
//   厳しい近接を要求する。連鎖でも近接（+3分以内）が過半数かつ
//   2便以上あることを要求する。
// - 当日運行中で吸収境界がまだ確定していない場合は、3便以上の
//   連鎖を暫定修正として適用する（後続便の観測で連鎖が伸びる
//   か、吸収境界が確定するか、通常便が現れて取り消される）。
// - 単発ずれも、当日分で正確な定刻一覧（メタ）があり、厳しい近接
//   を満たし、吸収便の始発定刻から60分以上経っても未観測で、
//   該当事業者の TripUpdate フィードが鮮度正常な場合は暫定修正
//   として適用する（2026-12-28 ユーザー決定。実例: 同日ひのくに号
//   熊本駅前08:49発の実績が次便09:09発スロットに秒単位で一致し、
//   09:09発が未観測だったが、次の同便群11:59発の観測まで確定
//   せず最大遅れ28分が残った）。60分は運行間隔の上限（60分）と
//   同じで、観測間隔1分・鮮度異常判定180秒より十分長く、吸収便が
//   通常どおり走っていればフィードに現れているはずの保守側の値。
//   読み出し時判定のため、吸収便が後から観測されれば暫定修正は
//   自然に取り消され、後続便の観測・確定で通常の確定修正になる。
//   便が丸ごと欠ける事例（同日08:09発未観測）があるため、暫定の
//   間だけ誤修正になる可能性は残る。確定日・過去日の判定は変え
//   ない（暫定は当日・未確定・正確な定刻一覧がある場合だけ）。
// - 始発実績が実績異常区間（始発刻印等）で除外されている便は候補に
//   しない。2026-12-19 の07:19発は桜町実績が自便スロットに一致し、
//   始発だけが次停留所時刻で汚染されていたため付け替えない。
//
// 修正方法: 実績を1便あとの便へ付け替える。連鎖では開始スロットが
// 未観測になり、最後の実績が未観測だった吸収便へ入る。各停実績が
// ある便は付け替え先定刻で最大増加を再計算する。各停実績が無い日は
// 最大遅れを定刻差分だけ差し引く（分単位の付け替えでは正確）が、
// 始発区間が単独最大だった最大増加は次点が不明なため表示しない
// （過小評価した値を出さない）。
const TRIP_SHIFT_MIN_HEADWAY_SEC = 8 * 60;
const TRIP_SHIFT_MAX_HEADWAY_SEC = 60 * 60;
// 単発ずれの暫定修正: 吸収便の始発定刻からこの秒数以上経っても
// 未観測なら、吸収境界の確定を待たず暫定として付け替える。
const TRIP_SHIFT_SINGLE_PROVISIONAL_AFTER_SEC = 60 * 60;
function tripShiftGroupKey(op, raw, origin, dest, durationSec) {
  return [op || "", raw || "", origin || "", dest || "",
    Number.isFinite(durationSec) ? durationSec : ""].join("\u001f");
}
function tripShiftActualOf(ctx, id, e) {
  const map = ctx && ctx.actuals;
  const found = map instanceof Map ? map.get(id)
    : (map && typeof map === "object" ? map[id] : null);
  if (found && Number.isFinite(found.originActual)) {
    return { originActual: found.originActual,
      secondActual: Number.isFinite(found.secondActual)
        ? found.secondActual : null,
      secondSched: Number.isFinite(found.secondSched)
        ? found.secondSched : null,
      pattern: found.pattern || "",
      summaryOnly: false };
  }
  // 各停実績が無い日（2026-12-13等）は、始発最大増加区間の実績時刻
  // だけが残っている。始発遅れが最大増加でない便は判定できない。
  normalizeRankingEntry(e);
  for (const seg of e.iSegs || []) {
    if (seg[1] && Number.isFinite(seg[6])) {
      return { originActual: seg[6], secondActual: null,
        secondSched: null, pattern: "", summaryOnly: true };
    }
  }
  if (e.iO && Number.isFinite(e.iAT)) {
    return { originActual: e.iAT, secondActual: null,
      secondSched: null, pattern: "", summaryOnly: true };
  }
  return null;
}
function evalTripShiftCandidate(wrap, targetOt) {
  const e = wrap.e;
  if (!wrap.actual || e.canc || e.md === null || e.md === undefined) {
    return null;
  }
  const headway = targetOt - e.ot;
  if (headway < TRIP_SHIFT_MIN_HEADWAY_SEC ||
      headway > TRIP_SHIFT_MAX_HEADWAY_SEC || headway % 60 !== 0) {
    return null;
  }
  const diff = wrap.actual.originActual - targetOt;
  const maxDiff = wrap.actual.summaryOnly ? 180 : 300;
  if (diff < -60 || diff > maxDiff) return null;
  const originDelay = delayMinutes(targetOt, diff);
  if (originDelay < -1 || originDelay > 5) return null;
  let secondDiff = null;
  if (Number.isFinite(wrap.actual.secondActual) &&
      Number.isFinite(wrap.actual.secondSched)) {
    secondDiff = wrap.actual.secondActual -
      (wrap.actual.secondSched + headway);
    if (secondDiff < -120 || secondDiff > 360) return null;
    const secondDelay = delayMinutes(
      wrap.actual.secondSched + headway, secondDiff);
    if (secondDelay < -1 || secondDelay > 6) return null;
    if (Math.abs(secondDiff - diff) > 420) return null;
  }
  const tight = diff <= 180 &&
    (secondDiff === null || secondDiff <= 180);
  return { targetOt, headway, diff, secondDiff, tight,
    summaryOnly: wrap.actual.summaryOnly };
}
// 区分署名（GTFS収録全便分）から吸収境界候補の始発定刻を引く。
// 署名は曜日種別を区別しないため、候補間隔がその日の同じ便群の
// 運行間隔として現れている場合だけ採用する（他曜日種別のスロットに
// 偶然一致した遅れ便を拾わない）。
const tripShiftCatSigCache = new WeakMap();
function tripShiftCatSigCandidates(ctx, groupKey) {
  const sigs = ctx && ctx.catSig;
  if (!sigs || typeof sigs !== "object") return [];
  let byGroup = tripShiftCatSigCache.get(sigs);
  if (!byGroup) {
    byGroup = new Map();
    for (const sig of Object.keys(sigs)) {
      const parts = sig.split("\u001f");
      if (parts.length !== 6) continue;
      const ot = Number(parts[3]);
      const dt = Number(parts[5]);
      if (!Number.isFinite(ot) || !Number.isFinite(dt)) continue;
      const key = tripShiftGroupKey(parts[0], parts[1], parts[2],
        parts[4], dt - ot);
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(ot);
    }
    for (const list of byGroup.values()) list.sort((a, b) => a - b);
    tripShiftCatSigCache.set(sigs, byGroup);
  }
  return byGroup.get(groupKey) || [];
}
// state の便群から1便ずれ連鎖を検知する。
// ctx: { finalized, nowSec（運行日00:00からの秒。当日分のみ）,
//        schedule（当日の正確な定刻一覧。メタ由来）,
//        catSig（区分署名。過去日の吸収境界候補用）,
//        freshOps（TripUpdate フィードが鮮度正常な事業者コード一覧。
//          単発ずれの暫定修正の前提。無ければ暫定修正しない）,
//        actuals（便ID→始発・次停留所実績。各停記録由来） }
// 戻り値: { byId: Map<便ID, 修正情報>, chains: [...], count }
function detectTripShifts(state, ctx = {}) {
  const result = { byId: new Map(), chains: [], count: 0 };
  if (!state || !state.entries) return result;
  const finalized = !!(ctx.finalized || state.finalized);
  // 当日の正確な定刻一覧（メタ由来）を便群ごとに持つ
  const scheduleByGroup = new Map();
  if (Array.isArray(ctx.schedule)) {
    for (const s of ctx.schedule) {
      if (!s || !Number.isFinite(s.ot) || !Number.isFinite(s.dt)) continue;
      const key = tripShiftGroupKey(s.op, s.rr ?? s.r, s.o, s.d,
        s.dt - s.ot);
      if (!scheduleByGroup.has(key)) scheduleByGroup.set(key, []);
      scheduleByGroup.get(key).push(s);
    }
    for (const list of scheduleByGroup.values()) {
      list.sort((a, b) => a.ot - b.ot);
    }
  }
  const groups = new Map();
  for (const [id, e] of Object.entries(state.entries)) {
    if (!e || !Number.isFinite(e.ot) || !Number.isFinite(e.dt) ||
        !e.o || !e.d || e.md === null || e.md === undefined || e.canc) {
      continue;
    }
    const actual = tripShiftActualOf(ctx, id, e);
    const key = tripShiftGroupKey(e.op, e.rr ?? e.r, e.o, e.d,
      e.dt - e.ot) + "\u001f" + (actual ? actual.pattern : "");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id, e, actual });
  }
  for (const [key, wraps] of groups) {
    wraps.sort((a, b) => a.e.ot - b.e.ot);
    const groupKey = key.split("\u001f").slice(0, 5).join("\u001f");
    const schedule = scheduleByGroup.get(groupKey) || null;
    const observedOts = new Set(wraps.map((w) => w.e.ot));
    const intervals = new Set();
    for (let i = 1; i < wraps.length; i++) {
      const gap = wraps[i].e.ot - wraps[i - 1].e.ot;
      if (gap >= TRIP_SHIFT_MIN_HEADWAY_SEC &&
          gap <= TRIP_SHIFT_MAX_HEADWAY_SEC) intervals.add(gap);
    }
    let catSigOts = null;
    const absorberCandidate = (wrap, nextObservedOt) => {
      // 当日分はメタの正確な定刻で次のスロットを引く
      if (schedule) {
        const next = schedule.find((s) => s.ot > wrap.e.ot &&
          (!wrap.actual || !wrap.actual.pattern || !s.pattern ||
            s.pattern === wrap.actual.pattern) &&
          (!wrap.e.of || !s.of || s.of === wrap.e.of));
        if (next && !observedOts.has(next.ot)) {
          const cand = evalTripShiftCandidate(wrap, next.ot);
          if (cand) return { ...cand, targetObserved: false,
            exactSchedule: true };
        }
        return null;
      }
      if (catSigOts === null) {
        catSigOts = tripShiftCatSigCandidates(ctx, groupKey);
      }
      let best = null;
      for (const ot of catSigOts) {
        if (ot <= wrap.e.ot || observedOts.has(ot)) continue;
        if (nextObservedOt !== null && ot >= nextObservedOt) continue;
        const headway = ot - wrap.e.ot;
        if (!intervals.has(headway) &&
            !(nextObservedOt !== null &&
              intervals.has(nextObservedOt - ot))) {
          continue;
        }
        const cand = evalTripShiftCandidate(wrap, ot);
        if (!cand) continue;
        if (!best || Math.abs(cand.diff) < Math.abs(best.diff)) {
          best = { ...cand, targetObserved: false, exactSchedule: false };
        }
      }
      return best;
    };
    const cands = wraps.map((wrap, i) => {
      const next = wraps[i + 1] || null;
      if (next) {
        const cand = evalTripShiftCandidate(wrap, next.e.ot);
        if (cand) return { ...cand, targetObserved: true };
      }
      return absorberCandidate(wrap, next ? next.e.ot : null);
    });
    let i = 0;
    while (i < wraps.length) {
      if (!cands[i]) { i += 1; continue; }
      // 連鎖の終端を探す。内部の便は次観測便へ、最後の便は
      // 未観測の吸収便へ付け替わる形だけを連鎖とする
      let end = i;
      while (cands[end] && cands[end].targetObserved &&
          end + 1 < wraps.length && cands[end + 1]) {
        end += 1;
      }
      const chainCands = cands.slice(i, end + 1);
      const last = chainCands[chainCands.length - 1];
      const length = end - i + 1;
      const tightCount = chainCands.filter((c) => c.tight).length;
      const nextAfterAbsorber = wraps[end + 1] || null;
      const absorberConfirmed = !last.targetObserved &&
        (finalized || !!nextAfterAbsorber);
      const chainProvisional = !last.targetObserved &&
        !absorberConfirmed && length >= 3 &&
        end === wraps.length - 1;
      // 単発ずれの暫定修正（2026-12-28）: 当日分で正確な定刻一覧が
      // あり（exactSchedule）、厳しい近接を満たし、吸収便の始発定刻
      // から60分以上経っても未観測で、該当事業者のフィードが鮮度
      // 正常な場合だけ。吸収便が後から観測されれば targetObserved
      // 側の候補に変わるか候補自体が消えるため、読み出しのたびに
      // 判定し直すことで暫定修正は自然に取り消される。
      const singleProvisional = !last.targetObserved &&
        !absorberConfirmed && length === 1 &&
        end === wraps.length - 1 && !!last.exactSchedule &&
        last.tight && (!last.summaryOnly || last.diff <= 60) &&
        Number.isFinite(ctx.nowSec) &&
        ctx.nowSec >= last.targetOt +
          TRIP_SHIFT_SINGLE_PROVISIONAL_AFTER_SEC &&
        Array.isArray(ctx.freshOps) &&
        ctx.freshOps.includes(wraps[i].e.op);
      const provisional = chainProvisional || singleProvisional;
      let accept = false;
      if (!last.targetObserved && (absorberConfirmed || provisional)) {
        if (length === 1) {
          // 単発ずれは吸収境界確定＋厳しい近接、または上記の
          // 暫定条件を満たす場合だけ
          accept = (absorberConfirmed && last.tight &&
            (!last.summaryOnly || last.diff <= 60)) ||
            singleProvisional;
        } else {
          accept = tightCount >= 2 &&
            tightCount >= Math.ceil(length / 2);
        }
      }
      if (accept) {
        const chain = { ids: [], fromOriginTime: wraps[i].e.ot,
          absorberOriginTime: last.targetOt, provisional,
          length };
        for (let j = i; j <= end; j++) {
          const wrap = wraps[j];
          const cand = cands[j];
          result.byId.set(wrap.id, {
            id: wrap.id,
            offsetSec: cand.headway,
            fromOriginTime: wrap.e.ot,
            toOriginTime: cand.targetOt,
            fromDestTime: wrap.e.dt,
            toDestTime: wrap.e.dt + cand.headway,
            chainLength: length,
            absorberOriginTime: last.targetOt,
            provisional,
            summaryOnly: cand.summaryOnly,
          });
          chain.ids.push(wrap.id);
        }
        result.chains.push(chain);
        result.count += length;
      }
      i = end + 1;
    }
  }
  return result;
}
// 付け替えを蓄積 entry のコピーへ適用する。stops（各停実績）が
// あれば付け替え先定刻で最大増加を再計算し、無ければ要約値へ
// 定刻差分を適用する（始発単独最大の最大増加は次点不明のため
// 表示しない）。
function applyTripShiftToEntry(e, corr, stops = null) {
  const offsetMin = corr.offsetSec / 60;
  const out = { ...e,
    iSegs: (e.iSegs || []).map((seg) => [...seg]),
    ep: e.ep ? { ...e.ep } : e.ep,
    pv: e.pv ? { ...e.pv } : e.pv,
    ans: e.ans ? [...e.ans] : e.ans,
    rb: e.rb ? [...e.rb] : e.rb };
  normalizeRankingEntry(out);
  out.ot += corr.offsetSec;
  out.dt += corr.offsetSec;
  if (Number.isFinite(out.md)) out.md -= offsetMin;
  if (Number.isFinite(out.msc)) out.msc += corr.offsetSec;
  if (Number.isFinite(out.cd)) out.cd -= offsetMin;
  if (out.pv) {
    if (Number.isFinite(out.pv.min)) out.pv.min -= offsetMin;
    if (Number.isFinite(out.pv.sched)) out.pv.sched += corr.offsetSec;
  }
  let incUnknown = false;
  if (Array.isArray(stops) && stops.length) {
    const shiftedStops = stops.map((st) => ({
      ...st, sched: st.sched + corr.offsetSec }));
    const computed = detailIncFromStops(shiftedStops);
    if (computed.incMin !== null) {
      out.iM = computed.incMin;
      out.iSegs = (computed.incMin > 0
        ? computed.segments : computed.segments.slice(0, 1))
        .map((seg) => [seg.origin ? seg.toSeq : seg.toSeq,
          seg.origin ? 1 : 0, seg.from ?? null, seg.to ?? null,
          seg.schedSec ?? null, seg.schedTime ?? null,
          seg.actualTime ?? null]);
      syncIncPrimary(out);
    } else {
      resetRankingInc(out);
      incUnknown = true;
    }
  } else if (out.iM !== null && out.iM !== undefined) {
    const segs = normalizeIncSegs(out);
    const originSegs = segs.filter((seg) => seg[1]);
    const otherSegs = segs.filter((seg) => !seg[1]);
    for (const seg of otherSegs) {
      if (Number.isFinite(seg[5])) seg[5] += corr.offsetSec;
    }
    if (otherSegs.length) {
      // 非始発区間が最大増加のまま残る。始発区間は付け替え後の値が
      // 同点の場合だけ残す
      const correctedOrigin = out.iM - offsetMin;
      out.iSegs = otherSegs;
      if (originSegs.length && correctedOrigin === out.iM) {
        for (const seg of originSegs) {
          if (Number.isFinite(seg[5])) seg[5] += corr.offsetSec;
        }
        out.iSegs = [...originSegs, ...otherSegs];
      }
      syncIncPrimary(out);
    } else if (originSegs.length) {
      // 始発区間が単独最大だった場合、付け替え後の最大増加は
      // 次点が要約に残っていないため不明。過小な値を出さない
      resetRankingInc(out);
      incUnknown = true;
    }
  }
  out.shiftCorr = { ...corr, incUnknown };
  return out;
}
// 付け替えを便詳細（API形式）へ適用する。各停定刻を付け替え先へ
// 合わせ、遅れ・最大遅れ・最大増加を再計算する。
function applyTripShiftToDetail(detail, corr) {
  if (!detail || !corr || !Array.isArray(detail.stops)) return detail;
  const offsetMin = corr.offsetSec / 60;
  const stops = detail.stops.map((st) => {
    const sched = st.sched + corr.offsetSec;
    return { ...st, sched,
      delayMin: st.actual === null || st.actual === undefined
        ? null : delayMinutes(sched, st.actual - sched),
      inc: false, incStart: false, incEnd: false, incOrigin: false,
      max: false };
  });
  let maxSeq = null;
  let maxDelayMin = null;
  for (const st of stops) {
    if (st.actual === null || st.actual === undefined || st.anomaly ||
        st.rollback || (st.invalid && !st.pseudo)) continue;
    if (maxDelayMin === null || st.delayMin > maxDelayMin) {
      maxDelayMin = st.delayMin;
      maxSeq = st.seq;
    }
  }
  // 保存済み最大値の方が大きい場合（実績が詳細に残っていない等）は
  // 定刻差分を引いた保存値を保つ
  if (Number.isFinite(detail.maxDelayMin) &&
      (maxDelayMin === null ||
        detail.maxDelayMin - offsetMin > maxDelayMin)) {
    maxDelayMin = detail.maxDelayMin - offsetMin;
    maxSeq = detail.maxSeq ?? maxSeq;
  }
  for (const st of stops) st.max = maxSeq !== null && st.seq === maxSeq;
  const computed = detailIncFromStops(stops);
  markDetailIncStops(stops, computed.segments, computed.incMin);
  return { ...detail, stops,
    originTime: Number.isFinite(detail.originTime)
      ? detail.originTime + corr.offsetSec : detail.originTime,
    destTime: Number.isFinite(detail.destTime)
      ? detail.destTime + corr.offsetSec : detail.destTime,
    maxSeq, maxDelayMin,
    incMin: computed.incMin,
    incCount: detailIncHighlightSegments(
      computed.segments, computed.incMin).length,
    incSegments: detailIncHighlightSegments(
      computed.segments, computed.incMin)
      .map((seg) => ({ fromSeq: seg.fromSeq, toSeq: seg.toSeq,
        from: seg.from ?? null, to: seg.to ?? null,
        origin: !!seg.origin, pseudo: !!seg.pseudo,
        earlyPseudo: !!seg.earlyPseudo })),
    shiftCorrected: true,
    shiftFromOriginTime: corr.fromOriginTime,
    shiftToOriginTime: corr.toOriginTime,
    shiftProvisional: !!corr.provisional,
  };
}
function rankingDayToApi(state, live, catSig = null, shiftCtx = null) {
  if (!state) return null;
  const isLive = live !== undefined ? !!live : !state.finalized;
  const entries = [];
  // 異常区間除外後に残る実績が無く対象外となった便の注記カウント
  // （アーカイブ済み分は日単位で保持した分を足す）
  let anomalyExcludedCount = state.anomalyExcludedCount || 0;
  let pseudoTerminusCount = 0;
  let pseudoEarlyCount = 0; // みなし早着を適用した降車専用停の数
  let pseudoEarlyTripCount = 0; // みなし早着を適用した便数
  const dayStart = state.serviceDate ? dayStartUnix(state.serviceDate) : null;
  // 1便ずれ修正（読み出し時。過去確定日・当日分の双方へ適用）
  const tripShifts = detectTripShifts(state, {
    ...(shiftCtx || {}),
    catSig: (shiftCtx && shiftCtx.catSig) || catSig,
    finalized: !!(state.finalized ||
      (shiftCtx && shiftCtx.finalized)),
  });
  for (const [id, rawEntry] of Object.entries(state.entries)) {
    const shiftCorr = tripShifts.byId.get(id) || null;
    const e = shiftCorr
      ? applyTripShiftToEntry(rawEntry, shiftCorr,
          shiftCtx && typeof shiftCtx.detailStopsFor === "function"
            ? shiftCtx.detailStopsFor(id) : null)
      : rawEntry;
    normalizeRankingEntry(e);
    if (e.md === null && ((e.ans && e.ans.length) || e.an)) {
      anomalyExcludedCount += 1;
    }
    if (e.md === null || e.r === null) continue;
    // 終点到着の擬似実績（2026-12-14 ユーザー指示）: 終点到着を
    // 検知できなかった便（消失推定で終了、または確定済み日で終点
    // 到着の直接観測が無い便）は、最後に観測した運行中の時刻 lo を
    // 終点到着とみなして最大遅れ・最大増加の候補にする。lo は実
    // 到着より早い側の値なので、遅れが過大評価されることはない。
    // 運休便、終点無効化（tb）便、異常区間が終点直前まで及んだ便、
    // lo が保存されていない旧蓄積分は対象外。同点処理は従来どおり
    // （同点では手前の停留所が最大遅れ地点として残る）。
    let maxDelayMin = e.md, maxStop = e.mn, maxStopSched = e.msc,
      maxKind = e.mk, maxPseudo = false;
    const epSeqs = new Set(Object.keys(e.ep || {}).map(Number));
    if (epSeqs.size) {
      pseudoEarlyCount += epSeqs.size;
      pseudoEarlyTripCount += 1;
    }
    const segEarlyPseudo = (order, origin) => !origin &&
      Number.isFinite(order) &&
      (epSeqs.has(order) || epSeqs.has(order - 1));
    let incMin = e.iM;
    // 同点最大区間を全て返す（早い区間順）。incFrom 等の旧形式
    // フィールドは先頭区間の値を後段で入れる
    let incSegments = (e.iM === null || e.iM === undefined) ? []
      : normalizeIncSegs(e).map((seg) => ({
          from: seg[2] ?? null, to: seg[3] ?? null,
          origin: !!seg[1], order: seg[0] ?? null,
          schedSec: seg[4] ?? null, schedTime: seg[5] ?? null,
          actualTime: seg[6] ?? null, pseudo: false,
          earlyPseudo: segEarlyPseudo(seg[0], !!seg[1]),
        }));
    if ((e.iM !== null && e.iM !== undefined) && !incSegments.length &&
        e.iT) {
      incSegments = [{ from: e.iF ?? null, to: e.iT, origin: !!e.iO,
        order: e.iOrd ?? null, schedSec: e.iSched ?? null,
        schedTime: e.iST ?? null, actualTime: e.iAT ?? null,
        pseudo: false,
        earlyPseudo: segEarlyPseudo(e.iOrd, !!e.iO) }];
    }
    let incPseudo = false;
    let terminusPseudo = false;
    const ansRanges = (e.ans && e.ans.length) ? e.ans : [];
    // 終点到着実績が巻き戻りで除外された便（rb に終点 seq）も
    // みなし終点到着の対象に戻す。ただし最後に観測した時刻が
    // 終点直前の実績時刻より早い場合は到着とみなせないため使わない
    const terminusRollback = Array.isArray(e.rb) &&
      Number.isFinite(e.tsq) && e.rb.includes(e.tsq);
    // ひとつ前通過が必須＋同区間観測所要時間の下限＋
    // 15分条件（下限適用後で判定）は pseudoTerminusSec が判定する。
    // ひとつ前の記録が無ければデータ欠測扱いでみなし終点を
    // 付けない。当日分は集計マップ（shiftCtx.segmentTravelMin）を
    // 優先し、過去確定分は entry に保持した segMinSec を使う
    // （保持値が無い過去日には遡及しない）
    const segTravelMap = shiftCtx && shiftCtx.segmentTravelMin;
    const pseudoSec0 = pseudoTerminusSec(e, dayStart, null,
      segTravelMap
        ? (e.pv && e.pv.name && e.d
            ? segTravelMap.get(segmentTravelKey(e.pv.name, e.d)) ?? null
            : null)
        : undefined);
    if ((e.fin || state.finalized) &&
        (!e.termObs || terminusRollback || e.tbHow === "away") &&
        !e.canc && (!e.tb || e.tbHow === "away") &&
        pseudoSec0 !== null && e.d &&
        e.lo >= dayStart - 3600 && e.lo <= dayStart + 28 * 3600 &&
        !(e.pv && Number.isFinite(e.pv.time) && pseudoSec0 < e.pv.time - dayStart) &&
        !ansRanges.some((r) => r.ts >= e.tsq - 1)) {
      terminusPseudo = true;
      pseudoTerminusCount += 1;
      const pseudoSec = pseudoSec0; // 00:00からの秒（下限適用後）
      const pseudoMin = delayMinutes(e.dt, pseudoSec - e.dt);
      if (pseudoMin > maxDelayMin) {
        maxDelayMin = pseudoMin; maxStop = e.d; maxStopSched = e.dt;
        maxKind = "arr"; maxPseudo = true;
      }
      // 最大増加の終点区間（終点直前の代表遅れが取れている場合のみ。
      // 隣接でない区間は従来どおり作らない）。既存の最大増加と
      // 同点なら同点区間として合流させる（終点区間は最も遅い
      // 区間なので末尾に付く）。同じ終点区間が既に保持されている
      // 場合は重複させない
      const pr = e.pv;
      if (pr && pr.seq === e.tsq - 1 && Number.isFinite(pr.min) &&
          !inAnomalyExclusion(pr.seq, ansRanges, e.tsq, pr.time)) {
        const inc = pseudoMin - pr.min;
        const pseudoSeg = {
          from: pr.name, to: e.d, origin: false, order: e.tsq,
          schedSec: Number.isFinite(pr.sched) && e.dt >= pr.sched
            ? e.dt - pr.sched : null,
          schedTime: e.dt, actualTime: pseudoSec, pseudo: true,
          earlyPseudo: epSeqs.has(pr.seq),
        };
        if (incMin === null || incMin === undefined || inc > incMin) {
          incMin = inc;
          incSegments = [pseudoSeg];
          incPseudo = true;
        } else if (inc === incMin && inc > 0) {
          if (!incSegments.some((seg) =>
              !seg.origin && seg.order === e.tsq)) {
            incSegments.push(pseudoSeg);
          }
          incPseudo = true;
        }
      }
    }
    const incPrimary = incSegments[0] || null;
    entries.push({
      id, op: e.op,
      // 営業所名（産交バス・熊本都市バスのみ。他事業者・旧蓄積分は
      // null）。運行会社フィルターの営業所絞り込み用
      office: e.of ?? null,
      // 便の区分（都市間／空港リムジン／市内一般／市外一般。
      // 旧蓄積分は区分署名で補完し、引けない便だけ null）
      category: rankingEntryCategory(e, catSig),
      // 愛称変換前のメタで蓄積された分もここで表示名を直す。
      // 生コードが無い旧 entry は元の r を生コードとして返す
      // （系統別集計・フィルターの単位を保つ）。
      route: rankingDisplayRoute(e.r, e.rr, e.o, e.d),
      routeRaw: e.rr ?? e.r,
      origin: e.o, originTime: e.ot,
      dest: e.d, destTime: e.dt,
      maxDelayMin, maxStop, maxStopSched, maxKind,
      // 終点到着の擬似実績（最後に観測した運行中の時刻を到着と
      // みなしたか、最大遅れ・最大増加がそれ由来か）
      terminusPseudo, maxPseudo, incPseudo,
      // みなし早着（都市間・空港リムジンの降車専用停で、車両位置が
      // 定刻前に停留所より先にあったため、その位置時刻を通過時刻と
      // みなして計算した停留所の seq 一覧と、最大遅れ・最大増加が
      // それ由来か）
      earlyPseudoStops: [...epSeqs].sort((a, b) => a - b),
      maxEarlyPseudo: epSeqs.has(e.ms) && !maxPseudo,
      incEarlyPseudo: incSegments.some((seg) => seg.earlyPseudo),
      running: isLive && !e.fin && !e.canc,
      nextStop: isLive && !e.fin && !e.canc ? (e.nx ?? null) : null,
      currentDelayMin: isLive && !e.fin && !e.canc ? (e.cd ?? null) : null,
      // 最大増加の先頭区間（旧形式互換）。incSegments が同点最大
      // 区間の全て（早い区間順）で、incCount はそのヶ所数。
      // 表示は2ヶ所なら両方、3ヶ所以上なら先頭1ヶ所＋
      // 「他全○ヶ所」。時間帯フィルターはいずれかの区間の
      // 終点時刻で判定する
      incFrom: incPrimary ? incPrimary.from : null,
      incTo: incPrimary ? incPrimary.to : null,
      incMin,
      incOrigin: incPrimary ? incPrimary.origin : false,
      incSchedSec: incPrimary ? incPrimary.schedSec : null,
      // 最大増加区間終点の代表定刻・実績（00:00からの秒）。
      // 時間帯フィルター用。旧蓄積分は定刻のみ補完済みの場合がある。
      // 擬似終点区間では実績時刻は最後に観測した時刻
      incSchedTime: incPrimary ? incPrimary.schedTime : null,
      incActualTime: incPrimary ? incPrimary.actualTime : null,
      incSegments,
      incCount: incSegments.length,
      // 実績異常区間（除外済み）。anomalies が全区間、anomaly は
      // 先頭区間（旧形式互換）。旧ルールで蓄積されフィードから消えた
      // 便は an の単一区間だけが残る。terminusInvalid は終点到着
      // 実績を無効化したか
      // lastCounted: 区間の最後の停留所を正常に戻った実績として
      // 数えたか（終点周りまで及ぶ区間では false で最後まで除外）
      anomalies: (e.ans && e.ans.length)
        ? e.ans.map((r) => ({ from: r.f, to: r.t, count: r.n,
            time: r.tm, endTime: r.te ?? r.tm, spanSec: r.sp,
            source: r.how ?? r.src ?? null,
            invalidUntil: Number.isFinite(r.inv) ? r.inv : null,
            lastCounted: anomalyLastCounted(r, e.tsq) }))
        : (e.an ? [{ from: e.an.f, to: e.an.t, count: e.an.n,
            time: e.an.tm, endTime: e.an.tm, spanSec: e.an.sp,
            source: null, invalidUntil: null, lastCounted: false }] : []),
      anomaly: (e.ans && e.ans.length)
        ? { from: e.ans[0].f, to: e.ans[0].t, count: e.ans[0].n,
            time: e.ans[0].tm, endTime: e.ans[0].te ?? e.ans[0].tm,
            spanSec: e.ans[0].sp, source: e.ans[0].how ?? e.ans[0].src ?? null,
            invalidUntil: Number.isFinite(e.ans[0].inv)
              ? e.ans[0].inv : null,
            lastCounted: anomalyLastCounted(e.ans[0], e.tsq) }
        : (e.an ? { from: e.an.f, to: e.an.t, count: e.an.n,
            time: e.an.tm, endTime: e.an.tm, spanSec: e.an.sp,
            source: null, invalidUntil: null, lastCounted: false } : null),
      // 運行中（終点未到着）の間は終点実績無効化を出さない
      // （2026-12-25 修正。早刻印が未来へ修正されて撤回された
      // 後もバッジだけ粘着していた事例。蓄積側でも取り消すが、
      // 異常区間が終点直前まで及んで根拠を保持している便でも
      // 実績が現れるまでは表示しない）
      terminusInvalid: !!e.tb && !(isLive && !e.fin && !e.canc),
      // 1便ずれ修正（元データの便紐付け誤りを次便へ付け替えた便）
      shiftCorrected: !!shiftCorr,
      shiftFromOriginTime: shiftCorr ? shiftCorr.fromOriginTime : null,
      shiftToOriginTime: shiftCorr ? shiftCorr.toOriginTime : null,
      shiftProvisional: !!(shiftCorr && shiftCorr.provisional),
      shiftIncUnknown: !!(e.shiftCorr && e.shiftCorr.incUnknown),
    });
  }
  entries.sort((a, b) => b.maxDelayMin - a.maxDelayMin ||
    (a.originTime || 0) - (b.originTime || 0));
  return {
    serviceDate: state.serviceDate,
    startedAt: state.startedAt !== null && state.startedAt !== undefined ? state.startedAt : null,
    generatedAt: state.updatedAt || state.startedAt || 0,
    totalTrips: state.totalTrips !== null && state.totalTrips !== undefined ? state.totalTrips : null,
    finalized: !!state.finalized,
    finalizedAt: state.finalizedAt ?? null,
    health: state.health || null,
    anomalyExcludedCount,
    pseudoTerminusCount,
    pseudoEarlyCount,
    pseudoEarlyTripCount,
    shiftCorrectedCount: tripShifts.count,
    shiftChainCount: tripShifts.chains.length,
    shiftProvisionalCount: tripShifts.chains
      .filter((c) => c.provisional)
      .reduce((sum, c) => sum + c.length, 0),
    entries,
  };
}

// ---------- 便タップ詳細（各停留所の定刻・通過時刻・遅れ） ----------
// 代表実績は最大遅れと同基準: 原則は発車実績、降車専用停留所
// （pickup_type=1、メタの np）と終点は到着実績。表示では発／着の
// 区別が分かる形にする。異常区間に含まれる停留所には注記フラグ
// （anomaly）、無効化した終点到着には invalid、みなし終点到着
// （最後に観測した運行中の時刻を到着とみなした便）の終点行には
// pseudo を付ける。未観測停留所は actual=null（定刻のみ表示し、
// 通過時刻・遅れは空欄。推定で埋めない）。運行中便は観測済みまで
// 実績、未通過は定刻のみ（予測は出さない）。
// 車両番号は観測できた便だけ（vehicleLabel）。この機能の追加前に
// 終了した便・過去日は観測できていないため null。
//
// 最大増加区間の強調（2026-12-16 ユーザー指示）: 各停詳細では
// 便行の表示ルール（2ヶ所は両方、3ヶ所以上は先頭1ヶ所＋
// 「他全○ヶ所」）と違い、同点最大の全区間の始点・終点を
// 同じように強調する（最大遅れ地点の強調とは別の色・バッジで
// 区別する）。
// 区間は各停実績から再計算できるため、この機能の追加前に保存
// された詳細でも強調できる。蓄積済み最大増加の方が大きい場合
// （実績が詳細に残っていない等）は蓄積済み区間を強調する。
function detailIncFromStops(stops) {
  const usable = (st) => st && st.actual !== null && !st.anomaly &&
    !st.rollback && !st.rankExcluded &&
    !(st.invalid && !st.pseudo);
  const delayOf = (st) => delayMinutes(st.sched, st.actual - st.sched);
  const candidates = [];
  if (stops.length && usable(stops[0])) {
    const first = stops[0];
    candidates.push({ inc: delayOf(first), fromSeq: first.seq,
      toSeq: first.seq, from: null, to: first.name, origin: true,
      pseudo: false, earlyPseudo: false,
      schedSec: null, schedTime: first.sched,
      actualTime: first.actual });
  }
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i];
    if (b.seq !== a.seq + 1 || !usable(a) || !usable(b)) continue;
    candidates.push({ inc: delayOf(b) - delayOf(a), fromSeq: a.seq,
      toSeq: b.seq, from: a.name, to: b.name, origin: false,
      pseudo: !!b.pseudo,
      earlyPseudo: !!(a.earlyPseudo || b.earlyPseudo),
      schedSec: b.sched >= a.sched ? b.sched - a.sched : null,
      schedTime: b.sched, actualTime: b.actual });
  }
  if (!candidates.length) return { incMin: null, segments: [] };
  const incMin = Math.max(...candidates.map((c) => c.inc));
  return { incMin,
    segments: candidates.filter((c) => c.inc === incMin) };
}
// 強調表示する区間（同点最大の全区間。最大増加が0分以下なら
// 強調しない）
function detailIncHighlightSegments(segments, incMin) {
  if (!segments || !segments.length ||
      !Number.isFinite(incMin) || incMin <= 0) return [];
  return segments.slice();
}
function markDetailIncStops(stops, segments, incMin) {
  for (const st of stops) {
    st.inc = false; st.incStart = false; st.incEnd = false;
    st.incOrigin = false;
  }
  for (const seg of detailIncHighlightSegments(segments, incMin)) {
    for (const st of stops) {
      if (st.seq === seg.fromSeq) {
        st.inc = true; st.incStart = true;
        if (seg.origin) st.incOrigin = true;
      }
      if (st.seq === seg.toSeq) {
        st.inc = true; st.incEnd = true;
        if (seg.origin) st.incOrigin = true;
      }
    }
  }
}
// opts: { id, label, posCtx }（終点刻印の位置判定用。当日分だけ
// 渡す。過去日の確定アーカイブ詳細は保存済みレコードを使うため
// ここを通らず、座標も残っていない）
function rankingDetailCore(meta, mt, blobTrip, entry, finalized, dayStart,
    opts = null) {
  if (!meta || !mt || !mt.s || !mt.s.length || !Array.isArray(meta.names)) {
    return null;
  }
  const e = entry ? normalizeRankingEntry({ ...entry }) : null;
  const originSeq = mt.s[0][0];
  const terminusSeq = mt.s[mt.s.length - 1][0];
  const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
  // 予測時刻が実績として残った旧蓄積分でも、詳細・区間フィルターへ
  // 通過時刻として出さない。裏取りできない候補は未観測になる。
  if (blobTrip && !rankingIncidentFor(meta.serviceDate)) {
    blobTrip = { ...blobTrip,
      actuals: { ...(blobTrip.actuals || {}) },
      arrivals: { ...(blobTrip.arrivals || {}) },
      pendActuals: { ...(blobTrip.pendActuals || {}) },
      pendArrivals: { ...(blobTrip.pendArrivals || {}) } };
    gateBlobTripActuals(blobTrip, {
      originSeq,
      finished: !!(finalized || (e && e.fin) || blobTrip.terminus),
    });
  }
  let ansRanges = e && Array.isArray(e.ans) ? e.ans : [];
  // 通常日は異常区間そのものだけを除外し、区間の最後の停留所は
  // 正常に戻った実績として数える（終点周りを除く。2026-12-26
  // ユーザー訂正で従来仕様へ戻した。2026-12-23 の一斉刻印は
  // バスロケサーバー不調による特別な事象で、同日分だけ下の
  // 一時無効化の仕組みで区間末まで除外する。当日分・確定
  // アーカイブ生成時に適用。過去日の確定アーカイブ詳細は
  // 保存済みフラグのまま遡及しない）
  // 記録済み区間の全停留所の現在の実績が取れている場合は、
  // 蓄積側の修復がまだ走っていなくても現在の検知で置き換える
  // （暫定実績で付いた区間末・旧仕様で区間より前まで広げた範囲の
  // 粘着ラベルを詳細・区間フィルターでも回復させるため。
  // 座標裏取り由来の区間は位置記録で再判定できる場合だけ置き換える。
  // 記録済み区間が無い便でも、蓄積側の修復がまだ走っていない
  // 終点付近の末尾群遅刻印（detectLateTailStamp）を詳細・区間
  // フィルターで先に除外できるよう再判定する）
  if (!rankingIncidentFor(meta.serviceDate) && blobTrip) {
    const reps = [];
    for (const st of mt.s) {
      const seq = st[0];
      const kind = seq === terminusSeq ? "arr" : "dep";
      const src = kind === "arr" ? blobTrip.arrivals : blobTrip.actuals;
      const t = src ? src[String(seq)] : undefined;
      if (!Number.isFinite(t) || t < dayStart - 3600 ||
          t > dayStart + 28 * 3600) continue;
      reps.push({ seq, time: t,
        sched: kind === "arr" ? st[2] : st[3],
        name: meta.names[st[1]] ?? "",
        pt: (Array.isArray(meta.pts) && Number.isInteger(st[4]) &&
          st[4] >= 0) ? meta.pts[st[4]] : null });
    }
    const repSeqs = new Set(reps.map((r) => r.seq));
    const rejudgeable = ansRanges.every((r) => {
      if ((r.src === "pos" || r.how === "pos") &&
          !(opts && opts.posCtx)) return false;
      for (let seq = r.fs; seq <= r.ts; seq++) {
        if (!repSeqs.has(seq)) return false;
      }
      return true;
    });
    if (rejudgeable) {
      const hits = detectRankingAnomalies(reps, originSeq, terminusSeq);
      if (opts && opts.posCtx &&
          (coordinateCandidates(reps, terminusSeq).length ||
            lateTailStampCandidate(reps, terminusSeq))) {
        const track = opts.posCtx.getTrack(opts.id || null,
          e ? e.op : (opts.id || "").split(":")[0],
          opts.label || (e ? e.veh : null) || null);
        for (const hit of detectCoordinateAnomalies(reps, meta, mt,
            track, terminusSeq)) {
          if (!hits.some((w) => hit.fs >= w.fs && hit.ts <= w.ts)) {
            hits.push(hit);
          }
        }
        const lateTail = detectLateTailStamp(reps, meta, mt,
          track, terminusSeq);
        if (lateTail && !hits.some((w) =>
            lateTail.fs >= w.fs && lateTail.ts <= w.ts)) {
          hits.push(lateTail);
        }
      }
      ansRanges = mergeAnomalyRanges(hits,
        (seq) => {
          const st = metaStopOf(mt, seq);
          return st ? (meta.names[st[1]] ?? "") : "";
        },
        (seq) => {
          const st = metaStopOf(mt, seq);
          return st ? (seq === terminusSeq ? st[2] : st[3]) : null;
        });
    }
  }
  const inAnomaly = (seq, actualSec = null) =>
    inAnomalyExclusion(seq, ansRanges, terminusSeq,
      actualSec === null ? null : actualSec + dayStart);
  const stops = mt.s.map((st) => {
    const seq = st[0];
    const kind = (seq === terminusSeq || noPickup.has(seq)) ? "arr" : "dep";
    const sched = kind === "arr" ? st[2] : st[3];
    let actual = null;
    const src = blobTrip
      ? (kind === "arr" ? blobTrip.arrivals : blobTrip.actuals) : null;
    const t = src ? src[String(seq)] : undefined;
    if (Number.isFinite(t) && t >= dayStart - 3600 &&
        t <= dayStart + 28 * 3600) {
      actual = t - dayStart;
    }
    return {
      seq, nameIdx: st[1], name: meta.names[st[1]] ?? "",
      sched, kind, actual,
      anomaly: inAnomaly(seq, actual),
      rankExcluded: rankingExcludedStop(meta.names[st[1]] ?? ""),
      // 区間の最後の停留所は正常に戻った実績として集計対象
      // （終点周り・旧仕様 inv 区間・2026-12-23 特別処理を除く）
      anomalyEnd: ansRanges.some((r) => seq === r.ts &&
        anomalyLastCounted(r, terminusSeq)),
      invalid: !!(e && e.tb && seq === terminusSeq),
      pseudo: false,
      earlyPseudo: false,
      rollback: false,
      excludedActual: null,
      inc: false, incStart: false, incEnd: false, incOrigin: false,
    };
  });
  // 元データ異常の一時無効化対象日（2026-12-23）は、蓄積側の
  // 修復がまだ走っていない場合でも詳細・区間フィルターが正しく
  // なるよう、各停実績から無効化範囲を再計算する（座標裏取りは
  // ここでは再現できないため、entry 側で座標裏取り由来と記録
  // された区間だけは証拠として併せて使う。一括刻印由来と一時
  // 無効化由来は現在の実績で再判定し、再現しない停留所は回復
  // させる。2026-12-23 修正。実績が取れていない停留所の記録済み
  // 範囲だけ引き継ぐ）
  const incident = rankingIncidentFor(meta.serviceDate);
  if (incident) {
    const ptBySeq = new Map(mt.s.map((st) => [st[0],
      (Array.isArray(meta.pts) && Number.isInteger(st[4]) &&
        st[4] >= 0) ? meta.pts[st[4]] : null]));
    const reps = stops.filter((st) => st.actual !== null)
      .map((st) => ({ seq: st.seq, time: st.actual + dayStart,
        sched: st.sched, name: st.name,
        pt: ptBySeq.get(st.seq) ?? null }));
    const repSeqs = new Set(reps.map((r) => r.seq));
    const hits = detectRankingAnomalies(reps, originSeq, terminusSeq);
    for (const r of ansRanges) {
      if (r.how === "pos" || r.src === "pos") {
        hits.push({ ...r, src: "pos" });
      }
    }
    const excluded = incidentExcludedSeqs(reps, hits, incident,
      dayStart);
    if (e && e.av >= 7) {
      for (const r of ansRanges) {
        for (let seq = r.fs; seq <= r.ts; seq++) {
          if (repSeqs.has(seq) || excluded.has(seq)) continue;
          excluded.add(seq);
          excluded.sources.set(seq,
            r.how === "stamp" || r.how === "pos" ? r.how
              : (r.src === "stamp" || r.src === "pos"
                ? r.src : "incident"));
        }
      }
    }
    ansRanges = incidentRangesFromExcluded(excluded, reps,
      (seq) => {
        const st = stops.find((s) => s.seq === seq);
        return st ? st.name : "";
      },
      (seq) => {
        const st = stops.find((s) => s.seq === seq);
        return st ? st.sched : null;
      });
    // 終点無効化は蓄積側と同判定。一括刻印・座標裏取り由来の
    // 区間が終点直前まで及んだ場合と、終点到着時刻が刻印時刻
    // から約3分以内の場合は、対象日でも終点実績を無効化する
    // （2026-12-23 修正。区間フィルターもこの詳細生成を使うため
    // 一貫して外れる）
    const termStop0 = stops[stops.length - 1];
    const termInvalid = excluded.has(terminusSeq) ||
      anomalyInvalidatesTerminus(ansRanges, terminusSeq,
        termStop0 && termStop0.actual !== null
          ? termStop0.actual + dayStart : null);
    for (const st of stops) {
      st.anomaly = excluded.has(st.seq);
      st.anomalyEnd = false;
      st.invalid = st.seq === terminusSeq && termInvalid;
    }
    if (e) e.tb = termInvalid;
  }
  // 通過時刻の巻き戻り（後の停留所の実績が手前より早い）を検出し、
  // 該当停留所に注記フラグを付ける。時刻自体は隠さず表示するが、
  // 最大遅れの強調・計算からは除外する（detectRollbackSeqs 参照）。
  const rollbackSeqs = detectRollbackSeqs(
    stops.filter((st) => st.actual !== null && !st.anomaly)
      .map((st) => ({ seq: st.seq, time: st.actual })), originSeq);
  for (const st of stops) {
    if (rollbackSeqs.has(st.seq)) {
      st.rollback = true;
      st.anomalyEnd = false;
    }
  }
  // 終点刻印が回送・入庫時の測定とみられる形は、蓄積側の修復が
  // まだ走っていない場合でも詳細・区間フィルターで終点実績を
  // 無効化する。刻印時刻の車両位置判定を主とし、位置記録で
  // 判定できない場合だけ極端な形で判定する（2026-12-23
  // ユーザー指摘）。再判定できる場合は根拠が再現しない無効化を
  // 回復させる（過去日の確定アーカイブ詳細は保存済みレコードを
  // 使うため、ここを通らず変更前計算のまま）
  let termVerdictDetail = "unknown";
  {
    const termStop1 = stops[stops.length - 1];
    const prevStop1 = stops.length >= 2
      ? stops[stops.length - 2] : null;
    if (termStop1 && termStop1.seq === terminusSeq &&
        termStop1.actual !== null && !termStop1.rollback) {
      const prevUsable = !!(prevStop1 &&
        prevStop1.seq === terminusSeq - 1 &&
        prevStop1.actual !== null && !prevStop1.anomaly &&
        !prevStop1.rollback);
      let verdict = "unknown";
      if (opts && opts.posCtx &&
          terminusPositionCheckWorth(
            prevUsable ? prevStop1.sched : null,
            prevUsable ? prevStop1.actual : null,
            termStop1.sched, termStop1.actual, termStop1.invalid)) {
        const track = opts.posCtx.getTrack(opts.id || null,
          e ? e.op : (opts.id || "").split(":")[0],
          opts.label || (e ? e.veh : null) || null);
        verdict = terminusStampPositionVerdict(track,
          terminusStopPt(meta, mt, terminusSeq),
          termStop1.actual + dayStart);
        termVerdictDetail = verdict;
      }
      const justified = incident
        ? termStop1.invalid
        : anomalyInvalidatesTerminus(ansRanges, terminusSeq,
            termStop1.actual + dayStart);
      if (justified || prevUsable || verdict !== "unknown") {
        const suspect = terminusStampSuspect(
          prevUsable ? prevStop1.sched : null,
          prevUsable ? prevStop1.actual : null,
          termStop1.sched, termStop1.actual,
          finalSegmentDistM(meta, mt, terminusSeq), verdict);
        termStop1.invalid = justified || suspect;
        if (e) {
          e.tb = termStop1.invalid;
          if (!e.tb) e.tbHow = null;
          else if (verdict === "away") e.tbHow = "away";
          else if (verdict === "near") e.tbHow = null;
        }
      }
    }
  }
  // みなし早着: entry の ep（位置時刻）を通過時刻として表示する。
  // 巻き戻り検出は上の生実績で済ませており、みなし値は入れない。
  // 異常区間・巻き戻りの停留所には付けない（判定側でも除外済み）
  if (e && e.ep) {
    for (const st of stops) {
      const t = e.ep[String(st.seq)];
      if (!Number.isFinite(t) || st.anomaly || st.rollback) continue;
      st.actual = t - dayStart;
      st.earlyPseudo = true;
    }
  }
  // みなし終点到着（rankingDayToApi と同条件。終点到着実績が
  // 巻き戻りで除外された便も対象に戻す。最後に観測した時刻が
  // 手前の実績時刻より早い場合は到着とみなせないため使わない）
  let pseudoSec = null;
  const terminusStop = stops[stops.length - 1];
  const prevActualMax = stops.slice(0, -1)
    .filter((st) => st.actual !== null && !st.rollback)
    .reduce((m, st) => Math.max(m, st.actual), -Infinity);
  // ひとつ前を通過した記録が必須（各停実績で直接確認する。
  // 異常区間・巻き戻りの実績は通過記録として数えない）
  const prevStop = stops.length >= 2 ? stops[stops.length - 2] : null;
  const prevPassed = !!(prevStop && prevStop.seq === terminusSeq - 1 &&
    prevStop.actual !== null && !prevStop.anomaly && !prevStop.rollback &&
    !prevStop.rankExcluded);
  const segTravelMap = opts && opts.segmentTravelMin;
  const pseudoSec0 = e && prevPassed
    ? pseudoTerminusSec({ ...e, pv: e.pv && e.pv.seq === terminusSeq - 1 &&
          Number.isFinite(e.pv.time)
        ? e.pv
        : { seq: terminusSeq - 1, name: prevStop.name,
            time: prevStop.actual + dayStart } }, dayStart,
        finalSegmentInfo(meta, mt, terminusSeq, noPickup) || e.fs,
        segTravelMap
          ? segTravelMap.get(segmentTravelKey(prevStop.name,
              terminusStop.name)) ?? null
          : undefined)
    : null;
  // 位置判定 away で無効化した終点刻印（到着前の早刻印・回送後
  // の刻印）は、みなし終点到着で復活させる（2026-12-24 修正。
  // 蓄積側 rankingDayToApi と同条件）
  const termAwayInvalid = !!(terminusStop.invalid &&
    (termVerdictDetail === "away" || e.tbHow === "away"));
  if (e && (e.fin || finalized) &&
      (!e.termObs || terminusStop.rollback || termAwayInvalid) &&
      !e.canc && (!e.tb || termAwayInvalid) &&
      pseudoSec0 !== null &&
      Number.isFinite(e.tsq) && e.tsq === terminusSeq &&
      e.lo >= dayStart - 3600 && e.lo <= dayStart + 28 * 3600 &&
      pseudoSec0 >= prevActualMax &&
      !ansRanges.some((r) => r.ts >= terminusSeq - 1) &&
      (terminusStop.actual === null || terminusStop.rollback ||
        termAwayInvalid)) {
    pseudoSec = pseudoSec0;
    if ((terminusStop.rollback || termAwayInvalid) &&
        terminusStop.actual !== null) {
      terminusStop.excludedActual = terminusStop.actual;
    }
    terminusStop.actual = pseudoSec;
    terminusStop.pseudo = true;
    terminusStop.invalid = false;
  }
  // 最大遅れ地点（強調表示用）。蓄積済み最大値が巻き戻り停留所由来
  // の場合は、残りの停留所から作り直す。みなし終点が最大を上回る
  // 場合のみ終点へ移る（同点では手前の停留所が残る従来処理）。
  let maxSeq = e && Number.isFinite(e.md) ? e.ms : null;
  let maxDelayMin = e && Number.isFinite(e.md) ? e.md : null;
  const staleEarlyMax = maxSeq !== null && (() => {
    const st = stops.find((x) => x.seq === maxSeq);
    return !!(st && st.earlyPseudo && st.actual !== null &&
      delayMinutes(st.sched, st.actual - st.sched) < maxDelayMin);
  })();
  const maxStopAnomaly = maxSeq !== null && (() => {
    const st = stops.find((x) => x.seq === maxSeq);
    return !!(st && (st.anomaly || st.rankExcluded));
  })();
  if (incident ||
      (maxSeq !== null && rollbackSeqs.has(maxSeq) &&
      !(maxSeq === terminusSeq && terminusStop.pseudo)) ||
      (maxSeq === terminusSeq && terminusStop.invalid &&
        !terminusStop.pseudo) ||
      maxStopAnomaly || staleEarlyMax) {
    maxSeq = null;
    maxDelayMin = null;
    for (const st of stops) {
      if (st.actual === null || st.rollback || st.anomaly ||
          st.rankExcluded || (st.invalid && !st.pseudo)) continue;
      const min = delayMinutes(st.sched, st.actual - st.sched);
      if (maxDelayMin === null || min > maxDelayMin) {
        maxDelayMin = min;
        maxSeq = st.seq;
      }
    }
  }
  // 蓄積済み最大値より大きい使用可能な実績がある場合はそちらを
  // 最大遅れにする（通常日の従来仕様復帰で区間末が集計対象に
  // 戻った当日分など、蓄積側の修復がまだ走っていない場合の
  // 詳細・区間フィルターの整合。始発は発車確定が確認できる
  // 場合だけ候補にする）
  {
    const originProven = !!(e && (e.fin || finalized ||
      maxSeq === originSeq ||
      (blobTrip && Number.isFinite(blobTrip.vehSeq) &&
        blobTrip.vehSeq > originSeq)));
    for (const st of stops) {
      if (st.actual === null || st.rollback || st.anomaly ||
          st.rankExcluded || (st.invalid && !st.pseudo)) continue;
      if (st.seq === originSeq && !originProven) continue;
      const min = delayMinutes(st.sched, st.actual - st.sched);
      if (maxDelayMin === null || min > maxDelayMin) {
        maxDelayMin = min;
        maxSeq = st.seq;
      }
    }
  }
  if (pseudoSec !== null && Number.isFinite(e.dt)) {
    const pseudoMin = delayMinutes(e.dt, pseudoSec - e.dt);
    if (maxDelayMin === null || pseudoMin > maxDelayMin) {
      maxSeq = terminusSeq;
      maxDelayMin = pseudoMin;
    }
  }
  // 最大増加区間（強調表示用）。各停実績から再計算した同点区間を
  // 基本とし、蓄積済み最大増加の方が大きい場合だけ蓄積済み区間を
  // 使う（実績が詳細に残っていない・下方修正された等）。
  // みなし終点区間は終点行に pseudo 実績が入っているため再計算に
  // 含まれる。蓄積済み区間を使う場合にみなし終点区間が同点なら
  // 合流させる
  const computedInc = detailIncFromStops(stops);
  let incMin = computedInc.incMin;
  let incSegments = computedInc.segments;
  const storedIncUsable = !(e && normalizeIncSegs(e).some((seg) => {
    const fromSeq = seg[1] ? originSeq : seg[0] - 1;
    const toSeq = seg[1] ? originSeq : seg[0];
    const fromStop = stops.find((x) => x.seq === fromSeq);
    const toStop = stops.find((x) => x.seq === toSeq);
    const bad = (st) => !st || st.anomaly || st.rollback ||
      st.rankExcluded || (st.invalid && !st.pseudo);
    return bad(fromStop) || bad(toStop);
  }));
  if (!incident && e && Number.isFinite(e.iM) && storedIncUsable &&
      (incMin === null || incMin < e.iM)) {
    incMin = e.iM;
    incSegments = normalizeIncSegs(e).map((seg) => ({
      fromSeq: seg[1] ? originSeq : seg[0] - 1,
      toSeq: seg[1] ? originSeq : seg[0],
      from: seg[2] ?? null, to: seg[3] ?? null,
      origin: !!seg[1], pseudo: false,
      earlyPseudo: !seg[1] && !!(e.ep &&
        (Number.isFinite(e.ep[String(seg[0])]) ||
          Number.isFinite(e.ep[String(seg[0] - 1)]))),
      schedSec: seg[4] ?? null, schedTime: seg[5] ?? null,
      actualTime: seg[6] ?? null,
    })).filter((seg) => Number.isFinite(seg.fromSeq) &&
      Number.isFinite(seg.toSeq));
    if (pseudoSec !== null && e.pv && e.pv.seq === terminusSeq - 1 &&
        Number.isFinite(e.pv.min) && Number.isFinite(e.dt) &&
        delayMinutes(e.dt, pseudoSec - e.dt) - e.pv.min === incMin &&
        incMin > 0 &&
        !incSegments.some((seg) => !seg.origin &&
          seg.toSeq === terminusSeq)) {
      incSegments.push({ fromSeq: e.pv.seq, toSeq: terminusSeq,
        from: e.pv.name, to: e.d, origin: false, pseudo: true,
        earlyPseudo: !!(e.ep &&
          Number.isFinite(e.ep[String(e.pv.seq)])),
        schedSec: Number.isFinite(e.pv.sched) && e.dt >= e.pv.sched
          ? e.dt - e.pv.sched : null,
        schedTime: e.dt, actualTime: pseudoSec });
    }
    incSegments.sort((a, b) =>
      (a.origin ? -Infinity : a.toSeq) - (b.origin ? -Infinity : b.toSeq));
  }
  const incCount = incSegments.length;
  markDetailIncStops(stops, incSegments, incMin);
  // 終点実績が無い（未到着・未来へ修正されて撤回済み）間は
  // 無効化バッジを出さない（2026-12-25 修正。運行中なのに
  // 終点実績無効化・除外が付く事例。最大値・最大増加の再計算は
  // 上で済んでいるため、ここで表示用フラグだけ落とす。確定
  // アーカイブにも実績なしの無効化フラグは残さない）
  if (terminusStop.actual === null && !terminusStop.pseudo) {
    terminusStop.invalid = false;
  }
  return {
    stops, maxSeq, maxDelayMin,
    incMin, incCount, incSegments,
    anomalies: ansRanges.map((r) => {
      return {
        fs: r.fs,
        ts: r.ts,
        from: r.f,
        to: r.t,
        count: r.n,
        time: Number.isFinite(r.tm) ? r.tm - dayStart : null,
        endTime: Number.isFinite(r.te ?? r.tm)
          ? (r.te ?? r.tm) - dayStart : null,
        source: r.how ?? r.src ?? null,
        invalidUntil: Number.isFinite(r.inv) ? r.inv - dayStart : null,
        lastCounted: anomalyLastCounted(r, terminusSeq) &&
          stops.some((st) => st.seq === r.ts && !st.anomaly &&
            !st.rollback),
      };
    }),
    terminusPseudo: pseudoSec !== null,
    earlyPseudoCount: stops.filter((st) => st.earlyPseudo).length,
    vehicleLabel: (e && e.veh) ||
      (blobTrip && blobTrip.vehLabel) || null,
  };
}
// API 形式の便詳細。stops は定刻・通過時刻とも運行日開始00:00からの
// 秒（24時以降は86400超）、delayMin は表示時刻同士の差（分）。
function rankingDetailToApi(serviceDate, id, header, core, finalized) {
  if (!core) return null;
  return {
    serviceDate, id,
    op: header.op || (id.includes(":") ? id.split(":")[0] : ""),
    route: rankingDisplayRoute(header.r, header.rr, header.o, header.d),
    routeRaw: header.rr ?? header.r ?? null,
    office: header.of ?? null,
    origin: header.o ?? null, originTime: header.ot ?? null,
    dest: header.d ?? null, destTime: header.dt ?? null,
    vehicleLabel: core.vehicleLabel || null,
    running: !!core.running,
    anomalies: core.anomalies || [],
    finalized: !!finalized,
    terminusPseudo: !!core.terminusPseudo,
    earlyPseudoCount: core.earlyPseudoCount ??
      core.stops.filter((st) => st.earlyPseudo).length,
    maxSeq: core.maxSeq ?? null,
    maxDelayMin: core.maxDelayMin ?? null,
    // 最大増加と同点区間のヶ所数。incSegments は強調表示する
    // 同点最大の全区間で、停留所側の inc/incStart/incEnd が
    // 始点・終点の強調フラグ
    incMin: core.incMin ?? null,
    incCount: core.incCount ?? 0,
    incSegments: detailIncHighlightSegments(
      core.incSegments || [], core.incMin)
      .map((seg) => ({ fromSeq: seg.fromSeq, toSeq: seg.toSeq,
        from: seg.from ?? null, to: seg.to ?? null,
        origin: !!seg.origin, pseudo: !!seg.pseudo,
        earlyPseudo: !!seg.earlyPseudo })),
    stops: core.stops.map((st) => ({
      seq: st.seq, name: st.name, sched: st.sched, kind: st.kind,
      actual: st.actual,
      delayMin: st.actual === null ? null
        : delayMinutes(st.sched, st.actual - st.sched),
      anomaly: !!st.anomaly, anomalyEnd: !!st.anomalyEnd,
      ...(st.rankExcluded ? { rankExcluded: true } : {}),
      invalid: !!st.invalid, pseudo: !!st.pseudo,
      earlyPseudo: !!st.earlyPseudo,
      rollback: !!st.rollback,
      excludedActual: st.excludedActual ?? null,
      max: core.maxSeq !== null && st.seq === core.maxSeq,
      inc: !!st.inc, incStart: !!st.incStart, incEnd: !!st.incEnd,
      incOrigin: !!st.incOrigin,
    })),
  };
}
// 確定アーカイブ用の圧縮レコード（自己完結型の並列配列）。
// 名前は日ごとの名前辞書（detailDay:<日付>:__names）の index で持つ。
// flags は停留所ごとのビット列（1=異常区間内、2=終点無効化、
// 4=みなし終点、8=通過時刻の巻き戻りで計算から除外、
// 16=異常区間末、32=みなし早着）。
// kind は "d"/"a" の文字列。
// 最大増加区間は incMin・incCount（同点のヶ所数）と、強調表示する
// 同点最大の全区間を incSegs [[始点seq, 終点seq, 始発区間か,
// みなし終点か, みなし早着か]] で持つ。この項目が無い旧レコードや、同点区間を
// 先頭1ヶ所だけ保存していた旧レコードは、読み出し時に各停実績
// から再計算して全区間を強調する。
function rankingDetailArchiveRecord(header, core) {
  if (!core) return null;
  return {
    v: 1,
    op: header.op || null, r: header.r ?? null, of: header.of ?? null,
    // 種別バッジ（特快／SNS／植木IC経由／各停。前処理メタ bd 由来。
    // 区間フィルターの経路選択肢用。無い旧レコードは停車パターン
    // から補う）
    bd: header.bd ?? null,
    // 路線名の経由地表示に載っている停留所（前処理メタ vp 由来。
    // 名前辞書 index 列。区間フィルターの経路表記の最重要の
    // 重み付け用。無い旧レコードは保持中メタの一致便から補う）
    vp: Array.isArray(header.vp) && header.vp.length ? header.vp : null,
    // 経由地表示の道路名・地区名（前処理メタ vw 由来。
    // [[言葉, 種別, [必須停留所名...]?], ...]。無い旧レコードは
    // 保持中メタの一致便から補う）
    vw: Array.isArray(header.vw) && header.vw.length ? header.vw : null,
    veh: core.vehicleLabel || null,
    maxSeq: core.maxSeq ?? null, maxDelayMin: core.maxDelayMin ?? null,
    incMin: core.incMin ?? null, incCount: core.incCount ?? 0,
    incSegs: detailIncHighlightSegments(
      core.incSegments || [], core.incMin)
      .map((seg) => [seg.fromSeq, seg.toSeq,
        seg.origin ? 1 : 0, seg.pseudo ? 1 : 0,
        seg.earlyPseudo ? 1 : 0]),
    terminusPseudo: !!core.terminusPseudo,
    earlyPseudoCount: core.earlyPseudoCount ??
      core.stops.filter((st) => st.earlyPseudo).length,
    ans: (core.anomalies || []).map((a) => [a.fs, a.ts, a.from, a.to,
      a.count, a.time, a.endTime, a.source, a.lastCounted ? 1 : 0,
      a.invalidUntil ?? null]),
    xa: Object.fromEntries(core.stops
      .filter((st) => st.excludedActual !== null &&
        st.excludedActual !== undefined)
      .map((st) => [st.seq, st.excludedActual])),
    q: core.stops.map((st) => st.seq),
    n: core.stops.map((st) => st.nameIdx),
    s: core.stops.map((st) => st.sched),
    k: core.stops.map((st) => (st.kind === "arr" ? "a" : "d")).join(""),
    // 通過時刻は定刻との差（遅れ秒）で持つ（容量節約。未観測は null）
    y: core.stops.map((st) =>
      st.actual === null ? null : st.actual - st.sched),
    // flags ビット16: 異常区間末（回復停留所・集計対象）、
    // ビット32: みなし早着（通過時刻は位置時刻、遅れ秒は負値）
    f: core.stops.map((st) =>
      (st.anomaly ? 1 : 0) | (st.invalid ? 2 : 0) | (st.pseudo ? 4 : 0) |
      (st.rollback ? 8 : 0) | (st.anomalyEnd ? 16 : 0) |
      (st.earlyPseudo ? 32 : 0) | (st.rankExcluded ? 64 : 0)),
  };
}
function rankingDetailRecordToApi(serviceDate, id, record, names) {
  if (!record || !Array.isArray(record.q) || !Array.isArray(names)) return null;
  const core = {
    vehicleLabel: record.veh || null,
    terminusPseudo: !!record.terminusPseudo,
    earlyPseudoCount: record.earlyPseudoCount ?? null,
    maxSeq: record.maxSeq ?? null,
    maxDelayMin: record.maxDelayMin ?? null,
    stops: record.q.map((seq, i) => ({
      seq, nameIdx: record.n[i], name: names[record.n[i]] ?? "",
      sched: record.s[i],
      kind: record.k && record.k[i] === "a" ? "arr" : "dep",
      actual: record.y[i] === null || record.y[i] === undefined
        ? null : record.s[i] + record.y[i],
      anomaly: !!((record.f[i] || 0) & 1),
      anomalyEnd: !!((record.f[i] || 0) & 16),
      invalid: !!((record.f[i] || 0) & 2),
      pseudo: !!((record.f[i] || 0) & 4),
      earlyPseudo: !!((record.f[i] || 0) & 32),
      rollback: !!((record.f[i] || 0) & 8),
      rankExcluded: !!((record.f[i] || 0) & 64),
      excludedActual: record.xa && Number.isFinite(record.xa[seq])
        ? record.xa[seq] : null,
      inc: false, incStart: false, incEnd: false, incOrigin: false,
    })),
  };
  // 極端なみなし早着の抑止（2026-12-19 ユーザー指摘）と、
  // ひとつ前通過必須（2026-12-19 ユーザー決定）。確定アーカイブに
  // 保存済みのみなし終点でも、終点定刻より15分以上早いものと、
  // 終点のひとつ前に通過記録（異常区間・巻き戻りを除く実績）が
  // 無いものはデータ欠測扱いで外し、終点行は未観測に戻す
  // （最大遅れ強調・最大増加はこの後の再計算で作り直される）。
  // 保存済みのみなし時刻（旧距離補正済みならその値）のまま
  // 判定する（過去確定分には遡及しない）
  {
    const termStop = core.stops[core.stops.length - 1];
    const prevStop = core.stops.length >= 2
      ? core.stops[core.stops.length - 2] : null;
    const prevPassed = !!(prevStop && termStop &&
      prevStop.seq === termStop.seq - 1 && prevStop.actual !== null &&
      !prevStop.anomaly && !prevStop.rollback);
    if (termStop && termStop.pseudo && termStop.actual !== null &&
        (!prevPassed ||
         !pseudoTerminusPlausible(termStop.actual, termStop.sched))) {
      termStop.actual = null;
      termStop.pseudo = false;
      core.terminusPseudo = false;
      if (core.maxSeq === termStop.seq) {
        core.maxSeq = null;
        core.maxDelayMin = null;
        for (const st of core.stops) {
          if (st.actual === null || st.anomaly ||
              (st.invalid && !st.pseudo)) continue;
          const min = delayMinutes(st.sched, st.actual - st.sched);
          if (core.maxDelayMin === null || min > core.maxDelayMin) {
            core.maxDelayMin = min;
            core.maxSeq = st.seq;
          }
        }
      }
    }
  }
  // 異常区間そのものを保存していない旧レコードは、保存済み各停
  // 実績（秒）から同一秒刻印で再判定して区間・除外範囲・回復停を
  // 復元する。再判定で拾えない区間（位置記録判定・旧仕様等）は
  // 注記フラグの連続を除外部分とし、その次停留所を回復停とする
  // （回復停を数えるルール後の保存ではフラグは除外部分のみ）。
  // 区間を保存済みの新レコードはフラグをそのまま使う。
  core.anomalies = Array.isArray(record.ans)
    ? record.ans.map((a) => ({ fs: a[0], ts: a[1], from: a[2], to: a[3],
        count: a[4], time: a[5], endTime: a[6], source: a[7] ?? null,
        lastCounted: !!a[8], invalidUntil: a[9] ?? null }))
    : [];
  if (!Array.isArray(record.ans)) {
    const terminusSeq = core.stops.length
      ? core.stops[core.stops.length - 1].seq : null;
    const reps = core.stops
      .filter((st) => st.actual !== null && !st.pseudo &&
        !st.earlyPseudo)
      .map((st) => ({ seq: st.seq, name: st.name, sched: st.sched,
        time: st.actual, pt: null }));
    const hits = detectRankingAnomalies(reps,
      core.stops.length ? core.stops[0].seq : null, terminusSeq);
    if (hits.length) {
      for (const st of core.stops) {
        st.anomaly = inAnomalyExclusion(st.seq, hits, terminusSeq);
        st.anomalyEnd = hits.some((r) =>
          r.ts === st.seq && anomalyLastCounted(r, terminusSeq));
      }
      core.anomalies = hits.map((r) => ({
        fs: r.fs, ts: r.ts, from: r.f, to: r.t, count: r.n,
        time: r.tm, endTime: r.te, source: "restamp",
        lastCounted: anomalyLastCounted(r, terminusSeq),
      }));
      // 最大遅れ強調が除外停留所に付いていたら作り直し、回復停の
      // 遅れが保存済み最大値を上回る場合は強調を移す
      const maxStop = core.stops.find((st) => st.seq === core.maxSeq);
      if (maxStop && maxStop.anomaly) {
        core.maxSeq = null;
        core.maxDelayMin = null;
      }
      for (const st of core.stops) {
        if (st.actual === null || st.anomaly ||
            (st.invalid && !st.pseudo)) continue;
        const min = delayMinutes(st.sched, st.actual - st.sched);
        if (core.maxDelayMin === null || min > core.maxDelayMin) {
          core.maxDelayMin = min;
          core.maxSeq = st.seq;
        }
      }
    } else {
      for (let i = 0; i < core.stops.length; i++) {
        if (!core.stops[i].anomaly) continue;
        let j = i;
        while (j + 1 < core.stops.length && core.stops[j + 1].anomaly) j++;
        const grp = core.stops.slice(i, j + 1);
        const rec = core.stops[j + 1] || null;
        const lastCounted = !!(rec &&
          anomalyLastCounted({ ts: rec.seq }, terminusSeq));
        if (lastCounted) rec.anomalyEnd = true;
        const times = grp.filter((st) => st.actual !== null)
          .map((st) => st.actual);
        core.anomalies.push({
          fs: grp[0].seq,
          ts: lastCounted ? rec.seq : grp[grp.length - 1].seq,
          from: grp[0].name,
          to: lastCounted ? rec.name : grp[grp.length - 1].name,
          count: grp.length + (lastCounted ? 1 : 0),
          time: times.length ? Math.min(...times) : null,
          endTime: times.length ? Math.max(...times) : null,
          source: "old",
          lastCounted,
        });
        i = j;
      }
    }
  }
  // 巻き戻り対策前に保存されたアーカイブ詳細（flags にビット8が無い）
  // でも、通過時刻から検出して注記し、最大遅れ強調から外す
  // 旧仕様の一斉刻印時刻までの無効化（invalidUntil あり）が
  // 保存されたレコードでは、無効化した実績を巻き戻り判定の
  // 基準にしない（invalidUntil が無いレコードは従来どおり、
  // 異常区間の除外停留所だけを基準から外し区間末は使う）
  const recordInvalidUntil = (core.anomalies || [])
    .map((a) => a.invalidUntil)
    .filter((t) => Number.isFinite(t));
  const invalidUntilSec = recordInvalidUntil.length
    ? Math.max(...recordInvalidUntil) : null;
  const rollbackSeqs = detectRollbackSeqs(
    core.stops.filter((st) => st.actual !== null && !st.pseudo &&
        !st.earlyPseudo && !st.anomaly &&
        (invalidUntilSec === null || st.actual > invalidUntilSec))
      .map((st) => ({ seq: st.seq, time: st.actual })),
    core.stops.length ? core.stops[0].seq : null);
  for (const st of core.stops) {
    if (rollbackSeqs.has(st.seq)) st.rollback = true;
  }
  if (core.maxSeq !== null && rollbackSeqs.has(core.maxSeq)) {
    core.maxSeq = null;
    core.maxDelayMin = null;
    for (const st of core.stops) {
      if (st.actual === null || st.rollback || st.anomaly ||
          st.rankExcluded || (st.invalid && !st.pseudo)) continue;
      const min = delayMinutes(st.sched, st.actual - st.sched);
      if (core.maxDelayMin === null || min > core.maxDelayMin) {
        core.maxDelayMin = min;
        core.maxSeq = st.seq;
      }
    }
  }
  // 最大増加区間の強調。各停実績から再計算した同点最大の全区間を
  // 基本とする（同点区間を先頭1ヶ所だけ保存していた旧レコードでも
  // 全区間を強調できる）。保存済み最大増加の方が大きい場合だけ
  // 保存済み区間を使う（実績が詳細に残っていない等。その場合に
  // 旧レコードで保存されていない同点区間は復元できない）。
  // 保存済み区間の端点が読み出し時の巻き戻り・異常注記調整で
  // 除外対象になっていたら再計算に切り替える
  {
    const computed = detailIncFromStops(core.stops);
    let incSegments = computed.segments;
    core.incMin = computed.incMin;
    core.incCount = incSegments.length;
    if (Array.isArray(record.incSegs) && record.incSegs.length &&
        Number.isFinite(record.incMin) &&
        (computed.incMin === null || computed.incMin < record.incMin)) {
      const bySeq = new Map(core.stops.map((st) => [st.seq, st]));
      const stored = record.incSegs.map((seg) => {
        const fromStop = bySeq.get(seg[0]);
        const toStop = bySeq.get(seg[1]);
        return { fromSeq: seg[0], toSeq: seg[1],
          from: seg[2] ? null : (fromStop ? fromStop.name : null),
          to: toStop ? toStop.name : null,
          origin: !!seg[2], pseudo: !!seg[3],
          earlyPseudo: !!seg[4],
          fromStop, toStop };
      });
      const usableStop = (st) => st && !st.rollback && !st.anomaly &&
        !st.rankExcluded && !(st.invalid && !st.pseudo);
      if (stored.every((seg) =>
          usableStop(seg.fromStop) && usableStop(seg.toStop) &&
          // 抑止された極端なみなし終点由来の区間は使わない
          !(seg.pseudo && !core.terminusPseudo))) {
        incSegments = stored;
        core.incMin = record.incMin;
        core.incCount = Number.isFinite(record.incCount)
          ? record.incCount : stored.length;
      }
    }
    core.incSegments = incSegments;
    markDetailIncStops(core.stops, incSegments, core.incMin);
  }
  return rankingDetailToApi(serviceDate, id, record, core, true);
}

// ---------- 区間フィルター（2026-12-19 ユーザー要望） ----------
// 始点・終点の停留所名を指定し、その順に両方を通る便を抽出する。
// 停留所は名前で指定する（同名の停留所が複数ある場合は名前単位で
// まとめて扱う。のりば・事業者ごとの区別はしない）。逆方向に通る便は
// 対象外。同じ便で始点・終点が複数回現れる場合（環状線等）は、
// 両端とも実績が使える組み合わせを優先し、その中で最も早い
// 始点→終点の組み合わせを使う。
// 区間内の遅れ時間は「終点の遅れ分 − 始点の遅れ分」（区間での
// 遅れ増加）で、代表実績は最大遅れと同基準（原則発車、降車専用・
// 終点は到着。みなし終点・みなし早着も含む）。異常区間・巻き戻り・
// 無効化された実績は使わず、その場合は区間実績なし（null）として
// 便自体は抽出対象に残す（並び替えでは末尾）。
// 計算は蓄積側で行う。当日分はメタ＋実績ブロブから候補便だけ
// 詳細を生成し、過去日は detailDay アーカイブを日付範囲で読む
// （1日約4,100行。Pages側の共有キャッシュで同じ区間の再計算を
// 抑えるため、rows_read はキャッシュミス時のみ発生する）。
// 経路違いの選択（2026-12-19 ユーザー要望）: 「経路」は始点→終点間
// の経由停留所名の並びで区別する（事業者・系統を混ぜると桜町BT→
// 熊本駅前で54グループに膨らむが、経由だけなら5グループに収まる。
// 2026-12-14確定分で確認）。区間実績が無い便も経路は停留所並びから
// 決まるため、同じ経路選択の対象になる。応答には経路一覧
// （routes: 経由・便数・区間実績あり便数・定刻所要の範囲・事業者・
// 系統表示の代表）と便ごとの routeId を含める。経路IDは経由並びの
// ハッシュで、日付が変わっても同じ経路は同じIDになる。
function sectionStopUsable(st) {
  return !!st && st.actual !== null && st.actual !== undefined &&
    !st.anomaly && !st.rollback && !st.rankExcluded &&
    !(st.invalid && !st.pseudo);
}
function rankingSectionMetric(stops, fromName, toName) {
  if (!Array.isArray(stops) || !fromName || !toName || fromName === toName) {
    return null;
  }
  let best = null;
  for (let i = 0; i < stops.length; i++) {
    if (stops[i].name !== fromName) continue;
    for (let j = i + 1; j < stops.length; j++) {
      if (stops[j].name !== toName) continue;
      const from = stops[i], to = stops[j];
      const measured = sectionStopUsable(from) && sectionStopUsable(to) &&
        to.actual >= from.actual;
      const cand = { from, to, measured,
        viaNames: stops.slice(i + 1, j).map((st) => st.name) };
      if (!best || (measured && !best.measured)) best = cand;
      break; // この始点に対しては最初の終点だけを見る
    }
    if (best && best.measured) break;
  }
  if (!best) return null;
  const { from, to, measured, viaNames } = best;
  const fromDelayMin = measured
    ? delayMinutes(from.sched, from.actual - from.sched) : null;
  const toDelayMin = measured
    ? delayMinutes(to.sched, to.actual - to.sched) : null;
  return {
    fromSeq: from.seq, toSeq: to.seq,
    fromKind: from.kind, toKind: to.kind,
    fromSched: from.sched, toSched: to.sched,
    fromActual: measured ? from.actual : null,
    toActual: measured ? to.actual : null,
    fromDelayMin, toDelayMin,
    sectionDelayMin: measured ? toDelayMin - fromDelayMin : null,
    travelSec: measured ? to.actual - from.actual : null,
    schedTravelSec: to.sched >= from.sched ? to.sched - from.sched : null,
    fromPseudo: !!from.pseudo, toPseudo: !!to.pseudo,
    fromEarlyPseudo: !!from.earlyPseudo, toEarlyPseudo: !!to.earlyPseudo,
    // 経路判定用の経由停留所名列。rankingSectionRoutes で routeId に
    // 変換して応答からは落とす（便ごとに送ると容量が膨らむため）
    viaNames,
  };
}
// 経路ID: 経由停留所名の並びの FNV-1a ハッシュ。日付が変わっても
// 同じ経路は同じIDになる（選択状態を日付切替でも引き継げる）。
function rankingSectionRouteId(viaNames) {
  const s = (viaNames || []).join("\u0001");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `r${h.toString(16).padStart(8, "0")}-${(viaNames || []).length}`;
}
function rankingSectionRouteLabel(viaNames) {
  const via = viaNames || [];
  if (!via.length) return "途中停車なし";
  if (via.length <= 4) return `${via.join("・")}経由`;
  return `${via[0]}・${via[1]}・…・${via[via.length - 2]}・` +
    `${via[via.length - 1]}経由（途中${via.length}停）`;
}
// 種別バッジ（2026-12-19 ユーザー要望）: 区間フィルターの経路
// 選択肢で、空港リムジンバスは特快、ひのくに号はSNS／植木IC経由／
// 各停のバッジをそれぞれ付ける。判定の正は前処理が ranking.json の
// 便メタ bd に記録する値（GTFS route_long_name 由来。特快は AP-1、
// ひのくに号は route_long_name の各停／植木／SNS 表記）で、
// 詳細アーカイブにも bd を保存する。bd が無い過去日・旧メタは、
// 系統表示名・生コード・停車パターンから補う:
// - 特快: 生コード AP-1。生コードが無い場合は空港リムジンで
//   停車が桜町バスターミナル・通町筋・阿蘇くまもと空港だけの便
//   （AP-2／AP-3 は県庁前・自衛隊前等に停まるため該当しない）
// - ひのくに号: 植木ICに停まらなければ SNS（益城インター口経由）。
//   植木ICに停まる便は、高速停留所に細かく停まる各停
//   （鹿央・小原・山川・瀬高・久留米IC・宮の陣等に停車）と、
//   菊水IC・八女IC・広川・基山・筑紫野だけの植木IC経由に分ける
const RANKING_SECTION_BADGE_ORDER = ["特快", "SNS", "植木IC経由", "各停"];
function rankingSectionServiceBadge(routeLabel, rawCode, stopNames,
    storedBadge) {
  if (RANKING_SECTION_BADGE_ORDER.includes(storedBadge)) {
    return storedBadge;
  }
  if (storedBadge === "スーパーノンストップ") return "SNS";
  const code = String(rawCode || "").trim();
  const names = (stopNames || []).filter(Boolean)
    .map((n) => String(n).replace(/\s/g, "")
      .replace(/ＩＣ/g, "IC").replace(/Ｉ/g, "I"));
  if (code === "AP-1") return "特快";
  if (routeLabel === "空港リムジン") {
    const tokkaiStops = new Set(["桜町バスターミナル",
      "熊本桜町バスターミナル", "通町筋", "阿蘇くまもと空港"]);
    return names.length && names.every((n) => tokkaiStops.has(n))
      ? "特快" : null;
  }
  if (routeLabel === "ひのくに号") {
    if (!names.some((n) => n.startsWith("植木"))) return "SNS";
    const kakuteiStops = ["鹿央", "小原", "山川", "瀬高",
      "久留米IC", "宮の陣"];
    return names.some((n) =>
      kakuteiStops.some((k) => n.startsWith(k)))
      ? "各停" : "植木IC経由";
  }
  return null;
}
// 経路表記の主要バス停判定用に、経由停留所名ごとの「その日に
// その停留所を通る便数」（全事業者・全便。同じ便で複数回現れても
// 1便）を数える。tripStopNameLists は便ごとの停留所名列で、
// 当日分は保持中メタ、過去日は読み込み済み detailDay から作る
// ため追加の行読みは無い。wantedNames（経路の経由停留所の和集合）
// にある停留所だけ返す。
function rankingSectionStopImportance(tripStopNameLists, wantedNames) {
  const wanted = new Set(wantedNames || []);
  const counts = {};
  if (!wanted.size) return counts;
  for (const list of tripStopNameLists || []) {
    if (!Array.isArray(list)) continue;
    const seen = new Set();
    for (const name of list) {
      if (!name || seen.has(name) || !wanted.has(name)) continue;
      seen.add(name);
      counts[name] = (counts[name] || 0) + 1;
    }
  }
  return counts;
}
// 路線名の経由地表示に載っている停留所（前処理メタ vp。省略表記も
// 解決済み。2026-12-20 ユーザー要望で経路表記の最重要の重み付け）と
// 道路名・地区名の言葉（前処理メタ vw。2026-12-30 整理で言葉その
// ものを経路表記候補にする。K5-1東バイパス例外含む）。
// vp/vw が無い過去日（詳細アーカイブ導入前・vw導入前）は、保持中
// メタ（当日分）の便から「事業者・系統表示名・停留所名列」が一致
// する便の vp/vw で補う。同じキーで食い違う場合は誤判定を避けて
// 補わない。戻り値は {stops, words}（words は
// [{label, kind, req}]）。
function rankingSectionViaWordsOf(vw) {
  const out = [];
  const seen = new Set();
  for (const x of Array.isArray(vw) ? vw : []) {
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
    out.push({ label, kind, req: reqList });
  }
  return out;
}
function rankingSectionViaPointFallbackMap(meta) {
  const map = new Map();
  if (!meta || !Array.isArray(meta.names) || !meta.trips) return map;
  for (const [id, mt] of Object.entries(meta.trips)) {
    if (!mt) continue;
    const stops = [...new Set((Array.isArray(mt.vp) ? mt.vp : [])
      .map((idx) => meta.names[idx]).filter(Boolean))].sort();
    const words = rankingSectionViaWordsOf(mt.vw);
    if (!stops.length && !words.length) continue;
    const op = id.includes(":") ? id.split(":")[0] : "";
    const seq = (mt.s || []).map((st) => meta.names[st[1]] || "");
    const key = [op, mt.r || "", seq.join("\u001f")].join("\u001f");
    const value = { stops, words };
    const prev = map.get(key);
    if (prev === undefined) {
      map.set(key, value);
    } else if (prev !== null &&
        JSON.stringify(prev) !== JSON.stringify(value)) {
      map.set(key, null); // 食い違う場合は補わない
    }
  }
  return map;
}
function rankingSectionViaPointFallback(map, op, routeLabel, stopNames) {
  if (!map || !map.size) return { stops: [], words: [] };
  const key = [op || "", routeLabel || "",
    (stopNames || []).join("\u001f")].join("\u001f");
  return map.get(key) || { stops: [], words: [] };
}
// 便ごとの区間実績（metric.viaNames 付き）に経路IDを付け、経路一覧を
// 集計する。items は [{id, metric, op, routeLabel, badge,
// viaPointStops, viaWords}]。trips は便ID→指標（viaNames を落とし
// routeId を付けたもの）、routes は便数降順の経路一覧（種別バッジの
// 代表 badges と、路線名の経由地表示に載っている停留所の便数
// viaPoints、道路名・地区名の言葉の便数 viaWords 付き。経路内に
// 種別の違う便が混在する場合はバッジが複数入る）。区間実績が無い
// 便も経路には数える。既存の読み出し範囲内での集計のみで、
// rows_read への追加影響は無い。
function rankingSectionRoutes(items) {
  const trips = {};
  const byKey = new Map(); // 経由並びJSON -> 集計
  const usedIds = new Map(); // routeId -> 経由並びJSON（衝突回避）
  for (const item of items || []) {
    const metric = item && item.metric;
    if (!item || !metric) continue;
    const via = Array.isArray(metric.viaNames) ? metric.viaNames : [];
    const key = JSON.stringify(via);
    let agg = byKey.get(key);
    if (!agg) {
      let routeId = rankingSectionRouteId(via);
      if (usedIds.has(routeId) && usedIds.get(routeId) !== key) {
        let n = 2;
        while (usedIds.has(`${routeId}-${n}`)) n += 1;
        routeId = `${routeId}-${n}`;
      }
      usedIds.set(routeId, key);
      agg = {
        id: routeId,
        label: rankingSectionRouteLabel(via),
        via: [...via],
        viaCount: via.length,
        count: 0,
        measuredCount: 0,
        schedTravelMinMin: null,
        schedTravelMinMax: null,
        operators: new Set(),
        routeLabelCounts: new Map(),
        badgeCounts: new Map(),
        viaPointCounts: new Map(),
        viaWordCounts: new Map(),
      };
      byKey.set(key, agg);
    }
    agg.count += 1;
    if (Number.isFinite(metric.sectionDelayMin)) agg.measuredCount += 1;
    if (Number.isFinite(metric.schedTravelSec)) {
      const min = Math.round(metric.schedTravelSec / 60);
      agg.schedTravelMinMin = agg.schedTravelMinMin === null
        ? min : Math.min(agg.schedTravelMinMin, min);
      agg.schedTravelMinMax = agg.schedTravelMinMax === null
        ? min : Math.max(agg.schedTravelMinMax, min);
    }
    if (item.op) agg.operators.add(item.op);
    if (item.routeLabel) {
      agg.routeLabelCounts.set(item.routeLabel,
        (agg.routeLabelCounts.get(item.routeLabel) || 0) + 1);
    }
    if (item.badge) {
      agg.badgeCounts.set(item.badge,
        (agg.badgeCounts.get(item.badge) || 0) + 1);
    }
    // 路線名の経由地表示に載っている停留所（区間の経由停留所に
    // あるものだけ。同じ便で複数回現れても1便）
    if (Array.isArray(item.viaPointStops)) {
      const viaSet = new Set(via);
      for (const stop of new Set(item.viaPointStops)) {
        if (stop && viaSet.has(stop)) {
          agg.viaPointCounts.set(stop,
            (agg.viaPointCounts.get(stop) || 0) + 1);
        }
      }
    }
    // 経由地表示の道路名・地区名（言葉そのものが表記候補。
    // 必須停留所 req の有無で区別して数える）
    for (const word of rankingSectionViaWordsOf(item.viaWords)) {
      const key = [word.label, word.kind,
        word.req.join("\u001f")].join("\u001f");
      const prev = agg.viaWordCounts.get(key);
      if (prev) prev.count += 1;
      else agg.viaWordCounts.set(key, { ...word, count: 1 });
    }
    const { viaNames, ...rest } = metric;
    trips[item.id] = { ...rest, routeId: agg.id };
  }
  const routes = [...byKey.values()]
    .sort((a, b) => b.count - a.count || a.viaCount - b.viaCount ||
      a.label.localeCompare(b.label, "ja"))
    .map((agg) => ({
      id: agg.id,
      label: agg.label,
      via: agg.via,
      viaCount: agg.viaCount,
      count: agg.count,
      measuredCount: agg.measuredCount,
      schedTravelMinMin: agg.schedTravelMinMin,
      schedTravelMinMax: agg.schedTravelMinMax,
      operators: [...agg.operators].sort(),
      // 系統表示の代表（便数降順で最大5件）と系統表示の総数
      routeLabels: [...agg.routeLabelCounts.entries()]
        .sort((a, b) => b[1] - a[1] ||
          String(a[0]).localeCompare(String(b[0]), "ja"))
        .slice(0, 5)
        .map(([label, count]) => ({ label, count })),
      routeLabelCount: agg.routeLabelCounts.size,
      // 種別バッジ（特快／SNS／植木IC経由／各停。便数降順、
      // 同数は上記の順）。混在経路では複数入る
      badges: [...agg.badgeCounts.entries()]
        .sort((a, b) => b[1] - a[1] ||
          RANKING_SECTION_BADGE_ORDER.indexOf(a[0]) -
            RANKING_SECTION_BADGE_ORDER.indexOf(b[0]))
        .map(([label, count]) => ({ label, count })),
      // 路線名の経由地表示に載っている停留所と、その停留所が
      // 経由地表示に載っている便数（経路表記の最重要の重み付け用）
      viaPoints: [...agg.viaPointCounts.entries()]
        .sort((a, b) => b[1] - a[1] ||
          String(a[0]).localeCompare(String(b[0]), "ja"))
        .map(([label, count]) => ({ label, count })),
      // 経由地表示の道路名・地区名と、その言葉が載っている便数
      // （言葉そのものを経路表記候補にする用。req は区間内で
      // 必須の停留所名）
      // 同数は経由地表示の並び順（手前の区間の言葉が先）を保つ
      viaWords: [...agg.viaWordCounts.values()]
        .sort((a, b) => b.count - a.count),
    }));
  return { trips, routes };
}

// 区間フィルター候補の絞り込み（2026-12-19 ユーザー要望）:
// 始点（または終点）を確定したら、もう片方は直通バスがある
// （その2停留所をその順に通る便が存在する）停留所だけを候補に出す。
// stopIndexLists は便ごとの停留所名index列、names は名前辞書。
// side="from": anchorName を始点として後ろに現れる停留所、
// side="to": anchorName を終点として前に現れる停留所を返す。
// 同じ便で複数回現れても便数は1便と数える。戻り値は
// [{name, count}]（便数降順、同数は名前順）。
function rankingSectionReachable(stopIndexLists, names, anchorName, side) {
  if (!Array.isArray(stopIndexLists) || !Array.isArray(names) ||
      !anchorName || (side !== "from" && side !== "to")) return [];
  const anchorIdx = names.indexOf(anchorName);
  if (anchorIdx < 0) return [];
  const counts = new Map(); // nameIdx -> 便数
  for (const list of stopIndexLists) {
    if (!Array.isArray(list)) continue;
    const seen = new Set();
    if (side === "from") {
      let after = false;
      for (const idx of list) {
        if (after && idx !== anchorIdx) seen.add(idx);
        if (idx === anchorIdx) after = true;
      }
    } else {
      let before = [];
      for (const idx of list) {
        if (idx === anchorIdx) {
          for (const b of before) if (b !== anchorIdx) seen.add(b);
        } else {
          before.push(idx);
        }
      }
    }
    for (const idx of seen) counts.set(idx, (counts.get(idx) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([idx]) => names[idx])
    .map(([idx, count]) => ({ name: names[idx], count }))
    .sort((a, b) => b.count - a.count ||
      String(a.name).localeCompare(String(b.name), "ja"));
}

// 当日分の作業コピーと過去日付アーカイブから、現在の運行日に対する
// today / prev を選ぶ。運行日切替直後（再開観測前）でも、前日分が
// prev として返り、当日分は null になる。保持範囲外（2026-12-12 以前
// や90日より古い日）は返さない。
// slots: { ranking（作業コピー）, archiveOf(dateStr) -> state|null }
function selectRankingDays(slots, serviceDate, catSig = null) {
  const yesterday = prevDateStr(serviceDate);
  const work = slots.ranking && slots.ranking.serviceDate === serviceDate
    ? slots.ranking : null;
  const todayState = work ||
    (rankingDateRetained(serviceDate, serviceDate) ? slots.archiveOf(serviceDate) : null);
  let prevState = rankingDateRetained(yesterday, serviceDate)
    ? slots.archiveOf(yesterday) : null;
  if (!prevState && slots.ranking && slots.ranking.serviceDate === yesterday &&
      rankingDateRetained(yesterday, serviceDate)) {
    prevState = slots.ranking; // 切替直後でアーカイブ前
  }
  const shiftCtxFor = typeof slots.shiftContextFor === "function"
    ? slots.shiftContextFor : () => null;
  return {
    today: rankingDayToApi(todayState,
      !!work && todayState === work && !work.finalized, catSig,
      todayState ? shiftCtxFor(todayState,
        !!work && todayState === work && !work.finalized) : null),
    prev: rankingDayToApi(prevState, false, catSig,
      prevState ? shiftCtxFor(prevState, false) : null),
  };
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
// キャッシュ無効化が必須: 2026-12-13、キャッシュ制御なしの fetch が
// Cloudflare 側のサブリクエストキャッシュに残った古い .bin 応答に
// 固定され、蓄積が約06:24のスナップショットを観測し続けた。
// cf.cacheTtl=0 だけでは DO 所在コロのキャッシュを回避できず、
// 凍結が続いた（2026-12-13 07:33 実測: 全8フィードが06:25固定）。
// そのため URL に観測時刻のクエリを付けてキャッシュキーを毎回変える
// （上流 Apache はクエリを無視する。観測は1分間隔・8フィードなので
// 上流負担は小さい）。
// あわせて FeedHeader.timestamp で鮮度を判定し、古い応答は
// tuStale/vpStale として蓄積から外す（feedHealthOf で可視化）。
async function fetchFeeds(nowUnix) {
  const feeds = {};
  await Promise.all(OPERATORS.map(async (op) => {
    const merged = { tripUpdates: new Map(), vehicles: new Map(),
      tuOk: false, vpOk: false, tuStale: false, vpStale: false,
      tuHeaderTs: null, vpHeaderTs: null };
    for (const kind of ["trip_update", "vpos_update"]) {
      try {
        const res = await fetch(`${UPSTREAM_BASE}/${op}_${kind}.bin?t=${nowUnix}`, {
          cf: { cacheTtl: 0, cacheEverything: false },
          headers: { "Cache-Control": "no-cache" },
        });
        if (!res.ok) continue;
        const parsed = parseFeed(new Uint8Array(await res.arrayBuffer()));
        for (const [k, v] of parsed.tripUpdates) merged.tripUpdates.set(k, v);
        for (const [k, v] of parsed.vehicles) merged.vehicles.set(k, v);
        const headerTs = parsed.headerTimestamp ?? null;
        const stale = headerTs !== null && nowUnix - headerTs > STALE_FEED_SEC;
        if (kind === "trip_update") {
          merged.tuOk = true; merged.tuHeaderTs = headerTs; merged.tuStale = stale;
        } else {
          merged.vpOk = true; merged.vpHeaderTs = headerTs; merged.vpStale = stale;
        }
      } catch (_e) { /* この事業者だけ失敗として扱う */ }
    }
    feeds[op] = merged;
  }));
  return feeds;
}

// フィード鮮度の要約（状態保存・API・ログ用）。
function feedHealthOf(feeds, nowUnix) {
  const stale = [];
  const headerTs = {};
  for (const op of OPERATORS) {
    const f = feeds[op];
    if (!f) continue;
    headerTs[op] = { tu: f.tuHeaderTs ?? null, vp: f.vpHeaderTs ?? null };
    if (f.tuStale) stale.push({ op, kind: "trip_update",
      headerTs: f.tuHeaderTs, ageSec: nowUnix - f.tuHeaderTs });
    if (f.vpStale) stale.push({ op, kind: "vpos_update",
      headerTs: f.vpHeaderTs, ageSec: nowUnix - f.vpHeaderTs });
  }
  return { checkedAt: nowUnix, stale, headerTs };
}

// ---------- デバッグモード用12時間前再現記録 ----------
// スナップショット payload（gzip+base64化して1行に保存する中身）:
// {
//   v: 1, t: 記録時刻unix秒, serviceDate, dataVersion, rtGeneratedAt,
//   rt: { <op>: [tuOk, vpOk, tuHeaderTs, vpHeaderTs,
//                 trips, vehicles, alerts] },
//     trips:    [[便index|生trip_id, 運休0/1,
//                 [[seq, 到着値, 発車値, flags], ...]], ...]
//               到着値/発車値は原則「定刻比の遅れ秒」（絶対時刻が
//               来た場合は定刻との差へ換算。表示側は時刻優先で
//               同じ結果になる）。定刻が分からない seq は絶対時刻
//               そのものを入れ flags に印を付ける
//               （flags: 1=通過, 2=到着が絶対時刻, 4=発車が絶対時刻）
//     vehicles: [[便index|生trip_id, current_stop_sequence,
//                 current_status, 車両番号, stop_id], ...]
//     alerts:   [[見出し, 本文], ...]
//   obs: [[便index, 実績遅れ秒配列, 到着差分配列|null, 終点flag,
//          終点到着予測の記録時刻比差秒|null, vehSeq, vehStatusCode,
//          車両番号, 最後の捕捉発車予測 [[seq, 記録時刻比差秒], ...]|null],
//         ...]
//     実績遅れ秒配列は data.json の seq 列に整列した発車実績の
//     定刻比遅れ秒（未観測は null、末尾の null は切り捨て）。
//     到着差分は到着実績が発車実績と違う停留所だけ入れる
//     （このフィードでは通常同値のため大半は null で済む）。
//     終点flag: 0=未到着, 1=直接観測, 2=消失推定。
//     vehStatusCode: 0=null, 1=STOPPED_AT, 2=INCOMING_AT,
//     3=IN_TRANSIT_TO。
//   vehHistory: { 車両番号: [生trip_id, 観測時刻unix秒] }
//     環状線の観測リンク判定用。記録時点のRTで更新する前の値を
//     入れる（フロントが通常表示と同じ順序で判定できるように）。
// }
// 便indexは紐付けた data.json 版の trips 配列の添字。data.json に
// 無い便（対象停留所を通らない便）は表示に使わないため記録しない
// （車両履歴の更新判定も data.json 内の便だけが対象で、フロントの
// 通常表示と同じ）。
const DEBUG_TARGET_PARENTS = new Set(["100002", "100339"]);
const DEBUG_O_LOOP_RAW = new Set(["O1-0", "O2-0", "O3-0", "O4-0"]);

function debugSnapKey(t) {
  return "debugSnap:" + String(Math.floor(t)).padStart(10, "0");
}
function debugDataVersionId(serviceDate, generatedAt, sha256) {
  return `${serviceDate}-${generatedAt}-${String(sha256).slice(0, 12)}`;
}

// data.json から記録・符号化に必要な索引を作る。
function buildDebugDataIndex(data) {
  const tripById = new Map();
  (data.trips || []).forEach((trip, index) => {
    if (!trip || !trip.id || tripById.has(trip.id)) return;
    const seqPos = new Map();
    const depSecBySeq = new Map();
    const arrSecBySeq = new Map();
    (trip.seq || []).forEach((e, i) => {
      if (!seqPos.has(e[1])) seqPos.set(e[1], i);
      depSecBySeq.set(e[1], e[2]);
      const arr = trip.arr && trip.arr[String(e[1])] !== undefined
        ? trip.arr[String(e[1])] : e[2];
      arrSecBySeq.set(e[1], arr);
    });
    const np = new Set(trip.np || []);
    const targetBoarding = [];
    (trip.seq || []).forEach((e, i) => {
      if (i >= trip.seq.length - 1) return;
      if (!DEBUG_TARGET_PARENTS.has(String(e[0]).split("_")[0])) return;
      if (np.has(e[1])) return;
      targetBoarding.push({ seq: e[1], depSec: e[2] });
    });
    tripById.set(trip.id, {
      trip, index, seqPos, depSecBySeq, arrSecBySeq, targetBoarding,
      originSec: trip.origin,
    });
  });
  return { data, tripById };
}

// 最後の捕捉発車予測（位置不明判定用）の更新。フロントの
// accumulateObservations と同じ条件で、対象乗車停留所の発車予測を
// 便ごとに保持する。predDeps: Map<便ID, Map<seq, unix秒>>
function updateDebugPredDeps(predDeps, feeds, dataIndex, dayStart) {
  for (const [id, info] of dataIndex.tripById) {
    const trip = info.trip;
    if (trip.ref || !info.targetBoarding.length) continue;
    const rt = feeds[trip.op];
    if (!rt || !rt.tuOk) continue;
    const rawId = id.split(":").slice(1).join(":");
    const tu = rt.tripUpdates.get(rawId);
    if (!tu || tu.canceled) continue;
    const originUnix = dayStart + info.originSec;
    for (const tb of info.targetBoarding) {
      const stu = tu.updates.get(tb.seq);
      if (!stu || stu.scheduleRelationship === 1) continue;
      const schedUnix = dayStart + tb.depSec;
      const dep = stu.departure;
      const pred = dep && dep.time !== null && dep.time !== undefined
        ? dep.time
        : dep && dep.delay !== null && dep.delay !== undefined
          ? schedUnix + dep.delay : null;
      if (pred === null || pred < originUnix) continue;
      let m = predDeps.get(id);
      if (!m) { m = new Map(); predDeps.set(id, m); }
      m.set(tb.seq, pred);
    }
  }
}

// 環状線の車両履歴の更新。フロント buildBoard（熊本駅前）の
// 履歴更新と同じ判定（O系統は記録、非O系統に現れた車両は消す、
// 2時間超の履歴は消す）。vehHistory: {車両番号: {trip, at}}
function updateDebugVehHistory(vehHistory, feeds, dataIndex, nowUnix) {
  const rt = feeds.toshibus;
  const curObs = [];
  if (rt) {
    for (const [rawId, vp] of rt.vehicles.entries()) {
      if (!vp.vehicleLabel) continue;
      const info = dataIndex.tripById.get("toshibus:" + rawId);
      if (!info) continue;
      curObs.push({ label: vp.vehicleLabel, rawId, trip: info.trip });
    }
  }
  for (const label of Object.keys(vehHistory)) {
    if (nowUnix - vehHistory[label].at > 2 * 3600) delete vehHistory[label];
  }
  for (const cur of curObs) {
    if (DEBUG_O_LOOP_RAW.has(cur.trip.raw)) {
      vehHistory[cur.label] = { trip: cur.rawId, at: nowUnix };
    } else {
      delete vehHistory[cur.label];
    }
  }
  return vehHistory;
}

function encodeDebugEventValue(ev, schedUnix) {
  // 戻り値: [値|null, 絶対時刻か]
  if (!ev) return [null, false];
  if (ev.time !== null && ev.time !== undefined) {
    if (schedUnix !== null && schedUnix !== undefined) {
      return [ev.time - schedUnix, false];
    }
    return [ev.time, true];
  }
  if (ev.delay !== null && ev.delay !== undefined) return [ev.delay, false];
  return [null, false];
}

function encodeDebugSnapshotPayload(args) {
  const { t, serviceDate, dataVersion, rtGeneratedAt, feeds, dataIndex,
    blob, predDeps, vehHistory } = args;
  const dayStart = dayStartUnix(serviceDate);
  const rt = {};
  for (const op of OPERATORS) {
    const feed = feeds[op] || { tripUpdates: new Map(), vehicles: new Map(),
      alerts: [], tuOk: false, vpOk: false, tuHeaderTs: null, vpHeaderTs: null };
    const trips = [];
    for (const [rawId, tu] of feed.tripUpdates) {
      const info = dataIndex.tripById.get(`${op}:${rawId}`);
      if (!info) continue; // 表示対象外の便は記録しない
      const updates = [];
      for (const [seq, stu] of tu.updates) {
        const depSec = info.depSecBySeq.get(seq);
        const arrSec = info.arrSecBySeq.get(seq);
        const [arrVal, arrAbs] = encodeDebugEventValue(stu.arrival,
          arrSec === undefined ? null : dayStart + arrSec);
        const [depVal, depAbs] = encodeDebugEventValue(stu.departure,
          depSec === undefined ? null : dayStart + depSec);
        let flags = 0;
        if (stu.scheduleRelationship === 1) flags |= 1;
        if (arrAbs) flags |= 2;
        if (depAbs) flags |= 4;
        updates.push([seq, arrVal, depVal, flags]);
      }
      trips.push([info.index, tu.canceled ? 1 : 0, updates]);
    }
    const vehicles = [];
    for (const [rawId, vp] of feed.vehicles) {
      const info = dataIndex.tripById.get(`${op}:${rawId}`);
      if (!info) continue;
      vehicles.push([info.index,
        vp.currentStopSequence ?? null, vp.currentStatus ?? null,
        vp.vehicleLabel ?? null, vp.stopId ?? null]);
    }
    const alerts = (feed.alerts || []).map((a) => [a.header ?? null, a.description ?? null]);
    rt[op] = [feed.tuOk ? 1 : 0, feed.vpOk ? 1 : 0,
      feed.tuHeaderTs ?? null, feed.vpHeaderTs ?? null,
      trips, vehicles, alerts];
  }
  // 観測派生状態: 実績ブロブ（対象便分）＋最後の捕捉発車予測
  const obs = [];
  const blobTrips = blob && blob.serviceDate === serviceDate && blob.trips
    ? blob.trips : {};
  const ids = new Set([...Object.keys(blobTrips), ...predDeps.keys()]);
  for (const id of ids) {
    const info = dataIndex.tripById.get(id);
    if (!info || info.trip.ref) continue;
    const e = blobTrips[id] || null;
    const actuals = new Array(info.trip.seq.length).fill(null);
    let hasActual = false;
    if (e) {
      for (const [seqStr, unix] of Object.entries(e.actuals || {})) {
        const seq = Number(seqStr);
        const pos = info.seqPos.get(seq);
        const depSec = info.depSecBySeq.get(seq);
        if (pos === undefined || depSec === undefined) continue;
        actuals[pos] = unix - (dayStart + depSec);
        hasActual = true;
      }
    }
    let arrivals = null;
    if (e) {
      const diff = new Array(info.trip.seq.length).fill(null);
      let hasDiff = false;
      for (const [seqStr, unix] of Object.entries(e.arrivals || {})) {
        const seq = Number(seqStr);
        const pos = info.seqPos.get(seq);
        const arrSec = info.arrSecBySeq.get(seq);
        const depSec = info.depSecBySeq.get(seq);
        if (pos === undefined || arrSec === undefined) continue;
        // 発車実績と同値の到着実績は省略する（復元時に補う）
        if (actuals[pos] !== null && depSec !== undefined &&
            unix === dayStart + depSec + actuals[pos]) continue;
        diff[pos] = unix - (dayStart + arrSec);
        hasDiff = true;
      }
      if (hasDiff) {
        while (diff.length && diff[diff.length - 1] === null) diff.pop();
        arrivals = diff;
      }
    }
    while (actuals.length && actuals[actuals.length - 1] === null) actuals.pop();
    const predMap = predDeps.get(id);
    const predList = predMap && predMap.size
      ? [...predMap.entries()].map(([seq, unix]) => [seq, unix - t])
      : null;
    const terminusFlag = e && e.terminus ? (e.terminusInferred ? 2 : 1) : 0;
    const vehStatusCode = !e || !e.vehStatus ? 0
      : e.vehStatus === "STOPPED_AT" ? 1
      : e.vehStatus === "INCOMING_AT" ? 2 : 3;
    if (!hasActual && !arrivals && !terminusFlag && !predList &&
        !(e && (e.vehSeq !== null && e.vehSeq !== undefined)) &&
        !(e && e.vehLabel)) {
      continue;
    }
    obs.push([info.index, actuals, arrivals, terminusFlag,
      e && e.terminusEta !== null && e.terminusEta !== undefined
        ? e.terminusEta - t : null,
      e ? (e.vehSeq ?? null) : null, vehStatusCode,
      e ? (e.vehLabel ?? null) : null, predList]);
  }
  obs.sort((a, b) => a[0] - b[0]);
  const vehHist = {};
  for (const [label, h] of Object.entries(vehHistory || {})) {
    vehHist[label] = [h.trip, h.at];
  }
  return { v: 1, t, serviceDate, dataVersion, rtGeneratedAt, rt, obs,
    vehHistory: vehHist };
}

// gzip+base64（1行に収めるための圧縮。CompressionStream は
// Workers / Durable Objects / Node 22+ で利用可能）
async function gzipToBase64(bytes) {
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new CompressionStream("gzip"));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
async function gunzipBase64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 次の15秒境界（壁時計基準）。処理時間で間隔が伸びないようにする。
function nextDebugTickMs() {
  return (Math.floor(Date.now() / DEBUG_TICK_MS) + 1) * DEBUG_TICK_MS;
}

// ---------- Durable Object 本体 ----------

export class ActualsStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.rankingMeta = null; // ranking.json のメモリ保持分（運行日で照合）
    this.catSigCache = null; // 区分署名マップのメモリ保持分 {sigs, sources}
    this.vpFallbackCache = null; // 経由地表示停留所の補完マップ保持分
    this.catSigFetchAttemptAt = 0; // 読み出し時 catSig 取得の試行時刻（秒）
    // デバッグ再現記録のメモリ保持分（DO再起動時は最新スナップ
    // ショットと保存済み data.json 版から復元する）
    this.debugDataCache = null; // {versionId, serviceDate, generatedAt, index, lastCheckAt, metaSavedAt}
    this.debugPredDeps = null; // {serviceDate, map: Map<便ID, Map<seq, unix>>}
    this.debugVehHistory = null; // {車両番号: {trip, at}}
    this.blobCache = null; // 実績ブロブ（重いティックで更新）
    this.shiftCtxCache = null; // 1便ずれ検知用・過去日詳細の保持分（直近1日）
    this.shiftResultCache = null; // 1便ずれ検知結果の保持分（直近1件）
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
      this.sql.exec(
        "DELETE FROM kv WHERE k = ? OR (k >= ? AND k < ?)",
        key, key + "#", prefixUpperBound(key + "#"));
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
      "SELECT k, v FROM kv WHERE k >= ? AND k < ? ORDER BY k",
      key + "#", prefixUpperBound(key + "#")).toArray();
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
    // 取得時刻はヘッダに記録する（旧保持分には無い＝即再取得対象）
    meta.fetchedAt = Number.isFinite(header.fetchedAt) ? header.fetchedAt : null;
    this.rankingMeta = meta;
    return meta;
  }
  // 当運行日の ranking.json を確保する。保持分が新しければそれを使い、
  // 無い・古い（RANKING_META_REFRESH_SEC 超過、または取得時刻の記録が
  // 無い旧保持分）場合は再取得して DO 内に保持する。同日中に
  // 愛称変換等の修正がデプロイされても古いメタに固定されないため。
  // 再取得に失敗した場合は保持分があればそれを使い続ける。保持分も
  // 無く取得失敗・運行日不一致（デプロイ前で前日分が返る等）の
  // 場合は null を返し、次回観測で再試行する。その間は seq と
  // 遅れだけ記録される。
  async ensureRankingMeta(serviceDate, options = {}) {
    const stored = this.loadStoredRankingMeta(serviceDate);
    const nowSec = Math.floor(Date.now() / 1000);
    // 経由地表示停留所 vp が無い保持分は、vp 入りメタのデプロイ後も
    // 観測停止中（夜間）は再取得されず、区間フィルターの経路表記
    // の重み付けが効かない（2026-12-20 ユーザー指摘）。区間API
    // からの呼び出しでは、取得間隔内でも vp が無ければ再取得する
    // （ranking.json がまだ旧版の場合に備え、試行は10分に1回まで）。
    const storedHasVp = !!stored && Object.values(stored.trips || {})
      .some((mt) => mt && Array.isArray(mt.vp) && mt.vp.length);
    if (options.forceIfNoVp && stored && !storedHasVp &&
        this.vpMetaRefreshAttemptAt &&
        nowSec - this.vpMetaRefreshAttemptAt < 600) {
      return stored;
    }
    if (stored && Number.isFinite(stored.fetchedAt) &&
        nowSec - stored.fetchedAt < RANKING_META_REFRESH_SEC &&
        !(options.forceIfNoVp && !storedHasVp)) {
      this.mergeCatSigFromMeta(stored);
      return stored;
    }
    if (options.forceIfNoVp && stored && !storedHasVp) {
      this.vpMetaRefreshAttemptAt = nowSec;
    }
    try {
      const res = await fetch(`${RANKING_META_URL}?t=${Math.floor(Date.now() / 1000)}`, {
        cf: { cacheTtl: 0, cacheEverything: false },
        headers: { "Cache-Control": "no-cache" },
      });
      if (!res.ok) return stored;
      const meta = await res.json();
      if (!meta || meta.serviceDate !== serviceDate ||
          !Array.isArray(meta.names) || !meta.trips ||
          typeof meta.trips !== "object") {
        return stored;
      }
      const totalTrips = Object.keys(meta.trips).length;
      const fetchedAt = Math.floor(Date.now() / 1000);
      this.putJsonChunked("rankingMeta", meta,
        { serviceDate, totalTrips, fetchedAt });
      meta.totalTrips = totalTrips;
      meta.fetchedAt = fetchedAt;
      this.rankingMeta = meta;
      this.mergeCatSigFromMeta(meta);
      return meta;
    } catch (_e) {
      return stored;
    }
  }
  // --- 区分署名マップ（旧蓄積分の区分付け用） ---
  // ranking.json の catSig（GTFS収録全便分）を蓄積マージする。
  // ダイヤ改正で署名が消えても、改正前の過去日が引けるよう消さない。
  // 書き込みはマージで変わった時だけ（通常は1日1回・2行程度）。
  loadCatSig() {
    if (this.catSigCache) return this.catSigCache;
    const stored = this.getJsonChunked("rankingCatSig", null);
    this.catSigCache = stored && stored.sigs &&
      typeof stored.sigs === "object"
      ? { sigs: stored.sigs,
          sources: Array.isArray(stored.sources) ? stored.sources : [] }
      : { sigs: {}, sources: [] };
    return this.catSigCache;
  }
  mergeCatSigFromMeta(meta) {
    if (!meta || !meta.catSig || typeof meta.catSig !== "object") return;
    const source = `${meta.serviceDate || ""}@${meta.generatedAt || ""}`;
    const cache = this.loadCatSig();
    if (cache.sources.includes(source)) return;
    let changed = false;
    for (const [sig, cat] of Object.entries(meta.catSig)) {
      if (RANKING_CATEGORIES.has(cat) && cache.sigs[sig] !== cat) {
        cache.sigs[sig] = cat;
        changed = true;
      }
    }
    cache.sources = [...cache.sources.slice(-9), source];
    if (changed) {
      this.putJsonChunked("rankingCatSig", cache,
        { count: Object.keys(cache.sigs).length });
    }
  }
  // 読み出し用の区分署名マップ。蓄積が空の間は保持中メタ（前運行日分
  // でもよい）から取り込む。保持中メタ自体が catSig 導入前の旧版
  // （運行終了後のスリープ中にデプロイされた場合など、観測による
  // メタ再取得が次回再開まで走らない）なら、最新 ranking.json を
  // 直接取得して取り込む。取得失敗時は次回読み出しで再試行するが、
  // 毎回 5MB 超を取得しないよう試行は5分に1回までにする。
  async catSigForRead() {
    const cache = this.loadCatSig();
    if (!Object.keys(cache.sigs).length) {
      const header = this.getJsonHeader("rankingMeta");
      if (header && header.serviceDate) {
        const meta = this.getJsonChunked("rankingMeta", null);
        if (meta) this.mergeCatSigFromMeta(meta);
      }
    }
    if (!Object.keys(this.loadCatSig().sigs).length) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec - this.catSigFetchAttemptAt >= 300) {
        this.catSigFetchAttemptAt = nowSec;
        try {
          const res = await fetch(
            `${RANKING_META_URL}?t=${nowSec}`, {
              cf: { cacheTtl: 0, cacheEverything: false },
              headers: { "Cache-Control": "no-cache" },
            });
          if (res.ok) {
            const meta = await res.json();
            if (meta && meta.catSig &&
                typeof meta.catSig === "object") {
              this.mergeCatSigFromMeta(meta);
            }
          }
        } catch (_e) { /* 次回読み出しで再試行 */ }
      }
    }
    return this.loadCatSig().sigs;
  }
  // --- 遅延ランキング90日アーカイブ ---
  archiveKey(dateStr) { return `rankingDay:${dateStr}`; }
  loadArchive(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || "")) return null;
    const st = this.getJsonChunked(this.archiveKey(dateStr), null);
    return st && st.serviceDate === dateStr ? st : null;
  }
  // アーカイブ済み日付一覧（ヘッダ行のみ読む）。
  listArchiveDates() {
    const rows = this.sql.exec(
      "SELECT k FROM kv WHERE k >= 'rankingDay:' AND k < 'rankingDay;'").toArray();
    const dates = [];
    for (const r of rows) {
      const m = /^rankingDay:(\d{4}-\d{2}-\d{2})$/.exec(r.k);
      if (m) dates.push(m[1]);
    }
    return dates.sort();
  }
  deleteChunked(key) {
    this.sql.exec(
      "DELETE FROM kv WHERE k = ? OR (k >= ? AND k < ?)",
      key, key + "#", prefixUpperBound(key + "#"));
  }
  // 確定アーカイブを保存する（保持範囲外の日は保存せず既存も消す）。
  // アーカイブ前に保持中メタで最後の補完を行う。
  // blob（その運行日の各停実績ブロブ）が渡された場合は、便タップ
  // 詳細用の停留所別実績も圧縮形式で便ごとの行へ追加保存する
  // （detailDay:<運行日>:<便ID>＋名前辞書 detailDay:<運行日>:__names。
  // 90日保持・削除は purgeAndMigrateRanking に相乗り）。
  // ブロブが無い・メタが無い場合は詳細を書かず、既存の詳細行も
  // 消さない（運行日切替でブロブをリセットした後に呼ばれても
  // 先に保存した詳細が残る）。
  archiveRanking(state, nowUnix, todayStr, blob = null) {
    if (!state || !state.serviceDate) return false;
    if (!rankingDateRetained(state.serviceDate, todayStr)) {
      this.deleteChunked(this.archiveKey(state.serviceDate));
      this.deleteDetailDay(state.serviceDate);
      return false;
    }
    const meta = this.loadStoredRankingMeta(state.serviceDate);
    if (meta) {
      collapsePendingRanking(state, meta, nowUnix,
        blob && blob.serviceDate === state.serviceDate ? blob : null);
      refreshRankingDisplayFields(state, meta);
      if (blob && blob.serviceDate === state.serviceDate) {
        repairRankingRollbacks(state, meta, blob, nowUnix);
        repairRankingAnomalyLast(state, meta, blob, nowUnix);
        repairRankingAnomalyWindow(state, meta, blob, nowUnix);
        repairRankingIncTies(state, meta, blob, nowUnix);
        repairRankingEarlyPseudo(state, meta, blob, nowUnix);
        // みなし終点の下限（同区間観測最小所要時間）を entry へ
        // 保持してからアーカイブし、確定後も同じ値にする
        repairRankingSegmentTravel(state, meta, blob, nowUnix);
      }
    }
    const archived = archiveRankingState(state, nowUnix);
    this.putJsonChunked(this.archiveKey(state.serviceDate), archived,
      { serviceDate: state.serviceDate, finalized: true });
    if (meta && blob && blob.serviceDate === state.serviceDate && blob.trips) {
      this.archiveRankingDetails(state, archived, meta, blob, nowUnix);
    }
    return true;
  }
  detailNamesKey(dateStr) { return `detailDay:${dateStr}:__names`; }
  detailKey(dateStr, id) { return `detailDay:${dateStr}:${id}`; }
  deleteDetailDay(dateStr) {
    this.sql.exec("DELETE FROM kv WHERE k >= ? AND k < ?",
      `detailDay:${dateStr}:`, prefixUpperBound(`detailDay:${dateStr}:`));
  }
  // 停留所別詳細のアーカイブ。対象はランキングアーカイブに残る便
  // （メタ補完済みで実績を観測できた便）。書き込みは確定時のみで、
  // 同じブロブ生成時刻分が保存済みなら書き直さない
  // （運行終了確認時と運行日切替時の二重書きを避ける）。
  archiveRankingDetails(state, archived, meta, blob, nowUnix) {
    const dateStr = state.serviceDate;
    const existing = this.getJson(this.detailNamesKey(dateStr), null);
    // epv はみなし早着フラグ（ビット32）入りの版、av は異常区間
    // 除外ルールの版。旧版の詳細は同じブロブ分でも書き直す
    // （運行終了確認時のアーカイブ後にルール修正をデプロイし、
    // 運行日切替時の再アーカイブで詳細だけ旧計算のまま残るのを
    // 防ぐ。2026-12-26 修正）
    const targetAv = rankingIncidentFor(dateStr) ? 7 : 14;
    if (existing && existing.epv === 1 && existing.av === targetAv &&
        Number.isFinite(existing.blobGeneratedAt) &&
        existing.blobGeneratedAt >= (blob.generatedAt || 0)) {
      return 0;
    }
    const dayStart = dayStartUnix(dateStr);
    const posCtx = makePosContext(blob);
    const segmentTravelMin = buildSegmentTravelMin(
      meta, blob, archived.entries, dayStart);
    const rows = [];
    for (const [id, e] of Object.entries(archived.entries)) {
      const mt = meta.trips[id];
      if (!mt) continue;
      const core = rankingDetailCore(meta, mt, blob.trips[id] || null,
        e, true, dayStart,
        { id, label: e.veh || null, posCtx, segmentTravelMin });
      const record = rankingDetailArchiveRecord(
        { ...e, bd: mt.bd ?? e.bd ?? null, vp: mt.vp ?? null,
          vw: mt.vw ?? null }, core);
      if (record) rows.push([this.detailKey(dateStr, id), record]);
    }
    const write = () => {
      this.putJson(this.detailNamesKey(dateStr), {
        names: meta.names, blobGeneratedAt: blob.generatedAt || 0,
        archivedAt: nowUnix, count: rows.length, epv: 1, av: targetAv,
      });
      for (const [key, record] of rows) this.putJson(key, record);
    };
    if (typeof this.ctx.storage.transactionSync === "function") {
      this.ctx.storage.transactionSync(write);
    } else {
      write();
    }
    return rows.length;
  }
  // 便タップ詳細を1便分返す。確定日はアーカイブ行、当日分は
  // ブロブ＋当日メタ＋作業コピーから生成する。過去日で詳細が
  // 保存されていない場合（2026-12-14 以前等）は detail=null で
  // 理由を返す（各停実績なしの旨を表示するため）。
  // --- 1便ずれ修正の読み出し時コンテキスト ---
  // 当日分は保持中メタ（正確な定刻一覧）＋実績ブロブ、過去日は
  // detailDay アーカイブ（各停実績）から検知材料を作る。過去日の
  // detailDay 範囲読み（1日約4,100行）は確定日不変のため、直近1日分
  // だけ DO メモリへ保持して再読みを避ける（Pages側共有キャッシュと
  // 合わせ、rows_read はキャッシュミス時のみ）。各停実績が無い日は
  // 要約値（始発最大増加区間の実績時刻）だけで判定する。
  loadDetailRecords(dateStr) {
    const namesRow = this.getJson(this.detailNamesKey(dateStr), null);
    if (!namesRow || !Array.isArray(namesRow.names)) return null;
    const prefix = `detailDay:${dateStr}:`;
    const rows = this.sql.exec(
      "SELECT k, v FROM kv WHERE k >= ? AND k < ?",
      prefix, prefixUpperBound(prefix)).toArray();
    const records = new Map();
    for (const row of rows) {
      const id = row.k.slice(prefix.length);
      if (id === "__names") continue;
      try {
        const record = JSON.parse(row.v);
        if (record && Array.isArray(record.n)) records.set(id, record);
      } catch { /* 壊れた行は読み飛ばす */ }
    }
    return { names: namesRow.names, records,
      archivedAt: namesRow.archivedAt || null };
  }
  shiftContextForState(state, nowUnix, catSig = null, preloaded = null) {
    if (!state || !state.serviceDate) return null;
    const dateStr = state.serviceDate;
    const sd = serviceDateOf(nowUnix);
    const dayStart = dayStartUnix(dateStr);
    if (dateStr === sd) {
      const meta = this.loadStoredRankingMeta(sd);
      const blob = this.getJson("blob", null);
      if (meta && blob && blob.serviceDate === sd && blob.trips) {
        const schedule = [];
        const actuals = new Map();
        for (const [id, mt] of Object.entries(meta.trips)) {
          if (!mt || !Array.isArray(mt.s) || !mt.s.length) continue;
          const pattern = mt.s.map((st) => st[1]).join(",");
          schedule.push({ id,
            op: id.includes(":") ? id.split(":")[0] : "",
            rr: mt.rr ?? null, r: mt.r ?? null, o: mt.o, ot: mt.ot,
            d: mt.d, dt: mt.dt, of: mt.of ?? null, pattern });
          const entry = state.entries ? state.entries[id] : null;
          let bt = blob.trips[id];
          if (!bt) continue;
          // 1便ずれ判定の始発・次停実績も裏取り済みだけを使う
          if (!rankingIncidentFor(sd)) {
            bt = { ...bt,
              actuals: { ...(bt.actuals || {}) },
              arrivals: { ...(bt.arrivals || {}) },
              pendActuals: { ...(bt.pendActuals || {}) },
              pendArrivals: { ...(bt.pendArrivals || {}) } };
            gateBlobTripActuals(bt, {
              originSeq: mt.s[0][0],
              finished: !!((entry && entry.fin) || bt.terminus),
            });
          }
          const terminusSeq = mt.s[mt.s.length - 1][0];
          const noPickup = new Set(Array.isArray(mt.np) ? mt.np : []);
          const ansRanges = entry && Array.isArray(entry.ans)
            ? entry.ans : [];
          const rollbackSeqs = new Set(
            entry && Array.isArray(entry.rb) ? entry.rb : []);
          const actualOf = (st) => {
            if (!st) return { actual: null, sched: null };
            const seq = st[0];
            const kind = (seq === terminusSeq || noPickup.has(seq))
              ? "arr" : "dep";
            const sched = kind === "arr" ? st[2] : st[3];
            const src = kind === "arr" ? bt.arrivals : bt.actuals;
            const t = src ? src[String(seq)] : undefined;
            const usable = Number.isFinite(t) &&
              t >= dayStart - 3600 && t <= dayStart + 28 * 3600 &&
              !anomalyStampExcludes(seq, t, ansRanges) &&
              !inAnomalyExclusion(seq, ansRanges, terminusSeq, t) &&
              !rollbackSeqs.has(seq);
            return { actual: usable ? t - dayStart : null, sched };
          };
          const origin = actualOf(mt.s[0]);
          const second = actualOf(mt.s[1]);
          if (origin.actual !== null) {
            actuals.set(id, { originActual: origin.actual,
              secondActual: second.actual, secondSched: second.sched,
              pattern });
          }
        }
        // みなし終点の下限用に、その日の同区間観測最小所要時間を
        // 集計して一覧・詳細の両方へ渡す（読み込み済みメタ・
        // ブロブのメモリ内処理のみ）
        const segmentTravelMin = buildSegmentTravelMin(
          meta, blob, state.entries, dayStart);
        // 単発ずれ暫定修正の前提用に、TripUpdate フィードが鮮度
        // 正常な事業者を挙げる。直近の観測（blob.feedHealth）で
        // 鮮度異常（STALE_FEED_SEC 超）でなく、ヘッダー時刻が
        // 読み出し時点でも古くない事業者だけ。観測自体が止まって
        // いる間（checkedAt が古い）は全事業者を対象外にする。
        const fh = blob.feedHealth || null;
        const freshOps = [];
        if (fh && Number.isFinite(fh.checkedAt) &&
            nowUnix - fh.checkedAt <= 300 &&
            fh.checkedAt <= nowUnix + 60) {
          for (const op of OPERATORS) {
            const tuTs = fh.headerTs && fh.headerTs[op]
              ? fh.headerTs[op].tu : null;
            const tuStale = Array.isArray(fh.stale) &&
              fh.stale.some((s) => s && s.op === op &&
                s.kind === "trip_update");
            if (!tuStale && Number.isFinite(tuTs) &&
                nowUnix - tuTs <= 300) {
              freshOps.push(op);
            }
          }
        }
        return { finalized: !!state.finalized,
          nowSec: nowUnix - dayStart, schedule, actuals, catSig,
          freshOps, segmentTravelMin,
          detailStopsFor: (id) => {
            const mt = meta.trips[id];
            const rawEntry = state.entries ? state.entries[id] : null;
            if (!mt || !rawEntry) return null;
            const entry = JSON.parse(JSON.stringify(rawEntry));
            repairRankingEarlyPseudo(
              { serviceDate: sd, entries: { [id]: entry } },
              meta, blob, nowUnix);
            const core = rankingDetailCore(meta, mt,
              blob.trips[id] || null, entry, !!state.finalized,
              dayStart,
              { id, label: entry.veh || null,
                posCtx: makePosContext(blob), segmentTravelMin });
            return core ? core.stops : null;
          } };
      }
      return { finalized: !!state.finalized,
        nowSec: nowUnix - dayStart, catSig };
    }
    if (!preloaded && this.shiftCtxCache &&
        this.shiftCtxCache.dateStr === dateStr &&
        this.shiftCtxCache.finalizedAt === (state.finalizedAt || null)) {
      const namesRow = this.getJson(this.detailNamesKey(dateStr), null);
      if (namesRow &&
          (namesRow.archivedAt || null) ===
            this.shiftCtxCache.archivedAt) {
        return this.shiftCtxCache.ctx;
      }
    }
    const detail = preloaded || this.loadDetailRecords(dateStr);
    if (!detail || !detail.records.size) {
      return { finalized: true, catSig };
    }
    const cacheKey = [dateStr, state.finalizedAt || "",
      detail.archivedAt || "", detail.records.size].join("|");
    const actuals = new Map();
    for (const [id, record] of detail.records) {
      const actualOf = (i) => {
        if (!Array.isArray(record.s) || !Array.isArray(record.y) ||
            record.y[i] === null || record.y[i] === undefined ||
            !Number.isFinite(record.s[i])) {
          return { actual: null, sched: null };
        }
        const flags = (record.f && record.f[i]) || 0;
        // 異常区間・終点無効化・巻き戻りの実績は判定に使わない
        if (flags & 1 || flags & 2 || flags & 8) {
          return { actual: null, sched: record.s[i] };
        }
        return { actual: record.s[i] + record.y[i],
          sched: record.s[i] };
      };
      const origin = actualOf(0);
      const second = actualOf(1);
      if (origin.actual !== null) {
        actuals.set(id, { originActual: origin.actual,
          secondActual: second.actual, secondSched: second.sched,
          pattern: record.n.join(",") });
      }
    }
    const ctx = { finalized: true, actuals, catSig,
      detailStopsFor: (id) => {
        const record = detail.records.get(id);
        if (!record) return null;
        const api = rankingDetailRecordToApi(
          dateStr, id, record, detail.names);
        return api ? api.stops : null;
      } };
    if (!preloaded) {
      this.shiftCtxCache = { key: cacheKey, ctx, dateStr,
        finalizedAt: state.finalizedAt || null,
        archivedAt: detail.archivedAt || null };
    }
    return ctx;
  }
  // 指定日の1便ずれ修正情報（便ID→修正情報）を返す。
  tripShiftsForDate(dateStr, nowUnix, catSig = null, preloaded = null) {
    const work = this.getJsonChunked("ranking", null);
    const state = work && work.serviceDate === dateStr
      ? work : this.loadArchive(dateStr);
    if (!state) return { byId: new Map(), chains: [], count: 0 };
    // 単発ずれ暫定修正は時刻経過だけで有効化されるため、観測が
    // 止まって updatedAt が凍結していても1分ごとに判定し直す
    // （DO メモリ内の再計算のみで rows_read は増えない）。
    const cacheKey = [dateStr, state.updatedAt || "",
      state.finalizedAt || "", state.finalized ? 1 : 0,
      Math.floor(nowUnix / 60),
      preloaded ? `${preloaded.archivedAt || ""}:${preloaded.records.size}`
        : ""].join("|");
    if (this.shiftResultCache &&
        this.shiftResultCache.key === cacheKey) {
      return this.shiftResultCache.result;
    }
    const ctx = this.shiftContextForState(
      state, nowUnix, catSig, preloaded);
    const result = detectTripShifts(state, {
      ...(ctx || {}), catSig,
      finalized: !!(state.finalized || (ctx && ctx.finalized)) });
    this.shiftResultCache = { key: cacheKey, result };
    return result;
  }
  // 便タップ詳細（1便ずれ修正を適用して返す）。
  rankingDetail(dateStr, id, nowUnix, catSig = null) {
    const result = this.rankingDetailInner(dateStr, id, nowUnix);
    if (result && result.detail) {
      const corr = this.tripShiftsForDate(dateStr, nowUnix, catSig)
        .byId.get(id);
      if (corr) result.detail = applyTripShiftToDetail(
        result.detail, corr);
    }
    return result;
  }
  // 運行終了確認で確定アーカイブ済みの当日分が、旧ルール版
  // （av）のまま残っている場合に読み出し時に一度だけ修復して
  // 再アーカイブする。確定は運行日切替（04:00）ではなく運行
  // 終了確認時点で走り、その後は観測停止で重いティックの修復が
  // 翌運行日04:25まで走らないため、アーカイブ後にルール修正を
  // デプロイしても当日分の表示が旧計算のままになっていた
  // （2026-12-25 辻久保17:34発の事例。2026-12-26 修正）。
  // 判定は詳細名前辞書1行の av で行い、現行版なら追加の行読みは
  // その1行だけ。修復は当日ブロブが残っている間だけ可能で、
  // 過去日の確定分には触れない。
  repairStaleFinalizedRanking(nowUnix) {
    const sd = serviceDateOf(nowUnix);
    const targetAv = rankingIncidentFor(sd) ? 7 : 14;
    const namesRow = this.getJson(this.detailNamesKey(sd), null);
    if (namesRow && namesRow.av === targetAv) return false;
    // 観測中（確定アーカイブ前）は重いティックの修復に任せる。
    // 詳細アーカイブが既にある場合だけ、停止状態でなくても直す
    if (!namesRow && this.loadState().mode !== "stopped") return false;
    const work = this.getJsonChunked("ranking", null);
    if (!work || work.serviceDate !== sd || !work.finalized) return false;
    const staleEntries = Object.values(work.entries || {}).some((e) =>
      e && (e.av ?? 0) < targetAv &&
      ((e.ans && e.ans.length) || e.an));
    if (!staleEntries && !namesRow) return false;
    const blob = this.getJson("blob", null);
    const meta = this.loadStoredRankingMeta(sd);
    if (!blob || blob.serviceDate !== sd || !blob.trips || !meta) {
      return false;
    }
    this.archiveRanking(work, nowUnix, sd, blob);
    work.finalized = true;
    work.finalizedAt = nowUnix;
    this.putJsonChunked("ranking", work, { serviceDate: sd });
    return true;
  }
  rankingDetailInner(dateStr, id, nowUnix) {
    const sd = serviceDateOf(nowUnix);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || "") ||
        !rankingDateRetained(dateStr, sd) || !id) {
      return { detail: null, error: "date out of range", status: 400 };
    }
    // 過去日の確定アーカイブ済み詳細はそのまま使う。当日分は
    // 運行終了確認時点で確定アーカイブ済みでも、ブロブが残って
    // いる間は現在の判定で生成し直す（アーカイブ後にルール修正を
    // デプロイした場合に、詳細だけ旧計算のまま残るのを防ぐ。
    // 生成できなければアーカイブ詳細へフォールバックする。
    // 2026-12-26 修正）
    const record = this.getJson(this.detailKey(dateStr, id), null);
    let recordDetail = null;
    if (record) {
      const namesRow = this.getJson(this.detailNamesKey(dateStr), null);
      recordDetail = rankingDetailRecordToApi(dateStr, id, record,
        namesRow ? namesRow.names : null);
      if (recordDetail && dateStr !== sd) {
        return { detail: recordDetail, status: 200 };
      }
    }
    if (dateStr === sd) {
      const meta = this.loadStoredRankingMeta(sd);
      const blob = this.getJson("blob", null);
      const work = this.getJsonChunked("ranking", null);
      const entry = work && work.serviceDate === sd
        ? work.entries[id] : null;
      const mt = meta ? meta.trips[id] : null;
      if (meta && mt && blob && blob.serviceDate === sd) {
        // デプロイ直後で蓄積側の再判定がまだ走っていない場合でも、
        // この便分だけメモリ上でみなし早着を判定して表示する
        // （永続化は次の重いティック／アーカイブ時の修復で行う）
        if (entry) {
          repairRankingEarlyPseudo(
            { serviceDate: sd, entries: { [id]: entry } },
            meta, blob, nowUnix);
        }
        const header = entry && entry.r !== null ? entry
          : { op: id.split(":")[0], r: mt.r, rr: mt.rr ?? null,
              o: mt.o, ot: mt.ot, d: mt.d, dt: mt.dt, of: mt.of ?? null,
              cat: mt.cat ?? null };
        const core = rankingDetailCore(meta, mt,
          blob.trips ? blob.trips[id] || null : null,
          entry, !!(work && work.finalized), dayStartUnix(sd),
          { id, label: entry ? entry.veh || null : null,
            posCtx: makePosContext(blob),
            segmentTravelMin: buildSegmentTravelMin(meta, blob,
              work && work.serviceDate === sd ? work.entries : null,
              dayStartUnix(sd)) });
        if (core) {
          core.running = !!(entry && !entry.fin && !entry.canc &&
            !(work && work.finalized));
        }
        const detail = rankingDetailToApi(sd, id, header, core,
          !!(work && work.finalized));
        if (detail) return { detail, status: 200 };
      }
      if (recordDetail) return { detail: recordDetail, status: 200 };
      if (meta && !mt) {
        return { detail: null, error: "trip not found", status: 404 };
      }
      return { detail: null, error: "detail not available yet", status: 404 };
    }
    return { detail: null, error: "no stop-level actuals for this date",
      status: 404 };
  }
  // 区間フィルター用の停留所名一覧。当日分は保持中メタの名前辞書、
  // 過去日は detailDay の名前辞書を返す（各停実績が無い日は
  // stops=null）。名前辞書は1行読みで済む。
  // anchor（{side:"from"|"to", name}）が指定された場合は、もう片方
  // の候補を直通バスがある停留所だけに絞って返す（stops は候補名、
  // counts は候補名→直通便数）。当日分は保持中メタ（DOメモリ保持）
  // から計算するため追加の行読みはほぼ無く、過去日は detailDay を
  // 日付範囲で読む（1日約4,100行。Pages側共有キャッシュで同じ
  // アンカーの再計算を抑える。確定日は長期キャッシュ）。
  rankingStops(dateStr, nowUnix, anchor = null) {
    const sd = serviceDateOf(nowUnix);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || "") ||
        !rankingDateRetained(dateStr, sd) ||
        (anchor && ((anchor.side !== "from" && anchor.side !== "to") ||
          !anchor.name || anchor.name.length > 100))) {
      return { stops: null, error: "date out of range", status: 400 };
    }
    const reachableResult = (lists, names, finalized) => {
      const reachable = rankingSectionReachable(
        lists, names, anchor.name, anchor.side);
      const counts = {};
      for (const r of reachable) counts[r.name] = r.count;
      return { date: dateStr, stops: reachable.map((r) => r.name),
        counts, anchor: { side: anchor.side, name: anchor.name },
        finalized, status: 200 };
    };
    if (dateStr === sd) {
      const meta = this.loadStoredRankingMeta(sd);
      if (meta && Array.isArray(meta.names)) {
        const work = this.getJsonChunked("ranking", null);
        const finalized = !!(work && work.serviceDate === sd && work.finalized);
        if (!anchor) {
          return { date: dateStr, stops: meta.names, finalized, status: 200 };
        }
        const lists = Object.values(meta.trips || {})
          .map((mt) => (mt.s || []).map((st) => st[1]));
        return reachableResult(lists, meta.names, finalized);
      }
    }
    const namesRow = this.getJson(this.detailNamesKey(dateStr), null);
    if (namesRow && Array.isArray(namesRow.names)) {
      if (!anchor) {
        return { date: dateStr, stops: namesRow.names,
          finalized: dateStr !== sd, status: 200 };
      }
      // detailDay を日付範囲で読む（索引範囲検索。全表走査ではない）
      const prefix = `detailDay:${dateStr}:`;
      const rows = this.sql.exec(
        "SELECT k, v FROM kv WHERE k >= ? AND k < ?",
        prefix, prefixUpperBound(prefix)).toArray();
      const lists = [];
      for (const row of rows) {
        if (row.k.slice(prefix.length) === "__names") continue;
        let record = null;
        try { record = JSON.parse(row.v); } catch { continue; }
        if (record && Array.isArray(record.n)) lists.push(record.n);
      }
      return reachableResult(lists, namesRow.names, true);
    }
    return { stops: null,
      error: "no stop-level actuals for this date", status: 404 };
  }
  // 区間フィルターの便別区間実績を返す。trips は便ID→区間実績で、
  // 始点→終点の順に両方を通る便だけを含む（区間実績が取れない便は
  // 指標が null のまま含まれる）。routes は経路違いの選択肢
  // （経由停留所の並びで区別）で、各便の指標には routeId が付く。
  rankingSection(dateStr, fromName, toName, nowUnix, catSig = null) {
    const sd = serviceDateOf(nowUnix);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || "") ||
        !rankingDateRetained(dateStr, sd) ||
        !fromName || !toName || fromName === toName ||
        fromName.length > 100 || toName.length > 100) {
      return { section: null, error: "invalid date or stops", status: 400 };
    }
    const items = [];
    let finalized = dateStr !== sd;
    let generatedAt = nowUnix;
    if (dateStr === sd) {
      const meta = this.loadStoredRankingMeta(sd);
      const blob = this.getJson("blob", null);
      const work = this.getJsonChunked("ranking", null);
      if (meta && blob && blob.serviceDate === sd) {
        finalized = !!(work && work.serviceDate === sd && work.finalized);
        generatedAt = work && work.serviceDate === sd
          ? (work.updatedAt || nowUnix) : nowUnix;
        const fromIdx = meta.names.indexOf(fromName);
        const toIdx = meta.names.indexOf(toName);
        // 1便ずれ修正: 区間指標も付け替え先定刻で計算する
        const tripShifts = work && work.serviceDate === sd
          ? this.tripShiftsForDate(sd, nowUnix, catSig)
          : { byId: new Map() };
        if (fromIdx >= 0 && toIdx >= 0) {
          const dayStart = dayStartUnix(sd);
          const posCtx = makePosContext(blob);
          const segmentTravelMin = buildSegmentTravelMin(meta, blob,
            work && work.serviceDate === sd ? work.entries : null,
            dayStart);
          for (const [id, mt] of Object.entries(meta.trips)) {
            // 候補便だけ詳細を生成する（全便の詳細生成を避ける）
            let seenFrom = false, candidate = false;
            for (const st of mt.s || []) {
              if (st[1] === fromIdx) seenFrom = true;
              else if (seenFrom && st[1] === toIdx) { candidate = true; break; }
            }
            if (!candidate) continue;
            const entry = work && work.serviceDate === sd
              ? work.entries[id] : null;
            if (entry) {
              repairRankingEarlyPseudo(
                { serviceDate: sd, entries: { [id]: entry } },
                meta, blob, nowUnix);
            }
            const core = rankingDetailCore(meta, mt,
              blob.trips ? blob.trips[id] || null : null,
              entry, finalized, dayStart,
              { id, label: entry ? entry.veh || null : null, posCtx,
                segmentTravelMin });
            if (!core) continue;
            const shiftCorr = tripShifts.byId.get(id) || null;
            const stops = shiftCorr
              ? core.stops.map((st) => ({
                  ...st, sched: st.sched + shiftCorr.offsetSec }))
              : core.stops;
            const metric = rankingSectionMetric(stops, fromName, toName);
            if (metric && shiftCorr) {
              metric.shiftCorrected = true;
              metric.shiftFromOriginTime = shiftCorr.fromOriginTime;
              metric.shiftProvisional = !!shiftCorr.provisional;
            }
            if (metric) {
              const routeLabel =
                rankingDisplayRoute(mt.r, mt.rr, mt.o, mt.d);
              items.push({ id, metric,
                op: id.includes(":") ? id.split(":")[0] : "",
                routeLabel,
                badge: rankingSectionServiceBadge(routeLabel, mt.rr,
                  core.stops.map((st) => st.name), mt.bd),
                viaPointStops: (Array.isArray(mt.vp) ? mt.vp : [])
                  .map((idx) => meta.names[idx]).filter(Boolean),
                viaWords: rankingSectionViaWordsOf(mt.vw) });
            }
          }
        }
        const { trips, routes } = rankingSectionRoutes(items);
        const stopImportance = rankingSectionStopImportance(
          Object.values(meta.trips).map((mt) =>
            (mt.s || []).map((st) => meta.names[st[1]])),
          routes.flatMap((r) => r.via));
        return { section: { date: dateStr, from: fromName, to: toName,
          finalized, generatedAt, trips, routes, stopImportance },
          status: 200 };
      }
      // メタ・ブロブが無い当日分（デプロイ直後等）はアーカイブへ
      // フォールバックする
    }
    const namesRow = this.getJson(this.detailNamesKey(dateStr), null);
    if (!namesRow || !Array.isArray(namesRow.names)) {
      return { section: null,
        error: "no stop-level actuals for this date", status: 404 };
    }
    const names = namesRow.names;
    const fromIdx = names.indexOf(fromName);
    const toIdx = names.indexOf(toName);
    let importanceLists = [];
    if (fromIdx >= 0 && toIdx >= 0) {
      // detailDay を日付範囲で読む（索引範囲検索。全表走査ではない。
      // 同じ区間の再計算は Pages 側共有キャッシュで抑える）
      const detail = this.loadDetailRecords(dateStr);
      const records = detail ? detail.records : new Map();
      // 主要バス停判定用に読み込み済み記録を再利用する（追加の
      // 行読みをしない）
      importanceLists = [...records.values()].map((record) =>
        (record.n || []).map((nIdx) => names[nIdx]));
      // 1便ずれ修正: 区間指標も付け替え先定刻で計算する
      const tripShifts = this.tripShiftsForDate(
        dateStr, nowUnix, catSig, detail);
      // 路線名の経由地表示停留所（vp）が無い旧アーカイブ用に、
      // 保持中メタ（当日分）の一致便から補うマップ（メモリ保持。
      // 追加の行読みは無い）
      let vpFallback = null;
      const currentMeta = this.loadStoredRankingMeta(sd);
      if (currentMeta) {
        const cacheKey =
          `${currentMeta.serviceDate}@${currentMeta.generatedAt || ""}`;
        if (!this.vpFallbackCache ||
            this.vpFallbackCache.key !== cacheKey) {
          this.vpFallbackCache = { key: cacheKey,
            map: rankingSectionViaPointFallbackMap(currentMeta) };
        }
        vpFallback = this.vpFallbackCache.map;
      }
      for (const [id, record] of records) {
        let seenFrom = false, candidate = false;
        for (const nIdx of record.n) {
          if (nIdx === fromIdx) seenFrom = true;
          else if (seenFrom && nIdx === toIdx) { candidate = true; break; }
        }
        if (!candidate) continue;
        const detail = rankingDetailRecordToApi(dateStr, id, record, names);
        if (!detail) continue;
        const shiftCorr = tripShifts.byId.get(id) || null;
        const stops = shiftCorr
          ? detail.stops.map((st) => ({
              ...st, sched: st.sched + shiftCorr.offsetSec }))
          : detail.stops;
        const metric = rankingSectionMetric(stops, fromName, toName);
        if (metric && shiftCorr) {
          metric.shiftCorrected = true;
          metric.shiftFromOriginTime = shiftCorr.fromOriginTime;
          metric.shiftProvisional = !!shiftCorr.provisional;
        }
        if (metric) {
          const stopNames = detail.stops.map((st) => st.name);
          const fallback = rankingSectionViaPointFallback(vpFallback,
            detail.op || "", record.r || detail.route, stopNames);
          items.push({ id, metric, op: detail.op || "",
            routeLabel: detail.route || null,
            badge: rankingSectionServiceBadge(detail.route,
              detail.routeRaw, stopNames, record.bd),
            viaPointStops: Array.isArray(record.vp) && record.vp.length
              ? record.vp.map((idx) => names[idx]).filter(Boolean)
              : fallback.stops,
            viaWords: Array.isArray(record.vw) && record.vw.length
              ? rankingSectionViaWordsOf(record.vw)
              : fallback.words });
        }
      }
    }
    const { trips, routes } = rankingSectionRoutes(items);
    const stopImportance = rankingSectionStopImportance(
      importanceLists, routes.flatMap((r) => r.via));
    return { section: { date: dateStr, from: fromName, to: toName,
      finalized: true, generatedAt: namesRow.archivedAt || nowUnix,
      trips, routes, stopImportance }, status: 200 };
  }
  // 保持範囲外のアーカイブ削除と、旧スロット（rankingPrev/rankingFinal）
  // の移行。旧スロットは保持範囲内ならアーカイブへ移し、2026-12-12 等
  // 範囲外は削除する。1運行日に1回で十分（state.lastPurgeDate）。
  purgeAndMigrateRanking(nowUnix, todayStr, force = false) {
    const state = this.loadState();
    if (!force && state.lastPurgeDate === todayStr) return;
    for (const key of ["rankingPrev", "rankingFinal"]) {
      const old = this.getJsonChunked(key, null);
      if (old && old.serviceDate && old.serviceDate < todayStr &&
          rankingDateRetained(old.serviceDate, todayStr) &&
          !this.loadArchive(old.serviceDate)) {
        this.archiveRanking(old, nowUnix, todayStr);
      }
      this.deleteChunked(key);
    }
    for (const dateStr of this.listArchiveDates()) {
      if (!rankingDateRetained(dateStr, todayStr)) {
        this.deleteChunked(this.archiveKey(dateStr));
        this.deleteDetailDay(dateStr);
      }
    }
    // ランキングアーカイブと対になっていない詳細行も保持範囲で掃除する。
    // detailDay は1日約4,100行×90日分あるため、日付一覧を取る
    // DISTINCT substr(...) 走査は絶対にしない（保持中の全行を読む）。
    // キーが detailDay:<YYYY-MM-DD>:<便ID> で日付順に並ぶことを使い、
    // 保持範囲の外側だけを範囲削除する。削除対象が無い日は索引の
    // 範囲確認だけで済み、保持中の行は読まない。
    const retainedEarliest = addDaysStr(todayStr,
      -(RANKING_RETENTION_DAYS - 1)) > RANKING_EARLIEST_DATE
      ? addDaysStr(todayStr, -(RANKING_RETENTION_DAYS - 1))
      : RANKING_EARLIEST_DATE;
    this.sql.exec(
      "DELETE FROM kv WHERE k >= 'detailDay:' AND k < ?",
      `detailDay:${retainedEarliest}:`);
    // 未来日付の詳細行（保持範囲外）も同様に範囲削除する
    this.sql.exec(
      "DELETE FROM kv WHERE k >= ? AND k < 'detailDay;'",
      `detailDay:${addDaysStr(todayStr, 1)}:`);
    state.lastPurgeDate = todayStr;
    this.saveState(state);
  }
  // state: { mode: "observing"|"stopped", emptyStreak, lastEtaSeen, resumeAt }
  loadState() {
    return this.getJson("state", { mode: "observing", emptyStreak: 0, lastEtaSeen: null, resumeAt: null });
  }
  saveState(state) {
    // lastPurgeDate は purgeAndMigrateRanking が別途読み込んだ state へ
    // 書くため、アラーム処理が開始時に読み込んだ古い state を終了時に
    // 保存し直すと上書きで消え、掃除が毎分再実行されてしまう
    // （2026-12-17〜18、rows_read 無料枠超過の主因）。保存直前に
    // 読み直し、記録済みの新しい lastPurgeDate は巻き戻さない。
    const stored = this.getJson("state", null);
    if (stored && typeof stored.lastPurgeDate === "string" &&
        stored.lastPurgeDate > (state.lastPurgeDate || "")) {
      state.lastPurgeDate = stored.lastPurgeDate;
    }
    this.putJson("state", state);
  }

  // --- デバッグモード用12時間前再現記録 ---
  // data.json の現在の版を確保する。版確認は data-version.json
  // （小さい）だけを重いティックごとに確認し、版が変わった時だけ
  // 本体を取得して DO 内へ保持する（前運行日分も保持範囲内は残す）。
  // 取得失敗時は保持中の版を使い続け、保持が無ければ保存済みの
  // 最新版を読み戻す。それも無ければ null（そのティックは記録しない）。
  async ensureDebugData(nowUnix) {
    const cache = this.debugDataCache;
    if (cache && nowUnix - cache.lastCheckAt < HEAVY_INTERVAL_SEC) return cache;
    let versionInfo = null;
    try {
      const res = await fetch(`${DEBUG_DATA_VERSION_URL}?t=${nowUnix}`, {
        cf: { cacheTtl: 0, cacheEverything: false },
        headers: { "Cache-Control": "no-cache" },
      });
      if (res.ok) versionInfo = await res.json();
    } catch (_e) { /* 版確認失敗は保持分で継続 */ }
    if (cache && versionInfo && versionInfo.serviceDate &&
        Number.isFinite(versionInfo.generatedAt) && versionInfo.sha256 &&
        debugDataVersionId(versionInfo.serviceDate, versionInfo.generatedAt,
          versionInfo.sha256) === cache.versionId) {
      cache.lastCheckAt = nowUnix;
      this.touchDebugDataMeta(cache, nowUnix);
      return cache;
    }
    if (cache && !versionInfo &&
        cache.serviceDate === serviceDateOf(nowUnix)) {
      // 版ファイルが取得できない間は保持中の版を使い続ける
      // （本体3MB超を毎分取得しない。版確認だけ次回再試行する）
      cache.lastCheckAt = nowUnix;
      this.touchDebugDataMeta(cache, nowUnix);
      return cache;
    }
    // 版が変わった（または初回・版ファイルが無い）: 本体を取得する。
    // 版ファイルが無い旧デプロイでも、本体の内容から版を決められる。
    try {
      const res = await fetch(`${DEBUG_DATA_URL}?t=${nowUnix}`, {
        cf: { cacheTtl: 0, cacheEverything: false },
        headers: { "Cache-Control": "no-cache" },
      });
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const sha = await sha256Hex(bytes);
        const data = JSON.parse(new TextDecoder().decode(bytes));
        if (data && data.serviceDate && Array.isArray(data.trips)) {
          const versionId = debugDataVersionId(data.serviceDate,
            data.generatedAt || 0, sha);
          if (!cache || cache.versionId !== versionId) {
            const existing = this.getJsonHeader(`debugData:${versionId}`);
            if (!existing) {
              this.putJsonChunked(`debugData:${versionId}`, {
                serviceDate: data.serviceDate,
                generatedAt: data.generatedAt || 0,
                sha256: sha,
                gz: await gzipToBase64(bytes),
              }, { serviceDate: data.serviceDate,
                   generatedAt: data.generatedAt || 0 });
            }
            this.debugDataCache = {
              versionId, serviceDate: data.serviceDate,
              generatedAt: data.generatedAt || 0,
              index: buildDebugDataIndex(data),
              lastCheckAt: nowUnix, metaSavedAt: 0,
            };
          } else {
            cache.lastCheckAt = nowUnix;
          }
          this.touchDebugDataMeta(this.debugDataCache, nowUnix);
          return this.debugDataCache;
        }
      }
    } catch (_e) { /* 取得失敗は保持分で継続 */ }
    if (cache) {
      cache.lastCheckAt = nowUnix;
      return cache;
    }
    // メモリ保持が無く取得も失敗: 保存済みの最新版を読み戻す
    const restored = await this.loadLatestDebugData();
    if (restored) {
      restored.lastCheckAt = nowUnix;
      this.debugDataCache = restored;
      return restored;
    }
    return null;
  }
  touchDebugDataMeta(cache, nowUnix) {
    if (nowUnix - (cache.metaSavedAt || 0) < 600) return;
    cache.metaSavedAt = nowUnix;
    this.putJson(`debugDataMeta:${cache.versionId}`, {
      serviceDate: cache.serviceDate, generatedAt: cache.generatedAt,
      lastSeenAt: nowUnix,
    });
  }
  async loadDebugDataVersion(versionId) {
    const stored = this.getJsonChunked(`debugData:${versionId}`, null);
    if (!stored || !stored.gz) return null;
    try {
      const bytes = await gunzipBase64ToBytes(stored.gz);
      const data = JSON.parse(new TextDecoder().decode(bytes));
      if (!data || !Array.isArray(data.trips)) return null;
      return { versionId, serviceDate: stored.serviceDate,
        generatedAt: stored.generatedAt, data, bytes };
    } catch (_e) {
      return null;
    }
  }
  async loadLatestDebugData() {
    const rows = this.sql.exec(
      "SELECT k, v FROM kv WHERE k >= 'debugDataMeta:' AND k < 'debugDataMeta;'")
      .toArray();
    let best = null;
    for (const r of rows) {
      try {
        const meta = JSON.parse(r.v);
        if (!best || (meta.lastSeenAt || 0) > (best.meta.lastSeenAt || 0)) {
          best = { versionId: r.k.slice("debugDataMeta:".length), meta };
        }
      } catch (_e) { /* 壊れた行は無視 */ }
    }
    if (!best) return null;
    const loaded = await this.loadDebugDataVersion(best.versionId);
    if (!loaded) return null;
    return { versionId: best.versionId, serviceDate: loaded.serviceDate,
      generatedAt: loaded.generatedAt,
      index: buildDebugDataIndex(loaded.data),
      lastCheckAt: 0, metaSavedAt: best.meta.lastSeenAt || 0 };
  }
  // 保持範囲を過ぎた data.json 版を消す。スナップショットが参照する
  // 版は lastSeenAt が記録時刻以降になるため、13時間＋1時間の猶予を
  // 置けば参照中の版を消すことはない。現在の版は消さない。
  purgeDebugDataVersions(nowUnix) {
    const rows = this.sql.exec(
      "SELECT k, v FROM kv WHERE k >= 'debugDataMeta:' AND k < 'debugDataMeta;'")
      .toArray();
    const currentId = this.debugDataCache ? this.debugDataCache.versionId : null;
    for (const r of rows) {
      const versionId = r.k.slice("debugDataMeta:".length);
      if (versionId === currentId) continue;
      let lastSeenAt = 0;
      try { lastSeenAt = JSON.parse(r.v).lastSeenAt || 0; } catch (_e) { /* 消す */ }
      if (lastSeenAt < nowUnix - DEBUG_RETENTION_SEC - 3600) {
        this.deleteChunked(`debugData:${versionId}`);
        this.sql.exec("DELETE FROM kv WHERE k = ?", r.k);
      }
    }
  }
  // 派生状態（最後の捕捉発車予測・車両履歴）のメモリ保持を確保する。
  // DO再起動直後は最新スナップショットから復元する（1行だけ読む）。
  async ensureDebugDerived(serviceDate, dataCache) {
    if (!this.debugPredDeps || this.debugPredDeps.serviceDate !== serviceDate) {
      const keepHistory = this.debugVehHistory;
      this.debugPredDeps = { serviceDate, map: new Map() };
      this.debugVehHistory = keepHistory || {};
      // 最新スナップショットから復元を試みる
      const rows = this.sql.exec(
        "SELECT k, v FROM kv WHERE k >= 'debugSnap:' AND k < 'debugSnap;' " +
        "ORDER BY k DESC LIMIT 1").toArray();
      if (rows.length) {
        try {
          const envelope = JSON.parse(rows[0].v);
          const payload = JSON.parse(new TextDecoder().decode(
            await gunzipBase64ToBytes(envelope.gz)));
          if (payload.vehHistory) {
            for (const [label, h] of Object.entries(payload.vehHistory)) {
              if (!this.debugVehHistory[label]) {
                this.debugVehHistory[label] = { trip: h[0], at: h[1] };
              }
            }
          }
          if (payload.serviceDate === serviceDate &&
              payload.dataVersion === dataCache.versionId) {
            for (const entry of payload.obs || []) {
              const predList = entry[8];
              if (!predList || !predList.length) continue;
              const trip = dataCache.index.data.trips[entry[0]];
              if (!trip) continue;
              const m = new Map();
              for (const [seq, delta] of predList) m.set(seq, payload.t + delta);
              this.debugPredDeps.map.set(trip.id, m);
            }
          }
        } catch (_e) { /* 復元失敗時は空から始める */ }
      }
    }
    if (!this.debugVehHistory) this.debugVehHistory = {};
    return { predDeps: this.debugPredDeps.map,
      vehHistory: this.debugVehHistory };
  }
  // 表示用RT中継（/api/rt、共有キャッシュ）経由で現在の表示状態を
  // 取得し、1スナップショット=1行で記録する。取得失敗・全事業者
  // 取得失敗の回は記録せず、記録の欠落として残す（近似で埋めない）。
  async recordDebugSnapshot(nowUnix, blob) {
    const dataCache = await this.ensureDebugData(nowUnix);
    if (!dataCache) {
      console.warn("debug snapshot skipped: data.json version unavailable");
      return false;
    }
    let relay = null;
    try {
      const res = await fetch(DEBUG_RELAY_URL);
      if (!res.ok) throw new Error("relay " + res.status);
      relay = await res.json();
    } catch (e) {
      console.warn("debug snapshot skipped: relay fetch failed", String(e));
      return false;
    }
    const feeds = parseRtBundle(relay);
    const anyOk = OPERATORS.some((op) => feeds[op] &&
      (feeds[op].tuOk || feeds[op].vpOk));
    if (!anyOk) {
      console.warn("debug snapshot skipped: all feeds unavailable");
      return false;
    }
    const serviceDate = serviceDateOf(nowUnix);
    const derived = await this.ensureDebugDerived(serviceDate, dataCache);
    const dayStart = dayStartUnix(serviceDate);
    updateDebugPredDeps(derived.predDeps, feeds, dataCache.index, dayStart);
    // 車両履歴は更新前の値を記録する（フロントの判定順序に合わせる）
    const vehHistoryBefore = JSON.parse(JSON.stringify(derived.vehHistory));
    const payload = encodeDebugSnapshotPayload({
      t: nowUnix, serviceDate, dataVersion: dataCache.versionId,
      rtGeneratedAt: relay.generatedAt ?? null,
      feeds, dataIndex: dataCache.index,
      blob: blob || this.blobCache,
      predDeps: derived.predDeps, vehHistory: vehHistoryBefore,
    });
    updateDebugVehHistory(derived.vehHistory, feeds, dataCache.index, nowUnix);
    const gz = await gzipToBase64(
      new TextEncoder().encode(JSON.stringify(payload)));
    this.putJson(debugSnapKey(nowUnix), {
      v: 1, t: nowUnix, serviceDate, dataVersion: dataCache.versionId,
      rtGeneratedAt: payload.rtGeneratedAt, gz,
    });
    // 13時間ローリング保持（範囲削除のみ。全表走査はしない）
    this.sql.exec("DELETE FROM kv WHERE k >= 'debugSnap:' AND k < ?",
      debugSnapKey(nowUnix - DEBUG_RETENTION_SEC));
    return true;
  }
  // 対象時刻以前で最も近い記録を返す（スロット範囲検索 LIMIT 1）。
  // 保持範囲（13時間）より古い記録は返さない。
  async debugSnapshotForTarget(target, nowUnix) {
    const earliestRow = this.sql.exec(
      "SELECT k FROM kv WHERE k >= ? AND k < 'debugSnap;' " +
      "ORDER BY k ASC LIMIT 1",
      debugSnapKey(nowUnix - DEBUG_RETENTION_SEC)).toArray();
    const latestRow = this.sql.exec(
      "SELECT k FROM kv WHERE k >= 'debugSnap:' AND k < 'debugSnap;' " +
      "ORDER BY k DESC LIMIT 1").toArray();
    const keyTime = (rows) => rows.length
      ? Number(rows[0].k.slice("debugSnap:".length)) : null;
    const meta = { target, earliest: keyTime(earliestRow),
      latest: keyTime(latestRow), retentionSec: DEBUG_RETENTION_SEC };
    if (!Number.isFinite(target) || target > nowUnix) {
      return { snapshot: null, error: "invalid target", status: 400, ...meta };
    }
    const rows = this.sql.exec(
      "SELECT k, v FROM kv WHERE k >= ? AND k <= ? ORDER BY k DESC LIMIT 1",
      debugSnapKey(nowUnix - DEBUG_RETENTION_SEC), debugSnapKey(target))
      .toArray();
    if (!rows.length) return { snapshot: null, status: 200, ...meta };
    try {
      const envelope = JSON.parse(rows[0].v);
      const payload = JSON.parse(new TextDecoder().decode(
        await gunzipBase64ToBytes(envelope.gz)));
      return { snapshot: { t: envelope.t, serviceDate: envelope.serviceDate,
        dataVersion: envelope.dataVersion,
        rtGeneratedAt: envelope.rtGeneratedAt, payload },
        status: 200, ...meta };
    } catch (_e) {
      return { snapshot: null, error: "snapshot decode failed",
        status: 500, ...meta };
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/actuals") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const sd = serviceDateOf(nowUnix);
      let blob = this.getJson("blob", null);
      if (!blob || blob.serviceDate !== sd) blob = emptyBlob(sd);
      // 座標記録（pos/pl）は異常区間の座標裏取り専用で、フロント
      // 表示には不要なため配信から落とす。保留候補（予測時刻）も
      // 実績として配信しない。旧蓄積分は配信前に分け直す。
      if (blob.trips) {
        for (const bt of Object.values(blob.trips)) {
          gateBlobTripActuals(bt);
          delete bt.pendActuals;
          delete bt.pendArrivals;
          delete bt.pos;
          delete bt.pl;
        }
      }
      // 観測が止まっていたら起こす（停止状態では起こさない）
      await this.ensureAlarm(nowUnix);
      return new Response(JSON.stringify(blob), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/ranking/detail") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const sd = serviceDateOf(nowUnix);
      this.purgeAndMigrateRanking(nowUnix, sd);
      this.repairStaleFinalizedRanking(nowUnix);
      const result = this.rankingDetail(
        url.searchParams.get("date"), url.searchParams.get("id"), nowUnix,
        await this.catSigForRead());
      await this.ensureAlarm(nowUnix);
      return new Response(JSON.stringify(
        result.detail ? { detail: result.detail }
          : { detail: null, error: result.error }), {
        status: result.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/ranking/section" ||
        url.pathname === "/ranking/stops") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const sd = serviceDateOf(nowUnix);
      this.purgeAndMigrateRanking(nowUnix, sd);
      this.repairStaleFinalizedRanking(nowUnix);
      // 区間APIは経路表記の重み付けに vp 入りメタが要る。保持分に
      // vp が無ければ（デプロイ直後・観測停止中）先に再取得する
      if (url.pathname === "/ranking/section") {
        await this.ensureRankingMeta(sd, { forceIfNoVp: true });
      }
      const result = url.pathname === "/ranking/section"
        ? this.rankingSection(url.searchParams.get("date"),
            url.searchParams.get("from"), url.searchParams.get("to"), nowUnix,
            await this.catSigForRead())
        : this.rankingStops(url.searchParams.get("date"), nowUnix,
            url.searchParams.get("from")
              ? { side: "from", name: url.searchParams.get("from") }
              : url.searchParams.get("to")
                ? { side: "to", name: url.searchParams.get("to") }
                : null);
      await this.ensureAlarm(nowUnix);
      const { status, ...body } = result;
      return new Response(JSON.stringify(body), {
        status: status || 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/ranking") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const sd = serviceDateOf(nowUnix);
      this.purgeAndMigrateRanking(nowUnix, sd);
      this.repairStaleFinalizedRanking(nowUnix);
      const work = this.getJsonChunked("ranking", null);
      const dateParam = url.searchParams.get("date");
      if (dateParam !== null) {
        // 日付指定表示: 保持範囲内（2026-12-13以降・当日まで）の1日分。
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) ||
            !rankingDateRetained(dateParam, sd)) {
          return new Response(JSON.stringify({ day: null, error: "date out of range" }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
        }
        let dayState = null;
        if (dateParam === sd && work && work.serviceDate === sd) {
          dayState = work;
        } else {
          dayState = this.loadArchive(dateParam);
          if (!dayState && work && work.serviceDate === dateParam) dayState = work;
        }
        await this.ensureAlarm(nowUnix);
        const catSig = await this.catSigForRead();
        return new Response(JSON.stringify({
          day: rankingDayToApi(dayState,
            dateParam === sd && !!work && dayState === work && !work.finalized,
            catSig,
            dayState ? this.shiftContextForState(
              dayState, nowUnix, catSig) : null),
          feedHealth: this.loadState().feedHealth || null,
        }), { headers: { "Content-Type": "application/json" } });
      }
      const catSig = await this.catSigForRead();
      const days = selectRankingDays({
        ranking: work,
        archiveOf: (d) => this.loadArchive(d),
        shiftContextFor: (state) =>
          this.shiftContextForState(state, nowUnix, catSig),
      }, sd, catSig);
      await this.ensureAlarm(nowUnix);
      days.feedHealth = this.loadState().feedHealth || null;
      days.earliestDate = RANKING_EARLIEST_DATE;
      days.retentionDays = RANKING_RETENTION_DAYS;
      days.dates = this.listArchiveDates()
        .filter((d) => rankingDateRetained(d, sd));
      return new Response(JSON.stringify(days), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/debug/snapshot") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const target = Number(url.searchParams.get("target"));
      const result = await this.debugSnapshotForTarget(target, nowUnix);
      await this.ensureAlarm(nowUnix);
      const { status, ...body } = result;
      return new Response(JSON.stringify(body), {
        status: status || 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/debug/data") {
      const nowUnix = Math.floor(Date.now() / 1000);
      const version = url.searchParams.get("version") || "";
      if (!/^\d{4}-\d{2}-\d{2}-\d+-[0-9a-f]{12}$/.test(version)) {
        return new Response(JSON.stringify({ error: "invalid version" }), {
          status: 400, headers: { "Content-Type": "application/json" },
        });
      }
      const loaded = await this.loadDebugDataVersion(version);
      await this.ensureAlarm(nowUnix);
      if (!loaded) {
        return new Response(JSON.stringify({ error: "data version not retained" }), {
          status: 404, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(loaded.bytes, {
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

    // アラームは15秒間隔。重い1分観測（実績・ランキング蓄積）は
    // HEAVY_INTERVAL_SEC 以上空いた時だけ行い、それ以外のティックは
    // デバッグ再現用の軽い記録だけを行う（軽3回＋重1回の交互）。
    const heavy = !state.lastHeavyAt ||
      nowUnix - state.lastHeavyAt >= HEAVY_INTERVAL_SEC;
    if (!heavy) {
      try {
        if (!this.blobCache) this.blobCache = this.getJson("blob", null);
        await this.recordDebugSnapshot(nowUnix, this.blobCache);
      } catch (e) {
        console.warn("debug snapshot record failed", String(e));
      }
      await this.ctx.storage.setAlarm(nextDebugTickMs());
      return;
    }
    state.lastHeavyAt = nowUnix;

    const sd = serviceDateOf(nowUnix);
    let blob = this.getJson("blob", null);

    // 遅延ランキング当日分。運行日が切り替わっていたら、前日分を
    // ここで確定アーカイブ（90日保持）してから当日分を新規に始める
    // （運行終了確認時にもアーカイブするので、どちらでも漏れない）。
    // 便タップ詳細の元データである各停実績ブロブは、リセットする
    // 前にアーカイブへ渡すこと（先にリセットすると詳細が消える）。
    this.purgeAndMigrateRanking(nowUnix, sd);
    let ranking = this.getJsonChunked("ranking", null);
    if (!ranking || ranking.serviceDate !== sd) {
      if (ranking && ranking.serviceDate < sd) {
        // メタ未取得のまま残った分は、保持中の前日メタで最後に補完する
        // （ranking.json は既に当日分へ切り替わっている可能性があるため
        // ネットワーク取得はしない）。保持範囲外（2026-12-12等）は
        // archiveRanking 側で保存せず削除する。
        this.archiveRanking(ranking, nowUnix, sd,
          blob && blob.serviceDate === ranking.serviceDate ? blob : null);
      }
      if (!ranking || ranking.serviceDate < sd) {
        ranking = emptyRanking(sd);
      }
      // ranking.serviceDate > sd（時計ずれ等）の場合は既存データを
      // 壊さないよう、そのまま保持して今回の蓄積は見送る。
    }
    if (!blob || blob.serviceDate !== sd) blob = emptyBlob(sd); // 運行日リセット
    const rankingActive = ranking.serviceDate === sd;
    const rankingMeta = rankingActive ? await this.ensureRankingMeta(sd) : null;
    if (rankingActive && rankingMeta) collapsePendingRanking(ranking, rankingMeta, nowUnix, blob && blob.serviceDate === sd ? blob : null);

    const feeds = await fetchFeeds(nowUnix);
    const feedHealth = feedHealthOf(feeds, nowUnix);
    state.feedHealth = feedHealth;
    if (feedHealth.stale.length) {
      console.warn("stale GTFS-RT feed(s) excluded from accumulation:",
        JSON.stringify(feedHealth.stale));
    }
    const obs = accumulate(blob, feeds, nowUnix, rankingMeta);
    blob.feedHealth = feedHealth;
    this.putJson("blob", blob);
    this.blobCache = blob;
    if (rankingActive) {
      if (ranking.finalized) { ranking.finalized = false; ranking.finalizedAt = null; }
      noteRankingHealth(ranking, feedHealth, nowUnix);
      accumulateRanking(ranking, feeds, nowUnix, rankingMeta, blob);
      // 巻き戻り対策前に蓄積されフィードから消えた便をブロブで修復
      if (rankingMeta) {
        repairRankingRollbacks(ranking, rankingMeta, blob, nowUnix);
        repairRankingAnomalyLast(ranking, rankingMeta, blob, nowUnix);
        repairRankingAnomalyWindow(ranking, rankingMeta, blob, nowUnix);
        repairRankingIncTies(ranking, rankingMeta, blob, nowUnix);
        repairRankingEarlyPseudo(ranking, rankingMeta, blob, nowUnix);
        repairRankingSegmentTravel(ranking, rankingMeta, blob, nowUnix);
        // 修復で実績・保留へ分け直したブロブも保存する
        this.putJson("blob", blob);
        this.blobCache = blob;
      }
      this.putJsonChunked("ranking", ranking, { serviceDate: sd });
    }

    // デバッグ再現記録（重いティック分）。実績・ランキング蓄積とは
    // 独立に失敗してもよい（記録の欠落として残るだけ）。
    try {
      await this.recordDebugSnapshot(nowUnix, blob);
      this.purgeDebugDataVersions(nowUnix);
    } catch (e) {
      console.warn("debug snapshot record failed", String(e));
    }

    if (obs.lastEta !== null &&
        (state.lastEtaSeen === null || obs.lastEta > state.lastEtaSeen)) {
      state.lastEtaSeen = obs.lastEta;
    }
    if (obs.allOk && obs.activeTrips === 0) state.emptyStreak++;
    else if (obs.activeTrips > 0) state.emptyStreak = 0;
    // 取得失敗時は emptyStreak を増やしも減らしもしない

    if (shouldStopObserving(obs, state, nowUnix)) {
      // 運行終了確認時点でランキング当日分を確定アーカイブする
      // （90日保持。切替時のアーカイブと合わせてどちらでも漏れない）。
      if (rankingActive) {
        this.archiveRanking(ranking, nowUnix, sd, blob);
        ranking.finalized = true;
        ranking.finalizedAt = nowUnix;
        this.putJsonChunked("ranking", ranking, { serviceDate: sd });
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
    await this.ctx.storage.setAlarm(nextDebugTickMs());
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
        url.pathname === "/ranking/detail" ||
        url.pathname === "/ranking/section" ||
        url.pathname === "/ranking/stops" || url.pathname === "/ping" ||
        url.pathname === "/debug/snapshot" ||
        url.pathname === "/debug/data") {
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
  pseudoTerminusPlausible, PSEUDO_TERMINUS_MAX_EARLY_SEC,
  pseudoTerminusSec, finalSegmentInfo,
  segmentTravelKey, buildSegmentTravelMin, repairRankingSegmentTravel,
  rankingCatSignature, rankingEntryCategory,
  feedHealthOf, normalizeRankingEntry, processRankingEvents,
  detectRankingAnomalies, stampEvidencePair, emptyRankingEntry,
  rankingExcludedStop,
  archiveRankingState, noteRankingHealth, rankingDateRetained, addDaysStr,
  rankingDisplayRoute, refreshRankingDisplayFields, updateRankingPosition,
  rankingIncSchedSecFromMeta,
  rankingDetailCore, rankingDetailToApi, rankingDetailArchiveRecord,
  detectRollbackSeqs, filterConfirmedActualEvents,
  gateBlobTripActuals, positionConfirmedActualKeys,
  repairRankingRollbacks, repairRankingAnomalyLast,
  repairRankingIncTies, repairRankingAnomalyWindow,
  detectCoordinateAnomalies, coordinateCandidates,
  coordContradiction, makePosContext,
  lateTailStampCandidate, detectLateTailStamp,
  earlyPseudoBeyond, earlyPseudoTime, determineEarlyPseudo,
  repairRankingEarlyPseudo,
  decodePosTrack, haversineM, mergeIncCandidates, normalizeIncSegs,
  anomalyExclusionEnd, inAnomalyExclusion, anomalyLastCounted,
  anomalyInvalidatesTerminus, lateTerminusStampSuspect,
  terminusStampPositionVerdict, terminusStampSuspect,
  terminusPositionCheckWorth, terminusStopPt,
  finalSegmentDistM,
  anomalyStampUntil, anomalyInvalidUntil, anomalyStampExcludes,
  mergeAnomalyRanges,
  rankingIncidentFor, incidentExcludedSeqs,
  incidentRangesFromExcluded, RANKING_INCIDENT_INVALIDATIONS,
  rankingDetailRecordToApi, detailIncFromStops, rankingSectionMetric,
  detectTripShifts, applyTripShiftToEntry, applyTripShiftToDetail,
  rankingSectionReachable, rankingSectionRoutes, rankingSectionRouteId,
  rankingSectionStopImportance,
  rankingSectionServiceBadge,
  rankingSectionViaPointFallbackMap, rankingSectionViaPointFallback,
  rankingSectionRouteLabel,
  buildDebugDataIndex, updateDebugPredDeps, updateDebugVehHistory,
  encodeDebugSnapshotPayload, debugSnapKey, debugDataVersionId,
  gzipToBase64, gunzipBase64ToBytes,
  DEBUG_RETENTION_SEC, DEBUG_TICK_MS,
  RANKING_EARLIEST_DATE, RANKING_RETENTION_DAYS,
};
