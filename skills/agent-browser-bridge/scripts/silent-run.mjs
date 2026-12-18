#!/usr/bin/env node
// 静默运行器 —— 后台优先 → DOM 优先 → 只在必要时借前台，并把「借了几次」如实记账。
//
// 为什么需要它（实测 Chrome，2026-10-30）：
//   - 后台标签页 document.hidden=true，rAF 2 秒只跑 1 帧 → 懒加载 / 瀑布流永不推进
//   - 后台标签页不处理 CDP 鼠标与按键事件 → page.clickReal 报 TAB_HIDDEN，
//     而 rpc.clickReal 会**自动 ensureActive 后重试**，于是标签页悄悄跳到前台
//   - page.screenshot / page.evalCdp / DOM 的 .click() 在后台完全可用
// 结论：绝大多数动作能静默完成，只有「真实输入」必须借前台。
// 本脚本把这条边界变成可配置的预算，并在结尾给出「本次到底打扰了用户几次」的账单。
//
// 用法:
//   node silent-run.mjs <url|tabId> [--steps "..."] [--fg-budget N] [--keep-open] [--json]
//
// 步骤（分号分隔，默认 "read"）：
//   read                    读正文（page.read；后台正文为空时它自己会唤醒一次，单独记账）
//   snap                    紧凑快照，带 [e1] 元素引用
//   click:<sel|@eN>         DOM el.click()          —— 后台可用
//   type:<sel|@eN>=<text>   DOM 输入                —— 后台可用
//   real-click:<sel|@eN>    CDP 真实鼠标点击        —— **借前台**
//   real-type:<sel>=<text>  CDP 受控输入 + 回读校验 —— **借前台**
//   eval:<js>               CDP 求值（绕过 CSP）    —— 后台可用
//   scroll:<dir>            普通滚动，卡住才决定要不要借前台
//   load:<dir>              懒加载滚动（要求页面变高），冻结时才有资格借前台
//   shot:<path>             截图                    —— 后台可用
//   inspect                 页面概览 + 阻断诊断
//   wait:<ms>               等待
//
// 退出码：0 全部完成 · 4 有步骤因前台预算被跳过 · 1 出错 · 3 用户按了「停止 Agent」

import path from "node:path";
import { Rpc, sleep } from "./lib/bridge.mjs";

const USAGE = `用法: node silent-run.mjs <url|tabId> [选项]

选项:
  --steps <s>       分号分隔的步骤，默认 "read"
  --fg-budget <n>   允许借用前台的次数，默认 0（严格静默）
  --reuse           允许复用已有同类标签页（默认**永远新开后台 tab**，绝不碰用户的页面）
  --match <m>       --reuse 时的匹配粒度：origin（默认）| host | exact
  --keep-open       跑完不关本次新建的 tab
  --json            机器可读输出
  --timeout <ms>    每步 RPC 超时，默认 20000
  --max-text <n>    read 步骤正文上限，默认 20000

步骤:
  read | snap | click:<sel> | type:<sel>=<text> | real-click:<sel> | real-type:<sel>=<text>
  eval:<js> | scroll:<dir> | load:<dir> | shot:<path> | inspect | wait:<ms>

  scroll  = 普通滚动（卡住才考虑借前台）
  load    = 懒加载滚动，要求「这一滚得长出新内容」；页面没变高就判定渲染被冻结

例:
  node silent-run.mjs https://example.com/ --steps "read; snap"
  node silent-run.mjs https://example.com/ --steps "read; real-click:@e1" --fg-budget 1
  node silent-run.mjs https://example.com/ --steps "load:down; load:down" --fg-budget 2
  node silent-run.mjs 681490864 --steps "snap; click:@e3; shot:/tmp/a.png"`;

// ---------------- 参数 ----------------

