/**
 * rva 用户配置 — 持久化到 ~/.rva/config.json。
 *
 * 区别于 src/config.ts(硬编码常量 + 读 STEPFUN_RVA_KEY 的 Stepfun key):
 *   - 本文件管的是「用户可交互修改的运行时偏好」(启动菜单 + 斜杠命令都读写它)
 *   - 启动时 loadUserConfig() 读;启动菜单 / 斜杠命令修改后 saveUserConfig() 写
 *
 * 设计:
 *   - 所有字段可选(loadUserConfig 对缺失字段用默认值,容错老配置文件)
 *   - 路径从 homedir() 拼,不硬编码
 */

import { join } from "node:path";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import {
  LLM_MODEL,
  REALTIME_MODEL,
  REALTIME_VOICE,
  LIVE_MODEL,
  LIVE_VOICE,
  LIVE_IDLE_WARN_MINUTES,
  LIVE_SESSION_WARN_MINUTES,
  TTS_VOICE,
} from "./config.js";
import { normalizeAboutUser } from "./about-user.js";
import { DEFAULT_USER_LABELS, T, type LangSetting } from "./i18n/index.js";
import { RVA_USER_CONFIG_DIR, RVA_USER_CONFIG_PATH } from "./rva-paths.js";

/** 用户配置文件路径:~/.rva/config.json。 */
export { RVA_USER_CONFIG_DIR, RVA_USER_CONFIG_PATH };
/** 会话线目录(按 cwd 分线,每项目一条独立 RVA 会话)。 */
export const RVA_SESSION_DIR = join(RVA_USER_CONFIG_DIR, "sessions");
/** 日志目录(voice.log 归一 ~/.rva/logs,与 sessions 同构按 cwd 分线)。 */
export const RVA_LOG_DIR = join(RVA_USER_CONFIG_DIR, "logs");
/** 旧版全局会话文件(按 cwd 分线前,一次性迁移源)。 */
export const RVA_SESSION_PATH_LEGACY = join(RVA_USER_CONFIG_DIR, "session.jsonl");

/**
 * cwd → 会话线文件名:路径分隔符转 `__`(人类可读);超长截断 + 短 hash 后缀
 * 防碰撞(不同 cwd 截断后同名)。
 */
export function sessionPathForCwd(cwd: string): string {
  return join(RVA_SESSION_DIR, `${cwdSlug(cwd)}.jsonl`);
}

/**
 * cwd → 分线目录名(会话文件与 voice.log 共用同一规则)。
 * 分隔符转 `__` 只在各段不含 `__`、不以 `_` 开头/结尾时可逆——否则
 * `/x/a__b/c` 与 `/x/a/b__c` 同名,B 项目会续接 A 的会话。这类路径追加全路径 hash 区分;普通路径(如 `demo_5`)映射不变,
 * 已有会话文件照常续接。
 */
export function cwdSlug(cwd: string): string {
  const parts = cwd.split("/").filter(Boolean);
  let name = parts.join("__");
  const ambiguous = parts.some((p) => p.includes("__") || p.startsWith("_") || p.endsWith("_"));
  if (name.length > 160) {
    name = name.slice(0, 140) + "__" + pathHash(cwd);
  } else if (ambiguous) {
    name += "__" + pathHash(cwd);
  }
  return name;
}

function pathHash(cwd: string): string {
  let hash = 0;
  for (const ch of cwd) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return (hash >>> 0).toString(36);
}

/** TTS 音色类型(config.ts AVAILABLE_TTS_VOICES 套餐音色或自定义克隆音色 ID)。 */
export type RvaVoiceId = string;
/**
 * 推理强度(effort / thinkingLevel)。
 *
 * 5 档为 Claude Agent SDK(EffortLevel)与 Pi SDK(ThinkingLevel)的最大公约:
 *   low → 最快、最少思考;medium → 适中;high → 深度(默认);
 *   xhigh → 比 high 更深(部分模型);max → 最大(仅部分模型)。
 *
 * 各后端映射(见 AgentBridge.setEffort,agent/agent-bridge.ts):
 *   - Claude:effort 直接传(low|medium|high|xhigh|max)
 *   - Pi:thinkingLevel 直接传(两者挡位完全一致)
 *   - Stepfun LLM:step-5 直接传;step-3.7-flash 仅 low|medium|high,xhigh/max 降级到 high
 */
export type RvaReasoning = "low" | "medium" | "high" | "xhigh" | "max";

