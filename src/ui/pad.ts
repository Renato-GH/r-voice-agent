/**
 * pad —— 按 visibleWidth 对齐/补齐的共享工具(ANSI + 中文双宽感知)。
 *
 * 关键契约:返回值的可见宽度「恰为 w」。
 *   - 不足 → 补空格(右对齐补右侧 / 左对齐补左侧)
 *   - 超长 → 截断(truncateToWidth,截右侧)
 *
 * 抽出前 footer/title 各有一份「超长原样返回」的实现,会让长 cwd / 长
 * 模型名撑破两列对齐和边框。统一到这里后调用方无需再单独截断。
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** 左对齐:内容在左,右侧补空格到 w;超长截断右侧。 */
export function padRight(s: string, w: number): string {
  const len = visibleWidth(s);
  if (len > w) return truncateToWidth(s, w);
  if (len < w) return s + " ".repeat(w - len);
  return s;
}

/** 右对齐:左侧补空格到 w;超长截断右侧(保留前缀,如模型名)。 */
export function padLeft(s: string, w: number): string {
  const len = visibleWidth(s);
  if (len > w) return truncateToWidth(s, w);
  if (len < w) return " ".repeat(w - len) + s;
  return s;
}
