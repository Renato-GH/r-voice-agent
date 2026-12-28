/** ~/.rva 的位置。独立成模块:i18n 在 import 时就要读配置,不能反过来依赖 rva-config。 */
import { homedir } from "node:os";
import { join } from "node:path";

export const RVA_USER_CONFIG_DIR = join(homedir(), ".rva");
export const RVA_USER_CONFIG_PATH = join(RVA_USER_CONFIG_DIR, "config.json");
