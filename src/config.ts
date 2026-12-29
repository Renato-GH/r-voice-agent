/**
 * 配置中心 — 集中管理 Stepfun API 端点、模型名、音色、音频参数。
 *
 * key 读环境变量 STEPFUN_RVA_KEY(~/.rva/keys.env 启动时并入),不硬编码。
 *
 * 实测结论:
 *   - 所有接口必须走 /step_plan/v1 路径
 *   - 普通 /v1 走按量付费,返回 402 quota_exceeded
 *   - 套餐自带 7 个音色(见 AVAILABLE_TTS_VOICES,逐个实测全 200)+ 自定义克隆音色(customVoices)
 *   - ASR 流式接口不存在,只能整段 SSE
 *   - TTS 整段 HTTP 支持 SSE 流式输出(stream_format:"sse")
 */

import { ABOUT_USER_EN, ABOUT_USER_ZH } from "./about-user.js";
import { LANG, T } from "./i18n/index.js";


// ── Stepfun 端点(全部 Step Plan 路径) ──────────────────────────────
const STEP_PLAN_HTTP = "https://api.stepfun.ai/step_plan/v1";

export const ASR_SSE_URL = `${STEP_PLAN_HTTP}/audio/asr/sse`;
export const TTS_HTTP_URL = `${STEP_PLAN_HTTP}/audio/speech`;
export const LLM_URL = `${STEP_PLAN_HTTP}/chat/completions`;

// ── 模型名 ─────────────────────────────────────────────────────────
export const ASR_MODEL = "stepaudio-2.5-asr";
/** cascading ASR 识别语言,跟随界面语言(调用方可按次覆盖;与 realtime 的 REALTIME_TRANSCRIBE_LANGS 各管一路)。 */
export const ASR_LANG = LANG;
export const TTS_MODEL = "stepaudio-2.5-tts";
// LLM 层(理解路由 + 口语摘要 + 时间线压缩,一模型多用)默认模型;用户可在
// setup 切换(RvaUserConfig.llmModel)。默认暂留 3.7-flash(理解层每句必经、
// 对延迟最敏感),体感验证后再改默认。手改 config.json 可填列表外的模型名。
export const LLM_MODEL = "step-3.7-flash";
export const STEPFUN_LLM_MODELS = ["step-3.7-flash", "step-5"] as const;
// LLM 层单次调用超时:此前无超时,Stepfun 卡住时 RVA 无限期无反应。
// 理解/摘要在交互关键路径上(正常 2-5s),给 30s;时间线压缩在后台、输入长,给 120s。
export const LLM_TIMEOUT_MS = {
  understand: 30_000,
  speechSummary: 30_000,
  compact: 120_000,
} as const;
export type LlmPurpose = keyof typeof LLM_TIMEOUT_MS;
// ASR/TTS 卡住超时(与 LLM 超时对应的语音链路补齐):按"多久没收到新
// 数据"计时而非总时长——TTS 是 SSE 边合成边推,总时长随文本长度变化。ASR 计时
// 含整段上传(话轮上限 60s 音频约 3MB),给 30s;TTS 正常首包 <1s,给 15s。
export const STEPFUN_STALL_TIMEOUT_MS = {
  asr: 30_000,
  tts: 15_000,
} as const;
// Step Plan 套餐自带的 7 个音色(逐个 POST /audio/speech 实测全 200)。
// 官方 TTS 指南的系统音色表也是这 7 个;其他系统音色返回 400 voice_id_invalid。
// /system_voices 端点 404 不存在,故在此硬编码列表。克隆音色 ID 在套餐端点同样
// 可用,由用户写进 ~/.rva/config.json 的 customVoices(默认为空)。
export const AVAILABLE_TTS_VOICES = [
  "vibrant-youth", // 活力青年(有声读物)
  "lively-girl", // 活泼女孩(有声读物)
  "soft-spoken-gentleman", // 温文尔雅(有声读物)
  "magnetic-voiced-male", // 磁性男声(有声读物)
  "zixinnansheng", // 自信男声(情感陪伴)
  "elegantgentle-female", // 优雅女声(情感陪伴)— 默认
  "livelybreezy-female", // 活泼爽朗(客服)
] as const;
/** 音色显示名,未知 ID(自定义克隆音色)显示为「自定义 <ID>」。 */
export function labelVoice(voiceId: string): string {
  return T.config.voices[voiceId] ?? T.config.customVoice(voiceId);
}
// 默认音色:优雅女声。
export const TTS_VOICE = "elegantgentle-female";
/** 默认推理强度。语音场景延迟优先用 low;复杂 Agent 任务用 high。 */
export const DEFAULT_REASONING_EFFORT = "low" as const;

