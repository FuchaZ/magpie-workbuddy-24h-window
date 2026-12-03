// render-check.mjs —— 用最小 DOM 桩原样执行 page/app.js，再渲染每张卡片，
// 检查：字段齐全、没有省略号、两种模式都对。
//
// 数据来源默认是**内置 fixture**，不读 page/data.js。
//
// 为什么改：page/data.js 是宿主生成的运行时产物（已在 .gitignore 里），
// 全新 clone 里根本没有这个文件；而留在工作区的那份是某次运行时留下的
// 快照，`now` 停在当时。用真实时钟去渲染一份几天前的快照，所有窗口的
// end 都已过去，卡片全被判成「已重置」，增量动画那几条断言必然失败 ——
// 失败的原因不在 app.js，而在「拿过期数据当输入」。
//
// 所以这里：
//   1. 自己造一份结构完整的 fixture（用 windowOf 真算，口径与生产一致）；
//   2. 把沙箱里的 Date.now 冻结到 fixture 的 now，让渲染结果只取决于输入；
//   3. 想拿真实快照回归时加 --live，会读 data.js 并把时钟冻结到它的 now。
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { windowOf, CAP, SPAN } from "./window.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LIVE = process.argv.includes("--live");

// ---- fixture -------------------------------------------------------------
// 覆盖四种形态，页面里每一条分支都要有账号走到：
//   正常进行中 / 已限流（refused）/ 已重置（ended）/ 完全没有窗口
const H = 3600e3;
const zoned = (ms) => {
  const d = new Date(ms + 8 * H);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
};
const iso = (ms) => new Date(ms).toISOString();
const ok200 = (t, tok, credits) => ({
  t: iso(t),
  status: 200,
  in: tok,
  cache_read: 0,
  out: 0,
  credits,
});

function fixture() {
  const now = Date.parse("2026-12-01T20:00:00+08:00");
  const defs = [
    // 正常进行中，用掉约 45%
    { name: "浮槎.Z", known: true, order: 1, first: false, rows: [ok200(now - 6 * H, 9e7, 183.4)] },
    // 已限流：429 点名的 reset 还在 2 小时后
    {
      name: "166****2114",
      known: true,
      order: 2,
      first: false,
      rows: [
        ok200(now - 10 * H, 4e7, 80.2),
        { t: iso(now - 1 * H), status: 429, err: `将在 ${zoned(now + 2 * H)} UTC+8 重置` },
      ],
    },
    // 已重置：429 的 reset 已经过去，之后没有新请求
    {
      name: "@",
      known: true,
      order: 3,
      first: true,
      rows: [
        ok200(now - 20 * H, 6e7, 120),
        { t: iso(now - 18 * H), status: 429, err: `将在 ${zoned(now - 16 * H)} UTC+8 重置` },
      ],
    },
    // 登录表里有、但 24h 内没有成功调用
    { name: "@@@@", known: true, order: 4, first: false, rows: [] },
    // 用量很小：增量动画那条断言要一个「能涨 2% 也不会顶到 100%」的账号
    { name: "177****9414", known: true, order: 5, first: false, rows: [ok200(now - 2 * H, 2e6, 4.1)] },
  ];

  const accounts = defs.map((d) => {
    const w = windowOf(d.rows, now);
    const credits = w && !w.ended
      ? d.rows.filter((r) => Number(r.status) === 200 && Date.parse(r.t) >= w.start && Date.parse(r.t) < w.end)
          .reduce((s, r) => s + (typeof r.credits === "number" ? r.credits : 0), 0)
      : null;
    return {
      name: d.name,
      key: d.known ? "workbuddy" : "",
      known: d.known,
      order: d.order,
      first: d.first,
      window: w
        ? {
            start: w.start,
            end: w.end,
            used: w.used,
            cap: w.cap,
            pct: w.pct,
            left: w.left,
            refused: w.refused,
            ended: !!w.ended,
            credits: credits == null ? null : Number(credits.toFixed(2)),
          }
        : null,
      calls: w && !w.ended
        ? d.rows.filter((r) => Number(r.status) === 200 && Date.parse(r.t) >= w.start && Date.parse(r.t) < w.end).length
        : 0,
    };
  });

  return {
    now,
    cap: CAP,
    span: SPAN,
    accountsFile: "(fixture)/plugin-auth.json",
    ledgerFile: "(fixture)/usage.jsonl",
    accounts,
    refresh: {
      gateway: "http://127.0.0.1:3425",
      running: false,
      last: { id: "", target: "", at: 0, startedAt: 0, finishedAt: 0, results: [] },
      interrupted: null,
    },
  };
}

