/**
 * TaskRunner — 装配层后台任务管理器(委派不阻塞对话)。
 *
 * runAgent 的事件循环从 cli.ts 迁入:prompt 事件流照旧转发渲染层(非盲盒
 * 特性不变),但不再阻塞语音——任务后台跑,语音全程在线(闲聊/进度问答/
 * 口头取消),完成后回调装配层做播报与时间线记录。
 *
 * 对齐 Step-Realtime-CLI(session.ts registerTask / coding-bridge.ts):
 *   - 单任务限制:in-flight 时再 start 返回 false(调用方负责提示),
 *     对应 Step-Realtime-CLI registerTask 的 throw
 *   - abort 竞速兜底:abort 后 ABORT_SETTLE_MS 内 bridge 事件流不来
 *     aborted 事件则强制收尾释放任务槽(Step-Realtime-CLI Promise.race 的理由:子进程
 *     可能 linger,不兜底则"取消看起来没生效"且新任务永远无法启动)
 *   - interrupted 跳过 onComplete(Step-Realtime-CLI session.ts:取消已有自己的
 *     用户反馈通道——语音 [[CANCEL]] 路径已回复"已取消",再自动播报会重复),
 *     只走 onInterrupted 让装配层记时间线(不播报)
 *   - 状态快照:供理解层权威注入(buildStatusInstruction)与底栏任务指示
 */

import type { AgentBridge, AgentEvent } from "./agent-bridge.js";
import { voiceLog } from "../logging/voice-log.js";
import { errMsg } from "../errors.js";
import { A } from "../i18n/assistant.js";
import { LANG } from "../i18n/index.js";

/**
 * 委派任务执行 prompt:①头部钉定工作目录(任务文本是无路径的语音原话,claude 对「创建一个文件」自选了 ~/smoke.txt
 * 绝对路径);②官方「语音对话上下文」模板(转写可能有错字/半句/
 * 事后纠正,不清先问);③官方「返回结果」段(live-delegation:关键事实/状态/下一步,
 * 确认成功才说完成);④任务原文缀尾。标签与时间线仍记用户原话。
 * live 语音委派/键盘输入与 realtime delegate_task 三路共用;cascading 的
 * 任务文本经理解层改写、语义已明确,暂不套用。放 task-runner(非 cli)为
 * 可导出纯函数,组件级可断言(头部钉 cwd / 原话缀尾不被改写)。
 */
export function delegatedTaskPrompt(task: string, cwd = process.cwd(), context = ""): string {
  if (LANG !== "zh") return delegatedTaskPromptEn(task, cwd, context.trim());
  const background = context.trim()
    ? `\n## 对话背景(此前用户说过的话,非当前任务;澄清类任务的原始请求可能在此)\n${context.trim()}\n`
    : "";
  return `工作目录:${cwd}。除非用户明确指定其他路径,文件操作一律在此目录内进行。

## 语音对话上下文
下面的任务来自语音转写,可能包含错字、语气词、半句或事后纠正。结合最新上下文理解真实意图;关键细节不清时先问,不要猜。
${background}
## 返回结果
结果会由语音助手转述给用户:先给关键事实和结论,再说任务当前状态和下一步;口语可转述,不要大段表格或代码。查资料类任务注明信息日期或来源。动作只在确认成功后才说已完成;结果不确定时如实说明还需要核实什么。

## 任务
${task}`;
}

/** delegatedTaskPrompt 的英文版,四段结构相同。 */
function delegatedTaskPromptEn(task: string, cwd: string, context: string): string {
  const background = context
    ? `\n## Conversation background (what the user said earlier, not the current task; if the task is a clarification, the original request may be here)\n${context}\n`
    : "";
  return `Working directory: ${cwd}. Unless the user explicitly names another path, do all file operations inside this directory.

## Voice conversation context
The task below was transcribed from speech. It may contain wrong words, filler, unfinished sentences or later corrections. Use the latest context to work out what the user really means. If a key detail is unclear, ask first instead of guessing.
${background}
## Reporting back
A voice assistant will relay your result to the user. Give the key facts and conclusions first, then the current state of the task and the next step. Write so that it can be spoken, without large tables or blocks of code. For research tasks, give the date or source of the information. Say something is done only after you have confirmed that it succeeded; if the result is uncertain, say plainly what still needs to be checked.

## Task
${task}`;
}