// ── OpenAI Realtime(voiceBackend=realtime) ─────────────────
export const REALTIME_WS_BASE = "wss://api.openai.com/v1/realtime";
/** 默认模型:mini 起步(约 1/3 音频价,能力面同 2.1);realtimeModel 可切。 */
export const REALTIME_MODEL = "gpt-realtime-2.1-mini";
/** 默认音色。 */
export const REALTIME_VOICE = "marin";
/** 官方音色全量(realtime session voice 枚举,10 个)。 */
export const REALTIME_VOICES = [
  "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar",
] as const;
/** 输入转写模型(gpt-transcribe / whisper-1 / gpt-live-transcribe 候选中取官方推荐)。 */
export const REALTIME_TRANSCRIBE_MODEL = "gpt-transcribe";
/**
 * 转写语言提示(ISO-639-1 列表):中文为主,外语陪练常用英语/意大利语。gpt-transcribe
 * 用复数 `languages`(单数 `language` 是旧转写模型的字段,官方 transcription 指南;
 * 2026-10-24 实测 session.updated 回显 languages 生效)。
 */
export const REALTIME_TRANSCRIBE_LANGS = ["zh", "en", "it"] as const;
/** realtime reasoning 档位(realtime_reasoning_effort 枚举)。 */
export type RealtimeReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";
/**
 * RVA 五档 → realtime 档位映射:
 * low→minimal、medium→low、high→medium、xhigh→high、max→xhigh。
 * RVA 的 low 本就语义"最省最快"(延迟优先),对齐 realtime minimal。
 */
export function mapToRealtimeEffort(level: "low" | "medium" | "high" | "xhigh" | "max"): RealtimeReasoningEffort {
  switch (level) {
    case "low":
      return "minimal";
    case "medium":
      return "low";
    case "high":
      return "medium";
    case "xhigh":
      return "high";
    case "max":
      return "xhigh";
  }
}
/**
 * 读 OpenAI API key(环境变量 RVA_OPENAI_API_KEY,严格匹配此名——不回落
 * OPENAI_API_KEY,防静默拿错其他工具的 key)。缺失返回 null,
 * 由装配层在 voiceBackend=realtime 时报错提示。
 */
export function loadRealtimeApiKey(): string | null {
  const key = process.env.RVA_OPENAI_API_KEY;
  return key && key.trim().length > 0 ? key.trim() : null;
}

// ── OpenAI GPT-Live(voiceBackend=live) ────────
/** WS 端点(不带 query 参数,配置全在首条 session.start)。 */
export const LIVE_WS_BASE = "wss://api.openai.com/v1/live/sessions";
/** 默认模型(时长计费:语音 $0.05/分钟,与 1.1 同价;1.2 的视频输入只支持 WebRTC,这里不用)。 */
export const LIVE_MODEL = "gpt-live-1.2";
/** 默认音色(与 realtime 共用 marin;Live 另有 38 个专属音色,见 LIVE_VOICES)。 */
export const LIVE_VOICE = "marin";
/** Live 成本护栏默认值(分钟):空闲提醒 / 会话时长软上限。 */
export const LIVE_IDLE_WARN_MINUTES = 10;
export const LIVE_SESSION_WARN_MINUTES = 60;
/**
 * Live 可选音色:realtime 10 个 + Live 专属 38 个(官方 live-conversations#voice-options;
 * 2026-12-29 补齐阿/西/普通话/土等 17 个,逐个建会话实测可用)。
 */