// ---- 取数据 --------------------------------------------------------------
let data;
const dataFile = join(HERE, "page", "data.js");
if (LIVE) {
  if (!existsSync(dataFile)) {
    console.error("✗ --live 需要 page/data.js，但文件不存在。先让宿主跑一次 publish()。");
    process.exit(1);
  }
  const text = readFileSync(dataFile, "utf8");
  const m = /window\.__WB24H__ = (\{.*\});/s.exec(text);
  if (!m) {
    console.error("✗ page/data.js 里没有 window.__WB24H__ = {...};");
    process.exit(1);
  }
  data = JSON.parse(m[1]);
} else {
  data = fixture();
}
// 渲染结果只应取决于输入，而不是「今天几号」：把时钟冻结到快照的时刻。
// clockSkew 是给健壮性测试用的拨杆（推进「现在」去验证超时兜底），默认 0。
let clockSkew = 0;
const FROZEN = Number(data.now) || Date.now();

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
// 计时器表：页面的「每 30 秒刷新」在可见/隐藏之间的开合都记在这
const intervals = new Map();
let intervalSeq = 0;
// 事件的监听表：可见性那条逻辑要靠它，自检里能手动触发
const docHandlers = {};
const document = {
  createElement: makeEl,
  getElementById: (id) => (nodes[id] ||= makeEl("div")),
  head: makeEl("head"),
  visibilityState: "visible",
  addEventListener(type, fn) {
    (docHandlers[type] ||= []).push(fn);
  },
  removeEventListener() {},
};
const window = { addEventListener() {}, location: { href: "http://test/" } };
window.window = window;

const sandbox = {
  document,
  window,
  // 冻结时钟：渲染只应取决于输入数据，而不是「今天几号」。
  // 不冻结的话，一份几天前的快照会让所有窗口的 end 都变成过去时，
  // 卡片全被判成「已重置」，增量断言随之失败 —— 那是测输入，不是测代码。
  Date: class extends Date {
    static now() {
      return FROZEN + clockSkew;
    }
  },
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      store[k] = String(v);
    },
  },
  fetch: () => Promise.reject(new Error("页面不该发网络请求")),
  // 记录计时器的建立与清除：可见性那条逻辑（隐藏停表、回来重开）要靠它断言
  setInterval: (fn, ms) => {
    const id = ++intervalSeq;
    intervals.set(id, { fn, ms });
    return id;
  },
  clearInterval: (id) => {
    intervals.delete(id);
  },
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
    // 一键刷新按钮：只给登录表里认得的账号（野名字没有可发的 token）
    check(
      `  ${a.name}：刷新按钮${a.known ? "有" : "无"}`,
      text.includes("刷新额度") === !!a.known,
      `known=${a.known}`,
    );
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
  // 没有窗口的账号本来就没有数值格（页面上只有一句「无进行中窗口」），
  // 不该拿「6 格且含数字」去要求它。
  if (a.window) {
    check(`  ${a.name} 数字仍可见`, vs.length === 6 && vs.some((v) => /\d/.test(String(v))));
  }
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

