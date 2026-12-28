/**
 * ConversationStream — 单一滚动对话流(效仿 pi CLI 的 transcriptScrollView)。
 *
 * 一个 Container 按时间顺序 addChild:用户消息 / agent 状态行 / 工具调用 /
 * 流式 markdown 回复。外层由 cli.ts 用 ScrollView(container, {follow:"end"}) 包裹,
 * 新内容自动滚到底、要看历史往上滚 —— 取代原 Activity+History 双面板(多轮后翻不动)。
 *
 * 设计依据:pi 的 chatContainer + transcriptScrollView
 * (packages/coding-agent/src/modes/interactive/interactive-mode.ts:550,624)。
 * 组件用 pi-tui 的 Text/Markdown;markdown theme 白嫖 pi 的 getMarkdownTheme()。
 *
 * 注:本类是「内容控制器」,不实现 Component —— ScrollView 实例由 cli.ts 直接挂到
 * VStack(这样 VStack 能识别 ScrollView 的 ScrollLayoutNode,滚动才生效)。
 */
import { Container, Markdown, Text, type MarkdownTheme } from "@earendil-works/pi-tui";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { ANSI as C, getAccentColor, PI_CYAN } from "./colors.js";
import type { AgentEvent } from "../agent/agent-bridge.js";
import type { SessionTimeline } from "../agent/session-timeline.js";
import { stripTerminalControls } from "./terminal-text.js";
import { T } from "../i18n/index.js";

/**
 * 折叠块(思考流 / Agent 事件块)共用参数:折叠态预览行数、参与 ctrl+o
 * 切换的活跃块上限(超出丢最旧,旧块以当次投影留屏)。两种块的投影规则各自不同
 * (思考取前 N 行,事件块取块头 + 最近 N 行),只共用这些参数与提示文案。
 */
const FOLD_PREVIEW_LINES = 2;
const FOLD_BLOCKS_MAX = 100;

/** 折叠态末行提示。 */
function foldHint(hidden: number): string {
  return T.ui.fold(hidden);
}

/** 登记活跃折叠块,超上限丢最旧。 */
function pushCapped<T>(blocks: T[], block: T): void {
  blocks.push(block);
  if (blocks.length > FOLD_BLOCKS_MAX) blocks.shift();
}

export class ConversationStream {
  /** 流内容容器 —— cli.ts 用 ScrollView 包它(follow:"end" 自动滚底)。 */
  readonly container = new Container();
  /**
   * 流式回复块按来源分双通道:agent 通道
   * (TaskRunner 事件流)与 transcript 通道(realtime/live 播报转写)并发写流时,
   * 共用一个 currentMd 会让先到的 message_end 用自己的 fullText 覆盖整块、
   * 另一方的文字从屏幕消失。两条通道各持独立的流式块,互不续写互不覆写。
   *
   * transcript 通道生命周期:块 = 内联
   * 「RVA: 正文」整行青的 Text(与 addUser/addAgent 同款视觉,路径间对齐);
   * 懒创建 + message_end 收尾关闭——关闭后首个 delta 自动重开(自带标签),
   * 用户行/系统行**不**收尾本通道:全双工下播报流可跨用户段封口继续,
   * 「新行打断流」只适用于轮次式的 agent 通道。收尾只发生在 done(段边界)
   * 与 clear;由此标签永不丢失、重建块必带标签、空行规约与整行消息一致。
   */
  private currentMd: Markdown | null = null;
  private currentText = "";
  /**
   * 本条 Agent 回复中已被用户行/系统行截断、留在前面块里的文本。允许任务
   * 流式输出时同时对话:截断后续 delta 进新块,message_end 的 fullText 若整体
   * 写进新块,前半段会在屏上出现两次——收尾时扣掉这段。
   */
  private frozenAgentText = "";
  private transcriptEl: Text | null = null;
  private transcriptText = "";
  private mdTheme: MarkdownTheme | null = null;
  private currentThinking: Text | null = null;
  private currentThinkingText = "";

  // 思考流折叠(参考 Step-Realtime-CLI reasoning-collapsible):默认 2 行预览,
  // ctrl+o 全局切换展开/折叠(全局开关而非逐块——pi/Step-Realtime-CLI 同款,一次按键看全部)。
  // 活跃思考块保留源文本,切换时整体重投影;超上限丢最旧(旧块仍以当次投影
  // 留在屏上,只是不再参与切换)。
  private thinkingExpanded = false;
  private thinkingBlocks: { text: string; el: Text }[] = [];

