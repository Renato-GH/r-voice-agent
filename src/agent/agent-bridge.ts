/**
 * 执行层接口 — AgentBridge + 归一化事件 AgentEvent。
 *
 * 这是 RVA 三层隔离的中间层契约。Pi 和 Claude Code 都实现它。
 * 执行层负责:调用 Agent SDK、管理持久会话、把各家事件归一化为 AgentEvent。
 * 不负责:音频、界面。
 *
 * 核心契约:prompt(text) 返回 AsyncIterable<AgentEvent>。
 * 这是非盲盒的关键——渲染层消费这个事件流,实时显示工具调用/Diff/文本。
 * 即便 Pi SDK 内部是回调式(subscribe),Bridge 负责桥接成 AsyncIterable,
 * 对上层屏蔽各家差异。
 */

/**
 * 归一化的 Agent 事件(抹平 Pi / Claude 差异)。
 * 渲染层的 ConversationStream 用 switch(ev.type) 消费。
 */
export type AgentEvent =
  /** Agent 任务开始(本轮 prompt 已接收)。agentName 用于界面标识。 */
  | { type: "started"; agentName: string }
  /** 工具调用开始:工具名 + 参数摘要(如 "bash: npm test" 或 "edit: src/foo.ts")。 */
  | { type: "tool_start"; toolName: string; argsSummary: string }
  /** 工具调用结束:工具名 + 结果摘要,可选 diff(编辑类工具)。 */
  | { type: "tool_end"; toolName: string; resultSummary: string; diff?: string; ok: boolean }
  /** 文本流式增量(Agent 的回复,逐 token)。 */
  | { type: "text_delta"; delta: string }
  /** 思考流式增量(extended thinking;仅部分 Agent 如 Claude 产生,暗色显示)。 */
  | { type: "thinking_delta"; delta: string }
  /** 一条完整消息结束(本轮 Agent 的完整文本)。 */
  | { type: "message_end"; fullText: string }
  /** Agent 本轮彻底完成(等待下一轮 prompt)。 */
  | { type: "settled" }
  /** 被中断(abort 触发)。 */
  | { type: "aborted" }
  /** 出错。会话保留(不销毁),下一轮可继续。 */
  | { type: "error"; message: string };

/** Agent 层上下文用量(token 百分比/窗口/模型名;底栏与 /status 显示)。 */
export interface AgentUsage {
  percent: number | null;
  contextWindow: number;
  model?: string;
}

/** Agent 执行层统一接口。 */
export interface AgentBridge {
  /**
   * 发送文本 prompt,返回归一化事件流(异步迭代)。
   *
   * 流的语义:从 started 开始,到 settled/aborted/error 结束。
   * 同一会话内多次 prompt 共享上下文(持久会话)。
   * 调用方必须消费完整个流(到终止事件)再发起下一个 prompt。
   */
  prompt(text: string): AsyncIterable<AgentEvent>;

  /** 中断当前 prompt(通过 SDK abort 机制,非 SIGTERM)。幂等。 */
  abort(): void;

  /**
   * 释放运行时资源(如 unsubscribe、关闭流)。
   * 不销毁会话——会话持久化保留,下次创建同 agent 可继续。
   */
  dispose(): void;

  /** Agent 标识(用于界面显示,如 "Pi" / "Claude Code")。 */
  readonly agentName: string;

  /**
   * 当前会话的上下文用量(token 百分比/窗口/模型名)。
   * session/query 不活跃或拿不到时返回 undefined。
   * Claude 侧因 SDK 是异步的,可能返回 Promise;装配层统一 await。
   */
  getUsage?(): AgentUsage | undefined | Promise<AgentUsage | undefined>;

  /**
   * 运行时切换推理强度。
   * Pi:session 已建则即时生效(session.setThinkingLevel);否则下次创建 session 生效。
   * Claude:常驻连接上 mid-session 生效(SDK 官方 applyFlagSettings,连接不重建);
   * 未建连时记账、建连时应用。
   * 不支持的 bridge 实现为 no-op。
   */
  setEffort?(level: "low" | "medium" | "high" | "xhigh" | "max"): void;

  /**
   * 可切换的模型(当前 + 可选列表,"provider/id")。仅 Pi 实现——Claude Code 的模型
   * 由端点与 ANTHROPIC_* 配置决定,RVA 内不切换。
   */
  listModels?(): Promise<{ current?: string; available: string[] }>;

  /**
   * 切换模型并设为默认(下次启动沿用)。会话已建则即时生效、上下文保留;
   * 任务进行中拒绝(抛错)。
   */
  setModel?(ref: string): Promise<void>;

  /**
   * 启动预热:提前建立 session/连接,让 getUsage() 尽早返回数据(启动即显示
   * contextWindow + 模型名)。不支持或无意义的 bridge 不实现;失败不致命
   * (首次 prompt 时 ensureSession 会重试)。
   */
  warmup?(): Promise<void>;
}

/** Bridge 工厂选项。 */
export interface AgentBridgeOptions {
  /** 工作目录(Agent 操作的项目根)。默认 process.cwd()。 */
  cwd?: string;
  /** 模型覆盖(可选,不传则继承 Agent 自身配置)。 */
  model?: string;
  /**
   * 推理强度/思考深度(可选,5 档)。
   * Pi → thinkingLevel;Claude → effort。不传则用各 Agent 自身默认。
   */
  reasoning?: "low" | "medium" | "high" | "xhigh" | "max";
}