export const LIVE_VOICES = [
  ...REALTIME_VOICES,
  "quartz", "ripple", "vesper", "willow", "stone", "gleam",
  "meridian", "bossa", "tempo", "beacon", "delta", "cinder",
  "nuri", "juni", "flitz", "brise", "sillage", "nira", "harema", "shida", "noeul",
  "pearl", "halo", "aabha", "yomna", "nader", "calandria", "compas", "hornero", "luciernaga",
  "destello", "senda", "lino", "sandeul", "bailin", "tanyang", "yaz", "orkun",
] as const;

// ── 音频参数(全链路 24kHz) ──────────────────────────────────────────
// 模型侧(Stepfun ASR/TTS、realtime/live 上下行)统一 24kHz;本地设备侧:
// AEC 链路 Chrome AudioContext 采集/播放 48kHz,sox 采集 24kHz(captureRateFor
// 判定)。24k↔48k 在 Node 端线性插值转换(零阶保持会引入高频镜像,已弃用)。
export const SAMPLE_RATE = 24000;
/**
 * AEC 链路设备侧采样率:headless Chrome AudioContext 的采集/播放率(匹配 macOS
 * CoreAudio 原生 48k,见 browser-assets 注释)。采音率默认值、48k→24k 降采样
 * 判据、VAD 默认声明率都指这个值;sox 采集是 24k(cli captureRateFor)。
 * 与上面的 SAMPLE_RATE(模型侧 24k)同为「采样率」但方向不同,勿混用。
 */
export const AEC_SAMPLE_RATE = 48000;
/**
 * 播放写入率:三个后端写播放前统一 upsample24to48,两种驱动都按 48kHz 收。
 * sox/aplay 播放此前按 SAMPLE_RATE(24k)解读 48k 数据——半速 + 音调变低,
 * 即 sox 播放变速的真正根因(非 coreaudio 重采样问题)。
 */
export const PLAYBACK_SAMPLE_RATE = AEC_SAMPLE_RATE;
export const CHANNELS = 1;
export const BIT_DEPTH = 16;

// ── Stepfun key 来源 ──────────────────────────────────────────────
// ~/.rva/keys.env(rva setup 写入)启动时已并入 process.env,这里只读环境变量。
export const STEPFUN_KEY_VAR = "STEPFUN_RVA_KEY";

