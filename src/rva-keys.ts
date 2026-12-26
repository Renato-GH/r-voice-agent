/**
 * API key 文件 — ~/.rva/keys.env。
 *
 * 让 RVA 不依赖 shell 配置也能拿到全部认证:rva setup 的「API Key」子菜单写这个
 * 文件,启动时 loadKeysFile() 把它并入 process.env。Stepfun / OpenAI 读环境变量、
 * Claude Code 子进程继承 process.env、Pi 的 models.json 用 `$变量名` 引用——四路
 * 都不用再各自认文件。
 *
 * 优先级:shell 已有的环境变量优先,keys.env 只补缺。ANTHROPIC_* 按组处理:shell 里已有 Claude 认证(AUTH_TOKEN
 * 或 API_KEY)就整组用 shell 的;否则清掉 shell 残留的 ANTHROPIC_* 后整组用文件的
 * ——逐变量补缺会把 shell 的 BASE_URL 和文件的 token 拼成一套,请求发错端点。
 *
 * 只认 key 类变量名(isKeyVarName:ANTHROPIC_* 与 *_KEY / *_TOKEN),其余忽略并由 doctor
 * 提示——这个文件会被照着别人发的内容手改,NODE_OPTIONS / DYLD_* / NODE_TLS_REJECT_UNAUTHORIZED
 * 这类变量进了 process.env 会改 RVA 自身与子进程的行为。
 */

import { dirname, join } from "node:path";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { parseEnvFile, parseEnvLine } from "./config.js";
import { RVA_USER_CONFIG_DIR } from "./rva-config.js";

export const RVA_KEYS_PATH = join(RVA_USER_CONFIG_DIR, "keys.env");

/** setup 菜单列出的 key(其余 key 类变量可手改 keys.env 添加,加载规则相同)。 */
export interface KeySpec {
  name: string;
  label: string;
  description: string;
  /** 敏感值:界面只显示是否已设置,不回显内容。 */
  secret: boolean;
}

export const RVA_KEY_SPECS: readonly KeySpec[] = [
  {
    name: "STEPFUN_RVA_KEY",
    label: "Stepfun key",
    description: "必填。cascading 语音识别/合成/理解与三条线路的摘要压缩都用它;Pi 默认模型(Stepfun)也用它",
    secret: true,
  },
  {
    name: "RVA_OPENAI_API_KEY",
    label: "OpenAI key",
    description: "realtime / live 线路需要;只用 cascading 可不填",
    secret: true,
  },
  {
    name: "ANTHROPIC_AUTH_TOKEN",
    label: "Claude token",
    description: "后台 Agent 用 Claude Code 时需要(代理端点的 token,如 Z.ai);用 Pi 可不填",
    secret: true,
  },
  {
    name: "ANTHROPIC_BASE_URL",
    label: "Claude 端点",
    description: "Claude 代理端点地址(如 Z.ai 的 Anthropic 兼容地址);直连 Anthropic 官方留空",
    secret: false,
  },
];

const ANTHROPIC_PREFIX = "ANTHROPIC_";
const CLAUDE_AUTH_VARS = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;

const hasValue = (env: NodeJS.ProcessEnv, name: string): boolean => Boolean(env[name]?.trim());

/** keys.env 采纳的变量名:ANTHROPIC_* 整组,或以 _KEY / _TOKEN 结尾(Pi models.json 引用的 provider key 也在内)。 */
export function isKeyVarName(name: string): boolean {
  return name.startsWith(ANTHROPIC_PREFIX) || /_(KEY|TOKEN)$/.test(name);
}

/**
 * 把 keys.env 的变量并入 env(就地修改),返回实际采用的变量名。
 * 纯逻辑(env 可注入),规则见文件头。
 */
export function applyKeys(env: NodeJS.ProcessEnv, fileVars: ReadonlyMap<string, string>): Set<string> {
  const vars = new Map([...fileVars].filter(([name]) => isKeyVarName(name)));
  const applied = new Set<string>();
  for (const [name, value] of vars) {
    if (name.startsWith(ANTHROPIC_PREFIX) || hasValue(env, name)) continue;
    env[name] = value;
    applied.add(name);
  }
  const shellHasClaudeAuth = CLAUDE_AUTH_VARS.some((n) => hasValue(env, n));
  const fileHasClaudeAuth = CLAUDE_AUTH_VARS.some((n) => vars.has(n));
  if (!shellHasClaudeAuth && fileHasClaudeAuth) {
    for (const name of Object.keys(env)) {
      if (name.startsWith(ANTHROPIC_PREFIX)) delete env[name];
    }
    for (const [name, value] of vars) {
      if (!name.startsWith(ANTHROPIC_PREFIX)) continue;
      env[name] = value;
      applied.add(name);
    }
  }
  return applied;
}

