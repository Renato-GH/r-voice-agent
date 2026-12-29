/**
 * RVA 组件级验证 — 时间线/投影/会话路径。
 * 用法:仓库根先 `pnpm build`,再 `node scripts/verify-components.mjs`。
 * 端到端(真实 PTY + 真实 LLM)见 scripts/e2e.sh。
 */
import { dir } from "./verify-setup.mjs";
import { SessionTimeline } from "../dist/agent/session-timeline.js";
import { ConversationStream } from "../dist/ui/conversation-stream.js";
import { PI_CYAN } from "../dist/ui/colors.js";
import { FooterPane, formatTokens } from "../dist/ui/footer-pane.js";
import { TaskRunner, stripLeadingToolResult, buildStatusInstruction, delegatedTaskPrompt } from "../dist/agent/task-runner.js";
import { routeReply } from "../dist/agent/stepfun-understanding.js";
import { sessionPathForCwd, RVA_SESSION_DIR } from "../dist/rva-config.js";
import { RealtimeBackend, NOTICE_CONTEXT_LIMIT } from "../dist/voice/realtime-backend.js";
import { LiveBackend } from "../dist/voice/live-backend.js";
import { WsSessionCore, Outbox, OUTBOX_MAX } from "../dist/voice/ws-session-core.js";
import { AudioUplinkPipeline, SEND_BATCH_BYTES } from "../dist/voice/audio-uplink-pipeline.js";
import { CascadingBackend } from "../dist/voice/cascading-backend.js";
import { BrowserAudioDriver, newCodeSignClone, profilePortsInCommand, removeCodeSignClone } from "../dist/audio/aec/browser-audio-driver.js";
import { stripTerminalControls } from "../dist/ui/terminal-text.js";
import { acquireSessionLock } from "../dist/session-lock.js";
import { createStallTimeout } from "../dist/voice/stepfun/stall-timeout.js";
import { LIVE_INSTRUCTIONS } from "../dist/voice/live-instructions.js";
import { REALTIME_INSTRUCTIONS, REALTIME_TOOLS } from "../dist/voice/realtime-instructions.js";
import { readVersion, TitlePane } from "../dist/ui/title-pane.js";
import { loadApiKey, parseEnvFile, SYSTEM_PROMPT, LLM_MODEL } from "../dist/config.js";
import { applyKeys, applyStepfunKeyFile, upsertEnvText, saveKeys } from "../dist/rva-keys.js";
import { PI_MODELS_TEMPLATE, PI_SETTINGS_TEMPLATE, listPiModels, splitPiModelRef } from "../dist/agent/pi-home.js";
import { chat, LlmTimeoutError, toStepfunEffort } from "../dist/voice/stepfun/llm.js";
import { transcribe } from "../dist/voice/stepfun/asr.js";
import { speakStream } from "../dist/voice/stepfun/tts.js";
import { needsVerbatimDelivery, ClaudeAgentBridge } from "../dist/agent/claude-agent-bridge.js";
import { PiAgentBridge } from "../dist/agent/pi-agent-bridge.js";
import { RVA_SLASH_COMMANDS, formatSlashHelp, resolveModelArg } from "../dist/slash-commands.js";
import { LIVE_VOICES, REALTIME_VOICES } from "../dist/config.js";
import { normalizeUserConfig, cwdSlug, resolveUserLabel } from "../dist/rva-config.js";
import { LANG, langFromTag } from "../dist/i18n/index.js";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

initTheme();
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"} ${name}`); };
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 界面语言 ──
{
  ok("RVA_LANG 决定界面语言", LANG === "zh");
  ok("langFromTag:中文各种写法 → zh,其他语言 → en,C/POSIX/空 → 无信息",
    ["zh", "zh-Hans-IT", "zh_CN.UTF-8"].every((t) => langFromTag(t) === "zh") &&
    ["en-GB", "it_IT.UTF-8", "fr"].every((t) => langFromTag(t) === "en") &&
    ["", undefined, "C", "C.UTF-8", "POSIX"].every((t) => langFromTag(t) === null));
  ok("language:合法值保留,缺失或非法 → auto",
    normalizeUserConfig({ language: "en" }).language === "en" &&
    normalizeUserConfig({}).language === "auto" && normalizeUserConfig({ language: "fr" }).language === "auto");
  ok("resolveUserLabel:任一语言的默认称呼 → 当前语言的默认,自填的原样",
    resolveUserLabel(normalizeUserConfig({ userLabel: "You" })) === "你" &&
    resolveUserLabel(normalizeUserConfig({ userLabel: "阿澈" })) === "阿澈");
  const t = new SessionTimeline({ path: join(dir, "i18n.jsonl") });
  const stream = new ConversationStream("You", "RVA");
  stream.bindTimeline(t);
  t.pushEvent("(播报被打断)", { display: "(Speech interrupted)" });
  const text = strip(stream.container.render(80).join("\n"));
  ok("事件的 display 只改屏幕,喂模型的内容不变",
    text.includes("(Speech interrupted)") && !text.includes("播报被打断") && t.view()[0].content === "(播报被打断)");
}

// ── 落盘 / 加载 / 压缩 ──
{
  const path = join(dir, "s1.jsonl");
  new SessionTimeline({ path }).pushUser("你好");
  const t2 = new SessionTimeline({ path });
  ok("落盘后新实例恢复", t2.size === 1 && t2.view()[0].content === "你好");

  const t = new SessionTimeline({ path });
  t.pushUser("a");
  ok("view() 只含 role/content", Object.keys(t.view()[0]).length === 2);
  t.pushAssistant("长".repeat(2000));
  ok("单条 2000 字完整保留(不截断)", t.view().at(-1).content.length === 2000);
  t.clear();
  ok("clear 清内存并截断文件", t.size === 0 && readFileSync(path, "utf8") === "");
}
{
  const p = join(dir, "s2.jsonl");
  let compacted = false;
  const t = new SessionTimeline({ path: p, summarize: async (m) => { compacted = true; return `摘要${m.length}条`; } });
  for (let i = 0; i < 24; i++) t.pushUser(`m${i}`);
  await sleep(50);
  ok("24 条触发压缩(保留 6 + 摘要 1)", compacted && t.size === 7);
  ok("文件被原子重写(7 行)", readFileSync(p, "utf8").trim().split("\n").length === 7);
}
{
  const p = join(dir, "s3.jsonl");
  const gate = {}; let release;
  gate.done = new Promise((r) => (release = r));
  const t = new SessionTimeline({ path: p, summarize: async () => { await gate.done; return "摘要"; } });
  for (let i = 0; i < 24; i++) t.pushUser(`old${i}`);
  await sleep(10);
  t.pushUser("压缩期间新消息");
  release();
  await sleep(20);
  ok("压缩期间新消息不丢", t.size === 8 && t.view().some((m) => m.content === "压缩期间新消息"));
}
{
  const p = join(dir, "s4.jsonl");
  const t = new SessionTimeline({ path: p, summarize: async () => { throw new Error("LLM 挂了"); } });
  for (let i = 0; i < 24; i++) t.pushUser(`m${i}`);
  await sleep(20);
  ok("压缩失败静默保留原文", t.size === 24);
}
{
  // clear 与在途压缩的竞态:压缩 await summarize 期间
  // clear,恢复后不得把旧对话以摘要条"复活"进内存与落盘。
  const p = join(dir, "s6.jsonl");
  let release;
  const gate = new Promise((r) => (release = r));
  const t = new SessionTimeline({ path: p, summarize: async () => { await gate; return "旧对话摘要"; } });
  for (let i = 0; i < 24; i++) t.pushUser(`old${i}`);
  await sleep(10);
  t.clear(); // 压缩在途时 /clear
  release(); // 压缩 LLM 返回
  await sleep(30);
  ok("clear 后在途压缩不复活摘要(内存)", t.size === 0);
  ok("clear 后在途压缩不复活摘要(落盘)", readFileSync(p, "utf8").trim() === "");
}

// ── 订阅投影 ──
{
  const timeline = new SessionTimeline({ path: join(dir, "s5.jsonl") });
  const stream = new ConversationStream("你", "RVA");
  stream.bindTimeline(timeline);
  const lines = () => stream.container.render(80).map(strip);

  timeline.pushUser("帮我看看当前目录");
  ok("user 默认投影 = 你: 原文", lines().some((l) => l.includes("你: 帮我看看当前目录")));
  timeline.pushAssistant("好的");
  ok("assistant 自动投影", lines().some((l) => l.includes("RVA: 好的")));
  timeline.pushUser("帮看看当钱目录", { display: "列出当前目录的文件" });
  ok("display 覆写屏幕、模型记原话",
    lines().some((l) => l.includes("你: 列出当前目录的文件")) &&
    timeline.view().at(-1).content === "帮看看当钱目录");
  timeline.pushEvent("(已转交)", { silent: true });
  ok("silent 只记账不渲染", !lines().some((l) => l.includes("已转交")) && timeline.view().at(-1).content === "(已转交)");
  timeline.clear();
  ok("clear 事件清屏", timeline.size === 0);
  ok("display 不落盘", !readFileSync(join(dir, "s5.jsonl"), "utf8").includes("display"));
}

// ── 会话线按 cwd ──
{
  const p1 = sessionPathForCwd("/Users/x/proj");
  ok("cwd → 文件名(分隔符转 __)", p1 === `${RVA_SESSION_DIR}/Users__x__proj.jsonl`);
  ok("同 cwd 稳定 / 异 cwd 不同", sessionPathForCwd("/Users/x/proj") === p1 && sessionPathForCwd("/Users/x/o") !== p1);
  const deep = "/" + Array.from({ length: 60 }, (_, i) => "d" + i).join("/");
  ok("超长截断 + hash 防碰撞", sessionPathForCwd(deep) !== sessionPathForCwd(deep + "x"));
}

// ── /voice 运行时模式切换(FooterPane setMode;语音关 = 文本模式) ──
{
  const fp = new FooterPane({ cwd: "/tmp", mode: "text", agent: "pi" });
  const txt = () => fp.render(120).map(strip).join("\n");
  fp.setState("idle");
  ok("文本 idle 底栏", txt().includes("文本 ● 就绪"));
  fp.setState("thinking");
  ok("文本 thinking 底栏", txt().includes("文本 ⏳ 处理中"));
  fp.setMode("voice");
  fp.setState("idle");
  ok("语音 idle 底栏", txt().includes("🎙 已开启"));
  fp.setState("listening");
  ok("语音 listening 底栏", txt().includes("🎙 正在聆听"));
  fp.setMode("text");
  fp.setState("idle");
  ok("setMode 切回文本(无已关闭中间态)", txt().includes("文本 ● 就绪") && !txt().includes("已关闭"));
  fp.setMode("text");
  ok("setMode 幂等", txt().includes("文本 ● 就绪"));
}

// ── 思考流折叠(2 行预览 + 全局展开开关) ──
{
  const stream = new ConversationStream("你", "RVA");
  const lines = () => stream.container.render(120).map(strip).join("\n");
  stream.handleEvent({ type: "started", agentName: "pi" });
  stream.handleEvent({ type: "thinking_delta", delta: "第一行\n\n第二行\n第三行\n第四行" });
  const collapsed = lines();
  ok("思考流折叠:2 行预览(跳空行)", collapsed.includes("第一行") && collapsed.includes("第二行") && !collapsed.includes("第三行"));
  ok("思考流折叠:隐藏行数提示", collapsed.includes("还有 2 行"));
  stream.handleEvent({ type: "thinking_delta", delta: "\n第五行" });
  ok("思考流折叠:流式增量更新提示", lines().includes("还有 3 行"));
  ok("思考流折叠:展开返回 true + 全文", stream.toggleThinkingExpanded() === true && lines().includes("第三行") && lines().includes("第五行"));
  ok("思考流折叠:再按折叠回去", stream.toggleThinkingExpanded() === false && !lines().includes("第三行"));
  // 新块加入后,切换应同时作用于新旧块
  stream.handleEvent({ type: "settled" });
  stream.handleEvent({ type: "started", agentName: "pi" });
  stream.handleEvent({ type: "thinking_delta", delta: "新块行一\n新块行二\n新块行三" });
  stream.toggleThinkingExpanded();
  const both = lines();
  ok("思考流折叠:全局开关覆盖全部块", both.includes("第五行") && both.includes("新块行三"));
  stream.clear();
  ok("思考流折叠:clear 清块", stream.toggleThinkingExpanded() === true);
}

// ── voice.log 落盘(env 由 verify-setup 前置锁定 — 见其文件头注释) ──
{
  const { voiceLog } = await import("../dist/logging/voice-log.js");
  voiceLog("test", "hello", { a: 1 });
  voiceLog("vad", "speech_start");
  const content = readFileSync(process.env.RVA_VOICE_LOG, "utf8");
  ok("voice.log 落盘 + 格式(时间戳/scope/JSON obj)",
    content.includes("[test] hello {\"a\":1}") && content.includes("[vad] speech_start"));
  // 超上限轮转为 .1(防循环写日志写满磁盘,2026-10-25 实发 16GB)。
  const { VOICE_LOG_MAX_BYTES } = await import("../dist/logging/voice-log.js");
  const { statSync, rmSync } = await import("node:fs");
  voiceLog("test", "x".repeat(VOICE_LOG_MAX_BYTES));
  voiceLog("test", "after-rotate");
  const rotated = `${process.env.RVA_VOICE_LOG}.1`;
  const fresh = readFileSync(process.env.RVA_VOICE_LOG, "utf8");
  ok("voice.log 超上限轮转:旧档挪到 .1,新文件从下一条开始",
    statSync(rotated).size > VOICE_LOG_MAX_BYTES && fresh.includes("after-rotate") && !fresh.includes("[vad] speech_start"));
  rmSync(rotated);
}

// ── TaskRunner 后台任务状态机(bridge 用假件,不起真实 Agent) ──
const makeRunner = () => {
  const events = [];
  const completes = [];
  const stateChanges = [];
  const interrupts = [];
  let bridge;
  const runner = new TaskRunner({
    bridge: () => bridge,
    onEvent: (ev) => events.push(ev),
    onComplete: (r) => completes.push(r),
    onInterrupted: (snap) => interrupts.push(snap.label),
    onStateChange: () => stateChanges.push(runner.getSnapshot()?.status ?? "none"),
  });
  return { runner, events, completes, stateChanges, interrupts, setBridge: (b) => (bridge = b) };
};
{
  // 自然完成:事件转发 + 快照追踪 + onComplete(done, finalText)+ 槽释放
  const ctx = makeRunner();
  ctx.setBridge({
    agentName: "fake",
    async *prompt() {
      yield { type: "started", agentName: "fake" };
      yield { type: "tool_start", toolName: "edit", argsSummary: "a.ts" };
      yield { type: "tool_end", toolName: "edit", resultSummary: "wrote 3 bytes", diff: "+x", ok: true };
      yield { type: "message_end", fullText: "写好了" };
      yield { type: "settled" };
    },
    abort() {}, dispose() {},
  });
  ok("TaskRunner.start 返回 true", ctx.runner.start("改文件", "改 a.ts") === true);
  await sleep(20);
  const snap = ctx.runner.getSnapshot();
  ok("TaskRunner 自然完成后槽释放", snap === null);
  ok("TaskRunner 事件全部转发", ctx.events.length === 5 && ctx.events.at(-1).type === "settled");
  ok("TaskRunner onComplete(done+finalText)",
    ctx.completes.length === 1 && ctx.completes[0].status === "done" && ctx.completes[0].finalText === "写好了");
}
{
  // 单任务限制:in-flight 时再 start 被拒
  const ctx = makeRunner();
  ctx.setBridge({
    agentName: "fake",
    async *prompt() { yield { type: "started", agentName: "fake" }; await new Promise(() => {}); },
    abort() {}, dispose() {},
  });
  ctx.runner.start("长任务", "跑");
  await sleep(10);
  ok("TaskRunner 单任务限制(并发 start 拒绝)", ctx.runner.start("第二个", "x") === false);
}
{
  // abort:bridge 发 aborted → interrupted,不触发 onComplete
  const ctx = makeRunner();
  let releaseAbort;
  ctx.setBridge({
    agentName: "fake",
    async *prompt() {
      yield { type: "started", agentName: "fake" };
      await new Promise((r) => (releaseAbort = r));
      yield { type: "aborted" };
    },
    abort() { releaseAbort?.(); },
    dispose() {},
  });
  ok("TaskRunner.abort 无任务时 false(空操作安全,start 前)", ctx.runner.abort() === false);
  ctx.runner.start("可取消", "x");
  await sleep(10);
  ok("TaskRunner.abort 返回 true(有任务)", ctx.runner.abort() === true);
  ctx.runner.abort(); // Esc 同时经 onInterrupt 与装配层各 abort 一次
  await sleep(10);
  ok("TaskRunner interrupted 不触发 onComplete", ctx.completes.length === 0 && ctx.runner.getSnapshot() === null);
  ok("TaskRunner interrupted 触发 onInterrupted 恰一次且带 label(取消入时间线)",
    ctx.interrupts.length === 1 && ctx.interrupts[0] === "可取消");
  ok("TaskRunner.abort 收尾后 false", ctx.runner.abort() === false);
}
{
  // abort 竞速兜底:bridge 流悬挂不收尾 → cancelAndWait 超时强制释放任务槽
  const ctx = makeRunner();
  ctx.setBridge({
    agentName: "fake",
    async *prompt() { await new Promise(() => {}); },
    abort() {}, dispose() {},
  });
  ctx.runner.start("悬挂任务", "x");
  await sleep(10);
  await ctx.runner.cancelAndWait(150);
  ok("TaskRunner cancelAndWait 超时强制收尾", ctx.runner.getSnapshot() === null && ctx.completes.length === 0);
}
{
  // stripLeadingToolResult(从 cli.ts 迁入):前缀剥离 + 不匹配原样返回
  ok("stripLeadingToolResult 前缀剥离",
    stripLeadingToolResult("Successfully wrote 3 bytes\n\n好了", "Successfully wrote 3 bytes") === "好了");
  ok("stripLeadingToolResult 不匹配原样返回",
    stripLeadingToolResult("正常回复", "Successfully wrote") === "正常回复");
  ok("stripLeadingToolResult 空摘要原样返回", stripLeadingToolResult("x", "") === "x");
}
{
  // 状态权威注入块:实时数据 + 行为规则
  const block = buildStatusInstruction({
    status: "running", label: "改配置", startedAt: Date.now() - 65000,
    lastAction: "edit config.ts", filesChanged: 2,
  });
  ok("状态块含实时数据(时长/动作/文件数)",
    block.includes("1 分 5 秒") && block.includes("edit config.ts") && block.includes("2"));
  ok("状态块含行为规则(CANCEL 路由/不默认取消)",
    block.includes("[[CANCEL]]") && block.includes("不要默认取消"));
}
{
  // 理解层协议:[[CANCEL]] / [[AGENT]] / 闲聊 / 取消优先
  ok("routeReply [[CANCEL]] → cancel", routeReply("好的 [[CANCEL]]").mode === "cancel");
  ok("routeReply [[AGENT: x]] → agent", routeReply("[[AGENT: 跑测试]]").mode === "agent" && routeReply("[[AGENT: 跑测试]]").text === "跑测试");
  ok("routeReply 纯文本 → chat", routeReply("你好").mode === "chat");
  ok("routeReply 取消优先于转交(模型抖动取安全侧)", routeReply("[[AGENT: x]] [[CANCEL]]").mode === "cancel");
}
{
  // 底栏任务指示
  const fp = new FooterPane({ cwd: "/tmp", mode: "text", agent: "pi" });
  fp.setState("idle");
  fp.setEffort("low");
  const txt = () => fp.render(120).map(strip).join("\n");
  ok("底栏无任务时无指示", !txt().includes("⚙"));
  fp.setTaskBadge("⚙ 任务 30s");
  ok("底栏任务指示显示(状态旁)", txt().includes("⚙ 任务 30s") && txt().includes("文本 ● 就绪"));
  fp.setTaskBadge(null);
  ok("底栏任务指示清除", !txt().includes("⚙"));
  // 三行分层底栏(2026-09-01 改造:对话层/Agent 层各自独立成行,两形态统一)
  // realtime 形态:对话层 = 会话模型 + ctx%/窗口 + rt 累计;Agent 层带 (pi) 前缀。
  fp.setConversationEffort("minimal");
  fp.setUsage({
    conversation: { model: "gpt-realtime-2.1-mini", percent: 1, contextWindow: 128000, detail: "rt ↑4k ↓289" },
    agent: { model: "mercury-2", percent: 0, contextWindow: 128000 },
  });
  ok("realtime 底栏:对话层独立成行(ctx%/窗口 + rt 累计 + reasoning 档)",
    txt().includes("对话 gpt-realtime-2.1-mini • minimal · 1.0%/128k · rt ↑4k ↓289"));
  ok("realtime 底栏:Agent 层独立成行((pi) + 模型 + 窗口)",
    txt().includes("Agent (pi) mercury-2 • low · 0.0%/128k"));
  ok("realtime 底栏:对话模型不套 (pi) 前缀", !txt().match(/\(pi\)\s*gpt-realtime/));
  // cascading 形态:对话层 = 理解层 LLM(无窗口,按轮调用备注);Agent 层切 claude。
  fp.setConversationEffort("low");
  fp.setUsage({
    conversation: { model: "step-3.7-flash", percent: null, contextWindow: null, note: "按轮调用,无会话窗口" },
    agent: { model: "glm-5.3-flash[1m]", percent: 2.1, contextWindow: 1_000_000 },
  });
  fp.setAgent("claude");
  ok("cascading 底栏:对话层 = 理解层 LLM + 档位 + 按轮调用备注",
    txt().includes("对话 step-3.7-flash • low(按轮调用,无会话窗口)"));
  ok("cascading 底栏:Agent 层 (claude) 前缀 + 1M 窗口格式",
    txt().includes("Agent (claude) glm-5.3-flash[1m] • low · 2.1%/1M"));
  // 窄窗口截断:超宽行按显示宽度截尾 …(中文全角 2 列),不挤爆布局
  const narrow = fp.render(40).map(strip);
  // 按显示宽度断言(中文全角占 2 列;此前按 UTF-16 码元计数测不出全角溢出)。
  ok("窄窗口(40 列):信息行截断不超宽", narrow.every((l) => visibleWidth(l) <= 40) && narrow.some((l) => l.endsWith("…")));
  // 用量拿不到(percent null + 窗口未知)→ Agent 层显示 —/— 占位(对齐旧行为)
  fp.setUsage({
    conversation: { model: "step-3.7-flash", percent: null, contextWindow: null, note: "按轮调用,无会话窗口" },
    agent: { model: "", percent: null, contextWindow: null },
  });
  ok("底栏:Agent 用量拿不到显示 —/— 且保留档位", txt().includes("Agent (claude) • low · —/—"));
  ok("formatTokens M 档(1M/1.5M/128k)", formatTokens(1_000_000) === "1M" && formatTokens(1_500_000) === "1.5M" && formatTokens(128000) === "128k");
}