  // Agent 事件流折叠块(2026-08-31;Step-Realtime-CLI tool-call-collapsible 同款范式):
  // 工具/状态事件(▸/↳/✓/diff/── 收尾)收进内嵌折叠块——块头 + 最近 2 行
  // 预览,ctrl+o 与思考流共用同一全局开关展开。对话内容(用户行 / RVA 标签段
  // / Agent 文本回复)在块外按时间排布。背景:realtime 全双工下模型确认与
  // Agent 执行并发写同一个流,裸排两股流交叉后无法分辨谁是谁(实测反馈)。
  private agentBlock: { el: Text; lines: string[] } | null = null;
  private agentBlocks: { el: Text; lines: string[] }[] = [];

  constructor(
    private readonly userLabel: string,
    private readonly agentLabel: string,
  ) {}

  /**
   * 绑定会话时间线:时间线是唯一事实源,本组件只做屏幕投影——
   * 订阅 append/clear 事件自动渲染,对话类内容不再由装配层双写。
   * 投影规则:user 行显示 display ?? content(Agent 分支不覆写,
   * 用户行一律原话;理解后的任务由可见转交事件行呈现),assistant 行显示
   * content;silent 只记账不渲染(Agent 回复已由 handleEvent 流式渲染)。
   * 注意:不回放历史(重启后屏幕只有续接提示,模型侧由 timeline.view() 提供记忆)。
   */
  bindTimeline(timeline: SessionTimeline): void {
    timeline.subscribe((e) => {
      if (e.kind === "clear") {
        this.clear();
        return;
      }
      if (e.silent) return;
      const text = e.display ?? e.content;
      if (e.role === "user") {
        this.addUser(text);
      } else {
        this.addAgent(text);
      }
    });
  }

  /**
   * 用户消息:标签+内容同色(accent),整行可辨发言方。
   * 文本前置 \n = 顶空一行,消息间隔一空行(pi-tui Text 空文本不渲染,
   * 空行只能靠文本内换行;Agent 执行事件行不带空行,块内保持紧凑)。
   * 只收尾 agent 通道——transcript 块跨用户行存续(见字段注释)。
   */
  addUser(text: string): void {
    this.cutAgentReply();
    this.container.addChild(
      new Text(
        `\n${getAccentColor()}${this.userLabel}: ${stripTerminalControls(text)}${C.reset}`,
        1,
        0,
      ),
    );
  }

  /** agent/系统消息(PI_CYAN,标签+内容同色)——错误、未知命令等。 */
  addAgent(text: string): void {
    this.cutAgentReply();
    this.container.addChild(
      new Text(`\n${PI_CYAN}${this.agentLabel}: ${stripTerminalControls(text)}${C.reset}`, 1, 0),
    );
  }