/** 本进程从 keys.env 采用的变量(setup / doctor 显示来源用)。 */
let appliedFromFile = new Set<string>();
/** 启动时 shell 已有 Claude 认证:keys.env 的 ANTHROPIC_* 整组不生效。 */
let claudeGroupFromShell = false;
/** keys.env 里因不是 key 类变量名而忽略的变量(doctor 提示用)。 */
let ignoredFromFile: string[] = [];

/** 启动时调用一次:读 keys.env 并入 process.env。文件不存在视为空。 */
export async function loadKeysFile(): Promise<void> {
  claudeGroupFromShell = CLAUDE_AUTH_VARS.some((n) => hasValue(process.env, n));
  let text: string;
  try {
    text = await readFile(RVA_KEYS_PATH, "utf8");
  } catch {
    return;
  }
  const vars = parseEnvFile(text);
  ignoredFromFile = [...vars.keys()].filter((name) => !isKeyVarName(name));
  appliedFromFile = applyKeys(process.env, vars);
}

/** keys.env 里被忽略的非 key 变量名(须在 loadKeysFile 之后调用)。 */
export const ignoredKeyFileVars = (): readonly string[] => ignoredFromFile;

export type KeySource = "keys.env" | "环境变量" | null;

/** 变量当前生效值的来源(须在 loadKeysFile 之后调用)。 */
export function keySource(name: string): KeySource {
  if (appliedFromFile.has(name)) return "keys.env";
  return hasValue(process.env, name) ? "环境变量" : null;
}

/**
 * 写进 keys.env 后运行时仍以 shell 为准的变量(须在 loadKeysFile 之后调用)。
 * ANTHROPIC_* 按组判断:shell 有 Claude 认证时,文件里这一组任何变量都不生效,
 * 哪怕 shell 本身没设这个名字(如只填 BASE_URL)。
 */
export function shadowedByShell(names: Iterable<string>): string[] {
  return [...names].filter((name) =>
    name.startsWith(ANTHROPIC_PREFIX) ? claudeGroupFromShell : keySource(name) === "环境变量",
  );
}

const KEYS_FILE_HEADER = `# RVA API key(rva setup 写入,也可手改;格式 KEY=value,# 开头为注释)
# shell 环境变量优先,这里只补缺;ANTHROPIC_* 整组生效(shell 已有 Claude 认证时整组忽略)。
# 只认 ANTHROPIC_* 与 *_KEY / *_TOKEN 变量,其他名字忽略(rva doctor 会列出)。
`;

/**
 * 一行 `NAME=value`:值含空白、`#` 或引号时加引号,否则 parseEnvLine 读回会把 ` #…` 当行尾注释
 * 截掉。单双引号都有的值无从安全引用,原样写。
 */
export function formatEnvLine(name: string, value: string): string {
  if (!/[\s#'"]/.test(value)) return `${name}=${value}`;
  if (!value.includes("'")) return `${name}='${value}'`;
  if (!value.includes('"')) return `${name}="${value}"`;
  return `${name}=${value}`;
}

/**
 * 把修改合进 keys.env 文本:同名行原地替换(重复行删掉),新变量追加,
 * 值为 null 删除该变量。注释与其他变量原样保留。纯函数。
 */
export function upsertEnvText(text: string, updates: ReadonlyMap<string, string | null>): string {
  const pending = new Map(updates);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const name = parseEnvLine(line)?.[0];
    if (!name || !updates.has(name)) {
      out.push(line);
      continue;
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const value = updates.get(name);
    if (value != null) out.push(formatEnvLine(name, value));
    pending.delete(name);
  }
  while (out.length > 0 && out.at(-1) === "") out.pop();
  for (const [name, value] of pending) {
    if (value != null) out.push(formatEnvLine(name, value));
  }
  return out.join("\n") + "\n";
}

/**
 * 写入 keys.env(原子写,权限 600——文件里全是明文 key)。
 * 只有文件不存在才从文件头起步;读不了(权限等)直接抛错——此前任何读错误都当空文件,
 * 改一个 key 会把其余 key 整个覆盖掉。
 */
export async function saveKeys(updates: ReadonlyMap<string, string | null>, path = RVA_KEYS_PATH): Promise<void> {
  if (updates.size === 0) return;
  await mkdir(dirname(path), { recursive: true });
  let text = KEYS_FILE_HEADER;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, upsertEnvText(text, updates), { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}
