// 性能微基准：本地回环确定性对比各核心路径真实延迟（P50 / P90 / Max）
// 用法: node relay/bench-bridge.mjs
import http from "node:http";
import { Rpc } from "../skills/agent-browser-bridge/scripts/lib/bridge.mjs";

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}
function stats(name, samples) {
  const sum = samples.reduce((a, b) => a + b, 0);
  console.log(
    name.padEnd(30),
    `n=${String(samples.length).padEnd(3)}`,
    `p50=${pct(samples, 0.5).toFixed(2).padStart(7)}ms`,
    `p90=${pct(samples, 0.9).toFixed(2).padStart(7)}ms`,
    `max=${Math.max(...samples).toFixed(2).padStart(7)}ms`,
    `avg=${(sum / samples.length).toFixed(2).padStart(7)}ms`
  );
}
async function measure(n, fn) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn(i);
    out.push(performance.now() - t0);
  }
  return out;
}

const rows = Array.from({ length: 400 }, (_, i) =>
  `<div class="card"><a href="#${i}">Item ${i}</a><button id="b${i}">Btn ${i}</button><span>text content ${i}</span></div>`
).join("");
const HTML_NORMAL = `<!doctype html><html><head><title>Bench</title></head><body><main><h1>Benchmark</h1><p>This is a deterministic local page with enough readable text content to pass threshold checks cleanly.</p><input id="inp" type="text">${rows}</main></body></html>`;
const HTML_CSP = `<!doctype html><html><head><title>CSP</title></head><body><main><h1>Strict CSP</h1><p>Strict CSP benchmark body text content.</p></main></body></html>`;

const srv = http.createServer((req, res) => {
  if (req.url.startsWith("/csp")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "script-src 'self'" });
    res.end(HTML_CSP);
  } else {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML_NORMAL);
  }
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const urlNormal = `http://127.0.0.1:${port}/`;
const urlCsp = `http://127.0.0.1:${port}/csp`;

const rpcHttp = new Rpc({ agentId: `bench-http-${process.pid}`, agentName: "BenchHttp", transport: "http" });
const rpcWs = new Rpc({ agentId: `bench-ws-${process.pid}`, agentName: "BenchWs", transport: "ws" });
const createdTabs = [];

try {
  // 预热 WS 与 reader tab 池
  await rpcWs.call("bridge.ping", { t: 1 });
  const tabNormal = (await rpcHttp.call("tabs.create", { url: urlNormal, active: false })).tab.id;
  createdTabs.push(tabNormal);
  const tabCsp = (await rpcHttp.call("tabs.create", { url: urlCsp, active: false })).tab.id;
  createdTabs.push(tabCsp);

  const readySamples = await measure(1, () => rpcHttp.call("page.waitForReady", { tabId: tabNormal, timeoutMs: 10000 }));
  await rpcHttp.call("page.waitForReady", { tabId: tabCsp, timeoutMs: 10000 });
  await rpcHttp.call("tabs.prepare", { tabId: tabNormal });

  const pingHttp = await measure(20, (i) => rpcHttp.call("bridge.ping", { t: i }));
  const pingWs = await measure(20, (i) => rpcWs.call("bridge.ping", { t: i }));
  const clickDom = await measure(10, () => rpcHttp.call("page.click", { tabId: tabNormal, selector: "#b0" }));
  const evalNorm = await measure(15, () => rpcHttp.call("page.evaluate", { tabId: tabNormal, expression: "1+1" }));
  // 第 1 次触发 CSP 记忆，后 10 次直接走缓存 CDP
  await rpcHttp.call("page.evaluate", { tabId: tabCsp, expression: "1+1" });
  const evalCsp = await measure(10, () => rpcHttp.call("page.evaluate", { tabId: tabCsp, expression: "1+1" }));
  const evalCdp = await measure(15, () => rpcHttp.call("page.evalCdp", { tabId: tabNormal, expression: "1+1" }));
  const snapCompact = await measure(10, () => rpcHttp.call("page.snapshot", { tabId: tabNormal, mode: "compact" }));
  // page.read 默认关闭（创建 → 读取 → 真实关闭）
  const readDefault = await measure(5, (i) => rpcHttp.readPage(`${urlNormal}?r=${i}`));
  // evalCdp 紧接 tabs.close 成对关闭延迟
  const cdpClose = await measure(10, async () => {
    const id = (await rpcHttp.call("tabs.create", { url: urlNormal, active: false })).tab.id;
    await rpcHttp.call("page.waitForReady", { tabId: id, timeoutMs: 10000 });
    await rpcHttp.call("page.evalCdp", { tabId: id, expression: "1+1" });
    await rpcHttp.call("tabs.close", { tabId: id });
  });
  const batch10 = await measure(5, () => rpcWs.batch(tabNormal, Array.from({ length: 10 }, (_, i) => ({
    method: i % 2 === 0 ? "page.click" : "page.evaluate",
    params: i % 2 === 0 ? { selector: "#b0" } : { expression: "1+1" },
  }))));

  console.log("=== Agent Browser Bridge 性能微基准 ===");
  stats("bridge.ping (HTTP Keep-Alive)", pingHttp);
  stats("bridge.ping (WS /bridge)", pingWs);
  stats("page.waitForReady (local)", readySamples);
  stats("page.click (background DOM)", clickDom);
  stats("page.evaluate (normal)", evalNorm);
  stats("page.evaluate (CSP cached)", evalCsp);
  stats("page.evalCdp (single)", evalCdp);
  stats("page.snapshot (compact 400)", snapCompact);
  stats("page.read (default close)", readDefault);
  stats("evalCdp + tabs.close (pair)", cdpClose);
  stats("bridge.batch (10 steps WS)", batch10);
} finally {
  for (const id of createdTabs) await rpcHttp.closeQuietly(id);
  await rpcHttp.cleanup();
  await rpcWs.cleanup();
  if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
  srv.close();
}
