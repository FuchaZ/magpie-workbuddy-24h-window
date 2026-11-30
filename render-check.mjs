// render-check.mjs —— 用最小 DOM 桩原样执行 page/app.js，再用真实 data.js
// 渲染每张卡片，检查：字段齐全、没有省略号、两种模式都对。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));

const makeEl = (tag) => ({
  tagName: tag,
  className: "",
  textContent: "",
  children: [],
  style: {},
  id: "",
  title: "",
  append(...c) {
    this.children.push(...c);
  },
  remove() {},
  addEventListener() {},
  setAttribute() {},
});

const nodes = {};
const store = {};
const document = {
  createElement: makeEl,
  getElementById: (id) => (nodes[id] ||= makeEl("div")),
  head: makeEl("head"),
  addEventListener() {},
};
const window = { addEventListener() {}, location: { href: "http://test/" } };
window.window = window;

const sandbox = {
  document,
  window,
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      store[k] = String(v);
    },
  },
  fetch: () => Promise.reject(new Error("页面不该发网络请求")),
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  addEventListener: () => {},
  console,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

vm.runInContext(readFileSync(join(HERE, "page", "app.js"), "utf8"), sandbox, { filename: "app.js" });

const R = window.__WB24H_RENDER__;
if (!R) {
  console.error("✗ app.js 没有暴露 window.__WB24H_RENDER__");
  process.exit(1);
}

const dataText = readFileSync(join(HERE, "page", "data.js"), "utf8");
const data = JSON.parse(/window\.__WB24H__ = (\{.*\});/s.exec(dataText)[1]);

const flat = (n) => {
  if (!n) return "";
  if (typeof n === "string") return n;
  return [n.textContent, ...(n.children || []).map(flat)].filter(Boolean).join(" ");
};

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

const values = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (node.className && String(node.className).includes("wbw-v")) out.push(node.textContent);
  for (const c of node.children || []) values(c, out);
  return out;
};

for (const mode of ["used", "left"]) {
  R.mode = mode;
  console.log(`\n=== 模式：${mode === "used" ? "已用" : "剩余"} ===`);
  for (const a of data.accounts) {
    const node = R.card(a);
    const text = flat(node);
    if (!a.window) {
      check(`${a.name}（无窗口）`, text.includes(a.name) && text.includes("无进行中窗口"));
      continue;
    }
    const vs = values(node);
    const hasTrunc = text.includes("…") || vs.some((v) => String(v).includes("…"));
    check(`${a.name}：${vs.length} 个数值格，无省略号`, vs.length === 6 && !hasTrunc, `values=${JSON.stringify(vs)}`);
    check(`  ${a.name}：有积分与距离重置`, text.includes("已用积分") && text.includes("距离重置") && text.includes("下次重置"));
  }
}

// 打码：开启后账号名应当全部被 • 代替，且不再包含原名
R.mode = "used";
R.masked = true;
console.log("\n=== 打码：开启 ===");
for (const a of data.accounts) {
  const node = R.card(a);
  const text = flat(node);
  const hidden = !text.includes(a.name) && text.includes(R.dots(a.name));
  check(`${a.name} 已打码`, hidden, `text=${text.slice(0, 60)}`);
  const vs = values(node);
  check(`  ${a.name} 数字仍可见`, vs.length === 6 && vs.some((v) => /\d/.test(String(v))));
}
R.masked = false;
console.log("\n=== 打码：关闭 ===");
for (const a of data.accounts) {
  check(`${a.name} 显示原名`, flat(R.card(a)).includes(a.name));
}

console.log(`\n结果：${ok} 通过，${bad} 失败`);
process.exitCode = bad ? 1 : 0;
