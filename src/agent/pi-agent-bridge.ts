/**
 * PiAgentBridge — 用 Pi SDK 进程内接入 Pi,实现 AgentBridge。
 *
 * 这是非盲盒的核心:订阅 Pi session 的事件流,归一化为 AgentEvent,
 * 通过 AsyncIterable 暴露给渲染层。持久会话通过 SessionManager 落盘。
 *
 * 关键 API(已核实 @earendil-works/pi-coding-agent):
 *   - createAgentSession({ cwd, sessionManager }) → { session }
 *   - session.subscribe(listener): () => void   // 返回 unsubscribe
 *   - session.prompt(text, options?): Promise<void>  // 返回 void,事件走回调
 *   - session.abort(): Promise<void>
 *   - session.dispose()
 *   - 不传 sessionManager 时 SDK 按 agentDir 建 SessionManager.create(cwd, <agentDir>/sessions/…)
 *     (每次启动新建)
 *
 * 事件 schema(已核实):
 *   - agent_start / agent_settled(本轮彻底结束,含 retry/compaction 都不会再来)
 *   - message_start / message_update(assistantMessageEvent.type === "text_delta",delta 在子字段)/ message_end
 *   - tool_execution_start(toolName, args) / tool_execution_end(toolName, result, isError)
 *
 * 进程内:无子进程。Pi SDK 在 RVA 进程内跑,配置目录用 RVA 专用的 ~/.rva/pi
 * (见 pi-home.ts;models/settings/skills 都从这里发现,不读全局 ~/.pi/agent)。
 */

