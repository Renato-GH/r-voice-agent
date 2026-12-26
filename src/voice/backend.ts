/**
 * 对话层接口 — VoiceConversationBackend。
 *
 * 这是 RVA 三层隔离的最上层契约。三种后端都实现它。
 * 对话层负责:音频 IO、VAD、ASR、TTS、打断、AEC。
 * 不负责:Agent 执行、界面渲染(那些通过本接口的回调与上层解耦)。
 *
 * 核心数据流(自下而上):
 *   麦克风 → VAD → speech_end 时 ASR → onUserText(text) → 装配层 → agentBridge.prompt(text)
 *   (自上而下)装配层拿到 Agent 文本 → speak(text) → TTS → 扬声器
 *
 * 打断分两种(onInterrupt 的 kind):
 *   - "stop":Esc/Ctrl+C 调 interrupt() —— 停播报 + 装配层取消后台任务(全停)
 *   - "barge-in":播报中用户开口(对话层内部检测)—— 只停播报,不取消任务
 *     (barge-in 打断的是播报;三后端一致)
 */

/** 打断来源:stop = Esc/Ctrl+C 全停;barge-in = 播报中开口(只停播报)。 */
export type InterruptKind = "stop" | "barge-in";

/**
 * 对话层状态。渲染层(FooterPane 右列)直接订阅这个状态。
 * - idle:未开始或已停止
 * - listening:正在采集麦克风、VAD 检测中,等待用户说话
 * - thinking:用户说完话,等待 Agent 处理(ASR→Agent 期间)
 * - speaking:TTS 播报中
 */
export type ConversationState = "idle" | "listening" | "thinking" | "speaking";

/** 对话层实现判别(装配层据此走不同数据面:Cascading 理解层 / Realtime 会话 / Live 会话)。 */
export type ConversationBackendKind = "cascading" | "realtime" | "live";

/**
 * 对话层能力声明。不同实现(Cascading vs Realtime)能力不同,
 * 上层据此分支(如 Realtime 原生全双工,Cascading 靠 VAD 模拟)。
 */
export interface ConversationCapabilities {
  /** 实现判别字段(Live 为第三种后端独立判别,「走 realtime 位」预言作废)。 */
  readonly backendKind: ConversationBackendKind;
  /** 是否流式 ASR(实时转录)。Cascading Stepfun 套餐 = false(整段 SSE)。 */
  readonly streamingAsr: boolean;
  /** 是否流式 TTS(边合成边播)。Cascading SSE 模式 = true。 */
  readonly streamingTts: boolean;
  /** 是否原生全双工(Realtime=true,Cascading 靠 VAD 模拟=false)。 */
  readonly fullDuplex: boolean;
}

/**
 * 对话层统一接口。
 *
 * 生命周期:start() → 多轮 onUserText/speak → close()。
 * 实现必须保证 close() 释放所有资源(音频句柄、WS、VAD 模型、Chrome 进程)。
 */
export interface VoiceConversationBackend {
  /** 启动对话(开始采集麦克风、起 VAD 主循环)。幂等:重复调用无效。 */
  start(): Promise<void>;

  /** 关闭,释放所有资源。幂等。
   *  disposeResources=false 保留音频驱动等重资源(/voice off 后复用,默认 true 程序退出)。 */
  close(options?: { disposeResources?: boolean }): Promise<void>;

  /**
   * 注册回调:用户语音被 ASR 转写为文本后触发。
   * 装配层在此回调里调 agentBridge.prompt(text)。
   */
  onUserText(cb: (text: string) => void): void;

  /**
   * 主动播报文本(用于 Agent 回复的 TTS)。
   * 进入 speaking 状态,播完回到上一个状态(通常 listening)。
   * 期间用户开口会被打断(interrupt)。
   * 实现可在「正在播报」或「ASR 在途」时排队而非抢占;排队时返回的
   * promise 立即解决,调用方不应依赖其完成时序。
   */
  speak(text: string): Promise<void>;

  /**
   * 打断当前播报(Esc/Ctrl+C)。
   * 停 TTS + 触发 onInterrupt("stop")(装配层据此取消后台任务)+ 回 listening。
   */
  interrupt(): void;

  /**
   * 注册打断回调:interrupt() 触发 "stop";语音 barge-in 触发 "barge-in"
   * (仅 cascading/realtime;装配层不据此取消任务,见文件头)。
   */
  onInterrupt(cb: (kind: InterruptKind) => void): void;

