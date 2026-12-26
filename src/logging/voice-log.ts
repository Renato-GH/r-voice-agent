/**
 * voice.log 落盘日志 — 语音/VAD/AEC 关键事件排障通道。
 *
 * 日志路由必须在模块图加载前锁定。本模块在
 * import 时解析一次目标路径;所有消费者(silero-adapter / browser-audio-driver /
 * cascading-backend)静态 import 本模块,ESM 求值先于任何函数体——运行期改
 * 路径无效,与 pino 在 import 时读 LOG_FILE 同理。
 *
 * 目标:~/.rva/logs/voice-<cwd 目录名>.log(目录名规则与会话线
 * 同构,多实例按项目分文件不互写。此前写 $PWD/voice.log,ASR 转写片段会
 * 泄入无 gitignore 的仓库历史)。环境变量 RVA_VOICE_LOG 可覆盖。懒打开:
 * 首条日志才建目录/文件,`rva --help` / `rva setup` 等无语音路径不产生空文件。
 *
 * 只写文件,绝不写终端——终端 stderr 调试通道(2026-08-30 起默认静默,
 * RVA_VAD_DEBUG / RVA_AEC_DEBUG 控制)与本通道独立,落盘不得把输出引回
 * 终端破坏 TUI 画面。写失败静默吞掉:调试日志永远不影响主流程。
 *
 * 单文件上限 VOICE_LOG_MAX_BYTES,超过即轮转为 `<路径>.1`(只留一份旧档):
 * 再出循环写日志的 bug 也写不满磁盘(2026-10-25 实发:异常兜底重入,16GB)。
 */

import { closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { RVA_LOG_DIR, cwdSlug } from "../rva-config.js";

/** voice.log 实际路径(/status 展示;RVA_VOICE_LOG 可覆盖)。 */
export const VOICE_LOG_PATH =
  process.env.RVA_VOICE_LOG ??
  join(RVA_LOG_DIR, `voice-${cwdSlug(process.cwd())}.log`);

/** 单文件大小上限;正常使用几个月才几百 KB,到这个量级说明在循环写。 */
export const VOICE_LOG_MAX_BYTES = 32 * 1024 * 1024;

/** 已打开的文件描述符;null = 尚未打开或上次失败(下次调用重试打开)。 */
let fd: number | null = null;
/** 当前文件已有字节数(打开时取 fstat,之后按写入累加);非普通文件(如 RVA_VOICE_LOG=/dev/null)记 -Infinity,不轮转。 */
let size = 0;

/**
 * 追加一行:`<ISO 时间戳> [<scope>] <msg> <obj?>`。
 * obj 仅接受可 JSON 序列化的纯数据(Record/数组/原始值)。
 */
export function voiceLog(
  scope: string,
  msg: string,
  obj?: unknown,
): void {
  try {
    if (fd !== null && size >= VOICE_LOG_MAX_BYTES) {
      closeSync(fd);
      fd = null;
      renameSync(VOICE_LOG_PATH, `${VOICE_LOG_PATH}.1`);
    }
    if (fd === null) {
      mkdirSync(dirname(VOICE_LOG_PATH), { recursive: true });
      fd = openSync(VOICE_LOG_PATH, "a");
      const st = fstatSync(fd);
      size = st.isFile() ? st.size : -Infinity;
    }
    const extra = obj === undefined ? "" : ` ${JSON.stringify(obj)}`;
    size += writeSync(fd, `${new Date().toISOString()} [${scope}] ${msg}${extra}\n`);
  } catch {
    // 先关再丢:写失败(如 ENOSPC)每次都会重开,不关会每次调用泄漏一个 fd。
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略。
      }
    }
    fd = null;
  }
}
