/** 简体中文文案。结构以 en.ts 为准。 */
import type { Messages } from "./en.js";

export const zh: Messages = {
  common: { none: "无", listSep: "、", sentenceSep: "。" },

  labels: { you: "你", me: "我", followAgent: "跟随 Agent" },

  help: `rva — Renato Voice Agent(语音驱动的编码 Agent)

用法:
  rva [选项]

子命令:
  setup                 交互式配置向导(模式/AEC/VAD/Agent/音色/推理/API Key),写入 ~/.rva/
  doctor                检查运行环境与 API key 是否就绪

选项:
  --text, -t           本次强制文本模式(不启动音频,不持久化;会话中 /voice 可随时开启语音)
  --no-aec             禁用 AEC,用 sox 驱动(默认 Chrome AEC)
  --vad <type>         VAD 类型:silero(默认) | energy
  --agent <provider>   Agent 后端:pi | claude(覆盖配置)
  --help, -h           显示此帮助
  --version, -v        显示版本号

VAD 参数(环境变量):
  RVA_VAD_POS_THRESHOLD   语音概率上限(silero 默认 0.6)
  RVA_VAD_NEG_THRESHOLD   静音概率下限(silero 默认 0.4)
  RVA_VAD_MIN_SPEECH_FRAMES  持续多少帧发 speech_start(silero 默认 8)
  RVA_VAD_REDEMPTION_FRAMES  静音多少帧发 speech_end(silero 默认 48≈1.5s)

界面语言:
  RVA_LANG=en|zh         覆盖 rva setup 里的设置;默认跟随系统语言

示例:
  rva                    按 setup 配置的启动模式进入(语音 = silero VAD + AEC)
  rva --text             本次强制文本模式
  rva --agent pi         强制用 Pi Agent
  rva setup              配置向导(改完保存不进入主界面)
  rva doctor             换电脑后先跑一遍,看缺什么
`,

  cli: {
    audioUnavailable: (capture, playback) =>
      `音频设备不可用(录音:${capture},播放:${playback})。macOS: brew install sox`,
    vadFallback:
      "[语音] silero VAD 初始化失败,已降级为 energy VAD(嘈杂环境切轮准确度可能下降;可显式 --vad energy 指定)。",
    noAecWarning:
      "[语音] 警告:未启用 AEC(sox 直连)。realtime 模式下 RVA 会听见自己的播报,可能导致自我打断死循环——建议开 AEC 或用 cascading 后端。",
    taskBadge: (elapsed) => `⚙ 任务 ${elapsed}`,

    agentAlready: (p) => `[Agent] 当前已是 ${p}。`,
    agentSwitched: (p) => `[Agent] 已切换到 ${p}。`,
    agentUsage: (current) => `[用法] /agent <pi|claude>。当前: ${current}`,
    agentSwitchFailed: (e) => `Agent 切换出错: ${e}`,

    llmRoleCascading: "理解路由 + 记忆压缩",
    llmRoleOther: "汇报摘要 + 记忆压缩",
    modelNotReported: "(首个任务前未回报)",
    status: (s) =>
      [
        "[状态]",
        `  语音后端: ${s.backend} · 对话模型: ${s.convModel} · 语音${s.voiceOn ? "开" : "关"}`,
        `  LLM 层: ${s.llmModel}(${s.llmRole})· 档位: ${s.llmEffort}`,
        `  Agent: ${s.agent} · 模型: ${s.agentModel} · 档位: ${s.agentEffort}`,
        `  会话: ${s.session}`,
        `  日志: ${s.log}`,
      ].join("\n"),

    effortCurrent: (agent, llm) =>
      `[推理强度] Agent: ${agent} · LLM: ${llm}。/effort <level> 同设 · /effort agent|llm <level> 单设`,
    effortUsage: (levels, agent, llm) =>
      `[用法] /effort <${levels}> | /effort <agent|llm> <level>。当前 Agent: ${agent} · LLM: ${llm}`,
    effortLiveAgentOnly: (level) =>
      `[推理强度] Agent → ${level};LLM 档位 live 后端不支持(GPT-Live 无此配置),已忽略`,
    effortLiveUnsupported: "[推理强度] live 后端不支持 LLM 档位(GPT-Live 无此配置)",
    effortSet: (scope, level, note) => `[推理强度] ${scope} → ${level}${note}`,
    effortRealtimeNote: (level) => `(realtime reasoning:${level})`,
    effortStepfunNote: (model: string) => `(${model} 最高 high,按 high 执行)`,

    modelFixed: (agent) =>
      `[模型] ${agent} 的模型由端点配置决定(ANTHROPIC_*),RVA 内不切换。/agent pi 后可用 /model。`,
    modelCurrentMark: " ← 当前",
    modelList: (agent, lines) => `[模型] ${agent} 可选模型:\n${lines}\n/model <序号|provider/id> 切换`,
    modelNone: "[模型] 没有可用模型:检查 ~/.rva/pi/models.json 与对应 key(rva doctor)。",
    modelAmbiguous: (arg, matches) => `[模型] "${arg}" 匹配多个:${matches},请写完整 provider/id。`,
    modelUnknown: (arg) => `[模型] 没有 "${arg}"。/model 查看可选列表。`,
    modelAlready: (m) => `[模型] 当前已是 ${m}。`,
    modelSwitched: (m) => `[模型] 已切换到 ${m}(设为默认,下次启动沿用)。`,
    modelError: (e) => `[模型] ${e}`,

    sessionCleared: "[会话] 已重置(RVA 记忆 + Agent 会话)。",
    sessionResumed: (n) => `[会话] 已续接上次对话(${n} 条记录)。输入 /clear 重新开始`,
    unknownCommand: (text) => `[未知命令] ${text}。输入 /help 查看可用命令`,

    liveIdle:
      "[语音] Live 会话空闲中,仍在按时长计费(约 $3/小时)。不用语音时请退出,或切回 cascading/realtime。",
    liveLong: (min) =>
      `[语音] Live 会话已连续运行超过 ${min} 分钟(时长计费)。长时间挂机请退出或切回 cascading/realtime。`,
    keyMissing: (backend) => `RVA_OPENAI_API_KEY 未设置(${backend} 后端必需)`,
    voiceNotice: (m) => `[语音] ${m}`,

    eventDelegated: (label) => `(已将任务转交编码助手:${label})`,
    eventInterrupted: "(播报被打断)",
    eventNotAddressed: "(未回应:判断不是对助手说的)",

    understandingError: (e) => `理解层出错: ${e}`,
    understandingErrorDirect: (e) => `理解层出错，直送 agent: ${e}`,
    voiceError: (e) => `语音错误: ${e}`,
    voiceCrashed: (e) => `语音异常: ${e}`,
    voiceInitFailed: (e) => `语音初始化失败: ${e}`,
    voiceStartFailed: (e) => `语音启动失败: ${e}`,
    connectFailed: (e) => `会话连接失败: ${e}`,
    audioNotReady: "audio/VAD 未初始化(createCascadingConversation 前置条件不满足)",
    audioInitFallback: (e) => `音频初始化失败,以文本模式运行(输入 /voice 重试): ${e}`,
    audioVadInitFailed: (e) => `音频/VAD 初始化失败,语音不可用(可文本输入): ${e}`,
    conversationCreateFailed: (e) => `对话层创建失败: ${e}`,
    conversationLoopFailed: (e) => `对话主循环异常: ${e}`,
    initAudio: "[语音] 正在初始化音频…",
    initAudioVad: "[语音] 正在初始化音频与 VAD…",
    voiceOn: "[语音] 已开启。",
    voiceOffRealtime: "[语音] 已关闭(会话保持,文字回复)。输入 /voice 重新开启。",
    voiceOffLive: "[语音] 已关闭(会话保持,文字照常;注意 mute 期间仍按时长计费)。输入 /voice 重新开启。",
    voiceOffCascading: "[语音] 已关闭,切换到文本模式。输入 /voice 重新开启。",
    cascadingUsageNote: "按轮调用,无会话窗口",

    lockUnknown: "另一个正在启动的实例",
    lockHeld: (who, path) =>
      `当前目录已有 RVA 实例在运行(${who}):同一目录共用一条会话记忆,不能同时开两个。\n` +
      `如确认没有在运行,删除 ${path} 后重试。`,
    configLoadFailed: (e) => `配置加载失败: ${e}`,
    openaiKeyNeeded: (backend) =>
      `voiceBackend=${backend} 需要环境变量 RVA_OPENAI_API_KEY(严格匹配此名,不回落 OPENAI_API_KEY)。\n` +
      "运行 rva setup → API Key 填写 OpenAI key(写入 ~/.rva/keys.env),或在 setup 里切回 cascading 线路。",
    crashed: (ev, detail) => `RVA 异常退出(${ev}):${detail}`,
    startFailed: (e) => `rva 启动失败: ${e}`,
  },

  slash: {
    title: "[命令]",
    effort: "切换推理强度(无参查询两层)",
    agent: "切换 Agent 后端",
    model: "查看/切换 Pi 模型(无参列出可选)",
    modelArg: "<序号|provider/id>",
    voice: "开关语音(运行时切换)",
    status: "查看当前后端/模型/档位/会话与日志路径",
    clear: "重置会话(RVA 记忆 + Agent 会话,取消在跑任务,不可撤销)",
    help: "显示可用命令",
    quit: "退出 RVA",
  },

  doctor: {
    nodeOk: (v, min) => `${v}(要求 >= ${min})`,
    nodeOld: (v, min) => `${v} 太旧,要求 >= ${min}`,
    chromeMissing: "未找到 Google Chrome;回声消除需要它",
    installed: "已安装",
    soxMissing: (aec) =>
      `未安装(brew install sox);${aec ? "AEC 不可用时的降级录放音需要" : "关闭 AEC 时录放音需要"}`,
    keySet: (source) => `已设置(${source})`,
    keyNeeded: "未设置(当前配置需要)",
    keyOptional: "未设置(当前配置不需要)",
    ignoredVars: (names) => `已忽略 ${names}:只认 ANTHROPIC_* 与 *_KEY / *_TOKEN 变量`,
    piLabel: "Pi 模型",
    piNoDefault: (path) => `${path} 未设默认模型`,
    piNotListed: (name, path) => `${name} 不在 ${path} 里`,
    piNoKey: (name) => `${name} 缺 key(检查 models.json 的 apiKey 引用的变量)`,
    checkFailed: (e) => `检查失败:${e}`,
    header: (config, keys) => `rva doctor(配置 ${config} · key ${keys})`,
    current: (backend, agent) => `当前:${backend} 线路 · 后台 Agent ${agent}`,
    failed: (n) => `${n} 项需要处理;key 用 rva setup → API Key 填写。`,
    allOk: "全部就绪。",
  },

  keys: {
    sourceEnv: "环境变量",
    stepfunLabel: "Stepfun key",
    stepfun: "必填。cascading 语音识别/合成/理解与三条线路的摘要压缩都用它;Pi 默认模型(Stepfun)也用它",
    openai: "realtime / live 线路需要;只用 cascading 可不填",
    claudeToken: "后台 Agent 用 Claude Code 时需要(代理端点的 token,如 Z.ai);用 Pi 可不填",
    claudeEndpointLabel: "Claude 端点",
    claudeEndpoint: "Claude 代理端点地址(如 Z.ai 的 Anthropic 兼容地址);直连 Anthropic 官方留空",
    fileHeader: `# RVA API key(rva setup 写入,也可手改;格式 KEY=value,# 开头为注释)
# shell 环境变量优先,这里只补缺;ANTHROPIC_* 整组生效(shell 已有 Claude 认证时整组忽略)。
# 只认 ANTHROPIC_* 与 *_KEY / *_TOKEN 变量,其他名字忽略(rva doctor 会列出)。
`,
  },

  setup: {
    title: "rva 配置(↑↓ 选择 · Enter/Space 切换值)",
    hint: "› 项按 Enter 进入子菜单 · 完成后移到「保存并退出」按 Enter · Esc/Ctrl+C 放弃修改",
    back: "Esc 返回上一级",
    current: "(当前)",
    lineSettings: (line) => `${line} 设置`,

    mode: "启动模式",
    modeVoice: "语音",
    modeText: "文本",
    modeDesc: "语音:说话交互(需麦克风);文本:打字输入",
    backend: "语音线路",
    backendDesc:
      "cascading:Stepfun 级联(默认);realtime:OpenAI 实时语音;live:gpt-live-1.2 全双工(两者都需环境变量 RVA_OPENAI_API_KEY,live 按时长计费)",
    aec: "回声消除 AEC",
    on: "启用",
    off: "禁用",
    aecDesc: "三条线路通用。启用 Chrome 回声消除(推荐);禁用降级 sox,可能回声",
    llmReasoning: "对话层推理强度",
    llmReasoningDesc:
      "cascading 的输入理解 + 汇报摘要;realtime 映射为其推理档位;live 无此参数。step-3.7-flash 仅 low|medium|high(高档自动降级),step-5 五档都支持,运行时 /effort 可改",
    agent: "后台 Agent",
    agentDesc: "claude:Claude Code(默认);pi:earendil 编码 Agent。三条线路共用",
    reasoning: "Agent 推理强度",
    reasoningDesc: "后台 Agent(Pi/Claude)的任务思考深度,low 最快 → max 最深",
    language: "语言 / Language",
    languageAuto: "自动",
    languageDesc: "界面语言,也是助手默认说的语言;自动 = 跟随系统;下次启动 rva 生效",

    keysTitle: "API Key",
    keysDesc: "语音层 / OpenAI / Claude 的 key,保存到 ~/.rva/keys.env(shell 环境变量优先)",
    labelsTitle: "显示称呼",
    labelsDesc: "对话历史里你和 Agent 的显示名",
    userLabel: "你的称呼",
    userLabelDesc: "对话历史里你的显示名(默认 你);手改 config.json 可填任意值",
    agentLabel: "Agent 称呼",
    agentLabelDesc: "对话历史里 Agent 的显示名(默认 RVA);手改 config.json 可填任意值",

    save: "保存并退出",
    saveValue: "保存",
    saveDesc: "应用以上修改,写入 ~/.rva/config.json 与 keys.env",
    discard: "放弃修改并退出",
    discardValue: "退出",
    discardDesc: "不保存任何修改,保持原配置",

    cascadingDesc: "Stepfun 级联:VAD · TTS 音色 · Stepfun 模型",
    realtimeDesc: "OpenAI 实时语音:断句模式 · 音色",
    liveDesc: "gpt-live-1.2 全双工:音色",
    vad: "VAD 类型",
    vadDesc: "silero:神经网络抗噪(推荐);energy:轻量能量检测",
    ttsVoice: "TTS 音色",
    ttsVoiceDesc: "Stepfun 套餐 7 个音色 + 自定义克隆音色(在 ~/.rva/config.json 的 customVoices 里增删 voice ID)",
    stepfunModel: "Stepfun 模型",
    stepfunModelDesc: "cascading 的输入理解;三条线路的汇报摘要与记忆压缩也用它(默认 step-3.7-flash),重启生效",
    turnDetection: "断句模式",
    turnDetectionDesc:
      "server:静音断句,播报可打断(默认,文档背书);semantic:语义断句更稳,官方支持打断,但实测有时不触发",
    voice: "音色",
    realtimeVoiceDesc: "OpenAI 实时语音音色(默认 marin)",
    liveVoiceDesc:
      "gpt-live-1.2 音色(默认 marin):realtime 10 个 + Live 专属 38 个(含中/日/韩/西/德/法等语种音色);与 realtime 音色独立",

    piModel: "Pi 模型",
    piModelDesc:
      "后台 Agent 为 pi 时用的模型(写入 ~/.rva/pi/settings.json);运行中 /model 也能切。刚填的 key 重开 setup 后才进列表",
    piModelNone: "(无可用模型)",
    piModelNoneDesc: "当前没有已配 key 的模型,跑 rva doctor 看缺什么",
    notSetParen: "(未设置)",

    keyDelete: "待删除",
    keyPendingSecret: "待保存(已填写)",
    keyPending: (v) => `待保存 ${v}`,
    keyNotSet: "未设置",
    keySet: (source) => `已设置 · ${source}`,
    keysSummary: (n, total, edited) => `${n}/${total} 已设置${edited ? " · 有修改" : ""}`,
    chars: (n) => `(${n} 字符)`,
    keyInputHint: "粘贴后回车 · 留空回车 = 删除该项 · Esc 取消",

    discarded: "已放弃修改,配置保持不变。",
    saveFailed: (what, e) => `${what}保存失败:${e}`,
    whatKeys: "API key(~/.rva/keys.env)",
    whatConfig: "配置(~/.rva/config.json)",
    whatPiModel: "Pi 模型",
    keysSaved: "API key 已保存到 ~/.rva/keys.env",
    shadowed: (names) =>
      `注意:${names} 运行时以 shell 环境变量为准(ANTHROPIC_* 在 shell 已有 Claude 认证时整组用 shell 的),这次填的不会生效。`,
    configSaved: "配置已保存到 ~/.rva/config.json",
    piModelSaved: (m) => `Pi 模型已设为 ${m}`,
    someFailed: (names) => `${names}没有保存,其余已保存;重新运行 rva setup 再填一次。`,
    next: "下次直接运行 rva 即可使用;不确定是否就绪可运行 rva doctor。",
  },

  config: {
    voices: {
      "vibrant-youth": "活力青年(有声读物)",
      "lively-girl": "活泼女孩(有声读物)",
      "soft-spoken-gentleman": "温文尔雅(有声读物)",
      "magnetic-voiced-male": "磁性男声(有声读物)",
      zixinnansheng: "自信男声(情感陪伴)",
      "elegantgentle-female": "优雅女声(情感陪伴)",
      "livelybreezy-female": "活泼爽朗(客服)",
    },
    customVoice: (id) => `自定义 ${id}`,
    stepfunKeyMissing: (name) =>
      `找不到 Stepfun key:环境变量 ${name} 未设置。\n` +
      `运行 rva setup → API Key 填写 ${name}(写入 ~/.rva/keys.env)。`,
  },

  ui: {
    aiNotice: "你正在和 AI 对话，内容可能出错",
    tipsText: "回车发送 · esc 打断 · ctrl+c×2 或 ctrl+d 退出 · /help 看命令",
    tipsVoice: "说话交互 · esc 打断 · ctrl+c×2 退出 · /help 看命令",
    text: "文本",
    voice: "语音",
    backend: "后端",
    mode: "模式",
    effort: "推理",
    idle: "● 就绪",
    listening: "🎙 正在聆听",
    thinking: "⏳ 处理中",
    speaking: "🔊 播报中",
    footerText: (state) => `文本 ${state}`,
    voiceReady: "🎙 已开启",
    conversation: "对话",
    note: (n) => `(${n})`,
    fold: (n) => `…(还有 ${n} 行,ctrl+o 展开)`,
    agentStarted: (name) => `${name} 开始`,
    done: "完成",
    interrupted: "已打断",
    error: (m) => `错误: ${m}`,
  },

  agent: {
    disposed: (name) => `${name} 已 dispose`,
    promptActive: "上一轮 prompt 未结束(需先消费完事件流)",
    unknownProvider: (p) => `未知的 agentProvider: ${p}`,
    claudeAuthTitle: "Claude 认证失败",
    claudeAuthHint:
      "ANTHROPIC_AUTH_TOKEN 无效,或与 ANTHROPIC_BASE_URL 不是同一家。在 rva setup → API Key 里改好后重启 RVA" +
      "(shell 里已有 ANTHROPIC_* 认证时整组以 shell 为准,要改 shell 那边)",
    claudeAuthCheck: "Claude 认证失败,请检查 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL 是否正确加载",
    claudeBillingTitle: "Claude 端点报计费错误",
    claudeBillingHint: "检查该端点账户的余额或套餐",
    claudeDisconnected: "Claude 连接中断",
    claudeEnded: "Claude 连接已结束",
    claudeFailed: "Claude 执行出错",
    claudeUnchecked: "Claude 的安全检查没有完成,有操作没执行。可以再试一次;一直这样就换端点,或改用 Pi",
    modelSwitchBusy: "任务进行中,等完成后再切换模型",
    noSuchModel: (ref) => `没有这个模型:${ref}`,
    modelFormat: (ref) => `模型格式应为 provider/id:${ref}`,
  },

  voice: {
    contextLimit: "[上下文接近上限,触发影子重建]",
    reasonContext: "影子重建",
    reasonClear: "/clear 重置",
    reasonSeed: "种子重建",
    reasonDropped: "断线重连",
    timeoutRealtime: "连接超时:未收到会话配置确认(session.updated)",
    timeoutLive: "连接超时:未收到会话启动确认(session.started)",
    endedByServer: (reason) => `语音会话已被服务端结束(${reason}),正在重建。`,
    reconnectFailed: (e) => `会话重连失败: ${e}`,
    captureStopped: (reason) => `语音采集中断: ${reason};/voice off→on 可重开语音`,
    captureStoppedSession: (reason) => `语音采集中断: ${reason};会话保留(文字回复),/voice off→on 可重开语音`,
    captureError: (e) => `采音流异常: ${e}`,
    captureEnded: "采音流意外结束(音频源崩溃或断开)",
    queueOverflow: "连接中断,排队消息过多已丢弃",
    configRejected: (e) => `会话配置被服务器拒绝: ${e}`,
    connectionClosed: "连接已关闭",
    connectionClosedCode: (code, reason) => `连接关闭(code=${code} ${reason})`,
    reconnected: (reason) => `连接已重建(${reason}),会话从本地记忆恢复。`,
    aecDisconnected: (hint) => `AEC 浏览器连接断开(Chrome helper 退出或页面关闭)${hint}`,
    aecHint:
      ";若语音开启约 30 秒就断开,检查 系统设置 → 通用 → 登录项与扩展 → 允许在后台 → Google Chrome 是否已打开",
    oddLength: (n) => `upsample24to48: 输入长度 ${n} 为奇数,会破坏字节对齐。调用方必须保证偶数长度。`,
    asrError: (e) => `ASR 错误: ${e}`,
    ttsError: (e) => `TTS 错误: ${e}`,
    ttsNoAudio: "TTS SSE 流结束但未收到任何音频(speech.audio.delta 零命中,检查事件协议)",
    llmTimeout: (s) => `LLM 超时(${s}s 无响应)`,
    llmNoContent: "LLM 响应缺少 choices[0].message.content",
    noBody: (label) => `${label} 响应无 body`,
    stalled: (s) => `${s}s 无响应`,
    stalledLabel: (label, s) => `${label} 超时:${s}s 无响应`,
  },
};
