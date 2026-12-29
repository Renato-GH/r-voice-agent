/**
 * Stepfun 输入理解实现 — 用 step-3.7-flash 做 ASR 文本的理解 + 路由。
 *
 * 路由协议(借鉴 Step-Realtime-CLI 的 [[ACTION]] 思路):
 *   prompt 指示 LLM 在需要执行编码任务时,于回复里输出 [[AGENT: 任务描述]] 标记。
 *   understand 解析回复——有标记 → agent 任务;无标记 → 闲聊回复。
 *   用自然语言 prompt + 标记解析,不需要 function calling,简单可靠。
 */

import type { InputUnderstanding, UnderstandingResult } from "./input-understanding.js";
import { chat, toStepfunEffort, type ChatMessage } from "../voice/stepfun/llm.js";
import { SYSTEM_PROMPT } from "../config.js";
import { LANG } from "../i18n/index.js";

/** [[AGENT: 任务]] 标记正则(允许多余空格)。 */
const AGENT_RE = /\[\[AGENT:\s*(.+?)\s*\]\]/;

/** [[CANCEL]] 标记正则(任务运行中经状态块引导,用户明确要求停止)。 */
const CANCEL_RE = /\[\[CANCEL\]\]/;

/**
 * 解析 LLM 回复:有标记 → agent 任务 / 取消;无标记 → 闲聊回复。
 * 模型可能在标记前后有其他文字,只取标记里的任务描述。
 * (导出供组件级测试;取消优先于转交——同一回复两者兼有视为模型抖动,
 * 停止是更安全的解释。)
 */
export function routeReply(reply: string): UnderstandingResult {
  if (CANCEL_RE.test(reply)) {
    return { mode: "cancel", text: "" };
  }
  const match = reply.match(AGENT_RE);
  if (match) {
    return { mode: "agent", text: match[1].trim() };
  }
  return { mode: "chat", text: reply };
}

export interface StepfunUnderstandingOptions {
  apiKey: string;
  model?: string;
  /** 推理强度(5 档,内部按所选模型映射)。默认 "low"。 */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** 对话历史提供器(多轮理解用,可选)。第一版不传=单轮无状态。 */
  history?: () => ReadonlyArray<ChatMessage>;
  /**
   * 后台任务状态块提供器:返回非 null 时拼进 systemPrompt(权威注入,
   * Step-Realtime-CLI buildStatusInstruction 同款——实时数据 + 行为规则,防模型报过期状态)。
   */
  statusContext?: () => string | null;
}

export class StepfunUnderstanding implements InputUnderstanding {
  /** 当前推理强度(可运行时调整,内部按所选模型映射)。 */
  private reasoningEffort: NonNullable<StepfunUnderstandingOptions["reasoningEffort"]>;

  constructor(private readonly opts: StepfunUnderstandingOptions) {
    this.reasoningEffort = opts.reasoningEffort ?? "low";
  }

  /** 运行时调整推理强度(/effort 同步理解层)。 */
  setEffort(level: NonNullable<StepfunUnderstandingOptions["reasoningEffort"]>): void {
    this.reasoningEffort = level;
  }

  async understand(text: string): Promise<UnderstandingResult> {
    const statusBlock = this.opts.statusContext?.();
    const reply = await chat(text, this.opts.apiKey, {
      model: this.opts.model,
      purpose: "understand",
      history: this.opts.history?.(),
      reasoningEffort: toStepfunEffort(this.reasoningEffort, this.opts.model),
      systemPrompt: statusBlock ? `${SYSTEM_PROMPT}\n\n${statusBlock}` : SYSTEM_PROMPT,
    });
    return routeReply(reply);
  }
}

// ── 语音汇报摘要(message_end hook) ──────────────────────────

/** 摘要 prompt:压缩到适合语音播报的简短口语。 */
const SPEECH_SUMMARY_PROMPT = LANG === "zh"
  ? `你是语音播报助手。把输入的内容压缩成适合语音播报的简短中文(1-3 句),保留关键结论,口语化,不要 markdown、不要列表、不要复述代码或细节。如果输入已经足够简短(一两句话),直接返回原文即可。`
  : `You prepare text for speech. Condense the input into one to three short sentences of spoken English. Keep the key conclusions, sound conversational, and do not use markdown or lists or repeat code or minor details. If the input is already short (a sentence or two), return it unchanged.`;

/**
 * 把 Agent 回复压缩成适合语音播报的简短口语。
 *
 * 相当于 GPT Live 的 message_end hook(输出后处理)。复用 step-3.7-flash
 * (与理解层同一个 LLM,一模型两用)。别过度设计——fullText 已是自然语言
 * 总结,这里只压缩长度,不重写内容。
 *
 * 超短文本(≤60 字)直接返回,不过 LLM(延迟 + 配额不值得)。
 * 摘要失败返回原文,不阻塞播报。
 */
export async function summarizeForSpeech(
  text: string,
  apiKey: string,
  opts: {
    model?: string;
    reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  } = {},
): Promise<string> {
  if (text.length <= 60) return text;
  try {
    return await chat(text, apiKey, {
      model: opts.model,
      purpose: "speechSummary",
      reasoningEffort: toStepfunEffort(opts.reasoningEffort ?? "low", opts.model),
      systemPrompt: SPEECH_SUMMARY_PROMPT,
    });
  } catch {
    // 摘要失败:返回原文,不阻塞播报。
    return text;
  }
}