{
  // 流式回复发言方标签(2026-08-31 实测:转写流无标签分不清谁说的;2026-09-12
  // 标签内联整行青、块懒创建、message_end 收尾、用户行不打断)
  const stream = new ConversationStream("你", "RVA");
  const lines = () => stream.container.render(80).map(strip).join("\n");
  const raw = () => stream.container.render(80).join("\n");
  stream.addUser("晚上好");
  stream.handleEvent({ type: "text_delta", delta: "你好" }, "transcript");
  stream.handleEvent({ type: "text_delta", delta: "呀" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "你好呀!" }, "transcript");
  ok("流式回复内联 RVA: 标签(标签与正文同行)", lines().includes("RVA: 你好呀!"));
  ok("流式回复整行青(正文与标签同色,对齐 cascading)",
    raw().includes(`${PI_CYAN}RVA: 你好呀!`));
  // 用户行不打断在途转写块:回复块在上方原位续写,你行插在下方
  stream.handleEvent({ type: "text_delta", delta: "继续说" }, "transcript");
  stream.addUser("我插一句");
  stream.handleEvent({ type: "text_delta", delta: "接着" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "继续说接着" }, "transcript");
  const ls = lines().split("\n");
  ok("用户行不打断在途转写块(回复连续在上方、你行在下)",
    ls.findIndex((l) => l.includes("继续说接着")) < ls.findIndex((l) => l.includes("我插一句")));
  // done 收尾:下一段首个 delta 自动重开新块(自带标签、旧块已封不再续写)
  stream.handleEvent({ type: "text_delta", delta: "新段" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "新段" }, "transcript");
  const segLine = lines().split("\n").find((l) => l.includes("新段"));
  ok("段收尾后新段独立成块且自带标签(旧块不再续写)",
    segLine !== undefined && segLine.includes("RVA: 新段") && !segLine.includes("继续说接着"));
  // clear 是 transcript 通道另一收尾点:在途块随清屏消失,新会话首段自带标签无残文
  stream.handleEvent({ type: "text_delta", delta: "说到一半" }, "transcript");
  stream.clear();
  ok("clear 清屏(在途转写块一并消失)", lines() === "");
  stream.handleEvent({ type: "text_delta", delta: "新会话" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "新会话" }, "transcript");
  ok("clear 后首段自带标签无残文", lines().includes("RVA: 新会话") && !lines().includes("说到一半"));
  // 无 delta 的完整回复:整行带标签
  stream.addAgent("好的,已开始。");
  ok("非流式回复整行标签", lines().includes("RVA: 好的,已开始。"));
}
{
  // 委派任务 prompt 钉定 cwd(可导出纯函数钉契约)
  const p = delegatedTaskPrompt("创建 live smoke.txt", "/tmp/demo-proj");
  ok("委派 prompt 头部钉定工作目录", p.startsWith("工作目录:/tmp/demo-proj。"));
  ok("委派 prompt 保任务原话缀尾(标签/时间线原话的执行侧对应物)",
    p.endsWith("创建 live smoke.txt"));
  ok("委派 prompt 头部不含任务文本(只有目录约束)", !p.slice(0, p.indexOf("\n\n")).includes("创建"));
  ok("无背景时不渲染对话背景段", !p.includes("## 对话背景"));
}

{
  // Agent 事件流折叠块:块头永远可见 + 最近 2 行预览 + ctrl+o 展开;
  // 对话内容在块外;错误行不折叠;e2e 锚点(▸ 开始/↳/── 完成/── 已打断)保留
  const stream = new ConversationStream("你", "RVA");
  const all = () => stream.container.render(200).map(strip).join("\n");
  stream.handleEvent({ type: "started", agentName: "Pi" });
  for (let i = 1; i <= 5; i++) {
    stream.handleEvent({ type: "tool_start", toolName: `Read`, argsSummary: `f${i}.ts` });
    stream.handleEvent({ type: "tool_end", ok: true, toolName: `Read`, resultSummary: `${i}00 bytes`, diff: i === 3 ? "+hello" : undefined });
  }
  let out = all();
  ok("折叠块:块头(▸ 开始)永远可见", out.includes("▸ Pi 开始"));
  ok("折叠块:默认只显 2 行预览 + 行数提示", out.includes("还有 9 行,ctrl+o 展开") && !out.includes("f1.ts"));
  ok("折叠块:预览含最近工具行", out.includes("f5.ts"));
  ok("折叠块:diff 藏在折叠里", !out.includes("+hello"));
  // 模型回复在块外独立段落(不受块内容影响;语音回复走 transcript 通道)
  stream.handleEvent({ type: "text_delta", delta: "任务在跑,别急" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "任务在跑,别急" }, "transcript");
  out = all();
  ok("折叠块:RVA 回复在块外可辨", out.includes("RVA: 任务在跑,别急"));
  // 任务收尾:块定格(── 完成),新事件开新块;展开切换重投影
  stream.handleEvent({ type: "settled" });
  stream.toggleThinkingExpanded();
  out = all();
  ok("展开后全文可见(含 diff 与首行工具)", out.includes("+hello") && out.includes("f1.ts") && !out.includes("还有 9 行"));
  stream.toggleThinkingExpanded();
  ok("再折叠恢复预览", all().includes("还有 10 行,ctrl+o 展开") && all().includes("── 完成 ──"));
  // 错误:块外独立红行(不折叠)
  stream.handleEvent({ type: "error", message: "网络挂了" });
  ok("错误行块外独立显示", all().includes("✗ 错误: 网络挂了"));
  // 打断收尾锚点
  stream.handleEvent({ type: "started", agentName: "Pi" });
  stream.handleEvent({ type: "tool_start", toolName: "Read", argsSummary: "x" });
  stream.handleEvent({ type: "aborted" });
  ok("打断收尾(── 已打断)进入新块", all().includes("── 已打断 ──"));
}

// ── RealtimeBackend(组件级,mock WS)──
// FakeSocket:捕获客户端发送,server() 驱动服务器事件;connectSocket 注入。
class FakeSocket {
  constructor() {
    this.sent = [];
    this.closed = false;
    this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
  open() { this.onopen?.(); }
  server(ev) { this.onmessage?.({ data: JSON.stringify(ev) }); }
  drop() { if (!this.closed) { this.closed = true; this.onclose?.({ code: 1006 }); } }
}

const findSent = (sock, type) => sock.sent.filter((e) => e.type === type);
/** Live 上行音频累计字节(realtime 版见 appendBytes)。 */
const liveAppendBytes = (sock) =>
  findSent(sock, "session.input_audio.append").reduce((acc, e) => acc + Buffer.from(e.audio, "base64").length, 0);
/** 驱动 realtime 握手到会话就绪(open → session.created → session.updated)。 */
const completeRtHandshake = (sock, id) => {
  sock.open();
  sock.server({ type: "session.created", session: { id } });
  sock.server({ type: "session.updated" });
};
/** 驱动 Live 握手到会话就绪(open → 客户端发 session.start → session.started)。 */
const completeLiveHandshake = (sock, id) => {
  sock.open();
  sock.server({ type: "session.started", session: { id } });
};

// PushQueue:fake 采音流(push 数据,end 结束迭代,fail 注入流 reject)。
class PushQueue {
  constructor() { this.q = []; this.waiters = []; this.ended = false; }
  push(v) { this.waiters.length ? this.waiters.shift().resolve(v) : this.q.push(v); }
  end() { this.ended = true; while (this.waiters.length) this.waiters.shift().resolve(undefined); }
  fail(err) { this.ended = true; while (this.waiters.length) this.waiters.shift().reject(err); }
  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.q.length) { yield this.q.shift(); continue; }
      if (this.ended) return;
      const v = await new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      if (v === undefined) return;
      yield v;
    }
  }
}

class FakeAudioDriver {
  constructor() {
    this.queue = new PushQueue();
    this.written = [];
    this.flushCount = 0;
    this.disposed = false;
    this.captureStarts = 0; // 采音管道拉起计数(竞态断言:off 后不得再起)
  }
  pushFrame(buf) { this.queue.push(buf); }
  startCapture() { this.captureStarts++; return { stream: this.queue, stop: () => this.queue.end() }; }
  startPlayback() {
    return {
      write: (pcm) => this.written.push(pcm),
      flush: () => this.flushCount++,
      stop: () => {},
    };
  }
  async probe() { return { captureAvailable: true, playbackAvailable: true }; }
  async dispose() { this.disposed = true; }
}

const RT_CFG = {
  realtimeModel: "gpt-realtime-2.1-mini",
  realtimeVoice: "marin",
  realtimeVad: "semantic",
  realtimeReasoningEffort: "low",
};

/** 组件测试的 realtime 首次重连退避(ms;第二次翻倍)。 */
const RT_TEST_RECONNECT_MS = 20;
/** 等过首次 / 第二次重连退避(留调度余量)。 */
const RT_BACKOFF_1 = RT_TEST_RECONNECT_MS * 3;
const RT_BACKOFF_2 = RT_TEST_RECONNECT_MS * 2 * 3;

/** 握手到 session.updated(sockets 数组支持重连测试:connectSocket 依次取)。 */
async function bootRealtime({ sockets, audio = null, captureRate = 24000, tools = [] } = {}) {
  const pool = sockets ?? [new FakeSocket()];
  const sock = pool[0];
  const backend = new RealtimeBackend({
    config: RT_CFG,
    apiKey: "sk-test",
    instructions: "测试指令",
    tools,
    audio,
    captureRate,
    connectSocket: () => pool.shift(),
    // 重连退避缩短(生产 1s 起翻倍;此前 5 处用例真睡共 ~6.5s)。
    timings: { reconnectBaseMs: RT_TEST_RECONNECT_MS },
  });
  const ready = backend.start();
  completeRtHandshake(sock, "sess_1");
  await ready;
  return { backend, sock, pool };
}

// 音频帧:24k PCM16 100ms。响帧方波 ±0.5 满幅(RMS 0.5 >> 阈值 0.025)。
const FRAME_24K_100MS = 4800;
const loudFrame = () => {
  const b = Buffer.alloc(FRAME_24K_100MS);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(i % 4 === 0 ? 16384 : -16384, i);
  return b;
};
const silentFrame = () => Buffer.alloc(FRAME_24K_100MS);
const appendBytes = (sock) =>
  sock.sent
    .filter((e) => e.type === "input_audio_buffer.append")
    .reduce((s, e) => s + Buffer.from(e.audio, "base64").length, 0);

{
  // /voice off 落在 start() 的 connect 等待期(2026-09-12 e2e-rt 竞态实发):慢 API + 快命令链时 off 早于 session.updated,
  // 管道尚未起、stop 是 no-op;若 this.audio 未摘,start() 尾部
  // `if (this.audio) startAudioPipeline()` 会把管道在 off 之后拉起——sox
  // 持续上行环境音、response done 后 audioActive()=true 卡 listening,
  // 文本模式永不回"就绪"(e2e-rt 三断言连锁 FAIL 的根因)。
  const audio = new FakeAudioDriver();
  const pool = [new FakeSocket()];
  const sock = pool[0];
  const backend = new RealtimeBackend({
    config: RT_CFG, apiKey: "sk-test", instructions: "i", tools: [],
    audio, captureRate: 24000, connectSocket: () => pool.shift(),
  });
  const ready = backend.start();
  sock.open();
  // 不发 session.updated:connect 挂起窗口内 /voice off 到达
  backend.setAudioDriver(null, 0);
  sock.server({ type: "session.updated" }); // 放行 connect → start() 尾部执行
  await ready;
  ok("off 在 connect 期间到达:start() 尾部不再拉起采音管道(竞态修复)",
    audio.captureStarts === 0);
  ok("off 在 connect 期间到达:state 停留 idle(不被拉回 listening)",
    backend.state === "idle");
  await backend.close();
}
{
  // 系统事件(任务结果)触发的回应不提供 wait_for_user,防汇报被静默吞掉;
  // 普通回应不覆盖工具表(沿用 session.tools)。
  const { backend, sock } = await bootRealtime({ tools: REALTIME_TOOLS });
  backend.injectSystemEvent("[系统事件] 后台任务已完成。");
  const sysCreate = sock.sent.filter((e) => e.type === "response.create").at(-1);
  const names = (sysCreate?.response?.tools ?? []).map((t) => t.name);
  ok("injectSystemEvent:response.create 覆盖工具表,去掉 wait_for_user、保留委派工具",
    names.length === REALTIME_TOOLS.length - 1 && !names.includes("wait_for_user") && names.includes("delegate_task"));
  sock.server({ type: "response.created", response: { id: "r_sys" } });
  sock.server({ type: "response.done", response: { id: "r_sys", status: "completed", output: [] } });
  backend.requestResponse();
  const userCreate = sock.sent.filter((e) => e.type === "response.create").at(-1);
  ok("requestResponse:普通回应不覆盖工具表", userCreate !== sysCreate && !userCreate?.response?.tools);
  await backend.close();
}
{
  // session.update schema(实测要点全对照)
  const { backend, sock } = await bootRealtime();
  const upd = sock.sent.find((e) => e.type === "session.update");
  const s = upd.session;
  ok("session.update 在握手后发出", !!upd);
  ok("output.format 带 rate(实测省略会报错)", s.audio.output.format.rate === 24000);
  ok("输入转写显式配置(默认关闭;gpt-transcribe 用复数 languages)", s.audio.input.transcription.model === "gpt-transcribe" && s.audio.input.transcription.languages?.join() === "zh,en,it" && !("language" in s.audio.input.transcription));
  ok("turn_detection:create_response=false + interrupt_response", s.audio.input.turn_detection.create_response === false && s.audio.input.turn_detection.interrupt_response === true);
  ok("semantic_vad 类型", s.audio.input.turn_detection.type === "semantic_vad");
  ok("音色与 instructions 注入", s.audio.output.voice === "marin" && s.instructions === "测试指令");
  ok("capabilities.backendKind=realtime", backend.capabilities.backendKind === "realtime");

  // 文本输入 + 响应触发(文本模态:无音频通道 → output_modalities text)
  await backend.submitTextInput("你好");
  backend.requestResponse();
  const item = sock.sent.find((e) => e.type === "conversation.item.create");
  ok("文本输入进会话(input_text item)", item?.item?.content?.[0]?.type === "input_text" && item.item.content[0].text === "你好");
  const create = sock.sent.filter((e) => e.type === "response.create").at(-1);
  ok("requestResponse 触发 response.create", !!create);
  ok("无音频通道时响应走文本模态", create?.response?.output_modalities?.[0] === "text");

  // 转写完成 → onUserText;斜杠轮 dropLastUserItem
  let userText = "";
  backend.onUserText((t) => (userText = t));
  sock.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_9", transcript: "帮看看目录" });
  ok("服务器转写 → onUserText(用户原话)", userText === "帮看看目录");
  backend.dropLastUserItem();
  const del = sock.sent.find((e) => e.type === "conversation.item.delete");
  ok("斜杠轮:音频 item 从会话删除", del?.item_id === "item_9");

  // 播报转写流:delta → done
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  sock.server({ type: "response.created", response: {} });
  sock.server({ type: "response.output_audio_transcript.delta", delta: "好的" });
  sock.server({ type: "response.output_audio_transcript.delta", delta: ",已开始" });
  ok("转写 delta 流式回调", chunks.some((c) => c.delta === "好的"));
  sock.server({ type: "response.output_audio_transcript.done", transcript: "好的,已开始" });
  ok("转写 done 完整文本回调", chunks.some((c) => c.done === "好的,已开始"));
  sock.server({ type: "response.done", response: { status: "completed", usage: {
    input_tokens: 1000,
    output_tokens: 80,
    input_token_details: { audio_tokens: 900, text_tokens: 100 },
    output_token_details: { audio_tokens: 60, text_tokens: 10, reasoning_tokens: 10 },
  } } });
  const u = backend.getUsageTokens();
  ok("usage 四项细分累计 + 上下文占用", u.inputAudio === 900 && u.inputText === 100 && u.outputAudio === 60 && u.outputText === 20 && u.contextTokens === 1080);
  ok("response.done 后回 idle(文本模态无麦克风)", backend.state === "idle");

  // /effort llm 映射落点:setReasoningEffort 的出站 session.update
  backend.setReasoningEffort("medium");
  const effortUpd = sock.sent.filter((e) => e.type === "session.update").at(-1);
  ok("setReasoningEffort → session.update(realtime reasoning 档)",
    effortUpd?.session?.type === "realtime" && effortUpd.session.reasoning?.effort === "medium");

  await backend.close();
  ok("close 关闭 socket", sock.closed);
}

