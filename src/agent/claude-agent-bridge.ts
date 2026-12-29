/**
 * ClaudeAgentBridge — 用 Claude Agent SDK 接入 Claude Code,实现 AgentBridge。
 *
 * 连接模式(streaming 常驻,2026-08-30 重构):
 *   query({ prompt: AsyncIterable<SDKUserMessage> }) 建立 streaming 会话,
 *   claude 子进程整个 RVA 会话常驻——多轮不重启进程(首条快,可预热),
 *   且控制方法 getContextUsage()/interrupt() 可用。
 *   (此前单 prompt 模式每轮 spawn 新进程,SDK 在该模式下不支持控制方法,
 *   底栏上下文用量一直 —/—,即本次修复的 bug;SDK 类型注明控制方法
 *   "only supported when streaming input/output is used"。)
 *
 * 生命周期:bridge 生命周期 = Agent 会话生命周期——常驻连接 = 进程内
 * 多轮连续,跨重启不继承(新 bridge = 新会话)。effort 单一来源 =
 * applyFlagSettings({effortLevel})(SDK 官方 mid-session 接口,streaming
 * 模式专属):建连接与运行时切换都走它,不传 Options.effort,连接不重建
 * ——实测(2026-09-10,GLM 代理):flag 层覆盖 Options.effort;query()
 * 返回后立即调用会被 SDK 排队到 CLI 就绪;运行中调用不打断本轮任务;
 * 'max' 被接受(session-scoped)。此前「closeQuery + resume 重建」的
 * 自创权宜(2026-08-30)与轮末 pendingEffortRebuild 机制随之移除。
 *
 * 事件 schema(已核实 @anthropic-ai/claude-agent-sdk):
 *   - system(subtype: 'init') → 捕获 session_id(不映射为事件,started 由 prompt 入口发)
 *   - system(subtype: 'api_retry') → 认证/计费类错误立即 error 收尾并关连接(不等 CLI 重试完)
 *   - assistant(content[] 含 tool_use / text) → tool_start / message_end
 *   - user(content[] 含 tool_result) → tool_end
 *   - stream_event(text_delta / thinking_delta) → text_delta / thinking_delta
 *   - result(is_error) → settled / error(每轮一条,流不关闭;interrupt 后 → aborted)
 */