/** 任务终态。running 只存在于进行中快照,不作为终态回调值。 */
export type TaskStatus = "running" | "done" | "failed" | "interrupted";

/** 任务快照(状态问答权威数据 + 底栏指示)。 */
export interface TaskSnapshot {
  status: TaskStatus;
  /** 任务描述(理解层转交文本,展示用)。 */
  label: string;
  startedAt: number;
  /** 最近动作:工具名+参数摘要,无工具活动时 "thinking"。 */
  lastAction: string;
  /** 有 diff 的 tool_end 计数(文件改动近似)。 */
  filesChanged: number;
}

/** 任务终态结果(onComplete 参数;interrupted 不回调,见类头注释)。 */
export interface TaskResult {
  status: Exclude<TaskStatus, "running" | "interrupted">;
  /** 最后一条完整回复文本(message_end 的 fullText);可能为空(纯工具任务)。 */
  finalText: string;
}

export interface TaskRunnerOptions {
  /** 运行时取 bridge(/agent 切换会换实例;切换前调用方须先 cancelAndWait)。 */
  bridge: () => AgentBridge;
  /** 事件转发(装配层接 ConversationStream.handleEvent + render)。 */
  onEvent: (ev: AgentEvent) => void;
  /** 自然完成/失败回调(interrupted 不回调)。播报与时间线记录由装配层做。 */
  onComplete: (result: TaskResult) => void;
  /**
   * 任务以 interrupted 收尾(每个任务一次;Esc/Ctrl+C/口头取消/切换/退出共用)。
   * 装配层据此在时间线记「已取消」——此前按键取消不留任何记录,理解层只看到
   * 「已转交任务」而没有下文,被问进度时编造结果(2026-10-05 实测)。
   */
  onInterrupted?: (snapshot: TaskSnapshot) => void;
  /** 任务槽状态变化(start/终态;装配层刷新底栏任务指示)。 */
  onStateChange: () => void;
}

/** abort 后等 bridge 事件流收尾的兜底时长。SDK abort 正常在数百 ms 内。 */
const ABORT_SETTLE_MS = 2000;
/**
 * 新任务等上一个 bridge 流排空的上限。超时照常 prompt(bridge 若仍忙会抛错,
 * 新任务以 failed 收尾并上屏原因)——不让一条永不收尾的旧流把后续任务全卡死。
 */
const DRAIN_WAIT_MS = 15_000;

interface Task {
  snapshot: TaskSnapshot;
  /** 最后一条 message_end 的 fullText(未剥离工具复述的原文)。 */
  finalText: string;
  /** settle 只执行一次(自然收尾与 abort 兜底竞速)。 */
  settled: boolean;
  /** abort 强制收尾定时器。 */
  forceSettleTimer: NodeJS.Timeout | null;
}

export class TaskRunner {
  private currentTask: Task | null = null;
  /**
   * 上一个任务的事件循环。abort 兜底强制收尾只释放任务槽,bridge 的 prompt 流
   * 可能还在跑(Pi session.abort 要等在跑的工具结束):新任务先等它排空再
   * prompt——此前直接 prompt 撞「上一轮 prompt 未结束」,新任务失败并播报出错。
   */
  private draining: Promise<void> = Promise.resolve();

  constructor(private readonly opts: TaskRunnerOptions) {}

  /** 当前任务快照;无任务(或已终态释放)返回 null。 */
  getSnapshot(): TaskSnapshot | null {
    return this.currentTask ? { ...this.currentTask.snapshot } : null;
  }

