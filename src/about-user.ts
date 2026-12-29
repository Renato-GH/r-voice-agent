/**
 * config.json 的 aboutUser:关于用户的一两句话(比如住在哪里),接在三条线路系统提示词的用户介绍后面。
 * 提示词是模块级常量,所以和界面语言一样在 import 时读一次,改了下次启动生效。
 */
import { readUserConfigField } from "./rva-paths.js";

const MAX_CHARS = 500;

/** 换行并成空格、限长;不是字符串或为空返回空串。 */
export function normalizeAboutUser(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_CHARS) : "";
}

const aboutUser = normalizeAboutUser(readUserConfigField("aboutUser"));

/** 直接拼在中文句号后面。 */
export const ABOUT_USER_ZH = aboutUser;
/** 英文前面要有空格。 */
export const ABOUT_USER_EN = aboutUser && ` ${aboutUser}`;