/** 全部合法挡位(供 setup 菜单和校验复用)。 */
export const REASONING_LEVELS: readonly RvaReasoning[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** 类型守卫:判断值是否为合法 RvaReasoning。 */
export function isRvaReasoning(v: unknown): v is RvaReasoning {
  return typeof v === "string" && (REASONING_LEVELS as readonly string[]).includes(v);
}
/** 启动模式。 */
export type RvaMode = "voice" | "text";
/** VAD 类型。 */
export type RvaVad = "silero" | "energy";
/** 语音后端:Cascading(Stepfun 级联) | Realtime(OpenAI speech-to-speech) | Live(gpt-live-1.2 全双工)。 */
export type RvaVoiceBackend = "cascading" | "realtime" | "live";
/** Realtime 服务器 VAD 模式:semantic(语义断句)| server(静音断句)。 */
export type RvaRealtimeVad = "semantic" | "server";
/** 编码 Agent 后端。 */
export type RvaAgentProvider = "pi" | "claude";

/** 用户可持久化的运行时配置。 */
export interface RvaUserConfig {
  /** 启动模式。 */
  mode: RvaMode;
  /** 是否启用 AEC(Chrome 回声消除)。 */
  aec: boolean;
  /** VAD 类型。 */
  vad: RvaVad;
  /** 语音后端(realtime 下本地 VAD 退役,发送门控内建 energy 闸门)。 */
  voiceBackend: RvaVoiceBackend;
  /** Realtime 模型名(voiceBackend=realtime 时生效)。 */
  realtimeModel: string;
  /** Realtime 服务器 VAD 模式(server=静音断句,打断可用,默认;semantic=语义断句更稳但服务器不发 speech_started → 打断不触发)。 */
  realtimeVad: RvaRealtimeVad;
  /** Realtime 音色(OpenAI 声音,如 marin;与 Stepfun voice 独立)。 */
  realtimeVoice: string;
  /** Live 模型名(voiceBackend=live 时生效)。 */
  liveModel: string;
  /** Live 音色(OpenAI 声音;live 后端独立于 realtime 配置)。 */
  liveVoice: string;
  /** Live 空闲提醒阈值(分钟;0 = 关闭)。 */
  liveIdleWarnMinutes: number;
  /** Live 会话时长软上限提醒(分钟;0 = 关闭)。 */
  liveSessionWarnMinutes: number;
  /** TTS 音色 ID(套餐音色或 customVoices 里的克隆音色)。 */
  voice: RvaVoiceId;
  /** 自定义 Stepfun 音色 ID(克隆音色;手改 config.json 增删,setup 菜单里与套餐音色一起可选)。 */
  customVoices: string[];
  /** 后端 Agent 推理强度(Pi thinkingLevel / Claude effort)。 */
  reasoning: RvaReasoning;
  /** LLM 层推理强度(输入理解 + 汇报摘要;step-3.7-flash 高档自动降 high)。 */
  llmReasoning: RvaReasoning;
  /** LLM 层 Stepfun 模型(理解路由 + 口语摘要 + 时间线压缩一起切;默认 step-3.7-flash)。 */
  llmModel: string;
  /** 编码 Agent 后端。 */
  agentProvider: RvaAgentProvider;
  /** 用户在对话历史里的显示名(默认 "你")。 */
  userLabel: string;
  /** Agent 在对话历史里的显示名(默认 "RVA";"auto" = 跟随 agentProvider)。 */
  agentLabel: string;
  /** 界面语言(auto = 跟随系统;下次启动生效,环境变量 RVA_LANG 优先)。 */
  language: LangSetting;
  /** 关于用户的一两句话,写进系统提示词(手改 config.json;见 about-user.ts)。 */
  aboutUser: string;
  /** 另一个 .env 文件的路径:环境变量和 keys.env 都没有 Stepfun key 时,从里面读这一个变量(手改 config.json)。 */
  stepfunKeyFile: string;
}

/**
 * 全默认配置(文件不存在或字段缺失时用)。生产路径上真正生效的默认值就是
 * 这一份(normalize 后全字段传给 loadConfig);模型/音色/护栏值引 config.ts
 * 常量,不再人肉同值复制——此前两边已漂移(loadConfig 的 realtimeVad 兜底写
 * 成 semantic,与此处选定的 server 不一致)。
 */
export const DEFAULT_USER_CONFIG: RvaUserConfig = {
  mode: "voice",
  aec: true,
  vad: "silero",
  voiceBackend: "cascading",
  realtimeModel: REALTIME_MODEL,
  realtimeVad: "server",
  realtimeVoice: REALTIME_VOICE,
  liveModel: LIVE_MODEL,
  liveVoice: LIVE_VOICE,
  liveIdleWarnMinutes: LIVE_IDLE_WARN_MINUTES,
  liveSessionWarnMinutes: LIVE_SESSION_WARN_MINUTES,
  voice: TTS_VOICE,
  customVoices: [],
  reasoning: "low",
  llmReasoning: "low",
  llmModel: LLM_MODEL,
  agentProvider: "claude",
  userLabel: T.labels.you,
  agentLabel: "RVA",
  language: "auto",
  aboutUser: "",
  stepfunKeyFile: "",
};

/**
 * 读取用户配置。文件不存在或解析失败时返回全默认(不抛)。
 * 缺失字段用 DEFAULT_USER_CONFIG 补齐(容错老格式)。
 */
export async function loadUserConfig(): Promise<RvaUserConfig> {
  try {
    const raw = await readFile(RVA_USER_CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<RvaUserConfig>;
    return normalizeUserConfig(parsed);
  } catch {
    // 文件不存在 / JSON 非法 → 全默认。
    return { ...DEFAULT_USER_CONFIG };
  }
}

/**
 * 首次启动初始化:若 ~/.rva/config.json 不存在,创建目录并写入默认配置。
 * 首次运行(无 ~/.rva)时自动初始化,不崩溃。
 * 已存在则不覆盖(保留用户已有配置)。
 */
export async function ensureUserConfig(): Promise<RvaUserConfig> {
  try {
    await readFile(RVA_USER_CONFIG_PATH, "utf8");
    return await loadUserConfig();
  } catch {
    // 不存在 → 写入默认配置(自动创建 ~/.rva 目录)。
    const config = { ...DEFAULT_USER_CONFIG };
    await saveUserConfig(config);
    return config;
  }
}

let configWriteSeq = 0;

/**
 * 写入用户配置(原子写:各写各的临时文件 → rename 覆盖,并发写入后者胜出,
 * 不会交错写坏 JSON)。此前注释写原子写、实际直接 writeFile:fire-and-forget
 * 的 persistModePreference 与退出 cleanup 并发写同一文件可能写坏,下次启动
 * 静默回落全默认。自动创建 ~/.rva 目录。
 */
export async function saveUserConfig(config: RvaUserConfig): Promise<void> {
  await mkdir(RVA_USER_CONFIG_DIR, { recursive: true });
  const json = JSON.stringify(config, null, 2) + "\n";
  const tmp = `${RVA_USER_CONFIG_PATH}.${process.pid}.${++configWriteSeq}.tmp`;
  await writeFile(tmp, json, "utf8");
  await rename(tmp, RVA_USER_CONFIG_PATH);
}

/** 以前的 Live 默认模型。 */
const OLD_LIVE_DEFAULTS: readonly string[] = ["gpt-live-1", "gpt-live-1.1"];

/**
 * 把部分字段合并到默认配置上,并校验枚举值。
 * 非法值回落到默认(防止用户手改 config.json 写坏)。
 */
export function normalizeUserConfig(partial: Partial<RvaUserConfig>): RvaUserConfig {
  return {
    mode: partial.mode === "text" ? "text" : partial.mode === "voice" ? "voice" : DEFAULT_USER_CONFIG.mode,
    aec: typeof partial.aec === "boolean" ? partial.aec : DEFAULT_USER_CONFIG.aec,
    vad: partial.vad === "energy" ? "energy" : partial.vad === "silero" ? "silero" : DEFAULT_USER_CONFIG.vad,
    voiceBackend:
      partial.voiceBackend === "realtime"
        ? "realtime"
        : partial.voiceBackend === "live"
          ? "live"
          : partial.voiceBackend === "cascading"
            ? "cascading"
            : DEFAULT_USER_CONFIG.voiceBackend,
    realtimeModel:
      typeof partial.realtimeModel === "string" && partial.realtimeModel.length > 0
        ? partial.realtimeModel
        : DEFAULT_USER_CONFIG.realtimeModel,
    realtimeVad:
      partial.realtimeVad === "server" ? "server" : partial.realtimeVad === "semantic" ? "semantic" : DEFAULT_USER_CONFIG.realtimeVad,
    realtimeVoice:
      typeof partial.realtimeVoice === "string" && partial.realtimeVoice.length > 0
        ? partial.realtimeVoice
        : DEFAULT_USER_CONFIG.realtimeVoice,
    // setup 不暴露该字段,已存配置里的 gpt-live-1 / gpt-live-1.1 都是当时的默认值,
    // 不是用户选的:换到当前默认。其他手填的模型名原样保留。
    liveModel:
      typeof partial.liveModel === "string" && partial.liveModel.length > 0 && !OLD_LIVE_DEFAULTS.includes(partial.liveModel)
        ? partial.liveModel
        : DEFAULT_USER_CONFIG.liveModel,
    liveVoice:
      typeof partial.liveVoice === "string" && partial.liveVoice.length > 0
        ? partial.liveVoice
        : DEFAULT_USER_CONFIG.liveVoice,
    // 数值字段:有限正数才有效(0 = 关闭护栏),否则回默认(防手改写坏)。
    liveIdleWarnMinutes:
      typeof partial.liveIdleWarnMinutes === "number" && Number.isFinite(partial.liveIdleWarnMinutes) && partial.liveIdleWarnMinutes >= 0
        ? partial.liveIdleWarnMinutes
        : DEFAULT_USER_CONFIG.liveIdleWarnMinutes,
    liveSessionWarnMinutes:
      typeof partial.liveSessionWarnMinutes === "number" && Number.isFinite(partial.liveSessionWarnMinutes) && partial.liveSessionWarnMinutes >= 0
        ? partial.liveSessionWarnMinutes
        : DEFAULT_USER_CONFIG.liveSessionWarnMinutes,
    voice: typeof partial.voice === "string" && partial.voice.length > 0 ? partial.voice : DEFAULT_USER_CONFIG.voice,
    // 去空白、去重;字段缺失为空。
    customVoices: Array.isArray(partial.customVoices)
      ? [...new Set(partial.customVoices.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))]
      : [...DEFAULT_USER_CONFIG.customVoices],
    reasoning: isRvaReasoning(partial.reasoning)
      ? partial.reasoning
      : DEFAULT_USER_CONFIG.reasoning,
    // 老配置无 llmReasoning → 迁移为 reasoning 的值(无感升级)。
    llmReasoning: isRvaReasoning(partial.llmReasoning)
      ? partial.llmReasoning
      : isRvaReasoning(partial.reasoning)
        ? partial.reasoning
        : DEFAULT_USER_CONFIG.llmReasoning,
    // 2026-12-01:Stepfun 正式版 step-5 替换 step-5-preview,已存旧值无感迁移;
    // 其它手填模型名原样保留。
    llmModel:
      typeof partial.llmModel === "string" && partial.llmModel.length > 0
        ? partial.llmModel === "step-5-preview"
          ? "step-5"
          : partial.llmModel
        : DEFAULT_USER_CONFIG.llmModel,
    agentProvider:
      partial.agentProvider === "pi" || partial.agentProvider === "claude"
        ? partial.agentProvider
        : DEFAULT_USER_CONFIG.agentProvider,
    userLabel:
      typeof partial.userLabel === "string" && partial.userLabel.length > 0
        ? partial.userLabel
        : DEFAULT_USER_CONFIG.userLabel,
    agentLabel:
      typeof partial.agentLabel === "string" && partial.agentLabel.length > 0
        ? partial.agentLabel
        : DEFAULT_USER_CONFIG.agentLabel,
    language: partial.language === "en" || partial.language === "zh" ? partial.language : DEFAULT_USER_CONFIG.language,
    aboutUser: normalizeAboutUser(partial.aboutUser),
    stepfunKeyFile: typeof partial.stepfunKeyFile === "string" ? partial.stepfunKeyFile.trim() : DEFAULT_USER_CONFIG.stepfunKeyFile,
  };
}

/** 用户显示名:仍是某种语言的默认称呼时,显示当前语言的那个;自己填的原样返回。 */
export function resolveUserLabel(config: RvaUserConfig): string {
  return DEFAULT_USER_LABELS.includes(config.userLabel) ? T.labels.you : config.userLabel;
}

/**
 * 解析 Agent 显示名:"auto" 跟随 agentProvider,其余原样返回。
 * agentLabel="auto" → Pi/Claude(据 agentProvider);"RVA" 或自定义 → 原样。
 */
export function resolveAgentLabel(config: RvaUserConfig): string {
  if (config.agentLabel === "auto") {
    return config.agentProvider === "pi" ? "Pi" : "Claude";
  }
  return config.agentLabel;
}
