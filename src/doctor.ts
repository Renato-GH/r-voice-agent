/**
 * rva doctor — 一次检查运行环境与认证。
 *
 * 面向「换台电脑」:不用读日志,一屏看清缺什么。只报 key 是否已设置
 * 与来源,不输出值。有 ✗ 项时退出码 1。
 */

import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { RVA_USER_CONFIG_PATH, type RvaUserConfig } from "./rva-config.js";
import { RVA_KEY_SPECS, RVA_KEYS_PATH, ignoredKeyFileVars, keySource } from "./rva-keys.js";
import { createPiModelRuntime, ensurePiAgentDir } from "./agent/pi-home.js";
import { findChrome } from "./audio/aec/find-chrome.js";
import { SoxAudioDriver } from "./audio/sox-driver.js";
import { readPackageJson } from "./ui/title-pane.js";
import { padRight } from "./ui/pad.js";
import { errMsg } from "./errors.js";

type Level = "ok" | "warn" | "fail";
interface Check {
  level: Level;
  label: string;
  detail: string;
}

const MARK: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗" };

/** "a.b.c" 版本比较(只比数字段,够用于 engines 下限)。 */
function versionAtLeast(actual: string, min: string): boolean {
  const a = actual.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

function checkNode(): Check {
  const min = readPackageJson().engines?.node?.replace(/^>=\s*/, "");
  const actual = process.versions.node;
  if (!min) return { level: "ok", label: "Node", detail: actual };
  return versionAtLeast(actual, min)
    ? { level: "ok", label: "Node", detail: `${actual}(要求 >= ${min})` }
    : { level: "fail", label: "Node", detail: `${actual} 太旧,要求 >= ${min}` };
}

async function checkAudio(config: RvaUserConfig): Promise<Check[]> {
  const chrome = findChrome();
  const probe = await new SoxAudioDriver().probe();
  const soxOk = probe.captureAvailable && probe.playbackAvailable;
  return [
    chrome
      ? { level: "ok", label: "Chrome(AEC)", detail: chrome }
      : { level: config.aec ? "fail" : "warn", label: "Chrome(AEC)", detail: "未找到 Google Chrome;回声消除需要它" },
    soxOk
      ? { level: "ok", label: "sox", detail: "已安装" }
      : {
          level: config.aec ? "warn" : "fail",
          label: "sox",
          detail: `未安装(brew install sox);${config.aec ? "AEC 不可用时的降级录放音需要" : "关闭 AEC 时录放音需要"}`,
        },
  ];
}

/** key 未设置时是否必需(按当前配置的线路与后台 Agent)。 */
function keyRequired(name: string, config: RvaUserConfig): boolean {
  switch (name) {
    case "STEPFUN_RVA_KEY":
      return true;
    case "RVA_OPENAI_API_KEY":
      return config.voiceBackend !== "cascading";
    case "ANTHROPIC_AUTH_TOKEN":
      // 直连官方用 ANTHROPIC_API_KEY 也算 Claude 已认证。
      return config.agentProvider === "claude" && !keySource("ANTHROPIC_API_KEY");
    default:
      return false;
  }
}

async function checkKeys(config: RvaUserConfig): Promise<Check[]> {
  const checks: Check[] = [];
  for (const spec of RVA_KEY_SPECS) {
    const source = keySource(spec.name);
    if (source) {
      checks.push({ level: "ok", label: spec.label, detail: `已设置(${source})` });
    } else if (keyRequired(spec.name, config)) {
      checks.push({ level: "fail", label: spec.label, detail: "未设置(当前配置需要)" });
    } else {
      checks.push({ level: "ok", label: spec.label, detail: "未设置(当前配置不需要)" });
    }
  }
  const ignored = ignoredKeyFileVars();
  if (ignored.length > 0) {
    checks.push({
      level: "warn",
      label: "keys.env",
      detail: `已忽略 ${ignored.join("、")}:只认 ANTHROPIC_* 与 *_KEY / *_TOKEN 变量`,
    });
  }
  return checks;
}

async function checkPi(config: RvaUserConfig): Promise<Check> {
  const level: Level = config.agentProvider === "pi" ? "fail" : "warn";
  try {
    const agentDir = await ensurePiAgentDir();
    const runtime = await createPiModelRuntime(agentDir);
    const settings = SettingsManager.create(process.cwd(), agentDir);
    const provider = settings.getDefaultProvider();
    const modelId = settings.getDefaultModel();
    if (!provider || !modelId) {
      return { level, label: "Pi 模型", detail: `${join(agentDir, "settings.json")} 未设默认模型` };
    }
    const name = `${provider}/${modelId}`;
    if (!runtime.getModel(provider, modelId)) {
      return { level, label: "Pi 模型", detail: `${name} 不在 ${join(agentDir, "models.json")} 里` };
    }
    if (!runtime.hasConfiguredAuth(provider)) {
      return { level, label: "Pi 模型", detail: `${name} 缺 key(检查 models.json 的 apiKey 引用的变量)` };
    }
    return { level: "ok", label: "Pi 模型", detail: name };
  } catch (err) {
    return { level, label: "Pi 模型", detail: `检查失败:${errMsg(err)}` };
  }
}

/** 跑全部检查并打印,返回进程退出码。 */
export async function runDoctor(config: RvaUserConfig): Promise<number> {
  const checks: Check[] = [
    checkNode(),
    ...(await checkAudio(config)),
    ...(await checkKeys(config)),
    await checkPi(config),
  ];
  const width = Math.max(...checks.map((c) => visibleWidth(c.label)));
  console.log(`rva doctor(配置 ${RVA_USER_CONFIG_PATH} · key ${RVA_KEYS_PATH})`);
  console.log(`当前:${config.voiceBackend} 线路 · 后台 Agent ${config.agentProvider}\n`);
  for (const c of checks) console.log(`  ${MARK[c.level]} ${padRight(c.label, width)}  ${c.detail}`);
  const failed = checks.filter((c) => c.level === "fail").length;
  console.log(failed > 0 ? `\n${failed} 项需要处理;key 用 rva setup → API Key 填写。` : "\n全部就绪。");
  return failed > 0 ? 1 : 0;
}
