/**
 * rva 装配入口 — 把三层(对话层/执行层/渲染层)装配起来。
 *
 * 核心分工:对话层只管语音↔文本,装配层用回调把"文本→Agent→文本"串起来
 *
 * 装配数据流:
 *   1. 加载配置(ensureUserConfig + loadConfig)
 *   2. 创建对话层:CascadingBackend(audio + vad)
 *   3. 创建执行层:makeAgentBridge(agentProvider)
 *   4. 创建渲染层:startRvaTui(TitlePane + ConversationStream + FooterPane 单一滚动对话流)
 *   5. 注入回调:
 *      conversation.onUserText(text) → runVoiceInput → understand → runAgent/speak
 *      runAgent:agentBridge.prompt(text) 事件流 → ActivityPanel;最终文本 → conversation.speak + History
 *      conversation.onStateChange → FooterPane 右列状态(语音开关也显示在那里)
 *      conversation.onInterrupt → agentBridge.abort
 *   6. conversation.start()(语音模式)或 stdin 循环(文本模式)
 *   7. SIGINT/cleanup:dispose 所有资源
 *
 * 装配层结构:原 main() 内互相捕获可变共享
 * 状态的闭包组(handleSlashCommand、toggleVoice、runVoiceInput、
 * wireRealtime 系列、create 系列、pollUsage、cleanup 等)已提取为模块顶层
 * 函数,共享状态收进显式 AppContext 对象传递(见下方接口注释)。
 */

import { SoxAudioDriver } from "./audio/sox-driver.js";
import { BrowserAudioDriver } from "./audio/aec/browser-audio-driver.js";
import type { AudioDriver } from "./types/audio.js";
import { voiceLog, VOICE_LOG_PATH } from "./logging/voice-log.js";
import { acquireSessionLock } from "./session-lock.js";
import { RVA_SLASH_COMMANDS, formatSlashHelp, resolveModelArg } from "./slash-commands.js";
import { loadConfig, type RvaConfig, type VadEnvOptions } from "./config.js";
import { EnergyVadAdapter } from "./vad/energy-adapter.js";
import { SileroVadAdapter } from "./vad/silero-adapter.js";
import type { VadAdapter } from "./vad/types.js";
import { CascadingBackend } from "./voice/cascading-backend.js";
import { RealtimeBackend, NOTICE_CONTEXT_LIMIT } from "./voice/realtime-backend.js";
import { LiveBackend } from "./voice/live-backend.js";
import { LIVE_INSTRUCTIONS } from "./voice/live-instructions.js";
import { REALTIME_INSTRUCTIONS, REALTIME_TOOLS, SILENCE_TOOL } from "./voice/realtime-instructions.js";
import type {
  VoiceConversationBackend,
  RealtimeConversationBackend,
  RealtimeFunctionCall,
  LiveConversationBackend,
  ConversationState,
} from "./voice/backend.js";
import { makeAgentBridge, type AgentProvider } from "./agent/make-agent-bridge.js";
import type { AgentBridge, AgentUsage } from "./agent/agent-bridge.js";
import type { InputUnderstanding } from "./agent/input-understanding.js";
import { StepfunUnderstanding, summarizeForSpeech } from "./agent/stepfun-understanding.js";
import { TaskRunner, buildStatusInstruction, delegatedTaskPrompt, taskStatusLines, type TaskResult } from "./agent/task-runner.js";
import { SessionTimeline } from "./agent/session-timeline.js";
import { startRvaTui, type RvaTuiHandle } from "./ui/tui.js";
import { TitlePane, readVersion } from "./ui/title-pane.js";
import { FooterPane, formatTokens, type FooterLayerUsage } from "./ui/footer-pane.js";
import { ConversationStream } from "./ui/conversation-stream.js";
import { ANSI, PI_BLUE, PI_CYAN } from "./ui/colors.js";
import { Editor, ScrollView, CombinedAutocompleteProvider, isKeyRelease, isKeyRepeat, matchesKey, type EditorTheme } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  ensureUserConfig,
  saveUserConfig,
  resolveAgentLabel,
  isRvaReasoning,
  REASONING_LEVELS,
  RVA_SESSION_PATH_LEGACY,
  sessionPathForCwd,
  type RvaMode,
  type RvaReasoning,
  type RvaUserConfig,
} from "./rva-config.js";
import { existsSync, renameSync } from "node:fs";
import { chat } from "./voice/stepfun/llm.js";
import { runSetupCommand } from "./ui/setup-menu.js";
import { runDoctor } from "./doctor.js";
import { loadKeysFile } from "./rva-keys.js";
import { loadRealtimeApiKey, mapToRealtimeEffort, AEC_SAMPLE_RATE, SAMPLE_RATE } from "./config.js";
import { errMsg } from "./errors.js";

const HELP_TEXT = `rva — Renato Voice Agent(语音驱动的编码 Agent)

用法:
  rva [选项]

子命令:
  setup                 交互式配置向导(模式/AEC/VAD/Agent/音色/推理/API Key),写入 ~/.rva/
  doctor                检查运行环境与 API key 是否就绪

选项:
  --text, -t           本次强制文本模式(不启动音频,不持久化;会话中 /voice 可随时开启语音)
  --no-aec             禁用 AEC,用 sox 驱动(默认 Chrome AEC)
  --vad <type>         VAD 类型:silero(默认) | energy
  --agent <provider>   Agent 后端:pi | claude(覆盖配置)
  --help, -h           显示此帮助
  --version, -v        显示版本号

VAD 参数(环境变量):
  RVA_VAD_POS_THRESHOLD   语音概率上限(silero 默认 0.6)
  RVA_VAD_NEG_THRESHOLD   静音概率下限(silero 默认 0.4)
  RVA_VAD_MIN_SPEECH_FRAMES  持续多少帧发 speech_start(silero 默认 8)
  RVA_VAD_REDEMPTION_FRAMES  静音多少帧发 speech_end(silero 默认 48≈1.5s)

示例:
  rva                    按 setup 配置的启动模式进入(语音 = silero VAD + AEC)
  rva --text             本次强制文本模式
  rva --agent pi         强制用 Pi Agent
  rva setup              配置向导(改完保存不进入主界面)
  rva doctor             换电脑后先跑一遍,看缺什么
`;

// ── Realtime 装配常量:instructions + 工具定义见 src/voice/realtime-instructions.ts ──

/** 工具结果/任务结果回填的截断预算(agent 产出含代码,结论优先)。 */
const TOOL_RESULT_BUDGET = 2000;
const truncateForModel = (text: string): string =>
  text.length > TOOL_RESULT_BUDGET
    ? text.slice(0, TOOL_RESULT_BUDGET) + "…(已截断,完整内容在本地屏幕)"
    : text;

// ── Live 装配常量(prompt 拆分官方原则) ──────────
/**
 * Live session instructions 见 src/voice/live-instructions.ts(官方
 * 三段式;独立模块以便组件测试断言约束句)。
 */

/** Realtime 上下文窗口(gpt-realtime-2.1*,底栏 percent 分母与 128k 监控)。 */
const REALTIME_CONTEXT_WINDOW = 128_000;

/**
 * LLM 档位显示值:live 后端无 reasoning 配置位(GPT-Live session.start
 * 字段集),档位不生效——标题栏与 /effort 用法提示统一显示 —,与底栏
 * 对话行「不显档位字段」一致,防「标题栏有档位、底栏无」的信息错位。
 */
const llmEffortDisplay = (isLive: boolean, effort: string): string => (isLive ? "—" : effort);

/**
 * commentary 单条字符预算(官方 500 token/次上限,接口注释「由调用方保证」):
 * 中文 ~1 token/字取 500 字符保守。正常路径本地摘要天然短;防线只兜
 * summarizeForSpeech 失败回退原文的场景(超限 append 被服务端整条
 * 拒,任务完成结果永远说不出)。
 */
const LIVE_COMMENTARY_CHAR_BUDGET = 500;

/** Ctrl+C 双击退出窗口(仿 pi handleCtrlC:500ms 内二按退出)。 */
const CTRL_C_INTERVAL = 500;


/** 开始反馈固定话术(一句话确认,不经理解层 LLM、不二段)。 */
const TASK_START_PHRASE = "好的,已开始,随时可以问我进度。";
/** 任务失败固定话术(三后端共用;详情已由事件流上屏)。 */
const TASK_FAILED_PHRASE = "任务出错了,屏幕上有详细信息。";

/** 会话压缩器提示词(Summarizer = step-3.7-flash,一模型多用)。 */
const COMPACT_PROMPT = `你是会话压缩器。把下面的对话历史压缩成一段简洁的中文摘要,保留:用户的关键意图、已完成/进行中的任务及结果要点、重要的名字、数字、约定和偏好。直接输出摘要正文,不要客套。`;

interface CliArgs {
  /** 子命令(setup = 配置向导;doctor = 环境检查;null = 正常启动)。 */
  subcommand: "setup" | "doctor" | null;
  text: boolean;
  aec: boolean;
  vad: "silero" | "energy";
  vadExplicit: boolean;
  agent: AgentProvider | null;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    subcommand: null,
    text: false,
    aec: true,
    vad: "silero",
    vadExplicit: false,
    agent: null,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case "setup":
      case "doctor":
        args.subcommand = a;
        break;
      case "--text":
      case "-t":
        args.text = true;
        break;
      case "--no-aec":
        args.aec = false;
        break;
      case "--vad":
        args.vad = (argv[++i] as "silero" | "energy") ?? "silero";
        args.vadExplicit = true;
        break;
      case "--agent": {
        const v = argv[++i] as AgentProvider | undefined;
        if (v === "pi" || v === "claude") args.agent = v;
        break;
      }
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--version":
      case "-v":
        args.version = true;
        break;
    }
  }
  return args;
}

/** 从环境变量读 VAD 参数。非有限数值(空串/小数逗号等)按未设置处理并记日志。 */
function readVadOptions(): VadEnvOptions {
  const opts: VadEnvOptions = {};
  const num = (key: string): number | undefined => {
    const v = process.env[key];
    if (!v) return undefined;
    const n = Number(v);
    // NaN/Infinity 原样穿透会让两条 VAD 路全部静默死(p>NaN 恒 false、
    // rms>=NaN 恒 false),说话无反应且无报错(意式小数逗号
    // "0,6" 即触发)——无效值按未设置处理,回退默认。
    if (!Number.isFinite(n)) {
      voiceLog("vad", "环境变量非有限数值,忽略", { key, value: v });
      return undefined;
    }
    return n;
  };
  const pos = num("RVA_VAD_POS_THRESHOLD");
  const neg = num("RVA_VAD_NEG_THRESHOLD");
  const minSpeech = num("RVA_VAD_MIN_SPEECH_FRAMES");
  const redemption = num("RVA_VAD_REDEMPTION_FRAMES");
  const startMs = num("RVA_VAD_START_MS");
  const silenceMs = num("RVA_VAD_SILENCE_MS");
  if (pos !== undefined) opts.positiveSpeechThreshold = pos;
  if (neg !== undefined) opts.negativeSpeechThreshold = neg;
  if (minSpeech !== undefined) opts.minSpeechFrames = minSpeech;
  if (redemption !== undefined) opts.redemptionFrames = redemption;
  if (startMs !== undefined) opts.startMs = startMs;
  if (silenceMs !== undefined) opts.silenceMs = silenceMs;
  return opts;
}

/**
 * 创建 VAD 适配器(含降级链):silero 创建失败(avr-vad/onnxruntime
 * 依赖损坏、模型加载失败等)时回退内置 energy VAD,而不是禁用整个语音
 * (Step-Realtime-CLI build-voice-runtime 同款策略)。energy 构造是纯 JS 不会再抛。
 * 返回 fellBack 供装配层向用户提示降级。
 */
async function createVad(
  type: "silero" | "energy",
  options: VadEnvOptions,
  /** 实际采音率(AEC=48000/sox=24000):energy 计时与 silero 声明率都依赖它,必须传。 */
  audio: { sampleRate: number },
): Promise<{ vad: VadAdapter; fellBack: boolean }> {
  const energyOptions = {
    thresholdUp: options.positiveSpeechThreshold,
    thresholdDown: options.negativeSpeechThreshold,
    startMs: options.startMs,
    silenceMs: options.silenceMs,
    sampleRate: audio.sampleRate,
  };
  if (type === "silero") {
    try {
      const vad = await SileroVadAdapter.create({
        positiveSpeechThreshold: options.positiveSpeechThreshold,
        negativeSpeechThreshold: options.negativeSpeechThreshold,
        minSpeechFrames: options.minSpeechFrames,
        redemptionFrames: options.redemptionFrames,
        sampleRate: audio.sampleRate,
      });
      return { vad, fellBack: false };
    } catch (err) {
      const msg = errMsg(err);
      voiceLog(
        "vad",
        "silero create failed; falling back to energy VAD",
        { err: msg },
      );
      return { vad: new EnergyVadAdapter(energyOptions), fellBack: true };
    }
  }
  return { vad: new EnergyVadAdapter(energyOptions), fellBack: false };
}

