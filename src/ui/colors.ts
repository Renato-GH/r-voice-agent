/**
 * 共享 ANSI 着色 —— UI 组件单一颜色来源。
 *
 * 约定:禁止硬编码颜色值,颜色优先用主题配置。
 * 本模块集中所有终端 ANSI 色码,各 UI 组件从这里引用,避免散落在多个文件里
 * 各自维护一份(改色时只需改一处,且不会出现"同一种黄在各文件不一致")。
 *
 * 例外:macOS 系统强调色(accent)的 RGB 采样表见下方 ACCENT_RGB —— 终端无法
 * 读取动态 accent 色,只能读 AppleAccentColor 索引查表近似(复现系统色所必需)。
 */

import { spawnSync } from "node:child_process";

/** ANSI 着色码集合。 */
export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m", // 亮黑(状态条 idle 用)
} as const;

/** 终端是否支持 24-bit truecolor(与系统 accent 检测同口径)。 */
const SUPPORTS_TRUECOLOR =
  process.env.COLORTERM === "truecolor" || process.env.COLORTERM === "24bit";

/**
 * 生成 truecolor 前景/背景色;不支持时回落到指定 ANSI 码。
 * layer="fg"(默认)→ 38;2 前景;layer="bg"→ 48;2 背景(半块字符 ▀▄ 双色块用)。
 */
export function truecolor(
  r: number,
  g: number,
  b: number,
  fallback: string,
  layer: "fg" | "bg" = "fg",
): string {
  const code = layer === "bg" ? 48 : 38;
  return SUPPORTS_TRUECOLOR ? `\x1b[${code};2;${r};${g};${b}m` : fallback;
}

/**
 * macOS 系统强调色(accent)→ RGB 采样(Apple system colors)。
 *
 * CLI 只能读 `defaults read -g AppleAccentColor` 的索引,拿不到动态 RGB;
 * 索引顺序对应「系统设置 → 外观 → 强调色」面板:0红 1橙 2黄 3绿 4蓝 5紫 6粉,
 * -1 石墨,键缺失=默认蓝。RGB 用 Apple 公开 system colors 近似复现。
 */
const ACCENT_RGB: Record<string, readonly [number, number, number]> = {
  "-1": [142, 142, 147], // Graphite
  "0": [255, 59, 48], // Red
  "1": [255, 149, 0], // Orange
  "2": [255, 204, 0], // Yellow
  "3": [52, 199, 89], // Green
  "4": [0, 122, 255], // Blue
  "5": [175, 82, 222], // Purple
  "6": [255, 45, 85], // Pink
};

let accentColorCache: string | undefined;

/**
 * 返回跟随 macOS 系统强调色的前景色(用户称呼用),带来「与系统一致」的观感。
 *
 * - macOS:读 AppleAccentColor 索引 → ACCENT_RGB 查表 → truecolor(`\x1b[38;2;R;G;Bm`)。
 * - 非 macOS / 不支持 truecolor / 读取失败 → 回落标准 ANSI 蓝。
 * - 结果 memoize(系统 accent 极少变,进程内读一次即可)。
 */
export function getAccentColor(): string {
  if (accentColorCache) return accentColorCache;

  let rgb: readonly [number, number, number] | undefined;
  if (process.platform === "darwin") {
    try {
      const out = spawnSync("defaults", ["read", "-g", "AppleAccentColor"], {
        encoding: "utf8",
      });
      const idx = out.stdout.trim();
      // 缺失键(默认多色)= 蓝;未知索引也回落蓝。
      rgb = ACCENT_RGB[idx] ?? ACCENT_RGB["4"];
    } catch {
      /* 读取失败 → 回落蓝 */
    }
  }

  accentColorCache = rgb
    ? truecolor(rgb[0], rgb[1], rgb[2], ANSI.blue)
    : ANSI.blue;
  return accentColorCache;
}

/**
 * RVA UI 装饰配色 —— 效仿 Pi TUI 低饱和青蓝调。
 *
 * RGB 经数码测色计从 Pi TUI 实测采样;不支持 truecolor 时回落 ANSI 近似色,
 * 与 getAccentColor() 同口径(读 COLORTERM)。改色只动此处,各组件自动跟随。
 */
export const PI_CYAN = truecolor(149, 189, 183, ANSI.cyan); // 主色:标题字/边框/标签/RVA 自称
export const PI_BLUE = truecolor(136, 161, 187, ANSI.blue); // 二级:分割线/版本号/cwd