  /**
   * 启动后台任务。已有 in-flight 任务时返回 false(单任务限制,调用方
   * 负责拒绝提示)。
   */
  start(label: string, taskText: string): boolean {
    if (this.currentTask) return false;
    const task: Task = {
      snapshot: {
        status: "running",
        label,
        startedAt: Date.now(),
        lastAction: "thinking",
        filesChanged: 0,
      },
      finalText: "",
      settled: false,
      forceSettleTimer: null,
    };
    this.currentTask = task;
    voiceLog("task", "task start", { label: label.slice(0, 200) });
    this.opts.onStateChange();
    const previous = this.draining;
    this.draining = this.run(task, taskText, previous);
    return true;
  }

  /**
   * 取消当前任务。返回是否有任务被取消(无任务 = 安全空操作,对应 Step-Realtime-CLI
   * coding_task_cancel 的 no_task 分支)。
   */
  abort(): boolean {
    const task = this.currentTask;
    if (!task || task.settled) return false;
    voiceLog("task", "task abort");
    this.opts.bridge().abort();
    task.forceSettleTimer ??= setTimeout(
      () => this.settle(task, "interrupted"),
      ABORT_SETTLE_MS,
    );
    task.forceSettleTimer.unref?.();
    return true;
  }

  /**
   * 取消并等待收尾(/clear、/agent 切换、退出前调用——随后 bridge 会被
   * dispose/重建,不能让事件循环挂在将死的流上)。超时强制释放任务槽。
   */
  async cancelAndWait(timeoutMs = ABORT_SETTLE_MS + 500): Promise<void> {
    const task = this.currentTask;
    if (!task || task.settled) return;
    this.abort();
    const until = Date.now() + timeoutMs;
    while (this.currentTask === task && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.currentTask === task) {
      voiceLog("task", "task force-settled after timeout");
      this.settle(task, "interrupted");
    }
  }

  /** 事件循环主体(runAgent 迁入;工具复述剥离逻辑原样保留)。 */
  private async run(task: Task, text: string, previous: Promise<void>): Promise<void> {
    await Promise.race([
      previous,
      new Promise((r) => setTimeout(r, DRAIN_WAIT_MS).unref?.()),
    ]);
    if (task.settled) return; // 排队等待期间已被取消
    // 本轮最近一次 tool_end 摘要(剥离 Pi 回复里复述的工具结果)。
    let lastToolSummary = "";
    try {
      for await (const ev of this.opts.bridge().prompt(text)) {
        // 已强制收尾的任务:继续排空 bridge 流,但不再转发——迟到事件会写进
        // 新任务的折叠块,并把块头错误收尾成「已打断」。
        if (task.settled) continue;
        this.track(task, ev);
        if (ev.type === "tool_end") {
          lastToolSummary = ev.resultSummary;
        } else if (ev.type === "message_end") {
          task.finalText = ev.fullText;
          ev.fullText = stripLeadingToolResult(ev.fullText, lastToolSummary);
        }
        this.opts.onEvent(ev);
        if (ev.type === "settled") {
          this.settle(task, "done");
        } else if (ev.type === "aborted") {
          this.settle(task, "interrupted");
        } else if (ev.type === "error") {
          this.settle(task, "failed");
        }
      }
    } catch (err) {
      if (task.settled) return;
      const msg = errMsg(err);
      voiceLog("task", "task loop error", { err: msg });
      this.opts.onEvent({ type: "error", message: msg });
      this.settle(task, "failed");
    }
  }

  /** 从事件流维护快照(状态问答权威数据)。 */
  private track(task: Task, ev: AgentEvent): void {
    const snap = task.snapshot;
    switch (ev.type) {
      case "tool_start":
        snap.lastAction = `${ev.toolName} ${ev.argsSummary}`.trim();
        break;
      case "tool_end":
        snap.lastAction = ev.toolName;
        if (ev.diff) snap.filesChanged++;
        break;
      case "thinking_delta":
        snap.lastAction = "thinking";
        break;
    }
  }