  /** 注册状态变化回调(渲染层(FooterPane 右列)订阅)。 */
  onStateChange(cb: (state: ConversationState) => void): void;

  /** 注册错误回调(渲染层显示 + 状态回 idle)。 */
  onError(cb: (message: string) => void): void;

  /** 当前状态。 */
  readonly state: ConversationState;

  /** 能力声明。 */
  readonly capabilities: ConversationCapabilities;
}

// ── Realtime 扩展接口(speech-to-speech 会话型后端) ──────────────────
// 设计原则:只用语义动词,不暴露
// Realtime 协议概念(response.create/item.delete 等)——GPT-Live API 到来时
// 换内部实现,接口不动。speak() 保留在基础接口,Realtime 实现为
// 逐字播报(无本地 TTS);onUserText 保留(服务器 VAD 提交后的
// 最终转写,装配层先做斜杠判断再 requestResponse)。

/** 模型发起的工具调用(delegate_task / cancel_task / query_task_status)。 */
export interface RealtimeFunctionCall {
  /** 调用 ID(结果回填时配对)。 */
  id: string;
  name: string;
  /** 参数原始 JSON 字符串(可能为空串)。 */
  args: string;
}

/** RVA 播报转写:response 开始(begin)/ 流式 delta / 完成(done 为全量文本)。 */
export interface RealtimeTranscriptChunk {
  /** 新 response 开始(渲染层据此重置流式块的发言方标签)。 */
  begin?: boolean;
  delta?: string;
  done?: string;
  /**
   * 零内容取消(done="" 配套):取消的 response 一个 delta 都没产出,done 也
   * 必须发——否则装配层的"(播报被打断)"标志滞留,错误归因到下一个无关
   * response 头上。
   */
  cancelled?: boolean;
  /**
   * 所属 response id(response.created 的 response.id):并发 response 竞态下
   * 渲染层按 id 分流,后到者的 message_end 不覆盖先到者的流式块
   * (2026-09-01 实测丢屏定位:两 done 相差 4ms,屏幕只剩后者)。
   */
  responseId?: string;
}

/** 会话累计 token 用量(response.done 逐次累计;成本观测)。 */
export interface RealtimeUsageTokens {
  inputAudio: number;
  outputAudio: number;
  inputText: number;
  outputText: number;
  /** 最近一次 response 的上下文占用(input+output tokens,128k 监控用)。 */
  contextTokens: number;
}

export interface RealtimeConversationBackend extends VoiceConversationBackend {
  /** 用户文字输入进同一会话(同源);装配层随后 requestResponse()。 */
  submitTextInput(text: string): Promise<void>;

  /** 触发模型响应(装配层在斜杠拦截后调用)。 */
  requestResponse(): void;

  /**
   * 丢弃最近一条用户语音 item(斜杠命令轮:音频已被服务器 VAD 提交,
   * 不发响应、从会话移除)。
   */
  dropLastUserItem(): void;

  /** 工具调用回调(装配层路由到 TaskRunner)。 */
  onFunctionCall(cb: (call: RealtimeFunctionCall) => void): void;

  /** 工具结果回填(截断预算由装配层控制)。 */
  sendFunctionResult(id: string, output: string): void;

  /** RVA 播报/回复转写(流式 delta + 完成,→ 时间线/屏幕投影)。 */
  onAssistantTranscript(cb: (chunk: RealtimeTranscriptChunk) => void): void;

  /**
   * 注入系统事件(如"后台任务完成,结果如下")并触发响应:
   * 任务完成汇报的 realtime 形态(理解层摘要退役,模型拿结果自己组织口语)。
   */
  injectSystemEvent(text: string): void;

  /** 重启/重连回放:时间线历史重建影子会话(文本 item,不带音频)。 */
  replayHistory(messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>): void;

  /** 会话重置(/clear 双清与断线重连的影子重建共用:重连新会话)。 */
  resetSession(): Promise<void>;

  /** 切换推理档位(/effort llm 的 realtime 映射)。 */
  setReasoningEffort(effort: "minimal" | "low" | "medium" | "high" | "xhigh"): void;

  /**
   * 开/关音频通道(/voice 的 realtime 形态):开 = 注入驱动并采音(响应走
   * 语音模态);关 = 停采音、WS 会话保持(响应走文本模态,上下文不断)。
   */
  setAudioDriver(audio: AudioDriverLike | null, captureRate: number): void;

  /** 会话累计 token 用量(底栏成本显示)。 */
  getUsageTokens(): RealtimeUsageTokens;