/** 选择音频驱动:AEC(Chrome)优先,降级 sox。 */
async function selectAudioDriver(useAec: boolean): Promise<AudioDriver> {
  if (useAec) {
    const aecDriver = new BrowserAudioDriver();
    try {
      const probe = await aecDriver.probe();
      if (probe.captureAvailable && probe.playbackAvailable) {
        return aecDriver;
      }
    } catch {
      // AEC 不可用,降级。
    }
  }
  const sox = new SoxAudioDriver();
  const probe = await sox.probe();
  if (!probe.captureAvailable || !probe.playbackAvailable) {
    throw new Error(
      `音频设备不可用(录音:${probe.captureDevice ?? "无"},播放:${probe.playbackDevice ?? "无"})。macOS: brew install sox`,
    );
  }
  return sox;
}

/** VAD 降级提示(silero 失败回退 energy 时,启动与 /voice 懒初始化两处共用)。 */
function noteVadFallback(stream: ConversationStream): void {
  stream.addAgent(
    "[语音] silero VAD 初始化失败,已降级为 energy VAD(嘈杂环境切轮准确度可能下降;可显式 --vad energy 指定)。",
  );
}

/** Realtime 无 AEC 警告:sox 直连听见自己的播报 = 自我打断死循环风险。 */
function noteNoAecWarning(stream: ConversationStream): void {
  stream.addAgent(
    "[语音] 警告:未启用 AEC(sox 直连)。realtime 模式下 RVA 会听见自己的播报,可能导致自我打断死循环——建议开 AEC 或用 cascading 后端。",
  );
}

/** capture 采样率(AEC=48000,sox=24000;realtime 发送门控降采样判据)。 */
function captureRateFor(driver: AudioDriver): number {
  return driver instanceof BrowserAudioDriver ? AEC_SAMPLE_RATE : SAMPLE_RATE;
}

// ── AppContext:装配层共享状态 ──────────
//
// 这些字段原是 main() 内被各闭包组互相捕获的 let/const。闭包捕获 let 变量是
// 引用语义(重赋值对所有捕获方即时可见),收进本对象后以属性读写保持同一
// 语义:重赋值一律写 `ctx.x = …`、读取一律读 `ctx.x`,严禁先把属性值拷进
// 局部变量再回写(会切断引用语义引入/丢失快照)。刻意保留的快照读取
// (handleTaskComplete 的 T0 conv、createCascadingConversation 的
// audio/vad 收窄等)在各自函数内显式 `const` 局部化,与重构前逐点等价。
//
// 构造:main() 在组件创建后以字面量一次性建 ctx;taskRunner/timeline/
// understanding 三个字段先占位 null!,随后按原装配顺序立即创建回填
// (它们的构造回调引用 ctx 自身)。本文件所有函数只在装配完成后的运行期
// 被调用,不会读到占位 null——与重构前闭包的惰性求值时序一致。
interface AppContext {
  // ── 配置 ──
  /** flag 覆盖后的运行时视图(/agent 切换、/voice off/on 会重赋值)。 */
  userConfig: RvaUserConfig;
  /** 「应持久化」快照:启动原始值 + 运行时用户显式变更;--text/--no-aec/--vad 的 flag 覆盖不写回。 */
  persistedConfig: RvaUserConfig;
  /** 合并后的完整配置(apiKey/端点/VAD 参数),装配完成后不变。 */
  config: RvaConfig;
  /** 当前对话层是否 realtime(understanding 创建与输入路由的分支判据)。 */
  isRealtime: boolean;
  /** 当前对话层是否 live(GPT-Live;输入路由/effort/护栏的分支判据)。 */
  isLive: boolean;

  // ── 三层组件 ──
  /** 执行层(/agent 切换与 /clear 重建,TaskRunner 经惰性 getter 取当前实例)。 */
  agentBridge: AgentBridge;
  /** 后台任务管理器(装配后实例不变)。 */
  taskRunner: TaskRunner;
  /** 单一权威会话时间线(装配后不变)。 */
  timeline: SessionTimeline;
  /** 输入理解层:Cascading 专用(挡 ASR 错误 + 闲聊拦截);realtime 下为 null。 */
  understanding: InputUnderstanding | null;
  /**
   * 对话层实例(接口形态:各后端实现同一契约)。Cascading 形态随
   * /voice off 销毁、on 重建;realtime 形态常驻(只切音频通道)。
   */
  conversation: VoiceConversationBackend | null;
  /** 语音通道是否激活(realtime 下 conversation 常驻,voice≠conversation 存在)。 */
  voiceActive: boolean;
  /** audio/vad 启动时创建(voice 模式);/voice off 保留(on 复用,避免重载 VAD/Chrome)。 */
  audio: AudioDriver | null;
  vad: VadAdapter | null;

  // ── 渲染层 ──
  titlePane: TitlePane;
  conversationStream: ConversationStream;
  footerPane: FooterPane;
  /** TUI 句柄:装配尾部 startRvaTui 赋值(此前为 null,render 安全空操作)。 */
  tuiHandle: RvaTuiHandle | null;
  /** 触发一次渲染(tuiHandle 未就位时 no-op)。 */
  render: () => void;

  // ── 推理档位(两层各自独立,/effort 可单设或同设)──
  /** 后端 Agent 档位(Pi thinkingLevel / Claude effort),底栏模型行显示。 */
  agentEffort: RvaReasoning;
  /** LLM 层档位(输入理解 + 汇报摘要),标题栏双值显示。 */
  llmEffort: RvaReasoning;

  // ── 用量轮询与退出 ──
  /**
   * 进行中的 cleanup(重入共用同一个 promise)。此前布尔守卫让第二次退出触发
   * 立即 resolve,调用方随即 process.exit,打断第一次 cleanup 的 await:Chrome
   * 成孤儿、TUI 不还原终端。
   */
  cleanupPromise: Promise<void> | null;
  /** 用量轮询停拍标志(退出定格帧守卫)。 */
  usageStopped: boolean;
  usageTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Agent 层最近一次真实用量缓存:getUsage 返回 undefined(连接重建窗口等)
   * 时沿用,不闪成空模型+—/———占位帧曾两次被误读为异常:退出定格帧、
   * /effort 重建窗口「上下文清零」。
   * 首拍无缓存才显示占位。
   */
  lastAgentUsage: AgentUsage | null;

  // ── 代数与重入护栏 ──
  /** /clear 代数:完成后播报在 /clear 之后到达时丢弃(防清空后的复活写入)。 */
  clearGeneration: number;
  /** 最近一次 /clear 的时间(ms;0 = 未清过)。早于它启动的任务,取消事件不再记账。 */
  lastClearAt: number;
  /** /agent 重入护栏(首条挂在 cancelAndWait 期间,第二条拦)。 */
  agentSwitching: boolean;
  /** /voice 重入护栏(懒初始化数秒,连按拦)。 */
  voiceSwitching: boolean;
  /** Realtime 播报被打断标志(onInterrupt 置位,转写收尾时消费写时间线)。 */
  announceInterrupted: boolean;
  /** cascading 输入理解串行链(runVoiceInput 临界区)。 */
  voiceInputChain: Promise<void>;

  // ── Live 成本护栏(时长计费,防忘关)──
  /** 本轮 live 会话起点(ms;createLiveConversation//clear 重置置)。 */
  liveSessionStartedAt: number;
  /** 会话时长软上限已提醒(到点一次;/clear 重置)。 */
  liveSessionWarned: boolean;
  /** 空闲提醒已发(持续空闲期内只一次;活动恢复重置)。 */
  liveIdleWarned: boolean;
  /** 最近一次活动时刻(ms;用户段封口/播报开始/委派/TaskRunner 事件重置)。 */
  lastLiveActivityAt: number;
}

// ── 装配层顶层函数(原 main() 闭包组,共享状态经 ctx 传递) ────────────

/** 底栏任务指示(⚙ 任务 Ns;随任务状态回调与 usage 轮询刷新)。 */
function updateTaskBadge(ctx: AppContext): void {
  const snap = ctx.taskRunner.getSnapshot();
  if (!snap) {
    ctx.footerPane.setTaskBadge(null);
    return;
  }
  const sec = Math.max(0, Math.floor((Date.now() - snap.startedAt) / 1000));
  const elapsed = sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
  ctx.footerPane.setTaskBadge(`⚙ 任务 ${elapsed}`);
}

/** 任务自然完成/失败的播报与时间线记录(interrupted 不回调,TaskRunner 保证)。 */
/** 任务结果的口语摘要(LLM 层 speechSummary 用途,live/cascading 共用参数)。 */
function summarizeTaskResult(ctx: AppContext, finalText: string): Promise<string> {
  return summarizeForSpeech(finalText, ctx.config.apiKey, {
    model: ctx.config.llmModel,
    reasoningEffort: ctx.llmEffort,
  });
}

/** 无文本/失败任务收尾时记进时间线的事件行(理解层据此知道任务已收尾)。 */
function taskResultEvent(result: TaskResult): string {
  return result.status === "failed" ? "(后台任务失败)" : "(后台任务完成,无文本回复)";
}

async function handleTaskComplete(ctx: AppContext, result: TaskResult): Promise<void> {
  const gen = ctx.clearGeneration;
  // Live:done → 本地摘要(step-3.7-flash,天然口语化且短,绕开
  // commentary 500 token 上限)→ sendCommentary 会话级回填(delegation_id
  // 恒 null:在途委派跨重连后旧 id 已失效,模型凭种子知道「之前有个任务」);
  // 摘要经 output_transcript 投影后由 wireLiveTranscript silent 落账。
  const lv = liveConv(ctx);
  if (lv) {
    if (result.status === "done" && result.finalText) {
      ctx.timeline.pushEvent("(后台任务完成)", { silent: true });
      const speech = await summarizeTaskResult(ctx, result.finalText);
      if (gen !== ctx.clearGeneration) return;
      // 长度防线:摘要失败回退原文时可能超 500 token 被整条拒(LIVE_COMMENTARY_
      // CHAR_BUDGET 注释);截断保结果必达,完整内容在屏幕。
      lv.sendCommentary(
        speech.length > LIVE_COMMENTARY_CHAR_BUDGET
          ? speech.slice(0, LIVE_COMMENTARY_CHAR_BUDGET) + "…(已截断,完整内容在屏幕)"
          : speech,
        null,
      );
    } else if (result.status === "failed") {
      ctx.timeline.pushEvent(taskResultEvent(result), { silent: true });
      lv.sendCommentary(TASK_FAILED_PHRASE, null);
    } else {
      ctx.timeline.pushEvent(taskResultEvent(result), { silent: true });
      lv.sendCommentary("后台任务已完成。", null);
    }
    if (gen !== ctx.clearGeneration) return;
    ctx.render();
    return;
  }
  // Realtime:模型拿结果自己组织口语汇报(理解层摘要退役);
  // 结果按截断预算注入,response 排队到模型空闲后触发。
  const rt = realtimeConv(ctx);
  if (rt) {
    if (result.status === "done" && result.finalText) {
      ctx.timeline.pushEvent("(后台任务完成)", { silent: true });
      rt.injectSystemEvent(
        `[系统事件] 后台任务已完成。任务结果(可能截断):${truncateForModel(result.finalText)}\n请用简短口语向用户汇报结果要点。`,
      );
    } else if (result.status === "failed") {
      ctx.timeline.pushEvent(taskResultEvent(result), { silent: true });
      await rt.speak(TASK_FAILED_PHRASE);
    } else {
      ctx.timeline.pushEvent(taskResultEvent(result), { silent: true });
      rt.injectSystemEvent("[系统事件] 后台任务已完成(无文本回复)。简短告知用户即可。");
    }
    if (gen !== ctx.clearGeneration) return;
    ctx.render();
    return;
  }
  if (result.status === "done" && result.finalText) {
    // 完成时刻的模式决定时间线记什么(记"用户实际收到的")——
    // 语音模式 = 摘要(TTS 播的是摘要),文本模式 = 全文(屏幕流式显示的)。
    // conv 是 T0 快照:summarize 的 await 间隙里 /voice off→on 往返不能改变
    // 「完成时刻的通道」语义(批次 3 验证 2026-09-10 指出)。
    const conv = ctx.conversation;
    const speech = conv
      ? await summarizeTaskResult(ctx, result.finalText)
      : result.finalText;
    if (gen !== ctx.clearGeneration) return;
    // silent:完整回复/摘要均已在屏幕流式呈现(转交事件行 + text_delta),
    // 时间线只记账;追问"你刚才说的"以时间线为准,不错位。
    ctx.timeline.pushAssistant(speech, { silent: true });
    ctx.render();
    await speakReply(ctx, speech, conv);
    return;
  }
  // failed / 纯工具任务无文本:错误已由事件流渲染,时间线补记事件让
  // 理解层知道任务已收尾(否则历史里留着悬空的转交事件)。
  ctx.timeline.pushEvent(taskResultEvent(result), { silent: true });
  ctx.render();
  if (result.status === "failed") {
    await speakReply(ctx, TASK_FAILED_PHRASE);
  }
}

/**
 * 重建 Agent bridge(/agent 切换与 /clear 共用;调用方须已 cancelAndWait——事件
 * 循环不能挂在将被 dispose 的流上)。新 bridge = 该后端全新会话。
 */
