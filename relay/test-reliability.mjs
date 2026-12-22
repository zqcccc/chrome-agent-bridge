// 稳定性专项测试（离线协议隔离 + 真机故障注入）
// 用法: node relay/test-reliability.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { decodeFrame, OPCODE } from "./ws-server.js";
import { Rpc } from "../skills/agent-browser-bridge/scripts/lib/bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST_JS = path.join(__dirname, "host.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` -> ${extra}` : ""}`); }
};

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function wsConnect(port, pathname, token) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `GET ${pathname}?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let done = false, buf = Buffer.alloc(0);
    const waiters = [], queue = [];
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!done) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString();
        buf = buf.subarray(idx + 4);
        done = true;
        if (!head.includes("101")) { sock.destroy(); return reject(new Error(head)); }
        resolve(client);
      }
      for (;;) {
        const f = decodeFrame(buf);
        if (f.need !== undefined) break;
        buf = buf.subarray(f.consumed);
        if (f.opcode === OPCODE.TEXT) {
          const obj = JSON.parse(f.payload.toString("utf8"));
          if (waiters.length) waiters.shift()(obj);
          else queue.push(obj);
        } else if (f.opcode === OPCODE.CLOSE) {
          while (waiters.length) waiters.shift()(null);
          sock.destroy();
        }
      }
    });
    sock.on("error", () => { while (waiters.length) waiters.shift()(null); });
    const client = {
      send(obj) {
        const data = Buffer.from(JSON.stringify(obj), "utf8");
        const mask = crypto.randomBytes(4);
        const masked = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
        const header = data.length < 126
          ? Buffer.from([0x81, 0x80 | data.length])
          : (() => { const b = Buffer.alloc(4); b[0] = 0x81; b[1] = 0x80 | 126; b.writeUInt16BE(data.length, 2); return b; })();
        sock.write(Buffer.concat([header, mask, masked]));
      },
      next() {
        if (queue.length) return Promise.resolve(queue.shift());
        return new Promise((res) => waiters.push(res));
      },
      close() { sock.destroy(); },
    };
  });
}

