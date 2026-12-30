// セッション 1 つ分の保温。イベントを受けて待機を数え、期限の少し前に判定し、送って、履歴から消す(時間を決めた延長の 1 回目と、外れた回は残す)。
import { DEFAULTS, decide, planFor, returnRate, stepOf } from "./policy.mjs";
import { priceOf } from "./history.mjs";

export const TOUCH_PROMPT = "[cache-keepalive] Automated cache refresh, not a task. Reply only: OK";
const EXPIRED = "too late: cache already expired";
const MISSED = "stopped: warm-ups did not hit the cache";
const WENT_ON = "stopped: work went on after the warm-up";
const BACKGROUND = /^(system|agent|autopilot|schedule|automation)/; // 人が打ったのではない依頼の source
const WEEK = 7 * 86400;
const TTLS = [300, 1800, 3600, 86400];

/** 次の呼び出しで再利用される長さと、そのうち直前の応答の分。 */
const lengthOf = (usage) => ({ prefix: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0), tail: usage.outputTokens ?? 0 });

/** 期限の時刻と呼び出しの開始時刻から寿命を決める。既知の値に近くなければ null(保温しない)。 */
export function ttlOf(usage, eventMs) {
  const exp = Date.parse(usage.cacheExpiresAt ?? "");
  if (!exp) return null;
  const sec = (exp - eventMs + (usage.duration ?? 0)) / 1000;
  return TTLS.find((t) => Math.abs(sec - t) <= t * 0.1) ?? null;
}

/**
 * enabled() は、見込みによる保温をしてよいか。extend() による「時間を決めた延長」は、これによらず動く。
 * onTimed(timed, result) は、時間を決めた延長の様子が変わった時と、戻って来て収支が決まった時(result)に呼ぶ。
 */