const argv = process.argv.slice(2);
const opts = { steps: "read", fgBudget: 0, keepOpen: false, json: false, timeout: 20000, maxText: 20000, reuse: false, match: "origin" };
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--steps") opts.steps = argv[++i];
  else if (a === "--fg-budget") opts.fgBudget = Math.max(0, parseInt(argv[++i], 10) || 0);
  else if (a === "--keep-open") opts.keepOpen = true;
  else if (a === "--json") opts.json = true;
  else if (a === "--timeout") opts.timeout = parseInt(argv[++i], 10) || 20000;
  else if (a === "--max-text") opts.maxText = parseInt(argv[++i], 10) || 20000;
  else if (a === "--reuse") opts.reuse = true;
  else if (a === "--match") opts.match = argv[++i];
  else if (a === "-h" || a === "--help") { console.log(USAGE); process.exit(0); }
  else if (a.startsWith("--")) { console.error(`未知选项: ${a}\n\n${USAGE}`); process.exit(1); }
  else positional.push(a);
}
if (!positional[0]) { console.error(USAGE); process.exit(1); }

const target = positional[0];
const isTabId = /^\d+$/.test(target);

function parseSteps(spec) {
  return String(spec || "").split(";").map((s) => s.trim()).filter(Boolean).map((raw) => {
    const ci = raw.indexOf(":");
    const name = ci === -1 ? raw : raw.slice(0, ci);
    let arg = ci === -1 ? null : raw.slice(ci + 1);
    let value = null;
    if ((name === "type" || name === "real-type") && arg != null) {
      const ei = arg.indexOf("=");
      if (ei !== -1) { value = arg.slice(ei + 1); arg = arg.slice(0, ei); }
    }
    return { name, arg, value };
  });
}

// ---------------- 状态 ----------------

const rpc = new Rpc({ agentName: "SilentRun" });
const state = {
  tabId: null,
  url: null,
  reused: null,
  results: [],
  fgUsed: 0,
  fgEvents: [],      // 本脚本主动借的前台
  internalWakes: [], // 框架内部自己唤醒的（page.read 后台正文为空）
  skipped: [],
  error: null,
  initial: null,
  final: null,
};

