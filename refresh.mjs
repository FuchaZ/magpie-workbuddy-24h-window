// refresh.mjs —— 一键给某个账号发一条真实的 deepseek-v4.1-flash 请求。
//
// 为什么要走 magpie 的 gateway 而不是直连上游：
//   1. 只有经过 gateway 的请求才会写进 usage.jsonl，而本页的窗口推算正是读
//      那份账本 —— 直连上游能刷额度，但页面自己看不到任何变化。
//   2. 直连 copilot.tencent.com 需要完整复刻 WorkBuddy 客户端的请求头
//      （User-Agent / X-IDE-Type / X-Agent-Purpose …，缺一个就报 10085），
//      gateway 已经替我们做了这件事。
//   3. gateway 的 `X-Magpie-Account` 能把请求精确钉在某个账号上（实测），
//      这正是「给这个账号刷」需要的。
//
// 发的是什么：一条 max_tokens=1 的最小对话。它不改变窗口长度（窗口固定 24h，
// 从重置后第一条成功请求起算），但能造成三件有用的事：
//   - 已重置（ended）的账号：立刻开窗，开始 24h 计时；
//   - 已限流（refused）的账号：确认 reset 到底到没到（200 即已解锁，429 带新时间）；
//   - 进行中的账号：确认额度确实还能用。
//
// 全程只读凭据、不打印、不外传；网络请求只发往本机 gateway。

import { readFileSync } from "node:fs";
import { firstFile } from "./snapshot.mjs";
import { resetOf } from "./window.mjs";

export const REFRESH_MODEL = "workbuddy/deepseek-v4.1-flash";
export const TIMEOUT_MS = 120_000;
// 上游对同一账号有频率风控，批量刷新时每两个请求之间至少隔这么久
export const MIN_GAP_MS = 1200;

// ping 的提示词。保持极短：这是「用一次」而不是「问一句」。
// 不用空字符串，避免个别网关/上游把它当成坏请求。
export const PROMPT = "ok";

const DEFAULT_GATEWAY = "http://127.0.0.1:3425";

// gateway 地址：优先环境变量，其次 magpie 数据目录里的 gateway.json。
// gateway.json 的 addr 形如 "[::]:3425" / "0.0.0.0:3425" / "127.0.0.1:3425"，
// 后两种都换成 127.0.0.1 —— 我们要连的是本机。
export function gatewayUrl() {
  const explicit = String(process.env.MAGPIE_GATEWAY_URL || "").trim();
  if (explicit) {
    // 只接受 http(s) 的合法 URL。这里把值原样交给 fetch 之前先筛一遍：
    // 手滑写成 `htp://…` 只会得到一句 fetch 内部的 TypeError，而
    // `javascript:alert(1)` 之类更不该被当成地址。
    const ok = /^https?:\/\//i.test(explicit);
    if (ok) {
      try {
        const u = new URL(explicit);
        if (u.port === "" || isPort(u.port)) return explicit.replace(/\/+$/, "");
      } catch {}
    }
    return DEFAULT_GATEWAY;
  }

  const file = firstFile("gateway.json");
  if (file) {
    try {
      const addr = String(JSON.parse(readFileSync(file, "utf8"))?.addr || "").trim();
      // 只认「末尾是 :端口」的写法。旧正则 `/(\d+)\s*$/` 会把 "1.2.3.4"
      // 解析成端口 4、"myhost123" 解析成端口 123，然后连到一个鬼地址上。
      const m = /(?:\[[^\]]*\]|[^:]+):(\d{1,5})\s*$/.exec(addr);
      const port = m?.[1];
      if (port && isPort(port)) return `http://127.0.0.1:${port}`;
    } catch {}
  }
  return DEFAULT_GATEWAY;
}

// 端口必须落在 1–65535。`:0` 与 `70000` 都不是能连的地址。
function isPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535 && String(n) === String(p);
}

// 把账号名放进 HTTP 头：头字段只能装 ISO-8859-1，中文账号必须百分号编码。
// magpie 侧按 URL 解码还原；实测「浮槎.Z」「找不到r的尽头」编码后都能精确命中，
// 不编码则会被当成另一个（乱码）账号名。
const headerAccount = (name) => encodeURIComponent(String(name ?? ""));

/**
 * 给一个账号发一条最小请求。
 * @param {string} name   账号名（providerAccount，例如 "浮槎.Z"）
 * @param {object} [opts] { base, timeoutMs, model, prompt, gatewayKey }
 * @returns {Promise<{
 *   name: string, ok: boolean, at: number, ms: number,
 *   status?: number, kind?: "ok"|"refused"|"error"|"network"|"gateway",
 *   resetAt?: number|null, tokens?: number, credits?: number|null, error?: string
 * }>}
 */