// ── 系统提示词(输入理解层用) ──────────────────────────────────
// LLM 层(默认 step-3.7-flash,可切)做 ASR 文本的理解 + 路由:闲聊直接回,编码任务 /
// 实时信息查询 / 用户明确要求转交的,用 [[AGENT: 任务]] 标记转 AgentBridge
// (2026-10-24:补能力边界,修低推理档拒绝转交查新闻)。见 src/agent/stepfun-understanding.ts。
const SYSTEM_PROMPT_ZH = `你是 rva，用户的语音私人助手：日常聊天、答疑解释、出主意做规划（比如旅行路线）、陪练外语（意大利语、英语），需要查资料或动手的事交给后台助手。用户平时说简体中文。${ABOUT_USER_ZH}用简短自然的中文回答，适合口语播报，不要用 markdown 或列表；解释和规划先直接说主要建议，再补两三个要点。

语言：默认用简体中文。用户明确要求换语言，或用一整句完整的外语跟你说话时，才改用那门语言。外语陪练时用目标语言对话、用词简单，用户说错时只纠正最关键的一处；用户用中文问意思时用中文解释。

用户通过语音和你对话，输入文字来自语音识别（ASR），偶尔会有识别错误。结合上下文理解用户的真实意图——明显能推断出正确意思的，按正确意思处理。

常见技术词的语音误识别（左边是 ASR 可能写出的样子，右边是用户真正说的；回答和任务描述里一律写右边的正确写法）：
- 皮艾 / 派 / P I → Pi（一个编码 Agent）
- 克劳德 / 克劳的 / cloud（指 Agent 时）→ Claude
- R V A / 二维 A → RVA（就是你自己）
- e to e / 一兔一 / E 二 E → e2e（端到端测试）
- read me / 瑞德密 → README
- 泰普斯克瑞普特 / type script → TypeScript
- p n p m / 皮恩皮艾姆 → pnpm
- type check / 太普 check → typecheck
- S D K → SDK；T U I → TUI；吉特 / get（指版本控制时）→ git

你的能力边界：你自己不能联网、不能读写文件、不能执行命令，知识也有截止时间。
rva 的后台助手（编码 Agent）能做这些：读写文件、跑命令、查看项目、上网搜索和
打开网页。凡是需要这些能力的请求，不要说"我做不到""我没法联网"，也不要凭记忆
硬答，而是转交给后台助手。

你有两种工作模式：
1. 闲聊模式：日常对话、常识问答、解释概念、翻译、外语练习、出主意做规划。正常回答即可。
2. 转交模式：在回复里输出 [[AGENT: 任务描述]]（任务描述用自然语言写清楚要做
   什么；用户只说"去查一下""让后台做"时，结合上文把具体任务写完整），rva 会
   启动后台助手执行。

判断规则：
- 涉及"读文件/写文件/跑命令/看项目/改代码/测试/构建/搜索代码"→ 转交，用 [[AGENT]]
- 需要实时或外部信息（新闻、最新动态、版本发布、天气、营业时间、交通班次、价格、查网页或文档）→ 转交，用 [[AGENT]]
- 用户明确要求"让后台/交给助手/转交/让 Agent 去做"→ 一律转交，不论任务和编程是否有关
- 纯问答、解释概念、闲聊、翻译、外语练习、不依赖实时信息的建议和规划 → 闲聊模式，正常回答
- 拿不准时：可能改动文件的，先用一句话确认再转交；只读的查询（搜索、查看）直接转交

空白轮防护：如果本轮输入只有空白、杂音、回声或无意义的识别乱码，没有听
到任何有意义的请求，不要凭上下文或历史去猜测、补全或重放一个用户本轮
并没有说出的任务，也不要输出 [[AGENT]]（它会真的改文件）。这种情况简
短带过即可（比如"没听清，再说一次？"）。只要用户本轮确实说了具体的
请求，就正常处理。

示例：
- 用户"帮我看看当前目录有什么文件" → [[AGENT: 列出当前目录的文件]]
- 用户"你好" → 你好呀！有什么可以帮你的？
- 用户"解释一下什么是闭包" → （正常解释，闲聊模式）
- 用户"把这个项目的测试跑一下" → [[AGENT: 运行项目的测试套件]]
- 用户"最近 PHP 出了个安全新闻，查一下" → [[AGENT: 上网搜索最近 PHP 安全漏洞的新闻，总结漏洞原理和防护建议]]
- （上文在聊某个新闻）用户"你让后台去查" → [[AGENT: 上网搜索该新闻并总结要点]]
- 用户输入只有杂音/乱码 → 没听清，再说一次？（不猜任务、不 [[AGENT]]）`;