function rebuildAgentBridge(ctx: AppContext): void {
  ctx.agentBridge.dispose();
  // 旧 bridge 的 usage 快照作废:不清则 pollUsage 持续渲染旧后端数据(如
  // pi→claude 后底栏仍显旧模型),新 bridge 建连前 getUsage 恒 undefined 无法
  // 覆盖;setUsage(null) 只清首帧,1.5s 后会被旧 lastAgentUsage 填回。
  ctx.lastAgentUsage = null;
  // reasoning 用运行时档位(此前切换会丢 /effort 运行时设置,回落到配置旧值)。
  ctx.agentBridge = makeAgentBridge(ctx.userConfig.agentProvider, {
    cwd: process.cwd(),
    reasoning: ctx.agentEffort,
  });
  // 预热建连:让 getUsage 尽早回报新后端真实数据(claude 为会话底噪占用,
  // pi 为模型名/窗口),而非等首次任务。
  void ctx.agentBridge.warmup?.().catch(() => {});
  // 首帧清空用量区,下一拍 pollUsage 渲染新后端的未知态(—/—),不留旧值。
  ctx.footerPane.setUsage(null);
}

/** 切换 Agent 后端:取消在跑任务 → dispose 旧 bridge → 创建新 bridge → 更新标题栏/底栏 → 持久化。 */
// 重入护栏(与 toggleVoice 的 voiceSwitching 同款):第一条 /agent
// 挂在 cancelAndWait(任务中最长 ~2s)期间,第二条若不拦会读到陈旧
// userConfig.agentProvider 走"当前已是"早退,与第一条的最终结果矛盾
// (后端已切、命令被静默丢弃)。
async function switchAgent(ctx: AppContext, provider: AgentProvider): Promise<void> {
  if (ctx.agentSwitching) return;
  if (provider === ctx.userConfig.agentProvider) {
    ctx.conversationStream.addAgent(`[Agent] 当前已是 ${provider}。`);
    return;
  }
  ctx.agentSwitching = true;
  try {
    // 先取消并等任务收尾——bridge 即将被 dispose,事件循环不能挂在将死的流上。
    await ctx.taskRunner.cancelAndWait();
    // 切换后端 = 该后端全新会话。
    ctx.userConfig = { ...ctx.userConfig, agentProvider: provider };
    rebuildAgentBridge(ctx);
    ctx.footerPane.setAgent(provider);
    ctx.titlePane.setAgent(provider);
    // 持久化 agentProvider(mode/aec/vad 用快照值——直接写 userConfig 会把
    // --text 等 flag 覆盖意外持久化)。
    ctx.persistedConfig = { ...ctx.persistedConfig, agentProvider: provider };
    await saveUserConfig(ctx.persistedConfig);
    ctx.conversationStream.addAgent(`[Agent] 已切换到 ${provider}。`);
  } finally {
    ctx.agentSwitching = false;
  }
}

/** /status 文本:当前运行时真实值(运行时 /agent /effort /voice 变更后的视图)。 */
function formatStatus(ctx: AppContext): string {
  const backend = ctx.userConfig.voiceBackend;
  const convModel = ctx.isLive
    ? ctx.config.liveModel
    : ctx.isRealtime
      ? ctx.config.realtimeModel
      : ctx.config.llmModel;
  const llmRole = backend === "cascading" ? "理解路由 + 记忆压缩" : "汇报摘要 + 记忆压缩";
  const agentModel = ctx.lastAgentUsage?.model || "(首个任务前未回报)";
  return [
    "[状态]",
    `  语音后端: ${backend} · 对话模型: ${convModel} · 语音${ctx.voiceActive ? "开" : "关"}`,
    `  LLM 层: ${ctx.config.llmModel}(${llmRole})· 档位: ${llmEffortDisplay(ctx.isLive, ctx.llmEffort)}`,
    `  Agent: ${ctx.userConfig.agentProvider} · 模型: ${agentModel} · 档位: ${ctx.agentEffort}`,
    `  会话: ${sessionPathForCwd(process.cwd())}`,
    `  日志: ${VOICE_LOG_PATH}`,
  ].join("\n");
}

/**
 * /effort:查询或设置推理档位(本地同步处理,不进理解层与时间线)。
 *   /effort                    → 查询两层当前档位
 *   /effort <level>            → Agent + LLM 同时设(高频路径)
 *   /effort agent <level>      → 只设后端 Agent
 *   /effort llm <level>        → 只设 LLM 层(理解 + 摘要)
 * 档位:Pi/Claude 5 档;Stepfun 仅 low|medium|high,高档自动降 high(回复里明说)。
 */
function handleEffortCommand(ctx: AppContext, parts: string[]): void {
  const scopeArg = parts[1];
  if (!scopeArg) {
    ctx.conversationStream.addAgent(
      `[推理强度] Agent: ${ctx.agentEffort} · LLM: ${ctx.llmEffort}。/effort <level> 同设 · /effort agent|llm <level> 单设`,
    );
    return;
  }
  let scope: "both" | "agent" | "llm" = "both";
  let level = scopeArg;
  if (scopeArg === "agent" || scopeArg === "llm") {
    scope = scopeArg;
    level = parts[2] ?? "";
  }
  if (!isRvaReasoning(level)) {
    ctx.conversationStream.addAgent(
      `[用法] /effort <${REASONING_LEVELS.join("|")}> | /effort <agent|llm> <level>。当前 Agent: ${ctx.agentEffort} · LLM: ${llmEffortDisplay(ctx.isLive, ctx.llmEffort)}`,
    );
    return;
  }
  if (scope !== "llm") {
    ctx.agentEffort = level;
    ctx.agentBridge.setEffort?.(level);
    ctx.footerPane.setEffort(level);
  }
  if (scope !== "agent") {
    if (ctx.isLive) {
      // Live:session.start 字段集无 reasoning 配置位——诚实拒绝,
      // 不静默忽略;底栏对话行也不显档位字段。
      ctx.conversationStream.addAgent(
        scope === "both"
          ? `[推理强度] Agent → ${level};LLM 档位 live 后端不支持(GPT-Live 无此配置),已忽略`
          : `[推理强度] live 后端不支持 LLM 档位(GPT-Live 无此配置)`,
      );
      ctx.titlePane.setEffort(ctx.agentEffort, llmEffortDisplay(ctx.isLive, ctx.llmEffort));
      return;
    }
    ctx.llmEffort = level;
    ctx.understanding?.setEffort?.(level);
    // Realtime:/effort llm = realtime reasoning 档位(low→minimal … max→xhigh;Stepfun 三档上限提示不适用)。
    realtimeConv(ctx)?.setReasoningEffort(mapToRealtimeEffort(level));
    ctx.footerPane.setConversationEffort(level);
  }
  ctx.titlePane.setEffort(ctx.agentEffort, llmEffortDisplay(ctx.isLive, ctx.llmEffort));
  const scopeLabel =
    scope === "both" ? "Agent + LLM" : scope === "agent" ? "Agent" : "LLM";
  ctx.conversationStream.addAgent(
    `[推理强度] ${scopeLabel} → ${level}${effortDowngradeNote(ctx, scope, level)}`,
  );
}

/** /effort 回复的后端差异提示:Stepfun 三档上限;realtime 按映射执行(max→xhigh)。 */
function effortDowngradeNote(ctx: AppContext, scope: "both" | "agent" | "llm", level: RvaReasoning): string {
  if (scope === "agent") return "";
  if (ctx.isRealtime) return `(realtime reasoning:${mapToRealtimeEffort(level)})`;
  return level === "xhigh" || level === "max" ? "(LLM 为 Stepfun,最高 high,按 high 执行)" : "";
}

/**
 * /model:查看或切换后台 Agent 的模型(本地拦截,不进理解层与时间线)。
 *   /model                     → 列出可选模型(序号 + provider/id,标出当前)
 *   /model <序号|provider/id>  → 切换并设为默认;只写 id 时唯一匹配也认
 * 仅 Pi 支持(Claude Code 的模型由端点决定)。会话已建即时生效、上下文保留。
 */
async function handleModelCommand(ctx: AppContext, arg: string | undefined): Promise<void> {
  const bridge = ctx.agentBridge;
  if (!bridge.listModels || !bridge.setModel) {
    ctx.conversationStream.addAgent(
      `[模型] ${bridge.agentName} 的模型由端点配置决定(ANTHROPIC_*),RVA 内不切换。/agent pi 后可用 /model。`,
    );
    ctx.render();
    return;
  }
  const { current, available } = await bridge.listModels();
  if (!arg) {
    const lines = available.map((ref, i) => `  ${i + 1}. ${ref}${ref === current ? " ← 当前" : ""}`);
    ctx.conversationStream.addAgent(
      available.length > 0
        ? `[模型] ${bridge.agentName} 可选模型:\n${lines.join("\n")}\n/model <序号|provider/id> 切换`
        : `[模型] 没有可用模型:检查 ~/.rva/pi/models.json 与对应 key(rva doctor)。`,
    );
    ctx.render();
    return;
  }
  const target = resolveModelArg(arg, available);
  if (typeof target !== "string") {
    ctx.conversationStream.addAgent(
      target
        ? `[模型] "${arg}" 匹配多个:${target.join("、")},请写完整 provider/id。`
        : `[模型] 没有 "${arg}"。/model 查看可选列表。`,
    );
    ctx.render();
    return;
  }
  if (target === current) {
    ctx.conversationStream.addAgent(`[模型] 当前已是 ${target}。`);
    ctx.render();
    return;
  }
  await bridge.setModel(target);
  ctx.conversationStream.addAgent(`[模型] 已切换到 ${target}(设为默认,下次启动沿用)。`);
  ctx.render();
}

/**
 * /clear:双清——RVA 记忆(时间线内存 + JSONL,clear 事件经订阅清屏)
 * + Agent 会话(重建 bridge = 全新 SDK session),语义统一「完全重新开始」。
 */
function handleClearCommand(ctx: AppContext): void {
  // 代数 +1:正在摘要中的完成播报晚到时丢弃,防清空后复活写入。
  ctx.clearGeneration++;
  ctx.lastClearAt = Date.now();
  ctx.timeline.clear();
  // Realtime:影子会话一起重置(重连空会话,/clear 双清)。
  realtimeConv(ctx)?.resetSession().catch(() => {});
  // Live:会话一起重置(重连空种子 + usage 归零)+ 护栏重新起算
  //(新会话新计费周期)。
  const lvClear = liveConv(ctx);
  if (lvClear) {
    lvClear.resetSession().catch(() => {});
    ctx.liveSessionStartedAt = Date.now();
    ctx.liveSessionWarned = false;
    noteLiveActivity(ctx);
  }
  // 任务在跑:后台收尾(取消 + 等事件循环退出)再重建 bridge——
  // 事件循环不能挂在将被 dispose 的流上;重建期间新任务会被单任务限制挡住。
  void ctx.taskRunner
    .cancelAndWait()
    .then(() => {
      rebuildAgentBridge(ctx);
      ctx.render();
    })
    .catch(() => {});
  ctx.conversationStream.addAgent("[会话] 已重置(RVA 记忆 + Agent 会话)。");
  ctx.render();
}

/** 斜杠命令处理。返回 true 表示已处理(不进理解层,不发给 agent)。 */
function handleSlashCommand(ctx: AppContext, text: string): boolean {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0];
  if (cmd === "/effort") {
    handleEffortCommand(ctx, parts);
    return true;
  }
  if (cmd === "/agent") {
    const provider = parts[1] as AgentProvider;
    if (provider !== "pi" && provider !== "claude") {
      ctx.conversationStream.addAgent(`[用法] /agent <pi|claude>。当前: ${ctx.userConfig.agentProvider}`);
      return true;
    }
    // catch 兜底:switchAgent 内部 await(saveUserConfig 磁盘满/权限等)抛错时,
    // void 无 catch 会变 unhandledRejection(Node 15+ 默认崩进程)。
    void switchAgent(ctx, provider).catch((err) => {
      const msg = errMsg(err);
      ctx.conversationStream.handleEvent({ type: "error", message: `Agent 切换出错: ${msg}` });
      ctx.render();
    });
    return true;
  }
  if (cmd === "/model") {
    void handleModelCommand(ctx, parts[1]).catch((err) => {
      ctx.conversationStream.addAgent(`[模型] ${errMsg(err)}`);
      ctx.render();
    });
    return true;
  }
  if (cmd === "/voice") {
    void toggleVoice(ctx);
    return true;
  }
  if (cmd === "/clear") {
    handleClearCommand(ctx);
    return true;
  }
  if (cmd === "/help") {
    ctx.conversationStream.addAgent(formatSlashHelp());
    return true;
  }
  if (cmd === "/status") {
    // 只读快照:同斜杠命令通则,本地拦截、不进理解层、不进时间线。
    ctx.conversationStream.addAgent(formatStatus(ctx));
    return true;
  }
  if (cmd === "/quit") {
    quit(ctx);
    return true;
  }
  return false;
}

/** 当前对话层是否 realtime(装配层各分支用;capabilities 判别,非 instanceof)。 */
function realtimeConv(ctx: AppContext): RealtimeConversationBackend | null {
  if (!ctx.conversation || ctx.conversation.capabilities.backendKind !== "realtime") return null;
  return ctx.conversation as RealtimeConversationBackend;
}

/** 当前对话层是否 live(装配层各分支用;capabilities 判别,非 instanceof)。 */
function liveConv(ctx: AppContext): LiveConversationBackend | null {
  if (!ctx.conversation || ctx.conversation.capabilities.backendKind !== "live") return null;
  return ctx.conversation as LiveConversationBackend;
}

// ── Live 装配 ──────────────────────────────

