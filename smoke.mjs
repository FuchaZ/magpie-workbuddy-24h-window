// smoke.mjs —— 端到端自检：快照结构 + data.js 的生成与解析
//
// 必须在 magpie 的配置目录里跑（插件宿主就是以它为 cwd 的）：
//   cd <magpie 配置目录> && node <插件目录>/smoke.mjs
import { readFileSync, existsSync } from "node:fs";
import { snapshot } from "./snapshot.mjs";
import { publish, DATA_FILE } from "./publish.mjs";

let ok = 0;
let bad = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    ok++;
    console.log(`  ✓ ${name}`);
  } else {
    bad++;
    console.log(`  ✗ ${name} ${detail}`);
  }
};

console.log("1) snapshot() 结构");
const s = snapshot();
check("有 accounts 数组", Array.isArray(s.accounts));
check("账号数 > 0", s.accounts.length > 0, `got ${s.accounts.length}`);
check("cap 是 2e8", s.cap === 2e8, String(s.cap));
check("读到账本", !!s.ledgerFile, String(s.ledgerFile));
check("读到登录表", !!s.accountsFile, String(s.accountsFile));

for (const a of s.accounts) {
  const w = a.window;
  const okShape =
    w === null ||
    (typeof w.start === "number" &&
      typeof w.end === "number" &&
      w.end - w.start === 24 * 3600 * 1000 &&
      w.used >= 0 &&
      w.used <= 2e8 &&
      w.pct >= 0 &&
      w.pct <= 100 &&
      Math.abs(w.left - (2e8 - w.used)) < 1);
  check(`账号 ${a.name} 窗口结构`, okShape, JSON.stringify(w));
  if (w) check(`账号 ${a.name} 终点在未来`, w.end > s.now, new Date(w.end).toISOString());
}

console.log("\n2) data.js 生成");
const r = publish();
check("publish 成功", r.ok === true, r.error || "");
check("data.js 存在", existsSync(DATA_FILE), DATA_FILE);
const text = readFileSync(DATA_FILE, "utf8");
const m = /window\.__WB24H__ = (\{.*\});/s.exec(text);
check("是给 window 赋值的脚本", !!m);
if (m) {
  let parsed = null;
  try {
    parsed = JSON.parse(m[1]);
  } catch {}
  check("内容是合法 JSON", !!parsed);
  if (parsed) {
    check("账号数与快照一致", parsed.accounts.length === s.accounts.length, `${parsed.accounts.length} vs ${s.accounts.length}`);
    check("带 now 时间戳", typeof parsed.now === "number");
  }
}

console.log("\n3) 渲染字段齐全");
const first = s.accounts.find((a) => a.window);
check("至少一个账号有窗口", !!first);
if (first) {
  check("有 name", typeof first.name === "string");
  check("window.used 是数字", typeof first.window.used === "number");
  check("window.end 可格式化", Number.isFinite(first.window.end));
}

console.log(`\n结果：${ok} 通过，${bad} 失败`);
process.exitCode = bad ? 1 : 0;
