/**
 * RVA 斜杠命令清单 —— 补全菜单与 /help 的单一来源。
 * 执行逻辑在 cli.ts handleSlashCommand(理解层之前本地拦截,不进时间线)。
 * 独立成模块是为了组件测试可 import(cli.ts 是入口,有副作用)。
 */

import type { SlashCommand } from "@earendil-works/pi-tui";

/**
 * RVA 斜杠命令清单:补全菜单与 /help 同源(/help 由此生成,不再手写第二份);
 * 执行在 handleSlashCommand,新增命令两处都要加。
 */
export const RVA_SLASH_COMMANDS: SlashCommand[] = [
  { name: "effort", description: "切换推理强度(无参查询两层)", argumentHint: "<level> | agent <level> | llm <level>" },
  { name: "agent", description: "切换 Agent 后端", argumentHint: "<pi|claude>" },
  { name: "model", description: "查看/切换 Pi 模型(无参列出可选)", argumentHint: "<序号|provider/id>" },
  { name: "voice", description: "开关语音(运行时切换)" },
  { name: "status", description: "查看当前后端/模型/档位/会话与日志路径" },
  { name: "clear", description: "重置会话(RVA 记忆 + Agent 会话,取消在跑任务,不可撤销)" },
  { name: "help", description: "显示可用命令" },
  { name: "quit", description: "退出 RVA" },
];

/** /help 文本:由 RVA_SLASH_COMMANDS 生成(命令 + 参数 + 说明,每条一行)。 */
export function formatSlashHelp(cmds: readonly SlashCommand[] = RVA_SLASH_COMMANDS): string {
  const lines = cmds.map((c) => `  /${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""} — ${c.description ?? ""}`);
  return `[命令]\n${lines.join("\n")}`;
}

/**
 * /model 参数解析:序号(1 起)、完整 provider/id,或只写 id 且唯一匹配。
 * 返回目标模型,或歧义时的候选列表,或 null(没有匹配)。
 */
export function resolveModelArg(arg: string, available: readonly string[]): string | string[] | null {
  if (/^\d+$/.test(arg)) return available[Number(arg) - 1] ?? null;
  if (available.includes(arg)) return arg;
  const byId = available.filter((ref) => ref.endsWith(`/${arg}`));
  if (byId.length === 1) return byId[0]!;
  return byId.length > 1 ? byId : null;
}