/**
 * Live 播报投影(wireRealtimeTranscript 模式减 responseId 分流):
 * delta 流式上屏(独立 transcript 流式块,与 Agent 事件流互不覆写)、done
 * 段落封口(backend 合成——Live 无 done 事件,间隙封口即收尾点)silent 落账
 * 时间线;Esc 强制封口的 done 带 cancelled → 补「(播报被打断)」事件行
 * (announceInterrupted 的 Live 形态:收尾点即 Esc 时刻,标志不跨轮滞留)。
 * 块生命周期归 ConversationStream 自理:懒创建自带内联标签、
 * message_end 收尾、用户行不打断——装配层无标签标志可失步。
 */
function wireLiveTranscript(ctx: AppContext, lv: LiveConversationBackend): void {
  lv.onAssistantTranscript((chunk) => {
    if (chunk.begin) return; // 开段:块懒创建自理,无需预算
    if (chunk.delta !== undefined) {
      ctx.conversationStream.handleEvent({ type: "text_delta", delta: chunk.delta }, "transcript");
    } else if (chunk.done !== undefined) {
      // 未流式渲染(抑制尾巴等)的 done 由 message_end 懒建块补显,同样带标签。
      ctx.conversationStream.handleEvent({ type: "message_end", fullText: chunk.done }, "transcript");
      ctx.timeline.pushAssistant(chunk.done, { silent: true });
      if (chunk.cancelled) ctx.timeline.pushEvent("(播报被打断)");
    }
    ctx.render();
  });
}

/**
 * Live 委派链路:用户段封口 → pushUser 原话(这就是 Live 下
 * pushUser 的时机);委派组装完成 → 空文本兜底 instructions 告知 / 正常路径
 * 转交事件 + TaskRunner.start,单任务拒绝同样经 instructions 让模型口头说明
 * (对应 wireRealtimeTools 拒绝分支的语义)。delegationId 不用于回填:完成
 * 回填一律会话级(跨重连语义)。
 */
function wireLiveDelegation(ctx: AppContext, lv: LiveConversationBackend): void {
  lv.onUserSegment((text) => {
    ctx.timeline.pushUser(text);
    ctx.render();
    noteLiveActivity(ctx);
  });
  lv.onDelegation(({ taskText, contextText }) => {
    noteLiveActivity(ctx);
    const task = taskText.trim();
    if (!task) {
      // 组装失败兜底:空文本经 instructions 告知模型向用户确认。
      lv.sendInstructions("刚才的委派没有取到任务内容(用户语音转写不完整)。请向用户说明,并确认要执行的任务。");
      return;
    }
    if (!startDelegatedTask(ctx, task, delegatedTaskPrompt(task, process.cwd(), contextText))) {
      lv.sendInstructions("用户提出了新任务,但上一个任务还在运行,新任务未启动。请向用户说明一次只能执行一个任务,可建议先等完成或明确取消。");
    }
  });
}

/**
 * Live 文本轮(Editor):斜杠照旧本地拦截(文本
 * 路径原样)→ pushUser 原话 → thinking 镜像进会话(语音模型知情,上下文
 * 不断)+ 直接转交 TaskRunner(官方 client-delegation 指引:typed value
 * 直接发给 app 侧 backend)。已知妥协:键盘闲聊也当任务跑(agent 能接话,
 * 完成经 commentary 播报),列入冒烟观察项。
 */
function runLiveTextInput(ctx: AppContext, text: string): void {
  const lv = liveConv(ctx);
  if (!lv) return;
  if (interceptSlash(ctx, text)) return;
  ctx.timeline.pushUser(text);
  ctx.render();
  noteLiveActivity(ctx);
  void lv.submitTextInput(text);
  if (!startDelegatedTask(ctx, text, delegatedTaskPrompt(text))) {
    lv.sendInstructions("用户刚通过键盘提交了新任务,但上一个任务还在运行,未启动。请向用户说明。");
  }
}

/** Live 护栏活动事件:用户段封口/播报开始/委派/TaskRunner 事件/文本输入。 */
function noteLiveActivity(ctx: AppContext): void {
  ctx.lastLiveActivityAt = Date.now();
  ctx.liveIdleWarned = false;
}

/**
 * Live 成本护栏检查(三层无自动动作;pollUsage 1.5s 心跳驱动):
 * - 空闲提醒:持续空闲(liveIdleWarnMinutes)→ 对话流 + 一次语音提醒;
 *   恢复活动后重新计(mute 不停计费,故 muted 也计空闲)。
 * - 时长软上限:liveSessionWarnMinutes 到点强提醒一次,不自动关
 *  (自动 close 有意不做;正确动作 = 退出或切 cascading/realtime)。
 */
function checkLiveGuardrails(ctx: AppContext): void {
  const lv = liveConv(ctx);
  if (!lv) return;
  const now = Date.now();
  const { liveIdleWarnMinutes, liveSessionWarnMinutes } = ctx.userConfig;
  if (
    liveIdleWarnMinutes > 0 && !ctx.liveIdleWarned &&
    now - ctx.lastLiveActivityAt > liveIdleWarnMinutes * 60_000
  ) {
    ctx.liveIdleWarned = true;
    ctx.conversationStream.addAgent(
      "[语音] Live 会话空闲中,仍在按时长计费(约 $3/小时)。不用语音时请退出,或切回 cascading/realtime。",
    );
    void speakReply(ctx, "会话空闲中,持续计费中,每小时约三美元。不用时请退出,或按 Esc 后改用键盘。");
    ctx.render();
  }
  if (
    liveSessionWarnMinutes > 0 && !ctx.liveSessionWarned && ctx.liveSessionStartedAt > 0 &&
    now - ctx.liveSessionStartedAt > liveSessionWarnMinutes * 60_000
  ) {
    ctx.liveSessionWarned = true;
    ctx.conversationStream.addAgent(
      `[语音] Live 会话已连续运行超过 ${liveSessionWarnMinutes} 分钟(时长计费)。长时间挂机请退出或切回 cascading/realtime。`,
    );
    void speakReply(ctx, `这个语音会话已经超过 ${liveSessionWarnMinutes} 分钟了,一直在计费。不需要语音时记得退出。`);
    ctx.render();
  }
}

