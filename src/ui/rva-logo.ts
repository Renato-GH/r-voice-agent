/**
 * RvaLogo — RVA 三字母块字符点阵 + 日落后薄暮天际线渐变配色。
 *
 * 用纯 █ 块字符拼出 R/V/A(各 5 列,字母间 1 空格,总宽 17),
 * 配色模拟日落后 20–40 分钟反日点方向的薄暮天空(地球阴影 Earth Shadow
 * + 金星带 Belt of Venus):无太阳直射光斑,整体低亮度,色带间低对比柔和过渡——
 * 天青(天顶)→ 灰青 → 暗淡黄 → 粉橙(金星带)→ 紫灰 → 深暗蓝紫(地平线),
 * 半块字符 ▀ 双色合成,10 像素 6 色渐变——主色天青/暗淡黄/粉橙/深暗蓝紫占 80%,过渡灰青/紫灰占 20%。
 */

import type { Component } from "@earendil-works/pi-tui";
import { ANSI, truecolor } from "./colors.js";

/** 每行的原始字符(17 列,无 ANSI)。R / V / A 各 5 列,空格分隔。 */
const LOGO_CHARS: readonly string[] = [
  "█████ █   █   █  ",
  "█   █ █   █  █ █ ",
  "█████ █   █ █████",
  "█  █   █ █  █   █",
  "█   █   █   █   █",
];

/**
 * 薄暮天际线渐变(顶→底),10 像素阶、6 色,按 2:1:2:2:1:2 分布:
 * 主色天青/暗淡黄/粉橙/深暗蓝紫共占 80%(各 2 像素),过渡灰青/紫灰共占 20%(各 1 像素)。
 * 渲染时每字符行(2 像素)取相邻两阶合成半块 ▀,相邻像素连续 → 无跳变渐变。
 */
const SUNSET_RGB: readonly (readonly [number, number, number])[] = [
  [62, 97, 128], // 0 天青(天顶,地球阴影)
  [62, 97, 128], // 1 天青
  [102, 112, 113], // 2 灰青(青→黄过渡)
  [150, 132, 100], // 3 暗淡黄
  [150, 132, 100], // 4 暗淡黄
  [199, 110, 94], // 5 粉橙(金星带)
  [199, 110, 94], // 6 粉橙(金星带)
  [124, 78, 84], // 7 紫灰(橙→蓝紫过渡)
  [44, 40, 62], // 8 深暗蓝紫(地平线)
  [44, 40, 62], // 9 深暗蓝紫(地平线)
];

/**
 * RvaLogo 组件 —— 渲染 RVA 块字符 logo,居中。
 * 宽度不足时左对齐(不截断,块字符截断会破坏字母形状)。
 */
export class RvaLogo implements Component {
  private cachedWidth = -1;
  private cachedLines: string[] | null = null;

  invalidate(): void {
    this.cachedLines = null;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }
    this.cachedWidth = width;
    const logoWidth = LOGO_CHARS[0]!.length;
    const pad = Math.max(0, Math.floor((width - logoWidth) / 2));
    const padStr = " ".repeat(pad);
    const out = LOGO_CHARS.map((chars, rowIdx) => {
      // 半块 ▀:上半=前景(像素 2·rowIdx),下半=背景(像素 2·rowIdx+1)。
      // 10 像素 6 色(2:1:2:2:1:2):主色带宽、过渡窄,相邻像素连续 → 无跳变。
      const top = SUNSET_RGB[rowIdx * 2]!;
      const bot = SUNSET_RGB[rowIdx * 2 + 1]!;
      const fg = truecolor(top[0], top[1], top[2], ANSI.cyan);
      const bg = truecolor(bot[0], bot[1], bot[2], "", "bg");
      let line = "";
      for (const ch of chars) {
        // █ 像素 → 双色半块 ▀;空格保持(不带背景色,避免色块污染字母间隙)。
        line += ch === "█" ? `${fg}${bg}▀${ANSI.reset}` : ch;
      }
      return `${padStr}${line}`;
    });
    this.cachedLines = out;
    return out;
  }
}
