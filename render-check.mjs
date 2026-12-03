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
// seriesOf 在 snapshot.mjs 里（它依赖账本行的字段口径）。snapshot.mjs 的
// 顶层只有 import 与纯函数定义，不会触发任何 IO，可以安全引入。
import { seriesOf } from "./snapshot.mjs";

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
    // 正常进行中，用掉约 45%。
    // 给足几条请求：折线图至少要两个采样点才成线，真实账本里每个账号
    // 也是几百条请求，一条请求的 fixture 覆盖不到绘图路径。
    {
      name: "浮槎.Z",
      known: true,
      order: 1,
      first: false,
      rows: [
        ok200(now - 6 * H, 3e7, 60.2),
        ok200(now - 4 * H, 2e7, 41.1),
        ok200(now - 2 * H, 4e7, 82.1),
      ],
    },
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
      // 走势序列用生产同一个函数算，fixture 才不会与线上口径分叉
      series: seriesOf(d.rows, w, now),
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

const makeEl = (tag) => {
  const node = {
    tagName: String(tag).toUpperCase(),
    className: "",
    textContent: "",
    children: [],
    style: {},
    id: "",
    title: "",
    attrs: {},
    // 记下 addEventListener 的回调：点击展开/收起要有办法在自检里触发
    listeners: {},
    // 动画路径里会用 offsetWidth / offsetHeight 逼一次重排，
    // 开合动画还会读 scrollHeight 量内容高度 —— 桩上给非零读数，
    // 否则 max-height 会被设成 "0px" 或 NaN。
    offsetWidth: 120,
    offsetHeight: 120,
    scrollHeight: 120,
    append(...c) {
      this.children.push(...c);
    },
    remove() {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      // SVG 用 setAttribute("class", …) 而不是 className：
      // 桩上把两者对齐，findClass 这类按 className 找节点的断言才看得见。
      if (k === "class") this.className = String(v);
    },
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    },
    click() {
      for (const fn of this.listeners.click || []) fn({ target: this });
    },
  };
  // 页面用 classList.toggle("collapsed", bool) 控制图表开合，
  // 桩上必须真的把 class 写回 className，否则断言看不出差异。
  node.classList = {
    contains: (c) => String(node.className).split(/\s+/).includes(c),
    add: (c) => {
      if (!node.classList.contains(c)) node.className = (node.className + " " + c).trim();
    },
    remove: (c) => {
      node.className = String(node.className)
        .split(/\s+/)
        .filter((x) => x && x !== c)
        .join(" ");
    },
    toggle: (c, force) => {
      const on = force === undefined ? !node.classList.contains(c) : !!force;
      if (on) node.classList.add(c);
      else node.classList.remove(c);
      return on;
    },
  };
  return node;
};