export function createController({ session, ledger, enabled, gaps, options = DEFAULTS, log = () => {}, onTimed = () => {}, clock = {} }) {
  const now = clock.now ?? (() => Date.now());
  const later = clock.setTimeout ?? ((f, ms) => setTimeout(f, ms));
  const cancel = clock.clearTimeout ?? ((h) => clearTimeout(h));
  let last = null; // 直近の本体の呼び出し
  let userTurns = 0;
  let timer = null;
  let busy = false; // 依頼の実行中
  let mode = "interactive"; // autopilot は自分で続きを始める。plan などは保温の一言が筋書きに触れうる。どちらも対象にしない
  let nudge = null; // 利用者の Stop フックが返した「続けよ」の文。直後に、人の依頼と同じ形(source なし)で届く
  let wait = null; // 今の待機 { since, k, spent, touched, timed, timedSpent, kept }
  let timed = null; // 時間を決めた延長 { minutes, until, state: pending|running|ended, reason, plan, used }。終わった後も、人の次の依頼までは残す
  let touching = null; // 送信中の保温 { wait, asked, messageEventId, nudged, nudgeId, usage, foreign, cut, over, end }
  let misses = 0; // 続けて外れた回数
  let status = "waiting for a turn";
  let pendingReturn = null;

  const stop = (reason) => {
    if (timer) cancel(timer);
    timer = null;
    if (reason) status = reason;
  };
  const expired = () => now() > last.expires - 2000;
  const running = () => timed?.state === "running";
  const active = () => running() || timed?.state === "pending";
  const otherMode = () => (mode === "interactive" ? null : `not warming: ${mode} mode`);
  const change = (x) => {
    Object.assign(timed, x);
    onTimed(timed);
  };
  // この待機では、もう送れない。時間を決めた延長も、ここで終わる
  const halt = (reason = status) => {
    stop(reason);
    if (active()) change({ state: "ended", reason });
  };
  const arm = () => {
    stop();
    const ms = last.expires - options.marginSec * 1000 - now();
    timer = later(() => void fire().catch((e) => halt(`error: ${e?.message ?? e}`)), Math.max(0, ms));
    timer?.unref?.();
    status = `next check at ${new Date(now() + Math.max(0, ms)).toISOString()}`;
  };

  // 決めた時刻までに、あと何回送るか
  const remaining = () => planFor({ ...last, aheadSec: (timed.until - now()) / 1000, leftSec: (last.expires - now()) / 1000 }, options);

  /** 時間を決めた延長を始める。得にならない時は始めず、理由を残す。 */
  function begin() {
    const again = Boolean(timed.plan); // 間に入った依頼が済んで、続きに戻るだけ
    const plan = remaining();
    const reason = now() >= timed.until ? "timed: done" : otherMode() ?? (expired() ? EXPIRED : misses >= 2 ? MISSED : plan.touches === 0 ? "timed: not-needed" : plan.pays ? null : "timed: would-not-pay");
    Object.assign(timed, { plan, reason, state: reason ? "ended" : "running" });
    if (running() || (enabled() && !expired())) arm();
    else stop(reason);
    if (reason || !again) onTimed(timed);
  }

  async function fire() {
    timer = null;
    if (!wait || !last || touching) return;
    if (!running() && !enabled()) return stop("off");
    if (misses >= 2) return halt(MISSED);
    // スリープ明けなどで期限を過ぎていたら、送ると書き直しの費用になる
    if (expired()) return halt(EXPIRED);
    // 本体側が別の手段で期限を延ばしていたら、二重に払わない
    const known = await knownExpiry();
    if (!wait || touching) return;
    if (known && known > last.expires + options.marginSec * 1000) {
      last.expires = known;
      return arm();
    }
    if (running()) {
      const plan = remaining();
      if (plan.touches > 0 && plan.pays) return touch(true);
      change({ state: "ended", reason: plan.touches > 0 ? "timed: would-not-pay" : "timed: done" });
      if (!enabled()) return stop("off");
    }
    const d = decide(
      { ...last, k: wait.k, userTurns, rate: returnRate(gaps(last.ttl), last.ttl, options), netLoss: -ledger.summary(now() / 1000 - WEEK, { timed: false }).net },
      options,
    );
    if (!d.send) return stop(`not warming: ${d.reason}`);
    await touch(false);
  }

  // 待機を閉じる。人が戻った時のほか、裏の作業の知らせなどで会話が動き出した時も通る
  function resume(at) {
    busy = true;
    if (wait) {
      const gap = (at - wait.since) / 1000;
      if (last) gaps(last.ttl).push(gap);
      if (wait.touched) pendingReturn = { ...wait, gap, before: last };
      if (running()) timed.state = "pending"; // これが済んだら、決めた時刻まで続ける
    }
    wait = null;
    stop("turn in progress");
  }

  function refresh() {
    if (running()) return;
    if (!enabled()) return stop("off");
    if (status === "off") status = otherMode() ?? "waiting for a turn";
    if (wait && last && !timer && !touching && !otherMode() && last.expires > now()) arm();
  }

  async function knownExpiry() {
    try {
      const m = await session.rpc.usage.getMetrics();
      return Date.parse(m.modelMetrics?.[last.model]?.cacheExpiresAt ?? "") || 0;
    } catch {
      return 0;
    }
  }

  /** 依頼が待っているか。started なら、列から出たばかりで、まだ user.message が届いていない依頼も数える。 */
  async function queueBusy({ started = true } = {}) {
    try {
      const q = await session.rpc.queue.pendingItems();
      return (q.items?.length ?? 0) + (q.steeringMessages?.length ?? 0) > 0 || (started && Boolean(q.withdrawableTurnMessageId));
    } catch {
      return true; // 確かめられない時は、履歴に手を付けない
    }
  }

  // 一言への返事で終わらず、頼まれていない作業が始まった。中断すると待っている依頼も消えるので、無い時だけ中断する
  async function cut() {
    const mine = touching;
    if (mine.cut) return;
    mine.cut = true;
    if ((await queueBusy({ started: false })) || mine.foreign || mine.over || touching !== mine) mine.cut = false;
    else await session.abort().catch((e) => log(`could not stop the turn: ${e?.message ?? e}`));
  }

  /** asked は、時間を決めた延長として送るか。 */
  async function touch(asked) {
    if (await queueBusy()) return halt("user message pending");
    // 確かめている間に延長が始まるか、取りやめていたら、送らない。続けるなら、置き直したタイマーから、もう 1 つの判定が来る
    if (!wait || touching || running() !== asked || !(asked || enabled())) return;
    if (otherMode()) return halt(otherMode());
    const w = wait;
    const mark = asked ? { timed: true } : {}; // 自分で頼んだ分。見込みによる保温の損失の上限には数えない
    if (asked) timed.used = true;
    Object.assign(w, mark);
    const before = last;
    const mine = (touching = { wait: w, asked, messageEventId: null, nudged: false, nudgeId: null, usage: null, foreign: false, cut: false });
    const ended = new Promise((r) => (mine.end = () => r((mine.over = true)))); // 待機に戻ったら終わる。autopilot だと、sendAndWait は時間切れまで待ち続ける
    try {
      // 回数の上限(maxToolTurns)は付けない。待つ間に人が割り込むと、その依頼も同じ枠に入り、答えないまま終わる。
      // 返事の後に利用者の Stop フックが動くこともあるので、長めに待つ
      await Promise.race([session.sendAndWait({ prompt: TOUCH_PROMPT, source: "system" }, 300_000), ended]);
    } catch (e) {
      if (!mine.usage) log(`warm-up failed: ${e?.message ?? e}`); // 返事の後に続いた人の依頼が長い時も、時間切れになる
    }
    const u = mine.usage;
    const hit = u?.model === before.model && u.read >= 0.8 * (before.prefix - before.tail);
    // 道具か autopilot で中断した。返事の途中で切れている。Stop フックの続きを中断した時は、返事は済んでいる
    const broken = mine.cut && !mine.nudged;
    // 時間を決めた延長の 1 回目は残す。直前の応答もキャッシュに入り、後の回でも戻った時でも、書き直さずに済む。
    // 外れた回も残す。全部を書き直した分は、その一言までそろっていないと次に読めない
    const keep = Boolean(u) && w.timed && (!hit || !w.kept) && !broken;
    // ほかは、利用者が続きを打っていなければ、保温のやり取りを履歴から消す。打っていれば残す(数十トークン)
    const from = keep ? mine.nudgeId : mine.messageEventId;
    if (from && !mine.foreign && !(await queueBusy()) && !mine.foreign) {
      try {
        await session.rpc.history.truncate({ eventId: from });
      } catch (e) {
        log(`could not remove the warm-up from history: ${e?.message ?? e}`);
      }
    }
    touching = null;
    const here = wait === w; // 送っている間に依頼が来たら、この待機はもう終わっている
    if (!u) return here && halt("warm-up returned no usage");
    ledger.add({ ev: "touch", t: u.at / 1000, session: session.sessionId, model: u.model, k: w.k, read: u.read, write: u.write, cost: u.cost, hit, ...mark });
    misses = hit ? 0 : misses + 1;
    if (keep) {
      w.kept = true;
      Object.assign(before, { prefix: u.prefix, tail: u.tail });
    }
    if (hit || keep) before.expires = u.expires || u.at + before.ttl * 1000;
    if (broken || u.calls > 1) return here && halt(otherMode() ?? WENT_ON);
    // 外れた回は、全部を書き直している。時間を決めた延長なら、続ければ戻った時は読むだけで済むので、1 回は続ける
    if (!hit && !(mark.timed && misses < 2)) return here && halt("stopped: the warm-up did not hit the cache");
    w.k++;
    if (here && last === before) arm();
  }

  function onEvent(e) {
    if (e.agentId) return; // サブエージェントの分
    const d = e.data ?? {};
    const at = Date.parse(e.timestamp ?? "") || now();
    if (e.type === "user.message") {
      if (touching && !touching.messageEventId && String(d.content ?? "").includes(TOUCH_PROMPT)) {
        touching.messageEventId = e.id;
        return;
      }
      const nudged = nudge !== null && d.content === nudge;
      if (touching && !touching.foreign && (nudged || d.source === "autopilot")) {
        if (nudged) touching.nudgeId ??= e.id;
        return void cut();
      }
      if (touching) touching.foreign = true;
      userTurns++;
      // 延ばした後に人の依頼が来たら、席に戻っている。まだ 1 回も送っていなければ、席を外す前の依頼とみて続ける
      if ((!active() || timed.used) && !nudged && !BACKGROUND.test(d.source ?? "")) timed = null;
      resume(at);
    } else if (e.type === "assistant.turn_start") {
      if (wait && !touching) resume(at);
    } else if (e.type === "assistant.message") {
      if (touching && !touching.foreign && d.toolRequests?.length) void cut();
    } else if (e.type === "assistant.usage") {
      if (d.interactionType && !/^conversation-(agent|user)$/.test(d.interactionType)) return;
      const cost = (d.copilotUsage?.totalNanoAiu ?? 0) / 1e9;
      if (touching && !touching.foreign) {
        const { wait: w, asked, usage: u } = touching; // u は、返事が 1 回の呼び出しで終わらなかった時の、前の分
        touching.usage = { model: d.model, ...lengthOf(d), read: d.cacheReadTokens ?? 0, write: d.cacheWriteTokens ?? 0, cost: cost + (u?.cost ?? 0), calls: 1 + (u?.calls ?? 0), at, expires: Date.parse(d.cacheExpiresAt ?? "") };
        w.spent += cost;
        if (asked) w.timedSpent += cost;
        if (!u) w.touched++;
        return;
      }
      if (pendingReturn) settle(pendingReturn, d, at);
      pendingReturn = null;
      const ttl = d.isByok ? null : ttlOf(d, at);
      const price = priceOf(d.copilotUsage?.tokenDetails);
      last = ttl && price
        ? { model: d.model, ...lengthOf(d), price, ttl, expires: Date.parse(d.cacheExpiresAt) }
        : null;
      if (!last) status = "not warming: cache lifetime or price unknown for this model";
    } else if (e.type === "hook.end") {
      if (d.hookType !== "agentStop") return;
      nudge = (d.output?.decision === "block" && d.output.reason) || null; // 文が無ければ、続きは始まらない
      if (nudge && touching && !touching.foreign) {
        touching.nudged = true;
        void cut(); // 続きの依頼が届くのを待つと、モデルの呼び出しが始まってしまうことがある
      }
    } else if (e.type === "session.mode_changed") {
      mode = d.newMode ?? mode;
    } else if (e.type === "session.idle") {
      mode = d.mode ?? mode;
      nudge = null;
      if (touching && !touching.foreign) return void (touching.messageEventId && touching.end());
      busy = false;
      if (!last) return halt();
      wait = { since: at, k: 1, spent: 0, timedSpent: 0, touched: 0 };
      if (otherMode()) return halt(otherMode()); // 対話に戻してから延長を頼めば、この待機で始められる
      if (timed?.state === "pending") begin();
      else if (enabled()) arm();
      else status = "off";
    } else if (/^session\.(model_change|compaction_complete|shutdown)$/.test(e.type) && !touching) {
      // 先頭が変わると今のキャッシュは使えない。温め直しはしない
      last = null;
      (wait ? halt : stop)(`not warming: ${e.type.slice(8)}`);
      wait = null;
    }
  }

  // 実際に期限を越えて戻り、かつ実際に読めた時だけ、節約として数える
  function settle(w, d, at) {
    const b = w.before;
    const read = d.cacheReadTokens ?? 0;
    const cold = w.gap > b.ttl;
    const saved = cold && d.model === b.model ? (Math.max(0, read - options.sharedTokens) * (b.price.write - b.price.read)) / 1e6 : 0;
    // 見込みによる保温も混ざっていたら、時間を決めた分の費用を引いた残りを、見込みによる保温の節約にする
    const rest = w.timed && w.spent > w.timedSpent ? Math.max(0, saved - w.timedSpent) : 0;
    ledger.add({ ev: "return", t: at / 1000, session: session.sessionId, model: d.model, gap: Math.round(w.gap), read, touches: w.touched, spent: w.spent, saved, ...(w.timed && { timed: true }), ...(rest > 0 && { rest }) });
    if (w.timed) onTimed(null, { touches: w.touched, spent: w.spent, saved });
  }

  return {
    onEvent,
    stop,
    /** 今から minutes 分だけ延ばす。依頼の実行中なら、終わった時に始める。0 なら取りやめる。 */
    extend(minutes) {
      if (!(minutes > 0)) {
        if (active()) change({ state: "ended", reason: "timed: cancelled" });
        timed = null;
        return refresh();
      }
      timed = { minutes, until: now() + minutes * 60_000, state: "pending", reason: null };
      if (wait) begin();
      else change(busy ? {} : { state: "ended", reason: status.startsWith("not warming") ? status : "timed: no-turn" });
    },
    /** 延ばせるキャッシュがあるか、これからできるか。 */
    extendable: () => busy || Boolean(wait && last && !expired()),
    refresh,
    status: () => ({ status, next: timer ? last.expires - options.marginSec * 1000 : null, userTurns, last, step: last ? stepOf(last.ttl, options) : null, touched: wait?.touched ?? 0, timed: timed && { ...timed } }),
  };
}
