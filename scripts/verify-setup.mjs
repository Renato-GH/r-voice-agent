/**
 * verify-components 的副作用前置模块 — 必须是首个 import(ESM 按声明序求值)。
 *
 * voice-log 在 import 时锁定落盘路径:task-runner → voice-log 进入静态导入链,本文件必须在任何 dist 模块求值前
 * 把 RVA_VOICE_LOG 指到临时目录,否则测试会在仓库根产生 voice.log。
 * 顺带这也真实测试了"路由在 import 时锁定"的性质。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "rva-verify-"));
process.env.RVA_VOICE_LOG = join(dir, "voice.log");
// 断言写的是中文文案:固定界面语言,不随跑测试的机器变。
process.env.RVA_LANG = "zh";

export { dir };