  /**
   * agent 执行事件流(工具/diff/状态)——收进内嵌折叠块。
   * channel="transcript"(realtime/live 播报转写)时 text_delta/message_end
   * 走独立的转写流式块,与 agent 文本互不覆写;块内联标签、
   * 懒创建、message_end 收尾(重开自动带标签,见字段注释)。
   */
  handleEvent(raw: AgentEvent, channel: "agent" | "transcript" = "agent"): void {
    const ev = sanitizeEvent(raw);
    switch (ev.type) {
      case "started":
        this.frozenAgentText = "";
        this.openAgentBlock();
        this.pushAgentLine(`${C.magenta}▸ ${T.ui.agentStarted(ev.agentName)}${C.reset}`);
        break;

      case "text_delta":
        if (channel === "transcript") {
          // 累积 → 整行青 Text 重投影;块被收尾后首个 delta 自动重开(带标签)。
          this.transcriptText += ev.delta;
          this.ensureTranscriptEl().setText(this.transcriptLine());
          return;
        }
        // 流式累积 → markdown 重渲染(pi 的累积重渲染模型,带缓存 + partial fence 防抖)。
        // Agent 文本回复是"发言"不是执行日志,留在块外正常显示。
        this.currentText += ev.delta;
        this.ensureMd().setText(this.currentText);
        break;

      case "thinking_delta":
        // 思考流:暗色渲染(效仿 pi 的 thinking 块),置于回复上方。
        // 用 Text 而非 Markdown——纯文本段落不过 MarkdownTheme 的着色函数,
        // 整段 dim 只有 Text theme 能保证。折叠态显示 2 行预览。
        this.currentThinkingText += ev.delta;
        this.ensureThinking().setText(this.projectThinking(this.currentThinkingText));
        break;

      case "tool_start":
        // 断开当前 markdown 流(Pi 的"文字→工具→文字"交错模式:不断开则
        // 后续文字段会续写块前面的旧 markdown 块,视觉错位)。只收尾 agent
        // 通道——转写在途块不受工具事件影响。
        this.frozenAgentText = ""; // 工具边界 = 新一段回复
        this.endReply("agent");
        this.pushAgentLine(
          `${C.cyan}  ↳ ${ev.toolName}${C.reset}${C.dim} ${ev.argsSummary}${C.reset}`,
        );
        break;

      case "tool_end": {
        this.endReply("agent");
        const status = ev.ok ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
        const summary = ev.resultSummary
          ? `${C.dim} ${ev.resultSummary}${C.reset}`
          : "";
        this.pushAgentLine(`    ${status}${summary}`);
        if (ev.diff) {
          for (const dl of ev.diff.split("\n")) {
            if (!dl) continue;
            const clr = dl.startsWith("+")
              ? C.green
              : dl.startsWith("-")
                ? C.red
                : C.dim;
            this.pushAgentLine(`${clr}    ${dl}${C.reset}`);
          }
        }
        break;
      }

      case "message_end":
        if (channel === "transcript") {
          // fullText 比 delta 累积更准,覆盖——只作用于转写通道自己的块;
          // done 即段边界:覆写后收尾,下一段首个 delta 重开新块(自动带标签)。
          this.transcriptText = ev.fullText;
          this.ensureTranscriptEl().setText(this.transcriptLine());
          this.endReply("transcript");
          return;
        }
        // fullText 比 delta 累积更准,覆盖(扣掉已截断留在前面块里的部分)。
        {
          const frozen = this.frozenAgentText;
          this.frozenAgentText = "";
          const rest =
            frozen && ev.fullText.startsWith(frozen) ? ev.fullText.slice(frozen.length) : ev.fullText;
          this.currentText = rest;
          if (this.currentMd) this.currentMd.setText(rest);
          else if (frozen && rest.trim()) this.ensureMd().setText(rest);
        }
        break;

      case "settled":
        this.endReply("agent");
        this.pushAgentLine(`${C.dim}  ── ${T.ui.done} ──${C.reset}`);
        this.closeAgentBlock();
        break;

      case "aborted":
        this.endReply("agent");
        this.pushAgentLine(`${C.yellow}  ── ${T.ui.interrupted} ──${C.reset}`);
        this.closeAgentBlock();
        break;

      case "error":
        // 错误保持块外独立红行(必须显眼,不折叠);当前块先收尾。
        this.endReply("agent");
        this.closeAgentBlock();
        this.container.addChild(
          new Text(`${C.red}  ✗ ${T.ui.error(ev.message)}${C.reset}`, 1, 0),
        );
        break;
    }
  }

  /** 清空(切换 Agent / 新会话)。折叠态一并复位(新内容从默认预览开始)。 */
  clear(): void {
    this.container.clear();
    this.thinkingBlocks = [];
    this.agentBlocks = [];
    this.agentBlock = null;
    this.thinkingExpanded = false;
    this.frozenAgentText = "";
    this.endReply();
  }

  /** 懒加载 markdown theme(需 cli.ts 先调 initTheme())。 */
  private ensureMd(): Markdown {
    if (!this.currentMd) {
      if (!this.mdTheme) this.mdTheme = getMarkdownTheme();
      this.currentMd = new Markdown("", 1, 0, this.mdTheme);
      this.container.addChild(this.currentMd);
    }
    return this.currentMd;
  }

  /**
   * 转写通道的懒加载流式块(与 agent 通道独立,见字段注释):
   * Text 而非 Markdown——播报转写是纯口语文本,整行青(含内联标签)需要
   * 直接包 ANSI 色码,Markdown 主题做不了「整段同色」。
   */
  private ensureTranscriptEl(): Text {
    if (!this.transcriptEl) {
      this.transcriptEl = new Text("", 1, 0);
      this.container.addChild(this.transcriptEl);
    }
    return this.transcriptEl;
  }

  /** 转写块的整行渲染文本:前置空行(与 addUser/addAgent 空行规约一致)+ 标签 + 正文,整行青。 */
  private transcriptLine(): string {
    return `\n${PI_CYAN}${this.agentLabel}: ${this.transcriptText}${C.reset}`;
  }

  /** 懒加载暗色思考流 Text(theme 整段包 dim,setText 增量更新)。 */
  private ensureThinking(): Text {
    if (!this.currentThinking) {
      this.currentThinking = new Text("", 1, 0, (t) => `${C.dim}${t}${C.reset}`);
      this.container.addChild(this.currentThinking);
      pushCapped(this.thinkingBlocks, { text: "", el: this.currentThinking });
    }
    // 末块即当前流式块,同步源文本(toggle 重投影时要用最新内容)。
    const block = this.thinkingBlocks[this.thinkingBlocks.length - 1];
    if (block && block.el === this.currentThinking) block.text = this.currentThinkingText;
    return this.currentThinking;
  }

