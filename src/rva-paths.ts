/** ~/.rva 的位置和配置单字段的同步读取。独立成模块:i18n 和提示词在 import 时就要读配置,不能反过来依赖 rva-config。 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const RVA_USER_CONFIG_DIR = join(homedir(), ".rva");
export const RVA_USER_CONFIG_PATH = join(RVA_USER_CONFIG_DIR, "config.json");

/** 同步读 config.json 的一个字段;没有配置文件或内容损坏返回 undefined。 */
export function readUserConfigField(name: string): unknown {
  try {
    return (JSON.parse(readFileSync(RVA_USER_CONFIG_PATH, "utf8")) as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}
