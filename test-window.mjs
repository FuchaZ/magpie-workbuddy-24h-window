// test-window.mjs —— windowOf 的边界回归测试，纯构造数据，不需要账本。
//
//   node test-window.mjs
//
// 覆盖的核心是「重置时间到了之后窗口必须翻篇」：
//   - reset 还在未来 → 已限流、100%
//   - reset 已过、之后没有成功请求 → 归零（ended），不能是 100%
//   - reset 已过、之后有成功请求 → 新窗口从那条请求起算 24h
// 这正是「重置时间到了进度条还满着」那个 bug 的回归测试。
import { windowOf, SPAN, CAP } from "./window.mjs";

const T0 = Date.parse("2026-12-01T12:00:00+08:00");
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const at200 = (t, tokens = 1e6) => ({ t: iso(t), status: 200, in: tokens, cache_read: 0, out: 0 });
// 官方文案里的 reset 是 UTC+8 的墙上时间
const zoned = (ms) => {
  const d = new Date(ms + 8 * H);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
};
const at429 = (t, reset) => ({ t: iso(t), status: 429, err: `将在 ${zoned(reset)} UTC+8 重置` });

let ok = 0;
let bad = 0;
const eq = (name, cond, detail = "") => {
  if (cond) {
    ok++;
    console.log(`  ✓ ${name}`);
  } else {
    bad++;
    console.log(`  ✗ ${name} ${detail}`);
  }
};
const near = (a, b) => Math.abs(a - b) < 1000;
const show = (w) =>
  w === null
    ? "null"
    : `start=${new Date(w.start).toISOString()} end=${new Date(w.end).toISOString()} ` +
      `used=${w.used} pct=${w.pct.toFixed(2)} refused=${w.refused} ended=${w.ended}`;

const cases = [
  {
    name: "A 429 的 reset 在 3 小时后：仍在限流",
    rows: [at200(T0), at200(T0 + 10 * 60e3), at429(T0 + H, T0 + 4 * H)],
    now: T0 + 4000e3,
    want: (w) => w && w.refused === true && w.pct === 100 && w.left === 0 && near(w.end, T0 + 4 * H),
  },
  {
    name: "B reset 已过 1 分钟、之后没有任何成功请求：必须归零",
    rows: [at200(T0), at429(T0 + 30 * 60e3, T0 + H)],
    now: T0 + H + 60e3,
    want: (w) => w && w.ended === true && w.pct === 0 && w.used === 0 && !w.refused,
  },
  {
    name: "C reset 已过、1 分钟后就有请求：新窗口从那条请求起算",
    rows: [at200(T0), at429(T0 + 30 * 60e3, T0 + H), at200(T0 + H + 60e3, 2e6)],
    now: T0 + H + 90e3,
    want: (w) => w && !w.refused && !w.ended && near(w.start, T0 + H + 60e3) && near(w.end, T0 + H + 60e3 + SPAN),
  },
  {
    // 用户问的那个场景：5 点重置、6 点才用
    name: "D 重置后 1 小时才第一次用：窗口从 6 点开始（不是 5 点）",
    rows: [at200(T0), at429(T0 + 30 * 60e3, T0 + H), at200(T0 + 2 * H, 3e6)],
    now: T0 + 2 * H + 10 * 60e3,
    want: (w) =>
      w && near(w.start, T0 + 2 * H) && near(w.end, T0 + 2 * H + SPAN) && !w.ended && !w.refused,
  },
  {
    name: "E 没有 429，纯 24 小时滚动",
    rows: [at200(T0 - 30 * H), at200(T0 - H, 5e5)],
    now: T0,
    want: (w) => w && near(w.start, T0 - H) && near(w.end, T0 + 23 * H),
  },
  {
    name: "F 一个已过期的 reset + 一个未来的 reset",
    rows: [
      at200(T0 - 10 * H),
      at429(T0 - 8 * H, T0 - 6 * H),
      at200(T0 - 5 * H),
      at429(T0 - H, T0 + 2 * H),
    ],
    now: T0,
    want: (w) => w && w.refused === true && near(w.end, T0 + 2 * H) && near(w.start, T0 - 5 * H),
  },
  {
    name: "G 429 只出现在窗口起点之前（属于上个窗口）",
    rows: [at429(T0 - 20 * H, T0 - 19 * H), at200(T0 - 3 * H), at200(T0 - 2 * H, 3e6)],
    now: T0,
    want: (w) => w && !w.refused && near(w.start, T0 - 3 * H),
  },
  {
    name: "H reset 恰好等于 now：已经可以重新开始",
    rows: [at200(T0), at429(T0 + 30 * 60e3, T0 + H)],
    now: T0 + H,
    want: (w) => w && w.ended === true && w.pct === 0,
  },
  {
    name: "I 官方 reset 比推算的 24h 更晚：起点不能被右移",
    rows: [at200(T0), at200(T0 + 60e3), at429(T0 + H, T0 + SPAN + 2 * H)],
    now: T0 + 4000e3,
    want: (w) => w && near(w.start, T0) && w.refused === true,
  },
  {
    name: "J 用量超过上限但没有 429：封顶 100%、不算限流",
    rows: [at200(T0, 3e8)],
    now: T0 + 1000e3,
    want: (w) => w && w.pct === 100 && w.used === CAP && w.refused === false,
  },
  {
    name: "K 同一轮限流连发多条 429：保留第一次记下的真实起点",
    rows: [
      at200(T0),
      at429(T0 + H, T0 + 5 * H),
      at429(T0 + H + 400, T0 + 5 * H),
      at429(T0 + H + 900, T0 + 5 * H),
    ],
    now: T0 + 2 * H,
    want: (w) => w && w.refused === true && near(w.start, T0),
  },
  {
    name: "L 重置后用过、24 小时又到期且没再用：归零",
    rows: [at429(T0 - 30 * H, T0 - 26 * H), at200(T0 - 25 * H, 4e6)],
    now: T0 - 25 * H + SPAN + 60e3,
    want: (w) => w && w.ended === true && w.pct === 0 && w.used === 0,
  },
  {
    name: "M 空账本：没有窗口",
    rows: [],
    now: T0,
    want: (w) => w === null,
  },
  {
    name: "N 只有 429、reset 还在未来：就是正在限流",
    rows: [at429(T0 - H, T0 + H)],
    now: T0,
    want: (w) => w && w.refused === true && w.pct === 100 && near(w.end, T0 + H),
  },
  {
    name: "O 只有 429、reset 已经过去：已重置、等首次使用",
    rows: [at429(T0 - 3 * H, T0 - H)],
    now: T0,
    want: (w) => w && w.ended === true && w.pct === 0 && w.used === 0 && !w.refused,
  },
];

