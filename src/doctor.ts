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
import { RVA_KEY_SPECS, RVA_KEYS_PATH, ignoredKeyFileVars, keySource, keySourceLabel } from "./rva-keys.js";
import { createPiModelRuntime, ensurePiAgentDir } from "./agent/pi-home.js";
import { findChrome } from "./audio/aec/find-chrome.js";
import { SoxAudioDriver } from "./audio/sox-driver.js";
import { readPackageJson } from "./ui/title-pane.js";
import { padRight } from "./ui/pad.js";
import { errMsg } from "./errors.js";
import { T } from "./i18n/index.js";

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
    ? { level: "ok", label: "Node", detail: T.doctor.nodeOk(actual, min) }
    : { level: "fail", label: "Node", detail: T.doctor.nodeOld(actual, min) };
}

async function checkAudio(config: RvaUserConfig): Promise<Check[]> {
  const chrome = findChrome();
  const probe = await new SoxAudioDriver().probe();
  const soxOk = probe.captureAvailable && probe.playbackAvailable;
  return [
    chrome
      ? { level: "ok", label: "Chrome(AEC)", detail: chrome }
      : { level: config.aec ? "fail" : "warn", label: "Chrome(AEC)", detail: T.doctor.chromeMissing },
    soxOk
      ? { level: "ok", label: "sox", detail: T.doctor.installed }
      : {
          level: config.aec ? "warn" : "fail",
          label: "sox",
          detail: T.doctor.soxMissing(config.aec),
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
      checks.push({ level: "ok", label: spec.label, detail: T.doctor.keySet(keySourceLabel(source)) });
    } else if (keyRequired(spec.name, config)) {
      checks.push({ level: "fail", label: spec.label, detail: T.doctor.keyNeeded });
    } else {
      checks.push({ level: "ok", label: spec.label, detail: T.doctor.keyOptional });
    }
  }
  const ignored = ignoredKeyFileVars();
  if (ignored.length > 0) {
    checks.push({
      level: "warn",
      label: "keys.env",
      detail: T.doctor.ignoredVars(ignored.join(T.common.listSep)),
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
      return { level, label: T.doctor.piLabel, detail: T.doctor.piNoDefault(join(agentDir, "settings.json")) };
    }
    const name = `${provider}/${modelId}`;
    if (!runtime.getModel(provider, modelId)) {
      return { level, label: T.doctor.piLabel, detail: T.doctor.piNotListed(name, join(agentDir, "models.json")) };
    }
    if (!runtime.hasConfiguredAuth(provider)) {
      return { level, label: T.doctor.piLabel, detail: T.doctor.piNoKey(name) };
    }
    return { level: "ok", label: T.doctor.piLabel, detail: name };
  } catch (err) {
    return { level, label: T.doctor.piLabel, detail: T.doctor.checkFailed(errMsg(err)) };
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
  console.log(T.doctor.header(RVA_USER_CONFIG_PATH, RVA_KEYS_PATH));
  console.log(`${T.doctor.current(config.voiceBackend, config.agentProvider)}\n`);
  for (const c of checks) console.log(`  ${MARK[c.level]} ${padRight(c.label, width)}  ${c.detail}`);
  const failed = checks.filter((c) => c.level === "fail").length;
  console.log(`\n${failed > 0 ? T.doctor.failed(failed) : T.doctor.allOk}`);
  return failed > 0 ? 1 : 0;
}
