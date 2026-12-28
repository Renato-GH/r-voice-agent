/**
 * SessionTimeline — LLM 层统一会话时间线(GPT-Live 范式的"单一会话状态")。
 *
 * ⚠️ 产品核心不变量:
 * LLM 层必须是"单一整体"——感知一切:用户输入(语音/文字同源)、Agent 执行结果、
 * 自己播报过什么。所有环节读写这一条时间线,理解层每次调用带上历史,
 * 让它像 GPT-Live 的语音模型一样"记得整个通话"。任何重构不得把 LLM 层拆散回
 * 各自独立的无状态调用(曾两度退化:重构误删中间 LLM 层 → 每轮失忆;
 * 斜杠拦截点放错 → 命令被 LLM 当闲聊吞掉)。
 *
 * 会话管理对齐 Step-Realtime-CLI 的 session 设计:
 *   - JSONL 落盘:每条消息追加写;压缩时全量原子重写(write-then-rename);
 *     进程退出不丢失,启动加载续聊,/clear 截断
 *   - 窗口管理 = 摘要压缩(不滑窗丢弃、不单条截断):消息数达到阈值时,
 *     旧消息由注入的 summarize 回调(生产 = step-3.7-flash,一模型多用)
 *     压成一条摘要保留在开头;压缩异步执行、失败不影响主流程
 *
 * 写入原则(记录"用户实际收到/说出的是什么"):
 *   - 用户输入:记原文(非理解层改写后的任务描述),语音/文字同源
 *   - RVA 播报:语音模式记摘要(用户听到的是摘要,不是 Agent 原文);
 *     文本模式记完整回复
 *   - 转 Agent / 理解层降级:记一句自然语言事件;斜杠命令不进时间线
 *
 * 写入时序:understand() 返回后才 pushUser 当前句——history 参数是
 * "之前的历史",当前句由 chat() 自身作为 user 消息传入,先 push 会重复。
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { A } from "../i18n/assistant.js";
import type { ChatMessage } from "../voice/stepfun/llm.js";

/** 压缩触发阈值:消息总数(含已有摘要条)≥ 此值时触发(沿用 Step-Realtime-CLI 默认 24)。 */
const COMPACT_THRESHOLD = 24;
/** 压缩后保留最近 N 条原文(Step-Realtime-CLI 默认 6)。 */
const COMPACT_KEEP_RECENT = 6;
/** 摘要消息前缀(识别 + 提示模型这是历史摘要)。 */
const SUMMARY_PREFIX = A.summaryPrefix;

/** 时间线条目(内存 + 落盘格式;ts/compacted 随 JSONL 持久化)。 */
export interface TimelineEntry {
  role: "user" | "assistant";
  content: string;
  /** 写入时间戳(ms)。 */
  ts: number;
  /** 压缩产生的摘要条(非用户/RVA 的真实话语)。 */
  compacted?: boolean;
}

/**
 * 订阅事件:时间线是唯一事实源,屏幕显示是它的投影。
 * display 覆写屏幕文本(机制保留);用户行一律显示原话,
 * Agent 分支不再用 display 覆写——理解后的任务以可见转交事件行呈现。
 * silent = 只记账不渲染(Agent 回复已由事件流流式渲染,时间线只负责让模型记住)。
 */
export interface TimelineEvent {
  kind: "append" | "clear";
  role: "user" | "assistant";
  /** 权威内容(落盘 + 喂模型)。 */
  content: string;
  /** 屏幕投影覆写;缺省 = content。 */
  display?: string;
  /** 只写入不渲染。 */
  silent?: boolean;
  ts: number;
}

export interface PushOptions {
  /** 屏幕投影覆写(机制保留;用户行默认显示原话,当前无覆写调用方)。 */
  display?: string;
  /** 只写入时间线与落盘,不触发屏幕渲染。 */
  silent?: boolean;
}

export type TimelineListener = (event: TimelineEvent) => void;

export interface SessionTimelineOptions {
  /** JSONL 落盘路径(如 ~/.rva/session.jsonl)。 */
  path: string;
  /**
   * 压缩器:把旧消息压成一段摘要文本。生产实现用 step-3.7-flash(cli.ts 注入),
   * 测试可注入假实现;缺省 = 不压缩(历史只增不减)。
   */
  summarize?: (messages: ChatMessage[]) => Promise<string>;
}

export class SessionTimeline {
  private messages: TimelineEntry[] = [];
  private readonly path: string;
  private readonly summarize?: (messages: ChatMessage[]) => Promise<string>;
  /** 压缩重入 guard:fire-and-forget,完成后才能再次触发。 */
  private compactionInFlight = false;
  /**
   * 会话代数(/clear 自增):在途压缩 await summarize 期间若发生 clear,
   * 恢复后按代数放弃写回——否则旧对话会以摘要条的形式"复活"进已清空的
   * 会话并落盘(2026-08-31 发现的真实竞态)。
   */
  private generation = 0;
  private readonly listeners = new Set<TimelineListener>();

  constructor(opts: SessionTimelineOptions) {
    this.path = opts.path;
    this.summarize = opts.summarize;
    this.load();
  }

