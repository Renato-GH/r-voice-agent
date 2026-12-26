/**
 * Agent 工具函数(各 Bridge 共用)。
 *
 * 放在本中立模块,避免某个具体 Bridge(如 Claude)从另一个 Bridge(如 Pi)
 * 反向 import 共用工具 —— 那会让两个后端实现互相耦合,移除/重构其中一个会牵连另一个。
 */

import type { AgentEvent } from "./agent-bridge.js";

/**
 * Bridge 共用事件泵:SDK 回调事件 → AsyncIterable 的队列 + 等待者桥接。
 * (此前 Pi/Claude 两个 bridge 各持一份逐字同构实现,
 * 修队列 bug(如 dispose 唤醒等待者)要同步改两处。)
 */
export class AgentEventPump {
  private queue: AgentEvent[] = [];
  private waiters: Array<(ev: AgentEvent) => void> = [];

  /** 推入事件;有等待者直接交付,否则入队。 */
  enqueue(ev: AgentEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(ev);
    else this.queue.push(ev);
  }

  /** 取一个事件;空队列时挂起等待。 */
  take(): Promise<AgentEvent> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift()!);
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** 轮次开始重置:丢弃上一轮结束后可能 push 的残留事件与等待者。 */
  reset(): void {
    this.queue = [];
    this.waiters = [];
  }

  /** 逐个交出本轮事件,交出终止事件(settled/aborted/error)后结束。两个 bridge 的 prompt 共用。 */
  async *untilTurnEnd(): AsyncGenerator<AgentEvent> {
    while (true) {
      const ev = await this.take();
      yield ev;
      if (ev.type === "settled" || ev.type === "aborted" || ev.type === "error") return;
    }
  }

  /** dispose:以终止事件唤醒全部挂起的等待者。 */
  wakeAll(ev: AgentEvent): void {
    for (const waiter of this.waiters) waiter(ev);
    this.waiters = [];
  }
}

/** 工具结果摘要的显示上限(字符;两个 bridge 共用)。 */
export const RESULT_SUMMARY_MAX = 120;

/** 工具结果 content 块(字符串或 {text})拼接成一段文本(去首尾空白,不截断)。 */
export function contentBlocksText(blocks: ReadonlyArray<{ text?: string } | string>): string {
  return blocks
    .map((c) => (typeof c === "string" ? c : c?.text ?? ""))
    .join("")
    .trim();
}

/** 截断字符串到 max 字符(先单行化再加省略号),用于界面摘要显示。 */
export function truncate(s: string, max: number): string {
  const single = s.replace(/\n/g, " ");
  return single.length > max ? single.slice(0, max) + "…" : single;
}

/** 把工具参数对象摘要成短字符串(优先 command/path/pattern 等关键字段,再退到首个字符串值)。 */
export function summarizeArgs(args?: Record<string, unknown>): string {
  if (!args) return "";
  const cmd = args.command as string | undefined;
  if (cmd) return truncate(cmd, 80);
  const path = (args.path ?? args.file_path ?? args.filePath) as
    | string
    | undefined;
  if (path) return truncate(path, 80);
  const pattern = (args.pattern ?? args.query) as string | undefined;
  if (pattern) return truncate(pattern, 80);
  for (const v of Object.values(args)) {
    if (typeof v === "string") return truncate(v, 80);
  }
  return "";
}
