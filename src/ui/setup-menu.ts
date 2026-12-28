/**
 * setup 菜单 — 用 Pi TUI 的 SettingsList 实现交互式配置向导。
 *
 * 用 Pi TUI 组件:
 *   - 上下键移动焦点
 *   - Enter/Space 循环切换枚举值
 *   - Esc/Ctrl+C 放弃修改并退出(遵循 SettingsList 原生 cancel 语义)
 *   - 保存 = 移到列表末项「保存并退出」按 Enter(显式动作,不再 Esc 顺带保存)
 *
 * 两级(2026-10-24):主列表放通用项(启动模式 / 语音线路 / AEC / 对话层推理强度 /
 * 后台 Agent / Agent 推理强度),API Key、称呼与三条线路的专属设置各进一个子菜单
 * (Enter 进入,Esc 返回主列表);当前线路在主列表标「(当前)」。
 * 保存写入 ~/.rva/config.json 与 ~/.rva/keys.env,下次 rva 直接生效。
 */

import {
  TuiMainScreen,
  ProcessTerminal,
  SettingsList,
  type SettingItem,
  type SettingsListTheme,
  type TuiInputListenerResult,
  type Component,
  Input,
  Text,
  VStack,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import {
  AVAILABLE_TTS_VOICES,
  labelVoice,
  LIVE_VOICES,
  REALTIME_VOICES,
  STEPFUN_LLM_MODELS,
  parseEnvLine,
} from "../config.js";
import {
  type RvaUserConfig,
  saveUserConfig,
  REASONING_LEVELS,
  isRvaReasoning,
  resolveUserLabel,
} from "../rva-config.js";
import { RVA_KEY_SPECS, keySource, keySourceLabel, saveKeys, shadowedByShell, type KeySpec } from "../rva-keys.js";
import { readPiModels, setPiDefaultModel, type PiModelChoices } from "../agent/pi-home.js";
import { errMsg } from "../errors.js";
import { T, type LangSetting } from "../i18n/index.js";
import { ANSI as C } from "./colors.js";

/** SettingsList 的着色 theme。 */
const setupTheme: SettingsListTheme = {
  label: (text, selected) =>
    selected ? `${C.bold}${C.cyan}❯ ${text}${C.reset}` : `  ${text}`,
  value: (text, selected) =>
    selected ? `${C.bold}${C.green}${text}${C.reset}` : `${C.yellow}${text}${C.reset}`,
  description: (text) => `${C.dim}${text}${C.reset}`,
  cursor: " ",
  hint: (text) => `${C.dim}${text}${C.reset}`,
};

/** cascading 可选音色:套餐 7 个 + customVoices;手改填了列表外的当前值也列出。 */
function ttsVoiceChoices(config: RvaUserConfig): string[] {
  return [...new Set([...AVAILABLE_TTS_VOICES, ...config.customVoices, config.voice])];
}

type Line = RvaUserConfig["voiceBackend"];

const LANG_SETTINGS: readonly LangSetting[] = ["auto", "en", "zh"];

/** 语言名用各自的写法,看不懂当前界面的人也能找到自己的语言。 */
function languageDisplay(lang: LangSetting): string {
  return lang === "en" ? "English" : lang === "zh" ? "简体中文" : T.setup.languageAuto;
}

function agentLabelDisplay(config: RvaUserConfig): string {
  return config.agentLabel === "auto" ? T.labels.followAgent : config.agentLabel;
}

/** 子菜单项(值枚举同主列表;子菜单内改值即写回 config,关闭时主列表只刷新摘要)。 */
function lineItems(line: Line, config: RvaUserConfig): SettingItem[] {
  switch (line) {
    case "cascading":
      return [
        {
          id: "vad",
          label: T.setup.vad,
          currentValue: config.vad === "silero" ? "silero" : "energy",
          values: ["silero", "energy"],
          description: T.setup.vadDesc,
        },
        {
          id: "voice",
          label: T.setup.ttsVoice,
          currentValue: labelVoice(config.voice),
          values: ttsVoiceChoices(config).map(labelVoice),
          description: T.setup.ttsVoiceDesc,
        },
        {
          id: "llmModel",
          label: T.setup.stepfunModel,
          currentValue: config.llmModel,
          // 手改 config.json 填了列表外的模型名时也列出,避免选项里找不到当前值。
          values: (STEPFUN_LLM_MODELS as readonly string[]).includes(config.llmModel)
            ? [...STEPFUN_LLM_MODELS]
            : [config.llmModel, ...STEPFUN_LLM_MODELS],
          description: T.setup.stepfunModelDesc,
        },
      ];
    case "realtime":
      return [
        {
          id: "realtimeVad",
          label: T.setup.turnDetection,
          currentValue: config.realtimeVad === "server" ? "server_vad" : "semantic_vad",
          values: ["server_vad", "semantic_vad"],
          description: T.setup.turnDetectionDesc,
        },
        {
          id: "realtimeVoice",
          label: T.setup.voice,
          currentValue: config.realtimeVoice,
          values: [...REALTIME_VOICES],
          description: T.setup.realtimeVoiceDesc,
        },
      ];
    case "live":
      return [
        {
          id: "liveVoice",
          label: T.setup.voice,
          currentValue: config.liveVoice,
          values: [...LIVE_VOICES],
          description: T.setup.liveVoiceDesc,
        },
      ];
  }
}

function lineSummary(line: Line, config: RvaUserConfig): string {
  switch (line) {
    case "cascading":
      return `${config.vad} · ${labelVoice(config.voice)} · ${config.llmModel}`;
    case "realtime":
      return `${config.realtimeVad === "server" ? "server_vad" : "semantic_vad"} · ${config.realtimeVoice}`;
    case "live":
      return config.liveVoice;
  }
}

const LINES: readonly Line[] = ["cascading", "realtime", "live"];
const LINE_DESCRIPTIONS: Record<Line, string> = {
  cascading: T.setup.cascadingDesc,
  realtime: T.setup.realtimeDesc,
  live: T.setup.liveDesc,
};

function lineLabel(line: Line, config: RvaUserConfig): string {
  return `${T.setup.lineSettings(line)}${config.voiceBackend === line ? T.setup.current : ""}`;
}

function labelItems(config: RvaUserConfig): SettingItem[] {
  return [
    {
      id: "userLabel",
      label: T.setup.userLabel,
      currentValue: resolveUserLabel(config),
      values: [T.labels.you, T.labels.me],
      description: T.setup.userLabelDesc,
    },
    {
      id: "agentLabel",
      label: T.setup.agentLabel,
      currentValue: agentLabelDisplay(config),
      values: ["RVA", T.labels.followAgent, "Pi", "Claude"],
      description: T.setup.agentLabelDesc,
    },
  ];
}

/** setup 里改过、待保存的 key(null = 删除)。 */
type KeyEdits = Map<string, string | null>;

/** 不属于 RvaUserConfig、保存时另写文件的 setup 状态。 */
interface SetupExtras {
  keyEdits: KeyEdits;
  /** Pi 可选模型(打开菜单前读取;读取失败为 null)。 */
  piModels: PiModelChoices | null;
  /** 选中的 Pi 默认模型(未改动为 undefined)。 */
  piModel?: string;
}

function piModelItem(piModels: PiModelChoices | null): SettingItem {
  const description = T.setup.piModelDesc;
  if (!piModels || piModels.available.length === 0) {
    return {
      id: "piModel",
      label: T.setup.piModel,
      currentValue: piModels?.current ?? T.setup.piModelNone,
      description: `${description}${T.common.sentenceSep}${T.setup.piModelNoneDesc}`,
    };
  }
  const { current, available } = piModels;
  return {
    id: "piModel",
    label: T.setup.piModel,
    currentValue: current ?? T.setup.notSetParen,
    values: current && !available.includes(current) ? [current, ...available] : available,
    description,
  };
}

function keyStatus(spec: KeySpec, edits: KeyEdits): string {
  if (edits.has(spec.name)) {
    const v = edits.get(spec.name);
    if (v == null) return T.setup.keyDelete;
    return spec.secret ? T.setup.keyPendingSecret : T.setup.keyPending(v);
  }
  const source = keySource(spec.name);
  if (!source) return T.setup.keyNotSet;
  const from = keySourceLabel(source);
  return spec.secret ? T.setup.keySet(from) : `${process.env[spec.name]} · ${from}`;
}

function keysSummary(edits: KeyEdits): string {
  const set = RVA_KEY_SPECS.filter((spec) =>
    edits.has(spec.name) ? edits.get(spec.name) != null : keySource(spec.name) !== null,
  ).length;
  return T.setup.keysSummary(set, RVA_KEY_SPECS.length, edits.size > 0);
}

/**
 * 单个 key 的输入视图:回车提交(留空 = 删除),Esc 取消。敏感值只显示圆点与长度,
 * 不回显——填 key 时可能有人在旁边看屏幕。粘贴整行 `NAME=value` 也认。
 */
class KeyInputView implements Component {
  private readonly input = new Input();

  constructor(
    private readonly spec: KeySpec,
    onSubmit: (value: string | null) => void,
    onCancel: () => void,
  ) {
    this.input.focused = true;
    this.input.onSubmit = (raw) => {
      const v = raw.trim();
      const parsed = parseEnvLine(v);
      const value = parsed?.[0] === spec.name ? parsed[1] : v;
      onSubmit(value || null);
    };
    this.input.onEscape = onCancel;
  }

  handleInput(data: string): void {
    this.input.handleInput(data);
  }

  invalidate(): void {
    this.input.invalidate();
  }

  render(width: number): string[] {
    const value = this.input.getValue();
    const field = this.spec.secret
      ? [`> ${"•".repeat(Math.min(value.length, 32))}${value.length > 0 ? ` ${C.dim}${T.setup.chars(value.length)}${C.reset}` : ""}`]
      : this.input.render(width);
    return [
      `${C.bold}${C.cyan}› ${this.spec.label}(${this.spec.name})${C.reset}`,
      `${C.dim}${this.spec.description}${C.reset}`,
      "",
      ...field,
      "",
      `${C.dim}${T.setup.keyInputHint}${C.reset}`,
    ].map((line) => truncateToWidth(line, width));
  }
}

function keyItems(edits: KeyEdits): SettingItem[] {
  return RVA_KEY_SPECS.map((spec) => ({
    id: `__key_${spec.name}`,
    label: spec.label,
    currentValue: keyStatus(spec, edits),
    description: spec.description,
    submenu: (_current, done) =>
      new KeyInputView(
        spec,
        (value) => {
          edits.set(spec.name, value);
          done(keyStatus(spec, edits));
        },
        () => done(),
      ),
  }));
}

/**
 * 主列表:通用 → 后台 Agent(含 Pi 模型)→ API Key › → 显示称呼 › → 三条线路 › → 动作项。
 * 线路专属设置收进子菜单(submenu 由调用方注入,子菜单要读写 runSetupMenu 的 config)。
 * 首项「启动模式」与末两项动作项的位置是 e2e 键位导航的锚点(Enter 翻转首项、↑×2 = 保存),勿挪。
 */
function buildItems(
  get: () => RvaUserConfig,
  extras: SetupExtras,
  submenu: (title: string, items: () => SettingItem[], summary: () => string) => SettingItem["submenu"],
): SettingItem[] {
  const config = get();
  const { keyEdits } = extras;
  return [
    {
      id: "mode",
      label: T.setup.mode,
      currentValue: config.mode === "voice" ? T.setup.modeVoice : T.setup.modeText,
      values: [T.setup.modeVoice, T.setup.modeText],
      description: T.setup.modeDesc,
    },
    {
      id: "voiceBackend",
      label: T.setup.backend,
      currentValue: config.voiceBackend,
      values: [...LINES],
      description: T.setup.backendDesc,
    },
    {
      id: "aec",
      label: T.setup.aec,
      currentValue: config.aec ? T.setup.on : T.setup.off,
      values: [T.setup.on, T.setup.off],
      description: T.setup.aecDesc,
    },
    {
      id: "llmReasoning",
      label: T.setup.llmReasoning,
      currentValue: config.llmReasoning,
      values: [...REASONING_LEVELS],
      description: T.setup.llmReasoningDesc,
    },
    {
      id: "agentProvider",
      label: T.setup.agent,
      currentValue: config.agentProvider === "pi" ? "pi" : "claude",
      values: ["claude", "pi"],
      description: T.setup.agentDesc,
    },
    {
      id: "reasoning",
      label: T.setup.reasoning,
      currentValue: config.reasoning,
      values: [...REASONING_LEVELS],
      description: T.setup.reasoningDesc,
    },
    piModelItem(extras.piModels),
    {
      id: "__keys",
      label: `${T.setup.keysTitle} ›`,
      currentValue: keysSummary(keyEdits),
      description: T.setup.keysDesc,
      submenu: submenu(T.setup.keysTitle, () => keyItems(keyEdits), () => keysSummary(keyEdits)),
    },
    {
      id: "__labels",
      label: `${T.setup.labelsTitle} ›`,
      currentValue: `${resolveUserLabel(config)} / ${agentLabelDisplay(config)}`,
      description: T.setup.labelsDesc,
      submenu: submenu(
        T.setup.labelsTitle,
        () => labelItems(get()),
        () => `${resolveUserLabel(get())} / ${agentLabelDisplay(get())}`,
      ),
    },
    ...LINES.map(
      (line): SettingItem => ({
        id: `__line_${line}`,
        label: `${lineLabel(line, config)} ›`,
        currentValue: lineSummary(line, config),
        description: LINE_DESCRIPTIONS[line],
        submenu: submenu(
          T.setup.lineSettings(line),
          () => lineItems(line, get()),
          () => lineSummary(line, get()),
        ),
      }),
    ),
    {
      id: "language",
      label: T.setup.language,
      currentValue: languageDisplay(config.language),
      values: LANG_SETTINGS.map(languageDisplay),
      description: T.setup.languageDesc,
    },
    // 动作项:单元素 values 让 Enter/Space 触发 onChange,在 runSetupMenu 里拦截退出。
    {
      id: "__save",
      label: T.setup.save,
      currentValue: "",
      values: [T.setup.saveValue],
      description: T.setup.saveDesc,
    },
    {
      id: "__discard",
      label: T.setup.discard,
      currentValue: "",
      values: [T.setup.discardValue],
      description: T.setup.discardDesc,
    },
  ];
}

/** 把列表里的显示值反映回 RvaUserConfig。 */
function applyChange(config: RvaUserConfig, id: string, displayValue: string): RvaUserConfig {
  switch (id) {
    case "mode":
      return { ...config, mode: displayValue === T.setup.modeVoice ? "voice" : "text" };
    case "aec":
      return { ...config, aec: displayValue === T.setup.on };
    case "vad":
      return { ...config, vad: displayValue === "silero" ? "silero" : "energy" };
    case "voiceBackend":
      return {
        ...config,
        voiceBackend:
          displayValue === "realtime" || displayValue === "live" ? displayValue : "cascading",
      };
    case "realtimeVad":
      return {
        ...config,
        realtimeVad: displayValue === "server_vad" ? "server" : "semantic",
      };
    case "realtimeVoice":
      return (REALTIME_VOICES as readonly string[]).includes(displayValue)
        ? { ...config, realtimeVoice: displayValue }
        : config;
    case "liveVoice":
      return (LIVE_VOICES as readonly string[]).includes(displayValue)
        ? { ...config, liveVoice: displayValue }
        : config;
    case "agentProvider":
      return { ...config, agentProvider: displayValue === "pi" ? "pi" : "claude" };
    case "voice": {
      // displayValue 是显示名,反查 voice ID。
      const voiceId = ttsVoiceChoices(config).find((v) => labelVoice(v) === displayValue);
      return voiceId ? { ...config, voice: voiceId } : config;
    }
    case "reasoning":
      return isRvaReasoning(displayValue)
        ? { ...config, reasoning: displayValue }
        : config;
    case "llmReasoning":
      return isRvaReasoning(displayValue)
        ? { ...config, llmReasoning: displayValue }
        : config;
    case "llmModel":
      return { ...config, llmModel: displayValue };
    case "userLabel":
      return { ...config, userLabel: displayValue };
    case "agentLabel":
      return {
        ...config,
        agentLabel: displayValue === T.labels.followAgent ? "auto" : displayValue,
      };
    case "language":
      return { ...config, language: LANG_SETTINGS.find((l) => languageDisplay(l) === displayValue) ?? "auto" };
    default:
      return config;
  }
}

/**
 * 包装 SettingsList:过滤组件内置的英文 hint 行("Enter/Space to change · …")。
 * 该文案硬编码在 pi-tui 里改不了,且与 RVA 自己的中文提示重复、语义有出入。
 * 匹配不到时原样放行(包升级改了文案也只是多显示一行,无害)。
 */
class HintFilteredSettingsList implements Component {
  constructor(private readonly inner: SettingsList) {}

  handleInput(data: string): void {
    this.inner.handleInput(data);
  }

  invalidate(): void {
    this.inner.invalidate();
  }

  render(width: number): string[] {
    return this.inner.render(width).filter((l) => !l.includes("Enter/Space to change"));
  }
}

/** 子菜单视图:标题 + 列表 + 返回提示(VStack 只管渲染不转发按键,输入直交列表)。 */
class SubmenuView implements Component {
  private readonly stack: VStack;

  constructor(title: string, private readonly list: Component) {
    this.stack = new VStack(
      [
        new Text(`› ${title}`, 0, 0, (t) => `${C.bold}${C.cyan}${t}${C.reset}`),
        list,
        new Text(T.setup.back, 0, 0, (t) => `${C.dim}${t}${C.reset}`),
      ],
      { gap: 1 },
    );
  }

  handleInput(data: string): void {
    this.list.handleInput?.(data);
  }

  invalidate(): void {
    this.stack.invalidate();
  }

  render(width: number): string[] {
    return this.stack.render(width);
  }
}

/**
 * 运行 setup 向导。阻塞直到用户退出,返回最终配置、待写 key 与是否保存。
 * Esc/Ctrl+C 或「放弃修改并退出」→ saved:false;「保存并退出」→ saved:true。
 */
export async function runSetupMenu(
  saved: RvaUserConfig,
  piModels: PiModelChoices | null = null,
): Promise<{ config: RvaUserConfig; extras: SetupExtras; saved: boolean }> {
  return new Promise((resolve) => {
    let config = { ...saved };
    const extras: SetupExtras = { keyEdits: new Map(), piModels };
    const terminal = new ProcessTerminal();
    const tui = new TuiMainScreen(terminal);

    const title = new Text(T.setup.title, 0, 0, (t) => `${C.bold}${C.cyan}${t}${C.reset}`);
    const hint = new Text(T.setup.hint, 0, 0, (t) => `${C.dim}${t}${C.reset}`);

    const done = (persisted: boolean) => {
      removeInput();
      try {
        tui.stop();
      } catch {
        // 忽略。
      }
      resolve({ config, extras, saved: persisted });
    };

    // 子菜单打开期间 Esc 交给子菜单(返回主列表),不触发整体放弃。
    let submenuOpen = false;
    const submenu =
      (title: string, subItems: () => SettingItem[], summary: () => string): SettingItem["submenu"] =>
      (_current, close) => {
        submenuOpen = true;
        const list = subItems();
        const back = () => {
          submenuOpen = false;
          close(summary());
        };
        const inner = new HintFilteredSettingsList(
          new SettingsList(list, list.length, setupTheme, (id, v) => {
            config = applyChange(config, id, v);
          }, back),
        );
        return new SubmenuView(title, inner);
      };

    const items = buildItems(() => config, extras, submenu);
    const settings = new HintFilteredSettingsList(
      new SettingsList(
        items,
        items.length, // 可视高度 = 全部项(动作项必须无滚动直达,e2e 键位导航依赖)
        setupTheme,
        (id, newValue) => {
          if (id === "__save") {
            done(true);
            return;
          }
          if (id === "__discard") {
            done(false);
            return;
          }
          // 子菜单关闭回传的是摘要串,值已在子菜单里写回 config。
          if (id.startsWith("__")) return;
          if (id === "piModel") {
            extras.piModel = newValue === piModels?.current ? undefined : newValue;
            return;
          }
          config = applyChange(config, id, newValue);
          if (id === "voiceBackend") {
            // 「(当前)」标记跟着语音线路走(SettingsList 持有同一批 item 对象)。
            for (const item of items) {
              const line = item.id.startsWith("__line_") ? (item.id.slice(7) as Line) : null;
              if (line) item.label = `${lineLabel(line, config)} ›`;
            }
            settings.invalidate();
          }
        },
        () => done(false), // onCancel:Esc 触发,放弃修改
      ),
    );

    const root = new VStack([title, settings, hint], { gap: 1 });
    tui.addChild(root);
    tui.setFocus(settings);

    // 拦截 Esc/Ctrl+C = 放弃修改退出(子菜单里 Esc 放行 = 返回上一级);其余按键交给 SettingsList。
    const inputListener = (data: string): TuiInputListenerResult => {
      // 用 matchesKey 而非原始字节:Kitty 键盘协议下 Ctrl+C/Esc 是 CSI-u 编码,
      // `\x03`/`\x1b` 比对失效;release 事件不算按键
      // (inputListeners 路径不过滤,同主界面 cli.ts 的拦截)。
      if (isKeyRelease(data)) return { consume: false };
      if (matchesKey(data, "ctrl+c") || (matchesKey(data, "escape") && !submenuOpen)) {
        done(false);
        return { consume: true };
      }
      return { consume: false };
    };
    const removeInput = tui.addInputListener(inputListener);

    tui.start();
  });
}

/**
 * setup 子命令入口:运行向导,用户选择保存时写入 ~/.rva/config.json 与 keys.env。
 */
export async function runSetupCommand(saved: RvaUserConfig): Promise<void> {
  const piModels = await readPiModels().catch(() => null);
  const { config, extras, saved: persisted } = await runSetupMenu(saved, piModels);
  const { keyEdits, piModel } = extras;
  if (!persisted) {
    process.stdout.write(`\n${T.setup.discarded}\n`);
    return;
  }
  // key 先写、各自报告:此前 config 先写,keys.env 写失败时异常冒到 main 报「启动失败」,
  // config 已改、刚粘贴的 key 却没了也没说清。
  process.stdout.write("\n");
  const failed: string[] = [];
  const save = (what: string, fn: () => Promise<void>): Promise<boolean> =>
    fn().then(
      () => true,
      (err: unknown) => {
        failed.push(what);
        process.stdout.write(`${T.setup.saveFailed(what, errMsg(err))}\n`);
        return false;
      },
    );
  if (keyEdits.size > 0 && (await save(T.setup.whatKeys, () => saveKeys(keyEdits)))) {
    process.stdout.write(`${T.setup.keysSaved}\n`);
    const shadowed = shadowedByShell(keyEdits.keys());
    if (shadowed.length > 0) {
      process.stdout.write(`${T.setup.shadowed(shadowed.join(T.common.listSep))}\n`);
    }
  }
  if (await save(T.setup.whatConfig, () => saveUserConfig(config))) {
    process.stdout.write(`${T.setup.configSaved}\n`);
  }
  if (piModel && (await save(T.setup.whatPiModel, () => setPiDefaultModel(piModel)))) {
    process.stdout.write(`${T.setup.piModelSaved(piModel)}\n`);
  }
  if (failed.length > 0) {
    process.stdout.write(`${T.setup.someFailed(failed.join(T.common.listSep))}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${T.setup.next}\n`);
}