const nodes = {};
const store = {};
// 计时器表：页面的「每 30 秒刷新」在可见/隐藏之间的开合都记在这
const intervals = new Map();
let intervalSeq = 0;
// 事件的监听表：可见性那条逻辑要靠它，自检里能手动触发
const docHandlers = {};
const document = {
  createElement: makeEl,
  // SVG 走 createElementNS；桩上按小写标签名建，断言只看 attrs 与 class
  createElementNS: (_ns, tag) => makeEl(tag),
  getElementById: (id) => (nodes[id] ||= makeEl("div")),
  head: makeEl("head"),
  visibilityState: "visible",
  addEventListener(type, fn) {
    (docHandlers[type] ||= []).push(fn);
  },
  removeEventListener() {},
};
// window 的事件监听要记下来：页脚折叠等逻辑挂在 load 上，
// 桩若把 addEventListener 做成空函数，那些代码就永远不会执行。
const winHandlers = {};
const window = {
  addEventListener(type, fn) {
    (winHandlers[type] ||= []).push(fn);
  },
  location: { href: "http://test/" },
};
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
    // 一键刷新按钮：只给登录表里认得的账号（野名字没有可发的 token）。
    // 按类名判定而不是按文案 —— 单卡按钮现在与顶部同名（都叫「刷新窗口」），
    // 用文案判会与顶部按钮混淆。
    const countMini = (n) => {
      if (!n || typeof n !== "object") return 0;
      let k = String(n.className || "").split(/\s+/).includes("wbw-btn-mini") ? 1 : 0;
      for (const c of n.children || []) k += countMini(c);
      return k;
    };
    check(
      `  ${a.name}：刷新按钮${a.known ? "有" : "无"}`,
      countMini(node) === (a.known ? 1 : 0),
      `known=${a.known}, count=${countMini(node)}`,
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

// ---- 额度走势折线图 ----
// 图表是纯 DOM/SVG 生成，不依赖外部库；这几条断言覆盖「画得出来」与
// 「点得开、收得回」，以及「只画 deepseek-v4.1-flash」。
console.log("\n=== 额度走势折线图 ===");
{
  R.mode = "used";
  const withSeries = data.accounts.filter((a) => a.window && !a.window.ended && a.series);
  check("fixture 有可画走势的账号", withSeries.length > 0, String(data.accounts.map((a) => a.name)));

  if (withSeries.length) {
    const acc = withSeries[0];
    // 开合是全局偏好：先钉到「收起」，断言才有确定的起点
    R.setChartOpen(false);
    const node = R.card(clone(acc));
    // 默认收起：不生成 SVG，避免每 30 秒白算路径
    check("默认收起：无 SVG", findClass(node, "wbw-chart-svg").length === 0);
    check("默认收起：折叠标记在", findClass(node, "wbw-chart").some((n) => String(n.className).includes("collapsed")));
    check("图表只标注 DeepSeek 模型", flat(node).includes("deepseek-v4.1-flash"));

    // 展开：点一下就要出现 SVG 路径
    const wrap = findClass(node, "wbw-chart")[0];
    const toggle = findClass(node, "wbw-chart-toggle")[0];
    check("有展开按钮", !!toggle && !!toggle.listeners.click?.length);
    if (toggle) {
      toggle.click();
      check("点开后不再折叠", !String(wrap.className).includes("collapsed"));
      check("点开后按钮标记为展开", toggle.getAttribute("aria-expanded") === "true");
      check("点开后出现 SVG", findClass(node, "wbw-chart-svg").length === 1);
    }

    // 收起：再点一下要回到折叠态
    if (toggle) {
      toggle.click();
      check("再点收回折叠", String(wrap.className).includes("collapsed"));
      check("收起时按钮标记为收起", toggle.getAttribute("aria-expanded") === "false");
      // 动画靠 max-height 过渡，不能再用 display: none —— 那会变成瞬移
      const bodies = findClass(node, "wbw-chart-body");
      check("收起时 body 带 collapsed 类", bodies.some((b) => /collapsed/.test(String(b.className))));
      check("收起时写入 max-height: 0", bodies.some((b) => String(b.style.maxHeight) === "0px"));
    }
    // 恢复展开给后面的断言用
    if (toggle) toggle.click();
    check("展开状态会记住", R.isChartOpen(acc.name));

    // 路径必须全是有限数字：NaN/Infinity 会让整条线消失，且很难察觉
    const paths = findClass(node, "wbw-chart-line");
    check("折线路径存在", paths.length === 1);
    if (paths.length) {
      const d = paths[0].getAttribute("d");
      check("路径以 M 开头", /^M\d/.test(String(d)), String(d).slice(0, 40));
      check("路径里没有 NaN/Infinity", !/NaN|Infinity/.test(String(d)), String(d).slice(0, 80));
    }
    // 采样点全部落在 viewBox 内（0..100），越界的点是数据算错了
    const dots = findClass(node, "wbw-chart-line")[0];
    if (dots) {
      const nums = String(dots.getAttribute("d")).match(/-?\d+(?:\.\d+)?/g) || [];
      const bad = nums.filter((v) => !(Number(v) >= 0 && Number(v) <= 100));
      check("所有坐标都在 0..100 内", bad.length === 0, bad.slice(0, 5).join(","));
    }

    // 无障碍标签必须跟视角一致：剩余视角下要报「剩余」的百分比，
    // 不能把已用值直接写进「剩余」（会把意思读反）。
    {
      R.mode = "used";
      const usedNode = R.card(clone(acc));
      const usedSvg = findClass(usedNode, "wbw-chart-svg")[0];
      R.mode = "left";
      const leftNode = R.card(clone(acc));
      const leftSvg = findClass(leftNode, "wbw-chart-svg")[0];
      R.mode = "used";
      if (usedSvg && leftSvg) {
        const u = usedSvg.getAttribute("aria-label") || "";
        const l = leftSvg.getAttribute("aria-label") || "";
        check("已用视角标签写「已用」", u.includes("已用"), u);
        check("剩余视角标签写「剩余」", l.includes("剩余"), l);
        const un = parseFloat((u.match(/(\d+(?:\.\d+)?)%$/) || [])[1]);
        const ln = parseFloat((l.match(/(\d+(?:\.\d+)?)%$/) || [])[1]);
        check("剩余 + 已用 ≈ 100%", Math.abs(un + ln - 100) < 0.15, `已用=${un} 剩余=${ln}`);
      }
    }

    // 已重置的窗口不画走势（否则会和「已用 0」自相矛盾）
    const endedAcc = data.accounts.find((a) => a.window && a.window.ended);
    if (endedAcc) {
      const en = R.card(clone(endedAcc));
      check("已重置：不画折线", findClass(en, "wbw-chart-svg").length === 0);
      check("已重置：给出说明", flat(en).includes("已重置"));
    }

    // 悬停点用 HTML 而不是 SVG：画布被 preserveAspectRatio="none" 横向拉伸，
    // SVG <circle> 会变成扁椭圆。这条断言锁住「不再用 SVG 画点」。
    {
      const svgNode = findClass(node, "wbw-chart-svg")[0];
      const circles = findClass(svgNode, "wbw-chart-hover-dot");
      check("高亮点不是 SVG circle", circles.length === 0, `found=${circles.length}`);
      const dot = findClass(node, "wbw-chart-hover-dot")[0];
      check("高亮点是独立元素", !!dot && String(dot.tagName).toLowerCase() === "div", dot && dot.tagName);
    }

    // 悬停层：命中区、参考线、高亮点都要在，浮层自带时刻与读数
    {
      // 用「类名精确等于」而不是子串：wbw-chart-tip / -time / -row / -key
      // 共享前缀，子串匹配会把它们一起数进来。
      const exact = (n, cls, out = []) => {
        if (!n || typeof n !== "object") return out;
        if (String(n.className || "").split(/\s+/).includes(cls)) out.push(n);
        for (const c of n.children || []) exact(c, cls, out);
        return out;
      };
      const tips = exact(node, "wbw-chart-tip");
      check("悬停：有浮层", tips.length === 1, `tip=${tips.length}`);
      check("悬停：有命中区", findClass(node, "wbw-chart-hit").length === 1);
      check("悬停：有参考线", findClass(node, "wbw-chart-hover-line").length === 1);
      check("悬停：有高亮点", findClass(node, "wbw-chart-hover-dot").length === 1);
      const hit = findClass(node, "wbw-chart-hit")[0];
      check("悬停：命中区绑定了 mousemove", !!hit && !!hit.listeners.mousemove?.length);
      check("悬停：命中区绑定了 mouseleave", !!hit && !!hit.listeners.mouseleave?.length);
      // 浮层里要同时有额度与积分两项（积分是后加的）
      {
        const tip = findClass(node, "wbw-chart-tip")[0];
        const txt = flat(tip);
        check("悬停：浮层含「已用积分」", txt.includes("已用积分"), txt.slice(0, 80));
        check("悬停：浮层含额度项", /额度/.test(txt), txt.slice(0, 80));
      }
    }

    // 各卡独立开合：点开一个，不能把别的也带开
    {
      R.setChartOpen(false);
      const a1 = withSeries[0];
      const a2 = withSeries[1] || withSeries[0];
      const n1 = R.card(clone(a1));
      if (a2 !== a1) {
        const n2 = R.card(clone(a2));
        const t1 = findClass(n1, "wbw-chart-toggle")[0];
        const t2 = findClass(n2, "wbw-chart-toggle")[0];
        t1.click();
        check("点开 A：A 已展开", R.isChartOpen(a1.name));
        check("点开 A：B 仍收起", !R.isChartOpen(a2.name));
        check("点开 A：B 的 aria 仍是 false", t2.getAttribute("aria-expanded") === "false");
        t2.click();
        check("再点开 B：两张都开", R.isChartOpen(a1.name) && R.isChartOpen(a2.name));
        t1.click();
        check("收起 A：B 不受影响", !R.isChartOpen(a1.name) && R.isChartOpen(a2.name));
      }
      R.setChartOpen(false);
    }
  }
}

// 序列本身：累计值单调不减、抽稀后末点等于总量
console.log("\n=== 走势序列 ===");
{
  const H = 3600e3;
  const t0 = FROZEN - 5 * H;
  const w = { start: t0, end: t0 + 24 * H, cap: CAP, refused: false, ended: false };
  const rows = [];
  for (let i = 0; i < 5; i++) {
    rows.push({ t: new Date(t0 + (i + 1) * H).toISOString(), status: 200, in: 1e7, out: 0, cache_read: 0 });
  }
  const s = seriesOf(rows, w, FROZEN);
  check("序列有采样点", Array.isArray(s?.points) && s.points.length > 0, JSON.stringify(s?.points?.length));
  if (s) {
    const pcts = s.points.map((p) => p.pct);
    check("累计百分比单调不减", pcts.every((v, i) => i === 0 || v >= pcts[i - 1] - 1e-9), pcts.join(","));
    check("末点等于总量", Math.abs(s.points[s.points.length - 1].used - 5e7) < 1, String(s.points[s.points.length - 1].used));
  }
  // 抽稀：大量请求也只保留上限内的点数。
  // 2000 条 × 5 秒 ≈ 2.8 小时，稳稳落在 24h 窗口内；这样断言的「总量」
  // 才等于真实累计值，而不是被窗口正确裁掉之后的残值。
  const many = [];
  for (let i = 0; i < 2000; i++) {
    many.push({ t: new Date(t0 + i * 5e3).toISOString(), status: 200, in: 1e5, out: 0 });
  }
  const big = seriesOf(many, w, FROZEN);
  check("抽稀到 ≤60 点", big && big.points.length <= 60, String(big?.points?.length));
  check("抽稀后末点仍等于总量", big && Math.abs(big.points.at(-1).used - 2e8) < 1, String(big?.points?.at(-1)?.used));
  // 已重置窗口不产出序列
  check("已重置窗口无序列", seriesOf(rows, { ...w, ended: true }, FROZEN) === null);
}

// ---- 页脚说明 ----
// 账本路径 + 两条口径说明默认收起，点「说明」才展开。
console.log("\n=== 页脚说明 ===");
{
  const foot = document.getElementById("foot");
  const btn = document.getElementById("footToggle");
  const body = document.getElementById("footBody");
  check("有页脚折叠头", !!foot && !!btn && !!body);
  if (foot && btn && body) {
    check("默认收起", String(body.className).includes("collapsed") && btn.getAttribute("aria-expanded") === "false");
    btn.click();
    check("点开后展开", !String(body.className).includes("collapsed") && btn.getAttribute("aria-expanded") === "true");
    // 不在这里断言 maxHeight 的中间值：桩的 setTimeout 是同步执行的，
    // 过渡一"结束"就会把 max-height 放回 auto，看不到过渡中的 px 值。
    // 真正要保证的是「收起时高度为 0」，那一条在下面。
    btn.click();
    check("再点收回", String(body.className).includes("collapsed") && String(body.style.maxHeight) === "0px");
    check("页脚带 collapsed 标记（箭头随之转向）", String(foot.className).includes("collapsed"));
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
  const heads = () =>
    document.head.children.filter((s) => s && String(s.tagName).toLowerCase() === "script" && s.src);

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
