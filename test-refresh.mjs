// test-refresh.mjs —— 一键刷新的回归测试。
//
//   node test-refresh.mjs
//
// 全程不碰真实 gateway、不碰真实账本：本地起一个假 gateway，
// 用临时目录当 magpie 数据目录（plugins.json + 状态文件都放那里）。
//
// 覆盖：
//   - 中文账号名必须百分号编码进 X-Magpie-Account（裸中文在 fetch 里会直接抛）
//   - 200 → ok + 记账口径 token 数
//   - 429 → refused + 解析出官方 reset 时刻
//   - 其它状态码 → error
//   - gateway 没开 → kind=gateway，且给出可读的话
//   - refreshMany：去重、串行、间隔
//   - 信号去重：同一个 refreshId 只执行一次；跨进程靠状态文件也认得出
//   - consumeRefresh：结果写进 data.js
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "wb24h-refresh-"));
mkdirSync(join(dir, "page"), { recursive: true });
process.env.MAGPIE_CONFIG_DIR = dir;
process.env.MAGPIE_GATEWAY_URL = "http://127.0.0.1:1"; // 给一个必然连不上的，测试里再覆盖

const { refreshAccount, refreshMany, gatewayUrl } = await import("./refresh.mjs");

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

// ---- 假 gateway -----------------------------------------------------------
// 每个账号名配一个固定答复；顺便记录收到的请求，供断言用。
const seen = [];
const script = new Map(); // account -> { status, body }

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const raw = String(req.headers["x-magpie-account"] ?? "");
    // 用 URL 解码还原账号名：不编码的中文根本走不到这里（fetch 会先抛）
    let account = raw;
    try {
      account = decodeURIComponent(raw);
    } catch {}
    seen.push({ account, raw, at: Date.now(), body });
    const r = script.get(account) || { status: 500, body: { error: { message: "unscripted" } } };
    res.writeHead(r.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(r.body));
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- 1. 中文账号名 ---------------------------------------------------------
script.set("浮槎.Z", {
  status: 200,
  body: {
    choices: [{ message: { content: "ok" } }],
    usage: {
      prompt_tokens: 12,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 100 },
    },
  },
});
{
  const r = await refreshAccount("浮槎.Z", { base, timeoutMs: 5000 });
  eq("中文账号名能发出（百分号编码）", seen.length === 1 && seen[0].account === "浮槎.Z", JSON.stringify(seen[0]));
  eq("编码后的头不含裸中文", seen[0].raw === encodeURIComponent("浮槎.Z"), seen[0].raw);
  eq("200 → ok", r.ok === true && r.kind === "ok" && r.status === 200, JSON.stringify(r));
  eq("token 按 in+cache_read+out 记", r.tokens === 12 + 100 + 1, String(r.tokens));
  const sent = JSON.parse(seen[0].body);
  eq("请求只花 1 个输出 token", sent.max_tokens === 1, seen[0].body);
  eq("模型是 deepseek-v4.1-flash", sent.model === "workbuddy/deepseek-v4.1-flash", sent.model);
}

// ---- 2. 429：解析官方 reset ------------------------------------------------
script.set("166****2114", {
  status: 429,
  body: {
    error: {
      message:
        "WorkBuddy: 您的使用量已超出频率限制，将在 2026-12-02 09:11:26 UTC+8 重置，您也可以切换其他模型继续使用。",
    },
  },
});
{
  const r = await refreshAccount("166****2114", { base, timeoutMs: 5000 });
  const want = Date.parse("2026-12-02T09:11:26+08:00");
  eq("429 → refused", r.ok === false && r.kind === "refused" && r.status === 429, JSON.stringify(r));
  eq("429 解析出 reset 时刻", r.resetAt === want, `${r.resetAt} vs ${want}`);
  eq("429 的错误文案保留原文", /09:11:26/.test(r.error || ""), r.error);
}

// ---- 2b. magpie 本地短路的 429：英文文案带完整偏移 -------------------------
// gateway 发现账号仍被限流时不会打上游，直接拿自己记的 reset 返回 429。
// 这种文案（rests until 2026-12-02T09:11:26+08:00）不认就会丢掉重置时间。
script.set("177****9414", {
  status: 429,
  body: {
    error: {
      message:
        "X-Magpie-Account: workbuddy rests until 2026-12-02T09:11:26+08:00 (quota); no other account is tried in its place",
    },
  },
});
{
  const r = await refreshAccount("177****9414", { base, timeoutMs: 5000 });
  const want = Date.parse("2026-12-02T09:11:26+08:00");
  eq("本地短路的 429 也解析出 reset", r.resetAt === want, `${r.resetAt} vs ${want}`);
  eq("本地短路的 429 仍是 refused", r.kind === "refused", String(r.kind));
}

// ---- 3. 其它错误码 ---------------------------------------------------------
script.set("@", { status: 400, body: { error: { message: "bad model" } } });
{
  const r = await refreshAccount("@", { base, timeoutMs: 5000 });
  eq("400 → error", r.ok === false && r.kind === "error" && r.status === 400, JSON.stringify(r));
}

