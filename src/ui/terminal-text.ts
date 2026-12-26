/**
 * 外部文本上屏前去掉终端控制序列。
 *
 * Agent 读到的文件内容、命令输出、模型回复会经 resultSummary / text_delta
 * 原样进 pi-tui Text/Markdown,而 pi-tui 不过滤控制字符(核实 1.0.3 源码):
 * 恶意文件里的 OSC 52(写剪贴板)、光标移动、清屏、标题改写都会直达终端。
 *
 * 做法:先按结构删掉 ESC 开头的序列(OSC/DCS/CSI/两字节),再删剩余的
 * C0/C1 控制字符(保留 \t \n;\r\n 归一为 \n,孤立 \r 会让后文覆盖本行,删)。
 * 流式 delta 逐块过滤时,序列可能被切在两块之间——ESC 本身无论如何都会被
 * 删掉,序列不可能在终端里成形,残留的参数字符只是可见文本,可接受。
 * 只用于外部内容:RVA 自己拼的着色行不经过这里。
 */

const ESC_SEQUENCE =
  // OSC / DCS / SOS / PM / APC:到 BEL 或 ST 为止(未终止则吞到串尾)
  // | CSI:参数 + 中间字节 + 终止字节
  // | 其余两字节 ESC 序列
  /\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\s\S]?/g;
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

export function stripTerminalControls(text: string): string {
  if (!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) return text; // 常见路径零分配
  return text.replace(/\r\n/g, "\n").replace(ESC_SEQUENCE, "").replace(CONTROL_CHARS, "");
}