  /** 运行提示(重连成功/影子重建等非错误事件,装配层 addAgent 显示)。 */
  onNotice(cb: (message: string) => void): void;
}

/** 位置标注:setAudioDriver 的驱动形状(运行时类型来自 types/audio.js,
 *  此处仅接口引用,避免循环依赖)。 */
export type AudioDriverLike = import("../types/audio.js").AudioDriver;

// ── Live 扩展接口(GPT-Live 全双工会话型后端)──
// 与 Realtime 扩展的关系:同样是 speech-to-speech 会话,但无轮次/无工具
// function calling——理解路由由模型内建委派(session.delegation.created)
// 承担,结果回填走 commentary/instructions 三通道之一。基础接口五个语义
// 变化点由 live-backend 内部处理,本接口不重定义:speak() = 会话级
// commentary(模型改写并说出);onUserText 不被调用(被 onUserSegment 取代);
// interrupt() = 清播放队列 + instructions 止语;capabilities.backendKind
// = "live";state 的 thinking 保留给委派 settle 窗口。

/** 委派创建(delegation.created;任务文本已由 backend 组装)。 */
export interface LiveDelegation {
  delegationId: string;
  /** 当前任务文本(话题边界内的用户原话)。 */
  taskText: string;
  /**
   * 对话背景:被话题边界排除的近期用户段(模型已口头
   * 回应过的话题)——不进任务文本(屏幕/时间线保持干净),但随委派附给执行
   * prompt(澄清→委派流程里原请求在被排除段中,Agent 需要它才能还原任务;
   * 普通闲聊段附上无害)。最多最近 3 段;无则为空串。
   */
  contextText: string;
}

/** Live 会话用量快照(session.usage.updated;时长计费 + 上下文占用比)。 */
export interface LiveUsageSnapshot {
  seconds: number;
  usageRatio: number;
}

export interface LiveConversationBackend extends VoiceConversationBackend {
  /**
   * Editor 文本进会话(同源)。官方无运行中文本输入事件,
   * 实现 = thinking.append 镜像(「用户通过键盘输入:…」)——语音模型知情;
   * 任务路由由装配层直接转交 TaskRunner(官方 client-delegation 指引)。
   */
  submitTextInput(text: string): Promise<void>;

  /** 用户语音段封口确认(聚段器间隙切段;→ timeline.pushUser 时机)。 */
  onUserSegment(cb: (text: string) => void): void;

  /** 委派创建 + 组装好的任务文本(→ 转交事件 + TaskRunner.start)。 */
  onDelegation(cb: (d: LiveDelegation) => void): void;

  /**
   * RVA 播报/回复转写(流式投影;复用 RealtimeTranscriptChunk 形状,
   * responseId 恒 undefined——Live 无 response 概念,并发分流场景不存在,
   * 单流式块;transcript 无 done 事件,done 由 backend 段落收尾合成)。
   */
  onAssistantTranscript(cb: (chunk: RealtimeTranscriptChunk) => void): void;

  /** 完成播报/兜底话术(模型改写并说出;≤500 token 由调用方保证)。 */
  sendCommentary(text: string, delegationId: string | null): void;

  /** 静默上下文注入(进度注入的后备形态,预留,当前不调用)。 */
  sendThinking(text: string, delegationId: string | null): void;

  /** 行为指令(Esc 止语 / 单任务拒绝告知;会话级,可打断当前播报)。 */
  sendInstructions(text: string): void;

  /** /voice 的 live 形态:mute/unmute,WS 会话保持(时长计费不停)。 */
  setAudioMuted(muted: boolean): void;

  /**
   * 注入/撤除音频驱动(同 realtime setAudioDriver 语义):
   * null = 本地停采停播(下游音频丢弃、仅投影 transcript);驱动随 mute(true)
   * 后的 unmute 路径重新注入时重建采音管道。
   */
  setAudioDriver(audio: AudioDriverLike | null, captureRate: number): void;

  /** 会话重置(/clear 双清与重连重建共用:重连新会话 + input 种子)。 */
  resetSession(): Promise<void>;

  /** 启动/重连回放:input 种子重建(映射与预算:128 条/8,192 token)。 */
  replayHistory(messages: ReadonlyArray<{ role: "user" | "assistant" | "developer"; content: string }>): void;

  /** 会话用量(底栏 + 护栏;快照非增量)。 */
  getUsage(): LiveUsageSnapshot;

  /** 运行提示(重连成功等非错误事件,装配层 addAgent 显示)。 */
  onNotice(cb: (message: string) => void): void;
}
