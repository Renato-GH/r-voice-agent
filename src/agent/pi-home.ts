/**
 * RVA 专用的 Pi 配置目录 — ~/.rva/pi(替代共用 ~/.pi/agent)。
 *
 * Pi SDK 的 createAgentSession({ agentDir }) 让 models.json / settings.json /
 * auth.json / sessions / skills 全部从这里读,本机没装 Pi 也能直接用;RVA 内切换
 * Pi 模型只改这里,不动全局 Pi。
 *
 * 首次初始化(目录里还没有 settings.json 时):
 *   - 本机有全局 Pi:复制 models.json,settings.json 只取默认模型相关字段
 *     (packages/extensions 指向全局安装的包,不复制)
 *   - 没有:写入 Stepfun 模板,key 引用 $STEPFUN_RVA_KEY(与语音层共用一个 key)
 * 之后不再碰,用户手改或 RVA 写入的配置都保留。
 *
 * Pi 模型切换(setup「Pi 模型」/ `/model`)读写这里的 settings.json 默认模型。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { ModelRuntime, SettingsManager, resolveModelScopeWithDiagnostics } from "@earendil-works/pi-coding-agent";
import { RVA_USER_CONFIG_DIR } from "../rva-config.js";
import { T } from "../i18n/index.js";

export const PI_AGENT_DIR = join(RVA_USER_CONFIG_DIR, "pi");
const GLOBAL_PI_DIR = join(homedir(), ".pi", "agent");

/** 从全局 settings.json 继承的字段(只取模型选择,不带包/扩展/界面设置)。 */
const INHERITED_SETTINGS = ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels"] as const;

const stepfunModel = (id: string, name: string, contextWindow: number, maxTokens: number, allEfforts = false) => ({
  id,
  name,
  reasoning: true,
  // step-5 支持到 max;step-3.7-flash 只认 low/medium/high。不支持的档位标 null。
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: allEfforts ? "xhigh" : null, max: allEfforts ? "max" : null },
  input: ["text", "image"],
  contextWindow,
  maxTokens,
});

/** 无全局 Pi 时的模板(Step Plan 套餐端点,与语音层同一端点/同一 key)。 */
export const PI_MODELS_TEMPLATE = {
  providers: {
    stepfun: {
      baseUrl: "https://api.stepfun.ai/step_plan/v1",
      api: "openai-completions",
      apiKey: "$STEPFUN_RVA_KEY",
      compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
      models: [
        stepfunModel("step-3.7-flash", "Step 3.7 Flash", 262_144, 65_536),
        stepfunModel("step-5", "Step 5", 1_000_000, 1_000_000, true),
      ],
    },
  },
};

export const PI_SETTINGS_TEMPLATE = {
  defaultProvider: "stepfun",
  defaultModel: "step-5",
  // 可选范围限定在 Stepfun:keys.env 里的 ANTHROPIC_AUTH_TOKEN 会让 Pi 内置的
  // anthropic 目录也算「有 key」,不限定的话 /model 会列出一串用不了的模型。
  enabledModels: ["stepfun/*"],
};

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

/** 先写 tmp 再 rename:初始化以「文件存在」判断已完成,写一半崩溃留下的坏文件不会再被补齐。 */
async function atomically(path: string, write: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await write(tmp);
  await rename(tmp, path);
}

const writeJson = (path: string, data: unknown): Promise<void> =>
  atomically(path, (tmp) => writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8"));

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

let ensured: Promise<string> | null = null;

/** 确保 ~/.rva/pi 已初始化,返回目录路径。进程内只做一次;失败下次调用重试。 */
export function ensurePiAgentDir(): Promise<string> {
  ensured ??= initPiAgentDir().catch((err: unknown) => {
    ensured = null;
    throw err;
  });
  return ensured;
}

async function initPiAgentDir(): Promise<string> {
  const settingsPath = join(PI_AGENT_DIR, "settings.json");
  if (await exists(settingsPath)) return PI_AGENT_DIR;
  await mkdir(PI_AGENT_DIR, { recursive: true });

  const modelsPath = join(PI_AGENT_DIR, "models.json");
  const globalModels = join(GLOBAL_PI_DIR, "models.json");
  const globalSettings = await readJson(join(GLOBAL_PI_DIR, "settings.json"));
  if (!(await exists(modelsPath))) {
    if (await exists(globalModels)) await atomically(modelsPath, (tmp) => copyFile(globalModels, tmp));
    else await writeJson(modelsPath, PI_MODELS_TEMPLATE);
  }

  const inherited = globalSettings
    ? Object.fromEntries(INHERITED_SETTINGS.filter((k) => k in globalSettings).map((k) => [k, globalSettings[k]]))
    : {};
  // settings.json 最后写:它是「已初始化」标记,中途失败下次会补齐。
  await writeJson(settingsPath, Object.keys(inherited).length > 0 ? inherited : PI_SETTINGS_TEMPLATE);
  return PI_AGENT_DIR;
}

/** 按 agentDir 建 Pi 的模型/认证运行时(与 createAgentSession({ agentDir }) 读同一组文件)。 */
export function createPiModelRuntime(agentDir: string): Promise<ModelRuntime> {
  return ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
}

/** 模型引用串 "provider/id"(Pi settings 的 enabledModels 与 `/model` 参数同一写法)。 */
export const piModelRef = (m: { provider: string; id: string }): string => `${m.provider}/${m.id}`;

/** "provider/id" → [provider, id];id 本身可含 `/`,只按第一个 `/` 切。 */
export function splitPiModelRef(ref: string): [provider: string, id: string] | null {
  const i = ref.indexOf("/");
  return i > 0 && i < ref.length - 1 ? [ref.slice(0, i), ref.slice(i + 1)] : null;
}

export interface PiModelChoices {
  /** 当前默认模型(settings.json;未设时 undefined)。 */
  current?: string;
  /** 可切换的模型:已配 key 的模型;settings 有 enabledModels 时只列其匹配的。 */
  available: string[];
}

/**
 * 可选模型列表:Pi 内置 provider 目录很大,有 enabledModels(Pi 的 Ctrl+P 轮换范围,
 * 支持 `stepfun/*` 这类通配)就按 Pi 自己的解析规则限定,避免一屏几十个模型。
 */
export async function listPiModels(
  runtime: ModelRuntime,
  settings: SettingsManager,
  current?: string,
): Promise<PiModelChoices> {
  const patterns = settings.getEnabledModels() ?? [];
  const models =
    patterns.length > 0
      ? (await resolveModelScopeWithDiagnostics(patterns, runtime)).scopedModels.map((s) => s.model)
      : await runtime.getAvailable();
  return { current, available: [...new Set(models.map(piModelRef))] };
}

/** 读默认模型与可选列表(无 Pi 会话时用:setup 菜单、会话建立前的 `/model`)。 */
export async function readPiModels(cwd = process.cwd()): Promise<PiModelChoices> {
  const agentDir = await ensurePiAgentDir();
  const settings = SettingsManager.create(cwd, agentDir);
  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  const current = provider && modelId ? `${provider}/${modelId}` : undefined;
  return listPiModels(await createPiModelRuntime(agentDir), settings, current);
}

/** 写默认模型到 ~/.rva/pi/settings.json(下次建 Pi 会话生效)。 */
export async function setPiDefaultModel(ref: string, cwd = process.cwd()): Promise<void> {
  const parts = splitPiModelRef(ref);
  if (!parts) throw new Error(T.agent.modelFormat(ref));
  const settings = SettingsManager.create(cwd, await ensurePiAgentDir());
  settings.setDefaultModelAndProvider(...parts);
  await settings.flush();
}