  /**
   * 思考流投影:折叠态取前 2 个非空行 + "还有 N 行"提示
   * (Step-Realtime-CLI reasoning-collapsible 同款规则:跳过空行计数、行尾去空白);
   * 展开态全文。≤2 行时无提示,与折叠前显示一致。
   */
  private projectThinking(text: string): string {
    if (this.thinkingExpanded) return text;
    const lines = text
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    const preview = lines.slice(0, FOLD_PREVIEW_LINES);
    const hidden = lines.length - preview.length;
    if (hidden <= 0) return preview.join("\n");
    return `${preview.join("\n")}\n${foldHint(hidden)}`;
  }

  /** 全局切换思考流展开/折叠,重投影全部活跃块。返回切换后的状态。
   *  ctrl+o 同时作用于 Agent 折叠块(一次按键看全部,同一全局开关)。 */
  toggleThinkingExpanded(): boolean {
    this.thinkingExpanded = !this.thinkingExpanded;
    for (const b of this.thinkingBlocks) {
      b.el.setText(this.projectThinking(b.text));
    }
    for (const b of this.agentBlocks) {
      b.el.setText(this.projectAgentBlock(b.lines));
    }
    return this.thinkingExpanded;
  }

  // ── Agent 事件流折叠块 ─────────────────────────────────

  /** 开新块(started 事件;块在 Container 中的位置 = 任务发生时刻,之后只更新内容)。 */
  private openAgentBlock(): { el: Text; lines: string[] } {
    this.endReply("agent");
    const el = new Text("", 1, 0);
    this.container.addChild(el);
    this.agentBlock = { el, lines: [] };
    pushCapped(this.agentBlocks, this.agentBlock);
    return this.agentBlock;
  }

  /** 追加一行事件进当前块并重投影。 */
  private pushAgentLine(line: string): void {
    const block = this.agentBlock ?? this.openAgentBlock();
    block.lines.push(line);
    block.el.setText(this.projectAgentBlock(block.lines));
  }

  /** 任务收尾(settled/aborted/error):块定格,后续事件开新块或块外渲染。 */
  private closeAgentBlock(): void {
    this.agentBlock = null;
  }

  /** 块投影:折叠态 = 块头(▸ 开始)永远可见 + 最近 2 行事件预览 + 行数提示;展开态全文。 */
  private projectAgentBlock(lines: string[]): string {
    const [head, ...rest] = lines;
    if (head === undefined) return "";
    if (this.thinkingExpanded || rest.length <= FOLD_PREVIEW_LINES) {
      return lines.join("\n");
    }
    const preview = rest.slice(-FOLD_PREVIEW_LINES);
    const hidden = rest.length - preview.length;
    return `${head}\n${preview.join("\n")}\n${C.dim}${foldHint(hidden)}${C.reset}`;
  }

  /** 用户行/系统行插入:截断在途 Agent 回复,记下已显示部分(见 frozenAgentText)。 */
  private cutAgentReply(): void {
    if (this.currentMd) this.frozenAgentText += this.currentText;
    this.endReply("agent");
  }

  /**
   * 结束回复段(下一次 text_delta 新建块)。channel 省略 = 收尾全部通道
   * (clear/切换);指定通道只收尾自己。transcript 通道的常规
   * 收尾点 = message_end(段边界)——用户行/系统行不再收尾它(全双工语义,
   * 见字段注释)。
   */
  private endReply(channel?: "agent" | "transcript"): void {
    if (!channel || channel === "agent") {
      this.currentMd = null;
      this.currentText = "";
      this.currentThinking = null;
      this.currentThinkingText = "";
    }
    if (!channel || channel === "transcript") {
      this.transcriptEl = null;
      this.transcriptText = "";
    }
  }
}

/** Agent 事件的外部文本字段去终端控制序列(见 terminal-text.ts)。 */
function sanitizeEvent(ev: AgentEvent): AgentEvent {
  const s = stripTerminalControls;
  switch (ev.type) {
    case "started":
      return { ...ev, agentName: s(ev.agentName) };
    case "tool_start":
      return { ...ev, toolName: s(ev.toolName), argsSummary: s(ev.argsSummary) };
    case "tool_end":
      return {
        ...ev,
        toolName: s(ev.toolName),
        resultSummary: s(ev.resultSummary),
        ...(ev.diff !== undefined ? { diff: s(ev.diff) } : {}),
      };
    case "text_delta":
    case "thinking_delta":
      return { ...ev, delta: s(ev.delta) };
    case "message_end":
      return { ...ev, fullText: s(ev.fullText) };
    case "error":
      return { ...ev, message: s(ev.message) };
    default:
      return ev;
  }
}