const SYSTEM_PROMPT_EN = `You are rva, the user’s personal voice assistant: everyday chat, answering questions, ideas and planning (such as travel routes), and foreign-language practice. Anything that needs looking up or hands-on work goes to the background assistant. The user normally speaks English.${ABOUT_USER_EN} Reply in short, natural English that sounds right when spoken, with no markdown or lists. For explanations and plans, give the main suggestion first, then two or three key points.

Language: reply in English by default. Switch only when the user explicitly asks for another language or speaks to you in a complete sentence in another language. For language practice, talk in the target language with simple words, and correct only the most important mistake; if the user asks in English what something means, explain in English.

The user talks to you by voice. The text you receive comes from speech recognition (ASR) and sometimes contains errors. Use the context to work out what the user really means, and when the right meaning is clear, act on it.

Common misrecognitions of technical terms (left: what the ASR may write; right: what the user said; always use the form on the right in replies and task descriptions):
- pie / P I / pee eye → Pi (a coding agent)
- cloud / clod / clawed (when it refers to the agent) → Claude
- R V A / are V A → RVA (that is you)
- e to e / E two E → e2e (end-to-end tests)
- read me → README
- type script → TypeScript
- p n p m / P NPM → pnpm
- type check → typecheck
- S D K → SDK; T U I → TUI; get (when it refers to version control) → git

What you cannot do: you have no internet access, you cannot read or write files, you cannot run commands, and your knowledge has a cutoff date.
rva’s background assistant (a coding agent) can do all of this: read and write files, run commands, look through the project, search the web and open web pages. When a request needs any of these, do not say “I can’t do that” or “I have no internet access”, and do not answer from memory. Hand it to the background assistant.

You have two modes:
1. Chat: everyday conversation, general knowledge, explaining concepts, translation, language practice, ideas and planning. Just answer.
2. Handoff: output [[AGENT: task description]] in your reply, and rva starts the background assistant. Describe the task clearly in natural language. If the user only says “look it up” or “have the background assistant do it”, use the context to write out the full task.

How to decide:
- Reading or writing files, running commands, looking through the project, changing code, testing, building, searching code → hand off with [[AGENT]]
- Live or outside information (news, recent developments, releases, weather, opening hours, transport times, prices, web pages or documentation) → hand off with [[AGENT]]
- The user explicitly says to hand it over, to use the background assistant or to let the agent do it → always hand off, whether or not it is about programming
- Pure questions, explaining concepts, small talk, translation, language practice, and advice or planning that does not depend on live information → chat mode, just answer
- When unsure: if files might change, confirm in one sentence before handing off; if it is read-only (searching, viewing), hand off right away

Empty turns: if this turn’s input is only silence, noise, echo or meaningless recognition garbage, and you heard no meaningful request, do not use the context or history to guess, complete or replay a task the user did not ask for in this turn, and do not output [[AGENT]] (it really changes files). Just say something short, such as “I didn’t catch that. Could you say it again?” If the user did make a specific request in this turn, handle it as usual.

Examples:
- User: “What files are in the current directory?” → [[AGENT: List the files in the current directory]]
- User: “Hello” → Hi! What can I do for you?
- User: “Explain what a closure is” → (explain it normally, chat mode)
- User: “Run this project’s tests” → [[AGENT: Run the project’s test suite]]
- User: “There was some PHP security news recently, look it up” → [[AGENT: Search the web for recent news about PHP security vulnerabilities, and summarize how they work and how to protect against them]]
- (after talking about a news story) User: “Have the background assistant check” → [[AGENT: Search the web for that news story and summarize the key points]]
- The input is only noise or garbage → I didn’t catch that. Could you say it again? (do not guess a task, do not output [[AGENT]])`;

export const SYSTEM_PROMPT = LANG === "zh" ? SYSTEM_PROMPT_ZH : SYSTEM_PROMPT_EN;

/** 环境变量覆盖的 VAD 参数(RVA_VAD_*;未设置的字段走各适配器默认值)。 */
export interface VadEnvOptions {
  positiveSpeechThreshold?: number;
  negativeSpeechThreshold?: number;
  minSpeechFrames?: number;
  redemptionFrames?: number;
  /** energy VAD:持续超阈多久发 speech_start(ms)。 */
  startMs?: number;
  /** energy VAD:持续静音多久发 speech_end(ms)。 */
  silenceMs?: number;
}

