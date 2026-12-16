// セッション 1 つ分の保温。イベントを受けて待機を数え、期限の少し前に判定し、送って、履歴から消す。
import { DEFAULTS, decide, returnRate, stepOf } from "./policy.mjs";
import { priceOf } from "./history.mjs";

export const TOUCH_PROMPT = "[cache-keepalive] Automated cache refresh, not a task. Reply only: OK";
const WEEK = 7 * 86400;
const TTLS = [300, 1800, 3600, 86400];

/** 期限の時刻と呼び出しの開始時刻から寿命を決める。既知の値に近くなければ null(保温しない)。 */
export function ttlOf(usage, eventMs) {
  const exp = Date.parse(usage.cacheExpiresAt ?? "");
  if (!exp) return null;
  const sec = (exp - eventMs + (usage.duration ?? 0)) / 1000;
  return TTLS.find((t) => Math.abs(sec - t) <= t * 0.1) ?? null;
}

export function createController({ session, ledger, enabled, gaps, options = DEFAULTS, log = () => {}, clock = {} }) {
  const now = clock.now ?? (() => Date.now());
  const later = clock.setTimeout ?? ((f, ms) => setTimeout(f, ms));
  const cancel = clock.clearTimeout ?? ((h) => clearTimeout(h));
  let last = null; // 直近の本体の呼び出し
  let userTurns = 0;
  let timer = null;
  let wait = null; // 今の待機 { since, k, spent, touched, until }
  let touching = null; // 送信中の保温 { messageEventId, usage, foreign }
  let misses = 0;
  let status = "waiting for a turn";
  let pendingReturn = null;

  const stop = (reason) => {
    if (timer) cancel(timer);
    timer = null;
    if (reason) status = reason;
  };
  const arm = () => {
    stop();
    const ms = last.expires - options.marginSec * 1000 - now();
    timer = later(() => void fire().catch((e) => stop(`error: ${e?.message ?? e}`)), Math.max(0, ms));
    timer?.unref?.();
    status = `next check at ${new Date(now() + Math.max(0, ms)).toISOString()}`;
  };

  async function fire() {
    timer = null;
    if (!wait || !last || touching) return;
    if (!enabled()) return stop("off");
    if (misses >= 2) return stop("stopped: warm-ups did not hit the cache");
    // スリープ明けなどで期限を過ぎていたら、送ると書き直しの費用になる
    if (now() > last.expires - 2000) return stop("too late: cache already expired");
    // 本体側が別の手段で期限を延ばしていたら、二重に払わない
    const known = await knownExpiry();
    if (!wait || touching) return;
    if (known && known > last.expires + options.marginSec * 1000) {
      last.expires = known;
      return arm();
    }
    const d = decide(
      { ...last, k: wait.k, userTurns, rate: returnRate(gaps(last.ttl), last.ttl, options), netLoss: -ledger.summary(now() / 1000 - WEEK).net },
      options,
    );
    if (!d.send) return stop(`not warming: ${d.reason}`);
    await touch();
  }

  async function knownExpiry() {
    try {
      const m = await session.rpc.usage.getMetrics();
      return Date.parse(m.modelMetrics?.[last.model]?.cacheExpiresAt ?? "") || 0;
    } catch {
      return 0;
    }
  }

  async function queueBusy() {
    try {
      const q = await session.rpc.queue.pendingItems();
      return (q.items?.length ?? 0) + (q.steeringMessages?.length ?? 0) > 0;
    } catch {
      return true; // 確かめられない時は、履歴に手を付けない
    }
  }

  async function touch() {
    if (await queueBusy()) return stop("user message pending");
    if (!wait) return;
    const w = wait;
    const before = last;
    touching = { messageEventId: null, usage: null, foreign: false };
    const mine = touching;
    try {
      await session.sendAndWait({ prompt: TOUCH_PROMPT, source: "system", maxToolTurns: 1 }, 60_000);
    } catch (e) {
      log(`warm-up failed: ${e?.message ?? e}`);
    }
    // 利用者が続きを打っていなければ、保温のやり取りを履歴から消す。打っていれば残す(数十トークン)
    if (mine.messageEventId && !mine.foreign && !(await queueBusy()) && !mine.foreign) {
      try {
        await session.rpc.history.truncate({ eventId: mine.messageEventId });
      } catch (e) {
        log(`could not remove the warm-up from history: ${e?.message ?? e}`);
      }
    }
    touching = null;
    const u = mine.usage;
    if (!u) return stop("warm-up returned no usage");
    const hit = u.model === before.model && u.read >= 0.8 * (before.prefix - before.tail);
    ledger.add({ ev: "touch", t: u.at / 1000, session: session.sessionId, model: u.model, k: w.k, read: u.read, write: u.write, cost: u.cost, hit });
    w.spent += u.cost;
    w.touched++;
    if (!hit) {
      misses++;
      return stop("stopped: the warm-up did not hit the cache");
    }
    before.expires = u.expires || u.at + before.ttl * 1000;
    w.until = before.expires;
    w.k++;
    if (wait === w && last === before && !mine.foreign) arm();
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
      if (touching) touching.foreign = true;
      userTurns++;
      if (wait) {
        const gap = (at - wait.since) / 1000;
        if (last) gaps(last.ttl).push(gap);
        if (wait.touched) pendingReturn = { ...wait, gap, before: last };
      }
      wait = null;
      stop("turn in progress");
    } else if (e.type === "assistant.usage") {
      if (d.interactionType && !/^conversation-(agent|user)$/.test(d.interactionType)) return;
      const cost = (d.copilotUsage?.totalNanoAiu ?? 0) / 1e9;
      if (touching && !touching.foreign) {
        touching.usage = { model: d.model, read: d.cacheReadTokens ?? 0, write: d.cacheWriteTokens ?? 0, cost, at, expires: Date.parse(d.cacheExpiresAt ?? "") };
        return;
      }
      if (pendingReturn) settle(pendingReturn, d, at);
      pendingReturn = null;
      const ttl = d.isByok ? null : ttlOf(d, at);
      const price = priceOf(d.copilotUsage?.tokenDetails);
      last = ttl && price
        ? { model: d.model, prefix: (d.inputTokens ?? 0) + (d.outputTokens ?? 0), tail: d.outputTokens ?? 0, price, ttl, expires: Date.parse(d.cacheExpiresAt) }
        : null;
      if (!last) status = "not warming: cache lifetime or price unknown for this model";
    } else if (e.type === "session.idle") {
      if (touching || !last) return;
      // autopilot は自分で続きを始める。plan などは保温の一言が筋書きに触れうるので、対話だけを対象にする
      if (d.mode && d.mode !== "interactive") return stop(`not warming: ${d.mode} mode`);
      wait = { since: at, k: 1, spent: 0, touched: 0, until: last.expires };
      if (enabled()) arm();
      else status = "off";
    } else if (/^session\.(model_change|compaction_complete|shutdown)$/.test(e.type) && !touching) {
      // 先頭が変わると今のキャッシュは使えない。温め直しはしない
      last = null;
      wait = null;
      stop(`not warming: ${e.type.slice(8)}`);
    }
  }

  // 実際に期限を越えて戻り、かつ実際に読めた時だけ、節約として数える
  function settle(w, d, at) {
    const b = w.before;
    const read = d.cacheReadTokens ?? 0;
    const cold = w.gap > b.ttl;
    const saved = cold && d.model === b.model ? (Math.max(0, read - options.sharedTokens) * (b.price.write - b.price.read)) / 1e6 : 0;
    ledger.add({ ev: "return", t: at / 1000, session: session.sessionId, model: d.model, gap: Math.round(w.gap), read, touches: w.touched, spent: w.spent, saved });
  }

  return {
    onEvent,
    stop,
    refresh() {
      if (!enabled()) return stop("off");
      if (status === "off") status = "waiting for a turn";
      if (wait && last && !timer && !touching && last.expires > now()) arm();
    },
    status: () => ({ status, next: timer ? last.expires - options.marginSec * 1000 : null, userTurns, last, step: last ? stepOf(last.ttl, options) : null, touched: wait?.touched ?? 0 }),
  };
}
