import assert from "node:assert/strict";
import { test } from "node:test";
import { dropTouches, priceOf, toEpisodes } from "../extensions/cache-keepalive/history.mjs";

const details = JSON.stringify([
  { batchSize: 1e6, costPerBatch: 200e9, tokenCount: 4, tokenType: "input" },
  { batchSize: 1e6, costPerBatch: 10e9, tokenCount: 0, tokenType: "cache_read" },
  { batchSize: 1e6, costPerBatch: 250e9, tokenCount: 0, tokenType: "cache_write" },
  { batchSize: 1e6, costPerBatch: 1000e9, tokenCount: 0, tokenType: "output" },
]);
const row = (sec, initiator, x = {}) => ({
  session_id: "s", model: "claude-sonnet-5.5", input_tokens: 50_000, output_tokens: 100, cache_read_tokens: 0, duration_ms: 2000,
  initiator, created_at: new Date(1.79e12 + sec * 1000).toISOString(), total_nano_aiu: 1e9, token_details_json: details, ...x,
});

test("単価を読む。書き込みの単価が無ければ入力の単価", () => {
  assert.deepEqual(priceOf(JSON.parse(details)), { read: 10, write: 250, output: 1000 });
  assert.equal(priceOf(JSON.parse(details).filter((d) => d.tokenType !== "cache_write")).write, 200);
  assert.equal(priceOf(null), null);
});

test("ターンの途中の空白は待機に数えない", () => {
  const { episodes } = toEpisodes([row(0, "user"), row(900, "agent"), row(1400, "user")]);
  assert.deepEqual(episodes.map((e) => [e.gap, e.userTurns]), [[498, 1], [null, 2]]);
});

test("まだ待機中かもしれない会話は「戻らなかった」に数えない", () => {
  const rows = [row(0, "user"), row(900, "user")];
  const end = Date.parse(rows[1].created_at) / 1000;
  assert.deepEqual(toEpisodes(rows, end + 60).episodes.map((e) => e.gap), [898]);
  assert.deepEqual(toEpisodes(rows, end + 86400).episodes.map((e) => e.gap), [898, null]);
});

test("寿命の分からないモデルは外す", () => {
  assert.equal(toEpisodes([row(0, "user", { model: "gemini-4-carbon" })]).episodes.length, 0);
});

test("保温の呼び出しを除くと、待機は元の長さに戻る", () => {
  const rows = [row(0, "user"), row(270, "user"), row(540, "user"), row(700, "user", { cache_read_tokens: 49_000 })];
  const t = Date.parse(rows[0].created_at) / 1000;
  const { episodes } = toEpisodes(dropTouches(rows, [{ session: "s", t: t + 270 }, { session: "s", t: t + 540 }]));
  assert.equal(episodes[0].gap, 698);
  assert.equal(episodes[0].lost, undefined);
  assert.equal(episodes.length, 2);
});
