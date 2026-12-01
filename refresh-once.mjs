// refresh-once.mjs —— 手动刷一次额度窗口（命令行版，页面按钮走的是同一条路）。
//
//   node refresh-once.mjs <账号名>            # 刷一个账号
//   node refresh-once.mjs --all               # 刷所有登录表里的账号
//   node refresh-once.mjs --dry-run <账号名>  # 只显示会发什么，不发请求
//
// 必须在 magpie 的配置目录里跑（与 smoke.mjs 同一条约定），或设 MAGPIE_CONFIG_DIR：
//   MAGPIE_CONFIG_DIR=E:/data node refresh-once.mjs "浮槎.Z"
//
// 发的是 max_tokens=1 的最小请求，经本机 gateway，约消耗 1 个 token。
import { refreshAccount, refreshMany, gatewayUrl } from "./refresh.mjs";
import { snapshot } from "./snapshot.mjs";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const rest = args.filter((a) => a !== "--dry-run");
const all = rest.includes("--all");
const one = rest.find((a) => !a.startsWith("--"));

if (!all && !one) {
  console.error("用法：node refresh-once.mjs <账号名> | --all    [--dry-run]");
  process.exit(2);
}

const fmt = (ms) => (ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—");

if (dry) {
  const snap = snapshot();
  const targets = all
    ? snap.accounts.filter((a) => a.known)
    : snap.accounts.filter((a) => a.name === one);
  if (!targets.length) {
    console.error(all ? "登录表里没有账号。" : `找不到账号「${one}」。可选：${snap.accounts.map((a) => a.name).join("、")}`);
    process.exit(1);
  }
  console.log(`gateway：${gatewayUrl()}（不会真的发请求）`);
  for (const a of targets) {
    const w = a.window;
    const state = !w ? "无窗口" : w.refused ? "已限流" : w.ended ? "已重置" : `${w.pct.toFixed(1)}% 已用`;
    console.log(`  ${a.name}：${state}，重置 ${fmt(w && w.end)}`);
  }
  process.exit(0);
}

const results = all
  ? await refreshMany(snapshot().accounts.filter((a) => a.known).map((a) => a.name))
  : [await refreshAccount(one)];

for (const r of results) {
  if (r.ok) {
    console.log(`✓ ${r.name}：可用（${r.tokens} token，${r.ms} ms）`);
  } else if (r.kind === "refused") {
    console.log(`· ${r.name}：仍被限流${r.resetAt ? `，官方 ${fmt(r.resetAt)} 重置` : ""}`);
  } else {
    console.log(`✗ ${r.name}：${r.error}`);
  }
}
const bad = results.filter((r) => !r.ok && r.kind !== "refused").length;
process.exit(bad ? 1 : 0);