{
  // 并发 response 分流契约(2026-09-01 实测丢屏定位):一次提问后服务器并发
  // 跑两个 response,转写 delta/done 交叉到达——chunk 必须按事件原生
  // response_id 归属,装配层据此分流渲染(后到者不再覆写先到者的流式块)。
  const { backend, sock } = await bootRealtime();
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  sock.server({ type: "response.created", response: { id: "resp_a" } });
  sock.server({ type: "response.created", response: { id: "resp_b" } });
  sock.server({ type: "response.output_audio_transcript.delta", delta: "A 说", response_id: "resp_a" });
  sock.server({ type: "response.output_audio_transcript.delta", delta: "B 说", response_id: "resp_b" });
  sock.server({ type: "response.output_audio_transcript.done", transcript: "A 完整", response_id: "resp_a" });
  sock.server({ type: "response.output_audio_transcript.done", transcript: "B 完整", response_id: "resp_b" });
  ok("并发 response:begin 均带各自 responseId",
    chunks.filter((c) => c.begin).some((c) => c.responseId === "resp_a") &&
    chunks.filter((c) => c.begin).some((c) => c.responseId === "resp_b"));
  ok("并发 response:delta/done 按事件原生 response_id 归属",
    chunks.find((c) => c.delta === "A 说")?.responseId === "resp_a" &&
    chunks.find((c) => c.delta === "B 说")?.responseId === "resp_b" &&
    chunks.find((c) => c.done === "A 完整")?.responseId === "resp_a" &&
    chunks.find((c) => c.done === "B 完整")?.responseId === "resp_b");
  await backend.close();
}

{
  // function calling:调用 → 回填 → 触发汇报
  const { backend, sock } = await bootRealtime();
  let call = null;
  backend.onFunctionCall((c) => (call = c));
  sock.server({
    type: "response.output_item.done",
    item: { type: "function_call", call_id: "call_1", name: "delegate_task", arguments: '{"task":"跑测试"}' },
  });
  ok("function call 回调(id/name/args)", call?.id === "call_1" && call.name === "delegate_task" && call.args === '{"task":"跑测试"}');
  backend.sendFunctionResult("call_1", "任务已启动");
  backend.requestResponse();
  const out = sock.sent.find((e) => e.type === "conversation.item.create" && e.item.type === "function_call_output");
  ok("工具结果回填(function_call_output)", out?.item?.call_id === "call_1" && out.item.output === "任务已启动");
  ok("回填后触发 response(模型口头确认)", sock.sent.filter((e) => e.type === "response.create").length === 1);

  // response 队列:进行中排队,空闲后 flush
  sock.server({ type: "response.created", response: {} });
  backend.requestResponse();
  ok("response 进行中:新请求排队", sock.sent.filter((e) => e.type === "response.create").length === 1);
  sock.server({ type: "response.done", response: { status: "completed" } });
  ok("response.done 后排队的请求补发", sock.sent.filter((e) => e.type === "response.create").length === 2);

  // speak:逐字播报指令 + minimal reasoning。
  // 此时第 2 个 response 在途,speak 排队;再推一个 response.done 触发补发。
  await backend.speak("好的,已开始。");
  sock.server({ type: "response.done", response: { status: "completed" } });
  const sp = sock.sent.filter((e) => e.type === "response.create").at(-1);
  ok("speak = 逐字播报指令 + minimal reasoning",
    sp.response.instructions.includes("逐字播报") && sp.response.instructions.includes("好的,已开始。") && sp.response.reasoning.effort === "minimal");
  await backend.close();
}

{
  // 生成完 ≠ 播完。response.done 时本地还有未播音频 → 保持 speaking,
  // 尾巴期 Esc 仍生效(不发 response.cancel,truncate 按实际播到的位置);播完回聆听
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootRealtime({ audio });
  let kinds = [];
  backend.onInterrupt((k) => kinds.push(k));
  const sayResponse = (id, ms) => {
    sock.server({ type: "response.created", response: { id } });
    sock.server({ type: "response.output_item.added", item: { type: "message", id: `msg_${id}` } });
    sock.server({ type: "response.output_audio.delta", response_id: id, delta: Buffer.alloc(48 * ms).toString("base64") });
    sock.server({ type: "response.done", response: { id, status: "completed" } });
  };
  sayResponse("r1", 3000); // 3s 音频瞬间生成完
  ok("realtime:done 时本地未播完 → 仍是 speaking", backend.state === "speaking" && !backend.generating);
  await sleep(200);
  const sentBefore = sock.sent.length;
  backend.interrupt();
  const after = sock.sent.slice(sentBefore);
  const trunc = after.find((e) => e.type === "conversation.item.truncate");
  ok("realtime:尾巴期 Esc 生效 —— 停播 + truncate,不发 response.cancel",
    kinds.join(",") === "stop" && audio.flushCount > 0 && backend.state === "listening"
      && !after.some((e) => e.type === "response.cancel") && trunc?.item_id === "msg_r1");
  ok("realtime:truncate 按实际播到的位置(远小于已写入的 3000ms)",
    trunc.audio_end_ms >= 100 && trunc.audio_end_ms < 1500);
  sayResponse("r2", 60);
  ok("realtime:短尾巴期间仍 speaking", backend.state === "speaking");
  await sleep(150);
  ok("realtime:本地播完后回 listening", backend.state === "listening");
  await backend.close();
}
{
  // 重连期新 socket 未 open → 上行直接丢弃(此前 send 抛错每批刷一条 send failed)
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootRealtime({ audio });
  backend.wsOpen = false; // 等价于断线后、新 socket 尚在 CONNECTING
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame());
  await sleep(80);
  ok("realtime:socket 未 open 时不上行", appendBytes(sock) === 0);
  await backend.close();
}
{
  // 发送门控:静音不发、人声 flush 预滚、拖尾续发
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootRealtime({ audio });
  for (let i = 0; i < 10; i++) audio.pushFrame(silentFrame());
  await sleep(80);
  ok("静音期不上行(只进预滚)", sock.sent.filter((e) => e.type === "input_audio_buffer.append").length === 0);
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame());
  await sleep(80);
  ok("人声开闸:预滚句首完整上送", appendBytes(sock) === 13 * FRAME_24K_100MS);
  const sentAtVoice = appendBytes(sock);
  for (let i = 0; i < 4; i++) audio.pushFrame(silentFrame());
  await sleep(80);
  ok("人声后静音仍续送(拖尾,服务器 VAD 断句需要)", appendBytes(sock) > sentAtVoice);

  // 播放期间持续上行 + barge-in 停播/truncate/通知装配层
  let interrupted = false;
  backend.onInterrupt(() => (interrupted = true));
  sock.server({ type: "response.created", response: {} });
  sock.server({ type: "response.output_item.added", item: { type: "message", id: "msg_1" } });
  // ≥40ms(1920 字节)才触发播放 flush(与 Cascading 合并阈值一致)
  sock.server({ type: "response.output_audio.delta", delta: Buffer.alloc(2400).toString("base64") });
  ok("音频 delta → speaking + 本地播放", backend.state === "speaking" && audio.written.length > 0);
  const beforePlayback = appendBytes(sock);
  for (let i = 0; i < 2; i++) audio.pushFrame(silentFrame());
  await sleep(80);
  ok("播放期间闸门保持开(barge-in 检测依赖连续上行)", appendBytes(sock) > beforePlayback);
  sock.server({ type: "input_audio_buffer.speech_started" });
  ok("speech_started(播报中)= barge-in:truncate + 停播 + onInterrupt",
    interrupted && sock.sent.some((e) => e.type === "conversation.item.truncate" && e.item_id === "msg_1") && audio.flushCount > 0 && backend.state === "listening");
  sock.server({ type: "response.done", response: { status: "cancelled" } });
  ok("response.done 后回 listening(语音模态麦克风在线)", backend.state === "listening");
  await backend.close();
  ok("close 销毁音频驱动", audio.disposed);
}

{
  // 影子会话:replayHistory 触发重连重建 + 回放 + 提示
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const notices = [];
  const { backend } = await bootRealtime({ sockets: [sock1, sock2] });
  backend.onNotice((m) => notices.push(m));
  await backend.submitTextInput("之前的问题");
  sock1.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "语音原话" });
  backend.replayHistory([
    { role: "user", content: "摘要或原话" },
    { role: "assistant", content: "之前的回复" },
  ]);
  await sleep(80);
  // 重连的新 socket 需手动驱动握手
  completeRtHandshake(sock2, "sess_2");
  await sleep(50);
  const items = sock2.sent.filter((e) => e.type === "conversation.item.create");
  // replayHistory 是替换语义(时间线为唯一权威):旧 shadow 条目不再回放。
  ok("重连后回放影子会话(replay 替换语义)",
    items.length === 2 && items.some((e) => e.item?.content?.[0]?.text === "之前的回复") &&
    !items.some((e) => e.item?.content?.[0]?.text === "之前的问题"));
  // content type 按角色:user=input_text / assistant=output_text(实测:"text" 被拒收,
  // 历史上下文残缺会让模型接错话题)
  const replayedTypes = items.map((e) => `${e.item.role}:${e.item.content[0].type}`).sort();
  ok("回放 content type 按角色(input_text/output_text)",
    replayedTypes.join(",") === "assistant:output_text,user:input_text");
  ok("重连成功提示", notices.some((m) => m.includes("已重建")));
  ok("旧连接被关闭", sock1.closed);

  // /clear:resetSession 关旧会话重连(影子已清,不回放)
  await backend.resetSession();
  ok("resetSession 关闭旧会话(/clear 双清)", sock2.closed);
  await backend.close();
}

{
  // 断线自动重连:非主动关闭 → 重连退避 → 影子重放 + 断线期输入补发
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const sock3 = new FakeSocket();
  const { backend } = await bootRealtime({ sockets: [sock1, sock2, sock3] });
  await backend.submitTextInput("断线前的话");
  const notices = [];
  backend.onNotice((m) => notices.push(m));
  sock1.drop(); // 模拟网络断(非主动 close)
  await sleep(RT_BACKOFF_1); // 等过首次退避
  completeRtHandshake(sock2, "sess_3");
  await sleep(50);
  const items = sock2.sent.filter((e) => e.type === "conversation.item.create");
  ok("断线重连:影子(含断线前输入)自动重放", items.some((e) => e.item?.content?.[0]?.text === "断线前的话"));
  ok("断线恢复提示", notices.some((m) => m.includes("已重建")));

  // 陈旧 socket 的迟到 onclose(reconnect 主动关旧连接后异步晚到):
  // 身份守卫必须忽略(drop() 的 closed 防重复挡不住它),否则 handleDisconnect
  // 会把新连接作废、后续输入被排队不发。
  sock1.onclose?.({ code: 1000 });
  await backend.submitTextInput("迟到关闭后的输入");
  await sleep(50);
  ok("陈旧 onclose 迟到:新会话不受影响(输入仍走当前连接)",
    sock2.sent.some((e) => e.item?.content?.[0]?.text === "迟到关闭后的输入"));

  // 未连接期间输入排队,恢复后补发(退避已翻倍)
  sock2.drop();
  await sleep(50);
  await backend.submitTextInput("断线期间打的字");
  await sleep(RT_BACKOFF_2);
  completeRtHandshake(sock3, "sess_4");
  await sleep(50);
  ok("断线期间输入排队,重连后补发", sock3.sent.some((e) => e.item?.content?.[0]?.text === "断线期间打的字"));
  await backend.close();
}

{
  // 上下文逼近 128k → NOTICE_CONTEXT_LIMIT
  const { backend, sock } = await bootRealtime();
  const notices = [];
  backend.onNotice((m) => notices.push(m));
  sock.server({ type: "response.created", response: {} });
  sock.server({ type: "response.done", response: { status: "completed", usage: {
    input_tokens: 99000, output_tokens: 5000,
    input_token_details: { audio_tokens: 99000, text_tokens: 0 },
    output_token_details: { audio_tokens: 5000, text_tokens: 0 },
  } } });
  ok("上下文超阈值触发影子重建通知", notices.includes(NOTICE_CONTEXT_LIMIT));
  await backend.close();
}

{
  // 重连后陈旧 item id 不再发送:断线前记录的
  // assistant item id 属于旧会话,interrupt/dropLastUserItem 不得拿它打新会话。
  const sock1 = new FakeSocket();
  const sock2 = new FakeSocket();
  const { backend } = await bootRealtime({ sockets: [sock1, sock2] });
  // 进入 speaking 并记录 assistant item id
  sock1.server({ type: "response.created", response: {} });
  sock1.server({ type: "response.output_item.added", item: { type: "message", id: "msg_old" } });
  sock1.server({ type: "response.output_audio.delta", delta: Buffer.alloc(2400).toString("base64") });
  sock1.drop(); // 断线(重连自动排)
  await sleep(RT_BACKOFF_1);
  completeRtHandshake(sock2, "sess_new");
  await sleep(50);
  backend.interrupt(); // 新会话上打断:不得向新会话发旧 item 的 truncate
  ok("重连后 interrupt 不发陈旧 truncate",
    !sock2.sent.some((e) => e.type === "conversation.item.truncate"));
  backend.dropLastUserItem();
  ok("重连后 dropLastUserItem 不发陈旧 delete",
    !sock2.sent.some((e) => e.type === "conversation.item.delete"));
  await backend.close();
}

// ── realtime 会话生命周期 ──
{
  // ② 握手期服务器拒绝(session.update 非法 → 'error' 事件,socket 不关):
  // readyPromise 必须 reject,否则 start()/reconnect() 永久挂起。
  const sock = new FakeSocket();
  const backend = new RealtimeBackend({
    config: RT_CFG, apiKey: "sk-test", instructions: "t", tools: [],
    connectSocket: () => sock, connectTimeoutMs: 2000,
  });
  const ready = backend.start();
  sock.open();
  sock.server({ type: "session.created", session: { id: "s" } });
  sock.server({ type: "error", error: { type: "invalid_request_error", message: "Unknown voice 'x'" } });
  let msg = "";
  await ready.catch((e) => (msg = e.message));
  ok("握手期 error → start() 拒绝(不永久挂起)", msg.includes("会话配置被服务器拒绝"));
  ok("被拒连接主动关闭(socket 不残留)", sock.closed);
  await backend.close();
}
{
  // ② 握手超时:服务器不回 session.updated 也不关 socket(官方语义 session
  // stays open),onerror/onclose 都不会来,只能自己掐表兜底。
  const sock = new FakeSocket();
  const backend = new RealtimeBackend({
    config: RT_CFG, apiKey: "sk-test", instructions: "t", tools: [],
    connectSocket: () => sock, connectTimeoutMs: 80,
  });
  const ready = backend.start();
  sock.open();
  let msg = "";
  await ready.catch((e) => (msg = e.message));
  ok("握手超时 → start() 拒绝", msg.includes("连接超时"));
  ok("超时连接关闭", sock.closed);
  await backend.close();
}
{
  // ⑤ 首连失败恢复:此前 running=false 挡死一切恢复路径(/voice on、/clear、
  // 文本输入全静默进 outbox),唯一出路是重启进程。现在死会话上的输入自动
  // 触发重连并补发排队消息。
  const bad = new FakeSocket(), good = new FakeSocket();
  const pool = [bad, good];
  const backend = new RealtimeBackend({
    config: RT_CFG, apiKey: "sk-test", instructions: "t", tools: [],
    connectSocket: () => pool.shift(), connectTimeoutMs: 2000,
  });
  const first = backend.start();
  bad.open();
  bad.server({ type: "session.created", session: { id: "s" } });
  bad.server({ type: "error", error: { type: "invalid_request_error", message: "bad voice" } });
  await first.catch(() => {});
  await backend.submitTextInput("死会话期间的输入");
  completeRtHandshake(good, "s2");
  await sleep(50);
  ok("死会话输入触发自动重连并补发",
    good.sent.some((e) => e.type === "conversation.item.create" && e.item?.content?.[0]?.text === "死会话期间的输入"));
  await backend.close();
}
{
  // ① 采音流 reject(驱动报错):不得成为 unhandledRejection(Node 15+ 默认
  // 杀整个进程),应上报 + 拆管道;WS 会话保留,响应降级文本模态。
  let unhandled = null;
  const onUnhandled = (e) => (unhandled = e);
  process.on("unhandledRejection", onUnhandled);
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootRealtime({ audio });
  const errors = [];
  backend.onError((m) => errors.push(m));
  audio.queue.fail(new Error("sox died"));
  await sleep(50);
  ok("采音流 reject → 上报采集中断", errors.some((m) => m.includes("采集中断")));
  ok("管道拆除后状态回 idle", backend.state === "idle");
  backend.requestResponse();
  const create = sock.sent.filter((e) => e.type === "response.create").at(-1);
  ok("会话保留:响应降级文本模态", create?.response?.output_modalities?.[0] === "text");
  ok("无 unhandledRejection 泄漏(不崩进程)", unhandled === null);
  process.off("unhandledRejection", onUnhandled);
  await backend.close();
}
{
  // ① 采音流静默结束(sox 进程被杀后 stdout EOF / AEC 浏览器 ws 断开):
  // 同样上报,不再"UI 显示聆听、语音无声死亡"。
  const audio = new FakeAudioDriver();
  const { backend } = await bootRealtime({ audio });
  const errors = [];
  backend.onError((m) => errors.push(m));
  audio.queue.end();
  await sleep(50);
  ok("采音流意外结束 → 上报(不再静默死亡)", errors.some((m) => m.includes("意外结束")));
  await backend.close();
}
{
  // ⑦ Esc 全停:排队中的播报 response 一并丢弃,done(cancelled) 后不再创建
  // (与 cascading 的 speakQueue=[] 语义对齐;修复前 RVA 会继续播用户刚叫停的内容)。
  const { backend, sock } = await bootRealtime();
  backend.requestResponse();
  sock.server({ type: "response.created", response: { id: "r1" } });
  await backend.speak("任务完成");
  backend.interrupt();
  sock.server({ type: "response.done", response: { id: "r1", status: "cancelled" } });
  await sleep(20);
  ok("Esc 清空排队 response(done 后不补建)",
    sock.sent.filter((e) => e.type === "response.create").length === 1);
  ok("Esc 发出 response.cancel", sock.sent.some((e) => e.type === "response.cancel"));
  await backend.close();
}
{
  // ⑧a 断线期连发两次请求:重连后第一个 create 上线路、完成后排队项才补发——
  // 修复前两次都各自看到"无进行中 response"而双发,第二个被服务器拒绝、丢一轮。
  const s1 = new FakeSocket(), s2 = new FakeSocket();
  const { backend } = await bootRealtime({ sockets: [s1, s2] });
  s1.drop();
  await sleep(50);
  backend.requestResponse();
  backend.requestResponse();
  await sleep(RT_BACKOFF_1);
  completeRtHandshake(s2, "sess_x");
  await sleep(50);
  ok("断线期两次请求:重连后不双发", s2.sent.filter((e) => e.type === "response.create").length === 1);
  s2.server({ type: "response.created", response: { id: "rr" } });
  s2.server({ type: "response.done", response: { status: "completed" } });
  await sleep(20);
  ok("首个完成后排队项才补发(队列语义保持)",
    s2.sent.filter((e) => e.type === "response.create").length === 2);
  await backend.close();
}
{
  // ⑧b 创建期错误(已发 create、created 未到:response.cancel 无可取消对象等):
  // 该 response 永不出现、done 也不会来,标志必须清掉,否则会话永久哑掉。
  const { backend, sock } = await bootRealtime();
  const errors = [];
  backend.onError((m) => errors.push(m));
  backend.requestResponse();
  sock.server({ type: "error", error: { type: "invalid_request_error", message: "no response found to cancel" } });
  await sleep(20);
  backend.requestResponse();
  ok("创建期错误不卡死 response 队列(第二条照常发出)",
    sock.sent.filter((e) => e.type === "response.create").length === 2);
  ok("服务器错误照常上报", errors.some((m) => m.includes("no response found")));
  await backend.close();
}
{
  // ⑬ 陈旧 socket 的迟到 onmessage(reconnect 关旧连接后缓冲事件晚到):
  // 身份守卫必须忽略(修复前迟到 response.created 会把新会话推进 thinking、
  // 迟到 done 会提前 flush 队列)。
  const s1 = new FakeSocket(), s2 = new FakeSocket();
  const { backend } = await bootRealtime({ sockets: [s1, s2] });
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  s1.drop();
  await sleep(RT_BACKOFF_1);
  completeRtHandshake(s2, "sess_n");
  await sleep(50);
  const stateBefore = backend.state;
  s1.server({ type: "response.created", response: { id: "ghost" } });
  s1.server({ type: "response.done", response: { id: "ghost", status: "completed" } });
  await sleep(20);
  ok("陈旧 onmessage 迟到:状态与转写流均不受影响",
    backend.state === stateBefore && chunks.length === 0);
  await backend.close();
}