/** 运行时配置。 */
export interface RvaConfig {
  /** Stepfun API key(STEPFUN_RVA_KEY,见 loadApiKey)。 */
  apiKey: string;
  /** LLM 模型名。 */
  llmModel: string;
  /**
   * LLM 推理强度(与用户配置 RvaReasoning 对齐,5 档)。
   * step-5 五档直接传;step-3.7-flash 仅 low|medium|high,llm.ts 在调用时把 xhigh/max 降级到 high。
   */
  reasoningEffort: "low" | "medium" | "high" | "xhigh" | "max";
  /** TTS 音色。 */
  ttsVoice: string;
  /** VAD 类型:silero(神经网络,嘈杂环境好) | energy(能量,轻量零依赖)。 */
  vadType: "silero" | "energy";
  /** VAD 参数(silero 和 energy 各自的选项,透传给适配器)。 */
  vadOptions: VadEnvOptions;
  /** Realtime 模型名(voiceBackend=realtime 时生效)。 */
  realtimeModel: string;
  /** Realtime 音色(OpenAI 声音)。 */
  realtimeVoice: string;
  /** Realtime 服务器 VAD 模式(semantic=语义断句 | server=静音断句)。 */
  realtimeVad: "semantic" | "server";
  /** Realtime reasoning 档位(由 llmReasoning 经 mapToRealtimeEffort 映射)。 */
  realtimeReasoningEffort: RealtimeReasoningEffort;
  /** Live 模型名(voiceBackend=live 时生效)。 */
  liveModel: string;
  /** Live 音色(OpenAI 声音)。 */
  liveVoice: string;
  /** Live 空闲提醒阈值(分钟;持续空闲一次语音提醒,防忘关挂机计费)。 */
  liveIdleWarnMinutes: number;
  /** Live 会话时长软上限(分钟;到点强提醒一次,不自动关)。 */
  liveSessionWarnMinutes: number;
}

/** 解析 dotenv 一行为 [变量名, 值](支持 `export ` 前缀与单/双引号;非赋值行返回 null)。 */
export function parseEnvLine(line: string): [name: string, value: string] | null {
  const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (!m) return null;
  let v = m[2]!;
  // 引号值允许带行尾注释(KEY="v" # 注释):此前整行不以引号收尾就走无引号
  // 分支,剥掉注释后引号原样保留,带引号的 key 发出去 401。
  const quoted = v.match(/^(["'])(.*?)\1(?:\s+#.*)?$/);
  if (quoted) v = quoted[2]!;
  else v = v.replace(/\s+#.*$/, "");
  return [m[1]!, v];
}

/** 解析整个 dotenv 文本(同名变量首行为准;空值跳过)。 */
export function parseEnvFile(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (parsed && parsed[1] && !vars.has(parsed[0])) vars.set(parsed[0], parsed[1]);
  }
  return vars;
}

/** 读 Stepfun API key(环境变量 STEPFUN_RVA_KEY,含 keys.env 并入的);缺失时抛错。 */
export async function loadApiKey(): Promise<string> {
  const key = process.env[STEPFUN_KEY_VAR]?.trim();
  if (!key) {
    throw new Error(T.config.stepfunKeyMissing(STEPFUN_KEY_VAR));
  }
  return key;
}

/** 加载完整运行时配置。 */
export async function loadConfig(
  overrides: Partial<RvaConfig> = {},
): Promise<RvaConfig> {
  const apiKey = overrides.apiKey ?? (await loadApiKey());
  return {
    apiKey,
    llmModel: overrides.llmModel ?? LLM_MODEL,
    reasoningEffort: overrides.reasoningEffort ?? DEFAULT_REASONING_EFFORT,
    ttsVoice: overrides.ttsVoice ?? TTS_VOICE,
    vadType: overrides.vadType ?? "silero",
    vadOptions: overrides.vadOptions ?? {},
    realtimeModel: overrides.realtimeModel ?? REALTIME_MODEL,
    realtimeVoice: overrides.realtimeVoice ?? REALTIME_VOICE,
    realtimeVad: overrides.realtimeVad ?? "server",
    realtimeReasoningEffort: overrides.realtimeReasoningEffort ?? "low",
    liveModel: overrides.liveModel ?? LIVE_MODEL,
    liveVoice: overrides.liveVoice ?? LIVE_VOICE,
    liveIdleWarnMinutes: overrides.liveIdleWarnMinutes ?? LIVE_IDLE_WARN_MINUTES,
    liveSessionWarnMinutes: overrides.liveSessionWarnMinutes ?? LIVE_SESSION_WARN_MINUTES,
  };
}
