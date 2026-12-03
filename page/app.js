// app.js —— 页面渲染。
//
// 页面在 magpie 的沙箱里，CSP 是 connect-src 'none'：既不能 fetch，也不能
// 连 127.0.0.1。数据因此由宿主写进同源的 data.js（一个给 window 赋值的脚本），
// 这里用插入 <script> 的方式加载它——刷新就是再插一次。
(() => {
  const POLL_MS = 30 * 1000;
  const MODE_KEY = "wbw24h.mode"; // used | left
  const $ = (id) => document.getElementById(id);
  let timer = null;
  let loadingScript = false;
  let loadingSince = 0;

  // ---- 一键刷新 ----
  // 页面发不了网络请求（CSP connect-src 'none'），所以「刷额度」只是往插件
  // 自己的 options 里放一个信号（refreshId），由宿主读走并真发请求；
  // 结果由宿主写进 data.js，页面重新加载它就看到。
  let currentData = null; // 最近一次渲染用的快照（含 refresh 段）
  const busy = new Map(); // 账号名（或 "*"）→ { id, at }：这次提交的 refreshId 与提交时刻
  let quickPoll = null; // 点完按钮后的短轮询
  const BUSY_MAX_MS = 3 * 60 * 1000; // 「忙」态最长保持 3 分钟，之后放开按钮
  let quickPollLeft = 0;

  // 每 30 秒刷新时，「这期间新增的用量」用一段半透明的进度条标出来。
  // 为此要记住上一轮每个账号画到了哪里：窗口起点（翻篇就不算增量）、
  // 当前视角（切换已用/剩余时不做位移动画）和实际画出的百分比。
  let prevState = new Map(); // name -> { start, used, mode, shown }

  // 页面可能在很老的 WebView 里跑：没有 rAF 就退回 setTimeout
  const raf =
    typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 0);

  // 显示模式：已用（used）或剩余（left）。记在 localStorage，下次打开还是这个
  let mode = "used";
  try {
    const was = localStorage.getItem(MODE_KEY);
    if (was === "used" || was === "left") mode = was;
  } catch {}

  const nfmt = (n) => (n == null ? "—" : Number(n).toLocaleString("zh-CN"));
  const compact = (n) => {
    if (n == null) return "—";
    if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
    if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
    return String(n);
  };
  const fmtTime = (ms) => {
    if (!ms) return "—";
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  // 只显示时刻（刷新结果就在刚刚，日期没意义）
  const fmtClock = (ms) => {
    if (!ms) return "刚刚";
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const until = (ms) => {
    if (!ms) return "—";
    const left = ms - Date.now();
    if (left <= 0) return "已到";
    const h = Math.floor(left / 3600e3);
    const m = Math.floor((left % 3600e3) / 60e3);
    return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分`;
  };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // ---- 账号打码 ----
  // 与 magpie 原生「隐藏账号」（Settings › Privacy 的 Hide accounts，
  // app.js 的 hideAccounts）同一套规则：字符逐个换成 •，邮箱保留 @ 和 .。
  // 状态也用同一个 localStorage 键，所以在别处打开/关闭，这里跟着变。
  const MASK_KEY = "magpie.maskEmails";
  let masked = false;
  try {
    masked = localStorage.getItem(MASK_KEY) === "1";
  } catch {}

  // dots 是 magpie 原生 dots() 的同一做法：地址留下 @ 与 .，其余成 •
  const dots = (s) => String(s).replace(/\S/g, "•");

  // 显示一个账号名：打码时按原生规则遮盖
  const showName = (name) => (masked ? dots(name) : name);

  // magpie 在另一个窗口/页面改了开关：storage 事件同步过来
  addEventListener("storage", (e) => {
    if (e.key !== MASK_KEY) return;
    const on = e.newValue === "1";
    if (on === masked) return;
    masked = on;
    paintMaskButton();
    if (window.__WB24H__) render(window.__WB24H__);
  });

  // ---- 一键刷新：提交信号 --------------------------------------------------
  //
  // 通道只有一个：magpie.options.set()。它把整个 options 对象写进 plugins.json，
  // 宿主每 2 秒读一次，发现 refreshId 是新的就给对应账号发一条最小请求。
  //
  // options 是「整体替换」，所以提交时要把现有 options 读出来再合并，否则会
  // 把用户在 plugins.json 里写的别的设置抹掉。
  const bridge = () =>
    typeof magpie !== "undefined" && magpie && magpie.options ? magpie.options : null;

  let optionSeq = 0;
  const nextId = () => {
    optionSeq += 1;
    // 时间戳 + 序号：同一毫秒连点两次也不会撞
    return `${Date.now().toString(36)}-${optionSeq}`;
  };

  // 提交一次刷新请求。target 是账号名，或 "*" 表示全部。
  async function requestRefresh(target) {
    const api = bridge();
    if (!api) {
      fail("这个 magpie 版本没有选项通道，无法从这里触发刷新（需要 magpie 0.1.36xx 以上）。");
      return false;
    }
    let existing = {};
    try {
      existing = (await api.get()) || {};
    } catch {
      // 读不到就当空的：写进去也不会比现在更糟
      existing = {};
    }
    const id = nextId();
    busy.set(target, { id, at: Date.now() });
    paintRefreshButtons();
    // 单卡按钮的「刷新中」是渲染时算出来的，所以这里要重画一次列表
    // （同一份快照重画不会误报 30 秒增量，render-check 里有这条断言）
    if (currentData) render(currentData);
    try {
      await api.set({
        ...existing,
        refreshId: id,
        refreshTarget: target,
        refreshAt: String(Date.now()),
      });
    } catch (e) {
      busy.delete(target);
      paintRefreshButtons();
      fail(`提交刷新请求失败：${String((e && e.message) || e)}`);
      return false;
    }
    // 宿主最多 2 秒开始发，再加一次请求的时间；这期间每 5 秒重载一次 data.js
    startQuickPoll();
    return true;
  }

  function startQuickPoll() {
    // 与 BUSY_MAX_MS 对齐：轮询必须活到兜底释放的那一刻，否则就是
    // 「轮询先停、兜底还没到」的两分钟盲区，按钮会一直卡着。
    quickPollLeft = Math.ceil(BUSY_MAX_MS / 5000) + 2; // 3 分钟兜底 + 一点余量
    if (quickPoll) return;
    quickPoll = setInterval(() => {
      // 先兜底：宿主可能完全没回音，render() 也就从没被调用过，
      // 这种情况下只有这里能把 busy 释放掉。
      sweepBusy();
      if (quickPollLeft-- <= 0 || !busy.size) {
        stopQuickPoll();
        return;
      }
      load(true);
    }, 5000);
  }

  // 兜底释放「忙」态。
  //
  // busy 平时只在 render() 里清，而 render() 只有 data.js 成功加载时才被调用。
  // 如果宿主一直没回音（没开、被重载后没恢复、或结果写失败），轮询到点会自己
  // 停掉，此后没有任何东西再调 render —— busy 就永远留着，「刷新窗口」按钮
  // 永久 disabled、文案卡在「刷新窗口中…」，用户只能重开页面。
  // 所以让轮询每轮先按 BUSY_MAX_MS 兜底一次；哪怕 render() 一次都没成功过，
  // 这里也能把按钮放开。
  function sweepBusy() {
    const now = Date.now();
    let changed = false;
    for (const [target, mine] of [...busy.entries()]) {
      if (now - mine.at > BUSY_MAX_MS) {
        busy.delete(target);
        changed = true;
      }
    }
    if (changed) {
      paintRefreshButtons();
      if (currentData) render(currentData);
    }
  }

  function stopQuickPoll() {
    if (!quickPoll) return;
    clearInterval(quickPoll);
    quickPoll = null;
    quickPollLeft = 0;
  }

  // 按钮上的状态：正在刷新的账号显示「刷新中…」，并且不可再点
  const isBusy = (target) => busy.has(target);

  function paintRefreshButtons() {
    const all = $("refreshAll");
    if (all) {
      const on = isBusy("*");
      all.textContent = on ? "刷新窗口中…" : "刷新窗口";
      all.disabled = on;
      all.title = on
        ? "正在给所有账号各发一条最小请求"
        : "给每个已知账号各发一条最小请求，刷新窗口状态（每个账号约消耗 1 个 token）";
    }
  }

  // 刷新结果的一句话总结，显示在列表上方
  function refreshSummary(data) {
    const r = data && data.refresh;
    if (!r) return null;
    const last = r.last && r.last.id ? r.last : null;
    if (r.running) return { tone: "busy", text: "正在窗口刷新…（宿主的请求还在路上）" };
    if (!last && !r.interrupted) return null;
    if (r.interrupted && !last) {
      return { tone: "warn", text: "上次窗口刷新被中断了（宿主在请求途中被重载）。再点一次即可。" };
    }
    const rs = Array.isArray(last.results) ? last.results : [];
    if (!rs.length) return { tone: "warn", text: "上次窗口刷新没有留下结果。" };
    const good = rs.filter((x) => x && x.ok);
    const refused = rs.filter((x) => x && x.kind === "refused");
    const bad = rs.filter((x) => x && !x.ok && x.kind !== "refused");
    const when = last.finishedAt ? fmtClock(last.finishedAt) : "刚刚";
    const nameOf = (x) => showName(x.name || "?");
    const bits = [];
    if (good.length) bits.push(`${good.length} 个成功`);
    if (refused.length) {
      // 429 也是有用的结论：官方重置时间还没到。取最早的那个时刻 ——
      // 那是最先有望解锁的。
      const soon = refused
        .map((x) => x.resetAt)
        .filter((t) => typeof t === "number" && t > 0)
        .sort((a, b) => a - b)[0];
      bits.push(`${refused.length} 个仍被限流${soon ? `（最早 ${fmtTime(soon)} 重置）` : ""}`);
    }
    if (bad.length) {
      const first = bad[0];
      bits.push(
        `${bad.length} 个失败：${nameOf(first)} ${String(first.error || "").slice(0, 60)}`,
      );
    }
    return {
      tone: bad.length ? "warn" : refused.length && !good.length ? "warn" : "ok",
      // 明确写成「窗口刷新」：页面里还有个「刷新用量」（只重读数据、
      // 不消耗额度），只说「刷新」会让人分不清是哪一种。
      text: `${when} 窗口刷新：${bits.join("；")}`,
    };
  }

  // 某张卡自己这次刷新的结果（做在卡片顶部的小字）
  function cardRefreshNote(acc, data) {
    const target = acc.name;
    const mine = busy.get(target) || busy.get("*");
    if (mine) return { tone: "busy", text: "窗口刷新中…" };
    const last = data && data.refresh && data.refresh.last;
    if (!last || !Array.isArray(last.results)) return null;
    const hit = last.results.find((x) => x && x.name === target);
    if (!hit) return null;
    if (hit.ok) return { tone: "ok", text: "窗口刷新成功" };
    if (hit.kind === "refused") {
      return {
        tone: "warn",
        text: hit.resetAt ? `仍被限流，${fmtTime(hit.resetAt)} 重置` : "仍被限流",
      };
    }
    return { tone: "bad", text: String(hit.error || "刷新失败").slice(0, 80) };
  }

  // ---- 额度走势折线图 ----
  //
  // 画法与 magpie 官方的额度历史页对齐：横轴是完整窗口（开窗 → 重置），
  // 纵轴是百分比，另有一条「匀速用完」的参考虚线，一眼就能看出实际用量
  // 比匀速线快还是慢。
  //
  // 为什么用内联 SVG 而不是 canvas / 图表库：插件页 CSP 不允许外链，
  // canvas 还要处理 devicePixelRatio 与重排重绘。SVG 用 viewBox + 百分比
  // 坐标，宽度随便变都不需要重新计算。
  const CHART_KEY = "wbw.chart.open";

  // 记住「哪些账号的图是展开的」。
  //
  // 早先这里是一个全局布尔：点任意一张卡都会把所有账号一起展开 ——
  // 五张卡同时撑开，页面高度翻倍，想对比两个账号还得重新收起一堆。
  // 现在按账号名分别记，各开各的，并整体存进 localStorage。
  //
  // 存的是名单而不是布尔：名单能表达「只展开 A 和 C」，布尔不能。
  // 账号名可能含中文与点号，用 JSON 数组存最稳妥。
  const openSet = new Set();
  try {
    const raw = localStorage.getItem(CHART_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) for (const n of arr) if (typeof n === "string") openSet.add(n);
    }
  } catch {}

  const persistOpen = () => {
    try {
      localStorage.setItem(CHART_KEY, JSON.stringify([...openSet]));
    } catch {}
  };

  // 一张卡的展开/收起：带高度过渡，开合时不再「啪」地跳一下。
  //
  // 为什么用 max-height 而不是 height: auto：CSS 无法对 auto 做过渡。
  // 目标高度按内容实测，过渡结束后再放成 auto —— 这样窗口缩放、
  // 图例换行都不会被钉死在旧高度上。
  function setBodyOpen(body, open) {
    if (!body) return;
    const DUR = 220;
    if (open) {
      // 三步走，少一步动画就不对：
      //   1) 先摘掉 collapsed，让浏览器按真实内容排版
      //   2) 立刻把 max-height 钉在 0（此时是过渡的起点）
      //   3) 逼一次重排后，设成真实高度，过渡才会真的播出来
      // 直接把 max-height 设成目标值是不行的：起点已经是 0（CSS 里
      // .collapsed 的 max-height: 0），浏览器会认为「没变化」而跳过动画。
      body.classList.remove("collapsed");
      body.style.maxHeight = "none";
      const h = body.scrollHeight;
      body.style.maxHeight = "0px";
      void body.offsetHeight;
      body.style.maxHeight = h ? h + "px" : "none";
      // 过渡走完就放开高度限制，之后的尺寸变化（重排、缩放）不再受它约束
      (typeof setTimeout === "function" ? setTimeout : raf)(() => {
        if (!body.classList.contains("collapsed")) body.style.maxHeight = "";
      }, DUR + 40);
    } else {
      // 收起前先把当前高度钉住，否则从 auto 直接跳到 0 不会有过渡
      const h = body.scrollHeight;
      body.style.maxHeight = h ? h + "px" : "0px";
      void body.offsetHeight; // 逼浏览器认下初始值，过渡才会真的播出来
      body.classList.add("collapsed");
      body.style.maxHeight = "0px";
    }
  }

  // 折线图按需绘制：首次渲染时若收起，不生成 SVG，免得每 30 秒轮询都白算
  // 一遍路径；展开过之后就保留，收起只做 CSS 隐藏，反复开合不必重算。
  // 每次 render 都会重建整个列表，所以「画过没有」记在闭包里就够。
  function chartBlock(acc, w, ended, toneCls) {
    const open = openSet.has(acc.name);
    const wrap = el("div", "wbw-chart" + (open ? "" : " collapsed"));

    const head = el("div", "wbw-chart-head");
    const toggle = el("button", "wbw-chart-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.append(el("span", "wbw-caret"));
    toggle.append(el("span", null, "额度走势"));
    head.append(toggle);
    head.append(el("span", "wbw-chart-model", "deepseek-v4.1-flash"));
    wrap.append(head);

    const body = el("div", "wbw-chart-body" + (open ? "" : " collapsed"));
    wrap.append(body);

    let painted = false;
    const paint = () => {
      if (painted) return;
      painted = true;
      const s = acc.series;
      if (ended) {
        body.append(el("p", "wbw-chart-empty", "本窗口已重置，暂无走势。下一次使用会重新开始记录。"));
        return;
      }
      if (!s || !Array.isArray(s.points) || s.points.length < 2) {
        body.append(el("p", "wbw-chart-empty", "数据不足：这个窗口还没有足够的请求画成走势。"));
        return;
      }
      // 顺序与官方额度历史一致：图 → 时间轴 → 图例
      // plot 是「图 + 浮层」的定位容器：浮层要盖在图上，所以两者共用一个
      // position: relative 的父节点，浮层才能用 left 精确跟随鼠标。
      // 容器带上色系类：浮层里的小圆点要跟折线同色（见 style.css）
      const plot = el("div", "wbw-chart-plot" + (toneCls || ""));
      const drawn = chartSvg(s, toneCls);
      plot.append(drawn.svg, drawn.dot, drawn.tip);
      body.append(plot);
      body.append(chartAxis(s));
      body.append(chartLegend(s, toneCls));
    };

    // 只开合这一张卡：别的账号的图不受影响
    toggle.addEventListener("click", () => {
      const next = !openSet.has(acc.name);
      if (next) {
        openSet.add(acc.name);
        paint(); // 先画出内容，才量得到真实高度
      } else {
        openSet.delete(acc.name);
      }
      wrap.classList.toggle("collapsed", !next);
      toggle.setAttribute("aria-expanded", next ? "true" : "false");
      setBodyOpen(body, next);
      persistOpen();
    });

    if (open) paint();
    return wrap;
  }

  // 把采样点映射到 0..100 的百分比坐标。
  //
  // 纵轴两种视角：
  //   - 已用：0% 在底、100% 在顶（用得多就画得高）
  //   - 剩余：反过来（剩得少就画得低）
  // 这样曲线形状与卡片上的百分比读数是同一套意思。
  function chartSvg(series, toneCls) {
    const SVG = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "wbw-chart-svg");
    // viewBox 用 0..100 × 0..100，配 preserveAspectRatio="none" 让宽度自适应
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img");

    const pts = series.points;
    const t0 = series.start;
    // 横轴铺满整个窗口（开窗 → 重置）。右侧还没走完的时间留空，
    // 一眼就能看出「现在走到窗口的几分之几」，和官方页面一致。
    const t1 = Math.max(series.end, t0 + 1);
    const spanT = t1 - t0;
    const x = (t) => ((t - t0) / spanT) * 100;
    // 已用视角直接用 pct；剩余视角取反。clamp 防止脏数据越界
    const yUsed = (p) => 100 - Math.max(0, Math.min(100, p));
    const y = mode === "left" ? (p) => yUsed(100 - p) : yUsed;

    // 无障碍标签要跟当前视角的读数一致：剩余视角下 55.7% 已用等于 44.3% 剩余，
    // 直接把已用值写进「剩余」里会读成反的。
    const lastPct = pts[pts.length - 1].pct;
    const lastShown = mode === "left" ? Math.max(0, 100 - lastPct) : lastPct;
    svg.setAttribute(
      "aria-label",
      `deepseek-v4.1-flash 额度走势：${mode === "left" ? "剩余" : "已用"} ${lastShown.toFixed(1)}%`,
    );

    // 0 / 50 / 100 三条横线
    for (const v of [0, 50, 100]) {
      const line = document.createElementNS(SVG, "line");
      line.setAttribute("class", "wbw-chart-grid");
      line.setAttribute("x1", "0");
      line.setAttribute("x2", "100");
      line.setAttribute("y1", String(yUsed(v)));
      line.setAttribute("y2", String(yUsed(v)));
      svg.append(line);
    }

    // 「匀速用完」参考线：从窗口起点 0% 到窗口终点 100%。
    // 已用视角从左下到右上；剩余视角反过来。
    const ref = document.createElementNS(SVG, "line");
    ref.setAttribute("class", "wbw-chart-ref");
    const refY0 = mode === "left" ? yUsed(100) : yUsed(0);
    const refY1 = mode === "left" ? yUsed(0) : yUsed(100);
    ref.setAttribute("x1", "0");
    ref.setAttribute("y1", String(refY0));
    ref.setAttribute("x2", "100");
    ref.setAttribute("y2", String(refY1));
    svg.append(ref);

    // 面积 + 折线。面积只铺到「最后一个采样点」，右边留白 ——
    // 拿未来的一半填满会让曲线看起来像已经用完了。
    const coords = pts.map((p) => [x(p.t), y(p.pct)]);
    const lineD = coords.map(([cx, cy], i) => `${i ? "L" : "M"}${cx.toFixed(2)} ${cy.toFixed(2)}`).join(" ");
    const lastX = coords[coords.length - 1][0];
    const firstX = coords[0][0];
    const areaD = `${lineD} L${lastX.toFixed(2)} 100 L${firstX.toFixed(2)} 100 Z`;

    const area = document.createElementNS(SVG, "path");
    // 面积跟随曲线色系：橙色曲线配绿色面积会显得两块颜色打架
    area.setAttribute("class", "wbw-chart-area" + (toneCls || ""));
    area.setAttribute("d", areaD);
    svg.append(area);

    const line = document.createElementNS(SVG, "path");
    line.setAttribute("class", "wbw-chart-line" + (toneCls || ""));
    line.setAttribute("d", lineD);
    svg.append(line);

    // 数据画到哪儿：一根竖虚线，右侧空白就是「窗口还没走完」的部分
    if (lastX < 99.5) {
      const nowLine = document.createElementNS(SVG, "line");
      nowLine.setAttribute("class", "wbw-chart-now");
      nowLine.setAttribute("x1", lastX.toFixed(2));
      nowLine.setAttribute("x2", lastX.toFixed(2));
      nowLine.setAttribute("y1", "0");
      nowLine.setAttribute("y2", "100");
      svg.append(nowLine);
    }

    // ---- 悬停查看某个点 ----
    // 与官方图表一致：鼠标移到图上，出现一根竖参考线 + 高亮圆点 + 浮层，
    // 浮层里写这一刻的时刻与用量。
    //
    // 用透明 <rect> 铺满绘图区接事件，而不是逐个点挂监听：
    // 点只有两三像素宽，很难瞄中；铺满整块区域才能「移到哪儿都有反馈」。
    const hoverLine = document.createElementNS(SVG, "line");
    hoverLine.setAttribute("class", "wbw-chart-hover-line");
    hoverLine.setAttribute("y1", "0");
    hoverLine.setAttribute("y2", "100");
    hoverLine.setAttribute("x1", "0");
    hoverLine.setAttribute("x2", "0");
    svg.append(hoverLine);

    // 高亮点用 HTML 元素而不是 SVG <circle>：
    // 画布是 viewBox 0..100 配 preserveAspectRatio="none"，
    // 横向被拉成宽高比好几倍，<circle> 会变成扁椭圆（实测极丑）。
    // HTML 元素不受这个缩放影响，永远是正圆。
    const hoverDot = el("div", "wbw-chart-hover-dot" + (toneCls || ""));

    const hit = document.createElementNS(SVG, "rect");
    hit.setAttribute("class", "wbw-chart-hit");
    hit.setAttribute("x", "0");
    hit.setAttribute("y", "0");
    hit.setAttribute("width", "100");
    hit.setAttribute("height", "100");
    svg.append(hit);

    // 浮层放在 SVG 外面：SVG 用了 preserveAspectRatio="none"，
    // 内部元素会被横向拉伸，文字放进去会变形。
    const tip = el("div", "wbw-chart-tip");
    const tipTime = el("div", "wbw-chart-tip-time");
    const tipRow = el("div", "wbw-chart-tip-row");
    const tipKey = el("span", "wbw-chart-tip-key", mode === "left" ? "剩余额度" : "已用额度");
    tipRow.append(tipKey);
    const tipVal = el("b", null, "");
    tipRow.append(tipVal);
    // 积分：截至这一时刻累计用掉的积分。
    // 与 token 不同，积分没有「剩余」的概念（额度是 token 的），
    // 所以不论在哪个视角都显示「已用积分」。
    const tipCredRow = el("div", "wbw-chart-tip-row wbw-chart-tip-sub");
    tipCredRow.append(el("span", "wbw-chart-tip-key wbw-chart-tip-key-cred", "已用积分"));
    const tipCred = el("b", null, "");
    tipCredRow.append(tipCred);
    tip.append(tipTime, tipRow, tipCredRow);

    // 横坐标 → 时刻：竖线要跟着鼠标走，不能吸附到采样点。
    //
    // 采样点只落在「有请求」的时刻，两次请求之间是平台期，一个点都没有。
    // 早先吸附最近点，于是鼠标在平台上滑动时竖线纹丝不动，
    // 看起来像「平的地方没有节点」—— 其实是没有采样点可吸附。
    const tAtX = (px) => t0 + (px / 100) * spanT;

    // 某时刻的累计值 = 最后一个不晚于它的采样点。
    // 累计曲线在平台期就是恒定值，这样鼠标滑过平台读数保持不变，
    // 到阶梯处才变 —— 与 curve 的形状完全一致。
    const sampleAt = (t) => {
      if (t <= pts[0].t) return pts[0];
      const last = pts[pts.length - 1];
      if (t >= last.t) return last;
      let lo = 0;
      let hi = pts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (pts[mid].t <= t) lo = mid;
        else hi = mid - 1;
      }
      return pts[lo];
    };

    const showAt = (px) => {
      const t = tAtX(px);
      const p = sampleAt(t);
      // 竖线固定跟着鼠标（px 就是 0..100 的横向位置）
      hoverLine.setAttribute("x1", px.toFixed(2));
      hoverLine.setAttribute("x2", px.toFixed(2));
      // 圆点纵坐标取该时刻的累计值，横向也跟着鼠标
      const cy = y(p.pct);
      hoverDot.style.left = px + "%";
      hoverDot.style.top = cy + "%";
      hoverLine.style.opacity = "1";
      hoverDot.style.opacity = "1";
      tipTime.textContent = fmtTime(t);
      const v = mode === "left" ? Math.max(0, 100 - p.pct) : p.pct;
      tipVal.textContent = v.toFixed(1) + "%";
      // 积分缺失时显示「—」而不是 0：0 会被读成「这段时间没花积分」
      tipCred.textContent = p.credits == null ? "—" : Number(p.credits).toFixed(2);
      tip.hidden = false;
      // 浮层跟随鼠标：水平方向贴着数据点、并且不越出容器；
      // 垂直方向优先放在曲线「上方」，上方空间不够时翻到下方 ——
      // 盖在曲线上会把刚要看的那段趋势挡住，等于白给。
      const host = tip.parentNode;
      if (host) {
        const w = host.clientWidth || 0;
        const h = host.clientHeight || 0;
        const tw = tip.offsetWidth || 0;
        const th = tip.offsetHeight || 0;
        // 浮层要贴着「画布」而不是整个 plot 容器：容器里还有时间轴和图例，
        // 用它的高度算纵向位置会把浮层推到偏离圆点的地方。
        const svgBox = svg.getBoundingClientRect();
        const plotBox = host.getBoundingClientRect();
        const svgH = svgBox.height || h;
        const svgTop = svgBox.top - plotBox.top;
        const left = Math.max(4, Math.min(w - tw - 4, (px / 100) * w - tw / 2));
        // 圆点在画布内的像素高度：viewBox 纵向 0..100 对应画布高度
        const dotTop = svgTop + (cy / 100) * svgH;
        const GAP = 10;
        let top = dotTop - th - GAP;
        // 上方放不下时，优先贴容器顶部，而不是翻到下方。
        // 曲线在高位（剩余多/用得少）时，翻到下方正好压在线上，
        // 把刚要看的那段趋势挡住；贴顶只是盖住一点空白区域。
        if (top < 0) {
          const below = dotTop + GAP;
          // 只有下方明显更空（线在画布下半部分）时，才翻到下方
          const canvasBottom = svgTop + svgH;
          top = dotTop > svgTop + svgH * 0.55 && below + th <= canvasBottom ? below : svgTop;
        }
        tip.style.left = left + "px";
        tip.style.top = Math.max(0, Math.min(h - th, top)) + "px";
      }
    };

    hit.addEventListener("mousemove", (ev) => {
      const box = svg.getBoundingClientRect();
      const w = box.width || 1;
      const px = ((ev.clientX - box.left) / w) * 100;
      showAt(Math.max(0, Math.min(100, px)));
    });
    hit.addEventListener("mouseleave", () => {
      hoverLine.style.opacity = "0";
      hoverDot.style.opacity = "0";
      tip.hidden = true;
    });
    // 触屏：点一下也能看到读数
    hit.addEventListener("touchstart", (ev) => {
      const box = svg.getBoundingClientRect();
      const w = box.width || 1;
      const t = ev.touches && ev.touches[0];
      if (!t) return;
      showAt(Math.max(0, Math.min(100, ((t.clientX - box.left) / w) * 100)));
    });

    return { svg, tip, dot: hoverDot };
  }

  // 图例：模型名写在标题右侧了，这里不再重复，只报当前读数。
  function chartLegend(series, toneCls) {
    const row = el("div", "wbw-chart-legend");
    row.append(el("span", "wbw-chart-dot" + (toneCls || "")));
    const last = series.points[series.points.length - 1];
    const v = mode === "left" ? Math.max(0, 100 - last.pct) : last.pct;
    row.append(el("span", null, mode === "left" ? "剩余额度" : "已用额度"));
    row.append(el("b", null, v.toFixed(1) + "%"));
    return row;
  }

  // 时间轴：左端是开窗时刻，右端是重置时刻。
  // 顺序与官方一致：图 → 时间轴 → 图例。
  function chartAxis(series) {
    const row = el("div", "wbw-chart-axis");
    row.append(el("span", null, fmtTime(series.start)));
    row.append(el("span", null, fmtTime(series.end)));
    return row;
  }

  function card(acc) {
    const w = acc.window;
    // 窗口是否已经重置过：快照里明确算了（ended），或者快照本身过期了
    // （宿主没在写、页面拿到了旧 data.js）而窗口终点已过、官方也不再限流。
    // 后者用浏览器时间兜底，避免「重置时间已过、进度条还满着」。
    const stale = !!w && !w.ended && !w.refused && w.end <= Date.now();
    const ended = !!w && (w.ended || stale);

    const box = el("section", "wbw-card");
    const top = el("div", "wbw-card-head");

    const left = el("div", "wbw-card-id");
    left.append(el("span", "wbw-name", showName(acc.name)));
    if (!acc.known) left.append(el("span", "wbw-badge wbw-badge-warn", "不在登录表"));
    if (w && w.refused) left.append(el("span", "wbw-badge wbw-badge-full", "已限流"));
    else if (ended) left.append(el("span", "wbw-badge wbw-badge-ended", "已重置"));
    top.append(left);

    // 百分比与进度条都跟着 mode 走：已用看用了多少，剩余看还剩多少。
    // 已重置的窗口没有进行中的用量：已用视角是 0%，剩余视角是 100%（额度全在）。
    // 不能一律归零 —— 那会让「剩余」视角把满额显示成 0%。
    const pct = w ? (mode === "left" ? Math.max(0, 100 - w.pct) : w.pct) : 0;
    const shown = ended ? (mode === "left" ? 100 : 0) : pct;

    // ---- 这 30 秒的增量 ----
    // 只有「同一个窗口、同一个视角」下百分比的变化才算增量：
    // 窗口翻篇（start 变了）或切换已用/剩余，都是另一套刻度，不能拿来相减。
    const prev = prevState.get(acc.name);
    const continuous =
      !!prev && !!w && prev.start === w.start && prev.mode === mode && !ended;
    const fromShown = continuous ? prev.shown : shown;
    const shift = continuous ? shown - fromShown : 0;
    // 已用视角是长出来，剩余视角是缩回去；两种都是这段时间被消耗掉的量
    const grew = continuous && !w.refused && shift > 0.05;
    const shrank = continuous && !w.refused && shift < -0.05;

    // ---- 单账号「刷新窗口」----
    // 只给登录表里认得的账号按钮：账本里冒出来的野名字没有可发的 token。
    const note = cardRefreshNote(acc, currentData);
    const tools = el("div", "wbw-card-tools");
    // 这轮的结论（成功 / 仍被限流并给出官方重置时间 / 失败原因）
    let hasTools = false;
    if (note && note.tone !== "busy") {
      tools.append(el("span", "wbw-refresh-note wbw-refresh-" + note.tone, note.text));
      hasTools = true;
    }
    if (acc.known) {
      const btn = el("button", "wbw-btn wbw-btn-mini", note && note.tone === "busy" ? "刷新中…" : "刷新窗口");
      btn.type = "button";
      btn.title = "给这个账号发一条最小请求：已重置的立刻开窗计时，已限流的确认能否解锁（约消耗 1 个 token）";
      if (note && note.tone === "busy") btn.disabled = true;
      btn.addEventListener("click", () => {
        requestRefresh(acc.name);
      });
      tools.append(btn);
      hasTools = true;
    }
    // 有内容才占位：没有账号按钮、也没有结论的卡片，右侧不留空槽
    if (hasTools) top.append(tools);
    box.append(top);

    if (w) {
      const bar = el("div", "wbw-bar");
      const cls = ended
        ? ""
        : w.refused
          ? " full"
          : mode === "left"
            ? shown <= 20
              ? " hot"
              : ""
            : pct >= 80
              ? " hot"
              : "";
      // 归零时老实画 0，不再用 0.6% 的下限硬撑一小截
      const widthPct = (v) => (v <= 0 ? 0 : Math.max(0.6, Math.min(100, v)));

      // 主进度条先按上一轮的位置画好，稍后（增量段先露出来）再过渡到新位置。
      // 这样刷新时是「先看见新增的那一小段，再滑过去」，而不是硬跳。
      const fill = el("div", "wbw-fill" + cls);
      fill.style.width = widthPct(fromShown) + "%";
      bar.append(fill);
      if (fromShown !== shown) {
        const to = widthPct(shown) + "%";
        // 延迟 420ms：让增量段先独立可见，再滑到终点（与 .wbw-fill 的过渡时长配合）
        (typeof setTimeout === "function" ? setTimeout : raf)(() => {
          // 先读一次 offsetWidth，逼浏览器认下初始宽度，过渡才会真的播出来
          void fill.offsetWidth;
          fill.style.width = to;
        }, 420);
      }

      // 增量那一段：叠在旧位置与新位置之间，前景色斜纹 + 半透明，
      // 从 0 展开、停一拍、再淡掉
      if (grew || shrank) {
        const lo = Math.min(fromShown, shown);
        const hi = Math.max(fromShown, shown);
        const seg = el("div", "wbw-fill-delta");
        seg.style.left = widthPct(lo) + "%";
        seg.style.width = Math.max(0.4, hi - lo) + "%";
        bar.append(seg);
      }

      // 百分比与进度条同一行：右侧那列宽度固定、数字右对齐，
      // 所以不管左边徽章是「已限流」还是「已重置」，所有卡片的百分比都对齐。
      const meter = el("div", "wbw-meter");
      // 颜色沿用进度条的判断：限流红、用得多橙。已重置是中性状态
      // （cls 为空），不该染成红的 —— 那不是出错，只是窗口翻篇了。
      const tone = cls.includes("full") ? " full" : cls.includes("hot") ? " hot" : "";
      // 不再区分「剩余视角用绿色」：两种视角都是同一套中性读数，
      // 只有吃紧（hot/full）时才上色
      const pctCls = "wbw-pct" + tone;
      const pctSpan = el("span", pctCls, shown.toFixed(1) + "%");
      // 百分比后面短暂标出这段新增，1.8 秒后自己淡掉
      if (grew || shrank) {
        pctSpan.append(
          el("span", "wbw-delta-num", (shift > 0 ? "+" : "−") + Math.abs(shift).toFixed(1) + "%"),
        );
      }
      meter.append(bar, pctSpan);
      box.append(meter);

      const grid = el("div", "wbw-grid");
      const cell = (label, value, cls) => {
        const c = el("div", "wbw-cell" + (cls ? " " + cls : ""));
        c.append(el("span", "wbw-k", label), el("span", "wbw-v", value));
        return c;
      };
      // 已重置的窗口没有进行中的用量：token 与积分都归零，否则会出现
      // 「已用 token 5000 万 / 0.0%」这种自相矛盾的读数。上次窗口用了多少
      // 是另一个问题，要看得改标签（「上次已用」），不能混在「已用」里。
      const usedShown = ended ? 0 : mode === "left" ? w.left : w.used;
      grid.append(
        cell(mode === "left" ? "剩余 token" : "已用 token", nfmt(usedShown), ended ? "wbw-muted" : ""),
        cell("上限", compact(w.cap)),
        cell("已用积分", ended || w.credits == null ? "—" : nfmt(w.credits)),
        // 窗口开始时恢复「上一个」的起点没有意义：已重置的窗口下一次使用才开窗
        cell(ended ? "上次开始" : "窗口开始", fmtTime(w.start)),
        // 拆成两格：合成一格时长文本会被列宽挤掉尾巴
        cell(ended ? "上次重置" : "下次重置", fmtTime(w.end), w.refused ? "wbw-warn" : ""),
        cell(ended ? "状态" : "距离重置", ended ? "等待首次使用" : until(w.end), w.refused ? "wbw-warn" : ""),
      );
      box.append(grid);
      // 额度走势：放在数值之后、卡片底部，展开时向下撑开，不挤压进度条
      box.append(chartBlock(acc, w, ended, tone));
    } else {
      box.append(el("p", "wbw-none", "无进行中窗口：该账号最近 24 小时内没有成功调用，或窗口尚未开始。"));
    }

    // 记下这一轮画到的位置，下一轮（30 秒后）拿它算增量
    prevState.set(acc.name, {
      start: w ? w.start : null,
      used: w ? w.used : null,
      mode,
      shown,
    });

    return box;
  }

  function render(data) {
    currentData = data;
    const list = $("list");
    list.textContent = "";
    const accs = data.accounts || [];
    if (!accs.length) {
      list.append(el("p", "wbw-empty", "没有读到 WorkBuddy 账号。确认已在 magpie 登录国内版账号。"));
    } else {
      for (const a of accs) list.append(card(a));
    }
    // 账号被删掉或改名后，别让旧状态一直留在表里
    const alive = new Set(accs.map((a) => a.name));
    for (const k of [...prevState.keys()]) if (!alive.has(k)) prevState.delete(k);

    // 这一轮刷新的结论（成功几个 / 仍限流几个 / 谁失败了）
    const sum = refreshSummary(data);
    const line = $("refreshLine");
    if (line) {
      if (sum) {
        line.textContent = sum.text;
        line.className = "wbw-refresh-line wbw-refresh-" + sum.tone;
        line.hidden = false;
      } else {
        line.textContent = "";
        line.hidden = true;
      }
    }
    // 清掉「忙」态要谨慎：刚点下按钮时，宿主还可能在 2 秒的轮询间隔里没读到
    // 信号（甚至刚被重载、正在重新 publish），这时 data.js 里 running 是 false、
    // last 也不是这次。若只看 running 就清，按钮会「点完立刻闪回可点」，
    // 用户会以为没生效而连点，进而多扣额度。
    //
    // 因此只在三种情况下清：
    //   1) 宿主明确报告这一轮已完成（id 是这次，且 finishedAt 有值）
    //   2) 宿主报告这一轮被中断（宿主在请求途中被重载）
    //   3) 兜底：提交后超过 BUSY_MAX_MS 仍无回音（宿主没开、或结果丢了）
    const r = data.refresh || {};
    const last = r.last && r.last.id ? r.last : null;
    const done = last && last.finishedAt > 0 ? last.id : "";
    const cut = r.interrupted ? r.interrupted.id : "";
    for (const [target, mine] of [...busy.entries()]) {
      if (mine.id === done || mine.id === cut || Date.now() - mine.at > BUSY_MAX_MS) {
        busy.delete(target);
      }
    }
    paintRefreshButtons();
    if (!busy.size) stopQuickPoll();

    const stamp = new Date(data.now || Date.now());
    const p = (x) => String(x).padStart(2, "0");
    $("updated").textContent =
      // 「重读」而不是「刷新」：这个每 30 秒的动作不发请求、不消耗额度，
      // 用「刷新」会让人以为它在刷窗口。
      `更新于 ${p(stamp.getHours())}:${p(stamp.getMinutes())}:${p(stamp.getSeconds())} · 本页可见时每 30 秒自动重读`;
    const note = $("note");
    note.textContent = "";
    note.style.display = "none";
    $("src").textContent = data.ledgerFile ? `账本：${data.ledgerFile}` : "未找到 usage.jsonl";
  }

  // 重新加载 data.js：加一个时间戳绕开缓存。
  // silent：短轮询期间宿主可能正在重载（写 options 会重载它），
  // 这时取不到 data.js 是正常的，不该在页面上闪一条红字。
  function load(silent) {
    const t = Date.now();
    // 自愈：某些 WebView 在 CSP 拦截、页面被销毁或宿主突然退出时，插入的
    // <script> 既不触发 onload 也不触发 onerror。那样 loadingScript 会永远
    // 停在 true，之后 30 秒轮询、切回页面、两个刷新按钮全都插不进 script，
    // 页面就静默失效了 —— 而页面上不会有任何提示（提示都写在事件回调里）。
    // 超过 8 秒没结果就当作上次那次没发生，放行这一次。
    if (loadingScript && t - loadingSince < 8000) return;
    loadingScript = true;
    loadingSince = t;
    let failed = false;
    const old = document.getElementById("wbw-data");
    if (old) old.remove();
    const s = document.createElement("script");
    s.id = "wbw-data";
    s.src = "data.js?t=" + Date.now();
    s.onload = () => {
      loadingScript = false;
      if (window.__WB24H__) render(window.__WB24H__);
      else if (!silent) fail("数据文件是空的：插件宿主可能还没运行起来。");
    };
    s.onerror = () => {
      loadingScript = false;
      failed = true;
      if (!silent) {
        fail("读不到 data.js：插件宿主还没写数据（打开本页会自动启动它，稍等再点刷新）。");
      }
    };
    document.head.append(s);
  }

  // 页面的可见性。magpie 的 bridge 会推 `visibility`（切到别的页面 / 切回来），
  // 另外页面被真正遮住或最小化时，document 的 visibilityState 也会变 —— 两条都听。
  //
  // 目的：只在「用户正看着这一页」时才每 30 秒刷新；离开就停，回来先立刻刷一次。
  // 这样后台不会空转，也不会让人看到一个停住不动的旧时间。
  let pageVisible = true;
  const nowVisible = () => pageVisible && document.visibilityState !== "hidden";

  // 进入页面要立刻刷一次，但两条可见性来源（bridge 的 onVisibility 与
  // document 的 visibilitychange）可能同时到达，magpie 从后台切回时两个都会响。
  // 去抖：1.5 秒内只认第一次，避免同一时刻重复加载 data.js。
  let lastShownAt = 0;
  function onShown() {
    const now = Date.now();
    const again = now - lastShownAt < 1500;
    lastShownAt = now;
    // 每次重新进入本页（从别的页面切回来、窗口被重新打开、从后台回到前台）：
    // 先立刻刷一次，别让人对着上一次的时间发呆；然后再按 30 秒节奏走。
    if (!again) load(true);
    restartTimer();
  }

  function onHidden() {
    stopTimer();
  }

  function restartTimer() {
    if (timer) clearInterval(timer);
    timer = null;
    if (!nowVisible()) return;
    timer = setInterval(() => {
      if (!nowVisible()) return; // 计时器万一在隐藏期间跑了，也别发请求
      load(true);
    }, POLL_MS);
  }

  function stopTimer() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function fail(msg) {
    const note = $("note");
    note.style.display = "";
    note.textContent = msg;
  }

  function start() {
    load();
    restartTimer();
  }

  // 页脚「说明」的展开/收起。
  //
  // 这几行（账本路径 + 两条口径说明）日常用不到，铺在最下面反而挡住视线，
  // 在 magpie 的视口里还常被切成半行。默认收起，想看再点开。
  // 复用图表那套 max-height 过渡，开合手感一致。
  function setupFoot() {
    const foot = $("foot");
    const btn = $("footToggle");
    const body = $("footBody");
    if (!foot || !btn || !body) return;
    let open = false;
    const apply = (next) => {
      open = next;
      foot.classList.toggle("collapsed", !open);
      btn.setAttribute("aria-expanded", open ? "true" : "false");
      setBodyOpen(body, open);
    };
    apply(false);
    btn.addEventListener("click", () => apply(!open));
  }

  // app.js 是 defer 加载的：执行到这里 DOM 已经解析完，不必等 load。
  // （挂在 load 上还有个坏处：自检的 DOM 桩不触发 load，页脚就永远
  // 初始化不了，测试会静默地测不到这段代码。）
  setupFoot();

  window.addEventListener("load", () => {
    const b = $("refresh");
    if (b) b.addEventListener("click", () => load());
    // 刷新窗口：给每个已知账号各发一条最小请求（串行，宿主侧有 1.2 秒间隔）
    const all = $("refreshAll");
    if (all) {
      paintRefreshButtons();
      all.addEventListener("click", () => {
        if (isBusy("*")) return;
        requestRefresh("*");
      });
    }
    // 已用 / 剩余 切换：点了就换模式并重画（数据还在 window.__WB24H__ 里）
    const t = $("toggleMode");
    if (t) {
      paintModeButton(t);
      t.addEventListener("click", () => {
        mode = mode === "used" ? "left" : "used";
        try {
          localStorage.setItem(MODE_KEY, mode);
        } catch {}
        paintModeButton(t);
        if (window.__WB24H__) render(window.__WB24H__);
        else load();
      });
    }
    // 打码开关：写回 magpie 用的同一个键，别处跟着变
    const m = $("toggleMask");
    if (m) {
      paintMaskButton();
      m.addEventListener("click", () => {
        masked = !masked;
        try {
          localStorage.setItem(MASK_KEY, masked ? "1" : "0");
        } catch {}
        paintMaskButton();
        if (window.__WB24H__) render(window.__WB24H__);
        else load();
      });
    }
    // bridge 的主题就绪后再绘制一次，确保颜色变量已注入
    if (typeof magpie !== "undefined" && magpie.ready && magpie.ready.then) {
      magpie.ready.then(() => load()).catch(() => {});
    }
    // bridge 的可见性推送：切到 magpie 别的页面时 visible=false，切回来 true
    if (typeof magpie !== "undefined" && magpie && typeof magpie.onVisibility === "function") {
      magpie.onVisibility((visible) => {
        pageVisible = visible !== false;
        if (pageVisible && document.visibilityState !== "hidden") onShown();
        else onHidden();
      });
      if (magpie.visible === false) pageVisible = false;
    }
    // 浏览器自身的可见性：窗口最小化、被切走
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") onHidden();
      else onShown();
    });
    start();
  });

  // 按钮显示「当前状态」：打码时是「账号：已打码」
  function paintMaskButton() {
    const btn = $("toggleMask");
    if (!btn) return;
    btn.textContent = masked ? "账号：已打码" : "账号：显示";
    btn.title = masked
      ? "点击显示真实账号名（与 magpie 设置 › 隐私 的「隐藏账号」同一个开关）"
      : "点击把账号名打码，方便截图（与 magpie 设置 › 隐私 的「隐藏账号」同一个开关）";
    btn.classList.toggle("on", masked);
  }

  // 按钮显示的是「切到什么」，还是「当前是什么」，这里用「当前」：
  // 已用模式显示「已用」，点击后切到剩余
  function paintModeButton(btn) {
    btn.textContent = mode === "used" ? "显示：已用" : "显示：剩余";
    btn.title = mode === "used" ? "点击切换为看剩余额度" : "点击切换为看已用额度";
  }

  // 只给自检用：把渲染函数暴露出来，页面里不影响任何行为
  if (typeof window !== "undefined") {
    window.__WB24H_RENDER__ = {
      card,
      render,
      fmtTime,
      until,
      dots,
      refreshSummary,
      cardRefreshNote,
      requestRefresh,
      get busy() {
        return [...busy.keys()];
      },
      clearBusy() {
        busy.clear();
      },
      get mode() {
        return mode;
      },
      set mode(v) {
        mode = v;
      },
      get masked() {
        return masked;
      },
      set masked(v) {
        masked = !!v;
      },
      // 可见性那条逻辑：隐藏时停表，回来立刻刷一次并重新计时
      onShown,
      onHidden,
      // 折线图开合：现在按账号名分别记。测试要能确定地设置初态，
      // 也能断言「点开一个不会连带别的」。
      get chartOpen() {
        return [...openSet];
      },
      setChartOpen(open) {
        // 清空名单：测试要能从一个确定的「全部收起」状态开始
        openSet.clear();
        if (open) for (const a of currentData?.accounts || []) openSet.add(a.name);
        persistOpen();
      },
      isChartOpen(name) {
        return openSet.has(name);
      },
      get pageVisible() {
        return pageVisible;
      },
      set pageVisible(v) {
        pageVisible = !!v;
      },
    };
  }
})();