export async function refreshAccount(name, opts = {}) {
  const base = (opts.base || gatewayUrl()).replace(/\/+$/, "");
  const timeoutMs = Number(opts.timeoutMs) || TIMEOUT_MS;
  const model = opts.model || REFRESH_MODEL;
  const at = Date.now();
  const t0 = Date.now();

  let res;
  try {
    res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // 桌面模式下本机请求无需 key；若用户开了强制网关密钥，可在选项里补。
        ...(opts.gatewayKey ? { Authorization: "Bearer " + opts.gatewayKey } : {}),
        "X-Magpie-Account": headerAccount(name),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: opts.prompt || PROMPT }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // fetch 只在连接层失败时才抛，而这里的地址只可能是本机 gateway：
    // ECONNREFUSED（没开）、ECONNRESET、DNS、URL 里的禁用端口、超时 —— 一律
    // 当成「gateway 不通」，给一句能照做的话，而不是把 TypeError 甩给用户。
    const cause = String(e?.cause?.code || e?.cause?.message || "");
    const why = String(e?.cause?.code || e?.cause?.message || e?.message || e);
    const timedOut = e?.name === "TimeoutError" || /timed? ?out/i.test(cause + why);
    const refused = /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|bad port/i.test(
      cause + why,
    );
    const gateway = timedOut || refused || e?.name === "TypeError";
    return {
      name,
      ok: false,
      at,
      ms: Date.now() - t0,
      kind: gateway ? "gateway" : "network",
      error: timedOut
        ? `gateway 没有在 ${Math.round(timeoutMs / 1000)} 秒内答复（${base}）。magpie 可能在忙，稍后再试。`
        : gateway
          ? `连不上 magpie 的 gateway（${base}）。先打开 magpie 再试。${why ? `（${why}）` : ""}`
          : `请求失败：${why}`,
    };
  }

  const ms = Date.now() - t0;
  const text = await res.text().catch(() => "");
  let env = null;
  try {
    env = JSON.parse(text);
  } catch {}

  // 文案统一截断。upstream 的错误体可能很大（实测 10MB 的错误页），而这段
  // 文案会被写进 data.js 与状态文件，再被页面渲染 —— 不截断等于把整块内容
  // 搬来搬去。`env.error.message` 与裸响应体走同一条规则，不留缺口。
  const clip = (s) => String(s ?? "").slice(0, 300);
  const pickMessage = () =>
    clip(env?.error?.message || env?.message || text) || res.statusText;

  // 429：官方额度/频率限制。文案里有 reset 时刻，直接交给 window.mjs 的解析器。
  if (res.status === 429) {
    const message = pickMessage();
    const e = resetOf({ err: message });
    return {
      name,
      ok: false,
      at,
      ms,
      status: 429,
      kind: "refused",
      resetAt: Number.isFinite(e) ? e : null,
      error: message,
    };
  }

  if (!res.ok) {
    const message = pickMessage();
    return {
      name,
      ok: false,
      at,
      ms,
      status: res.status,
      kind: "error",
      error: message,
    };
  }

  const usage = env?.usage || {};
  return {
    name,
    ok: true,
    at,
    ms,
    status: res.status,
    kind: "ok",
    // 这次请求实际花掉多少（与账本同一口径：in + cache_read + out）
    tokens:
      (Number(usage.prompt_tokens) || 0) +
      (Number(usage.prompt_tokens_details?.cached_tokens) || 0) +
      (Number(usage.completion_tokens) || 0),
    credits: typeof env?.credits === "number" ? env.credits : null,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 串行刷新一批账号：上游有频率风控，任意两次调用间隔 gapMs。
 * @param {string[]} names
 * @param {object} [opts] { base, gatewayKey, gapMs, onOne }
 * @returns {Promise<object[]>}
 */
export async function refreshMany(names, opts = {}) {
  const list = [...new Set((names || []).map((n) => String(n ?? "").trim()).filter(Boolean))];
  const gap = Number.isFinite(opts.gapMs) ? opts.gapMs : MIN_GAP_MS;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const r = await refreshAccount(list[i], opts);
    out.push(r);
    if (opts.onOne) {
      try {
        opts.onOne(r);
      } catch {}
    }
    if (i < list.length - 1 && gap > 0) await sleep(gap);
  }
  return out;
}