async function pageState() {
  try {
    const s = await rpc.ev(state.tabId, "JSON.stringify({hidden:document.hidden,vis:document.visibilityState,focus:document.hasFocus()})", { timeoutMs: opts.timeout });
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}

/** 借前台：已经可见就不算借；预算用尽返回 ok:false，由调用方跳过该步。 */
async function borrowForeground(stepName) {
  const st = await pageState();
  if (st && st.hidden === false) return { ok: true, activated: false, alreadyVisible: true };
  if (state.fgUsed >= opts.fgBudget) {
    return { ok: false, reason: `需要前台，但 --fg-budget ${opts.fgBudget} 已用尽` };
  }
  state.fgUsed++;
  await rpc.ensureActive(state.tabId);
  state.fgEvents.push({ step: stepName });
  return { ok: true, activated: true };
}

// ---------------- 步骤实现 ----------------

/**
 * 滚动 + 前台闸门。先直接滚（不打扰用户）；只有页面明确说 recoverable
 * （后台渲染被暂停，激活能解决）才去申请前台预算。
 */
async function doScroll(direction, expectGrowth) {
  const stepName = expectGrowth ? "load" : "scroll";
  const params = expectGrowth ? { direction, expectGrowth: true } : { direction };
  try {
    const r = await rpc.scrollChecked(state.tabId, params);
    return { ...r, borrowed: false };
  } catch (e) {
    // 真到底了不是错误，是信息：别为它借前台，也别让整条流程挂掉
    if (e.detail && e.detail("atBottom") === true && e.detail("recoverable") !== true) {
      return { ok: true, atBottom: true, borrowed: false };
    }
    if (!(e.detail && e.detail("recoverable") === true)) throw e;
    const fg = await borrowForeground(stepName);
    if (!fg.ok) return { __skipped: `${fg.reason}（${e.code}）` };
    const r2 = await rpc.scrollChecked(state.tabId, params);
    return { ...r2, borrowed: true, firstCode: e.code };
  }
}

const HANDLERS = {
  async read() {
    const r = await rpc.call("page.read", { tabId: state.tabId, maxLength: opts.maxText }, opts.timeout + 40000);
    if (r.activatedForRender) state.internalWakes.push({ step: "read", reason: "后台正文为空，page.read 自行唤醒重读" });
    // 指示器会把「● [Agent] 接管中 | 」写进真的 document.title，报告里剥掉再显示
    const decorated = /^●\s*\[[^\]]+\]\s*接管中\s*\|\s*/.test(r.title || "");
    return {
      title: String(r.title || "").replace(/^●\s*\[[^\]]+\]\s*接管中\s*\|\s*/, ""),
      titleDecorated: decorated,
      textLength: r.textLength,
      truncated: r.truncated,
      blocker: r.blocker,
      activatedForRender: !!r.activatedForRender,
      preview: String(r.text || "").slice(0, 400),
    };
  },

  async snap(arg) {
    const r = await rpc.snapshotCompact(state.tabId, { timeoutMs: opts.timeout });
    // page.snapshot 的 compact 字段才是带 [eN] 引用的那份；text 是正文，别拿错（踩过）
    const list = typeof r === "string" ? r : (r.compact || r.snapshot || "");
    const refs = String(list).match(/\[e\d+\]/g) || [];
    return { refs: refs.length, elementCount: r.elementCount ?? refs.length, text: String(list).slice(0, Number(arg) || 1200) };
  },

  async click(arg) {
    if (!arg) throw new Error("click 需要选择器：click:@e3 或 click:button.submit");
    return rpc.call("page.click", { tabId: state.tabId, selector: arg }, opts.timeout);
  },

  async type(arg, value) {
    if (!arg || value == null) throw new Error("type 需要 sel=text 形式：type:@e1=关键词");
    return rpc.call("page.type", { tabId: state.tabId, selector: arg, text: value }, opts.timeout);
  },

  async "real-click"(arg) {
    if (!arg) throw new Error("real-click 需要选择器：real-click:@e3");
    const fg = await borrowForeground("real-click");
    if (!fg.ok) return { __skipped: fg.reason };
    return rpc.call("page.clickReal", { tabId: state.tabId, selector: arg }, opts.timeout);
  },

  async "real-type"(arg, value) {
    if (!arg || value == null) throw new Error("real-type 需要 sel=text 形式：real-type:@e1=关键词");
    const fg = await borrowForeground("real-type");
    if (!fg.ok) return { __skipped: fg.reason };
    return rpc.call("page.typeReal", { tabId: state.tabId, selector: arg, text: value }, opts.timeout);
  },

  async eval(arg) {
    if (!arg) throw new Error("eval 需要表达式：eval:document.title");
    const v = await rpc.ev(state.tabId, arg, { timeoutMs: opts.timeout });
    return { value: typeof v === "string" ? v.slice(0, 2000) : v };
  },

  // 滚动：先直接滚（不打扰），只有页面明确 recoverable 才考虑借前台
  async scroll(arg) {
    return doScroll(arg || "down", false);
  },

  // 懒加载滚动：要求「这一滚得长出新内容」，页面没变高就判定被冻结
  async load(arg) {
    return doScroll(arg || "down", true);
  },

  async shot(arg) {
    const out = path.resolve(arg || `.scratch/screenshots/silent-${Date.now()}.png`);
    return rpc.screenshot(state.tabId, out);
  },

  async inspect() {
    return rpc.call("page.inspect", { tabId: state.tabId, focus: "overview" }, opts.timeout + 10000);
  },

  async wait(arg) {
    const ms = parseInt(arg, 10) || 500;
    await sleep(ms);
    return { waitedMs: ms };
  },
};

// ---------------- 执行 ----------------

function describe(step, out) {
  if (out && out.__skipped) return `⊘ 跳过：${out.__skipped}`;
  switch (step.name) {
    case "read":
      return `title="${out.title}" · ${out.textLength} 字${out.blocker ? ` · ⚠ 阻断 ${out.blocker.type || JSON.stringify(out.blocker)}` : " · 无阻断"}${out.titleDecorated ? " · 标题被指示器加了「接管中」前缀" : ""}`;
    case "snap":
      return `${out.refs} 个元素引用`;
    case "shot":
      return `${out.path} (${out.bytes} bytes)`;
    case "eval":
      return `= ${JSON.stringify(out.value).slice(0, 200)}`;
    case "scroll":
    case "load":
      return out.atBottom ? "已到底（未借前台）" : `${out.borrowed ? "（借过前台）" : "（纯后台）"} y=${out.y ?? "?"}`;
    case "wait":
      return `${out.waitedMs}ms`;
    default: {
      const d = out && out.delta;
      if (d) return `ok · delta={url:${d.urlChanged ? "变" : "同"}, modal:${d.modalOpened ? "开" : "无"}, dom:${d.mutationCount ?? 0}}`;
      return "ok";
    }
  }
}

