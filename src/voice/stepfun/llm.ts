/**
 * Stepfun LLM — chat/completions(OpenAI 兼容,step-3.7-flash)。
 *
 * 输入理解层用它做 ASR 文本的理解 + 路由:
 * 整句进、整句出(非流式),简单可靠。理解层不需要打字机效果——
 * 回复要么转 Agent 执行,要么交给 TTS 流式播(TTS 自己负责流式)。
 *
 * reasoning_effort:step-3.7-flash 是 reasoning 模型,reasoning 不可彻底关闭,
 * 但 reasoning_effort 能控制推理深度 → 显著影响延迟。
 * 实测(复杂问题): low ~17s / medium ~13s / high ~27s / 默认 ~21s。
 * 语音场景优先 low(延迟敏感)。
 */

import { LLM_MODEL, LLM_TIMEOUT_MS, LLM_URL, SYSTEM_PROMPT, type LlmPurpose } from "../../config.js";
import { voiceLog } from "../../logging/voice-log.js";
import { T } from "../../i18n/index.js";

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** Stepfun 支持的推理强度(step-5 五档;step-3.7-flash 只有 low/medium/high)。 */
export type StepfunReasoning = "low" | "medium" | "high" | "xhigh" | "max";

export interface ChatOptions {
  model?: string;
  history?: ReadonlyArray<ChatMessage>;
  /** 推理强度。默认 "low"(语音场景延迟优先)。 */
  reasoningEffort?: StepfunReasoning;
  /**
   * 自定义系统提示词。默认 SYSTEM_PROMPT(输入理解用);
   * summarizeForSpeech 等其他用途传自己的 prompt。
   */
  systemPrompt?: string;
  signal?: AbortSignal;
  /**
   * 调用用途:决定超时(LLM_TIMEOUT_MS)并写进 voice.log 耗时行。
   * 不传 = 不设超时、不记日志(组件/脚本直调的兼容默认)。
   */
  purpose?: LlmPurpose;
  /** 超时覆盖(毫秒;测试用)。默认取 LLM_TIMEOUT_MS[purpose]。 */
  timeoutMs?: number;
}

/** LLM 调用超时错误(与外部 signal 取消、HTTP 错误区分,上屏文案用)。 */
export class LlmTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(T.voice.llmTimeout(Math.round(timeoutMs / 1000)));
    this.name = "LlmTimeoutError";
  }
}

/**
 * 把 RVA 5 档推理强度映射到所选 Stepfun 模型支持的档位。
 * step-5 五档全支持,原样传;其他模型收到 xhigh/max 会返回 400,降级到 high
 * (2026-12-29 实测,与官方 reasoning 文档一致)。
 */
export function toStepfunEffort(level: StepfunReasoning, model: string = LLM_MODEL): StepfunReasoning {
  if (model === "step-5") return level;
  return level === "xhigh" || level === "max" ? "high" : level;
}

/**
 * 单轮对话:用户文本 → 回复文本。
 * 自动注入 SYSTEM_PROMPT;history(可选)插在 system 和当前 user 之间。
 */
export async function chat(
  userText: string,
  apiKey: string,
  opts: ChatOptions = {},
): Promise<string> {
  const messages: ChatMessage[] = [
    { role: "system", content: opts.systemPrompt ?? SYSTEM_PROMPT },
  ];
  if (opts.history) {
    messages.push(...opts.history);
  }
  messages.push({ role: "user", content: userText });

  const model = opts.model ?? LLM_MODEL;
  const timeoutMs = opts.timeoutMs ?? (opts.purpose ? LLM_TIMEOUT_MS[opts.purpose] : undefined);
  const timeoutSignal = timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal =
    opts.signal && timeoutSignal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : (opts.signal ?? timeoutSignal);
  const t0 = performance.now();
  const log = (outcome: string, extra: Record<string, unknown> = {}): void => {
    if (!opts.purpose) return;
    voiceLog("llm", `${opts.purpose} ${outcome}`, {
      model,
      ms: Math.round(performance.now() - t0),
      ...extra,
    });
  };

  try {
    const reply = await requestChat(apiKey, model, messages, opts.reasoningEffort ?? "low", signal);
    log("ok");
    return reply;
  } catch (err) {
    // 超时与外部取消都表现为 AbortError/TimeoutError;以超时信号是否触发区分。
    if (timeoutSignal?.aborted && timeoutMs !== undefined) {
      log("timeout", { timeoutMs });
      throw new LlmTimeoutError(timeoutMs);
    }
    log("error", { error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    throw err;
  }
}

async function requestChat(
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  reasoningEffort: StepfunReasoning,
  signal: AbortSignal | undefined,
): Promise<string> {
  const resp = await fetch(LLM_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.7,
      reasoning_effort: reasoningEffort,
    }),
    signal,
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`LLM HTTP ${resp.status}: ${text}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const reply = data.choices?.[0]?.message?.content;
  if (!reply) {
    throw new Error(T.voice.llmNoContent);
  }
  return reply;
}