// ---- 可见性：只在看着这一页时才每 30 秒刷新 ----
// 离开就停表（后台不空转），回来先立刻刷一次再重新计时。
console.log("\n=== 可见性 ===");
{
  const before = intervals.size;
  R.pageVisible = false;
  R.onHidden();
  check("隐藏后停表", intervals.size === 0, `仍有 ${intervals.size} 个计时器`);

  R.pageVisible = true;
  R.onShown();
  check("回来后重新计时", intervals.size === 1, `计时器数 ${intervals.size}`);
  const t = [...intervals.values()][0];
  check("刷新间隔是 30 秒", t && t.ms === 30000, String(t && t.ms));

  // 再隐藏一次：应当再次停表，而不是越积越多
  R.onHidden();
  check("再次隐藏仍然停表", intervals.size === 0, `计时器数 ${intervals.size}`);
  R.onShown();
  check("再次回来只有一个计时器", intervals.size === 1, `计时器数 ${intervals.size}`);
  check("未知状态前后计时器没有泄漏", intervals.size <= before + 1, `${before} -> ${intervals.size}`);
}

// ---- 健壮性：两处「会永久卡死」的自愈 ----
// 这两条都不是渲染正确性，而是「页面会不会静默失效」：
//   1) data.js 的 <script> 既不 onload 也不 onerror（CSP 拦截、页面被销毁、
//      宿主突然退出）时，loadingScript 不能永远停在 true —— 否则此后 30 秒
//      轮询、切回页面、两个刷新按钮全都插不进 script，页面再无反应。
//   2) 宿主一直没回音时，忙态不能永远留在按钮上 —— 否则「刷新窗口」永久
//      disabled，用户只能重开页面。
console.log("\n=== 健壮性：卡死自愈 ===");
{
  const heads = () => document.head.children.filter((s) => s && s.tagName === "script" && s.src);

  // 1) loadingScript 自愈
  // 注意：前面的可见性测试已经触发过 load，而沙箱里的 <script> 不会真的
  // 加载，所以 onload/onerror 都没发生 —— loadingScript 此刻仍是 true。
  // 正因如此才要先把它推过 8 秒保护窗，才能干净地测「放行」。
  clockSkew += 20000; // 远超 8 秒：让上一次悬着的 load 过期
  R.onShown();
  const n1 = heads().length;

  clockSkew += 2000; // 距上次 2 秒：超过去抖的 1.5 秒，但仍在 8 秒保护窗内
  R.onShown();
  check("上一条 script 悬着时，重复 load 被拦下", heads().length === n1, `count=${heads().length}`);

  clockSkew += 10000; // 距首次 load 已 12 秒 > 8 秒
  R.onShown();
  check("超过 8 秒自动放行（不再永久卡死）", heads().length === n1 + 1, `count=${heads().length}`);

  // 2) 忙态兜底释放
  const sent = [];
  sandbox.magpie = { options: { get: async () => ({}), set: async (o) => sent.push(o) } };
  R.clearBusy();
  R.render(data);
  await R.requestRefresh("*");
  check("提交刷新后进入忙态", R.busy.includes("*"), JSON.stringify(R.busy));

  const qp = [...intervals.entries()].find(([, v]) => v.ms === 5000);
  check("启动了点完后的短轮询", !!qp, `intervals=${intervals.size}`);
  if (qp) {
    const [qpId, entry] = qp;
    // 宿主完全没回音：把时钟一路推过 BUSY_MAX_MS（3 分钟）
    for (let i = 0; i < 45 && intervals.has(qpId); i++) {
      clockSkew += 5000;
      entry.fn();
    }
    check("超过 3 分钟后台自动释放忙态", !R.busy.includes("*"), JSON.stringify(R.busy));
    const btn = document.getElementById("refreshAll");
    check("「刷新窗口」按钮恢复可点", btn.disabled === false, `disabled=${btn.disabled}`);
  }
  delete sandbox.magpie;
}

console.log(`\n结果：${ok} 通过，${bad} 失败`);
process.exitCode = bad ? 1 : 0;
