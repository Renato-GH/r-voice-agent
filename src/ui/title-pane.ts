/**
 * TitlePane — 启动时顶部标题区(左右分栏 + 圆角边框)。
 *
 * 左栏:RVA 块字符 logo(固定 17 列,居中)。
 * 右栏:配置摘要行 + 分隔线 + 使用 tips 行。
 * 整体外裹圆角边框 ╭─ ─╮ │ ╰─╯,顶边嵌入 "RVA vX.X.X" 版本号。
 *
 * 配色(效仿 Pi TUI 低饱和青蓝调):
 *   - 边框 + RVA 字 + 标签:PI_CYAN(主色)
 *   - 版本号 + 右栏分隔线:PI_BLUE(二级)
 *   - tips:dim 灰
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { ANSI as C, PI_CYAN, PI_BLUE } from "./colors.js";
import { RvaLogo } from "./rva-logo.js";
import { padRight } from "./pad.js";
import type { RvaUserConfig } from "../rva-config.js";

interface PackageJson {
  version?: string;
  engines?: { node?: string };
}

/** 读项目根 package.json(运行时;读不到返回空对象)。 */
export function readPackageJson(): PackageJson {
  try {
    // 本文件在 src/ui/,package.json 在项目根(上两级)。
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")) as PackageJson;
  } catch {
    return {};
  }
}

/** 从 package.json 读版本号(运行时,不硬编码)。cli 的 --version 同用此源(单一来源)。 */
export function readVersion(): string {
  return readPackageJson().version ?? "";
}

export interface TitlePaneOptions {
  config: RvaUserConfig;
}

/** AI 交互提示:文本与语音模式启动时都显示。 */
const AI_NOTICE = "你正在和 AI 对话，内容可能出错";

export class TitlePane implements Component {
  private readonly logo = new RvaLogo();
  private readonly version: string;
  private readonly config: RvaUserConfig;
  private agent: RvaUserConfig["agentProvider"];
  private agentEffort: string;
  private llmEffort: string;
  /** 当前输入模式(/voice 运行时切换,启动后仍可变)。 */
  private mode: RvaUserConfig["mode"];
  private cachedWidth = -1;
  private cachedLines: string[] | null = null;

  constructor(options: TitlePaneOptions) {
    this.config = options.config;
    this.version = readVersion();
    this.agent = options.config.agentProvider;
    this.agentEffort = options.config.reasoning;
    this.llmEffort = options.config.llmReasoning;
    this.mode = options.config.mode;
  }

  /** 使用 tips:文本模式显示键盘操作,语音模式显示语音交互提示(随 setMode 切换)。 */
  private get tipsLines(): string[] {
    if (this.mode === "text") {
      return [
        `${C.dim}回车发送 · esc 打断 · ctrl+c×2 或 ctrl+d 退出 · /help 看命令${C.reset}`,
      ];
    }
    return [
      `${C.dim}说话交互 · esc 打断 · ctrl+c×2 退出 · /help 看命令${C.reset}`,
    ];
  }

  /** 运行时切换推理强度显示(/effort 同步刷新标题栏,Agent 与 LLM 双值全称)。 */
  setEffort(agentLevel: string, llmLevel: string): void {
    this.agentEffort = agentLevel;
    this.llmEffort = llmLevel;
    this.invalidate();
  }

  /** 运行时切换 Agent 后端(/agent 命令同步刷新标题栏)。 */
  setAgent(agent: RvaUserConfig["agentProvider"]): void {
    this.agent = agent;
    this.invalidate();
  }