import {
  query,
  type Options,
  type Query,
  type SDKAPIRetryMessage,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { AgentBridge, AgentEvent, AgentBridgeOptions, AgentUsage } from "./agent-bridge.js";
import { summarizeArgs, truncate, AgentEventPump, contentBlocksText, RESULT_SUMMARY_MAX } from "./agent-utils.js";
import { voiceLog } from "../logging/voice-log.js";
import { T } from "../i18n/index.js";

/** 认证失败兜底匹配:token 过期/未登录时,SDK 偶发 is_error=false 但 result 文本含这些短语。
 *  窄匹配明确的登录/鉴权失败短语,避免误伤合法 Agent 回复。 */
const AUTH_FAILURE_RE =
  /not logged in|please run .*\/login|未登录|请先登录|认证失败|invalid api key|unauthor/i;

/**
 * 重试也不会好的 API 错误(SDK api_retry 的 error 字段):CLI 对 401 等照样指数退避重试
 * 10 次,实测错误 token 要约 3 分钟才报错,期间界面毫无反馈。遇到即收尾本轮。
 */
const FATAL_API_ERRORS: Partial<Record<string, { title: string; hint: string }>> = {
  authentication_failed: {
    title: T.agent.claudeAuthTitle,
    hint: T.agent.claudeAuthHint,
  },
  billing_error: { title: T.agent.claudeBillingTitle, hint: T.agent.claudeBillingHint },
};

/** abort 兜底:interrupt() 后等 result 的上限,超时手动终结本轮(防 UI 卡死)。 */
const INTERRUPT_FALLBACK_MS = 1500;

/** 任务文本是否会被 Claude CLI 误解析:开头斜杠命令,或含 `@path`/`@server:resource` 提及。 */
export function needsVerbatimDelivery(text: string): boolean {
  return /^\s*\//.test(text) || /(^|\s)@\S/.test(text);
}

export class ClaudeAgentBridge implements AgentBridge {
  readonly agentName = "Claude Code";

  private readonly cwd: string;
  private readonly model?: string;
  /** 推理强度(单一来源:记账值;建连与 setEffort 时经 applyFlagSettings 应用)。 */
  private reasoning?: AgentBridgeOptions["reasoning"];
  /** 持久会话 ID(连接意外死亡后重建时 resume,保持上下文连续)。 */
  private sessionId: string | undefined;
  /** 常驻 streaming query(= claude 子进程连接;dispose 或进程死亡时关闭)。 */
  private convo: Query | null = null;
  /** 当前 prompt 是否在跑(单飞:并发 prompt 会打乱轮次事件分发)。 */
  private active = false;
  /** 本轮是否被主动 abort(result 事件据此发 aborted 而非 settled)。 */
  private interrupted = false;
  /**
   * 已由兜底计时器合成 aborted 收尾、但 CLI 的 result 还没到的轮次数。CLI 按序
   * 处理输入,这些轮次的迟到消息(含 result)必先于下一轮的任何消息到达,故
   * 计数 >0 期间的消息一律丢弃,遇 result 减一——此前迟到 result 被当成新一轮的
   * settled,新任务瞬间 done、真实输出错位到再下一轮。
   */
  private staleTurns = 0;
  /** 本轮 result 已到(兜底计时器据此不误把已正常收尾的轮次记成 stale)。 */
  private turnResultSeen = false;
  /**
   * 上一次 applyFlagSettings 失败且连接未死:此时记账值与连接实际档位脱节,
   * 同值 setEffort 不得被早退守卫挡住(要重试;验证代理 2026-09-10 指出的
   * 「记账未应用」缝隙)。连接死亡重建/应用成功都会重置。
   */
  private effortApplyFailed = false;
  private disposed = false;

  // streaming 输入流 plumbing:prompt() push 用户消息,AsyncIterable 源交给 query。
  private inputQueue: SDKUserMessage[] = [];
  private inputWaiters: Array<(r: IteratorResult<SDKUserMessage>) => void> = [];

  // 输出事件队列(常驻消费循环 → 当前活跃轮次的 prompt 生成器;共用泵,见 agent-utils)。
  private readonly events = new AgentEventPump();

  constructor(opts: AgentBridgeOptions = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.model = opts.model;
    this.reasoning = opts.reasoning;
  }

  async *prompt(text: string): AsyncIterable<AgentEvent> {
    if (this.disposed) throw new Error(T.agent.disposed("ClaudeAgentBridge"));
    if (this.active) throw new Error(T.agent.promptActive);

    this.ensureQuery();
    this.active = true;
    this.interrupted = false;
    this.turnResultSeen = false;
    // 轮次开始清队列:上一轮结束后消费循环可能 push 过残留事件(如延迟的 status)。
    this.events.reset();

    this.pushInput({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      // 委派任务文本由理解层/语音模型组装,不是用户在 Claude 里亲手敲的:开头 `/`
      // 会被 CLI 当斜杠命令派发、`@x` 会被展开成文件引用。仅这类有风险的文本
      // 逐条标 client_composed 原样交付(SDK 0.3.280);不开全局 verbatimPrompts——
      // 它会让每轮首 prompt 缺 skills 列表/嵌套 CLAUDE.md 等上下文。
      ...(needsVerbatimDelivery(text) ? { client_composed: true as const } : {}),
    });

    yield { type: "started", agentName: this.agentName };
    try {
      yield* this.events.untilTurnEnd();
    } finally {
      this.active = false;
    }
  }

  abort(): void {
    if (!this.convo || !this.active) return;
    this.interrupted = true;
    void this.convo.interrupt().catch(() => {
      // interrupt 失败(进程已死等):靠下方兜底计时器终结本轮。
    });
    // 兜底:interrupt 正常会触发 result 消息;若进程异常没发,超时手动终结,
    // 防 prompt 生成器永久挂起(单 prompt 时代 abortController 是硬杀,无此风险)。
    const timer = setTimeout(() => {
      if (this.interrupted && this.active && !this.turnResultSeen) {
        this.staleTurns++;
        this.events.enqueue({ type: "aborted" });
      }
    }, INTERRUPT_FALLBACK_MS);
    timer.unref?.();
  }

  async getUsage(): Promise<AgentUsage | undefined> {
    const convo = this.convo;
    if (!convo) return undefined;
    try {
      const usage = await convo.getContextUsage();
      return {
        percent: usage.percentage,
        contextWindow: usage.maxTokens,
        model: usage.model,
      };
    } catch {
      return undefined;
    }
  }

  setEffort(level: "low" | "medium" | "high" | "xhigh" | "max"): void {
    // 同值守卫挡重复 IPC;但上次应用失败时记账值与连接实际档位脱节,须重试。
    if (this.reasoning === level && !this.effortApplyFailed) return;
    this.reasoning = level;
    // mid-session 官方接口,连接不重建(「不打断任务、上下文不丢」保持,
    // 且不再有重建窗口的 getUsage undefined):运行中调用安全不打断本轮
    // (实测 2026-09-10),新档位对后续请求生效。
    const convo = this.convo;
    if (!convo || this.disposed) return; // 未建连:记账即可,ensureQuery 建连时应用
    this.applyEffort(convo);
  }

  /** 预热:提前建立常驻连接(spawn claude 子进程),首条 prompt 不再慢。 */
  async warmup(): Promise<void> {
    if (this.disposed) return;
    try {
      this.ensureQuery();
    } catch {
      // 预热失败不致命:首次 prompt 时 ensureQuery 会重试建立。
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closeQuery();
    // 拒绝所有等待者。
    this.events.wakeAll({ type: "settled" });
    // 会话持久化在 ~/.claude/projects,无需显式保存。
  }

  // ── 常驻连接管理 ────────────────────────────────────────

  /** 建立常驻 streaming 连接(幂等,同步返回——spawn 由 SDK 内部异步驱动)。 */
  private ensureQuery(): Query {
    if (this.convo) return this.convo;
    const options: Options = {
      cwd: this.cwd,
      // 继承用户已配置的 Claude Code 设置(~/.claude),不传 model 即用用户默认。
      ...(this.model ? { model: this.model } : {}),
      ...(this.sessionId ? { resume: this.sessionId } : {}),
      // effort 单一来源:不传 Options.effort(flag 层覆盖 CLI flag,实测
      // 2026-09-10)——初始档位在建连后经 applyFlagSettings 应用。
      // 语音场景无人值守,没有人逐条确认:由 Claude Code 的安全检查判断每个操作放不放行。
      // 不用 acceptEdits:SDK 0.3.347 起它会拒绝带中文、`$`、换行的命令(没有 canUseTool 可问)。
      permissionMode: "auto",
      // 拿到流式文本增量,实现非盲盒实时显示。
      includePartialMessages: true,
    };
    const convo = query({ prompt: this.inputIterable(), options });
    this.convo = convo;
    this.startConsumeLoop(convo);
    // 初始档位:query() 返回后立即调用安全——SDK 把 control request 排队到
    // CLI 就绪(实测 2026-09-10);warmup 与首条 prompt 路径都经此处,
    // 连接意外死亡重建(resume)时同样按记账值重新应用。
    this.applyEffort(convo);
    return convo;
  }

  /**
   * 把记账档位应用到指定连接。失败不致命,但置 effortApplyFailed——若连接
   * 仍存活(如 CLI 对该值返回 error verdict),同值 setEffort 需能重试,
   * 否则记账值与实际档位脱节会被同值守卫锁死(UI 已显示新档)。
   */
  private applyEffort(convo: Query): void {
    if (!this.reasoning) return;
    this.effortApplyFailed = false;
    void convo.applyFlagSettings({ effortLevel: this.reasoning }).catch(() => {
      // 应用失败(进程已死等):消费循环会作废旧连接,下次 ensureQuery 重建
      // 时按记账值应用;连接仍存活的场景由 effortApplyFailed 让后续重试。
      this.effortApplyFailed = true;
    });
  }

  /** 关闭常驻连接(消费循环随迭代器终结自然退出;唤醒挂起的输入等待者防泄漏)。 */
  private closeQuery(): void {
    const convo = this.convo;
    this.convo = null;
    this.staleTurns = 0; // 旧连接的迟到消息不会再来
    this.inputQueue = [];
    for (const w of this.inputWaiters) w({ value: undefined, done: true });
    this.inputWaiters = [];
    try {
      convo?.close();
    } catch {
      // 忽略:进程可能已退出。
    }
  }

  /** streaming 输入源:prompt() push 的用户消息从此流出(永不 done,直到 close)。 */
  private inputIterable(): AsyncIterable<SDKUserMessage> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<SDKUserMessage>> => {
          const queued = this.inputQueue.shift();
          if (queued) return Promise.resolve({ value: queued, done: false });
          return new Promise((resolve) => this.inputWaiters.push(resolve));
        },
      }),
    };
  }

  /** 常驻消费循环:SDK 消息映射后分发给当前活跃轮次(init 顺带捕获 sessionId)。 */
  private startConsumeLoop(convo: Query): void {
    void (async () => {
      try {
        for await (const msg of convo) {
          if (msg.type === "system" && msg.subtype === "init") {
            this.sessionId = msg.session_id;
          }
          // api_retry 先于迟到消息过滤:Esc 兜底已合成收尾(staleTurns>0)时,CLI 可能还在为那一轮
          // 重试 401,丢掉它连接就不会关,下一轮排在重试后面又是几分钟没反应。
          if (msg.type === "system" && msg.subtype === "api_retry") {
            this.onApiRetry(convo, msg);
            continue;
          }
          if (this.convo === convo && this.staleTurns > 0) {
            if (msg.type === "result") this.staleTurns--;
            continue; // 已合成收尾的旧轮次迟到消息(见 staleTurns 注释)
          }
          if (msg.type === "result") this.turnResultSeen = true;
          for (const ev of this.mapClaudeEvent(msg)) this.events.enqueue(ev);
        }
      } catch {
        this.onConnectionEnded(convo, T.agent.claudeDisconnected);
        return;
      }
      // 迭代器正常结束:主动 close 时 this.convo 已先置 null/换新,恒等比较不误伤;
      // 仍是当前连接 = 子进程自行退出(exit 0)——此前无终止事件,活跃轮次永久
      // 挂起,死连接也不作废。
      this.onConnectionEnded(convo, T.agent.claudeEnded);
    })();
  }

  /**
   * API 请求失败、CLI 准备重试。认证/计费类错误重试无用:活跃轮次立即 error 收尾,
   * 并关掉连接——这是停掉 CLI 剩余重试最干净的办法,不留迟到消息;下一轮按 sessionId
   * resume 重建。其余错误(限流、5xx)交给 CLI 照常重试。
   */
  private onApiRetry(convo: Query, msg: SDKAPIRetryMessage): void {
    voiceLog("claude", "api_retry", { attempt: msg.attempt, status: msg.error_status, error: msg.error });
    const fatal = FATAL_API_ERRORS[msg.error];
    if (!fatal || this.convo !== convo) return;
    if (this.active && !this.disposed) {
      const status = msg.error_status ? `(HTTP ${msg.error_status})` : "";
      this.events.enqueue({ type: "error", message: `${fatal.title}${status}:${fatal.hint}` });
    }
    this.closeQuery();
  }

  /**
   * 连接死亡收尾:活跃轮次发 error 终结;空闲则静默(等 dispose / 下次重建)。
   * 死连接不可复用(输入泵已退出,复用会让 pushInput 无人消费、take 永久等待):
   * closeQuery()/dispose() 主动关闭时 this.convo 已先置 null 或已换新实例,
   * 恒等比较不会误伤。
   */
  private onConnectionEnded(convo: Query, message: string): void {
    if (this.convo !== convo) return;
    this.convo = null;
    this.staleTurns = 0;
    if (this.active && !this.disposed) {
      this.events.enqueue({ type: "error", message });
    }
  }

  // ── 轮次事件队列 ────────────────────────────────────────

  private pushInput(msg: SDKUserMessage): void {
    const waiter = this.inputWaiters.shift();
    if (waiter) waiter({ value: msg, done: false });
    else this.inputQueue.push(msg);
  }

  // ── 事件归一化 ──────────────────────────────────────────

  /** 把一个 SDKMessage 映射为 0~N 个 AgentEvent。 */
  private mapClaudeEvent(msg: SDKMessage): AgentEvent[] {
    switch (msg.type) {
      case "system": {
        // init 只捕获 sessionId(startConsumeLoop 已处理),started 由 prompt 入口发。
        return [];
      }

      case "assistant": {
        // content[] 可能含 tool_use 和 text 块。
        const content = (msg as {
          message?: { content?: unknown };
        }).message?.content as Array<Record<string, unknown>> | undefined;
        if (!Array.isArray(content)) return [];

        const events: AgentEvent[] = [];
        for (const block of content) {
          if (block.type === "tool_use") {
            const tool = (block.name as string) ?? "unknown";
            const argsSummary = summarizeArgs(
              block.input as Record<string, unknown> | undefined,
            );
            events.push({ type: "tool_start", toolName: tool, argsSummary });
          } else if (block.type === "text" && typeof block.text === "string") {
            events.push({ type: "message_end", fullText: block.text as string });
          }
        }
        return events;
      }

      case "user": {
        // tool_result 在 user 角色的 content[] 里。
        const content = (msg as {
          message?: { content?: unknown };
        }).message?.content as Array<Record<string, unknown>> | undefined;
        if (!Array.isArray(content)) return [];
        const events: AgentEvent[] = [];
        for (const block of content) {
          if (block.type === "tool_result") {
            const ok = block.is_error !== true;
            const resultSummary = summarizeToolResultBlock(block);
            events.push({
              type: "tool_end",
              toolName: "",
              resultSummary,
              ok,
            });
          }
        }
        return events;
      }

      case "result": {
        // 每轮一条(result 到 = 本轮结束,流不关闭)。
        if (this.interrupted) {
          return [{ type: "aborted" }];
        }
        if ((msg as { is_error?: boolean }).is_error === true) {
          // errors[] 常为空,回落 result 文本(如 "Not logged in")——否则只能报笼统错误。
          const m = msg as { errors?: string[]; result?: string };
          const errMsg = m.errors?.[0] || m.result?.trim() || T.agent.claudeFailed;
          // auto 模式的安全检查没跑成(端点不支持 / 请求失败):操作一条都没执行。原文让人「换权限模式」,
          // RVA 没有这个选项,换成能照做的说法。
          if (errMsg.includes("[auto_mode_unchecked]")) {
            voiceLog("claude", "auto_mode_unchecked", { message: errMsg });
            return [{ type: "error", message: T.agent.claudeUnchecked }];
          }
          return [{ type: "error", message: errMsg }];
        }
        // 兜底:认证失败时 SDK 偶发 is_error=false 但 result 文本为登录提示,
        // 误判 settled 会导致假成功(语音模式还会因此卡死)。窄匹配明确短语。
        const resultText = (msg as { result?: string }).result ?? "";
        if (AUTH_FAILURE_RE.test(resultText)) {
          return [
            {
              type: "error",
              message:
                T.agent.claudeAuthCheck,
            },
          ];
        }
        return [{ type: "settled" }];
      }

      case "stream_event": {
        // includePartialMessages 时 SDK 透传 Anthropic streaming 事件。
        const evt = (msg as {
          event?: { type?: string; delta?: { type?: string; text?: string; thinking?: string } };
        }).event;
        if (evt?.type !== "content_block_delta" || !evt.delta) return [];
        // 文本增量 → 逐字流式(与 Pi 一致;否则只在 message_end 整块出现,长回复期间界面静止)。
        if (evt.delta.type === "text_delta" && evt.delta.text) {
          return [{ type: "text_delta", delta: evt.delta.text }];
        }
        // 思考增量 → thinking_delta(暗色显示);否则 extended thinking 期间界面完全静止。
        // Anthropic 协议思考增量字段是 delta.thinking(非 text)。
        if (evt.delta.type === "thinking_delta" && evt.delta.thinking) {
          return [{ type: "thinking_delta", delta: evt.delta.thinking }];
        }
        return [];
      }

      default:
        // status、control 等暂不归一化。
        return [];
    }
  }
}

/** 把 Claude 的 tool_result content 块摘要成短字符串。 */
function summarizeToolResultBlock(block: Record<string, unknown>): string {
  const content = block.content as
    | Array<{ text?: string } | string>
    | string
    | undefined;
  if (typeof content === "string") return truncate(content, RESULT_SUMMARY_MAX);
  if (Array.isArray(content)) {
    const text = contentBlocksText(content);
    if (text) return truncate(text, RESULT_SUMMARY_MAX);
  }
  return "";
}