console.log("windowOf 边界测试\n");
for (const c of cases) {
  const w = windowOf(c.rows, c.now);
  eq(c.name + "\n      → " + show(w), c.want(w), "\n      " + show(w));
}

// 不变式：任何非空窗口都不能「终点已过却还报有用量」。
// 跨度不强制等于 24h，两头都要放宽：
//   - 可以远短于 24h —— 开窗后一小时就撞满 429 的账号，窗口就是几小时；
//   - 也可以略长于 24h —— 官方点名的 reset 可能比「起点 + 24h」晚一两小时
//     （真实账本 166****2114 的 11-30 那轮就晚了 1h52m）。
console.log("\n不变式");
for (const c of cases) {
  const w = windowOf(c.rows, c.now);
  if (!w) continue;
  const tag = c.name.slice(0, 1);
  eq(
    `${tag}：跨度为正且不超过 30h`,
    w.end - w.start > 0 && w.end - w.start <= SPAN + 6 * H,
    `span=${(w.end - w.start) / H}h`,
  );
  eq(`${tag}：起点不在未来`, w.start <= c.now + 1000, show(w));
  if (w.refused) {
    eq(`${tag}：限流就必须是 100%`, w.pct === 100 && w.used === CAP && w.left === 0, show(w));
    eq(`${tag}：限流时终点必须在未来`, w.end > c.now, show(w));
  }
  if (w.end <= c.now) {
    eq(`${tag}：终点已过就必须归零`, w.pct === 0 && w.used === 0, show(w));
    eq(`${tag}：终点已过就必须标记 ended`, w.ended === true && w.refused === false, show(w));
  }
  eq(
    `${tag}：pct 与 used/cap 一致`,
    Math.abs(w.pct - (w.used / CAP) * 100) < 1e-6,
    `pct=${w.pct} used=${w.used}`,
  );
  eq(`${tag}：left + used == cap`, Math.abs(w.left + w.used - CAP) < 1e-6, show(w));
}

console.log(`\n结果：${ok} 通过，${bad} 失败`);
process.exitCode = bad ? 1 : 0;
