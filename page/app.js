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

  function card(acc) {
    const w = acc.window;
    // 窗口是否已经重置过：快照里明确算了（ended），或者快照本身过期了
    // （宿主没在写、页面拿到了旧 data.js）而窗口终点已过、官方也不再限流。
    // 后者用浏览器时间兜底，避免「重置时间已过、进度条还满着」。
    const stale = !!w && !w.ended && !w.refused && w.end <= Date.now();
    const ended = !!w && (w.ended || stale);

    const box = el("section", "wbw-card");
    const top = el("div", "wbw-card-top");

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

    if (w) {
      const span = el("span", "wbw-pct" + (mode === "left" ? " wbw-pct-left" : ""), shown.toFixed(1) + "%");
      // 百分比后面短暂标出这段新增，1.5 秒后自己淡掉
      if (grew || shrank) {
        span.append(
          el("span", "wbw-delta-num", (shift > 0 ? "+" : "−") + Math.abs(shift).toFixed(1) + "%"),
        );
      }
      top.append(span);
    } else {
      top.append(el("span", "wbw-pct wbw-muted", "无进行中窗口"));
    }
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

      box.append(bar);

      const grid = el("div", "wbw-grid");
      const cell = (label, value, cls) => {
        const c = el("div", "wbw-cell" + (cls ? " " + cls : ""));
        c.append(el("span", "wbw-k", label), el("span", "wbw-v", value));
        return c;
      };
      grid.append(
        cell(mode === "left" ? "剩余 token" : "已用 token", nfmt(mode === "left" ? w.left : w.used)),
        cell("上限", compact(w.cap)),
        cell("已用积分", w.credits == null ? "—" : nfmt(w.credits)),
        // 窗口开始时恢复「上一个」的起点没有意义：已重置的窗口下一次使用才开窗
        cell(ended ? "上次开始" : "窗口开始", fmtTime(w.start)),
        // 拆成两格：合成一格时长文本会被列宽挤掉尾巴
        cell(ended ? "上次重置" : "下次重置", fmtTime(w.end), w.refused ? "wbw-warn" : ""),
        cell(ended ? "状态" : "距离重置", ended ? "等待首次使用" : until(w.end), w.refused ? "wbw-warn" : ""),
      );
      box.append(grid);
    } else {
      box.append(el("p", "wbw-none", "该账号最近 24 小时内没有成功调用，或窗口尚未开始。"));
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
    const stamp = new Date(data.now || Date.now());
    const p = (x) => String(x).padStart(2, "0");
    $("updated").textContent =
      `更新于 ${p(stamp.getHours())}:${p(stamp.getMinutes())}:${p(stamp.getSeconds())} · 每 30 秒自动刷新`;
    const note = $("note");
    note.textContent = "";
    note.style.display = "none";
    $("src").textContent = data.ledgerFile ? `账本：${data.ledgerFile}` : "未找到 usage.jsonl";
  }

  // 重新加载 data.js：加一个时间戳绕开缓存
  function load() {
    if (loadingScript) return;
    loadingScript = true;
    const old = document.getElementById("wbw-data");
    if (old) old.remove();
    const s = document.createElement("script");
    s.id = "wbw-data";
    s.src = "data.js?t=" + Date.now();
    s.onload = () => {
      loadingScript = false;
      if (window.__WB24H__) render(window.__WB24H__);
      else fail("数据文件是空的：插件宿主可能还没运行起来。");
    };
    s.onerror = () => {
      loadingScript = false;
      fail("读不到 data.js：插件宿主还没写数据（打开本页会自动启动它，稍等再点刷新）。");
    };
    document.head.append(s);
  }

  function fail(msg) {
    const note = $("note");
    note.style.display = "";
    note.textContent = msg;
  }

  function start() {
    load();
    if (timer) clearInterval(timer);
    timer = setInterval(load, POLL_MS);
  }

  window.addEventListener("load", () => {
    const b = $("refresh");
    if (b) b.addEventListener("click", load);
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
    };
  }
})();