  /** 运行时切换输入模式(/voice 同步刷新摘要行与 tips)。 */
  setMode(mode: RvaUserConfig["mode"]): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.invalidate();
  }

  /** 配置摘要行:后端 · 模式 · 推理(Agent/LLM 双值);语音模式额外带 VAD。 */
  private get summaryLine(): string {
    const provider = this.agent === "pi" ? "Pi" : "Claude";
    const modeLabel = this.mode === "text" ? "文本" : "语音";
    const parts = [
      `${PI_CYAN}后端${C.reset} ${provider}`,
      `${PI_CYAN}模式${C.reset} ${modeLabel}`,
      `${PI_CYAN}推理${C.reset} Agent:${this.agentEffort} · LLM:${this.llmEffort}`,
    ];
    if (this.mode === "voice") {
      parts.push(`${PI_CYAN}VAD${C.reset} ${this.config.vad}`);
    }
    return parts.join(` ${C.dim}·${C.reset} `);
  }

  invalidate(): void {
    this.cachedLines = null;
    this.logo.invalidate();
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }
    this.cachedWidth = width;
    // 极窄终端兜底:顶边(标题 + 圆角)最少 17 列,更窄时整行会超宽——pi-tui
    // 遇超宽行直接抛错退出(实测 1-16 列均超)。
    // 窄到这个程度已无可读性,截断保证不崩即可,不做专门排版。
    this.cachedLines = this.buildLines(width).map((l) =>
      visibleWidth(l) > width ? truncateToWidth(l, width, "") : l,
    );
    return this.cachedLines;
  }

  private buildLines(width: number): string[] {
    const border = PI_CYAN;
    const lines: string[] = [];

    // 顶边:╭─── RVA vX.X.X ───...───╮(RVA 字主色,版本号二级色)。
    // 先构造纯文本版本算可见长度,再加 ANSI 着色,避免手算 off-by-one。
    const titlePlain = ` RVA${this.version ? ` v${this.version}` : ""} `;
    const titleVisLen = titlePlain.length;
    const title = ` ${PI_CYAN}RVA${C.reset}${this.version ? ` ${PI_BLUE}v${this.version}${C.reset}` : ""} `;
    const leftDash = 3;
    const rightDash = Math.max(0, width - 2 - leftDash - titleVisLen);
    lines.push(
      `${border}╭${"─".repeat(leftDash)}${C.reset}${title}${border}${"─".repeat(rightDash)}╮${C.reset}`,
    );

    // 双栏内容行结构:│ 左 │ 右 │ = │(1)+空(1)+leftW+空(1)+│(1)+空(1)+rightW+空(1)+│(1)
    //   → leftW + rightW + 7 = width,左栏固定 logo 宽度(17)。
    // 宽到容得下完整 logo(leftW>=17)才双栏;否则单栏隐藏 logo —— 截断块字符会
    // 破坏字母形状,且窄屏信息优先于装饰。单栏右栏独占(配置摘要 + tips)。
    const logoW = 17;
    const leftW = Math.min(logoW, Math.max(1, Math.floor((width - 7) / 2)));

    if (leftW >= logoW) {
      const rightW = Math.max(1, width - 7 - leftW);
      const logoLines = this.logo.render(leftW);
      const rightContent = this.renderRight(rightW);
      const bodyHeight = Math.max(logoLines.length, rightContent.length);
      for (let i = 0; i < bodyHeight; i++) {
        const leftPadded = padRight(logoLines[i] ?? "", leftW);
        const rightPadded = padRight(rightContent[i] ?? "", rightW);
        lines.push(
          `${border}│${C.reset} ${leftPadded} ${border}│${C.reset} ${rightPadded} ${border}│${C.reset}`,
        );
      }
    } else {
      const contentW = Math.max(1, width - 4);
      const content = this.renderRight(contentW);
      for (const row of content) {
        lines.push(`${border}│${C.reset} ${padRight(row, contentW)} ${border}│${C.reset}`);
      }
    }

    // 底边:╰──...──╯
    lines.push(`${border}╰${"─".repeat(Math.max(0, width - 2))}╯${C.reset}`);

    return lines;
  }

  /** 右栏行:摘要 + 分隔线 + tips + AI 提示(均补齐到 rightW 可见宽度)。 */
  private renderRight(rightW: number): string[] {
    const lines: string[] = [];
    lines.push(padRight(this.summaryLine, rightW));
    // 分隔线(右栏宽度的 PI_BLUE ─)。
    lines.push(`${PI_BLUE}${"─".repeat(rightW)}${C.reset}`);
    for (const tip of this.tipsLines) {
      lines.push(padRight(tip, rightW));
    }
    lines.push(padRight(`${C.dim}${AI_NOTICE}${C.reset}`, rightW));
    return lines;
  }
}