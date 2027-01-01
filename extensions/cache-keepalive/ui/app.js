const $ = (id) => document.getElementById(id);
const main = document.querySelector("main");
const modes = $("modes");
const extend = $("extend");
let saving = false;
let saveError = "";

// 同じ文は書き直さない(読み上げが繰り返されるため)
const put = (id, text) => {
  if ($(id).textContent !== text) $(id).textContent = text;
};
const message = (text, error = false) => {
  $("message").toggleAttribute("data-error", error);
  put("message", text);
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
  for (const radio of modes.querySelectorAll("input")) radio.checked = radio.value === s.mode;
  modes.disabled = s.locked;
  const focused = document.activeElement;
  for (const b of extend.querySelectorAll("button")) {
    b.hidden = (b.dataset.minutes === "0") !== s.extending;
    b.disabled = s.extendLocked;
  }
  if (extend.contains(focused) && focused.hidden) extend.querySelector("button:not([hidden])").focus(); // 押したボタンが入れ替わったら、代わりへ移す
  message(s.locked ? "環境変数 COPILOT_CACHE_KEEPALIVE で固定されています" : saveError, !s.locked && saveError !== "");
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
    modes.disabled = true;
    for (const b of extend.querySelectorAll("button")) b.disabled = true;
    message("接続が切れました。画面を開き直してください", true);
    main.hidden = false;
  }
}

async function post(path, body, failed) {
  saving = true;
  saveError = "";
  try {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error();
    render(await r.json());
    saving = false;
  } catch {
    saving = false;
    saveError = failed;
    await load();
  }
}
modes.addEventListener("change", (e) => post("mode", { mode: e.target.value }, "保存できませんでした。もう一度選んでください"));
extend.addEventListener("click", (e) => {
  if (e.detail > 1) return; // ダブルクリックの 2 回目は、入れ替わった「取りやめる」に当たる
  const { minutes } = e.target.dataset;
  if (minutes) post("extend", { minutes: Number(minutes) }, "変えられませんでした。もう一度押してください");
});

load();
setInterval(() => document.hidden || load(), 5000);
document.addEventListener("visibilitychange", () => document.hidden || load());