{
  // ⑥ 双源流分块:agent 事件流(后台任务文本)与 realtime 播报转写并发写流,
  // 修复前共用一个流式块——先到的 message_end 用自己的 fullText 覆盖整块,
  // 另一方的文字从屏幕消失(response_id 分流只解了
  // realtime-vs-realtime,agent-vs-transcript 仍共块)。
  const stream = new ConversationStream("你", "RVA");
  const lines = () => stream.container.render(120).map(strip).join("\n");
  stream.handleEvent({ type: "started", agentName: "Pi" });
  stream.handleEvent({ type: "text_delta", delta: "任务文本第一段" });
  stream.handleEvent({ type: "text_delta", delta: "语音确认" }, "transcript"); // 语音插话确认(块懒创建自带标签)
  stream.handleEvent({ type: "text_delta", delta: " 继续任务输出" }); // 任务文本继续
  stream.handleEvent({ type: "message_end", fullText: "语音确认" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "任务文本第一段 继续任务输出" });
  stream.handleEvent({ type: "settled" });
  const out = lines();
  ok("转写与 agent 文本互不覆写(两段都完整在屏)",
    out.includes("语音确认") && out.includes("任务文本第一段 继续任务输出"));
  // 反向顺序:转写先完成、agent message_end 后到,同样不得吃掉转写文本。
  stream.handleEvent({ type: "text_delta", delta: "第二轮任务" });
  stream.handleEvent({ type: "text_delta", delta: "第二轮播报" }, "transcript");
  stream.handleEvent({ type: "message_end", fullText: "第二轮任务" });
  stream.handleEvent({ type: "message_end", fullText: "第二轮播报" }, "transcript");
  const out2 = lines();
  ok("agent 收尾不覆写转写块(顺序无关)",
    out2.includes("第二轮任务") && out2.includes("第二轮播报"));
}

{
  // ⑩ 零内容取消:thinking 期按 Esc(首个转写 delta 前)→ done(cancelled)
  // 且无任何文本,done 也必须发(cancelled 标记)——装配层据此就地消费
  // "(播报被打断)"标志;修复前无任何 done 事件,标志滞留到下一个无关
  // response 头上错误补写。
  const { backend, sock } = await bootRealtime();
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  sock.server({ type: "response.created", response: { id: "rc" } });
  backend.interrupt(); // thinking 期 Esc
  sock.server({ type: "response.done", response: { id: "rc", status: "cancelled" } });
  await sleep(20);
  const cancelChunk = chunks.find((c) => c.cancelled);
  ok("零内容取消 → done(cancelled) 事件发出(标志可就地消费)",
    cancelChunk !== undefined && cancelChunk.done === "");
  await backend.close();
}

// ── GPT-Live:LiveBackend(组件级,mock WS)──
// 复用上方 realtime 组的 FakeSocket/PushQueue/FakeAudioDriver/loud/silent 帧;
// 时长参数经 timings 注入缩短等待(生产常量见 live-backend.ts 文件头)。
const LV_CFG = { liveModel: "gpt-live-1.2", liveVoice: "marin" };
const LV_TIMINGS = {
  segmentGapMs: 80, delegationSettleMs: 30, delegationSettleMaxMs: 150,
  audioIdleMs: 250, suppressClearMs: 100, bargeRevokeMs: 60, gateTailMs: 150,
  reconnectBaseMs: 60, closeTimeoutMs: 100,
};

/** 握手到 session.started(sockets 数组支持重连测试:connectSocket 依次取)。 */
async function bootLive({ sockets, audio = null, captureRate = 24000 } = {}) {
  const pool = sockets ?? [new FakeSocket()];
  const sock = pool[0];
  const backend = new LiveBackend({
    config: LV_CFG, apiKey: "sk-test", instructions: "live 指令",
    audio, captureRate, connectSocket: () => pool.shift(),
    timings: LV_TIMINGS,
  });
  const ready = backend.start();
  completeLiveHandshake(sock, "live_1");
  await ready;
  return { backend, sock, pool };
}

const inputDeltas = (sock, startMs, endMs, text) =>
  sock.server({ type: "session.input_transcript.delta", delta: text, start_ms: startMs, end_ms: endMs });
const outputDeltas = (sock, startMs, endMs, text) =>
  sock.server({ type: "session.output_transcript.delta", delta: text, start_ms: startMs, end_ms: endMs });
/** 有声下行音频块(方波 PCM16,RMS≈12000):能量检测下"在播报"的判据。 */
const loudAudioDelta = () => {
  const b = Buffer.alloc(2400);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE((i >> 2) % 2 === 0 ? 12000 : -12000, i);
  return b.toString("base64");
};
/** 静音下行音频块:模型不出声时服务端仍在推的填充帧(RMS 0)。 */
const silentAudioDelta = () => Buffer.alloc(2400).toString("base64");