/** Live 会话秒数累计的底栏显示(如 45s / 12m34s)。 */
function formatLiveSeconds(total: number): string {
  const s = Math.max(0, Math.floor(total));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m${s % 60}s` : `${s}s`;
}

/** 创建 Live 对话层 + 注入全部回调(段投影/委派链路/护栏事件源/种子回放)。 */
function createLiveConversation(ctx: AppContext): LiveConversationBackend {
  // 防御自守卫(同 createRealtimeConversation 模式;正常启动流程已在 live
  // 分支报错过)。loadRealtimeApiKey 函数名含 "Realtime" 但语义是「OpenAI
  // key」(复用不拆)。
  const lvApiKey = loadRealtimeApiKey();
  if (!lvApiKey) {
    throw new Error("RVA_OPENAI_API_KEY 未设置(live 后端必需)");
  }
  const lv = new LiveBackend({
    config: {
      liveModel: ctx.config.liveModel,
      liveVoice: ctx.config.liveVoice,
    },
    apiKey: lvApiKey,
    instructions: LIVE_INSTRUCTIONS,
    safetyId: "rva",
    audio: null, // 音频通道由启动流程/toggleVoice 注入(文本模态起步)
    // 种子供给函数:每次建连从权威时间线取当前值——断线自愈/服务端
    // 终结的自动重连携带会话期最新上下文,而非启动时的陈旧快照。
    seedProvider: () => ctx.timeline.view(),
  });
  lv.onInterrupt(() => {
    // Esc 全停的取消边界归 app(官方明确):打断语音不自动取消 backend 工作。
    ctx.taskRunner.abort();
  });
  wireStateAndErrors(ctx, lv, (s) => {
    if (s === "speaking") noteLiveActivity(ctx); // 播报开始 = 活动事件
  });
  lv.onNotice((msg) => {
    ctx.conversationStream.addAgent(`[语音] ${msg}`);
    ctx.render();
  });
  wireLiveTranscript(ctx, lv);
  wireLiveDelegation(ctx, lv);
  // 启动回放:input 种子从权威时间线映射(user→user/assistant→assistant,
  // event/摘要条在时间线内本就记 assistant——与 realtime 影子回放同构)。
  lv.replayHistory(ctx.timeline.view());
  ctx.liveSessionStartedAt = Date.now();
  noteLiveActivity(ctx);
  return lv;
}

/** 斜杠拦截共享段:命中返回 true(调用方据此跳过进会话/理解层)。 */
function interceptSlash(ctx: AppContext, text: string): boolean {
  // 斜杠命令是确定性指令,必须在模型之前拦截——曾因拦截点放错,全部命令
  // 被理解 LLM 当闲聊吞掉并幻觉回复。
  if (!text.trimStart().startsWith("/")) return false;
  const handled = handleSlashCommand(ctx, text);
  if (!handled) {
    ctx.conversationStream.addAgent(`[未知命令] ${text}。输入 /help 查看可用命令`);
  }
  ctx.render();
  return true;
}

/**
 * 启动后台任务并记转交事件行。先 start 后记账:单任务限制拒绝时不写——此前
 * 转交行先于 start 写入,被拒时权威时间线记了一次没发生的转交,
 * 理解层/语音模型之后可能把它当成已执行。转交行仍先于
 * 任何 Agent 事件上屏(TaskRunner.run 异步起跑)。
 */
function startDelegatedTask(ctx: AppContext, label: string, prompt: string): boolean {
  if (!ctx.taskRunner.start(label, prompt)) return false;
  ctx.timeline.pushEvent(`(已将任务转交编码助手:${label})`);
  ctx.render();
  return true;
}

/**
 * 播报 + 吞异常(此前同款样板在 cli.ts 重复 8 处)。
 * 语音场景无人值守:打断/后端降级等失败不得传播到主循环,统一静默。
 * conv 可显式传入(T0 快照):handleTaskComplete 的 done 分支在 summarize
 * 的 await 间隙里 conversation 可能被 /voice 切换,快照保持「完成时刻的
 * 通道」语义(批次 3 验证 2026-09-10 指出);其余调用点与快照间无 await
 * 间隙,默认参数取调用时刻的当前值(求值时点与重构前的默认参数一致)。
 */
async function speakReply(
  ctx: AppContext,
  text: string,
  conv: VoiceConversationBackend | null = ctx.conversation,
): Promise<void> {
  if (!conv) return;
  try {
    await conv.speak(text);
  } catch {
    // 忽略:interrupt 打断等已让 backend 回 listening,无需 fallback。
  }
}

/**
 * Realtime:模型播报转写投影——delta 流式上屏(复用 Agent
 * text_delta 通道,体验对齐),完成时 silent 落账时间线(屏幕已显示,
 * 权威视图不双写)。流式块带发言方标签(begin 重置,首个 delta 前插入——
 * 纯 markdown 流无标签会分不清是谁说的,2026-08-31 实测反馈);无 delta
 * 的完整回复(极短/收尾兜底)直接带标签整行显示。播报被打断时补
 * "(播报被打断)"事件行(已知妥协:服务器给不出精确对齐的截断
 * 转写,完整转写 + 事件行是最接近语义)。
 */
function wireRealtimeTranscript(ctx: AppContext, rt: RealtimeConversationBackend): void {
  // 按 responseId 分流(2026-09-01 实测丢屏定位):服务器可能并发跑两个
  // response(一次提问后两 done 相差 4ms),共用一个流式块会让 message_end
  // 互相覆写——先完成者的全文被后到者覆盖,屏幕只剩最后一条(时间线却两条,
  // 播报了却"看不见")。规则:同一时刻只有一个 response 占用流式块;其他
  // response 的 delta 不交叉上屏,done 到达时整行补显——两条都可见。
  const rendered = new Set<string>();
  let activeStreamId: string | null = null;
  rt.onAssistantTranscript((chunk) => {
    const id = chunk.responseId ?? "";
    if (chunk.begin) {
      rendered.delete(id);
      // 标志滞留兜底:被取消 response 的 done 永远不来的两条路(断线吞事件、
      // cancel 打在创建期只回 error 无 done)——新 response 开始即上一轮已
      // 终结,就地消费,防止"(播报被打断)"错写到这条无关回复头上
      //(主路径之外的两条泄漏)。
      if (ctx.announceInterrupted) {
        ctx.announceInterrupted = false;
        ctx.timeline.pushEvent("(播报被打断)");
      }
      return;
    }
    if (chunk.delta !== undefined) {
      if (activeStreamId === null) activeStreamId = id;
      if (id !== activeStreamId) return; // 影子 response:不交叉渲染,done 时补显
      rendered.add(id);
      // transcript 通道:独立转写流式块(懒创建自带内联标签),与 agent
      // 事件流互不覆写;块收尾归 message_end,装配层无标签状态。
      ctx.conversationStream.handleEvent({ type: "text_delta", delta: chunk.delta }, "transcript");
      return;
    }
    if (chunk.done !== undefined) {
      if (chunk.cancelled && !chunk.done) {
        // 零内容取消(thinking 期按 Esc / barge-in 早于首个 delta):屏幕
        // 无内容可收尾,只就地消费打断标志——归因到被取消的这轮,不再滞留
        // 到下一个无关 response 头上。
        if (ctx.announceInterrupted) {
          ctx.announceInterrupted = false;
          ctx.timeline.pushEvent("(播报被打断)");
        }
        if (id === activeStreamId) activeStreamId = null;
        ctx.render();
        return;
      }
      if (rendered.has(id)) {
        ctx.conversationStream.handleEvent({ type: "message_end", fullText: chunk.done }, "transcript");
      } else {
        // 未流式渲染(极短回复/取消兜底收尾/被分流):带标签整行显示。
        ctx.conversationStream.addAgent(chunk.done);
      }
      ctx.timeline.pushAssistant(chunk.done, { silent: true });
      // cancelled 而无打断标志 = 断线落账:半句同样是「没播完」,补注记
      //(实测断网后只有半句、没有注记;Live 装配层本就按 cancelled 补)。
      if (ctx.announceInterrupted || chunk.cancelled) {
        ctx.announceInterrupted = false;
        ctx.timeline.pushEvent("(播报被打断)");
      }
      if (id === activeStreamId) activeStreamId = null;
      rendered.delete(id); // done 即终结:防 responseId 累积慢泄漏
    }
    ctx.render();
  });
}

/** Realtime:工具路由(模型自主 function calling → TaskRunner;wait_for_user 不回应)。 */
function wireRealtimeTools(ctx: AppContext, rt: RealtimeConversationBackend): void {
  rt.onFunctionCall((call: RealtimeFunctionCall) => {
    let args: Record<string, unknown> = {};
    try {
      args = call.args ? (JSON.parse(call.args) as Record<string, unknown>) : {};
    } catch {
      // 参数不合法:走下面各分支的兜底提示。
    }
    switch (call.name) {
      case "delegate_task": {
        const task = typeof args.task === "string" ? args.task.trim() : "";
        if (!task) {
          rt.sendFunctionResult(call.id, "参数缺失:task 为空。请向用户确认任务内容。");
          rt.requestResponse();
          return;
        }
        // 屏幕"你:"行已显示原话(语音转写/Editor),转交以可见事件行呈现。
        // cwd 钉定与 live 委派同款(同族暴露)。
        const started = startDelegatedTask(ctx, task, delegatedTaskPrompt(task));
        rt.sendFunctionResult(
          call.id,
          started
            ? "任务已启动,正在后台执行。请用一句话向用户确认。"
            : "已有任务在运行,新任务未启动。请向用户说明。",
        );
        rt.requestResponse();
        return;
      }
      case "cancel_task": {
        const cancelled = ctx.taskRunner.abort();
        rt.sendFunctionResult(
          call.id,
          cancelled ? "任务已取消。请向用户确认。" : "当前没有正在运行的任务。请向用户说明。",
        );
        rt.requestResponse();
        return;
      }
      case "query_task_status": {
        const snap = ctx.taskRunner.getSnapshot();
        // 状态权威注入的 realtime 形态:实时快照 + 行为规则(buildStatusInstruction
        // 的 [[CANCEL]] 段是 Stepfun 理解层协议,这里换成工具路由版)。
        rt.sendFunctionResult(
          call.id,
          snap
            ? `后台任务运行中(本轮实时数据,唯一权威):\n${taskStatusLines(snap)}规则:回答运行时长只用上面的值;用户明确要求取消→调 cancel_task;不要默认取消任务。`
            : "当前没有后台任务在运行。",
        );
        rt.requestResponse();
        return;
      }
      case SILENCE_TOOL: {
        // 官方空操作工具:模型判断这轮不是对它说的(背景声/旁人对话),补上 output
        // 让 function_call 成对,但不 requestResponse——本轮到此为止,不出声。
        // 可见事件行:屏幕上那句"你:"没有回应时,用户知道是被判为非对话。
        rt.sendFunctionResult(call.id, "已保持安静。");
        ctx.timeline.pushEvent("(未回应:判断不是对助手说的)");
        ctx.render();
        return;
      }
      default:
        rt.sendFunctionResult(call.id, `未知工具:${call.name}`);
        rt.requestResponse();
    }
  });
}

/**
 * Realtime 语音轮(服务器 VAD 已提交音频 item):转写到达 → 时间线记原话
 * → 斜杠拦截(命中时 item 从会话删除,不发响应)→ 触发模型响应(写入先于响应,顺序天然正确)。
 */
function runRealtimeVoiceInput(ctx: AppContext, text: string): void {
  const rt = realtimeConv(ctx);
  if (!rt) return;
  if (interceptSlash(ctx, text)) {
    rt.dropLastUserItem();
    return;
  }
  ctx.timeline.pushUser(text);
  ctx.render();
  rt.requestResponse();
}

/** Realtime 文本轮(Editor;一步到位):文本 item 进同一会话。 */
function runRealtimeTextInput(ctx: AppContext, text: string): void {
  const rt = realtimeConv(ctx);
  if (!rt) return;
  if (interceptSlash(ctx, text)) return; // 文本 item 未进会话,无需删除
  ctx.timeline.pushUser(text);
  ctx.render();
  void rt.submitTextInput(text);
  rt.requestResponse();
}

// 文本/语音输入统一入口:斜杠命令直接拦截,其余先经理解层(纠错/路由),
// 再决定走 Agent、闲聊回复还是取消后台任务。
async function runVoiceInput(ctx: AppContext, text: string): Promise<void> {
  // 斜杠命令是确定性指令,必须在理解层之前拦截(见 interceptSlash 注释)。ASR 文本可能带前导空白——interceptSlash 内部
  // trimStart 判断。文本与语音两条路径共用 interceptSlash,避免行为分叉。
  if (interceptSlash(ctx, text)) return;
  // 理解 + 时间线写入串行化:ASR 交出转写即回
  // listening,两句话的 understand() 可能并发——各自历史都不含对方(每轮失忆
  // 的并发变体,违反单一时间线约束),pushUser 还按完成顺序写入。播报不进临界区:
  // TTS 可能播数秒,不该挡下一句的理解。
  const previous = ctx.voiceInputChain;
  let release!: () => void;
  ctx.voiceInputChain = new Promise<void>((r) => (release = r));
  let reply: string | null;
  try {
    await previous;
    reply = await understandAndRecord(ctx, text);
  } finally {
    release();
  }
  if (reply !== null) await speakReply(ctx, reply);
}

/**
 * 任务已启动的开始反馈:固定话术立即播(一句话确认不二段)。
 * 语音模式 silent 记账(屏幕已有转交行);文本模式上屏(无 TTS 通道)。
 * 只在 understand() 返回、pushUser 原话之后调用(时间线写入时序)。
 */
function announceTaskStart(ctx: AppContext): string {
  ctx.timeline.pushAssistant(TASK_START_PHRASE, { silent: ctx.conversation !== null });
  ctx.render();
  return TASK_START_PHRASE;
}

/** 理解层路由 + 时间线写入 + 任务起停;返回要播报的回复(null = 不播)。 */
async function understandAndRecord(ctx: AppContext, text: string): Promise<string | null> {
  // Cascading 专用路径:realtime 输入走 runRealtimeVoiceInput/TextInput
  // (两处装配已分支),understanding 为 null 时不会到达——防御早退。
  if (!ctx.understanding) return null;
  // 理解期间 /clear:结果属于已清空的会话,丢弃——否则旧对话写进新会话并落盘。
  const gen = ctx.clearGeneration;
  try {
    const result = await ctx.understanding.understand(text);
    if (gen !== ctx.clearGeneration) return null;
    // 时间线写入时序:understand 返回后才 pushUser 当前句(history 是"之前的历史",
    // 当前句由 chat() 自身传入,先 push 会重复)。
    if (result.mode === "cancel") {
      // 语音取消:无任务时安全空操作(Step-Realtime-CLI coding_task_cancel 同语义)。
      ctx.timeline.pushUser(text);
      const cancelled = ctx.taskRunner.abort();
      const reply = cancelled
        ? "已取消当前任务。"
        : "现在没有正在运行的任务。";
      ctx.timeline.pushAssistant(reply);
      ctx.render();
      return reply;
    }
    if (result.mode === "agent") {
      // 屏幕"你:"行显示原话:用户说了
      // 什么就是什么——改写文挂"你:"前缀会让用户分不清自己真实说过什么。
      // 理解后的任务以可见转交事件行呈现。时间线/模型同样记原话。
      ctx.timeline.pushUser(text);
      if (!startDelegatedTask(ctx, result.text, result.text)) {
        // 单任务限制(Step-Realtime-CLI registerTask 同款):拒绝并提示,不撞 bridge 单 prompt。
        const reply = "上一个任务还在跑。想先停掉它,说“取消任务”或按 Esc。";
        ctx.timeline.pushAssistant(reply);
        ctx.render();
        return reply;
      }
      return announceTaskStart(ctx);
    }
    // 闲聊:pushUser/pushAssistant 经订阅自动渲染(你: 原话 / RVA: 回复),TTS 播报。
    ctx.timeline.pushUser(text);
    ctx.timeline.pushAssistant(result.text);
    ctx.render();
    return result.text;
  } catch (err) {
    if (gen !== ctx.clearGeneration) return null;
    const msg = errMsg(err);
    if (ctx.taskRunner.getSnapshot()) {
      // 理解层出错 + 后台任务在跑:降级直送会撞单任务限制,改为提示
      // (错误本身仍上屏,排障信息不丢)。
      ctx.timeline.pushUser(text);
      const reply =
        "理解层出错,而且后台有任务在跑;等任务完成,或说“取消任务”先停掉。";
      ctx.timeline.pushAssistant(reply);
      ctx.conversationStream.handleEvent({
        type: "error",
        message: `理解层出错: ${msg}`,
      });
      ctx.render();
      return reply;
    }
    // 理解层出错(空闲):降级直送 Agent(不阻塞用户)。
    ctx.timeline.pushUser(text);
    ctx.timeline.pushEvent(`(理解层出错,输入直送编码助手)`, { silent: true });
    ctx.conversationStream.handleEvent({ type: "error", message: `理解层出错，直送 agent: ${msg}` });
    ctx.render();
    if (!ctx.taskRunner.start(text, text)) return null;
    return announceTaskStart(ctx);
  }
}

/**
 * 三后端共通回调:状态 → 底栏,错误 → 对话流。onStateChange 是单播覆盖,
 * 后端特有的状态钩子(如 Live 的活动计时)必须经 onState 在同一次注册里并入。
 */
function wireStateAndErrors(
  ctx: AppContext,
  conv: VoiceConversationBackend,
  onState?: (s: ConversationState) => void,
): void {
  conv.onStateChange((s) => {
    onState?.(s);
    ctx.footerPane.setState(s);
    ctx.render();
  });
  conv.onError((msg) => {
    ctx.conversationStream.handleEvent({ type: "error", message: `语音错误: ${msg}` });
    ctx.render();
  });
}

/** 创建 Cascading 对话层实例 + 注入回调(不 start)。启动时和 /voice on 复用。 */
function createCascadingConversation(ctx: AppContext): VoiceConversationBackend {
  // 调用点(启动流程 /voice on)保证 audio/vad 已就绪;此处显式收窄并快速
  // 失败,替代原先散在 3 处的 audio!/vad! 断言(守卫与使用点距离
  // 远,重排 main 时容易失效)。
  const audioReady = ctx.audio;
  const vadReady = ctx.vad;
  if (!audioReady || !vadReady) {
    throw new Error("audio/VAD 未初始化(createCascadingConversation 前置条件不满足)");
  }
  const conv = new CascadingBackend({
    config: ctx.config,
    audio: audioReady,
    vad: vadReady,
    // 实际采音率:ASR 降采样判据 + preBargeIn 窗口字节,sox 24k
    // 不再被按 48k 错误重采样。
    captureRate: captureRateFor(audioReady),
  });
  conv.onUserText((text) => {
    void runVoiceInput(ctx, text);
  });
  conv.onInterrupt((kind) => {
    // Esc 全停经 TaskRunner 取消(bridge.abort + 任务槽收尾 + interrupted
    // 跳过播报);barge-in 只停播报,后台任务继续。
    if (kind === "stop") ctx.taskRunner.abort();
  });
  wireStateAndErrors(ctx, conv);
  return conv;
}

/** 创建 Realtime 对话层 + 注入全部回调(工具路由/转写投影/通知/影子回放)。 */
function createRealtimeConversation(ctx: AppContext): RealtimeConversationBackend {
  // 此处自守卫替代 loadRealtimeApiKey()! 断言(此前依赖数百行外
  // 启动期的同一检查,两处经同一函数各调一次,无类型层关联)。正常启动流程
  // 已在 realtime 分支报错过,到这里为防御性快速失败。
  const rtApiKey = loadRealtimeApiKey();
  if (!rtApiKey) {
    throw new Error("RVA_OPENAI_API_KEY 未设置(realtime 后端必需)");
  }
  const rt = new RealtimeBackend({
    config: {
      realtimeModel: ctx.config.realtimeModel,
      realtimeVoice: ctx.config.realtimeVoice,
      realtimeVad: ctx.config.realtimeVad,
      realtimeReasoningEffort: ctx.config.realtimeReasoningEffort,
    },
    apiKey: rtApiKey,
    instructions: REALTIME_INSTRUCTIONS,
    tools: REALTIME_TOOLS,
    safetyId: "rva",
    audio: null, // 音频通道由启动流程/toggleVoice 注入(文本模态起步)
  });
  rt.onUserText((text) => {
    runRealtimeVoiceInput(ctx, text);
  });
  rt.onInterrupt((kind) => {
    // barge-in 只停播报不取消任务(与 cascading/live 一致)。
    if (kind === "stop") ctx.taskRunner.abort();
    // 打断的是在途/播报中的 response → 转写收尾时补"(播报被打断)"事件行。
    // 已生成完、只剩本地播放尾巴:转写早已落账,立即补(否则标志挂到下一条回复)。
    if (rt.state === "speaking" || rt.state === "thinking") {
      if (rt.generating) ctx.announceInterrupted = true;
      else ctx.timeline.pushEvent("(播报被打断)");
    }
  });
  wireStateAndErrors(ctx, rt);
  rt.onNotice((msg) => {
    ctx.conversationStream.addAgent(`[语音] ${msg}`);
    // 逼近 128k:用(已压缩的)权威时间线重建影子会话。
    if (msg === NOTICE_CONTEXT_LIMIT) rt.replayHistory(ctx.timeline.view());
    ctx.render();
  });
  wireRealtimeTranscript(ctx, rt);
  wireRealtimeTools(ctx, rt);
  // 重启回放:影子会话从权威时间线重建,摘要条照放。
  rt.replayHistory(ctx.timeline.view());
  return rt;
}

function persistModePreference(ctx: AppContext, mode: RvaMode): void {
  ctx.userConfig = { ...ctx.userConfig, mode };
  ctx.persistedConfig = { ...ctx.persistedConfig, mode };
  void saveUserConfig(ctx.persistedConfig).catch(() => {
    // 持久化失败不阻塞切换(下次启动回落旧值,可接受)。
  });
}

/**
 * /voice 开关:运行时切换文本↔语音,不再要求语音模式启动。
 * Realtime 形态:会话常驻(WS 不断,上下文连续),只切音频通道——off 后
 * 文本输入照常进会话,响应自动切文字模态。
 * Cascading 形态:off 保留 vad/audio 资源、销毁 conversation;on 重建复用。
 * 显式切换 = 用户偏好变化,持久化 mode;Editor 不受影响,两种模式都能打字。
 */
/** 常驻会话后端(realtime/live)的音频通道注入面。 */
interface AudioAttachable {
  setAudioDriver(driver: AudioDriver | null, captureRate: number): void;
}

/** 启动期语音模式:为常驻会话注入音频通道;失败以文本模式运行(/voice 可重试)。 */
async function attachStartupAudio(ctx: AppContext, backend: AudioAttachable): Promise<void> {
  try {
    ctx.audio = await selectAudioDriver(ctx.userConfig.aec);
    backend.setAudioDriver(ctx.audio, captureRateFor(ctx.audio));
    ctx.voiceActive = true;
    if (!ctx.userConfig.aec) noteNoAecWarning(ctx.conversationStream);
  } catch (err) {
    console.error(`音频初始化失败,以文本模式运行(输入 /voice 重试): ${errMsg(err)}`);
  }
}

/** /voice on 时按需初始化音频驱动(realtime/live 共用);失败上屏并返回 null。 */
async function ensureAudio(ctx: AppContext): Promise<AudioDriver | null> {
  if (ctx.audio) return ctx.audio;
  ctx.conversationStream.addAgent("[语音] 正在初始化音频…");
  ctx.render();
  try {
    ctx.audio = await selectAudioDriver(ctx.userConfig.aec);
    if (!ctx.userConfig.aec) noteNoAecWarning(ctx.conversationStream);
    return ctx.audio;
  } catch (err) {
    ctx.conversationStream.handleEvent({ type: "error", message: `语音初始化失败: ${errMsg(err)}` });
    ctx.render();
    return null;
  }
}

/** 语音通道开关的状态联动:voiceActive + 底栏/标题栏模式(关闭时底栏状态归 idle)。 */
function setVoiceUi(ctx: AppContext, active: boolean): void {
  ctx.voiceActive = active;
  ctx.footerPane.setMode(active ? "voice" : "text");
  if (!active) ctx.footerPane.setState("idle");
  ctx.titlePane.setMode(active ? "voice" : "text");
}

async function toggleVoice(ctx: AppContext): Promise<void> {
  if (ctx.voiceSwitching) return;
  ctx.voiceSwitching = true;
  try {
    const rt = realtimeConv(ctx);
    if (rt) {
      if (ctx.voiceActive) {
        rt.setAudioDriver(null, 0);
        setVoiceUi(ctx, false);
        ctx.conversationStream.addAgent("[语音] 已关闭(会话保持,文字回复)。输入 /voice 重新开启。");
        persistModePreference(ctx, "text");
        ctx.render();
        return;
      }
      const audio = await ensureAudio(ctx);
      if (!audio) return;
      rt.setAudioDriver(audio, captureRateFor(audio));
      // 会话可能从未建立(首连失败一直残留到现在的僵尸态):/voice on 兼任
      // 恢复入口——start() 幂等(已运行时 no-op),失败只报错不静默。
      void rt.start().catch((err) => {
        const msg = errMsg(err);
        ctx.conversationStream.handleEvent({ type: "error", message: `会话连接失败: ${msg}` });
        ctx.render();
      });
      setVoiceUi(ctx, true);
      ctx.conversationStream.addAgent("[语音] 已开启。");
      persistModePreference(ctx, "voice");
      ctx.render();
      return;
    }
    const lv = liveConv(ctx);
    if (lv) {
      // Live 形态:会话常驻(WS 不断),off = 服务端 mute + 本地停采
      // 停播(下游仅投影 transcript);on = unmute + 重建采音管道。
      if (ctx.voiceActive) {
        lv.setAudioMuted(true);
        setVoiceUi(ctx, false);
        ctx.conversationStream.addAgent("[语音] 已关闭(会话保持,文字照常;注意 mute 期间仍按时长计费)。输入 /voice 重新开启。");
        persistModePreference(ctx, "text");
        ctx.render();
        return;
      }
      const audio = await ensureAudio(ctx);
      if (!audio) return;
      lv.setAudioDriver(audio, captureRateFor(audio));
      lv.setAudioMuted(false);
      // 会话可能从未建立(首连失败残留的僵尸态):/voice on 兼任恢复入口
      // (start() 幂等,失败只报错不静默)。
      void lv.start().catch((err) => {
        const msg = errMsg(err);
        ctx.conversationStream.handleEvent({ type: "error", message: `会话连接失败: ${msg}` });
        setVoiceUi(ctx, false);
        ctx.render();
      });
      setVoiceUi(ctx, true);
      ctx.conversationStream.addAgent("[语音] 已开启。");
      persistModePreference(ctx, "voice");
      ctx.render();
      return;
    }
    if (ctx.conversation) {
      // off:关掉语音 = 文本模式,底栏/标题栏如实跟随,没有独立"已关闭"态。
      await ctx.conversation.close({ disposeResources: false });
      ctx.conversation = null;
      setVoiceUi(ctx, false);
      ctx.conversationStream.addAgent("[语音] 已关闭,切换到文本模式。输入 /voice 重新开启。");
      persistModePreference(ctx, "text");
      ctx.render();
      return;
    }
    if (!ctx.audio || !ctx.vad) {
      // 文本模式启动后首次开启:现场初始化音频 + VAD。
      ctx.conversationStream.addAgent("[语音] 正在初始化音频与 VAD…");
      ctx.render();
      try {
        // 串行:先定驱动(可能降级 sox 24k)再按实际采音率建 VAD。
        const audioDriver = await selectAudioDriver(ctx.userConfig.aec);
        const vadResult = await createVad(ctx.config.vadType, ctx.config.vadOptions, {
          sampleRate: captureRateFor(audioDriver),
        });
        ctx.audio = audioDriver;
        ctx.vad = vadResult.vad;
        if (vadResult.fellBack) noteVadFallback(ctx.conversationStream);
      } catch (err) {
        const msg = errMsg(err);
        ctx.conversationStream.handleEvent({ type: "error", message: `语音初始化失败: ${msg}` });
        ctx.render();
        return;
      }
    }
    // on:重建 conversation(复用 vad/audio),fire-and-forget start。
    ctx.conversation = createCascadingConversation(ctx);
    setVoiceUi(ctx, true);
    ctx.conversationStream.addAgent("[语音] 已开启。");
    persistModePreference(ctx, "voice");
    ctx.render();
    void ctx.conversation.start().catch((err) => {
      const msg = errMsg(err);
      ctx.conversationStream.handleEvent({ type: "error", message: `语音启动失败: ${msg}` });
      ctx.render();
    });
  } finally {
    ctx.voiceSwitching = false;
  }
}

/** 对话层用量:纯本地数据(模型名=配置、窗口=常量、rt 累计=内存计数器),
 * 不依赖任何 I/O——首帧与每拍轮询都可直接取,不等 realtime WS 或轮询。 */
function conversationUsage(ctx: AppContext): FooterLayerUsage {
  const lv = liveConv(ctx);
  if (lv) {
    // Live:秒数累计 + 上下文占用比快照;无 token 明细、无档位字段
    //(字段序:标签 模型 · 档位(无)· 用量;128k 窗口同 realtime)。
    const u = lv.getUsage();
    return {
      model: ctx.config.liveModel,
      percent: u.usageRatio > 0 ? u.usageRatio * 100 : null,
      contextWindow: REALTIME_CONTEXT_WINDOW,
      detail: formatLiveSeconds(u.seconds),
    };
  }
  const rt = realtimeConv(ctx);
  if (rt) {
    // realtime 会话:累计 token(in/out 合并 audio+text)+ 上下文占用百分比
    // (128k 分母,成本可观测)。
    const u = rt.getUsageTokens();
    return {
      model: ctx.config.realtimeModel,
      percent: u.contextTokens > 0 ? (u.contextTokens / REALTIME_CONTEXT_WINDOW) * 100 : null,
      contextWindow: REALTIME_CONTEXT_WINDOW,
      detail: `rt ↑${formatTokens(u.inputAudio + u.inputText)} ↓${formatTokens(u.outputAudio + u.outputText)}`,
    };
  }
  // cascading:Stepfun 理解层(按轮调用,无会话窗口可显示)。
  return { model: ctx.config.llmModel, percent: null, contextWindow: null, note: "按轮调用,无会话窗口" };
}

/**
 * 单次 Agent 用量查询上限。轮询链自调度,一次 getUsage 永不 resolve(Claude
 * 子进程 IPC 卡住)会让底栏、任务秒数和 Live 成本护栏一起冻结;超时按「本拍查询失败」处理,沿用上次真实值。
 */
const USAGE_QUERY_TIMEOUT_MS = 3000;

async function pollUsage(ctx: AppContext): Promise<void> {
  if (ctx.usageStopped) return;
  // Agent 层用量两种形态都查并完整显示(窗口/百分比;realtime 此前只取
  // 模型名,窗口弃置 → 用户把对话层的 %/128k 误读成 Agent 窗口,2026-09-01
  // 三行底栏改造的起因)。
  try {
    let timer: NodeJS.Timeout | undefined;
    const u = await Promise.race([
      ctx.agentBridge.getUsage?.(),
      new Promise<undefined>((r) => {
        timer = setTimeout(() => r(undefined), USAGE_QUERY_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (u !== undefined) ctx.lastAgentUsage = u;
  } catch {
    // 忽略:查询失败不应影响主循环(沿用上次真实值)。
  }
  // 退出已开始(cleanup 已置 usageStopped):在飞的本拍不再渲染——子进程被
  // dispose 杀掉后 IPC 失败返回 undefined,会把 Agent 层真实用量覆盖成 —/—
  // 占位,退出不清屏时定格帧失真(2026-09-10 用户退出实测)。
  if (ctx.usageStopped) return;
  ctx.footerPane.setUsage({
    conversation: conversationUsage(ctx),
    agent: {
      model: ctx.lastAgentUsage?.model ?? "",
      percent: ctx.lastAgentUsage?.percent ?? null,
      contextWindow: ctx.lastAgentUsage?.contextWindow || null,
    },
  });
  // 任务指示的运行秒数随同一轮询刷新(1.5s 粒度够用,不单开定时器)。
  updateTaskBadge(ctx);
  // Live 成本护栏:同拍检查空闲/时长软上限(1.5s 粒度)。
  checkLiveGuardrails(ctx);
  ctx.render();
  if (!ctx.usageStopped) {
    ctx.usageTimer = setTimeout(() => void pollUsage(ctx), 1500);
    ctx.usageTimer.unref();
  }
}

/**
 * 整体清理上限:各步本身有超时(任务取消 ~2.5s、Live 排水 5s),这里兜底
 * 防某步意外挂起——重入改为共用 promise 后,连按 Ctrl+C 不再能"强退"。
 */
const CLEANUP_TIMEOUT_MS = 10_000;

/** 清理后退出(/quit、Ctrl+C×2、Ctrl+D、信号共用)。 */
function quit(ctx: AppContext): void {
  void cleanup(ctx).finally(() => process.exit(0));
}

function cleanup(ctx: AppContext): Promise<void> {
  ctx.cleanupPromise ??= Promise.race([
    runCleanup(ctx),
    new Promise<void>((resolve) => {
      setTimeout(() => {
        try {
          ctx.tuiHandle?.stop(); // 超时也要还原终端(raw 模式/Kitty 协议)再退出
        } catch {
          // 终端已断开:照样放行退出。
        }
        resolve();
      }, CLEANUP_TIMEOUT_MS).unref();
    }),
  ]);
  return ctx.cleanupPromise;
}

async function runCleanup(ctx: AppContext): Promise<void> {
  ctx.usageStopped = true;
  clearTimeout(ctx.usageTimer);
  // 先取消后台任务(带超时兜底),再销毁 bridge。
  try {
    await ctx.taskRunner.cancelAndWait();
  } catch {
    // 忽略。
  }
  try {
    await ctx.conversation?.close();
  } catch {
    // 忽略。
  }
  // /voice off 后 conversation 已 null 但 audio/vad 仍在(复用设计),
  // 显式销毁防 Chrome/VAD 悬空泄漏(文本→语音→关→退出是常规路径)。
  // conversation 存在时其 close 已连带销毁,这里重复调用需幂等安全。
  try {
    await ctx.audio?.dispose();
    await ctx.vad?.dispose();
  } catch {
    // 忽略:退出清理尽力而为。
  }
  ctx.agentBridge.dispose();
  ctx.understanding?.dispose?.();
  // 持久化:仅 agentProvider 跟随 --agent 写回;mode/aec/vad 是一次性 flag,用原始配置保留。
  await saveUserConfig({
    ...ctx.persistedConfig,
    agentProvider: ctx.userConfig.agentProvider,
  }).catch(() => {});
  // TUI 停止必须最后、紧邻 process.exit:stop 恢复 cooked 模式(tty 回显开),
  // 若 stop 与退出之间还有 await,迟到的按键/Kitty release 事件会被 tty 回显
  // 残留进 shell(2026-09-01 实测退出后出现 `00;5:3u`)。
  ctx.tuiHandle?.stop();
}

/** 用户配置(含 flag 覆盖)→ 运行时完整配置(合并 apiKey、环境变量 VAD 参数等)。 */
function loadRuntimeConfig(userConfig: RvaUserConfig): Promise<RvaConfig> {
  return loadConfig({
    vadType: userConfig.vad,
    vadOptions: readVadOptions(),
    reasoningEffort: userConfig.llmReasoning,
    llmModel: userConfig.llmModel,
    ttsVoice: userConfig.voice,
    realtimeModel: userConfig.realtimeModel,
    realtimeVoice: userConfig.realtimeVoice,
    realtimeVad: userConfig.realtimeVad,
    realtimeReasoningEffort: mapToRealtimeEffort(userConfig.llmReasoning),
    liveModel: userConfig.liveModel,
    liveVoice: userConfig.liveVoice,
    liveIdleWarnMinutes: userConfig.liveIdleWarnMinutes,
    liveSessionWarnMinutes: userConfig.liveSessionWarnMinutes,
  });
}

/**
 * 启动期创建对话层(main 第 6 段):cascading 语音模式先建音频 + VAD 再建会话;
 * realtime/live 会话总是创建(文本模态起步),语音模式再注入音频通道。
 * 失败只记日志,以文本模式继续(/voice 可重试)。
 */
async function createInitialConversation(ctx: AppContext): Promise<void> {
  // 初始 audio/vad(voice + cascading 启动形态;realtime/live 与 /voice 懒初始化
  // 路径在各自启动分支与 toggleVoice)。
  if (ctx.userConfig.mode === "voice" && !ctx.isRealtime && !ctx.isLive) {
    try {
      // 先选音频驱动再建 VAD(串行):VAD 需要真实采音率(energy 的 ms 计时、
      // silero 声明给 avr-vad 的重采样率),而驱动存在降级(AEC 不可用 → sox
      // 24k),并行拿不到确定 rate。驱动探测只是 which/chrome 检查
      // (毫秒级),串行代价远小于 silero 模型加载本身。
      const audioDriver = await selectAudioDriver(ctx.userConfig.aec);
      const vadResult = await createVad(ctx.config.vadType, ctx.config.vadOptions, {
        sampleRate: captureRateFor(audioDriver),
      });
      ctx.audio = audioDriver;
      ctx.vad = vadResult.vad;
      if (vadResult.fellBack) noteVadFallback(ctx.conversationStream);
    } catch (err) {
      const msg = errMsg(err);
      console.error(`音频/VAD 初始化失败,语音不可用(可文本输入): ${msg}`);
    }
  }

  if (ctx.isLive) {
    // Live:会话总是创建(文本模态起步);语音模式注入音频通道(同 realtime
    // 形态;时长计费,护栏见 checkLiveGuardrails)。
    const lv = createLiveConversation(ctx);
    ctx.conversation = lv;
    if (ctx.userConfig.mode === "voice") await attachStartupAudio(ctx, lv);
  } else if (ctx.isRealtime) {
    // Realtime:会话总是创建(文本模态起步);语音模式注入音频通道。
    const rt = createRealtimeConversation(ctx);
    ctx.conversation = rt;
    if (ctx.userConfig.mode === "voice") await attachStartupAudio(ctx, rt);
  } else if (ctx.audio && ctx.vad) {
    // 启动时创建初始 conversation(如有 audio/vad)。
    try {
      ctx.conversation = createCascadingConversation(ctx);
      ctx.voiceActive = true;
    } catch (err) {
      const msg = errMsg(err);
      console.error(`对话层创建失败: ${msg}`);
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);

  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }
  // 与标题栏同源(package.json 单一来源,readVersion 运行时读)——升版本只改
  // package.json 一处。放在 initTheme/配置加载之前:纯打印,零副作用。
  if (args.version) {
    console.log(`rva ${readVersion()}`);
    return;
  }

  // 初始化 pi 主题(ConversationStream 的 markdown 渲染依赖 getMarkdownTheme → initTheme)。
  initTheme();

  // 1. 加载配置(首次启动自动初始化 ~/.rva/config.json);~/.rva/keys.env 并入
  // process.env,之后各层照常读环境变量,Claude 子进程也随之继承。
  let userConfig: RvaUserConfig = await ensureUserConfig();
  await loadKeysFile();

  // 子命令 setup:跑配置向导,保存后退出(不进主界面)。
  if (args.subcommand === "setup") {
    await runSetupCommand(userConfig);
    return;
  }
  if (args.subcommand === "doctor") {
    process.exitCode = await runDoctor(userConfig);
    return;
  }

  // 会话线单实例锁:同一 cwd 第二个实例拒绝启动——两个实例共用一个
  // JSONL 会互相冲掉/清空对方的记忆(session-lock.ts)。放在任何副作用(Chrome、
  // Agent 子进程、WS)之前;exit 事件同步释放,覆盖 quit/信号/异常兜底的所有
  // process.exit 路径,SIGKILL 残留由下次启动按 pid 存活判定接管。
  const lock = acquireSessionLock(sessionPathForCwd(process.cwd()));
  if (!lock.ok) {
    const who = Number.isNaN(lock.pid) ? "另一个正在启动的实例" : `pid ${lock.pid}`;
    console.error(
      `当前目录已有 RVA 实例在运行(${who}):同一目录共用一条会话记忆,不能同时开两个。\n` +
        `如确认没有在运行,删除 ${lock.lockPath} 后重试。`,
    );
    process.exit(1);
  }
  process.on("exit", lock.release);

  // 命令行 flag 覆盖(一次性,不持久化)。保留一份「应持久化」的配置快照:
  // 启动时的原始值 + 运行时用户显式变更(/agent 切换、/voice 开关会更新它);
  // --text/--no-aec/--vad 的 flag 覆盖不写回(--text 承诺本次有效)。
  const persistedConfig = userConfig;
  userConfig = {
    ...userConfig,
    mode: args.text ? "text" : userConfig.mode,
    aec: args.aec ? userConfig.aec : false,
    ...(args.vadExplicit ? { vad: args.vad } : {}),
    ...(args.agent ? { agentProvider: args.agent } : {}),
  };

  // 2. 加载完整配置(合并 apiKey、端点等)。
  let config: RvaConfig;
  try {
    config = await loadRuntimeConfig(userConfig);
  } catch (err) {
    const msg = errMsg(err);
    console.error(`配置加载失败: ${msg}`);
    process.exit(1);
  }

  // Realtime/Live 后端:key 严格只认 RVA_OPENAI_API_KEY(Live
  // 同一 OpenAI key),缺失直接报错退出,不静默降级。
  const isRealtime = userConfig.voiceBackend === "realtime";
  const isLive = userConfig.voiceBackend === "live";
  if ((isRealtime || isLive) && !loadRealtimeApiKey()) {
    console.error(
      `voiceBackend=${userConfig.voiceBackend} 需要环境变量 RVA_OPENAI_API_KEY(严格匹配此名,不回落 OPENAI_API_KEY)。\n` +
        "运行 rva setup → API Key 填写 OpenAI key(写入 ~/.rva/keys.env),或在 setup 里切回 cascading 线路。",
    );
    process.exit(1);
  }

  // 3. 创建执行层(Agent bridge)。reasoning 传给 Agent(Pi→thinkingLevel,Claude→effort)。
  // 每次 RVA 启动 = 全新 Agent 会话(Pi 总是 create;Claude 新实例天然新会话)。
  let agentBridge: AgentBridge = makeAgentBridge(userConfig.agentProvider, {
    cwd: process.cwd(),
    reasoning: userConfig.reasoning,
  });
  // 预热:Pi 侧预建 session,让底栏 getUsage 尽早返回数据(启动即显示 contextWindow +
  // 模型名;percent 仍要等首次 LLM 响应)。后台跑、失败不致命(首次 prompt 会重试);Claude 无此方法。
  void agentBridge.warmup?.().catch(() => {});

  // 4. 创建渲染层组件(先创建,后按模式组装挂载)。
  const titlePane = new TitlePane({ config: userConfig });
  const conversationStream = new ConversationStream(
    userConfig.userLabel,
    resolveAgentLabel(userConfig),
  );
  const footerPane = new FooterPane({
    cwd: process.cwd(),
    mode: userConfig.mode,
    agent: userConfig.agentProvider,
  });
  footerPane.setEffort(userConfig.reasoning);
  // 对话层档位:统一显示 RVA 词汇(llm 档)——控制面(/effort、setup"LLM 推理
  // 强度")都用这套词汇;realtime 的 minimal/low/… 映射是出站细节,显示映射值
  // 会让用户找不到改它的入口(2026-09-01 实测反馈)。live 无档位概念
  //(session.start 无 reasoning 配置位),对话行不显档位字段。
  if (!isLive) footerPane.setConversationEffort(userConfig.llmReasoning);
  // 标题栏 LLM 档位同规则:live 显示 —(档位对该后端不生效),与底栏一致。
  titlePane.setEffort(userConfig.reasoning, llmEffortDisplay(isLive, userConfig.llmReasoning));

  // 5. AppContext:装配层共享状态(原 main() 闭包组捕获量的显式形态,见接口
  //    注释)。taskRunner/timeline/understanding 的构造回调需引用 ctx 自身,
  //    先占位 null!、下方按原装配顺序创建后立即回填。
  const ctx: AppContext = {
    userConfig,
    persistedConfig,
    config,
    isRealtime,
    isLive,
    agentBridge,
    titlePane,
    conversationStream,
    footerPane,
    // tuiHandle 在下方按模式赋值;render 运行期读取,启动前为 null,安全。
    tuiHandle: null,
    render: () => ctx.tuiHandle?.requestRender(),
    agentEffort: userConfig.reasoning,
    llmEffort: userConfig.llmReasoning,
    taskRunner: null!,
    conversation: null,
    voiceActive: false,
    audio: null,
    vad: null,
    timeline: null!,
    understanding: null!,
    cleanupPromise: null,
    usageStopped: false,
    usageTimer: undefined,
    lastAgentUsage: null,
    clearGeneration: 0,
    lastClearAt: 0,
    agentSwitching: false,
    voiceSwitching: false,
    announceInterrupted: false,
    voiceInputChain: Promise.resolve(),
    liveSessionStartedAt: 0,
    liveSessionWarned: false,
    liveIdleWarned: false,
    lastLiveActivityAt: 0,
  };

  // ── 后台任务(委派不阻塞对话) ──────────────────────────────
  // runAgent 事件循环迁入 TaskRunner;语音全程在线(闲聊/进度问答/取消),
  // 任务完成经 handleTaskComplete 播报 + 时间线记账。
  ctx.taskRunner = new TaskRunner({
    bridge: () => ctx.agentBridge,
    onEvent: (ev) => {
      ctx.conversationStream.handleEvent(ev);
      ctx.render();
      // Live 护栏活动事件:Agent 事件 = 会话有进展,空闲计时重置。
      if (liveConv(ctx)) noteLiveActivity(ctx);
    },
    onStateChange: () => {
      // 文本模式底栏跟任务跑动(语音模式由对话层状态机 + 任务指示呈现)。
      if (!ctx.conversation) {
        ctx.footerPane.setState(ctx.taskRunner.getSnapshot() ? "thinking" : "idle");
      }
      updateTaskBadge(ctx);
      ctx.render();
    },
    onComplete: (result) => {
      void handleTaskComplete(ctx, result);
    },
    // 取消也是事实,进时间线(理解层/模型必须知道转交的任务没有下文)。
    // silent:屏幕上 Agent 块已有「── 已打断 ──」,不重复上屏。
    // /clear 先清时间线、后台再收尾任务:/clear 之前启动的任务的取消不得写进新时间线。
    onInterrupted: (snap) => {
      if (snap.startedAt < ctx.lastClearAt) return;
      ctx.timeline.pushEvent(`(后台任务已取消,没有结果:${snap.label})`, { silent: true });
    },
  });

  // 6. 创建对话层(语音模式)。
  // conversation 类型 = 接口(两种后端实现同一契约,装配层按
  // capabilities.backendKind 分支,不依赖具体类)。
  // 输入理解层:Cascading 后端专用(文本和语音输入都走它,挡 ASR 错误 +
  // 闲聊拦截)。Realtime 后端下不创建——理解路由由模型自主 function calling
  // 承担(Stepfun 理解链仅剩 Cascading 在用)。
  // history 注入统一时间线:理解层"记得整个通话"(单一会话状态)。
  // 会话管理:JSONL 落盘 + 启动续聊 + 摘要压缩(Summarizer = step-3.7-flash)。
  // 会话线按 cwd 划分(每项目一条独立会话);旧全局文件一次性迁移到当前 cwd 线。
  const sessionPath = sessionPathForCwd(process.cwd());
  if (!existsSync(sessionPath) && existsSync(RVA_SESSION_PATH_LEGACY)) {
    try {
      renameSync(RVA_SESSION_PATH_LEGACY, sessionPath);
    } catch {
      // 迁移失败(权限/并发):按新会话线开始,旧文件留在原地。
    }
  }
  ctx.timeline = new SessionTimeline({
    path: sessionPath,
    summarize: async (old) => {
      const text = old
        .map((m) => `${m.role === "user" ? "用户" : "RVA"}: ${m.content}`)
        .join("\n");
      return chat(text, ctx.config.apiKey, {
        model: ctx.config.llmModel,
        purpose: "compact",
        systemPrompt: COMPACT_PROMPT,
      });
    },
  });
  ctx.understanding = isRealtime || isLive
    ? null
    : new StepfunUnderstanding({
        apiKey: ctx.config.apiKey,
        model: ctx.config.llmModel,
        reasoningEffort: ctx.config.reasoningEffort,
        history: () => ctx.timeline.view(),
        // 状态权威注入:任务运行中每次理解调用带上实时状态块(防模型报
        // 过期进度、引导 [[CANCEL]] 取消路由),空闲时返回 null 零开销。
        statusContext: () => {
          const snap = ctx.taskRunner.getSnapshot();
          return snap ? buildStatusInstruction(snap) : null;
        },
      });
  // 时间线是唯一事实源,屏幕是其投影——对话类内容(用户输入/闲聊回复/
  // 转交事件)经订阅自动渲染,装配层不再双写。Agent 事件流与斜杠命令回复
  // 不进时间线,仍直接走 handleEvent/addAgent。
  conversationStream.bindTimeline(ctx.timeline);
  // 续接提示:重启后模型带着上次记忆(屏幕是空的),显式告知用户避免困惑。
  if (ctx.timeline.size > 0) {
    conversationStream.addAgent(
      `[会话] 已续接上次对话(${ctx.timeline.size} 条记录)。输入 /clear 重新开始`,
    );
  }

  await createInitialConversation(ctx);
  footerPane.setMode(ctx.voiceActive ? "voice" : "text");
  titlePane.setMode(ctx.voiceActive ? "voice" : "text");

  // 7. 启动 + 清理。tuiHandle 在 AppContext 占位,这里按模式赋值。
  // token 用量轮询:每 1.5s 查一次 agentBridge.getUsage() 刷新底栏。
  // 频率低(1.5s)避免给 SDK 子进程加压;Pi 是同步查,Claude 是异步 IPC 往返。
  // 用自调度 setTimeout 递归而非 setInterval:后者不等上一轮就触发,Claude 侧
  // getUsage 慢于 1.5s 时会并发命中同一 Query 的 getContextUsage();递归保证
  // 上一轮 resolve 后才排下一次。
  // 首帧即显示底栏(此前首次 setUsage 固定在启动后 1.5s,全部行无谓空白一拍):
  // 对话层本地数据同步就位;Agent 层 Claude 形态要等子进程 IPC(warmup spawn
  // 后约 1-3s),先以 —/— 占位,由下方立即起拍的轮询在 getUsage resolve 后补齐。
  footerPane.setUsage({
    conversation: conversationUsage(ctx),
    agent: { model: "", percent: null, contextWindow: null },
  });
  // 立即首拍,不等 1.5s;后续每拍自调度 1.5s(unref 语义不变,不阻塞退出)。
  void pollUsage(ctx);

  // Pi TUI 的 raw mode 关闭了 ISIG,Ctrl+C 不产生 SIGINT;
  // 需用 addInputListener 拦截 ctrl+c,否则 cleanup 不执行 → headless Chrome 泄漏。
  // SIGTERM(IDE 停止按钮等)/ SIGHUP(关终端)仍由内核产生,正常注册即可。
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => quit(ctx));
  // 进程级异常兜底:Node 默认打印后直接退出,raw 模式
  // 由 libuv 复原,但 Kitty 键盘协议、隐藏光标、bracketed paste 不会——终端
  // 残留在怪状态,headless Chrome 也成孤儿(下次启动才被 cleanupStale 清)。
  // 先还原终端再打印(否则堆栈混进 TUI 画面),再走正常清理,退出码 1。
  // 终端断开(关窗口、pty 被杀)后写 stdout/stderr 报 EIO/EPIPE,以流 'error' 事件
  // 异步抛出,try/catch 接不住;无监听时它变成 uncaughtException。终端已不在,吞掉即可。
  // stdin 同理:断开的 tty 上 setRawMode(stop() 还原终端时)以 stdin 'error' 报错,无监听会在兜底
  // 处理函数里同步抛出 → 进程直接退出、cleanup 不跑。
  for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on("error", () => {});
  // 只处理第一个异常:兜底里 stop() / stderr 写终端本身可能再抛,重入会无限循环
  // (2026-10-25 实发:pty 断开后 write EIO 反复触发本处理函数,19 分钟写满 16GB 日志)。
  let crashing = false;
  for (const ev of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(ev, (err) => {
      if (crashing) return;
      crashing = true;
      // 之后的异常一律吞掉,若恰好打断了 cleanup 的退出链,靠这个硬超时收尾,不留僵尸进程。
      setTimeout(() => process.exit(1), CLEANUP_TIMEOUT_MS + 1000).unref();
      try {
        ctx.tuiHandle?.stop();
      } catch {
        // 终端已断开:还原不了也要继续清理。
      }
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
      voiceLog("cli", ev, { err: detail });
      try {
        process.stderr.write(`\nRVA 异常退出(${ev}):${detail}\n`);
      } catch {
        // 终端已断开,堆栈已在 voice.log。
      }
      void cleanup(ctx).finally(() => process.exit(1));
    });
  }
  // beforeExit 兜底:事件循环自然空(非信号、非显式 process.exit)时也走 cleanup。
  // 曾因重构丢失退出钩子导致 headless Chrome 泄漏(实测 800MB+ 残留),退出时必须清理。
  // cleanup 重入共用同一 promise,与上方信号/try-finally 重复触发安全。
  process.once("beforeExit", () => {
    void cleanup(ctx);
  });

  // 模式合一:Editor 常驻底栏(文本/语音都能打字)。语音开关/状态并入 FooterPane
  // 右列(曾用独立 VoiceStatusBar 行,与底栏状态重复且易被误认为对话历史的一部分)。
  // 标题区/底栏 shrink:0 — 窗口缩窄时也不被压(否则关键信息被挤没)。
  ctx.tuiHandle = startRvaTui([
    { component: titlePane, shrink: 0 },
    { component: new ScrollView(conversationStream.container, { follow: "end", scrollbar: "auto" }), grow: 1 },
    { component: footerPane, shrink: 0 },
  ]);

  // Editor 常驻底栏:文本和语音输入都走 runVoiceInput(同一理解层 + Agent 路径)。
  // 语音模式也允许打字——ASR 识别错时手动纠正,或安静环境不便说话时打字。
  // 构造需 tui 实例,故在 startRvaTui 之后创建。
  const editorTheme: EditorTheme = {
    // 边框用 PI_BLUE,与底栏分割线一致。
    borderColor: (s: string) => `${PI_BLUE}${s}${ANSI.reset}`,
    // 补全菜单配色,语义对齐 pi 的 getSelectListTheme:
    // 选中项 accent(这里用 RVA 主色 PI_CYAN),描述/滚动/无匹配 muted(这里用 dim)。
    selectList: {
      selectedPrefix: (t: string) => `${PI_CYAN}${t}${ANSI.reset}`,
      selectedText: (t: string) => `${PI_CYAN}${t}${ANSI.reset}`,
      description: (t: string) => `${ANSI.dim}${t}${ANSI.reset}`,
      scrollInfo: (t: string) => `${ANSI.dim}${t}${ANSI.reset}`,
      noMatch: (t: string) => `${ANSI.dim}${t}${ANSI.reset}`,
    },
  };
  const editor = new Editor(ctx.tuiHandle.tui, editorTheme, { paddingX: 1 });
  editor.onSubmit = (value: string) => {
    const text = value.trim();
    editor.setText("");
    if (text) {
      // 输入历史:Editor 内建 ↑↓ 浏览/草稿保护/连续去重,宿主只需
      // 提交后记录;斜杠命令不入历史(Step-Realtime-CLI composer 同款规则——命令是模式切换
      // 不是内容,↑ 调出来重发无意义还挤占正文中)。
      if (!text.startsWith("/")) editor.addToHistory(text);
      // Realtime:文本输入直接进 realtime 会话(一步到位);
      // Live:thinking 镜像 + 直接转交 TaskRunner;
      // Cascading:与语音同路(理解层 → 路由)。
      if (ctx.isRealtime) runRealtimeTextInput(ctx, text);
      else if (ctx.isLive) runLiveTextInput(ctx, text);
      else void runVoiceInput(ctx, text);
    }
  };
  footerPane.setInput(editor);
  // pi-tui slash 命令补全:输入 / 自动弹、Tab 强制弹(机制内建于 Editor)。
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider(RVA_SLASH_COMMANDS, process.cwd(), null),
  );
  ctx.tuiHandle.tui.setFocus(editor);

  // Ctrl+C 双击退出(仿 pi handleCtrlC:首按全停 + 清空,500ms 内二按退出)。
  let lastCtrlCTime = 0;
  // 统一输入拦截:Ctrl+C×2 退出 / Esc 打断 / Ctrl+d 空时退出。
  ctx.tuiHandle.tui.addInputListener((data) => {
    // Kitty 键盘协议下终端会为每次物理按键发 press + release 两个事件:
    // inputListeners 路径不过滤 release(过滤只在焦点组件路径),不过滤会让
    // 所有拦截键双触发——ctrl+o 单按 toggle 两次等于没按(2026-09-01 实测),
    // Esc/Ctrl+C 也会二次打断/被 500ms 二按判定误读成退出。
    if (isKeyRelease(data)) return undefined;
    if (matchesKey(data, "ctrl+c")) {
      // 仿 pi handleCtrlC:首按全停 + 清空编辑器,500ms 内二按退出。全停与 Esc
      // 完全一致:interrupt() 只在播报/思考中生效、文本模式下没有
      // 会话,此前首按在这些状态下不取消后台任务,与 README 描述不符——显式
      // abort 补齐(TaskRunner.abort 无任务时是 no-op)。
      const now = Date.now();
      if (now - lastCtrlCTime < CTRL_C_INTERVAL) {
        quit(ctx);
      } else {
        ctx.conversation?.interrupt();
        ctx.taskRunner.abort();
        editor.setText("");
        lastCtrlCTime = now;
      }
      return { consume: true };
    }
    // Esc:打断当前 TTS 播报 + 取消后台任务(语音/文本模式一致)。
    if (matchesKey(data, "escape")) {
      ctx.conversation?.interrupt();
      ctx.taskRunner.abort();
      return { consume: true };
    }
    // Ctrl+d:编辑器为空时退出(仿 pi CustomEditor);非空 fall through 删字符。
    if (matchesKey(data, "ctrl+d") && editor.getText().length === 0) {
      quit(ctx);
      return { consume: true };
    }
    // Ctrl+o:展开/折叠思考流(pi/Step-Realtime-CLI 同款键位;pi-tui 无内置冲突绑定)。
    // toggle 键忽略自动重复:按住时 repeat 连发会在展开/折叠间振荡(实测)。
    if (matchesKey(data, "ctrl+o")) {
      if (isKeyRepeat(data)) return { consume: true };
      conversationStream.toggleThinkingExpanded();
      ctx.render();
      return { consume: true };
    }
    return undefined;
  });
  ctx.tuiHandle.requestRender();

  // 主循环:conversation.start() fire-and-forget(不阻塞——/voice off/on 需动态启停,
  // 阻塞在 start 上会让 close 触发 finally cleanup 导致程序退出)。
  // capture stream 出错只报错 + 提示,不退出(用户可 /voice 重开或 Ctrl+C 退出)。
  // 程序靠信号(Ctrl+C/SIGINT/SIGTERM/SIGHUP)触发 cleanup 退出。
  if (ctx.conversation) {
    void ctx.conversation.start().catch((err) => {
      const msg = errMsg(err);
      console.error(`对话主循环异常: ${msg}`);
      conversationStream.handleEvent({ type: "error", message: `语音异常: ${msg}` });
      // realtime/live 首连失败:会话从未建立,语音模式显示是空壳——降回文本
      // 模式,/voice 下一次进入 on 分支即重试连接;死会话期间每条文本输入也会
      // 在后端 dispatch 触发重连(此前 voiceActive 卡 true +
      // running=false 挡死一切恢复路径,只能重启进程)。
      if (realtimeConv(ctx) || liveConv(ctx)) setVoiceUi(ctx, false);
      ctx.render();
    });
  }
  await new Promise<void>(() => {});
}

main().catch((err) => {
  const msg = errMsg(err);
  console.error(`rva 启动失败: ${msg}`);
  process.exit(1);
});
