/**
 * FooterPane — 底部状态栏(Pi 风格)。
 *
 * 信息区三行(2026-09-01 三行改造:realtime 与 cascading 两种形态统一结构,
 * 各层信息独立成行,消除 %/窗口 归属混淆):
 *   第 1 行:左 = 工作路径(PI_BLUE,~ 缩写 home),右 = 语音状态 + 任务指示
 *   第 2 行:对话层 —— realtime = 会话模型 • reasoning 档 · ctx%/窗口 · rt 累计;
 *            cascading = 理解层 LLM • 档位(按轮调用,无会话窗口)
 *   第 3 行:编码 Agent 层 —— (pi)/(claude) 模型 • effort 档 · ctx%/窗口
 *
 * 第 1 行状态文本(/voice 运行时切换,mode 跟随)+ 后台任务指示
 * ("⚙ 任务 Ns",任务在跑时显示):
 *   - 文本(含 /voice off):"文本 ● 就绪 / ⏳ 处理中"(由 TaskRunner 驱动)
 *   - 语音(/voice on):状态机标签(🎙 已开启 / 🎙 正在聆听 / ⏳ 处理中 / 🔊 播报中)
 *   没有第三种"已关闭"形态——关掉语音就是文本模式,状态如实反映。
 *
 * 第 2/3 行全宽显示(不分左右半列:长模型名不再被半宽挤压)并按终端宽度
 * 截断(截尾加 …,窄窗口 <40 列不挤爆布局)。effort 档紧跟模型名(档位是
 * 模型配置、层的身份,用量遥测缀后),截尾时保住档位、先牺牲 rt 明细;
 * 用 "•" 与字段分隔符 "·" 区分(视觉上档位更醒目)。
 *
 * 布局单一(Editor 常驻,文本/语音同构):上 2 行余量 + 输入框(Editor 自带
 * PI_BLUE 边框)+ 信息行三行;Editor 注入前首帧以空输入框占位。
 *
 * 通过 setter 动态更新(setUsage/setState/setEffort/setConversationEffort/
 * setMode),装配层轮询 + 事件回调驱动。
 */

import { homedir } from "node:os";
import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { ANSI as C, PI_BLUE } from "./colors.js";
import { padLeft, padRight } from "./pad.js";
import type { ConversationState } from "../voice/backend.js";
import { T } from "../i18n/index.js";

/**
 * 单层用量信息(对话层或 Agent 层)。model 可为空(启动早期拿不到);
 * percent/contextWindow 均拿不到时该层不显示 "x%/y" 段。
 */
export interface FooterLayerUsage {
  model: string;
  percent: number | null;
  contextWindow: number | null;
  /** 追加明细(realtime 对话层累计 token,如 "rt ↑12k ↓4k")。 */
  detail?: string;
  /** 行尾备注(cascading 对话层:"按轮调用,无会话窗口")。 */
  note?: string;
}

/** usage 数据(装配层组装:对话层 = realtime 会话 / Stepfun 理解层;Agent 层 = bridge.getUsage)。 */
export interface FooterUsage {
  conversation?: FooterLayerUsage | null;
  agent?: FooterLayerUsage | null;
}

const STATE_LABEL: Record<ConversationState, string> = {
  idle: T.ui.idle,
  listening: T.ui.listening,
  thinking: T.ui.thinking,
  speaking: T.ui.speaking,
};

const STATE_COLOR: Record<ConversationState, string> = {
  idle: C.gray,
  listening: C.green,
  thinking: C.yellow,
  speaking: C.cyan,
};

export interface FooterPaneOptions {
  /** 工作目录(显示用,会 ~ 缩写 home)。 */
  cwd: string;
  /** 初始输入模式(/voice 运行时切换,见 setMode)。 */
  mode: "voice" | "text";
  /** Agent 标识(第 3 行前缀 (pi)/(claude),不显示具体服务商)。 */
  agent: "pi" | "claude";
  /**
   * 输入框(Editor 常驻,文本/语音同构)。构造时还没有 Editor 实例,
   * 启动后 setInput 注入;注入前首帧 render 以空输入框占位。
   */
  input?: Component;
}

export class FooterPane implements Component {
  private readonly cwd: string;
  /** 当前输入模式(/voice 运行时切换,启动后仍可变)。 */
  private mode: "voice" | "text";
  private agent: string;
  private input?: Component;
  private usage: FooterUsage | null = null;
  private state: ConversationState = "idle";
  /** Agent 层 effort(/effort agent 或同设)。 */
  private effort = "";
  /** 对话层 effort 档(realtime = 映射后 reasoning;cascading = LLM 档)。 */
  private convEffort = "";
  /** 后台任务指示:"⚙ 任务 32s" 之类;null = 无任务。装配层随轮询刷新。 */
  private taskBadge: string | null = null;
  private cachedWidth = -1;
  private cachedLines: string[] | null = null;

  constructor(options: FooterPaneOptions) {
    this.cwd = shortenHome(options.cwd);
    this.mode = options.mode;
    this.agent = options.agent;
    this.input = options.input;
  }

  setUsage(info: FooterUsage | null): void {
    this.usage = info;
    this.invalidate();
  }

  setState(state: ConversationState): void {
    this.state = state;
    this.invalidate();
  }

  /** Agent 层 effort(/effort 或 /effort agent 设置)。 */
  setEffort(level: string): void {
    this.effort = level;
    this.invalidate();
  }

  /**
   * 对话层 effort 档。realtime 形态传映射后的 reasoning 档
   * (minimal/low/…/xhigh),cascading 形态传 LLM 档(low/…/max)——
   * 装配层负责换算,FooterPane 只显示。
   */
  setConversationEffort(level: string): void {
    this.convEffort = level;
    this.invalidate();
  }