{
  // 握手与 session.start schema(session 键包裹、format 对象、无 session.created)
  const { backend, sock } = await bootLive();
  const start = sock.sent.find((e) => e.type === "session.start");
  ok("session.start 在 ws open 后即发(不等 session.created)", !!start && !!start.event_id);
  const s = start.session;
  ok("配置包在 session 键下 + 模型/指令", s.model === "gpt-live-1.2" && s.instructions === "live 指令");
  ok("audio.format 是对象 {type, rate}(非 pcm16 字符串)",
    s.audio.format.type === "audio/pcm" && s.audio.format.rate === 24000);
  ok("音色/delegation/store", s.audio.output.voice === "marin" && s.delegation.type === "client" && s.store === false);
  ok("空种子 input=[](启动无历史)", Array.isArray(s.input) && s.input.length === 0);
  ok("capabilities.backendKind=live + 全双工", backend.capabilities.backendKind === "live" && backend.capabilities.fullDuplex);
  await backend.close();
}
{
  // 握手期 error → start() 拒绝(保底不挂死)
  const sock = new FakeSocket();
  const backend = new LiveBackend({
    config: LV_CFG, apiKey: "sk-test", instructions: "t",
    connectSocket: () => sock, connectTimeoutMs: 2000, timings: LV_TIMINGS,
  });
  const ready = backend.start();
  sock.open();
  sock.server({ type: "error", error: { type: "invalid_request_error", message: "unknown voice" } });
  let msg = "";
  await ready.catch((e) => (msg = e.message));
  ok("握手期 error → start() 拒绝", msg.includes("会话配置被服务器拒绝"));
  ok("被拒连接主动关闭", sock.closed);
  await backend.close();
}
{
  // 聚段器:间隙并段 / 超隙切段 / 迟到 fragment 并入
  const { backend, sock } = await bootLive();
  const segs = [];
  backend.onUserSegment((t) => segs.push(t));
  inputDeltas(sock, 1000, 1200, "帮我看");
  inputDeltas(sock, 1200, 1600, "一下目录"); // 时间线连续(0 间隙)→ 并入
  await sleep(150);
  ok("同段 delta 拼接封口", segs.length === 1 && segs[0] === "帮我看一下目录");
  inputDeltas(sock, 5000, 5200, "第二段");
  inputDeltas(sock, 4900, 4950, "迟到"); // 迟到 fragment:start_ms 早于段首,负间隙并入
  await sleep(150);
  ok("超隙切段 + 迟到 fragment 并入当前段", segs.length === 2 && segs[1] === "第二段迟到");
  await backend.close();
}
{
  // 委派组装:settle 期间新 delta 并入 → 拼接原话;段封口(pushUser)
  // 先于 onDelegation(转交事件)——Live 的时间线写入时序。
  const { backend, sock } = await bootLive();
  const events = [];
  backend.onUserSegment((t) => events.push(["user", t]));
  backend.onDelegation((d) => events.push(["delegation", d]));
  inputDeltas(sock, 1000, 1500, "跑一下");
  sock.server({ type: "session.delegation.created", offset_ms: 2000, delegation: { id: "item_a", type: "delegation", target: "client" } });
  inputDeltas(sock, 1600, 1700, "测试"); // settle 窗口内的后续转写(用户未说完)并入
  await sleep(80);
  ok("settle 到期 force-seal + 原话拼接(无理解层改写)",
    events.some(([k, v]) => k === "delegation" && v.delegationId === "item_a" && v.taskText === "跑一下测试"));
  ok("pushUser(段封口)先于 onDelegation(转交)",
    events.findIndex(([k]) => k === "user") < events.findIndex(([k]) => k === "delegation"));
  ok("settle 窗口后回 idle(无音频)", backend.state === "idle");
  await backend.close();
}
{
  // 委派组装:offset_ms 界定——只纳入 offset 之前开始的段,之后的留给下一段
  const { backend, sock } = await bootLive();
  const segs = [];
  const delegations = [];
  backend.onUserSegment((t) => segs.push(t));
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 1100, "早段");
  await sleep(150); // 封口入池
  inputDeltas(sock, 3000, 3100, "晚段"); // 开段(始于 offset 之后)
  sock.server({ type: "session.delegation.created", offset_ms: 2000, delegation: { id: "item_b", type: "delegation", target: "client" } });
  await sleep(150); // settle(30)到期 + 晚段按间隙封口(80)
  ok("offset 界定:任务文本只含 offset 前的段",
    delegations.length === 1 && delegations[0].taskText === "早段");
  ok("offset 后的开段不被 force-seal,稍后自然封口",
    segs.length === 2 && segs[1] === "晚段");
  await backend.close();
}
{
  // 委派组装兜底:无任何用户段 → settle 超时强制空文本提交(装配层
  // 经 instructions 告知模型)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  sock.server({ type: "session.delegation.created", offset_ms: 5000, delegation: { id: "item_c", type: "delegation", target: "client" } });
  await sleep(200); // 超过 delegationSettleMaxMs 150
  ok("空文本兜底:onDelegation(taskText=\"\")", delegations.length === 1 && delegations[0].taskText === "");
  ok("兜底后状态回 idle", backend.state === "idle");
  await backend.close();
}
{
  // 委派组装兜底:delegation 早于首段封口 → 等首段封口再组装(不等满 2s)
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  sock.server({ type: "session.delegation.created", offset_ms: 3000, delegation: { id: "item_d", type: "delegation", target: "client" } });
  await sleep(10);
  inputDeltas(sock, 1000, 1500, "等到的段");
  await sleep(120); // 段按间隙封口(80ms)< settleMax 150ms → 封口即组装
  ok("首段封口即组装(不等 settle 超时)", delegations.length === 1 && delegations[0].taskText === "等到的段");
  await backend.close();
}
{
  // 回归:barge-in 回 listening 后组装窗口仍在途时按 Esc——
  // interrupt 状态守卫不得跳过组装拆除(修复前 settle 到期任务复活)。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(10); // speaking
  sock.server({ type: "session.delegation.created", offset_ms: 3000, delegation: { id: "item_g", type: "delegation", target: "client" } }); // 组装开窗 → thinking
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() }); // 回 speaking
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame()); // barge-in → listening
  await sleep(20);
  ok("前置:barge-in 后 listening 且组装在途", backend.state === "listening" && delegations.length === 0);
  backend.interrupt(); // Esc:修复前被状态守卫 early-return,组装存活
  await sleep(200); // > delegationSettleMaxMs 150
  ok("Esc 在 listening 期拆除在途组装(settle 到期不再复活任务)", delegations.length === 0);
  await backend.close();
}
{
  // 回归:awaitingFirstSeal 窗口内模型开口(投影保序强制封口)
  // 不得提前终结组装——半句不进任务文本;组装由自然封口收口(全句)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  const segs = [];
  backend.onDelegation((d) => delegations.push(d));
  backend.onUserSegment((t) => segs.push(t));
  sock.server({ type: "session.delegation.created", offset_ms: 3000, delegation: { id: "item_f", type: "delegation", target: "client" } });
  await sleep(10);
  inputDeltas(sock, 1000, 1500, "帮我创建"); // 首段在途(转写滞后场景)
  outputDeltas(sock, 1600, 1700, "好的"); // 模型开口 → 强制封口(保序)
  await sleep(10);
  ok("模型开口的强制封口不提前终结组装(半句不提交)",
    delegations.length === 0 && segs.length === 1 && segs[0] === "帮我创建");
  inputDeltas(sock, 1800, 2200, "一个文件"); // 句子剩余部分(新段,始于 offset 前)
  await sleep(150); // 自然封口(80)先于 settleMax(150)→ 封口即组装
  ok("自然封口收口组装(任务文本含全句)",
    delegations.length === 1 && delegations[0].taskText === "帮我创建一个文件");
  await backend.close();
}
{
  // 护栏:在途段始于 offset 前(池非空)+ 回复开段强制封口 →
  // settle 到期仍拼到完整原话(强制封口只提前入池,不截断任务文本)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 1100, "帮我校准"); // 在途,始于 offset 前
  sock.server({ type: "session.delegation.created", offset_ms: 1500, delegation: { id: "item_h", type: "delegation", target: "client" } });
  inputDeltas(sock, 1200, 1300, "并检查结果"); // settle 窗口内并入
  outputDeltas(sock, 1400, 1500, "好的"); // 回复开段 → 强制封口(仅入池)
  await sleep(200); // > settle 30 + gap 80
  ok("强制封口不截断任务:settle 到期仍拼全量原话",
    delegations.length === 1 && delegations[0].taskText === "帮我校准并检查结果");
  await backend.close();
}
{
  // 话题边界(二轮实测坐实:两次委派任务文本全是用户对话原话):
  // 模型口头回答过的闲聊不再进任务;边界快照时点 = delegation.created,
  // 之后的口头确认不追溯排除本轮请求。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 1500, "今天天气怎么样");
  await sleep(120); // 闲聊段封口入池
  outputDeltas(sock, 1600, 1800, "还不错");
  await sleep(120); // 模型口头回复封口 → 话题边界前移
  inputDeltas(sock, 3000, 3600, "帮我创建一个 hello.txt");
  sock.server({ type: "session.delegation.created", offset_ms: 5000, delegation: { id: "item_i", type: "delegation", target: "client" } });
  await sleep(100); // settle 30 + 段封口
  ok("话题边界:模型已口头回答的闲聊不进任务,只收当前请求",
    delegations.length === 1 && delegations[0].taskText === "帮我创建一个 hello.txt");
  ok("被排除段进对话背景(执行 prompt 可见,屏幕/时间线不见)",
    delegations[0].contextText === "今天天气怎么样");
  await backend.close();
}
{
  // 澄清流程:用户提任务 → 模型口头澄清提问 → 用户答
  // → 委派——任务文本只含答句,原请求经对话背景附给执行 prompt(两全:屏幕
  // 干净 + Agent 可还原任务)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 2000, "帮我把测试跑一下");
  await sleep(120); // 原请求封口入池
  outputDeltas(sock, 5000, 5800, "整个套件都跑还是只跑src");
  await sleep(120); // 澄清提问封口 → 边界越过原请求
  inputDeltas(sock, 9000, 9800, "整个套件");
  await sleep(120); // 答句封口入池
  sock.server({ type: "session.delegation.created", offset_ms: 11000, delegation: { id: "item_j", type: "delegation", target: "client" } });
  await sleep(100);
  ok("澄清流程:任务文本 = 答句(不含原请求)",
    delegations.length === 1 && delegations[0].taskText === "整个套件");
  ok("澄清流程:原请求进对话背景(Agent 可还原)",
    delegations[0].contextText === "帮我把测试跑一下");
  const prompt = delegatedTaskPrompt(delegations[0].taskText, "/tmp/demo-proj", delegations[0].contextText);
  ok("执行 prompt 含对话背景段 + 任务缀尾", prompt.includes("## 对话背景") && prompt.includes("帮我把测试跑一下") && prompt.endsWith("整个套件"));
  await backend.close();
}
{
  // 非语言注记剥离(2026-09-12 三轮实测:任务文本带 [inhale]/[clear throat];
  // 注记可被段间隙切开——「[inhale」与「]」分属两段,过滤须在拼接后进行)。
  // 「你:」行/时间线仍记原文,剥离只发生在任务文本与对话背景。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 1200, " [inhale");
  await sleep(120); // 注记段封口
  inputDeltas(sock, 2000, 2600, "]你看一下目录里有什么");
  sock.server({ type: "session.delegation.created", offset_ms: 2800, delegation: { id: "item_k", type: "delegation", target: "client" } });
  await sleep(100); // settle 30 + 段封口
  ok("任务文本剥离跨段切开的非语言注记([inhale]+] 拼接后过滤)",
    delegations.length === 1 && delegations[0].taskText === "你看一下目录里有什么");
  await backend.close();
}
{
  // 注记变体(词表词条是常见变体的前缀——laugh ⊂ laughs/laughing、
  // breath ⊂ breathing;无变体容忍时 [laughs] 被剥成「s]」碎屑残渣,静默且
  // 比不剥更糟)。句中注记剥后残留单空格(尾部不吞空格:英文文本会粘连)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 1600, "好啊 [laughs] 帮我看看 [breathing] 目录里有什么");
  sock.server({ type: "session.delegation.created", offset_ms: 1800, delegation: { id: "item_n", type: "delegation", target: "client" } });
  await sleep(100);
  ok("注记变体剥净无残渣(laughs/laughing/breathing 不再产生「s]」「ing]」碎屑)",
    delegations.length === 1 && delegations[0].taskText === "好啊 帮我看看 目录里有什么");
  await backend.close();
}
{
  // 非语言注记剥离·对话背景通道:被话题边界排除的段同样剥注记(执行 prompt
  // 干净;背景横跨多行,过滤不得吞段间换行)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 800, 850, "再说点别的"); // 早于边界的另一段(间隙 150 > 80,独立成段)
  await sleep(120); // 封口
  inputDeltas(sock, 1000, 1500, "先 [clear throat 随便聊聊");
  await sleep(120);
  outputDeltas(sock, 1600, 1800, "好");
  await sleep(120); // 口头回复封口 → 边界前移
  inputDeltas(sock, 3000, 3600, "帮我看下 package.json");
  sock.server({ type: "session.delegation.created", offset_ms: 3800, delegation: { id: "item_l", type: "delegation", target: "client" } });
  await sleep(100);
  ok("对话背景剥注记且不吞换行", delegations.length === 1 && delegations[0].contextText === "再说点别的\n先随便聊聊");
  ok("任务文本不受背景注记影响", delegations[0].taskText === "帮我看下 package.json");
  await backend.close();
}
{
  // 全注记段剥离后为空 → 组装失败兜底路径(cli 侧空文本 instructions 告知)
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  inputDeltas(sock, 1000, 1200, "[laugh]");
  sock.server({ type: "session.delegation.created", offset_ms: 1400, delegation: { id: "item_m", type: "delegation", target: "client" } });
  await sleep(100);
  ok("全注记段剥离后任务文本为空(走空文本兜底)", delegations.length === 1 && delegations[0].taskText === "");
  await backend.close();
}
{
  // 欠委派约束(三轮实测:模型凭 replay 历史里的过时任务结果直答「目录有
  // 几个文件」——答 3 实际 8):instructions 必须含
  // 「历史结果过时须重查」约束,防模型把记忆当刚查到的结果。
  ok("LIVE_INSTRUCTIONS 含欠委派约束(历史任务结果可能过时,当前态问题必须先委派核实)",
    LIVE_INSTRUCTIONS.includes("可能已经过时") && LIVE_INSTRUCTIONS.includes("必须先交给后台核实") && LIVE_INSTRUCTIONS.includes("不要把记忆中的旧结果当作刚查到的结果"));
}
{
  // Live prompt 按官方 live-prompting 模板——三个 policy 标题原样保留、
  // gpt-live-1.1 起用自然语言 Delegate 措辞(1.2 模板相同,不用 SpawnThinking token);后台能力含联网(否则查新闻被拒答)。
  ok("LIVE_INSTRUCTIONS = 官方 1.1 / 1.2 模板(三 policy 标题 + Delegate 两段,无 SpawnThinking)+ 后台能力含联网",
    ["Backchannel policy:", "Interruption policy:", "Delegation policy:", "Backend tools:",
      "Delegate to the backend when:", "Do not delegate when:"].every((t) => LIVE_INSTRUCTIONS.includes(t))
    && !LIVE_INSTRUCTIONS.includes("SpawnThinking")
    && LIVE_INSTRUCTIONS.includes("上网搜索") && LIVE_INSTRUCTIONS.includes("用户明确要求交给后台做"));
  // 已存配置里的旧默认 gpt-live-1 / 1.1 无感升级到 1.2;其它显式值原样保留。
  ok("liveModel 迁移:gpt-live-1 / 1.1 → gpt-live-1.2,缺省 = 1.2,其它值保留",
    ["gpt-live-1", "gpt-live-1.1"].every((m) => normalizeUserConfig({ liveModel: m }).liveModel === "gpt-live-1.2")
    && normalizeUserConfig({}).liveModel === "gpt-live-1.2"
    && normalizeUserConfig({ liveModel: "gpt-live-9" }).liveModel === "gpt-live-9");
  // realtime 同口径:能力边界 + 联网/明确要求两条触发,工具描述不再只写编码任务。
  const delegateTool = REALTIME_TOOLS.find((t) => t.name === "delegate_task");
  ok("REALTIME_INSTRUCTIONS 含能力边界与联网/明确要求触发,delegate_task 描述含上网搜索",
    REALTIME_INSTRUCTIONS.includes("你自己不能联网") && REALTIME_INSTRUCTIONS.includes("需要实时或外部信息")
    && REALTIME_INSTRUCTIONS.includes("用户明确要求交给后台做") && REALTIME_INSTRUCTIONS.includes("# 语言")
    && Boolean(delegateTool?.description.includes("上网搜索")));
  // 官方 voice-prompting 空操作工具——背景声/旁人对话调 wait_for_user 不出声;
  // 明显在对助手说但听不清仍要问一句(官方:不清楚的请求不用 wait)。
  const waitTool = REALTIME_TOOLS.find((t) => t.name === "wait_for_user");
  ok("REALTIME_TOOLS 含 wait_for_user(无参数),prompt 区分背景声 wait / 听不清追问",
    Boolean(waitTool) && Object.keys(waitTool.parameters.properties ?? {}).length === 0
    && REALTIME_INSTRUCTIONS.includes("# 静音与背景声") && REALTIME_INSTRUCTIONS.includes("调用 wait_for_user")
    && REALTIME_INSTRUCTIONS.includes("明显在对你说话、但内容听不清时,简短问一句"));
}
{
  // 版本单一来源:--version
  // 与标题栏共用 readVersion(运行时读 package.json),升版本只改 package.json
  // 一处——断言防未来改硬编码/路径破坏(e2e.sh 另有 bin/rva.js --version 端到端断言)。
  const pkgVersion = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
  ok("--version/标题栏版本同源 package.json(readVersion 运行时读)", readVersion() === pkgVersion && /^\d+\.\d+\.\d+$/.test(pkgVersion));
}
{
  // live 形态 LLM 档位显示一致性:live 后端无 reasoning
  // 配置位(gpt-live-1 session.start 字段集),装配层 llmEffortDisplay 给标题栏
  // 传 —,与底栏对话行「不显档位字段」一致——防「标题栏 LLM:low、底栏
  // 无档位」两边错位(标题栏那个 low 在 live 线并不生效,显示本身失真)。
  const tp = new TitlePane({ config: { agentProvider: "claude", reasoning: "low", llmReasoning: "low", mode: "text", vad: "silero" } });
  tp.setEffort("low", "—");
  ok("标题栏 LLM 档位 — 直显(live 形态,与底栏一致)", strip(tp.render(160).join("\n")).includes("LLM:—"));
  tp.setEffort("high", "high");
  ok("标题栏 LLM 档位常规显示(非 live)", strip(tp.render(160).join("\n")).includes("LLM:high"));
}
{
  // 三通道发送:commentary(含 speak)/instructions/thinking 镜像
  const { backend, sock } = await bootLive();
  backend.sendCommentary("任务摘要", "item_a");
  const comm = findSent(sock, "session.commentary.append").at(-1);
  ok("sendCommentary:content + delegation_id", comm?.content === "任务摘要" && comm?.delegation_id === "item_a");
  await backend.speak("兜底话术");
  const speak = findSent(sock, "session.commentary.append").at(-1);
  ok("speak() = 会话级 commentary(模型改写并说出)", speak?.delegation_id === null && speak?.content === "兜底话术");
  backend.sendInstructions("止语指令");
  const ins = findSent(sock, "session.instructions.append").at(-1);
  ok("sendInstructions:delegation_id 恒 null", ins?.delegation_id === null && ins?.content === "止语指令");
  await backend.submitTextInput("键盘输入内容");
  const think = findSent(sock, "session.thinking.append").at(-1);
  ok("submitTextInput = thinking 镜像(官方指引)",
    think?.content.includes("键盘") && think?.content.includes("键盘输入内容") && think?.delegation_id === null);
  // ack 事件到达不报错(只证注入被接受;若 ack 被误当错误处理会在此 FAIL)
  const ackErrors = [];
  backend.onError((m) => ackErrors.push(m));
  sock.server({ type: "session.commentary.appended", client_event_id: comm.event_id });
  ok("append ack 事件安全接收(无错误上报)", ackErrors.length === 0);
  await backend.close();
}
{
  // mute(/voice off):mute/unmute 命令幂等 + 本地管道停/起
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  ok("语音起步 listening", backend.state === "listening");
  backend.setAudioMuted(true);
  ok("mute 命令发出 + 状态回 idle", findSent(sock, "session.input_audio.mute").length === 1 && backend.state === "idle");
  backend.setAudioMuted(true);
  ok("重复 mute 幂等(不重发)", findSent(sock, "session.input_audio.mute").length === 1);
  await sleep(250);
  ok("mute 后无管道 → 静音 keep-alive 接管(muted 帧照常推进注入,实测)",
    findSent(sock, "session.input_audio.append").some((e) => Buffer.from(e.audio, "base64").every((b) => b === 0)));
  // 新驱动重新开(真实驱动每次 startCapture 新流;fake 的流一次性)
  const audio2 = new FakeAudioDriver();
  backend.setAudioDriver(audio2, 24000);
  backend.setAudioMuted(false);
  ok("unmute 命令发出 + 管道重建回 listening",
    findSent(sock, "session.input_audio.unmute").length === 1 && backend.state === "listening");
  backend.setAudioMuted(false);
  ok("重复 unmute 幂等(不重发)", findSent(sock, "session.input_audio.unmute").length === 1);
  const appendsBeforeLoud = findSent(sock, "session.input_audio.append").length;
  for (let i = 0; i < 3; i++) audio2.pushFrame(loudFrame());
  await sleep(80);
  ok("unmute 后人声正常上行", findSent(sock, "session.input_audio.append").length > appendsBeforeLoud);
  await backend.close();
}
{
  // 静音 keep-alive(协议事实:音频帧 = 上下文注入推进条件):文本态
  // 持续喂静音帧;close 后停喂。
  const { backend, sock } = await bootLive(); // 文本起步(无麦克风)
  await sleep(300);
  const zeroAppends = () =>
    findSent(sock, "session.input_audio.append").filter((e) => Buffer.from(e.audio, "base64").every((b) => b === 0));
  ok("文本态持续静音 keep-alive(注入推进条件,零帧 = 注入挂起)", zeroAppends().length >= 2);
  await backend.close();
  const after = findSent(sock, "session.input_audio.append").length;
  await sleep(250);
  ok("close 后停喂静音", findSent(sock, "session.input_audio.append").length === after);
}
{
  // usage 快照:session.usage.updated 覆盖式更新(非增量)
  const { backend, sock } = await bootLive();
  sock.server({ type: "session.usage.updated", usage: { seconds: 12 }, context_window: { usage_ratio: 0.42 } });
  ok("usage 快照缓存", backend.getUsage().seconds === 12 && backend.getUsage().usageRatio === 0.42);
  sock.server({ type: "session.usage.updated", usage: { seconds: 15 }, context_window: { usage_ratio: 0.5 } });
  ok("usage 快照覆盖(非累加)", backend.getUsage().seconds === 15);
  await backend.close();
}
{
  // 关闭排水:session.close → session.closed(reason+最终 usage)→ 释放
  const { backend, sock } = await bootLive();
  sock.server({ type: "session.usage.updated", usage: { seconds: 12 }, context_window: { usage_ratio: 0.1 } });
  const closing = backend.close();
  await sleep(20);
  sock.server({ type: "session.closed", reason: "close_requested", usage: { seconds: 42 } });
  const t0 = Date.now();
  await closing;
  ok("close 排水:session.closed 即完成(不等超时;阈值 <50,纯超时路径 ≈closeTimeoutMs 会 FAIL)", Date.now() - t0 < 50);
  ok("close 发出 session.close + 关 socket", findSent(sock, "session.close").length === 1 && sock.closed);
  ok("最终 usage 覆盖缓存(42 而非 12)", backend.getUsage().seconds === 42);
}
{
  // 关闭排水兜底:服务器不回 session.closed → closeTimeoutMs 后释放
  const { backend } = await bootLive();
  const t0 = Date.now();
  await backend.close();
  const dt = Date.now() - t0;
  ok("close 超时兜底不挂死(≈closeTimeoutMs)", dt >= 90 && dt < 900);
}
{
  // 断线重连 + 种子重建:replayHistory → 新会话 input 种子(role 映射)
  // + 断线期输入排队补发 + /clear 重置(空种子 + usage 归零)
  const s1 = new FakeSocket(), s2 = new FakeSocket(), s3 = new FakeSocket(), s4 = new FakeSocket();
  const { backend } = await bootLive({ sockets: [s1, s2, s3, s4] });
  const reconnected = backend.replayHistory([
    { role: "user", content: "旧问题" },
    { role: "assistant", content: "旧回复" },
    { role: "developer", content: "系统注记" },
  ]);
  ok("replayHistory 触发重连(旧连接关闭)", s1.closed);
  completeLiveHandshake(s2, "live_2");
  await reconnected;
  const start2 = s2.sent.find((e) => e.type === "session.start");
  const input = start2.session.input;
  ok("input 种子随 session.start 携带(3 条)", input.length === 3);
  ok("role→content type 映射(user/developer=input_text,assistant=output_text)",
    input[0].content[0].type === "input_text" && input[1].content[0].type === "output_text" && input[2].content[0].type === "input_text");
  // 断线自愈:非主动关闭 → 退避重连 → 排队输入补发
  s2.drop();
  await sleep(20);
  await backend.submitTextInput("断线期间打的字");
  await sleep(100); // 退避 60ms
  completeLiveHandshake(s3, "live_3");
  await sleep(20);
  ok("断线期输入排队,重连后补发(thinking 镜像)",
    s3.sent.some((e) => e.type === "session.thinking.append" && e.content.includes("断线期间打的字")));
  // /clear:空种子重连 + usage 归零
  s3.server({ type: "session.usage.updated", usage: { seconds: 30 }, context_window: { usage_ratio: 0.2 } });
  ok("resetSession 前 usage 有值", backend.getUsage().seconds === 30);
  const reset = backend.resetSession();
  await sleep(20);
  completeLiveHandshake(s4, "live_4");
  await reset;
  const start4 = s4.sent.find((e) => e.type === "session.start");
  ok("/clear:新会话空种子 + usage 归零", start4.session.input.length === 0 && backend.getUsage().seconds === 0);
  await backend.close();
}
{
  // input 种子预算:128 条 / 8,192 token(估算 0.75 token/字符),超限取最近
  const sock1 = new FakeSocket(), sock2 = new FakeSocket();
  const { backend } = await bootLive({ sockets: [sock1, sock2] });
  const msgs = Array.from({ length: 200 }, (_, i) => ({
    role: "user",
    content: "m" + String(i).padStart(3, "0") + "x".repeat(96), // 恰 100 字符 → 75 token
  }));
  const replayed = backend.replayHistory(msgs);
  await sleep(20);
  completeLiveHandshake(sock2, "live_b2");
  await replayed;
  const start = sock2.sent.find((e) => e.type === "session.start");
  ok("种子预算:200 条 → 109 条(8,192 token 上限,取最近)",
    start.session.input.length === 109 && start.session.input[0].content[0].text === msgs[91].content);
  await backend.close();
}
{
  // 服务端终结(session.closed reason)→ 自愈重连 + 种子从 provider 重建
  // (自动重连曾携带启动时陈旧快照,会话期内容全失忆)。关闭 reason 的服务端分支。
  const s1 = new FakeSocket(), s2 = new FakeSocket();
  const pool = [s1, s2];
  const backend = new LiveBackend({
    config: LV_CFG, apiKey: "sk-test", instructions: "t",
    connectSocket: () => pool.shift(),
    seedProvider: () => [{ role: "user", content: "会话期新内容" }],
    timings: LV_TIMINGS,
  });
  const errors = [];
  backend.onError((m) => errors.push(m));
  const ready = backend.start();
  completeLiveHandshake(s1, "live_t1");
  await ready;
  const start1 = s1.sent.find((e) => e.type === "session.start");
  ok("首次建连即向 seedProvider 取种",
    start1.session.input.length === 1 && start1.session.input[0].content[0].text === "会话期新内容");
  s1.server({ type: "session.closed", reason: "expired", usage: { seconds: 9 } });
  ok("服务端终结上报(reason 可见)", errors.some((m) => m.includes("expired")));
  await sleep(120); // 退避 60ms
  completeLiveHandshake(s2, "live_t2");
  await sleep(20);
  const start2 = s2.sent.find((e) => e.type === "session.start");
  ok("自愈重连种子从 provider 重建(不携带陈旧快照)",
    start2.session.input.length === 1 && start2.session.input[0].content[0].text === "会话期新内容");
  ok("服务端终结后旧 socket 被显式关闭(不悬挂)", s1.closed);
  await backend.close();
}
{
  // Esc 在委派 settle 窗口:组装拆除,settle 到期不再把
  // 已叫停的任务跑起来;同理覆盖 /clear 场景(resetSession 同款拆除)。
  const { backend, sock } = await bootLive();
  const delegations = [];
  backend.onDelegation((d) => delegations.push(d));
  sock.server({ type: "session.delegation.created", offset_ms: 5000, delegation: { id: "item_e", type: "delegation", target: "client" } });
  ok("settle 窗口期 state=thinking", backend.state === "thinking");
  backend.interrupt();
  await sleep(200); // > delegationSettleMaxMs 150
  ok("Esc 全停拆除组装窗口(settle 到期不触发委派)", delegations.length === 0);
  ok("拆除后状态回位", backend.state === "idle");
  await backend.close();
}
{
  // 播放结束回 listening 后门控补挂拖尾关闭(speech_end 落在
  // speaking 期被 scheduleGateTail 跳过 → 门控卡开,静音持续上行烧 128k
  // audio token——门控语义被击穿;Live 无 response.done,收尾点 =
  // audioIdle 回调)。gateTailMs=150 注入。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const appendBytesNow = () => liveAppendBytes(sock);
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame()); // speech_start → 开闸
  await sleep(80);
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  ok("播放中(speaking)", backend.state === "speaking");
  for (let i = 0; i < 8; i++) audio.pushFrame(silentFrame()); // speech_end 落在 speaking 期
  await sleep(500); // audioIdle 250 → listening;拖尾 150 → 关闸
  ok("播放结束回 listening", backend.state === "listening");
  const before = appendBytesNow();
  for (let i = 0; i < 6; i++) audio.pushFrame(silentFrame());
  await sleep(150);
  ok("门控已关:静音回预滚不再上行(不再持续烧 audio token)", appendBytesNow() === before);
  await backend.close();
}
{
  // Esc 三方:清队列 + 部分落账(done cancelled)+ 止语 instructions +
  // 尾巴吞掉;播报被打断事件行语义由装配层据 cancelled 写时间线。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const chunks = [];
  let interrupted = false;
  backend.onAssistantTranscript((c) => chunks.push(c));
  backend.onInterrupt(() => (interrupted = true));
  outputDeltas(sock, 1000, 1200, "正在播报");
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  ok("下行音频 → speaking + 本地播放", backend.state === "speaking" && audio.written.length > 0);
  const writtenBefore = audio.written.length;
  backend.interrupt();
  ok("Esc:部分落账 done(cancelled)", chunks.some((c) => c.done === "正在播报" && c.cancelled === true));
  ok("Esc:止语 instructions 发出(会话级)",
    findSent(sock, "session.instructions.append").some((e) => e.content.includes("叫停")));
  ok("Esc:清播放队列 + onInterrupt(TaskRunner.abort 由装配层)", audio.flushCount > 0 && interrupted);
  ok("Esc:状态回 listening", backend.state === "listening");
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  sock.server({ type: "session.output_transcript.delta", delta: " 被叫停的尾巴", start_ms: 1200, end_ms: 1400 });
  await sleep(20);
  ok("Esc:被叫停的尾巴音频+转写静默吞掉", audio.written.length === writtenBefore && !chunks.some((c) => c.delta === " 被叫停的尾巴"));
  // 回归:抑制是时间界定窗口——尾巴停止到达一个窗口后解除,
  // Esc 后的下一条完整回复不被吞(修复前锚在「下一段封口」,模型听话
  // 闭嘴时永不解除)。
  // 回归:Live 下行是连续流,抑制期间持续到达的静音填充帧
  // 不得顺延解除窗口(修复前每帧续期 → 抑制永不解除,RVA 变哑)。
  for (let i = 0; i < 8; i++) {
    sock.server({ type: "session.output_audio.delta", delta: silentAudioDelta() });
    await sleep(20);
  }
  outputDeltas(sock, 5000, 5100, "下一条回复");
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(20);
  ok("抑制窗口到期解除:下一条回复正常投影(音频+转写)",
    chunks.some((c) => c.delta === "下一条回复") && audio.written.length > writtenBefore);
  await backend.close();
}
{
  // Esc 空闲态 no-op(state 守卫:idle 不动作)
  const { backend, sock } = await bootLive();
  backend.interrupt();
  ok("Esc 空闲态 no-op(不发止语指令)", findSent(sock, "session.instructions.append").length === 0);
  await backend.close();
}
{
  // 本地 barge-in 加速(本地推断,官方无对应事件):播报中人声 → 清队列,
  // 不发 instructions(区别于 Esc)、不 interrupt(区别于 realtime barge-in)。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  let interrupted = false;
  backend.onInterrupt(() => (interrupted = true));
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(10);
  ok("音频 delta → speaking", backend.state === "speaking");
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame()); // gate speech_start(speaking 中)
  await sleep(80);
  ok("本地 barge-in:清播放队列", audio.flushCount > 0);
  ok("本地 barge-in:不触发 Esc 语义(无 instructions / 无 interrupt)", interrupted === false && findSent(sock, "session.instructions.append").length === 0);
  ok("本地 barge-in 即回 listening(状态投影可听真相)",
    backend.state === "listening");
  // 后续音频块到达自然回 speaking(模型侧停止滞后期间恢复播报,投影如实)
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(10);
  ok("barge-in 后新音频块到达 → 回 speaking(如实反映恢复播报)",
    backend.state === "speaking");
  await backend.close();
}
{
  // 回归:barge-in 即回 listening 的正副作用——speaking 不再挡
  // scheduleGateTail,人声结束拖尾(测试 150ms)后关闸,静音回预滚不上行
  //(修复前 speaking 挡守卫 → 闸常开,静音持续上行烧 audio token)。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const appendBytes = liveAppendBytes;
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(10); // speaking
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame()); // barge-in → listening + 开闸
  await sleep(20);
  for (let i = 0; i < 8; i++) audio.pushFrame(silentFrame()); // 人声结束 → speech_end → 拖尾计时
  await sleep(300); // > gateTailMs 150:闸应已关
  const before = appendBytes(sock);
  for (let i = 0; i < 6; i++) audio.pushFrame(silentFrame());
  await sleep(150);
  ok("barge-in 后拖尾关闸:静音回预滚不再上行", appendBytes(sock) === before);
  await backend.close();
}
{
  // 发送门控(静音进预滚 / 人声开闸 flush 句首 / 拖尾)与 realtime 共用
  // AudioUplinkPipeline,由 realtime 组用例覆盖;Live 接线(事件名、握手窗口)
  // 见「unmute 后人声正常上行」与两条拖尾关闸用例。这里只测 Live 自己的 close。
  const audio = new FakeAudioDriver();
  const { backend } = await bootLive({ audio });
  await backend.close();
  ok("close 销毁音频驱动", audio.disposed);
}
{
  // 播报投影:delta 流式 + 段封口合成 done;静默超时回 listening
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  outputDeltas(sock, 1000, 1100, "你好");
  outputDeltas(sock, 1150, 1300, ",在呢");
  ok("output delta 流式投影 + 段开 begin", chunks.some((c) => c.begin) && chunks.some((c) => c.delta === "你好"));
  await sleep(150);
  ok("段封口合成 done(全量文本,Live 无 done 事件)", chunks.some((c) => c.done === "你好,在呢"));
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  ok("音频 delta → speaking", backend.state === "speaking");
  await sleep(320); // audioIdle 250ms 无后续 → 回 listening
  ok("静默超时回 listening(无 done 事件的回位近似)", backend.state === "listening");
  await backend.close();
}
{
  // 打断注记:本地 barge-in 掐断在途播报的本地播放 → 该段
  // 收尾带 cancelled(done 落账 + 装配层补「(播报被打断)」,复用 Esc 语义)。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  outputDeltas(sock, 1000, 1200, "正在播报这句");
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(10); // speaking
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame()); // barge-in
  await sleep(200); // > segmentGap 80 两倍余量:在途段按间隙封口
  ok("barge-in 后在途播报段收尾带 cancelled(注记部分未播完)",
    chunks.some((c) => c.done === "正在播报这句" && c.cancelled === true));
  // 新段从干净状态开始:注记不跨段滞留
  outputDeltas(sock, 5000, 5200, "下一段播报");
  await sleep(200);
  ok("注记不跨段滞留(未被打断的新段不带 cancelled)",
    chunks.some((c) => c.done === "下一段播报" && !c.cancelled));
  await backend.close();
}
{
  // 误触发 barge-in 后模型没让步(同段超过 bargeRevokeMs 仍出声)→ 撤销注记;
  // 打断后只来一小段尾巴(真让步的服务端延迟)仍保留注记(上一条用例覆盖)。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  outputDeltas(sock, 1000, 1100, "第一句");
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(10);
  for (let i = 0; i < 3; i++) audio.pushFrame(loudFrame()); // 误触发 barge-in
  await sleep(20);
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() }); // 延迟尾巴(<60ms)
  for (let t = 0; t < 3; t++) { // 段保持在途(间隙 < segmentGap 80),模型继续说
    await sleep(40);
    outputDeltas(sock, 1120 + t * 40, 1150 + t * 40, `续${t}`); // 时间戳连续(间隙 < 80)
    sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  }
  await sleep(200);
  ok("Live:打断后同段持续出声 > bargeRevokeMs → 撤销「(播报被打断)」注记",
    chunks.some((c) => typeof c.done === "string" && c.done.startsWith("第一句") && !c.cancelled));
  await backend.close();
}
{
  // 保序:回复开新段而用户段在途 → 先强制封口,「你:」行
  // (onUserSegment → pushUser)先于回复投影(begin/delta)发出;全双工下模型
  // 可在段封口(说完 + segmentGapMs)前开口,否则回复行排到所答提问上方。
  const { backend, sock } = await bootLive();
  const order = [];
  const chunks = [];
  backend.onUserSegment((t) => order.push(`user:${t}`));
  backend.onAssistantTranscript((c) => {
    chunks.push(c);
    if (c.begin) order.push("begin");
    else if (c.delta !== undefined) order.push(`delta:${c.delta}`);
  });
  inputDeltas(sock, 1000, 1100, "你知道暗号"); // 用户段在途(未到 segmentGap 封口)
  outputDeltas(sock, 1150, 1250, "不知道"); // 回复开新段 → 触发强制封口
  ok("回复开段先强制封口在途用户段(你行先于回复投影)",
    order.join(",").includes("user:你知道暗号,begin,delta:不知道"));
  await sleep(200); // > segmentGapMs 80:回复段照常封口
  ok("强制封口不影响回复段 done 合成", chunks.some((c) => c.done === "不知道"));
  await backend.close();
}

