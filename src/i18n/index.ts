/**
 * 界面语言。import 时定下来,进程内不变(--help、斜杠命令清单等都是模块级常量)。
 *
 * T 只管给人看的文字:菜单、状态栏、提示、报错。助手的播报语、时间线事件和发给模型的
 * 短文字在 assistant.ts,长提示词在各自的模块里;它们也按这里的 LANG 选中英文。
 *
 * 顺序:RVA_LANG → ~/.rva/config.json 的 language → 系统语言 → 英文。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { RVA_USER_CONFIG_PATH } from "../rva-paths.js";
import { en, type Messages } from "./en.js";
import { zh } from "./zh.js";

export type Lang = "en" | "zh";
/** config.json 里的取值:auto = 跟随系统。 */
export type LangSetting = "auto" | Lang;

/** "zh-Hans-IT"、"zh_CN.UTF-8" → zh;"en-GB" 及其他语言 → en;空值 → null(没有信息)。 */
export function langFromTag(tag: string | undefined | null): Lang | null {
  const t = tag?.trim();
  if (!t || /^(C|POSIX)(\.|$)/i.test(t)) return null;
  return /^zh([-_.]|$)/i.test(t) ? "zh" : "en";
}

function langFromConfig(): Lang | null {
  try {
    const v = (JSON.parse(readFileSync(RVA_USER_CONFIG_PATH, "utf8")) as { language?: unknown }).language;
    return v === "en" || v === "zh" ? v : null;
  } catch {
    return null; // 没有配置文件或内容损坏:跟随系统。
  }
}

/** macOS 看系统语言列表的第一项:终端里的 LANG 常被终端 App 固定成 en_US,不代表用户的选择。 */
function langFromSystem(): Lang | null {
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("defaults", ["read", "-g", "AppleLanguages"], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const first = langFromTag(/[A-Za-z][\w-]*/.exec(out)?.[0]);
      if (first) return first;
    } catch {
      // 读不到就看环境变量。
    }
  }
  const { LC_ALL, LC_MESSAGES, LANG } = process.env;
  return langFromTag(LC_ALL || LC_MESSAGES || LANG);
}

export const LANG: Lang = langFromTag(process.env.RVA_LANG) ?? langFromConfig() ?? langFromSystem() ?? "en";

/** 当前语言的文案。 */
export const T: Messages = LANG === "zh" ? zh : en;

/** 各语言里「你」的默认称呼。首次启动会把它写进 config.json,换语言后仍要认得出是默认值。 */
export const DEFAULT_USER_LABELS: readonly string[] = [en.labels.you, zh.labels.you];