  /**
   * 后台任务指示:badge 为 null 清除。文本由装配层格式化
   * (含运行秒数,随 usage 轮询刷新)——FooterPane 只负责显示。
   */
  setTaskBadge(badge: string | null): void {
    if (this.taskBadge === badge) return;
    this.taskBadge = badge;
    this.invalidate();
  }

  /** /voice 运行时切换输入模式:语音关 = 文本模式,不是独立"已关闭"态。 */
  setMode(mode: "voice" | "text"): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.invalidate();
  }

  /** 运行时切换 Agent(/agent 命令同步底栏标识)。 */
  setAgent(agent: "pi" | "claude"): void {
    this.agent = agent;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedLines = null;
  }

  /** 文本模式启动后注入输入框(创建时还没有 input 实例)。 */
  setInput(input: Component): void {
    this.input = input;
    this.invalidate();
  }

  /** 右列第 1 行状态文本(见类头注释的两种形态)。 */
  private get stateText(): string {
    if (this.mode === "text") {
      return T.ui.footerText(STATE_LABEL[this.state]);
    }
    // 语音模式:idle 显示"已开启"(麦克风已就绪),其余跟随状态机。
    return this.state === "idle" ? T.ui.voiceReady : STATE_LABEL[this.state];
  }

  private get stateColor(): string {
    if (this.mode === "voice" && this.state === "idle") return C.green;
    return STATE_COLOR[this.state];
  }

  /**
   * "x%/y" 用量段:percent 有值或窗口已知才显示,缺失侧用 —。
   * placeholder=true 时(对齐旧底栏行为)完全拿不到也显示 "—/—";
   * 对话层传 false —— cascading 理解层是"本来就没有窗口",跳过该段。
   */
  private usagePart(l: FooterLayerUsage, placeholder: boolean): string | null {
    if (l.percent === null && (l.contextWindow === null || l.contextWindow === 0)) {
      return placeholder ? "—/—" : null;
    }
    const pct = l.percent !== null ? `${l.percent.toFixed(1)}%` : "—";
    const win = l.contextWindow ? formatTokens(l.contextWindow) : "—";
    return `${pct}/${win}`;
  }

  /** 纯文本行 → 宽度感知截断(中文全角占 2 列;截尾 …)+ 整行 dim。窄窗口布局保护。 */
  private dimLine(text: string, width: number): string {
    return `${C.dim}${truncateToWidth(text, width, "…")}${C.reset}`;
  }

  render(width: number): string[] {
    // 含 input 时不缓存(input 内容/光标随时变,每次都要重渲染 input 行)。
    if (!this.input && this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }
    this.cachedWidth = width;

    // 第 1 行:左 = cwd,右 = 任务指示 + 状态。
    const left1 = `${PI_BLUE}${this.cwd}${C.reset}`;
    const badgePrefix = this.taskBadge
      ? `${C.yellow}${this.taskBadge}${C.reset} `
      : "";
    const right1 = `${badgePrefix}${this.stateColor}${this.stateText}${C.reset}`;
    const half = Math.floor(width / 2);
    const l1 = padRight(left1, half);
    const r1 = padLeft(right1, width - half);

    // 第 2 行:对话层(realtime 会话 / cascading 理解层 LLM)。
    // 形如 "对话 gpt-realtime-2.1-mini • minimal · 1.0%/128k · rt ↑4k ↓289"
    // 或 "对话 step-3.7-flash • low(按轮调用,无会话窗口)":标签后接模型,
    // effort 紧跟模型,用量字段间用 ·(effort 用 • 醒目),备注括号缀尾。
    const conv = this.usage?.conversation;
    let convText = "";
    if (conv) {
      const fields = [this.usagePart(conv, false), conv.detail].filter(Boolean);
      convText = [T.ui.conversation, conv.model].filter(Boolean).join(" ");
      if (this.convEffort) convText += ` • ${this.convEffort}`;
      if (fields.length) convText += ` · ${fields.join(" · ")}`;
      if (conv.note) convText += T.ui.note(conv.note);
    }

    // 第 3 行:编码 Agent 层,形如 "Agent (pi) mercury-2 • low · 0.0%/128k"。
    const ag = this.usage?.agent;
    let agentText = "";
    if (ag) {
      const usage = this.usagePart(ag, true);
      agentText = `Agent (${this.agent})`;
      if (ag.model) agentText += ` ${ag.model}`;
      if (this.effort) agentText += ` • ${this.effort}`;
      if (usage) agentText += ` · ${usage}`;
    }

    const blank = " ".repeat(width);
    const border = `${PI_BLUE}${"─".repeat(width)}${C.reset}`;
    const lines: string[] = [];
    // 上方留 2 行余量;输入框(Editor)自带上下 PI_BLUE 边框,不再另画分割线。
    lines.push(blank, blank);
    if (this.input) {
      lines.push(...this.input.render(width));
    } else {
      // Editor 在 startRvaTui 之后才创建、setInput 注入;首帧用空输入框占位
      // (上下边框 + 空内容行,与空 Editor 同高),避免闪现已废弃的"无输入框"布局。
      lines.push(border, blank, border);
    }
    // 信息三行(cwd·状态 / 对话层 / Agent 层)在输入框底边框下方。
    lines.push(`${l1}${r1}`, this.dimLine(convText, width), this.dimLine(agentText, width));

    if (!this.input) {
      this.cachedLines = lines;
    }
    return lines;
  }
}

/** ~ 缩写 home 目录。 */
function shortenHome(p: string): string {
  const home = homedir();
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

/** token 数 → 简短显示(128000 → 128k;1000000 → 1M)。装配层 realtime 用量明细复用。 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}