  /** 终态收尾(幂等;自然收尾与 abort 兜底都走这里)。 */
  private settle(task: Task, status: TaskStatus): void {
    if (task.settled) return;
    task.settled = true;
    if (task.forceSettleTimer) clearTimeout(task.forceSettleTimer);
    if (this.currentTask === task) this.currentTask = null;
    voiceLog("task", "task settled", { status });
    this.opts.onStateChange();
    if (status === "interrupted") {
      this.opts.onInterrupted?.({ ...task.snapshot, status: "interrupted" });
      return; // 跳过自动播报(Step-Realtime-CLI 同款)
    }
    this.opts.onComplete({
      status: status as "done" | "failed",
      finalText: task.finalText,
    });
  }
}

/**
 * 剥离 Agent 回复里复述工具结果的开头(从 cli.ts 原样迁入)。
 * Pi 习惯在回复开头重复 tool 结果文本(如 "Successfully wrote 87 bytes …"),
 * 与活动面板上方已显示的 tool_end 摘要重复,剥离之;Claude 不复述,此函数
 * 为 no-op。仅做前缀匹配,不匹配则原样返回(安全,不会误删真实回复)。
 */
export function stripLeadingToolResult(text: string, toolSummary: string): string {
  if (!toolSummary) return text;
  const t = text.trimStart();
  if (t.startsWith(toolSummary)) {
    return t.slice(toolSummary.length).replace(/^[\s\n]+/, "");
  }
  return text;
}

/**
 * 任务状态权威注入块:任务运行中拼进理解层 systemPrompt。
 * Step-Realtime-CLI buildStatusInstruction 同款思路——实时数据 + 行为规则,防模型报
 * 过期时长、防默认取消。
 */
export function buildStatusInstruction(snap: TaskSnapshot): string {
  if (LANG !== "zh") {
    return (
      `# Background task status (live data for this turn, the only source of truth)\n` +
      `A coding task is running in the background (the user has already been told that it started):\n` +
      taskStatusLines(snap) +
      `Rules: for how long it has been running, use only the “Elapsed” value above and ignore any duration you gave earlier ` +
      `(it is out of date). If the user asks about progress, answer out loud from the status above and do not hand it to the coding agent. ` +
      `If the user clearly says to stop, cancel or not do it, output only [[CANCEL]]. For unrelated small talk, answer normally. ` +
      `Never cancel the task by default.`
    );
  }
  return (
    `# 后台任务状态(本轮实时数据,唯一权威)\n` +
    `当前有一个编码任务在后台运行(用户已被告知"已开始"):\n` +
    taskStatusLines(snap) +
    `规则:回答运行时长只能用上面的"已运行"值,忽略你之前说过的任何时长数字` +
    `(已过时)。用户问进度类问题→直接用上面的状态口头回答,不要转编码助手;` +
    `用户明确说停/取消/不要做了→只输出 [[CANCEL]];无关闲聊→正常回答;` +
    `不要默认取消任务。`
  );
}

/**
 * 任务快照的四行字段(任务/已运行/最近动作/文件改动数,每行以换行结尾)。
 * cascading 理解层注入与 realtime query_task_status 工具结果共用,两边的标题与
 * 行为规则不同(理解层协议 [[CANCEL]] vs 工具路由 cancel_task)。
 */
export function taskStatusLines(snap: TaskSnapshot): string {
  const elapsedSec = Math.max(0, Math.floor((Date.now() - snap.startedAt) / 1000));
  return A.statusLines({ ...snap, elapsed: formatElapsed(elapsedSec) });
}

/** 秒数 → "X 分 Y 秒" 口语格式(Step-Realtime-CLI formatElapsed 同款)。 */
export function formatElapsed(totalSec: number): string {
  if (totalSec < 60) return A.elapsedSec(totalSec);
  const min = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return rem === 0 ? A.elapsedMin(min) : A.elapsedMinSec(min, rem);
}