// ---- 4. gateway 没开 -------------------------------------------------------
{
  const r = await refreshAccount("浮槎.Z", { base: "http://127.0.0.1:1", timeoutMs: 1500 });
  eq("连不上 → kind=gateway", r.ok === false && r.kind === "gateway", JSON.stringify(r));
  eq("连不上时给出可读提示", /gateway/.test(r.error || ""), r.error);
}

// ---- 5. refreshMany：去重、串行、间隔 --------------------------------------
{
  seen.length = 0;
  const gap = 120;
  const t0 = Date.now();
  const out = await refreshMany(["浮槎.Z", "浮槎.Z", "166****2114", " "], { base, gapMs: gap });
  const spent = Date.now() - t0;
  eq("refreshMany 去重后发 2 条", out.length === 2 && seen.length === 2, `${out.length}/${seen.length}`);
  eq("refreshMany 串行且留出间隔", spent >= gap - 20, `${spent}ms`);
  eq("refreshMany 首次是 200、其次是 429", out[0].ok === true && out[1].kind === "refused", JSON.stringify(out.map((r) => r.kind)));
}

// ---- 6. gatewayUrl 读 gateway.json 的端口 ---------------------------------
{
  writeFileSync(
    join(dir, "gateway.json"),
    JSON.stringify({ addr: "[::]:3425", pid: 1 }),
  );
  delete process.env.MAGPIE_GATEWAY_URL;
  eq("gateway.json 的 [::]:端口 → 127.0.0.1", gatewayUrl() === "http://127.0.0.1:3425", gatewayUrl());
  writeFileSync(join(dir, "gateway.json"), JSON.stringify({ addr: "0.0.0.0:4567" }));
  eq("0.0.0.0:端口 也落到 127.0.0.1", gatewayUrl() === "http://127.0.0.1:4567", gatewayUrl());
  rmSync(join(dir, "gateway.json"));
  eq("没有 gateway.json 时用默认端口", gatewayUrl() === "http://127.0.0.1:3425", gatewayUrl());
}

// ---- 7. 信号消费：同一个 refreshId 只执行一次 ------------------------------
// publish.mjs 里的 DATA_FILE 指向插件目录；这里用真实模块，data.js 会写到
// 插件目录下 —— 为此先把 page/data.js 备份，测完还原。
const dataPath = join(process.cwd(), "page", "data.js");
let backup = null;
try {
  backup = readFileSync(dataPath, "utf8");
} catch {}
{
  const { consumeRefresh } = await import("./publish.mjs");
  const pluginsJson = join(dir, "plugins.json");
  const withSignal = (id, target = "浮槎.Z") =>
    writeFileSync(
      pluginsJson,
      JSON.stringify({
        plugins: [
          {
            spec: "github:FuchaZ/magpie-workbuddy-24h-window",
            options: { refreshId: id, refreshTarget: target, refreshAt: String(Date.now()) },
          },
        ],
      }),
    );

  withSignal("sig-1");
  const first = await consumeRefresh({ gapMs: 0 });
  eq("新信号会被执行", !!first && first.results.length === 1, JSON.stringify(first));

  const second = await consumeRefresh({ gapMs: 0 }); // 同 id 再轮询
  eq("同一个 refreshId 不重复执行", second === null, JSON.stringify(second));

  withSignal("sig-2");
  const third = await consumeRefresh({ gapMs: 0 });
  eq("换了 refreshId 才再执行", !!third && third.results.length === 1, JSON.stringify(third));

  // 跨进程：清空内存里的 seen 只能靠重新 import —— 用状态文件判断即可
  const st = JSON.parse(readFileSync(join(dir, ".wb24h-window-state.json"), "utf8"));
  eq("状态文件记下了最后一个 handled", st.handled === "sig-2", JSON.stringify(st));
  eq("状态文件里有这次的结果", Array.isArray(st.results) && st.results.length === 1, JSON.stringify(st.results));

  // data.js 里应该带上刷新结果
  const js = readFileSync(dataPath, "utf8");
  const json = JSON.parse(js.slice(js.indexOf("{"), js.lastIndexOf(";")));
  eq("data.js 带 refresh 段", !!json.refresh && !!json.refresh.last, Object.keys(json.refresh || {}).join(","));
  eq("data.js 里是这次的结果", json.refresh.last.id === "sig-2", json.refresh.last.id);

  // 全部刷新：target 写 *
  withSignal("sig-all", "*");
  const all = await consumeRefresh({ gapMs: 0 });
  eq("全部刷新的信号会落到 __all__", !!all && all.target === "__all__", JSON.stringify(all && all.target));
  eq("全部刷新在空账号表下也不报错", !!all && Array.isArray(all.results), JSON.stringify(all && all.results));
}

// 还原 data.js
if (backup != null) writeFileSync(dataPath, backup, "utf8");
else rmSync(dataPath, { force: true });

server.close();
console.log(`\n${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