{
  // 播报状态能量检测:下行连续流含静音
  // 填充帧——静音块不进 speaking、不维持状态;有声块进;持续静音超时回
  // listening(默认聆听,出声才播报中)。
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootLive({ audio });
  for (let i = 0; i < 3; i++) sock.server({ type: "session.output_audio.delta", delta: silentAudioDelta() });
  await sleep(20);
  ok("静音填充帧不进 speaking(照常播放维持流时序)",
    backend.state !== "speaking" && audio.written.length > 0);
  sock.server({ type: "session.output_audio.delta", delta: loudAudioDelta() });
  await sleep(20);
  ok("有声块 → speaking", backend.state === "speaking");
  for (let i = 0; i < 8; i++) sock.server({ type: "session.output_audio.delta", delta: silentAudioDelta() });
  await sleep(450); // > audioIdle 250 两倍余量:静音期不再维持
  ok("持续静音超时回 listening(连续流不钉住播报态)", backend.state === "listening");
  await backend.close();
}

{
  // keys.env 解析:只取目标变量,不误取同文件其它 key;export 前缀/引号/行尾注释/缺失各一。
  const parseEnvVar = (text, name) => parseEnvFile(text).get(name);
  const env = "# c\nSTEPFUN_PLAN_KEY=plan\nexport STEPFUN_RVA_KEY=\"k1\"\nOPENAI_API_KEY=o";
  ok("parseEnvVar 取目标变量(export 前缀 + 双引号)", parseEnvVar(env, "STEPFUN_RVA_KEY") === "k1");
  ok("parseEnvVar 不误取同前缀变量", parseEnvVar("STEPFUN_RVA_KEY_OLD=x\nSTEPFUN_RVA_KEY=y", "STEPFUN_RVA_KEY") === "y");
  ok("parseEnvVar 去行尾注释 / 缺失与空值返回 undefined",
    parseEnvVar("STEPFUN_RVA_KEY=abc # note", "STEPFUN_RVA_KEY") === "abc" &&
    parseEnvVar("A=1", "STEPFUN_RVA_KEY") === undefined &&
    parseEnvVar("STEPFUN_RVA_KEY=", "STEPFUN_RVA_KEY") === undefined);

  // loadApiKey 只认环境变量:有值去空白返回;缺失报错并指明在哪里填。
  const savedKey = process.env.STEPFUN_RVA_KEY;
  process.env.STEPFUN_RVA_KEY = " k2 ";
  const fromEnv = await loadApiKey();
  delete process.env.STEPFUN_RVA_KEY;
  const missing = await loadApiKey().then(() => "", (e) => e.message);
  if (savedKey !== undefined) process.env.STEPFUN_RVA_KEY = savedKey;
  ok("loadApiKey 读环境变量;缺失时报错提示 rva setup",
    fromEnv === "k2" && missing.includes("STEPFUN_RVA_KEY") && missing.includes("rva setup"));
}

{
  // LLM 层超时 + 耗时日志。替身 fetch:挂起直到 signal 取消(模拟 Stepfun 卡住)。
  const realFetch = globalThis.fetch;
  const hang = (_url, init) => new Promise((_res, rej) => {
    init.signal?.addEventListener("abort", () => rej(init.signal.reason));
  });
  globalThis.fetch = hang;
  let err1;
  try { await chat("x", "k", { purpose: "understand", timeoutMs: 50 }); } catch (e) { err1 = e; }
  ok("LLM 卡住 → 超时抛 LlmTimeoutError(不无限期挂起)", err1 instanceof LlmTimeoutError && err1.timeoutMs === 50);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  let err2;
  try { await chat("x", "k", { purpose: "understand", timeoutMs: 5000, signal: ac.signal }); } catch (e) { err2 = e; }
  ok("外部取消不误判为超时(两信号合并后可区分)", err2 !== undefined && !(err2 instanceof LlmTimeoutError));
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), { status: 200 });
  const r = await chat("x", "k", { purpose: "compact", model: "step-5" });
  globalThis.fetch = realFetch;
  const log = readFileSync(join(dir, "voice.log"), "utf8");
  ok("耗时日志:成功/超时各记一行(含用途与模型)",
    r === "好" &&
    /\[llm\] understand timeout .*"timeoutMs":50/.test(log) &&
    /\[llm\] compact ok \{"model":"step-5","ms":\d+\}/.test(log));
}

rmSync(dir, { recursive: true, force: true });
{
  // LLM 层模型可选(默认 3.7-flash,老配置无字段无感补默认,手填列表外名保留)。
  ok("llmModel 老配置缺字段 → 默认 step-3.7-flash",
    normalizeUserConfig({}).llmModel === "step-3.7-flash" && LLM_MODEL === "step-3.7-flash");
  ok("llmModel 保留用户值(含列表外手填名)",
    normalizeUserConfig({ llmModel: "step-5" }).llmModel === "step-5" &&
    normalizeUserConfig({ llmModel: "step-9" }).llmModel === "step-9" &&
    normalizeUserConfig({ llmModel: "" }).llmModel === "step-3.7-flash");
  ok("llmModel 已存旧值 step-5-preview 无感迁移到 step-5",
    normalizeUserConfig({ llmModel: "step-5-preview" }).llmModel === "step-5");
  // 自定义 Stepfun 音色:缺字段为空;去空白去重。
  ok("customVoices 缺字段默认为空 / [] 保留 / 去重去空",
    normalizeUserConfig({}).customVoices.length === 0 &&
    normalizeUserConfig({ customVoices: [] }).customVoices.length === 0 &&
    JSON.stringify(normalizeUserConfig({ customVoices: [" a ", "a", "", 3, "b"] }).customVoices) === '["a","b"]');
  ok("aboutUser / stepfunKeyFile:缺字段为空,换行并成空格,非字符串忽略",
    normalizeUserConfig({}).aboutUser === "" && normalizeUserConfig({}).stepfunKeyFile === "" &&
    normalizeUserConfig({ aboutUser: " a\n b " }).aboutUser === "a b" && normalizeUserConfig({ aboutUser: 3 }).aboutUser === "" &&
    normalizeUserConfig({ stepfunKeyFile: " ~/x.env " }).stepfunKeyFile === "~/x.env");
  // 理解层提示词含 ASR 技术词纠错表(Pi/Claude/e2e 实测误识别)。
  ok("理解层提示词含技术词纠错表", ["→ Pi", "→ Claude", "→ e2e", "→ README"].every((t) => SYSTEM_PROMPT.includes(t)));
  // 能力边界(后台能联网)+ 实时信息 / 明确要求转交两条规则,修低档拒绝转交查新闻。
  ok("理解层提示词含能力边界与实时信息/明确要求转交规则",
    SYSTEM_PROMPT.includes("你自己不能联网") && SYSTEM_PROMPT.includes("需要实时或外部信息") && SYSTEM_PROMPT.includes("一律转交"));
  // 委派文本仅「斜杠开头 / @提及」逐条原样交付,普通任务不标(保留首轮上下文)。
  ok("needsVerbatimDelivery 斜杠开头与 @提及 → 原样交付",
    needsVerbatimDelivery("/clear 一下") && needsVerbatimDelivery("  /help") &&
    needsVerbatimDelivery("读一下 @src/cli.ts") && needsVerbatimDelivery("@README.md 改版本号"));
  ok("needsVerbatimDelivery 普通任务/邮箱/路径中斜杠不误标",
    !needsVerbatimDelivery("运行项目的 e2e 测试") && !needsVerbatimDelivery("把 a@b.com 写进配置") &&
    !needsVerbatimDelivery("看看 src/agent 目录"));
}

{
  // /help 与补全清单同源——每条命令连同参数提示都出现在 /help 里。
  const help = formatSlashHelp();
  ok("/help 由补全清单生成(命令 + 参数全覆盖)",
    help.startsWith("[命令]") && RVA_SLASH_COMMANDS.every((c) => help.includes(`/${c.name}`) && (!c.argumentHint || help.includes(c.argumentHint))));
  ok("/clear 描述如实(双清 + 不可撤销,不再写「清空对话流」)",
    /RVA 记忆.*Agent 会话/.test(RVA_SLASH_COMMANDS.find((c) => c.name === "clear").description) &&
    RVA_SLASH_COMMANDS.some((c) => c.name === "status"));
  ok("Live 音色 = realtime 10 + 专属 38(含默认 marin,无重复)",
    LIVE_VOICES.length === 48 && new Set(LIVE_VOICES).size === 48 && LIVE_VOICES.includes("bailin") && REALTIME_VOICES.every((v) => LIVE_VOICES.includes(v)) && LIVE_VOICES.includes("cinder") && LIVE_VOICES.includes("noeul"));
}

// ── CascadingBackend 状态机 / AEC 采集 / 卡住超时 ──
/** 按脚本吐事件的假 VAD:events 队列逐帧取(空 = null)。 */
class ScriptedVad {
  constructor() { this.events = []; this.resets = 0; }
  async processFrame() { return this.events.length ? this.events.shift() : null; }
  reset() { this.resets++; }
  async dispose() {}
}
const frame48 = (ms = 40) => Buffer.alloc(48000 * 2 * ms / 1000);
async function bootCascading() {
  const audio = new FakeAudioDriver();
  const vad = new ScriptedVad();
  const backend = new CascadingBackend({
    config: { apiKey: "test", ttsVoice: "x" }, audio, vad, captureRate: 48000, cooldownMs: 30,
  });
  const errors = [];
  backend.onError((m) => errors.push(m));
  const started = backend.start();
  await sleep(5);
  return { audio, vad, backend, errors, started };
}
{
  // 话轮外静音只进前置滚动窗口(~400ms),不累积进 pendingAudio
  const { audio, vad, backend } = await bootCascading();
  for (let i = 0; i < 100; i++) audio.pushFrame(frame48()); // 4s 静音
  await sleep(30);
  ok("cascading:话轮外 4s 静音不进 pendingAudio", backend.pendingBytes === 0);
  vad.events.push({ type: "speech_start" });
  audio.pushFrame(frame48());
  for (let i = 0; i < 5; i++) audio.pushFrame(frame48());
  await sleep(30);
  const preRoll = 48000 * 2 * 0.4;
  const bytes = backend.pendingBytes;
  ok("cascading:speech_start 回灌前置窗口 + 话轮内累积",
    bytes >= preRoll && bytes <= preRoll + frame48().length * 7);
  await backend.close();
}
{
  // 采音流 EOF(sox 崩溃/切输入设备)→ 报错 + 回 idle,不再静默显示聆听
  const { audio, backend, errors, started } = await bootCascading();
  audio.queue.end();
  await started;
  ok("cascading:采音流意外结束 → onError + idle",
    errors.some((m) => m.includes("采音流意外结束")) && backend.state === "idle");
  await backend.close();
}
{
  // 采音流 reject(AEC Chrome helper 断开)→ 与 EOF 同样报采集中断 + 回 idle,
  // start() 正常结束(此前抛给装配层:屏幕报「语音异常」、无日志、底栏卡聆听)
  const { audio, backend, errors, started } = await bootCascading();
  audio.queue.fail(new Error("AEC 浏览器连接断开"));
  let threw = false;
  await started.catch(() => (threw = true));
  ok("cascading:采音流 reject → onError 采集中断 + idle,start 不抛",
    !threw && errors.some((m) => m.includes("采集中断") && m.includes("AEC 浏览器连接断开"))
      && backend.state === "idle");
  await backend.close();
}
{
  // 用户话轮进行中回复生成好 → 入队不开播(此前开播后整段后半句丢失)
  const { audio, vad, backend } = await bootCascading();
  vad.events.push({ type: "speech_start" });
  audio.pushFrame(frame48());
  await sleep(20);
  await backend.speak("上半句的回复");
  ok("cascading:用户话轮中 speak 入队、不抢播",
    backend.inSpeech === true && backend.state === "listening" && backend.speakQueue.length === 1);
  await backend.close();
}
{
  // 冷却点丢弃孤儿话轮音频(此前残留拼进下一轮开头成乱码)
  const { backend } = await bootCascading();
  backend.pendingAudio = [frame48()];
  backend.pendingBytes = frame48().length;
  backend.setState("speaking");
  const keepAlive = setTimeout(() => {}, 1000); // 冷却定时器 unref,无它事件循环会提前排空
  const done = await backend.cooldownToListening();
  clearTimeout(keepAlive);
  ok("cascading:冷却回聆听时清掉孤儿 pendingAudio",
    done === true && backend.pendingBytes === 0 && backend.pendingAudio.length === 0);
  await backend.close();
}
{
  // 冷却期内 barge-in 作废冷却——到点不再 vad.reset/切状态/补播
  const { vad, backend } = await bootCascading();
  backend.setState("speaking");
  const cooldown = backend.cooldownToListening();
  backend.bargeIn();
  const resetsAfterBargeIn = vad.resets;
  // 冷却定时器 unref:此前靠前面用例残留的定时器碰巧保活,插入新用例后暴露
  const keepAlive = setTimeout(() => {}, 1000);
  const completed = await cooldown;
  clearTimeout(keepAlive);
  ok("cascading:冷却期内 barge-in 作废冷却",
    completed === false && vad.resets === resetsAfterBargeIn && backend.inSpeech === true);
  await backend.close();
}
{
  // AEC 驱动 stop 后到达的采集帧丢弃,不再无界堆积
  const d = new BrowserAudioDriver();
  d.captureStopped = true;
  for (let i = 0; i < 10; i++) d.pushCapture(Buffer.alloc(960));
  ok("AEC:stop 后采集帧丢弃", d.captureBuf.length === 0);
  d.captureStopped = false;
  d.pushCapture(Buffer.alloc(960));
  ok("AEC:采集中帧照常入队", d.captureBuf.length === 1);
}
{
  // 卡住超时——有进展(kick)不超时,停滞超时并可与外部取消区分
  const st = createStallTimeout(60);
  for (let i = 0; i < 4; i++) { await sleep(30); st.kick(); }
  ok("卡住超时:持续有进展不触发", !st.signal.aborted);
  await sleep(90);
  ok("卡住超时:停滞超时 → aborted + timedOut", st.signal.aborted && st.timedOut);
  const ext = new AbortController();
  const st2 = createStallTimeout(1000, ext.signal);
  ext.abort();
  ok("卡住超时:外部取消不误判为超时", st2.signal.aborted && !st2.timedOut);
  st2.dispose();
}