  /**
   * 订阅时间线事件(渲染层投影)。监听器同步调用(push 内联触发),
   * 返回取消订阅函数。
   */
  subscribe(listener: TimelineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: TimelineEvent): void {
    for (const l of this.listeners) l(event);
  }

  /** 当前消息数(含摘要条;启动续接提示用)。 */
  get size(): number {
    return this.messages.length;
  }

  /**
   * 供理解层/影子回放读取的历史视图(剥离 ts/compacted 元数据,只留
   * role+content)。返回窄角色类型——时间线永不产 system 条目,宽类型
   * (ChatMessage)的消费方照常接受(协变)。
   */
  view(): Array<{ role: "user" | "assistant"; content: string }> {
    return this.messages.map(({ role, content }) => ({ role, content }));
  }

  /** 用户输入(语音/文字同源,原文;屏幕同样显示原文)。display 可覆写屏幕显示。 */
  pushUser(content: string, opts?: PushOptions): void {
    this.push("user", content, opts);
  }

  /** RVA 的回复/播报(用户实际收到的内容)。 */
  pushAssistant(content: string, opts?: PushOptions): void {
    this.push("assistant", content, opts);
  }

  /** 系统事件(转 Agent、理解层降级等),以 assistant 角色记自然语言。 */
  pushEvent(content: string, opts?: PushOptions): void {
    this.push("assistant", content, opts);
  }

  /** 清空会话(/clear):内存 + 落盘文件一起截断,并广播 clear 事件(渲染层清屏)。 */
  clear(): void {
    this.generation++;
    this.messages = [];
    try {
      writeFileSync(this.path, "");
    } catch {
      // 落盘失败不影响内存语义。
    }
    this.emit({ kind: "clear", role: "assistant", content: "", ts: Date.now() });
  }

  // ── 内部 ──────────────────────────────────────────────

  private push(role: "user" | "assistant", content: string, opts?: PushOptions): void {
    const trimmed = content.trim();
    if (!trimmed) return;
    const entry: TimelineEntry = { role, content: trimmed, ts: Date.now() };
    this.messages.push(entry);
    this.persistAppend(entry);
    this.emit({
      kind: "append",
      role,
      content: trimmed,
      ...(opts?.display !== undefined ? { display: opts.display } : {}),
      ...(opts?.silent ? { silent: true } : {}),
      ts: entry.ts,
    });
    void this.maybeCompact();
  }

  /** 启动时从 JSONL 恢复(同步读;坏行跳过,不阻塞启动)。 */
  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch {
      return; // 文件不存在 = 新会话。
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Partial<TimelineEntry>;
        if ((e.role === "user" || e.role === "assistant") && typeof e.content === "string" && e.content) {
          this.messages.push({
            role: e.role,
            content: e.content,
            ts: typeof e.ts === "number" ? e.ts : 0,
            ...(e.compacted ? { compacted: true } : {}),
          });
        }
      } catch {
        // 坏行(半写/手改损坏)跳过。
      }
    }
  }

  private persistAppend(entry: TimelineEntry): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, JSON.stringify(entry) + "\n");
    } catch {
      // 落盘失败不阻塞对话(内存时间线仍完整,仅退出后丢失本轮)。
    }
  }

  /** 压缩后全量重写(原子:写临时文件 → rename,读方永远看到完整文件)。 */
  private persistRewrite(): void {
    try {
      const body = this.messages.map((e) => JSON.stringify(e)).join("\n") + "\n";
      const tmp = this.path + ".tmp";
      writeFileSync(tmp, body);
      renameSync(tmp, this.path);
    } catch {
      // 重写失败:内存已是压缩后状态,文件保持旧全文(下次压缩再重写)。
    }
  }

  /**
   * 摘要压缩(异步 fire-and-forget):消息数 ≥ 阈值时,把旧消息压成一条摘要,
   * 保留最近 N 条原文。压缩期间新到达的消息不进摘要(按对象引用识别),
   * 完成时与摘要条合并重写。失败静默放弃,下次触发重试。
   */
  private async maybeCompact(): Promise<void> {
    if (!this.summarize || this.compactionInFlight) return;
    if (this.messages.length < COMPACT_THRESHOLD) return;
    this.compactionInFlight = true;
    const gen = this.generation;
    try {
      // 快照待压部分(最近 KEEP 条之外的全部,含上一轮摘要条 → 滚动合并)。
      const oldEntries = this.messages.slice(0, -COMPACT_KEEP_RECENT);
      const oldSet = new Set(oldEntries);
      const summary = await this.summarize(oldEntries.map(({ role, content }) => ({ role, content })));
      // 压缩期间被 /clear:放弃写回(摘要条会把已清空的旧对话复活进内存与落盘)。
      if (gen !== this.generation) return;
      const summaryEntry: TimelineEntry = {
        role: "assistant",
        content: `${SUMMARY_PREFIX} ${summary.trim()}`,
        ts: Date.now(),
        compacted: true,
      };
      // 用最新数组合并:压缩期间新 push 的条目(不在快照里)原样保留。
      this.messages = [summaryEntry, ...this.messages.filter((m) => !oldSet.has(m))];
      this.persistRewrite();
    } catch {
      // 压缩失败:保留原文,不改动任何状态。
    } finally {
      this.compactionInFlight = false;
    }
  }
}