async function runOffline() {
  console.log("== 1. 离线可靠性：并发取消隔离、控制直通与 Deadline/Cancel ==");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rel-"));
  const port = await pickFreePort();
  const token = crypto.randomBytes(24).toString("hex");
  const child = spawn(process.execPath, [HOST_JS, "--standalone", "--port", String(port)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, AGENT_BRIDGE_PORT: String(port), AGENT_BRIDGE_TOKEN: token },
  });
  try {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/status`);
        if (r.ok) break;
      } catch {}
      await sleep(80);
    }
    const ext = await wsConnect(port, "/agent", token);
    await ext.next(); // hello
    ext.send({ type: "hello", version: "0.3.15", capabilities: ["rpc.cancel"] });
    const received = [];
    let holdFirstResolve = null;
    (async () => {
      for (;;) {
        const msg = await ext.next();
        if (!msg) break;
        received.push(msg);
        if (msg.type === "event") continue;
        if (msg.method === "page.waitForReady") {
          new Promise((r) => { holdFirstResolve = r; }).then(() => {
            ext.send({ id: msg.id, ok: true, result: { ok: true } });
          });
        } else if (msg.method === "tabs.close") {
          ext.send({ id: msg.id, ok: true, result: { ok: true } });
        } else if (msg.method === "page.snapshot") {
          ext.send({ id: msg.id, ok: true, result: { mode: "compact" } });
        }
      }
    })();

    // 1a. 同 agentId 并发两请求，中断第 1 个 HTTP 连接不得误杀第 2 个
    const req1 = http.request({
      host: "127.0.0.1", port, path: "/rpc", method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Agent-Id": "same-agent" },
    }, () => {});
    req1.on("error", () => {});
    req1.end(JSON.stringify({ method: "page.waitForReady", params: { tabId: 10 }, timeoutMs: 5000 }));
    await sleep(60);

    const p2 = fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Agent-Id": "same-agent" },
      body: JSON.stringify({ method: "page.snapshot", params: { tabId: 10 }, timeoutMs: 5000 }),
    }).then((r) => r.json());
    await sleep(60);

    // 主动断开 req1
    req1.destroy();
    await sleep(60);
    // req1 已经派发出去，应向扩展发送 rpc.cancel
    const cancelEv = received.find((m) => m.type === "event" && m.event === "rpc.cancel");
    t("客户端断开已派发请求时下发 rpc.cancel", !!cancelEv);
    const firstReq = received.find((m) => m.method === "page.waitForReady");
    t("派发给扩展的请求携带 deadlineMs", firstReq && typeof firstReq.deadlineMs === "number" && firstReq.deadlineMs > 0);

    // 释放第一个，p2 不得被误杀
    if (holdFirstResolve) holdFirstResolve();
    const res2 = await p2;
    t("同 agentId 断开 req1 未误杀并发排队中的 req2", res2 && res2.ok === true, JSON.stringify(res2));

    // 1b. 控制命令 tabs.close 绕过慢队列直通，并取消队列中未派发请求
    let slowHold = null;
    const ext2 = await (async () => { ext.close(); return await wsConnect(port, "/agent", token); })();
    await ext2.next(); // hello
    const rec2 = [];
    (async () => {
      for (;;) {
        const msg = await ext2.next();
        if (!msg) break;
        rec2.push(msg);
        if (msg.type === "event") continue;
        if (msg.method === "page.navigate") {
          new Promise((r) => { slowHold = r; }).then(() => {
            ext2.send({ id: msg.id, ok: true, result: {} });
          });
        } else {
          ext2.send({ id: msg.id, ok: true, result: { ok: true } });
        }
      }
    })();

    const pSlow = fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: "page.navigate", params: { tabId: 20, url: "https://example.com" }, timeoutMs: 5000 }),
    }).then((r) => r.json());
    await sleep(60);
    const pQueued = fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: "page.click", params: { tabId: 20, selector: "#a" }, timeoutMs: 5000 }),
    }).then((r) => r.json());
    await sleep(60);

    const t0 = performance.now();
    const closeRes = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: "tabs.close", params: { tabId: 20 }, timeoutMs: 5000 }),
    }).then((r) => r.json());
    const closeMs = performance.now() - t0;
    t("tabs.close 不被慢导航队头阻塞 (<100ms)", closeRes.ok === true && closeMs < 100, `${closeMs.toFixed(1)}ms`);

    const queuedRes = await pQueued;
    t("tabs.close 取消同 tab 排队中的未派发请求 (TAB_GONE)", queuedRes.ok === false && queuedRes.error.code === "TAB_GONE", JSON.stringify(queuedRes));
    if (slowHold) slowHold();
    await pSlow;
    ext2.close();
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function runLive() {
  console.log("\n== 2. 真机可靠性：ERROR_PAGE、内滚容器、bridge.batch ==");
  const rpc = new Rpc({ agentId: `rel-live-${process.pid}`, agentName: "RelLive" });
  const closedPort = await pickFreePort();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>ScrollBox</title>
    <style>html,body{margin:0;height:100%;overflow:hidden}#box{height:300px;overflow-y:auto}#inner{height:900px}</style>
    <button id="btn" onclick="window.__c=(window.__c||0)+1">Go</button>
    <button id="btn-hidden"><style>.h{color:red}</style><span style="display:none">SECRET</span>VisibleBtn</button>
    <div id="ce" contenteditable="plaintext-only">EditMe</div>
    <div id="box"><div id="inner">content</div></div>
    <script>
      const box = document.getElementById('box');
      const inner = document.getElementById('inner');
      box.addEventListener('scroll', () => {
        if (box.scrollTop > 100) inner.style.height = Math.max(inner.offsetHeight, box.scrollTop + 900) + 'px';
      });
    </script>`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/`;
  const createdTabs = [];
  try {
    // 2a. 错误页快速失败，不触发 13s 解冻
    const errTab = (await rpc.call("tabs.create", { url: `http://127.0.0.1:${closedPort}/`, active: false })).tab.id;
    createdTabs.push(errTab);
    await sleep(600);
    const t0 = performance.now();
    let errCode = null;
    try { await rpc.call("page.evaluate", { tabId: errTab, expression: "1+1" }, 15000); }
    catch (e) { errCode = e.code; }
    const ms = performance.now() - t0;
    t("Chrome 错误页快速返回 ERROR_PAGE (<500ms)", errCode === "ERROR_PAGE" && ms < 500, `code=${errCode} ms=${ms.toFixed(1)}`);

    // 2a-2. 错误页 tabs.prepare 后不污染 brokenTabs，第二次 evaluate 仍返回 ERROR_PAGE
    const callErr = async (fn) => {
      const s = performance.now();
      try { await fn(); return { code: null, ms: performance.now() - s }; }
      catch (e) { return { code: e.code, ms: performance.now() - s }; }
    };
    const rPrep = await callErr(() => rpc.call("tabs.prepare", { tabId: errTab }, 15000));
    const rEval2 = await callErr(() => rpc.call("page.evaluate", { tabId: errTab, expression: "1+1" }, 15000));
    t(
      "错误页 tabs.prepare 后不污染 brokenTabs（均快速返回 ERROR_PAGE）",
      rPrep.code === "ERROR_PAGE" && rPrep.ms < 500 && rEval2.code === "ERROR_PAGE" && rEval2.ms < 500,
      `prepare=${rPrep.code}/${rPrep.ms.toFixed(1)}ms eval2=${rEval2.code}/${rEval2.ms.toFixed(1)}ms`
    );

    // 2b. SPA 内滚容器识别 + 提前返回（先用 scrollLoad 验证自动识别内滚容器并激活后增长）
    const scTab = (await rpc.call("tabs.create", { url: baseUrl, active: false })).tab.id;
    createdTabs.push(scTab);
    await rpc.call("page.waitForReady", { tabId: scTab, timeoutMs: 10000 });
    const sr = await rpc.scrollLoad(scTab, { direction: "down", expectGrowth: true, settleMs: 800 });
    t("SPA 内滚容器不误报 SCROLL_STALLED 且检测到增长", sr.checked === true && sr.moved === true && sr.grew === true && sr.heightAfter > sr.heightBefore, JSON.stringify(sr));

    // 2c. bridge.batch 单往返执行 4 步
    const br = await rpc.batch(scTab, [
      { method: "page.evaluate", params: { expression: "10+20" } },
      { method: "page.click", params: { selector: "#btn" } },
      { method: "page.evaluate", params: { expression: "window.__c" } },
      { method: "page.snapshot", params: { mode: "compact" } },
    ]);
    t("bridge.batch 4 步全部成功且值正确", br.ok === true && br.completed === 4 && br.results[0].result.result === 30 && br.results[2].result.result >= 1 && br.results[3].result.elementCount >= 1, JSON.stringify(br));

    // 2d. content.js 快照不泄露隐藏文本且包含 contenteditable="plaintext-only"
    const snapRes = await rpc.call("page.snapshot", { tabId: scTab, mode: "compact" });
    const snapText = String(snapRes.compact || snapRes.snapshot || "");
    t(
      "content.js 快照不含隐藏/style 文本且含 plaintext-only 元素",
      snapText.includes("VisibleBtn") && snapText.includes("EditMe") && !snapText.includes("color:red") && !snapText.includes("SECRET"),
      snapText.slice(0, 300)
    );

    // 2e. page.read 默认真实关闭（无 about:blank 滞留）
    const readRes = await rpc.readPage(baseUrl);
    let afterCloseCode = null;
    try { await rpc.call("tabs.get", { tabId: readRes.tabId }); }
    catch (e) { afterCloseCode = e.code; }
    t(
      "page.read 默认真实关闭 tab（tabs.get 返回 TAB_GONE）",
      readRes.closed === true && afterCloseCode === "TAB_GONE",
      `closed=${readRes.closed} tabId=${readRes.tabId} afterClose=${afterCloseCode}`
    );

    // 2f. page.read(keepOpen) -> evalCdp -> tabs.close 真实链路无长尾退化
    const closeTimes = [];
    for (let i = 0; i < 10; i++) {
      const r = await rpc.readPage(`${baseUrl}?pair=${i}`, { keepOpen: true, waitMs: 300 });
      try {
        await rpc.call("page.evalCdp", { tabId: r.tabId, expression: "1+1" });
        const tc = performance.now();
        await rpc.call("tabs.close", { tabId: r.tabId });
        closeTimes.push(performance.now() - tc);
      } catch (e) {
        await rpc.closeQuietly(r.tabId);
        throw e;
      }
    }
    closeTimes.sort((a, b) => a - b);
    const closeP50 = closeTimes[Math.floor(closeTimes.length * 0.5)];
    const closeP90 = closeTimes[Math.min(closeTimes.length - 1, Math.floor(closeTimes.length * 0.9))];
    const closeMax = closeTimes[closeTimes.length - 1];
    t(
      "page.read(keepOpen) -> evalCdp -> tabs.close 无长尾退化 (p50<35ms, p90<100ms, max<250ms)",
      closeP50 < 35 && closeP90 < 100 && closeMax < 250,
      `p50=${closeP50.toFixed(1)}ms p90=${closeP90.toFixed(1)}ms max=${closeMax.toFixed(1)}ms all=[${closeTimes.map((x) => x.toFixed(1)).join(",")}]`
    );
  } finally {
    for (const id of createdTabs) await rpc.closeQuietly(id);
    await rpc.cleanup();
    if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
    srv.close();
  }
}

await runOffline();
await runLive();
console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
