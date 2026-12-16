// 過去の待機に、その時点より前の記録だけを使って判定を当て、いくら増減したかを数える(モデルは呼ばない)。
import { DEFAULTS, decide, inWindow, returnRate, stepOf } from "./policy.mjs";

const WEEK = 7 * 86400;

/**
 * episodes: 待機の一覧 { t, gap|null, ttl, prefix, tail, price, userTurns, sameModel, lost }
 *   t    : 待機の始まり(秒)   gap : 次の依頼までの秒(戻らなければ null)
 *   lost : 戻った時に実際に書き直したトークン数(記録があれば)。無ければ prefix − tail − sharedTokens
 */
export function replay(episodes, o = DEFAULTS) {
  const list = [...episodes].sort((a, b) => a.t - b.t);
  const r = { episodes: list.length, warmed: 0, touches: 0, spent: 0, saved: 0, net: 0, eligible: 0, recovered: 0, coldLoss: 0, reasons: {}, each: [] };
  const known = new Map(); // 寿命ごとの空白。待機が終わった時刻になってから使う
  const pending = [];
  let ledger = [];
  const rates = new Map();
  for (const e of list) {
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (p.knownAt > e.t) continue;
      (known.get(p.ttl) ?? known.set(p.ttl, []).get(p.ttl)).push(p.gap);
      rates.delete(p.ttl);
      pending.splice(i, 1);
    }
    if (e.gap !== null && e.gap > e.ttl && e.sameModel !== false)
      r.coldLoss += (lostOf(e, o) * (e.price.write - e.price.read)) / 1e6;
    if (!rates.has(e.ttl)) rates.set(e.ttl, returnRate(known.get(e.ttl) ?? [], e.ttl, o));
    const rate = rates.get(e.ttl);
    if (e.userTurns >= o.minUserTurns && (e.gap === null || e.gap > stepOf(e.ttl, o))) r.eligible++;
    const step = stepOf(e.ttl, o);
    ledger = ledger.filter((x) => x.t > e.t - WEEK);
    const lossAt = (t) => ledger.reduce((a, x) => (x.t <= t && x.t > t - WEEK ? a + x.v : a), 0);
    let spent = 0;
    let k = 1;
    for (; e.gap === null || e.gap > k * step; k++) {
      const d = decide({ ...e, k, rate, netLoss: lossAt(e.t + k * step) }, o);
      if (!d.send) {
        r.reasons[d.reason] = (r.reasons[d.reason] ?? 0) + 1;
        break;
      }
      spent += d.cost;
      ledger.push({ t: e.t + k * step, v: d.cost });
      r.touches++;
    }
    const sent = k - 1;
    let saved = 0;
    if (sent > 0) r.warmed++;
    if (sent > 0 && e.gap !== null && e.sameModel !== false) {
      for (let j = 1; j <= sent; j++)
        if (inWindow(e.gap, j, e.ttl, step)) saved = (lostOf(e, o) * (e.price.write - e.price.read)) / 1e6;
      if (saved > 0) r.recovered++;
    }
    r.each.push({ session: e.session, end: e.t + (e.gap ?? 86400), net: saved - spent, counted: e.userTurns >= o.minUserTurns && (e.gap === null || e.gap > step) });
    r.spent += spent;
    r.saved += saved;
    if (saved) ledger.push({ t: e.t + e.gap, v: -saved });
    if (e.userTurns >= o.minUserTurns) pending.push({ ttl: e.ttl, gap: e.gap, knownAt: e.t + (e.gap ?? 86400) });
  }
  r.net = r.saved - r.spent;
  return r;
}

/**
 * 差し引きが赤字になる確率の見積もり。セッションを単位に引き直す(ブートストラップ)。
 * 数件の当たりで黒字に見えているだけの時に、有効にしないための門。
 */
export function lossProbability(each, rounds = 4000) {
  const by = new Map();
  each.forEach((x, i) => by.set(x.session ?? i, (by.get(x.session ?? i) ?? 0) + x.net));
  const v = [...by.values()];
  if (!v.some((x) => x !== 0)) return 1;
  // mulberry32。種を固定し、毎回同じ答えにする。質の低い乱数だと確率が大きくずれる(単純な線形合同法で確認済み)
  let seed = 1;
  const pick = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return v[Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * v.length)];
  };
  let bad = 0;
  for (let i = 0; i < rounds; i++) {
    let sum = 0;
    for (let j = 0; j < v.length; j++) sum += pick();
    if (sum <= 0) bad++;
  }
  return bad / rounds;
}

// 応答の分(tail)は温かくても書き込みになるので、節約に数えない
const lostOf = (e, o) => Math.max(0, (e.lost ?? e.prefix - o.sharedTokens) - (e.tail ?? 0));