import {
  createAgentSession,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import type { AgentBridge, AgentEvent, AgentBridgeOptions, AgentUsage } from "./agent-bridge.js";
import { truncate, summarizeArgs, AgentEventPump, contentBlocksText, RESULT_SUMMARY_MAX } from "./agent-utils.js";
import { errMsg } from "../errors.js";
import {
  ensurePiAgentDir,
  listPiModels,
  piModelRef,
  readPiModels,
  setPiDefaultModel,
  splitPiModelRef,
  type PiModelChoices,
} from "./pi-home.js";
import { T } from "../i18n/index.js";

const MODEL_SWITCH_BUSY = T.agent.modelSwitchBusy;

export class PiAgentBridge implements AgentBridge {
  readonly agentName = "Pi";

  private session: AgentSession | null = null;
  /**
   * 在途的 session 创建(warmup 与首条 prompt 并发时共用,防建出两个 session、
   * 后完成者覆盖 this.session/unsub 致订阅泄漏)。
   */
  private sessionPromise: Promise<AgentSession> | null = null;
  /** session.subscribe 返回的取消订阅函数(Dispose 时调用,避免 listener 泄漏到持久 session)。 */
  private unsub?: () => void;
  private readonly cwd: string;
  private readonly model?: string;
  /** 推理强度(可运行时改,已建 session 时同步调 setThinkingLevel)。 */
  private reasoning?: AgentBridgeOptions["reasoning"];

  /** 事件队列:把 Pi 回调事件桥接成 AsyncIterable(共用泵,见 agent-utils)。 */
  private readonly events = new AgentEventPump();
  /** 当前 prompt 是否在跑(prompt 结束后清空)。 */
  private active = false;
  /** 本轮是否被主动 abort(catch 里据此区分用户中止 vs 真实错误,替代宽泛的 /abort/i 正则)。 */
  private aborted = false;
  private disposed = false;

  constructor(opts: AgentBridgeOptions = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.model = opts.model;
    this.reasoning = opts.reasoning;
  }

  /** 懒初始化:首次 prompt 时创建 session(每次 RVA 启动 = 全新 Agent 会话,
   * GPT-Live 范式——前沿模型会话随语音会话创建;进程内多轮连续,跨重启不继承)。 */
  private ensureSession(): Promise<AgentSession> {
    if (this.session) return Promise.resolve(this.session);
    this.sessionPromise ??= this.createSession().finally(() => {
      this.sessionPromise = null;
    });
    return this.sessionPromise;
  }

  private async createSession(): Promise<AgentSession> {
    // reasoning → Pi thinkingLevel(Pi 的 ThinkingLevel 与 RVA 5 档完全一致)。
    const { session } = await createAgentSession({
      cwd: this.cwd,
      agentDir: await ensurePiAgentDir(),
      // Pi SDK 的 model 参数要 Model 对象(1.0.0 复核:`model?: Model<any>`),
      // 传 string 运行时不成立;as never 仅为编译过。装配层目前从不
      // 传 model(Pi 走 ~/.rva/pi/settings.json 默认模型),真要启用时须先经
      // modelRegistry 解析成 Model 对象。
      ...(this.model ? { model: this.model as never } : {}),
      ...(this.reasoning ? { thinkingLevel: this.reasoning } : {}),
    });
    // 创建期间被 dispose:不挂回已 dispose 的 bridge,就地释放。
    if (this.disposed) {
      try {
        session.dispose();
      } catch {
        // 忽略。
      }
      throw new Error(T.agent.disposed("PiAgentBridge"));
    }
    // 订阅事件:归一化后推入队列(保留 unsubscribe,dispose 时显式解绑)。
    this.unsub = session.subscribe((ev) => this.handlePiEvent(ev));
    this.session = session;
    return session;
  }

  async *prompt(text: string): AsyncIterable<AgentEvent> {
    if (this.disposed) throw new Error(T.agent.disposed("PiAgentBridge"));
    if (this.active) throw new Error(T.agent.promptActive);

    // active 先于建 session 置位:建 session(含 extension/skill 发现)期间按 Esc,
    // abort() 据此记下 aborted,建好后直接收尾——此前 active 仍为 false,
    // abort 直接 no-op,任务照跑。
    this.active = true;
    this.aborted = false;
    this.events.reset();
    let session: AgentSession;
    try {
      session = await this.ensureSession();
    } catch (err) {
      this.active = false;
      throw err;
    }
    if (this.aborted) {
      this.active = false;
      this.aborted = false;
      yield { type: "started", agentName: this.agentName };
      yield { type: "aborted" };
      return;
    }

    // 异步驱动 prompt(不 await — prompt 返回 void 且事件走回调)。
    // prompt resolve 即本轮结束,发 settled;中途 abort 发 aborted。
    const done = session
      .prompt(text)
      .then(() => {
        if (this.disposed) return;
        // session.abort() 是 settle 语义:进行中的轮次会**正常 resolve** 而非
        // reject(e2e 实发:工具执行中 abort,read 完成后 prompt 照常 resolve,
        // 取消被误报为"完成")——成功分支同样要认 aborted 标志。
        this.events.enqueue(
          this.aborted ? { type: "aborted" } : { type: "settled" },
        );
      })
      .catch((err: unknown) => {
        if (this.disposed) return;
        // 用 aborted 标志判断是否用户主动中止,而非宽泛的 /abort/i 正则
        // (后者会把 "connection aborted" 等无关错误也当作用户中止,吞掉真实错误)。
        if (this.aborted) {
          this.events.enqueue({ type: "aborted" });
        } else {
          const msg = errMsg(err);
          this.events.enqueue({ type: "error", message: msg });
        }
      })
      .finally(() => {
        this.active = false;
        this.aborted = false;
      });

    // 先发 started。
    yield { type: "started", agentName: this.agentName };

    try {
      yield* this.events.untilTurnEnd();
    } finally {
      await done.catch(() => {});
    }
  }

  abort(): void {
    if (!this.active) return;
    this.aborted = true;
    // session 尚在创建:只记标志,prompt() 建好后据此收尾。
    void this.session?.abort().catch(() => {});
  }

  getUsage(): AgentUsage | undefined {
    if (!this.session) return undefined;
    const usage = this.session.getContextUsage();
    return {
      percent: usage?.percent ?? null,
      contextWindow: usage?.contextWindow ?? this.session.model?.contextWindow ?? 0,
      model: this.session.model?.name,
    };
  }

  setEffort(level: "low" | "medium" | "high" | "xhigh" | "max"): void {
    this.reasoning = level;
    // session 已建则即时生效;否则下次 ensureSession 时用新值。
    if (this.session) {
      try {
        this.session.setThinkingLevel(level);
      } catch {
        // setThinkingLevel 理论上不抛,兜底忽略。
      }
    }
  }

  async listModels(): Promise<PiModelChoices> {
    const session = await this.existingSession();
    if (!session) return readPiModels(this.cwd);
    return listPiModels(
      session.modelRuntime,
      session.settingsManager,
      session.model ? piModelRef(session.model) : undefined,
    );
  }

  async setModel(ref: string): Promise<void> {
    if (this.active) throw new Error(MODEL_SWITCH_BUSY);
    const session = await this.existingSession();
    // await 期间任务可能已经开始:再查一次。
    if (this.active) throw new Error(MODEL_SWITCH_BUSY);
    if (!session) {
      // 会话未建:只改默认,首次建会话时生效。
      await setPiDefaultModel(ref, this.cwd);
      return;
    }
    const parts = splitPiModelRef(ref);
    const model = parts && session.modelRuntime.getModel(...parts);
    if (!model) throw new Error(T.agent.noSuchModel(ref));
    // persist:同时写 ~/.rva/pi/settings.json 默认模型,下次启动沿用。
    await session.setModel(model, { persist: true });
    // Pi 换模型会按模型重算思考档位;RVA 的 /effort 档位优先。
    if (this.reasoning) session.setThinkingLevel(this.reasoning);
  }

  /** 已建或正在建的 session(不触发新建;建失败视为没有)。 */
  private async existingSession(): Promise<AgentSession | null> {
    if (this.session) return this.session;
    return this.sessionPromise ? this.sessionPromise.catch(() => null) : null;
  }

  async warmup(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.ensureSession();
    } catch {
      // 预热失败不致命:首次 prompt 时 ensureSession 会重试。
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // 显式解绑 listener(session 可能被 SessionManager 持久保留,否则 listener 闭包持有 this 永久泄漏)。
    try {
      this.unsub?.();
    } catch {
      // 忽略。
    }
    this.unsub = undefined;
    // 拒绝所有等待者。
    this.events.wakeAll({ type: "settled" });
    try {
      this.session?.dispose();
    } catch {
      // 忽略。
    }
    this.session = null;
  }

  // ── 事件归一化 ──────────────────────────────────────────

  /** 把 Pi 的 AgentSessionEvent 映射为 AgentEvent(0 或多个)。 */
  private handlePiEvent(ev: AgentSessionEvent): void {
    if (this.disposed || !this.active) return;
    const mapped = this.mapPiEvent(ev);
    if (mapped) this.events.enqueue(mapped);
  }

  private mapPiEvent(ev: AgentSessionEvent): AgentEvent | null {
    switch (ev.type) {
      case "agent_start":
        return null; // started 已在 prompt() 入口发,这里忽略。

      case "tool_execution_start": {
        const tool = ev.toolName ?? "unknown";
        const args = ev.args as Record<string, unknown> | undefined;
        return { type: "tool_start", toolName: tool, argsSummary: summarizeArgs(args) };
      }

      case "tool_execution_end": {
        const tool = ev.toolName ?? "unknown";
        const resultSummary = summarizeToolResult(ev.result);
        const diff = extractDiff(ev);
        return {
          type: "tool_end",
          toolName: tool,
          resultSummary,
          ...(diff !== undefined ? { diff } : {}),
          ok: !ev.isError,
        };
      }

      case "message_update": {
        // 流式 token 在 assistantMessageEvent 子字段。
        const delta = ev.assistantMessageEvent as
          | { type?: string; delta?: string; reason?: string }
          | undefined;
        if (!delta) return null;
        if (delta.type === "text_delta" && delta.delta) {
          return { type: "text_delta", delta: delta.delta };
        }
        // aborted 在 message_update 的 error 事件里。
        if (delta.type === "error" && delta.reason === "aborted") {
          return { type: "aborted" };
        }
        return null;
      }

      case "message_end": {
        const msg = ev.message as
          | { content?: Array<{ type: string; text?: string }> }
          | undefined;
        const text = extractText(msg);
        return text ? { type: "message_end", fullText: text } : null;
      }

      case "agent_settled":
        // 真正完全结束。但 prompt() 的 then 也会发 settled,
        // 这里不发,避免重复(prompt().then 是权威来源)。
        return null;

      // extension_error 是 extension 层事件,不在 AgentSessionEvent 联合里。
      // 运行时可能出现但不被类型系统识别,统一在 default 兜底处理。
      default: {
        // 兜底:检查是否是错误类事件(extension_error 等)。
        const anyEv = ev as { type?: string; error?: { message?: string } };
        if (anyEv.type === "extension_error" && anyEv.error?.message) {
          return { type: "error", message: anyEv.error.message };
        }
        // 其他事件(turn_start/end、compaction、queue_update 等)不归一化。
        return null;
      }
    }
  }
}

// ── 参数/结果摘要工具(summarizeArgs / truncate 已移至 agent-utils,各 Bridge 共用) ──────────────



/** 从 tool_execution_end 事件提取 diff(若工具是 edit 且 result 含 diff)。 */
function extractDiff(ev: AgentSessionEvent): string | undefined {
  if (ev.type !== "tool_execution_end") return undefined;
  // Pi 的 tool_execution_end.result 结构(探针实证):{ content[], details }。
  //   - edit 工具:details 是 EditToolDetails { diff, patch, firstChangedLine },
  //     diff 为 display-oriented diff(带 +/- 行)——这是权威来源。
  //   - write 工具:details 为 undefined(新建无 diff,符合 SDK 设计)。
  const result = ev.result as
    | {
        diff?: string;
        details?: { diff?: string; patch?: string };
        content?: Array<{ text?: string }>;
      }
    | undefined;
  if (!result) return undefined;
  // 1. edit 工具的 EditToolDetails.diff(权威)。
  if (result.details?.diff) return result.details.diff;
  // 2. 顶层 diff(个别工具可能直接放这里)。
  if (typeof result.diff === "string" && result.diff) return result.diff;
  // 3. 兜底:result.content[] 里 @@ 起的 unified diff(防御性,实际 edit 走 details)。
  if (Array.isArray(result.content)) {
    const text = result.content
      .map((c) => c?.text ?? "")
      .join("");
    const idx = text.indexOf("@@");
    if (idx >= 0) return text.slice(idx);
  }
  return undefined;
}

/** 把工具结果摘要成短字符串。 */
function summarizeToolResult(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return truncate(result, RESULT_SUMMARY_MAX);
  const r = result as {
    content?: Array<{ text?: string }>;
    message?: string;
    error?: string;
  };
  if (Array.isArray(r.content)) {
    const text = contentBlocksText(r.content);
    if (text) return truncate(text, RESULT_SUMMARY_MAX);
  }
  if (typeof r.message === "string") return truncate(r.message, RESULT_SUMMARY_MAX);
  if (typeof r.error === "string") return truncate(r.error, RESULT_SUMMARY_MAX);
  return truncate(JSON.stringify(result), RESULT_SUMMARY_MAX);
}

/** 从 message.content[] 提取 assistant 文本。 */
function extractText(
  msg?: { content?: Array<{ type: string; text?: string }> },
): string {
  if (!msg?.content) return "";
  return msg.content
    .filter((c) => c.type === "text" && c.text)
    .map((c) => c.text!)
    .join("");
}
