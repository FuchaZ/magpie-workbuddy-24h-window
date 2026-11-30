// verify.mjs —— 用你本机的 usage.jsonl 核对窗口推算，输出一张表。
//
// 用法（在 magpie 的配置目录里跑，插件宿主就是以它为 cwd 的）：
//   node verify.mjs                     # 读 ./usage.jsonl
//   node verify.mjs /path/to/usage.jsonl
//   LEDGER=/path/to/usage.jsonl node verify.mjs
//
// 也可以在别的目录跑，只要给出路径。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { windowOf, isModel, CAP } from "./window.mjs";

const LEDGER = process.argv[2] || process.env.LEDGER || resolve(process.cwd(), "usage.jsonl");
const now = process.env.NOW ? Date.parse(process.env.NOW) : Date.now();

let text;
try {
  text = readFileSync(LEDGER, "utf8");
} catch (e) {
  console.error(`读不到账本：${LEDGER}`);
  console.error("把它指向 magpie 的 usage.jsonl（可移植模式是 magpie.exe 旁的 data/usage.jsonl）。");
  process.exit(1);
}

const rows = [];
for (const line of text.split("\n")) {
  if (!line || line.indexOf("deepseek-v4.1-flash") < 0) continue;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    continue;
  }
  if (r.provider !== "workbuddy") continue;
  if (!isModel(r.model)) continue;
  const t = Date.parse(r.t);
  if (!Number.isFinite(t) || t < now - 2 * 24 * 3600 * 1000) continue;
  rows.push(r);
}

const byAcct = new Map();
for (const r of rows) {
  const k = r.providerAccount || "(none)";
  if (!byAcct.has(k)) byAcct.set(k, []);
  byAcct.get(k).push(r);
}

const fmt = (ms) => {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

console.log(`账本 ${LEDGER}`);
console.log(`now = ${new Date(now).toLocaleString()}   窗口基数 ${CAP.toLocaleString()}\n`);

const pad = (s, n) => String(s).padEnd(n);
console.log(pad("账号", 16) + pad("窗口开始", 16) + pad("窗口重置", 16) + pad("已用 token", 15) + pad("占比", 8) + pad("已用积分", 11) + "状态");
console.log("-".repeat(96));

for (const [acct, rs] of [...byAcct.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const win = windowOf(rs, now);
  if (!win) {
    console.log(pad(acct, 16) + "（无进行中的窗口）");
    continue;
  }
  let credits = 0;
  let known = false;
  for (const r of rs) {
    if (Number(r.status) !== 200) continue;
    const t = Date.parse(r.t);
    if (!Number.isFinite(t) || t < win.start || t > win.end) continue;
    if (typeof r.credits === "number") {
      credits += r.credits;
      known = true;
    }
  }
  console.log(
    pad(acct, 16) +
      pad(fmt(win.start), 16) +
      pad(fmt(win.end), 16) +
      pad(win.used.toLocaleString(), 15) +
      pad(win.pct.toFixed(1) + "%", 8) +
      pad(known ? credits.toFixed(2) : "—", 11) +
      (win.refused ? "已限流" : "")
  );
}
