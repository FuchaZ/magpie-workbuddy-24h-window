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
    const box = el("section", "wbw-card");
    const top = el("div", "wbw-card-top");

    const left = el("div", "wbw-card-id");
    left.append(el("span", "wbw-name", showName(acc.name)));
    if (!acc.known) left.append(el("span", "wbw-badge wbw-badge-warn", "不在登录表"));
    if (w && w.refused) left.append(el("span", "wbw-badge wbw-badge-full", "已限流"));
    top.append(left);

    // 百分比与进度条都跟着 mode 走：已用看用了多少，剩余看还剩多少
    const pct = w ? (mode === "left" ? Math.max(0, 100 - w.pct) : w.pct) : 0;
    if (w) {
      top.append(el("span", "wbw-pct" + (mode === "left" ? " wbw-pct-left" : ""), pct.toFixed(1) + "%"));
    } else {
      top.append(el("span", "wbw-pct wbw-muted", "无进行中窗口"));
    }
    box.append(top);

    if (w) {
      const bar = el("div", "wbw-bar");
      const cls =
        mode === "left"
          ? w.pct >= 99.5
            ? " full"
            : pct <= 20
              ? " hot"
              : ""
          : w.refused
            ? " full"
            : w.pct >= 80
              ? " hot"
              : "";
      const fill = el("div", "wbw-fill" + cls);
      fill.style.width = Math.max(0.6, Math.min(100, pct)) + "%";
      bar.append(fill);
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
        cell("窗口开始", fmtTime(w.start)),
        // 拆成两格：合成一格时长文本会被列宽挤掉尾巴
        cell("下次重置", fmtTime(w.end), w.refused ? "wbw-warn" : ""),
        cell("距离重置", until(w.end), w.refused ? "wbw-warn" : ""),
      );
      box.append(grid);
    } else {
      box.append(el("p", "wbw-none", "该账号最近 24 小时内没有成功调用，或窗口尚未开始。"));
    }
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
