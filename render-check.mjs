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
  // 动画路径里会用 offsetWidth 逼一次重排，桩上给个非零读数免得算出 NaN
  offsetWidth: 120,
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
  // 同步回调：让 rAF/降级路径里的「滑到新宽度」在这轮卡就落地，断言才看得到目标值
  setTimeout: (fn) => {
    if (typeof fn === "function") fn();
    return 0;
  },
  requestAnimationFrame: (fn) => {
    if (typeof fn === "function") fn();
    return 0;
  },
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

// 找到进度条填充块：用来断言「归零时宽度真的是 0%」，而不是 0.6% 的一小截
const findFill = (node) => {
  if (!node || typeof node !== "object") return null;
  if (node.className && String(node.className).includes("wbw-fill")) return node;
  for (const c of node.children || []) {
    const hit = findFill(c);
    if (hit) return hit;
  }
  return null;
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
    if (a.window.ended) {
      // 已重置的窗口：标签换成「上次…」与「等待首次使用」
      check(
        `  ${a.name}：已重置的文案`,
        text.includes("上次开始") && text.includes("上次重置") && text.includes("等待首次使用") && text.includes("已重置"),
      );
      const fill = findFill(node);
      // 进度条画的是「当前视角」：已用视角必须归零，剩余视角必须满（额度全在）
      const want = mode === "left" ? "100%" : "0%";
      // 数字带一位小数（pct.toFixed(1)），断言要按实际文案来
      const wantText = mode === "left" ? "100.0%" : "0.0%";
      check(
        `  ${a.name}：已重置进度条=${want}`,
        !!fill && fill.style.width === want,
        `width=${fill?.style?.width}`,
      );
      check(`  ${a.name}：已重置百分比=${wantText}`, text.includes(wantText), `text=${text.slice(0, 120)}`);
      continue;
    }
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

// ---- 30 秒增量的动画 ----
// 同一份快照连画两遍不该冒出增量；把累计用量抬高再画，必须出现：
//   1) 一段半透明的增量条（.wbw-fill-delta）
//   2) 百分比后面的 +x.x%
// 另外窗口翻篇、切换视角时都不能误判成「增量」。
const clone = (o) => JSON.parse(JSON.stringify(o));
const findClass = (node, sub, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (node.className && String(node.className).includes(sub)) out.push(node);
  for (const c of node.children || []) findClass(c, sub, out);
  return out;
};
console.log("\n=== 30 秒增量动画 ===");
R.mode = "used";
{
  const base = data.accounts.find((a) => a.window && !a.window.refused && !a.window.ended);
  check("有可用于增量测试的账号", !!base, String(data.accounts.map((a) => a.name)));
  if (base) {
    // 第一遍：建立基线（同一份数据第二次画也不该有增量）
    R.card(clone(base));
    const again = R.card(clone(base));
    check("同一快照重画：无增量条", findClass(again, "wbw-fill-delta").length === 0);
    check("同一快照重画：无 +x% 文案", !flat(again).includes("+"));
    check("同一快照重画：主条宽度不变", findFill(again).style.width === findFill(R.card(clone(base))).style.width);

    // 用量涨了 2%：必须有增量段
    const grown = clone(base);
    grown.window.used = Math.min(grown.window.cap, grown.window.used + grown.window.cap * 0.02);
    grown.window.pct = (grown.window.used / grown.window.cap) * 100;
    grown.window.left = grown.window.cap - grown.window.used;
    const node = R.card(grown);
    const segs = findClass(node, "wbw-fill-delta");
    check("用量上涨：出现增量条", segs.length === 1, `seg=${segs.length}`);
    check("用量上涨：增量 +2.0%", flat(node).includes("+2.0%"), flat(node).slice(0, 140));
    if (segs.length) {
      const segW = parseFloat(segs[0].style.width);
      check("增量条宽度约 2%", Math.abs(segW - 2) < 0.15, `w=${segs[0].style.width}`);
      check("增量条从旧位置开始", !!segs[0].style.left, `left=${segs[0].style.left}`);
    }
    // 增量条不能替代主条：主条依然按新位置画
    check("主进度条画到新位置", Math.abs(parseFloat(findFill(node).style.width) - grown.window.pct) < 0.2, findFill(node).style.width);

    // 用量不变但窗口翻篇：不是增量（另一套刻度）
    const flipped = clone(base);
    flipped.window.start = base.window.start + 24 * 3600e3;
    flipped.window.end = base.window.end + 24 * 3600e3;
    R.card(clone(base));
    const fnode = R.card(flipped);
    check("窗口翻篇：不误报增量", findClass(fnode, "wbw-fill-delta").length === 0);

    // 切换视角：同样的数字，不能当作增量
    R.card(clone(base));
    R.mode = "left";
    const lnode = R.card(clone(base));
    check("切换已用/剩余：不误报增量", findClass(lnode, "wbw-fill-delta").length === 0);
    R.mode = "used";

    // 已重置（ended）：从有用量变成「已重置」，不能报成一大截增量
    R.card(clone(base));
    const endNode = R.card({
      ...clone(base),
      window: {
        ...base.window,
        used: 0,
        left: base.window.cap,
        pct: 0,
        ended: true,
        credits: null,
      },
    });
    check("窗口转到已重置：不误报增量", findClass(endNode, "wbw-fill-delta").length === 0, flat(endNode).slice(0, 120));
    check("已重置：百分比归零", flat(endNode).includes("0.0%"));
  }
}

console.log(`\n结果：${ok} 通过，${bad} 失败`);
process.exitCode = bad ? 1 : 0;