async function runAll() {
  const steps = parseSteps(opts.steps);
  state.initial = await pageState();

  for (const step of steps) {
    const fn = HANDLERS[step.name];
    const t0 = Date.now();
    if (!fn) {
      state.results.push({ ...step, ok: false, ms: 0, error: `未知步骤: ${step.name}` });
      state.error = `未知步骤: ${step.name}`;
      break;
    }
    try {
      const out = await fn(step.arg, step.value);
      if (out && out.__skipped) {
        state.skipped.push({ step: step.name, arg: step.arg, reason: out.__skipped });
        state.results.push({ ...step, ok: true, skipped: true, ms: Date.now() - t0, out: { reason: out.__skipped } });
      } else {
        state.results.push({ ...step, ok: true, ms: Date.now() - t0, out });
      }
    } catch (e) {
      if (e && e.code === "AGENT_STOPPED") throw e; // 交给库的进程钩子，退出码 3
      state.error = `[${e.code || "ERROR"}] ${e.message}`;
      state.results.push({ ...step, ok: false, ms: Date.now() - t0, error: state.error });
      break;
    }
  }

  // 借了前台就立刻还，不等 20s 空闲计时器
  if (state.fgEvents.length) {
    try { await rpc.restoreActive(state.tabId); } catch { /* 收工失败不影响结论 */ }
  }
  state.final = await pageState();
}

// ---------------- 主流程 ----------------

await rpc.preflight();

if (isTabId) {
  state.tabId = Number(target);
  await runAll();
} else {
  // 默认**绝不复用**用户的标签页：tabs.resolve 按 host 匹配时，localhost:3080 和
  // localhost:8899 会被判成「同类」，于是把用户正在用的页面导航走（实测踩过）。
  // 同一 profile 下新开 tab 一样带着登录态，复用省不了什么，却可能毁掉别人的工作区。
  const opened = opts.reuse
    ? await rpc.call("tabs.resolve", { url: target, match: opts.match }, 45000)
    : await rpc.call("tabs.create", { url: target, active: false }, 45000);
  state.tabId = opened.tabId || (opened.tab && opened.tab.id) || opened.id;
  state.reused = opts.reuse ? !!opened.reused : false;
  state.url = target;
  try {
    await rpc.call("page.waitForReady", { tabId: state.tabId, timeoutMs: 30000 }, 35000);
  } catch { /* 就绪超时不阻断：交给具体步骤自己报错 */ }
  try {
    await runAll();
  } finally {
    if (!opts.keepOpen) await rpc.closeQuietly(state.tabId);
  }
}

// ---------------- 报告 ----------------

const silent = state.fgEvents.length === 0 && state.internalWakes.length === 0;
const report = {
  ok: !state.error && state.skipped.length === 0,
  silent,
  url: state.url || target,
  tabId: state.tabId,
  reused: state.reused,
  foreground: { budget: opts.fgBudget, used: state.fgUsed, events: state.fgEvents },
  internalWakes: state.internalWakes,
  skipped: state.skipped,
  steps: state.results,
  pageState: { initial: state.initial, final: state.final },
  error: state.error,
};

if (opts.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`tab #${state.tabId}  ${report.url}${state.reused === false ? "  (新建后台 tab)" : state.reused ? "  (复用已有 tab)" : ""}`);
  for (const r of state.results) {
    const label = (r.name + (r.arg ? `:${r.arg}` : "")).padEnd(22);
    const mark = r.ok === false ? "✗" : r.skipped ? "⊘" : "✓";
    const detail = r.ok === false ? r.error : r.skipped ? `跳过：${r.out && r.out.reason}` : describe(r, r.out);
    console.log(`  ${mark} ${label} ${detail}`);
  }
  const wakes = state.internalWakes.length;
  console.log(
    `\n静默账单：显式借前台 ${state.fgUsed}/${opts.fgBudget} 次` +
    `${state.fgEvents.length ? `（${state.fgEvents.map((e) => e.step).join("、")}）` : ""}` +
    ` · 框架内部唤醒 ${wakes} 次` +
    (state.final ? ` · 结束态 hidden=${state.final.hidden}` : "") +
    ` → ${silent ? "全程静默 ✓" : "动过前台"}`
  );
}

process.exitCode = state.error ? 1 : state.skipped.length ? 4 : 0;
