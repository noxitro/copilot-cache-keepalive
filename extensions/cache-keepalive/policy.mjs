// 保温するかどうかの判定。副作用なし。実行時と過去の記録の再生(replay.mjs)で同じ関数を使う。
//
// 用語
//   prefix : 次の呼び出しで再利用される文脈のトークン数
//   step   : 保温 1 回で延びる幅(= 寿命 − 余裕)
//   k 回目 : 最後の呼び出し(または保温)から step 秒ごとに数えた、k 回目の判定の時点

export const DEFAULTS = Object.freeze({
  marginSec: 30, // 期限の何秒前に送るか。処理の遅れを見込む
  minUserTurns: 2, // 1 回きりの依頼(-p など)は戻って来ないので対象にしない
  sharedTokens: 17000, // 先頭のうち、ほかのセッションのおかげで温かいことがある量。節約に数えない
  touchWriteTokens: 65, // 保温 1 回で書き足す量(実測 61)
  touchOutputTokens: 30, // 保温 1 回の出力(実測 4〜5。推論が付く場合を見て多めに置く)
  safety: 1.25, // 保温の費用をこの倍率で多めに見積もる
  priorWeight: 20, // 自分の記録が少ない間、事前の値に置く重み(件数に換算)
  maxTouches: 24, // 見込みによる保温では、どんな見積もりでも 1 回の待機でこれ以上は送らない
  lossLimit: 5, // 直近 7 日で「使った額 − 取り戻した額」がこれを超えたら止める(クレジット)
  graceSec: 120, // 時間を決めて延ばす時、戻るのがこれだけ遅れても間に合うようにする
});

// 「まだ戻っていない」時に、次の 1 区間で戻って来る割合の初期値。自分の記録が溜まると置き換わる。
const PRIOR = [0.2, 0.14, 0.1, 0.07, 0.05];
const prior = (k) => PRIOR[k - 1] ?? 0.03;

export const stepOf = (ttl, o = DEFAULTS) => ttl - o.marginSec;

/** 空白(秒)が k 回目の保温だけで救われる区間にあるか。 */
export const inWindow = (gap, k, ttl, step) => gap > (k - 1) * step + ttl && gap <= k * step + ttl;

/** 過去の空白(秒。戻らなかった待機は null)から、k 回目の時点で次の区間に戻る割合を返す関数を作る。 */
export function returnRate(gaps, ttl, o = DEFAULTS) {
  const step = stepOf(ttl, o);
  const at = [];
  const hit = [];
  for (let k = 1; k <= o.maxTouches; k++) {
    at[k] = 0;
    hit[k] = 0;
    for (const g of gaps) {
      if (g === null || g > k * step) at[k]++;
      if (g !== null && inWindow(g, k, ttl, step)) hit[k]++;
    }
  }
  return (k) => (hit[k] + o.priorWeight * prior(k)) / (at[k] + o.priorWeight);
}

/** 単価(クレジット / 100 万トークン)から、保温 1 回の費用と、冷えずに済んだ時の節約。 */
// tail: 直前の応答のトークン数。GPT 系のキャッシュは最後の依頼までしか残らず、保温のたびに応答の分を書き直す(実測)。
export function economics({ prefix, tail = 0, price }, o = DEFAULTS) {
  const M = 1e6;
  return {
    cost: ((prefix - tail) * price.read + (tail + o.touchWriteTokens) * price.write + o.touchOutputTokens * price.output) / M,
    gain: (Math.max(0, prefix - tail - o.sharedTokens) * (price.write - price.read)) / M,
  };
}

/**
 * 時間を決めて延ばす時の見積もり。aheadSec は今から延ばす長さ、leftSec は今のキャッシュの残り(秒)。
 * 最初の一言は履歴に残すので、直前の応答(tail)を書くのは 1 回目(first)だけ。後の回(next)と戻った時は読むだけで済む。
 * touches は一番遅く戻った時の回数。予定どおりなら、最後の 1 回は送らずに済むことがある。
 * 費用を safety 倍に見るので、1.25 なら、5 回に 1 回は時間内に戻れなくても損をしない。
 * longest は、得になる一番長い時間(分)。指定し直す間に過ぎないよう、5 分刻みに切り下げる。
 */
export function planFor({ aheadSec, leftSec, prefix, tail, price, ttl }, o = DEFAULTS) {
  const step = stepOf(ttl, o);
  const first = economics({ prefix, tail, price }, o).cost;
  const { cost: next, gain } = economics({ prefix, price }, o);
  const touches = Math.max(0, Math.ceil((aheadSec + o.graceSec - leftSec) / step));
  const most = Math.max(0, 1 + Math.floor((gain / o.safety - first) / next));
  const longest = most > 0 ? 5 * Math.floor((leftSec + most * step - o.graceSec) / 300) : 0;
  return { touches, first, next, cost: touches && first + (touches - 1) * next, gain, pays: touches <= most, longest };
}

/**
 * k 回目を送る値打ち(クレジットの期待値)。静かな区間を越えた先に戻る見込みが高い場合もあるので、
 * 1 区間だけでなく、どこまで続けるかを変えた中で最大の値を見る。正なら送る。
 */
export function value(k, eco, rate, o = DEFAULTS) {
  let best = -Infinity;
  let sum = 0;
  let alive = 1;
  for (let j = k; j <= o.maxTouches; j++) {
    const p = rate(j);
    sum += alive * (p * eco.gain - eco.cost * o.safety);
    best = Math.max(best, sum);
    alive *= 1 - p;
  }
  return best;
}

/** 送るかどうか。reason は画面と記録に出す。 */
export function decide({ k, prefix, tail, price, ttl, userTurns, rate, netLoss = 0 }, o = DEFAULTS) {
  if (!ttl || !price) return { send: false, reason: "no-ttl" };
  if (userTurns < o.minUserTurns) return { send: false, reason: "few-turns" };
  if (k > o.maxTouches) return { send: false, reason: "max-touches" };
  if (netLoss >= o.lossLimit) return { send: false, reason: "loss-limit" };
  const eco = economics({ prefix, tail, price }, o);
  const v = value(k, eco, rate, o);
  return { send: v > 0, reason: v > 0 ? "pays" : "would-not-pay", value: v, ...eco };
}