// ── Agent 任务生命周期 ──
{
  // 强制收尾后旧流仍在跑——新任务等它排空再 prompt,旧流迟到事件不转发
  const ctx = makeRunner();
  let active = false;
  let calls = 0;
  ctx.setBridge({
    agentName: "fake",
    async *prompt(text) {
      if (active) throw new Error("上一轮 prompt 未结束");
      active = true;
      calls++;
      try {
        yield { type: "started", agentName: "fake" };
        if (text === "slow") {
          await sleep(200); // abort 后迟迟不收尾(Pi 等在跑的工具结束)
          yield { type: "tool_start", toolName: "bash", argsSummary: "迟到事件" };
          yield { type: "aborted" };
        } else {
          yield { type: "message_end", fullText: "新任务完成" };
          yield { type: "settled" };
        }
      } finally {
        active = false;
      }
    },
    abort() {}, dispose() {},
  });
  ctx.runner.start("慢任务", "slow");
  await sleep(10);
  await ctx.runner.cancelAndWait(50); // 强制收尾释放槽,旧流仍在跑
  ok("TaskRunner 强制收尾后槽释放", ctx.runner.getSnapshot() === null);
  ctx.runner.start("新任务", "fast");
  await sleep(400);
  ok("TaskRunner 新任务等旧流排空后正常完成",
    ctx.completes.length === 1 && ctx.completes[0].status === "done" && calls === 2);
  ok("TaskRunner 旧流迟到事件不转发",
    !ctx.events.some((e) => e.type === "tool_start" && e.argsSummary === "迟到事件"));
}
{
  // Pi session 创建在途时 warmup 与 prompt 共用一次创建;创建期间 abort 生效
  const makeFakeSession = () => ({
    prompted: 0,
    subscribe() { return () => {}; },
    async prompt() { this.prompted++; },
    async abort() {},
    dispose() {},
  });
  const bridge = new PiAgentBridge({ cwd: "/tmp" });
  let creates = 0;
  let fake;
  bridge.createSession = async () => { creates++; await sleep(40); fake = makeFakeSession(); return fake; };
  const warm = bridge.warmup();
  const evs = [];
  const run = (async () => { for await (const ev of bridge.prompt("x")) evs.push(ev.type); })();
  await sleep(10);
  bridge.abort(); // 创建在途中按 Esc
  await Promise.all([warm, run]);
  ok("Pi:warmup 与 prompt 并发只建一个 session", creates === 1);
  ok("Pi:创建期间 abort 生效(aborted 收尾,不发 prompt)",
    evs.join(",") === "started,aborted" && fake.prompted === 0);
}
{
  // 兜底合成 aborted 后,旧轮迟到消息丢弃,下一轮 result 正常归属
  const bridge = new ClaudeAgentBridge({ cwd: "/tmp" });
  const convo = new PushQueue();
  bridge.convo = convo;
  bridge.startConsumeLoop(convo);
  const got = [];
  bridge.events.enqueue = (ev) => got.push(ev.type);
  bridge.staleTurns = 1;
  convo.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "旧" } } });
  convo.push({ type: "result", is_error: false, result: "" });
  convo.push({ type: "result", is_error: false, result: "" });
  await sleep(10);
  ok("Claude:迟到旧轮消息丢弃,下一轮 result 正常归属",
    got.join(",") === "settled" && bridge.staleTurns === 0);
  // 迭代器正常结束(子进程 exit 0)→ 活跃轮次收到 error,死连接作废
  bridge.active = true;
  convo.end();
  await sleep(10);
  ok("Claude:连接正常结束 → 活跃轮次 error + 连接作废",
    got.at(-1) === "error" && bridge.convo === null);
  // 思考增量字段是 delta.thinking
  const mapped = bridge.mapClaudeEvent({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "想一想" } },
  });
  ok("Claude:thinking_delta 读 delta.thinking",
    mapped.length === 1 && mapped[0].type === "thinking_delta" && mapped[0].delta === "想一想");
}
{
  // api_retry:限流照常等 CLI 重试;认证失败立即 error 收尾并关连接(不等约 3 分钟重试完)
  const bridge = new ClaudeAgentBridge({ cwd: "/tmp" });
  const convo = new PushQueue();
  let closed = false;
  convo.close = () => { closed = true; };
  bridge.convo = convo;
  bridge.startConsumeLoop(convo);
  const got = [];
  bridge.events.enqueue = (ev) => got.push(ev);
  bridge.active = true;
  const retry = (error, status) => ({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: status, error });
  convo.push(retry("rate_limit", 429));
  await sleep(10);
  ok("Claude:api_retry 限流不收尾(交给 CLI 重试)", got.length === 0 && bridge.convo === convo);
  convo.push(retry("authentication_failed", 401));
  await sleep(10);
  ok("Claude:api_retry 认证失败 → 立即 error(带状态码)+ 关连接",
    got.length === 1 && got[0].type === "error" && /认证失败/.test(got[0].message) && /401/.test(got[0].message) &&
    closed && bridge.convo === null);
}
{
  // Esc 兜底已合成收尾(staleTurns>0)时,迟到的认证失败 api_retry 不得被当旧消息丢掉
  const bridge = new ClaudeAgentBridge({ cwd: "/tmp" });
  const convo = new PushQueue();
  let closed = false;
  convo.close = () => { closed = true; };
  bridge.convo = convo;
  bridge.startConsumeLoop(convo);
  const got = [];
  bridge.events.enqueue = (ev) => got.push(ev);
  bridge.staleTurns = 1;
  bridge.active = true; // 下一轮已在排队
  convo.push({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 900, error_status: 401, error: "authentication_failed" });
  await sleep(10);
  ok("Claude:staleTurns>0 时认证失败 api_retry 仍关连接并给当前轮 error",
    closed && bridge.convo === null && bridge.staleTurns === 0 && got.length === 1 && got[0].type === "error");
}
{
  // auto 模式安全检查没跑成:给能照做的提示,不透传「换权限模式」原文;其他错误照旧透传
  const bridge = new ClaudeAgentBridge({ cwd: "/tmp" });
  const map = (text) => bridge.mapClaudeEvent({ type: "result", is_error: true, errors: [text] });
  const unchecked = map("Auto mode could not check some actions Claude tried, so they did not run: Bash (2 calls). To run them, try again or use another permission mode. [auto_mode_unchecked]");
  const other = map("boom");
  ok("Claude:安全检查没完成 → error 换成可操作的提示,其他错误原样",
    unchecked.length === 1 && unchecked[0].type === "error" && !/permission mode/.test(unchecked[0].message) && /Pi/.test(unchecked[0].message) &&
    other.length === 1 && other[0].message === "boom");
}

// ── 打断语义 / 断线收尾 / 握手接管 ──
{
  // barge-in 只停播报(kind=barge-in,装配层不取消任务);Esc 为 stop
  const { backend } = await bootCascading();
  const kinds = [];
  backend.onInterrupt((k) => kinds.push(k));
  backend.setState("speaking");
  backend.bargeIn();
  backend.setState("speaking");
  backend.interrupt();
  ok("cascading:barge-in → kind=barge-in,Esc → stop", kinds.join(",") === "barge-in,stop");
  await backend.close();
}
{
  // barge-in kind;Esc 后被取消 response 的迟到音频丢弃
  const audio = new FakeAudioDriver();
  const { backend, sock } = await bootRealtime({ audio });
  const kinds = [];
  backend.onInterrupt((k) => kinds.push(k));
  sock.server({ type: "response.created", response: { id: "resp_1" } });
  sock.server({ type: "response.output_item.added", item: { type: "message", id: "msg_1" } });
  sock.server({ type: "response.output_audio.delta", response_id: "resp_1", delta: Buffer.alloc(2400).toString("base64") });
  sock.server({ type: "input_audio_buffer.speech_started" });
  ok("realtime:播报中开口 → kind=barge-in", kinds.join(",") === "barge-in");
  sock.server({ type: "response.done", response: { id: "resp_1", status: "cancelled" } });
  sock.server({ type: "response.created", response: { id: "resp_2" } });
  sock.server({ type: "response.output_audio.delta", response_id: "resp_2", delta: Buffer.alloc(2400).toString("base64") });
  backend.interrupt();
  ok("realtime:Esc → kind=stop", kinds.at(-1) === "stop" && backend.state !== "speaking");
  const written = audio.written.length;
  sock.server({ type: "response.output_audio.delta", response_id: "resp_2", delta: Buffer.alloc(4800).toString("base64") });
  ok("realtime:Esc 后被取消 response 的迟到音频丢弃,不回 speaking",
    backend.state !== "speaking" && audio.written.length === written);
  sock.server({ type: "response.done", response: { id: "resp_2", status: "cancelled" } });
  sock.server({ type: "response.created", response: { id: "resp_3" } });
  sock.server({ type: "response.output_audio.delta", response_id: "resp_3", delta: Buffer.alloc(2400).toString("base64") });
  ok("realtime:下一条 response 音频照常播放", backend.state === "speaking" && audio.written.length > written);
  await backend.close();
}
{
  // 播报中断线 → 已听到的半句落账(cancelled)+ 停播 + 状态复位
  const audio = new FakeAudioDriver();
  const pool = [new FakeSocket(), new FakeSocket()];
  const { backend, sock } = await bootRealtime({ audio, sockets: pool });
  const chunks = [];
  backend.onAssistantTranscript((c) => chunks.push(c));
  sock.server({ type: "response.created", response: { id: "resp_d" } });
  sock.server({ type: "response.output_audio_transcript.delta", response_id: "resp_d", delta: "说到一半" });
  sock.server({ type: "response.output_audio.delta", response_id: "resp_d", delta: Buffer.alloc(2400).toString("base64") });
  const flushes = audio.flushCount;
  sock.drop();
  ok("realtime:断线落账在途半句(cancelled,带 responseId)",
    chunks.some((c) => c.done === "说到一半" && c.cancelled === true && c.responseId === "resp_d"));
  ok("realtime:断线停播 + 状态离开 speaking", audio.flushCount > flushes && backend.state !== "speaking");
  await backend.close();
}
{
  // 握手期间 /clear 触发重连 → 旧握手跟随新连接,start() 正常完成,不再 10s 后超时 reject(Live 走同一份 WsSessionCore,不再单测)
  const pool = [new FakeSocket(), new FakeSocket()];
  const [s1, s2] = pool;
  const backend = new RealtimeBackend({
    config: RT_CFG, apiKey: "sk-test", instructions: "t", tools: [],
    audio: null, connectSocket: () => pool.shift(), connectTimeoutMs: 80,
  });
  let startErr = null;
  const ready = backend.start().catch((e) => (startErr = e));
  s1.open();
  s1.server({ type: "session.created", session: { id: "old" } });
  const reset = backend.resetSession();
  await sleep(5);
  completeRtHandshake(s2, "new");
  await reset;
  await ready;
  await sleep(150); // > connectTimeoutMs:旧握手计时器若残留会在此触发
  ok("realtime:握手期重连 → start() 跟随新连接完成,无迟到超时",
    startErr === null && backend.session.sessionReady === true && backend.session.readyPromise !== null);
  await backend.close();
}
{
  // 握手期间 close → start() 静默返回(不当作连接失败抛给装配层)
  const sock = new FakeSocket();
  const backend = new RealtimeBackend({
    config: RT_CFG, apiKey: "sk-test", instructions: "t", tools: [],
    audio: null, connectSocket: () => sock, connectTimeoutMs: 80,
  });
  let startErr = null;
  const ready = backend.start().catch((e) => (startErr = e));
  sock.open();
  await backend.close();
  await ready;
  ok("realtime:握手期 close → start() 静默返回", startErr === null);
}

// ── 渲染 / 种子预算 / 会话分线 ──
{
  // Agent 回复流式中插入用户行 → 前半段留原块,收尾只补后半段,不重复显示
  const stream = new ConversationStream("你", "RVA");
  const lines = () => stream.container.render(120).map(strip).join("\n");
  stream.handleEvent({ type: "started", agentName: "pi" });
  stream.handleEvent({ type: "text_delta", delta: "前半段内容。" });
  stream.addUser("顺便问一句");
  stream.handleEvent({ type: "text_delta", delta: "后半段内容。" });
  stream.handleEvent({ type: "message_end", fullText: "前半段内容。后半段内容。" });
  const out = lines();
  ok("Agent 回复被用户行截断后不重复显示前半段",
    out.split("前半段内容").length === 2 && out.includes("后半段内容") && out.indexOf("顺便问一句") < out.indexOf("后半段内容"));
}
{
  // 最新一条超大条目截断计入,种子不再为空
  const sock = new FakeSocket();
  const huge = "日志".repeat(8000); // 16k 字符,单条远超 8192 token 预算
  const backend = new LiveBackend({
    config: LV_CFG, apiKey: "sk-test", instructions: "t",
    connectSocket: () => sock,
    seedProvider: () => [{ role: "user", content: "之前的话" }, { role: "user", content: huge }],
    timings: LV_TIMINGS,
  });
  const ready = backend.start();
  completeLiveHandshake(sock, "live_seed");
  await ready;
  const input = sock.sent.find((e) => e.type === "session.start").session.input;
  ok("Live 种子:超大条目截断保留,种子不为空且含更早条目",
    input.length === 2 && input[1].content[0].text.endsWith("…(过长已截断)") && input[0].content[0].text === "之前的话");
  await backend.close();
}
{
  // 含 __ / 首尾 _ 的路径追加 hash,不再碰撞;普通路径映射不变(已有会话续接)
  ok("cwdSlug:a__b/c 与 a/b__c 不再同名", cwdSlug("/Users/x/a__b/c") !== cwdSlug("/Users/x/a/b__c"));
  ok("cwdSlug:普通路径映射不变",
    cwdSlug("/Users/demo_5/code/r-voice-agent") === "Users__demo_5__code__r-voice-agent");
}

// ── Stepfun SSE 骨架(ASR/TTS 共用 postSse + withStallTimeout)──
{
  const realFetch = globalThis.fetch;
  /** 替身 SSE 响应:按给定分块下发(故意在行中间切块,验证跨块拼行)。 */
  const sseResponse = (chunks) => new Response(new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch)); c.close(); },
  }), { status: 200 });
  globalThis.fetch = async () => sseResponse([
    'data: {"type":"transcript.text.delta","delta":"你"}\nda',
    'ta: {"type":"transcript.text.delta","delta":"好"}\n',
    'data: not-json\n',
    'data: {"type":"transcript.text.done","text":"你好。"}\n',
  ]);
  ok("ASR:跨块拼行 + 跳过坏行 + done 全文优先", (await transcribe(Buffer.alloc(4), "k")) === "你好。");
  globalThis.fetch = async () => sseResponse(['data: {"type":"transcript.text.delta","delta":"半句"}\n']);
  ok("ASR:流结束无 done → 回落累积文本", (await transcribe(Buffer.alloc(4), "k")) === "半句");
  const pcm = Buffer.from([1, 2, 3, 4]).toString("base64");
  const got = [];
  globalThis.fetch = async () => sseResponse([`data: {"type":"speech.audio.delta","audio":"${pcm}"}\n`, "data: [DONE]\n"]);
  await speakStream("x", "k", { onAudio: (b) => got.push(b) });
  ok("TTS:delta 逐块回调 onAudio,[DONE] 收尾", got.length === 1 && got[0].length === 4);
  globalThis.fetch = async () => sseResponse(['data: {"type":"speech.audio.error","message":"bad voice"}\n']);
  let ttsErr;
  try { await speakStream("x", "k"); } catch (e) { ttsErr = e; }
  ok("TTS:error 事件抛出带服务端消息", ttsErr?.message === "TTS 错误: bad voice");
  globalThis.fetch = async () => sseResponse([]);
  let emptyErr;
  try { await speakStream("x", "k"); } catch (e) { emptyErr = e; }
  ok("TTS:流结束零音频且无终止 → 报协议错误", /零命中/.test(emptyErr?.message ?? ""));
  globalThis.fetch = async () => new Response("quota", { status: 429 });
  let httpErr;
  try { await transcribe(Buffer.alloc(4), "k"); } catch (e) { httpErr = e; }
  ok("ASR:HTTP 错误带状态码与正文", httpErr?.message === "ASR HTTP 429: quota");
  globalThis.fetch = realFetch;
}

// ── ws-session-core 共用骨架(realtime/live 共用)──
{
  // Outbox:未就绪先 revive 再入队;溢出返回 false 并报错;flush 保序
  const errs = [];
  const box = new Outbox((m) => errs.push(m));
  const order = [];
  box.dispatch(() => order.push("a"), false, () => order.push("revive"));
  box.dispatch(() => order.push("b"), false);
  for (let i = 2; i < OUTBOX_MAX; i++) box.dispatch(() => {}, false);
  const overflowed = box.dispatch(() => order.push("x"), false);
  box.flush();
  ok("Outbox:revive 先于入队,溢出丢弃并报错,flush 保序",
    order.join(",") === "revive,a,b" && overflowed === false && errs.length === 1);
}
{
  // 断线:钩子看到的是已清的连接状态,钩子内 dispatch 进 outbox;重连后
  // onReconnected 先于 flush(realtime 影子回放必须早于排队消息)
  const pool = [new FakeSocket(), new FakeSocket()];
  const [s1, s2] = pool;
  const order = [];
  let core;
  core = new WsSessionCore(
    { tag: "realtime", connectTimeoutMs: 200, reconnectBaseMs: 5, reconnectMaxMs: 5 },
    {
      connectSocket: () => pool.shift(),
      timeoutMessage: "timeout",
      onServerEvent: (ev) => (ev.type === "ready" ? "session-ready" : undefined),
      onDisconnect: () => {
        order.push(`disconnect:${core.sessionReady}:${core.ws === null}`);
        core.dispatch(() => order.push("queued"));
      },
      onSessionReplaced: () => order.push("replaced"),
      onReconnected: () => order.push("reconnected"),
      revive: () => order.push("revive"),
      onError: () => {},
      onNotice: () => order.push("notice"),
    },
  );
  const started = core.start();
  s1.server({ type: "ready" });
  await started;
  s1.drop();
  await sleep(20);
  s2.server({ type: "ready" });
  await sleep(5);
  ok("WsSessionCore:断线先清状态再走钩子,onReconnected 先于 flush",
    order.join(",") === "disconnect:false:true,replaced,replaced,reconnected,queued,notice");
  ok("WsSessionCore:运行期 error 不按握手失败处理", core.failHandshake("x") === false);
  core.beginClose();
  core.finishClose();
}
{
  // 握手期被拒:failHandshake 让 start() 以「会话配置被服务器拒绝」失败
  const sock = new FakeSocket();
  const core = new WsSessionCore(
    { tag: "live", connectTimeoutMs: 200, reconnectBaseMs: 5, reconnectMaxMs: 5 },
    {
      connectSocket: () => sock, timeoutMessage: "timeout",
      onServerEvent: () => undefined, onDisconnect: () => {}, onSessionReplaced: () => {},
      onReconnected: () => {}, revive: () => {}, onError: () => {}, onNotice: () => {},
    },
  );
  let err = null;
  const started = core.start().catch((e) => (err = e));
  const handled = core.failHandshake("bad param");
  await started;
  ok("WsSessionCore:握手期 failHandshake → start() 拒绝且 running 复位",
    handled === true && /会话配置被服务器拒绝: bad param/.test(err?.message ?? "") && core.running === false);
}

{
  // AudioUplinkPipeline:canSend=false 整批丢弃不计数;强制开闸照发;音源 EOF → onCaptureDead
  const audio = new FakeAudioDriver();
  let canSend = false;
  const sent = [];
  const dead = [];
  const up = new AudioUplinkPipeline({
    tag: "live", gateTailMs: 20,
    isForcing: () => true,
    onCaptureDead: (r) => dead.push(r),
    canSend: () => canSend,
    sendAudio: (b64) => sent.push(Buffer.from(b64, "base64").length),
  });
  up.start(audio, 24000);
  audio.pushFrame(Buffer.alloc(SEND_BATCH_BYTES));
  await sleep(10);
  const droppedOk = sent.length === 0 && up.sentBytes === 0;
  canSend = true;
  audio.pushFrame(Buffer.alloc(SEND_BATCH_BYTES));
  await sleep(10);
  ok("AudioUplinkPipeline:握手窗口整批丢弃不计数,就绪后强制开闸照发",
    droppedOk && sent.length === 1 && sent[0] === SEND_BATCH_BYTES && up.sentBytes === SEND_BATCH_BYTES);
  audio.queue.end();
  await sleep(10);
  ok("AudioUplinkPipeline:音源意外结束 → 摘牌后 onCaptureDead",
    up.active === false && dead.length === 1 && /意外结束/.test(dead[0]));
  await up.stop();
}

