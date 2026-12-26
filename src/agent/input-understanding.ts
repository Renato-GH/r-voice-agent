/**
 * 输入理解层接口 — Cascading 模式下模拟 voice model 的理解 + 路由能力。
 *
 * 背景(GPT-Live 范式):
 *   GPT Live 架构里 voice model 自己判断何时 delegate 给 frontier model;
 *   Cascading(ASR + 外挂 LLM)没有原生 voice model,用轻量 LLM 模拟:
 *     ASR 文本 → 本层判断 → 闲聊直接回 / 任务转 AgentBridge
 *
 * 核心价值:挡住 ASR 识别错误直冲 Agent。语音输入识别错了,直接发给 Agent
 * 会下发错误指令;本层先用轻量 LLM 理解(含上下文纠错),再决定路由。
 *
 * 位置:装配层(cli.ts),onUserText → understand → runAgent/speak。
 * 不在 VoiceConversationBackend 内部——保持 backend Cascading/RTM 可替换。
 * 未来 RTM 接入后 voice model 自带理解,本层可 bypass(接口不变,装配层跳过)。
 */

/** 输入理解结果。 */
export interface UnderstandingResult {
  /** 'agent' = 转编码后端执行;'chat' = 闲聊/纠错,直接回复用户;
   *  'cancel' = 用户要求停止后台任务(仅任务运行中经状态块引导产生)。 */
  mode: "agent" | "chat" | "cancel";
  /**
   * agent 模式:解析出的任务描述(LLM 可能已纠正/重述,更贴近真实意图);
   * chat 模式:给用户的回复文本(适合 TTS 播报);
   * cancel 模式:未用(取消动作无参数)。
   */
  text: string;
}

/** 输入理解层统一接口。 */
export interface InputUnderstanding {
  /**
   * 理解用户输入,决定走闲聊还是转 Agent。
   * 语音模式每轮 ASR 完成后调用;文本模式可 bypass(无识别错误)。
   */
  understand(text: string): Promise<UnderstandingResult>;

  /**
   * 运行时调整推理强度(可选;/effort 命令同步理解层)。
   * 默认 low(延迟优先);复杂输入可调高,减少理解层"嘴上答应"式的幻觉。
   */
  setEffort?(level: "low" | "medium" | "high" | "xhigh" | "max"): void;

  /** 释放资源(如有)。 */
  dispose?(): void;
}
