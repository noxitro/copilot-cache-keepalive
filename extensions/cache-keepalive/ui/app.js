const $ = (id) => document.getElementById(id);
const main = document.querySelector("main");
const mode = $("mode");
const modes = $("modes");
const extend = $("extend");
let saving = false;
let open = false; // メニューを開いているか
let failure = {}; // 失敗の知らせを出す所と文

// 同じ文は書き直さない(読み上げが繰り返されるため)
const put = (id, text) => {
  if ($(id).textContent !== text) $(id).textContent = text;
};
const message = (id, text, error = false) => {
  $(id).toggleAttribute("data-error", error);
  put(id, text);
};
const lock = (locked) => {
  mode.disabled = locked;
  if (locked && open) modes.hidePopover();
};
const show = (value) => {
  for (const item of modes.querySelectorAll("button")) {
    item.setAttribute("aria-checked", item.dataset.mode === value);
    if (item.dataset.mode === value) put("mode-now", item.dataset.name);
  }
};
const number = new Intl.NumberFormat("ja-JP", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const credits = (net) => {
  const n = number.format(Math.abs(net));
  return n === "0.0" ? "増減なし" : `${n} クレジット${net > 0 ? "節約" : "増加"}`;
};

const result = (x) => `${credits(x.net)}(${x.touches.toLocaleString("ja-JP")} 回)`;

function render(s) {
  put("title", s.title);
  put("reason", s.reason);
  put("caution", s.caution ?? "");
  show(s.mode);
  lock(s.locked);
  const focused = document.activeElement;
  for (const b of extend.querySelectorAll("button")) {
    b.hidden = (b.dataset.minutes === "0") !== s.extending;
    b.disabled = s.extendLocked;
  }
  if (extend.contains(focused) && focused.hidden) extend.querySelector("button:not([hidden])").focus(); // 押したボタンが入れ替わったら、代わりへ移す
  const failed = (id) => (failure.id === id ? failure.text : "");
  message("message", s.locked ? "環境変数 COPILOT_CACHE_KEEPALIVE で固定されています" : failed("message"), !s.locked && failed("message") !== "");
  message("extend-message", failed("extend-message"), true);
  put("estimate", s.estimate ? `${credits(s.estimate.net)}(${number.format(Math.abs(s.estimate.percent))}%)` : "記録なし");
  $("extended-row").hidden = !s.extended;
  if (s.extended) put("extended", result(s.extended));
  put("actual", s.actual.touches ? result(s.actual) : "まだありません");
  main.hidden = false;
}

async function load() {
  if (saving) return;
  try {
    const r = await fetch("state");
    if (!r.ok) throw new Error();
    const s = await r.json();
    if (!saving) render(s);
  } catch {
    lock(true);
    for (const b of extend.querySelectorAll("button")) b.disabled = true;
    message("extend-message", "");
    message("message", "接続が切れました。画面を開き直してください", true);
    main.hidden = false;
  }
}

async function post(path, body, id, text) {
  saving = true;
  failure = {};
  try {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error();
    render(await r.json());
    saving = false;
  } catch {
    saving = false;
    failure = { id, text };
    await load();
  }
}
// 選択肢のメニュー。開くとボタンのすぐ下(下が狭ければ上)に出し、今の設定から矢印キーで選べる
modes.addEventListener("beforetoggle", (e) => {
  if (e.newState !== "open") return;
  const at = mode.getBoundingClientRect();
  const under = innerHeight - at.bottom;
  const up = under < 200 && at.top > under;
  modes.style.inset = `${up ? "auto" : `${at.bottom + 4}px`} ${document.documentElement.clientWidth - at.right}px ${up ? `${innerHeight - at.top + 4}px` : "auto"} auto`;
  modes.style.maxHeight = `${(up ? at.top : under) - 12}px`;
});
modes.addEventListener("toggle", (e) => {
  open = e.newState === "open";
  if (open) modes.querySelector("[aria-checked=true]").focus({ preventScroll: true });
});
modes.addEventListener("keydown", (e) => {
  const items = [...modes.querySelectorAll("button")];
  const at = items.indexOf(document.activeElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
  if (e.key === "Tab") modes.hidePopover();
  if (to === undefined) return;
  e.preventDefault();
  items.at(to % items.length).focus();
});
modes.addEventListener("click", (e) => {
  const item = e.target.closest("button");
  if (!item) return;
  modes.hidePopover();
  if (item.getAttribute("aria-checked") === "true") return;
  show(item.dataset.mode); // 返事を待つ間に選び直しても、取り違えない
  post("mode", { mode: item.dataset.mode }, "message", "保存できませんでした。もう一度選んでください");
});
mode.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  modes.showPopover({ source: mode });
});
for (const type of ["scroll", "resize"]) addEventListener(type, () => open && modes.hidePopover()); // ボタンから離れた所に残さない
extend.addEventListener("click", (e) => {
  if (e.detail > 1) return; // ダブルクリックの 2 回目は、入れ替わった「取りやめる」に当たる
  const { minutes } = e.target.dataset;
  if (minutes) post("extend", { minutes: Number(minutes) }, "extend-message", "変えられませんでした。もう一度押してください");
});

load();
setInterval(() => document.hidden || load(), 5000);
document.addEventListener("visibilitychange", () => document.hidden || load());