// ── 边界条件 ──
{
  // 引号值 + 行尾注释
  const parseEnvVar = (text, name) => parseEnvFile(text).get(name);
  ok("parseEnvVar:引号值带行尾注释去引号",
    parseEnvVar('K="v1" # note', "K") === "v1" &&
    parseEnvVar("K='v2'   # n", "K") === "v2" &&
    parseEnvVar('K="a#b"', "K") === "a#b" &&
    parseEnvVar("K=plain # n", "K") === "plain");
}
{
  // 外部文本去终端控制序列
  const evil = "读到\x1b]52;c;ZXZpbA==\x07内容\x1b[2J\x1b[31m红\x1b[0m\r\n下一行\x9b6n";
  const clean = stripTerminalControls(evil);
  ok("stripTerminalControls:OSC 52/CSI/C1 去除,中文与换行保留",
    clean === "读到内容红\n下一行6n" && stripTerminalControls("普通文本\t缩进") === "普通文本\t缩进");
  const stream = new ConversationStream("你", "RVA");
  stream.handleEvent({ type: "started", agentName: "pi" });
  stream.handleEvent({ type: "tool_end", toolName: "read", resultSummary: "\x1b]52;c;ZXZpbA==\x07ok", ok: true });
  stream.handleEvent({ type: "text_delta", delta: "回复\x1b]0;title\x07" });
  stream.addAgent("系统\x1b[H");
  const out = stream.container.render(120).join("\n");
  ok("对话流:Agent 事件与 addAgent 不再把 OSC/CSI 原样上屏", !out.includes("\x1b]") && !out.includes("\x1b[H"));
}
{
  // 只认 Chrome 的 --user-data-dir 参数
  ok("cleanupStale 判定:只认 --user-data-dir 参数,tail 该目录的进程不算",
    profilePortsInCommand("/Applications/Chrome --headless=new --user-data-dir=/tmp/rva-aec-profile-5123 http://127.0.0.1:5123/").join() === "5123" &&
    profilePortsInCommand("tail -f /tmp/rva-aec-profile-5123/Default/log").length === 0);
}
{
  // code_sign_clone 副本识别与删除安全闸
  const X = "/private/var/folders/ab/cd/X/com.google.Chrome.code_sign_clone";
  const c1 = `${X}/code_sign_clone.gVEPp5`, c2 = `${X}/code_sign_clone.Ab12Cd`;
  ok("AEC:按启动前后差认出本次副本,差出多个/零个不认",
    newCodeSignClone([c2], [c2, c1]) === c1 &&
    newCodeSignClone([], [c1, c2]) === undefined &&
    newCodeSignClone([c1], [c1]) === undefined &&
    newCodeSignClone([], ["/tmp/code_sign_clone.abc"]) === undefined);
  const refused = await Promise.all([
    "/", "/Users/x", `${X}`, `${X}/code_sign_clone.abc/..`, "/tmp/code_sign_clone.abc", `${X}/code_sign_clone.a b`,
  ].map((p) => removeCodeSignClone(p)));
  ok("AEC:形状不符的路径一律不删", refused.every((r) => r === false));
}
{
  // 旧 handle 迟到的 stop() 不停新流
  const d = new BrowserAudioDriver();
  d.started = true; // 跳过真实 Chrome 启动
  const h1 = d.startCapture();
  const it1 = h1.stream[Symbol.asyncIterator]();
  const pending1 = it1.next();
  const h2 = d.startCapture();
  const r1 = await pending1;
  h1.stop();
  const it2 = h2.stream[Symbol.asyncIterator]();
  d.pushCapture(Buffer.alloc(960));
  const r2 = await it2.next();
  ok("AEC:新 startCapture 唤醒旧读者结束,旧 handle stop 不影响新流",
    r1.done === true && r2.done === false && r2.value.length === 960);
  h2.stop();
  d.started = false;
}
{
  // 极窄终端标题栏不超宽(pi-tui 遇超宽行抛错退出)
  const tp = new TitlePane({ version: "0.4.1", config: { agentProvider: "claude", reasoning: "low", llmReasoning: "low", mode: "text", vad: "silero" } });
  let over = 0;
  for (let w = 1; w <= 40; w++) for (const l of tp.render(w)) if (visibleWidth(l) > w) over++;
  ok("标题栏:1-40 列任意宽度无超宽行", over === 0);
  const notice = "你正在和 AI 对话，内容可能出错";
  const shows = (width) => tp.render(width).some((l) => l.includes(notice));
  const inText = shows(80) && shows(40);
  tp.setMode("voice");
  ok("标题栏:文本与语音模式都显示 AI 提示", inText && shows(80) && shows(40));
}
{
  // 无关 error(带别的 event_id)不清创建期占位;本次 create 的 error 才清
  const { backend, sock } = await bootRealtime();
  backend.requestResponse();
  const create = sock.sent.filter((e) => e.type === "response.create").at(-1);
  backend.requestResponse(); // 排队
  sock.server({ type: "error", error: { type: "invalid_request_error", message: "truncate rejected", event_id: "evt_other" } });
  await sleep(10);
  const afterUnrelated = sock.sent.filter((e) => e.type === "response.create").length;
  sock.server({ type: "error", error: { type: "rate_limit", message: "busy", event_id: create.event_id } });
  await sleep(10);
  ok("realtime:无关 error 不放行排队 create,本次 create 的 error 才放行",
    typeof create.event_id === "string" && afterUnrelated === 1 &&
    sock.sent.filter((e) => e.type === "response.create").length === 2);
  await backend.close();
}

{
  // 会话线单实例锁
  const { mkdtempSync, writeFileSync: wf, existsSync: ex } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const base = join(mkdtempSync(join(tmpdir(), "rva-lock-")), "s.jsonl");
  wf(`${base}.lock`, String(process.ppid)); // 活着的别的进程持锁
  const busy = acquireSessionLock(base);
  wf(`${base}.lock`, "999999"); // 已退出进程的残留
  const taken = acquireSessionLock(base);
  const heldBySelf = taken.ok && readFileSync(`${base}.lock`, "utf8") === String(process.pid);
  if (taken.ok) taken.release();
  ok("会话锁:活进程持锁 → 拒绝;残留锁 → 接管;release 删除自己的锁",
    busy.ok === false && busy.pid === process.ppid && heldBySelf && !ex(`${base}.lock`));
}

{
  // ~/.rva/keys.env —— 解析 / 并入规则(shell 优先、ANTHROPIC_* 整组)/ 写回。
  const vars = parseEnvFile("# c\nA=1\nexport B=\"2\"\nA=dup\nEMPTY=\n");
  ok("parseEnvFile:同名取首行、空值跳过、引号与 export 前缀",
    vars.get("A") === "1" && vars.get("B") === "2" && !vars.has("EMPTY") && vars.size === 2);

  const env1 = { STEPFUN_RVA_KEY: "shell" };
  const applied1 = applyKeys(env1, new Map([["STEPFUN_RVA_KEY", "file"], ["RVA_OPENAI_API_KEY", "o"]]));
  ok("applyKeys:shell 已有的不覆盖,缺的补上并记来源",
    env1.STEPFUN_RVA_KEY === "shell" && env1.RVA_OPENAI_API_KEY === "o" &&
    applied1.has("RVA_OPENAI_API_KEY") && !applied1.has("STEPFUN_RVA_KEY"));

  const claudeFile = new Map([["ANTHROPIC_AUTH_TOKEN", "t"], ["ANTHROPIC_BASE_URL", "https://proxy"]]);
  const env2 = { ANTHROPIC_BASE_URL: "https://stale", ANTHROPIC_DEFAULT_OPUS_MODEL: "x" };
  applyKeys(env2, claudeFile);
  ok("applyKeys:shell 无 Claude 认证 → 清掉 shell 残留 ANTHROPIC_*,整组用文件的",
    env2.ANTHROPIC_AUTH_TOKEN === "t" && env2.ANTHROPIC_BASE_URL === "https://proxy" &&
    !("ANTHROPIC_DEFAULT_OPUS_MODEL" in env2));
  const env3 = { ANTHROPIC_API_KEY: "official" };
  const applied3 = applyKeys(env3, claudeFile);
  ok("applyKeys:shell 已有 Claude 认证 → 文件的 ANTHROPIC_* 整组忽略(不拼成混合配置)",
    env3.ANTHROPIC_API_KEY === "official" && !("ANTHROPIC_BASE_URL" in env3) && applied3.size === 0);

  // 只认 key 类变量名,NODE_OPTIONS / DYLD_* / TLS 开关不进 process.env。
  const env4 = {};
  const applied4 = applyKeys(env4, new Map([
    ["NODE_OPTIONS", "--require /x.js"], ["DYLD_INSERT_LIBRARIES", "/x.dylib"], ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
    ["INCEPTION_API_KEY", "i"], ["SOME_TOKEN", "t"],
  ]));
  ok("applyKeys:只认 *_KEY / *_TOKEN / ANTHROPIC_*,其余变量名忽略",
    JSON.stringify([...applied4].sort()) === JSON.stringify(["INCEPTION_API_KEY", "SOME_TOKEN"]) &&
    !("NODE_OPTIONS" in env4) && !("DYLD_INSERT_LIBRARIES" in env4) && !("NODE_TLS_REJECT_UNAUTHORIZED" in env4));

  const text = "# 头\nA=1\nB=2\nA=old\n# 尾\n";
  const out = upsertEnvText(text, new Map([["A", "9"], ["B", null], ["C", "3"]]));
  ok("upsertEnvText:原地替换并删重复、null 删除、新变量追加、注释保留",
    out === "# 头\nA=9\n# 尾\nC=3\n");

  // keys.env 读不了(权限等)时不得当空文件覆盖——此前改一个 key 会抹掉其余全部。
  const { writeFileSync: wkeys, chmodSync, statSync: skeys, readdirSync } = await import("node:fs");
  const keysDir = join(dir, "keys");
  const keysPath = join(keysDir, "keys.env");
  await saveKeys(new Map([["A", "1"]]), keysPath);
  const fresh = readFileSync(keysPath, "utf8");
  ok("saveKeys:文件不存在 → 文件头 + 新变量,权限 600",
    fresh.startsWith("# RVA API key") && fresh.endsWith("A=1\n") && (skeys(keysPath).mode & 0o777) === 0o600);
  wkeys(keysPath, "OLD=keep\n");
  chmodSync(keysPath, 0o000);
  let threw = false;
  try { await saveKeys(new Map([["B", "2"]]), keysPath); } catch { threw = true; }
  chmodSync(keysPath, 0o600);
  ok("saveKeys:keys.env 读不了 → 抛错,原文件不动、不留 tmp",
    threw && readFileSync(keysPath, "utf8") === "OLD=keep\n" && readdirSync(keysDir).length === 1);

  // 含空白 / # / 引号的值写回后读得回原值。
  const tricky = ["abc #x", "a b", "it's", 'say "hi"', "plain"];
  const roundTrip = tricky.every((v) => parseEnvFile(upsertEnvText("", new Map([["K", v]]))).get("K") === v);
  ok("upsertEnvText:含空白 / # / 引号的值加引号,parseEnvFile 读回不变", roundTrip &&
    upsertEnvText("", new Map([["K", "plain"]])) === "K=plain\n");

  const stepfun = PI_MODELS_TEMPLATE.providers.stepfun;
  ok("Pi 模板:key 引用 $STEPFUN_RVA_KEY,默认模型在模板里",
    stepfun.apiKey === "$STEPFUN_RVA_KEY" && PI_SETTINGS_TEMPLATE.defaultProvider === "stepfun" &&
    stepfun.models.some((m) => m.id === PI_SETTINGS_TEMPLATE.defaultModel));
  const efforts = (id) => stepfun.models.find((m) => m.id === id).thinkingLevelMap;
  ok("Stepfun 推理档位:step-5 五档原样传,step-3.7-flash 的 xhigh/max 降到 high",
    ["low", "medium", "high", "xhigh", "max"].every((l) => toStepfunEffort(l, "step-5") === l) &&
    toStepfunEffort("max", "step-3.7-flash") === "high" && toStepfunEffort("xhigh") === "high" &&
    toStepfunEffort("medium", "step-3.7-flash") === "medium" &&
    efforts("step-5").max === "max" && efforts("step-3.7-flash").max === null);
}

{
  // Pi 模型切换 —— /model 参数解析 / 模型引用切分 / 可选列表按 enabledModels 过滤 / 任务中拒绝切换。
  const avail = ["stepfun/step-3.7-flash", "stepfun/step-5", "zai/glm-5.3", "openrouter/z/glm-5.3"];
  ok("/model 参数:序号、完整引用、唯一 id;越界/无匹配 null;歧义返回候选",
    resolveModelArg("2", avail) === "stepfun/step-5" &&
    resolveModelArg("zai/glm-5.3", avail) === "zai/glm-5.3" &&
    resolveModelArg("step-3.7-flash", avail) === "stepfun/step-3.7-flash" &&
    resolveModelArg("9", avail) === null && resolveModelArg("nope", avail) === null &&
    JSON.stringify(resolveModelArg("glm-5.3", avail)) === JSON.stringify(["zai/glm-5.3", "openrouter/z/glm-5.3"]));
  ok("splitPiModelRef:按首个 / 切(id 可含 /),缺段返回 null",
    JSON.stringify(splitPiModelRef("openrouter/z/glm")) === JSON.stringify(["openrouter", "z/glm"]) &&
    splitPiModelRef("nope") === null && splitPiModelRef("/x") === null && splitPiModelRef("x/") === null);
  // 真实 ModelRuntime + 模板配置:enabledModels 通配按 Pi 规则限定,内置目录(anthropic 等)不混进来。
  const { mkdirSync, writeFileSync: wfs } = await import("node:fs");
  const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { createPiModelRuntime } = await import("../dist/agent/pi-home.js");
  const agentDir = join(dir, "pi-agent");
  mkdirSync(agentDir, { recursive: true });
  wfs(join(agentDir, "models.json"), JSON.stringify(PI_MODELS_TEMPLATE));
  wfs(join(agentDir, "settings.json"), JSON.stringify(PI_SETTINGS_TEMPLATE));
  const savedEnv = { s: process.env.STEPFUN_RVA_KEY, a: process.env.ANTHROPIC_AUTH_TOKEN };
  process.env.STEPFUN_RVA_KEY = "test-key";
  process.env.ANTHROPIC_AUTH_TOKEN = "test-token";
  const choices = await listPiModels(await createPiModelRuntime(agentDir), SettingsManager.create(dir, agentDir), "stepfun/step-5");
  for (const [k, v] of [["STEPFUN_RVA_KEY", savedEnv.s], ["ANTHROPIC_AUTH_TOKEN", savedEnv.a]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  ok("listPiModels:模板 enabledModels stepfun/* 只列 Stepfun(有 ANTHROPIC token 也不混入内置目录)",
    JSON.stringify(choices.available.sort()) === JSON.stringify(["stepfun/step-3.7-flash", "stepfun/step-5"]));
  const pi = new PiAgentBridge({ cwd: dir });
  pi.active = true; // 模拟任务进行中(私有字段,JS 侧可写)
  let rejected = false;
  try { await pi.setModel("stepfun/step-5"); } catch (e) { rejected = /任务进行中/.test(e.message); }
  pi.dispose();
  ok("PiAgentBridge.setModel:任务进行中拒绝切换", rejected);
}

{
  // 英文版:语言在 import 时定下来,所以另起一个进程取英文的提示词和工具描述。
  const code = `
    const [c, l, r, t, a, u] = await Promise.all(["config", "voice/live-instructions", "voice/realtime-instructions", "agent/task-runner", "i18n/assistant", "i18n/index"]
      .map((m) => import(process.argv[1] + m + ".js")));
    const snap = { status: "running", label: "L", startedAt: Date.now() - 65000, lastAction: "edit", filesChanged: 2 };
    const phrases = Object.values(a.A).map((v) => typeof v !== "function" ? v
      : v === a.A.statusLines ? v({ label: "L", elapsed: "E", lastAction: "A", filesChanged: 2 }) : v("X", "Y"));
    console.log(JSON.stringify({ lang: u.LANG, asr: c.ASR_LANG, sys: c.SYSTEM_PROMPT, live: l.LIVE_INSTRUCTIONS, rt: r.REALTIME_INSTRUCTIONS,
      tools: r.REALTIME_TOOLS, task: t.delegatedTaskPrompt("Run the tests", "/tmp/demo", "earlier words"), taskBare: t.delegatedTaskPrompt("Run the tests", "/tmp/demo"),
      block: t.buildStatusInstruction(snap), phrases }));`;
  const dist = new URL("../dist/", import.meta.url).href;
  // HOME 指到临时目录:不受本机 ~/.rva/config.json 影响。
  const home = mkdtempSync(join(tmpdir(), "rva-home-"));
  const inHome = (lang) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code, dist],
    { env: { ...process.env, HOME: home, RVA_LANG: lang }, encoding: "utf8" }));
  const e = inHome("en");
  const z = inHome("zh");
  mkdirSync(join(home, ".rva"));
  writeFileSync(join(home, ".rva", "config.json"), JSON.stringify({ aboutUser: " Lives in\n Rome. " }));
  const e2 = inHome("en");
  const z2 = inHome("zh");
  ok("aboutUser 接在三条线路提示词的用户介绍后面,没填时提示词不变", ["sys", "live", "rt"].every((k) =>
    e2[k] === e[k].replace("The user normally speaks English.", "The user normally speaks English. Lives in Rome.") && e2[k] !== e[k]
    && z2[k] === z[k].replace("用户平时说简体中文。", "用户平时说简体中文。Lives in Rome.") && z2[k] !== z[k]));

  // stepfunKeyFile:只取 STEPFUN_RVA_KEY 一个变量;已有值时不读;文件不存在按没有处理。
  const keyFile = join(home, "keys");
  writeFileSync(keyFile, 'export STEPFUN_RVA_KEY="k1"\nOPENAI_API_KEY=o\n');
  const env1 = {};
  const env2 = { STEPFUN_RVA_KEY: "shell" };
  const env3 = {};
  const used = [await applyStepfunKeyFile(env1, keyFile), await applyStepfunKeyFile(env2, keyFile), await applyStepfunKeyFile(env3, join(home, "none"))];
  ok("stepfunKeyFile:只取一个变量 / 已有值不覆盖 / 文件不存在不报错",
    JSON.stringify([env1, env2, env3, used]) === JSON.stringify([{ STEPFUN_RVA_KEY: "k1" }, { STEPFUN_RVA_KEY: "shell" }, {}, [true, false, false]]));
  rmSync(home, { recursive: true, force: true });
  ok("英文版:提示词、工具描述、短文字都没有中文", e.lang === "en" && e.asr === "en" && !/[\u4e00-\u9fff]/.test(JSON.stringify(e)));
  ok("英文版:理解层协议标记不变", e.sys.includes("[[AGENT: ") && e.block.includes("[[CANCEL]]") && e.block.includes("1 min 5 s"));
  ok("英文版:Live 三个 policy 标题和欠委派约束都在",
    ["Backchannel policy:", "Interruption policy:", "Delegation policy:", "Delegate to the backend when:", "Do not delegate when:"].every((h) => e.live.includes(h))
    && e.live.includes("may be out of date") && e.live.includes("never present an old result from memory"));
  ok("英文版:Realtime 能力边界、静音规则和四个工具名都在",
    e.rt.includes("You yourself have no internet access") && e.rt.includes("wait_for_user")
    && JSON.stringify(e.tools.map((t) => t.name)) === JSON.stringify(REALTIME_TOOLS.map((t) => t.name)));
  ok("英文版:委派 prompt 头部钉目录,任务原话缀尾,无背景时不渲染背景段",
    e.task.startsWith("Working directory: /tmp/demo.") && e.task.endsWith("## Task\nRun the tests")
    && e.task.includes("earlier words") && !e.taskBare.includes("## Conversation background"));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
