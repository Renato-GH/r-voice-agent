/**
 * RealtimeBackend — OpenAI Realtime(gpt-realtime-2.1*)speech-to-speech 后端。
 *
 * 实现 RealtimeConversationBackend(方案 A):
 *   - 服务器 VAD 断句(semantic_vad/server_vad)+ create_response=false,
 *     每轮拿到转写后由装配层决定何时 response.create(斜杠拦截在它之前)
 *   - 理解路由 = 模型自主 function calling(delegate/cancel/status 三工具)
 *   - 会话状态:SessionTimeline 是唯一权威,本会话只是"运行时影子"——
 *     所有进服务器的东西都源自时间线决策,所有服务器出来的东西都写回时间线
 *     (装配层经 onUserText/onAssistantTranscript/onFunctionCall 完成)
 *   - 发送门控:energy VAD 闸门 + 1.5s 预滚 + 3s 拖尾,
 *     静音不发(省 token),播放期间强制开闸(服务器 barge-in 检测依赖
 *     连续上行音频)
 *
 * 协议事实(实测):
 *   - audio.output.format 必须带 rate(省略报 missing_required_parameter)
 *   - 输入转写默认关闭,必须显式配置 audio.input.transcription
 *   - response-level instructions 覆盖可靠(逐字播报两次实测一字不差)
 *
 * 事件名/字段对照官方文档:https://developers.openai.com/api/docs/guides/realtime
 */

import { Buffer } from "node:buffer";
import { voiceLog } from "../logging/voice-log.js";
import type {
  RealtimeConversationBackend,
  RealtimeFunctionCall,
  RealtimeTranscriptChunk,
  RealtimeUsageTokens,
  ConversationState,
  ConversationCapabilities,
  InterruptKind,
} from "./backend.js";
import type { AudioDriver, AudioPlaybackHandle } from "../types/audio.js";
import { upsample24to48 } from "../audio/resample.js";
import { PlaybackChunker } from "../audio/playback-merge.js";
import { AEC_SAMPLE_RATE, REALTIME_WS_BASE, REALTIME_TRANSCRIBE_MODEL, REALTIME_TRANSCRIBE_LANGS, type RealtimeReasoningEffort } from "../config.js";
import { errMsg } from "../errors.js";
import { T } from "../i18n/index.js";
import { A } from "../i18n/assistant.js";
import { SILENCE_TOOL } from "./realtime-instructions.js";
import {
  type RealtimeSocket,
  openWebSocket,
  WsSessionCore,
  PLAYBACK_CHUNK_BYTES,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  CONNECT_TIMEOUT_MS,
} from "./ws-session-core.js";
import { AudioUplinkPipeline, GATE_TAIL_MS } from "./audio-uplink-pipeline.js";

/** 24kHz PCM16 单声道:每毫秒字节数(playedBytes ↔ 毫秒换算)。 */
const PCM24_BYTES_PER_MS = 48;

/** session.tools 的 function 定义(flat 格式,name 在顶层)。 */
export interface RealtimeTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 影子会话条目(文本化;重连/影子重建时逐条 item.create 回放)。 */
interface ShadowItem {
  role: "user" | "assistant";
  content: string;
}

export interface RealtimeBackendOptions {
  /** RVA 运行时配置(realtimeModel/realtimeVoice/realtimeVad/realtimeReasoningEffort)。 */
  config: {
    realtimeModel: string;
    realtimeVoice: string;
    realtimeVad: "semantic" | "server";
    realtimeReasoningEffort: RealtimeReasoningEffort;
  };
  /** OpenAI API key(RVA_OPENAI_API_KEY,装配层已校验非空)。 */
  apiKey: string;
  /** session instructions(装配层组装:人格/三工具路由/空白轮防护)。 */
  instructions: string;
  /** function 工具清单(装配层组装三工具)。 */
  tools: readonly RealtimeTool[];
  /** OpenAI-Safety-Identifier(单用户场景官方推荐)。 */
  safetyId?: string;
  /**
   * 音频驱动(语音模式);null = 纯文本会话(--text 启动,/voice off)。
   * 运行中经 setAudioDriver 切换(/voice on/off,会话保持不断)。
   */
  audio?: AudioDriver | null;
  /** capture 流采样率(AEC=48000,sox=24000;决定是否降采样到 24k 再发送)。 */
  captureRate?: number;
  /** socket 工厂(组件测试注入 mock;默认 ws 包 + Authorization header)。 */
  connectSocket?: () => RealtimeSocket;
  /** 握手超时(组件测试缩短等待用;默认 CONNECT_TIMEOUT_MS)。 */
  connectTimeoutMs?: number;
  /** 时长参数覆盖(组件测试缩短等待;生产缺省 = 文件头常量,同 LiveBackend)。 */
  timings?: Partial<RealtimeTimings>;
}

interface RealtimeTimings {
  gateTailMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
}

/** 装配层识别"上下文逼近上限"通知后调 replayHistory(timeline.view()) 影子重建。 */
export const NOTICE_CONTEXT_LIMIT = T.voice.contextLimit;

// ── 时间/尺寸常量(realtime 专属;两后端同值常量见 ws-session-core.ts) ──────
/** 上下文占用超过此值触发影子重建(128k 窗口,留 28k 余量给单次 response)。 */
const CONTEXT_REBUILD_THRESHOLD = 100_000;

export class RealtimeBackend implements RealtimeConversationBackend {
  readonly capabilities: ConversationCapabilities = {
    backendKind: "realtime",
    streamingAsr: true, // 服务器转写 delta 流
    streamingTts: true, // 音频 delta 边收边播
    fullDuplex: true, // 真·全双工(播放期间持续收音)
  };

  private readonly opts: RealtimeBackendOptions;
  private readonly t: RealtimeTimings;
  private readonly reasoningEffort: { current: RealtimeReasoningEffort };

  private _state: ConversationState = "idle";

  // 回调
  private userTextCb: ((text: string) => void) | null = null;
  private interruptCb: ((kind: InterruptKind) => void) | null = null;
  private stateCb: ((s: ConversationState) => void) | null = null;
  private errorCb: ((m: string) => void) | null = null;
  private functionCallCb: ((call: RealtimeFunctionCall) => void) | null = null;
  private transcriptCb: ((chunk: RealtimeTranscriptChunk) => void) | null = null;
  private noticeCb: ((m: string) => void) | null = null;

  /** 连接骨架(握手/outbox/断线自愈;ws-session-core.ts)。 */
  private readonly session: WsSessionCore;

  // 影子会话(文本化;replayHistory 替换,高层调用追加)
  private shadow: ShadowItem[] = [];

  // response 管理(同一会话同时只允许一个写会话的 response → 队列)
  private responseInFlight = false;
  /** response.create 已排队进 outbox(尚未上线路)——与 responseInFlight 一起构成占位,防离线期连发双 create。 */
  private pendingCreate = false;
  /** response.created 已到:区分创建期错误(该 response 永不出现、无 done 兜底)与进行期错误(done 会收尾)。 */
  private responseStarted = false;
  private pendingResponses: Array<Record<string, unknown> | null> = [];
  /** 最近一次上线路的 response.create 的 event_id(error.event_id 据此指认创建期失败)。 */
  private pendingCreateEventId: string | null = null;
  private eventIdSeq = 0;

  // 音频输入(采音门控;audio-uplink-pipeline.ts)
  private audio: AudioDriver | null = null;
  private captureRate = AEC_SAMPLE_RATE;
  private readonly uplink: AudioUplinkPipeline;

  // 音频输出(播放)
  private playback: AudioPlaybackHandle | null = null;
  /** 播放块合并器(攒块/奇字节对齐共用实现,见 audio/playback-merge.ts)。 */
  private readonly playbackChunker = new PlaybackChunker(
    PLAYBACK_CHUNK_BYTES,
    (merged) => {
      this.playedBytes += merged.length;
      // 播放器按实时消费:新写入接在已排队音频之后(队列空则从现在起算)。
      this.playbackEndsAt = Math.max(Date.now(), this.playbackEndsAt) + merged.length / PCM24_BYTES_PER_MS;
      const pcm48k = upsample24to48(merged);
      try {
        this.playback?.write(pcm48k);
      } catch {
        // playback 已关闭,忽略。
      }
    },
  );
  private playedBytes = 0;
  /** 当前 socket 已 open(onOpen 置真、断线置假);上行门控用,见 canSend。 */
  private wsOpen = false;
  /**
   * 本地播放预计结束时刻(ms)。服务端生成远快于实时(10s 音频约 2s 生成完),
   * response.done 时本地常还有数秒未播——此前 done 即回聆听,尾巴期间 Esc 在
   * interrupt() 早退、开口也不触发 barge-in(只在 speaking 生效),表现为「按键
   * 不停」「总要把话说完才回应」(2026-10-05 实测)。按写入播放器的
   * 时长累计估算;清队列时归零。估算放弃了浏览器侧缓冲抖动(百毫秒级),够用。
   */
  private playbackEndsAt = 0;
  /** 播完回聆听的定时器(到点重查:期间又写入新音频则顺延)。 */
  private playbackTailTimer: NodeJS.Timeout | null = null;
  /** 当前 response 的 assistant 音频 item(truncate 目标)。 */
  private currentAssistantItemId: string | null = null;
  /** 斜杠轮待删的最近用户语音 item(transcription.completed 的 item_id)。 */
  private lastUserItemId: string | null = null;

  // 转写累积(response.cancelled 时 transcript.done 可能不来,用累积兜底收尾)
  private transcriptAccum = "";
  private transcriptDoneSent = false;
  /** 当前 response 的 id(断线落账时带上,装配层据此释放流式块)。 */
  private currentResponseId: string | null = null;
  /**
   * 已叫停(Esc/barge-in)的 response:cancel 到达服务器前(约 1 个 RTT)发出的
   * audio delta 还会陆续到,按 id 丢弃——此前它们先 setState("speaking") 再进
   * 播放,绕过「打断后丢弃残留」守卫,残留音频重新播出。
   * response.done 时移出。
   */
  private cancelledResponses = new Set<string>();

  // 用量
  private usage: RealtimeUsageTokens = {
    inputAudio: 0, outputAudio: 0, inputText: 0, outputText: 0, contextTokens: 0,
  };

  constructor(opts: RealtimeBackendOptions) {
    this.opts = opts;
    this.t = {
      gateTailMs: GATE_TAIL_MS,
      reconnectBaseMs: RECONNECT_BASE_MS,
      reconnectMaxMs: RECONNECT_MAX_MS,
      ...opts.timings,
    };
    this.reasoningEffort = { current: opts.config.realtimeReasoningEffort };
    this.session = new WsSessionCore(
      {
        tag: "realtime",
        connectTimeoutMs: opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
        reconnectBaseMs: this.t.reconnectBaseMs,
        reconnectMaxMs: this.t.reconnectMaxMs,
      },
      {
        connectSocket: () => (opts.connectSocket ? opts.connectSocket() : this.defaultConnect()),
        // 服务器拒 session.update 不关 socket,只能自己掐表(CONNECT_TIMEOUT_MS)。
        timeoutMessage: T.voice.timeoutRealtime,
        onOpen: () => {
          this.wsOpen = true;
        },
        // realtime 握手:等 session.created 再发 session.update(handleServerEvent)。
        onServerEvent: (ev) => this.handleServerEvent(ev),
        onDisconnect: () => this.onDisconnect(),
        onSessionReplaced: () => this.resetSessionItemIds(),
        onReconnected: () => this.replayShadow(),
        revive: () => this.revive(),
        onError: (m) => this.errorCb?.(m),
        onNotice: (m) => this.noticeCb?.(m),
      },
    );
    this.uplink = new AudioUplinkPipeline({
      tag: "realtime",
      gateTailMs: this.t.gateTailMs,
      isForcing: () => this._state === "speaking",
      // barge-in 由服务端 speech_started 触发(handleServerEvent),本地不加速。
      onCaptureDead: (reason) => this.onCaptureDead(reason),
      // 握手窗口(open 之后、session.updated 之前)照发:realtime 原有行为,不改。
      // 但重连期新 socket 还在 CONNECTING 时 send 会抛错——此前每批上行都记一条
      // send failed(实测 2.5s 刷 14 行;音频本就发不出去),现在 open 前直接丢弃。
      canSend: () => this.wsOpen,
      sendAudio: (audio) => this.send({ type: "input_audio_buffer.append", audio }),
    });
    if (opts.audio) {
      // 构造即绑定语音(启动时语音模式);文本模式传 null,/voice on 时注入。
      // 实际采集在 start() 里开始。
      this.audio = opts.audio;
      this.captureRate = opts.captureRate ?? AEC_SAMPLE_RATE;
    }
  }

  get state(): ConversationState {
    return this._state;
  }

  /**
   * 是否有 response 在生成(已 create 未 done)。装配层据此区分打断落账时机:
   * 生成中 → 等转写收尾时补「(播报被打断)」;已生成完、只剩本地播放尾巴 →
   * 转写早已落账,立即补(否则标志挂到下一条无关回复开始才落)。
   */
  get generating(): boolean {
    return this.responseInFlight || this.pendingCreate;
  }

  // ── 回调注册 ──────────────────────────────────────────────

  onUserText(cb: (text: string) => void): void { this.userTextCb = cb; }
  onInterrupt(cb: (kind: InterruptKind) => void): void { this.interruptCb = cb; }
  onStateChange(cb: (s: ConversationState) => void): void { this.stateCb = cb; }
  onError(cb: (m: string) => void): void { this.errorCb = cb; }
  onFunctionCall(cb: (call: RealtimeFunctionCall) => void): void { this.functionCallCb = cb; }
  onAssistantTranscript(cb: (chunk: RealtimeTranscriptChunk) => void): void { this.transcriptCb = cb; }
  onNotice(cb: (m: string) => void): void { this.noticeCb = cb; }

  // ── 生命周期 ──────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.session.running) return;
    voiceLog("realtime", "session start", { model: this.opts.config.realtimeModel, vad: this.opts.config.realtimeVad });
    // 初次连接失败(key 无效/网络)直接抛给装配层报错,不进入重连环;握手期间
    // 被 close 返回 false,静默结束。
    if (!(await this.session.start())) return;
    if (this.shadow.length > 0) this.replayShadow();
    this.session.flushOutbox();
    if (this.audio) {
      this.startAudioPipeline();
      this.setState("listening");
    }
  }

  private defaultConnect(): RealtimeSocket {
    const url = `${REALTIME_WS_BASE}?model=${this.opts.config.realtimeModel}`;
    return openWebSocket(url, this.opts.apiKey, this.opts.safetyId);
  }

  /** 服务器事件分发。返回 "session-ready" 表示会话配置已生效。 */
  private handleServerEvent(ev: Record<string, unknown>): "session-ready" | undefined {
    const type = ev.type as string;
    switch (type) {
      case "session.created":
        this.session.sessionId = (ev.session as { id?: string })?.id ?? null;
        this.send({ type: "session.update", session: this.buildSessionUpdate() });
        return;
      case "session.updated":
        voiceLog("realtime", "session updated", { id: this.session.sessionId });
        return "session-ready";
      case "error": {
        const err = ev.error as { message?: string; type?: string; event_id?: string } | undefined;
        const msg = err?.message ? `${err.type ?? "error"}: ${err.message}` : JSON.stringify(ev).slice(0, 300);
        voiceLog("realtime", "server error", { msg });
        this.errorCb?.(msg);
        // 握手期被拒(session.update 非法参数等):主动 fail 握手(见 failHandshake)。会话建立后的运行期错误维持只上报不动连接。
        if (this.session.failHandshake(msg)) return;
        // 创建期错误(已发 response.create 但 response.created 未到):该
        // response 永不出现、done 也不会来,responseInFlight 会永久卡 true、
        // 后续 queueResponse 全部堆进 pendingResponses。典型场景:
        // response.cancel 无可取消对象、限流、非法参数。进行期错误有
        // response.done 兜底收尾,不在此处理。
        // 只认这次 create 自己的错误(error.event_id = 引发错误的客户端事件):此前任何 error 落在 create 与 created 之间都清占位——
        // truncate/delete 被拒等无关错误会让下一条排队 create 提前发出,撞上
        // 仍在创建的 response。服务器没带 event_id
        // 时维持原兜底(宁可多发一次被拒,不可占位永久卡死)。
        const causedByCreate = err?.event_id === undefined || err.event_id === this.pendingCreateEventId;
        if (this.responseInFlight && !this.responseStarted && causedByCreate) {
          this.responseInFlight = false;
          this.flushPendingResponses();
        }
        return;
      }
      case "input_audio_buffer.speech_started":
        // 无条件日志:打断问题诊断——事件到达与否、到达时的状态。
        voiceLog("realtime", "speech_started", { state: this._state, sent: this.uplink.sentBytes });
        // barge-in:仅在播报中有意义(listening 期间是正常说话的开始)。
        if (this._state === "speaking") this.bargeIn();
        return;
      case "input_audio_buffer.speech_stopped":
        voiceLog("realtime", "speech_stopped", { sent: this.uplink.sentBytes });
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const transcript = (ev.transcript as string | undefined) ?? "";
        this.lastUserItemId = (ev.item_id as string | undefined) ?? this.lastUserItemId;
        if (transcript.trim()) {
          voiceLog("realtime", "user transcript", { text: transcript.slice(0, 200) });
          this.shadow.push({ role: "user", content: transcript });
          this.userTextCb?.(transcript);
        }
        return;
      }
      case "response.created": {
        const respId = ((ev.response as { id?: string } | undefined)?.id) ?? null;
        voiceLog("realtime", "response created", { id: respId });
        this.responseInFlight = true;
        this.responseStarted = true;
        // transcriptAccum 是共享兜底:并发 response 交叉时会互相覆盖累积——
        // 正常路径 done 事件自带全量文本(ev.text/transcript 优先),兜底仅在
        // cancelled 且无 transcript.done 时触发,可接受。
        this.transcriptAccum = "";
        this.transcriptDoneSent = false;
        this.currentResponseId = respId;
        this.transcriptCb?.({ begin: true, responseId: respId ?? undefined });
        if (this._state === "listening" || this._state === "idle") this.setState("thinking");
        return;
      }
      case "response.output_item.added": {
        const item = ev.item as { type?: string; id?: string } | undefined;
        if (item?.type === "message" && item.id) {
          this.currentAssistantItemId = item.id;
          // 已播字节按 item 重置(truncate 的 audio_end_ms 语义 = 当前 item 已播
          // 毫秒;跨轮累计会把旧播放量算进来,服务器报
          // "Audio content of Xms is already shorter than Yms" 拒绝,2026-08-31 实测)。
          this.playedBytes = 0;
        }
        return;
      }
      case "response.output_audio.delta": {
        const rid = ev.response_id as string | undefined;
        if (rid && this.cancelledResponses.has(rid)) return;
        const buf = Buffer.from((ev.delta as string) ?? "", "base64");
        if (this._state !== "speaking") this.setState("speaking");
        this.pushPlaybackChunk(buf);
        return;
      }
      case "response.output_audio_transcript.delta":
      case "response.output_text.delta": {
        const delta = (ev.delta as string) ?? "";
        this.transcriptAccum += delta;
        // 音频模态下 transcript delta 先于 audio delta(~0.5s)——
        // speaking 由 audio delta 驱动;文本模态保持 thinking(无"播报"可说)。
        // responseId 取事件原生 response_id:并发 response 交叉时正确归属。
        this.transcriptCb?.({
          delta,
          responseId: (ev.response_id as string | undefined) ?? undefined,
        });
        return;
      }
      case "response.output_audio_transcript.done":
      case "response.output_text.done": {
        const done = (ev.text as string | undefined) ?? (ev.transcript as string | undefined) ?? this.transcriptAccum;
        this.transcriptDoneSent = true;
        this.finishAssistantTranscript(done, (ev.response_id as string | undefined) ?? undefined);
        return;
      }
      case "response.output_item.done": {
        const item = ev.item as { type?: string; call_id?: string; name?: string; arguments?: string } | undefined;
        if (item?.type === "function_call" && item.call_id) {
          voiceLog("realtime", "function call", { name: item.name });
          this.shadow.push({ role: "assistant", content: A.shadowToolCall(item.name ?? "", item.arguments ?? "") });
          this.functionCallCb?.({
            id: item.call_id,
            name: item.name ?? "",
            args: item.arguments ?? "",
          });
        }
        return;
      }
      case "response.done": {
        const response = ev.response as { id?: string; status?: string; usage?: Record<string, unknown> } | undefined;
        voiceLog("realtime", "response done", { id: response?.id, status: response?.status });
        if (response?.id) this.cancelledResponses.delete(response.id);
        this.accumulateUsage(response?.usage);
        // cancelled 时 transcript.done 可能不来:用累积兜底收尾(已知妥协,
        // 完整转写 + 装配层补"(播报被打断)"事件行)。
        if (!this.transcriptDoneSent) {
          if (this.transcriptAccum.trim()) {
            this.finishAssistantTranscript(this.transcriptAccum, response?.id);
          } else if (response?.status === "cancelled") {
            // 零内容取消:done 也必须发(cancelled 标记,装配层据此就地消费
            // "(播报被打断)"标志)——否则标志滞留到下一个无关 response。
            this.transcriptDoneSent = true;
            this.transcriptCb?.({ done: "", cancelled: true, responseId: response?.id });
          }
        }
        this.responseInFlight = false;
        this.flushPendingResponses();
        // 生成完 ≠ 播完:本地还有未播音频就保持播报态到播完(见 playbackEndsAt)。
        this.settleSpeakingAfterPlayback();
        return;
      }
      default:
        return;
    }
  }

  /** 转写完成:回调装配层(流式收尾,带 responseId 供并发分流)+ 影子记账。 */
  private finishAssistantTranscript(text: string, responseId?: string): void {
    const done = text.trim();
    if (done) {
      this.shadow.push({ role: "assistant", content: done });
      this.transcriptCb?.({ done, responseId });
    }
  }

  // ── 高层接口(RealtimeConversationBackend) ────────────────

  submitTextInput(text: string): Promise<void> {
    const content = text.trim();
    if (!content) return Promise.resolve();
    this.dispatch(() => {
      this.send({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: content }],
        },
      });
      this.shadow.push({ role: "user", content });
    });
    return Promise.resolve();
  }

  requestResponse(): void {
    this.queueResponse(null);
  }

  dropLastUserItem(): void {
    const itemId = this.lastUserItemId;
    if (!itemId) return;
    this.lastUserItemId = null;
    // 从影子同步移除(斜杠轮不进会话也不进影子)
    const idx = [...this.shadow].reverse().findIndex((m) => m.role === "user");
    if (idx >= 0) this.shadow.splice(this.shadow.length - 1 - idx, 1);
    this.dispatch(() => {
      this.send({ type: "conversation.item.delete", item_id: itemId });
    });
  }

  sendFunctionResult(id: string, output: string): void {
    this.dispatch(() => {
      this.send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: id, output },
      });
      this.shadow.push({ role: "user", content: A.shadowToolResult(output) });
    });
  }

  injectSystemEvent(text: string): void {
    const content = text.trim();
    if (!content) return;
    this.dispatch(() => {
      this.send({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: content }],
        },
      });
      this.shadow.push({ role: "user", content });
    });
    // 系统事件(任务结果等)以 user 角色注入,模型可能判成「不是对它说的」调 wait_for_user,
    // 结果就不播了:这次回应只给去掉静默工具的工具表(response 级覆盖)。
    this.queueResponse({ tools: this.opts.tools.filter((t) => t.name !== SILENCE_TOOL) });
  }

  replayHistory(messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>): void {
    this.shadow = messages.map(({ role, content }) => ({ role, content }));
    voiceLog("realtime", "replay history", { items: this.shadow.length });
    if (!this.session.running) return; // start() 连接就绪后会自动回放最新影子
    if (this.session.sessionId) {
      // 已有会话 → 影子重建(重连新会话 + 回放)
      void this.session.reconnect(T.voice.reasonContext);
    }
  }

  async resetSession(): Promise<void> {
    voiceLog("realtime", "reset session(/clear)");
    this.shadow = [];
    this.session.clearOutbox();
    this.pendingResponses = [];
    this.responseInFlight = false;
    this.pendingCreate = false;
    this.responseStarted = false;
    // 用量一并归零:/clear = 完全重新开始,底栏对话行不得滞留旧会话值
    // (contextTokens 只在 response.done 的 accumulateUsage 更新,不清则旧
    // percent 一直显示到下一轮回复才被新会话基础占用覆盖——2026-09-11
    // 实测:clear 后 4.5% 滞留,问话回复后才变 0.8%)。注意 reconnect
    // (断线自愈/影子重建)不清:影子回放让上下文近似连续,rt 累计语义延续。
    this.usage = {
      inputAudio: 0, outputAudio: 0, inputText: 0, outputText: 0, contextTokens: 0,
    };
    if (!this.session.running) return;
    await this.session.reconnect(T.voice.reasonClear);
  }

  setReasoningEffort(effort: RealtimeReasoningEffort): void {
    this.reasoningEffort.current = effort;
    this.dispatch(() => {
      this.send({
        type: "session.update",
        session: { type: "realtime", reasoning: { effort } },
      });
    });
  }

  setAudioDriver(audio: AudioDriver | null, captureRate: number): void {
    if (audio) {
      this.audio = audio;
      this.captureRate = captureRate;
      if (this.session.running) {
        this.startAudioPipeline();
        this.setState("listening");
      }
      return;
    }
    // /voice off:停采音、停播放;WS 会话保持(响应走文本模态,上下文不断)。
    // drain promise 不用等(接口同步):循环用闭包比较自会退出,且不碰新管道。
    // this.audio 必须一并摘掉(2026-09-12 e2e-rt 竞态实发):off 若落在
    // start() 的 connect 等待期,管道尚未起、stop 是 no-op;start() 尾部
    // `if (this.audio) startAudioPipeline()` 会把管道在 off 之后拉起——sox
    // 持续上行环境音、response done 后 audioActive()=true 卡 listening,
    // 文本模式永不回"就绪"。摘掉后 start() 尾部自然短路;voice on 时装配层
    // 会重新传入驱动实例。
    void this.stopAudioPipeline();
    this.audio = null;
    this.setState("idle");
  }

  getUsageTokens(): RealtimeUsageTokens {
    return { ...this.usage };
  }

  // ── 基础接口(VoiceConversationBackend) ────────────────────

  /**
   * 兜底播报(仅逐字播报指令,无 TTS 兜底)。
   * response-level instructions 覆盖(实测一字不差)+ minimal
   * reasoning(念固定话术不需要思考,实测也烧 93-131 reasoning tokens)。
   */
  async speak(text: string): Promise<void> {
    const content = text.trim();
    if (!content) return;
    this.queueResponse({
      instructions: A.speakVerbatim(content),
      reasoning: { effort: "minimal" },
    });
  }

  /** Esc/Ctrl+C:取消 response + 停播 + truncate + 通知装配层取消任务(stop)。 */
  interrupt(): void {
    if (this._state !== "speaking" && this._state !== "thinking") return;
    voiceLog("realtime", "interrupt", { from: this._state, generating: this.generating });
    // Esc 全停(与 cascading 的 speakQueue=[] 对齐):按 Esc 时刻起
    // 排队中的播报 response 一并丢弃;之后新到达的事件(新任务完成等)不受
    // 影响,照常排队。此前不清队列:done(cancelled) 一到 flushPendingResponses
    // 照常创建排队项,RVA 继续播用户刚叫停的内容。
    this.pendingResponses = [];
    // 只剩本地播放尾巴时没有可取消的 response:发了服务端回
    // response_cancel_not_active 错误,只停本地 + truncate 即可。
    if (this.generating) this.send({ type: "response.cancel" });
    this.stopPlaybackAndTruncate();
    this.interruptCb?.("stop");
    this.setState(this.audioActive() ? "listening" : "idle");
  }

  async close({ disposeResources = true }: { disposeResources?: boolean } = {}): Promise<void> {
    if (!this.session.beginClose()) return;
    voiceLog("realtime", "session close", { disposeResources });
    if (this.playbackTailTimer) clearTimeout(this.playbackTailTimer);
    this.playbackTailTimer = null;
    this.pendingResponses = [];
    this.responseInFlight = false;
    this.pendingCreate = false;
    this.responseStarted = false;
    // 先等采音循环退出(带超时兜底)再销毁音频,防 use-after-dispose
    // (与 CascadingBackend.close 的 drain-then-dispose 语义对齐)。
    await this.stopAudioPipeline();
    this.session.finishClose();
    if (disposeResources) {
      try {
        await this.audio?.dispose();
      } catch {
        // 忽略。
      }
    }
    this.setState("idle");
  }

  // ── 内部:session 配置与发送 ───────────────────────────────

  /** session.update 载荷(output.format 必带 rate、转写显式配置)。 */
  private buildSessionUpdate(): Record<string, unknown> {
    return {
      type: "realtime",
      instructions: this.opts.instructions,
      output_modalities: ["audio"],
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: {
            model: REALTIME_TRANSCRIBE_MODEL,
            languages: [...REALTIME_TRANSCRIBE_LANGS],
          },
          turn_detection: {
            type: this.opts.config.realtimeVad === "semantic" ? "semantic_vad" : "server_vad",
            create_response: false,
            interrupt_response: true,
          },
        },
        output: { format: { type: "audio/pcm", rate: 24000 }, voice: this.opts.config.realtimeVoice },
      },
      tools: this.opts.tools,
      tool_choice: "auto",
      reasoning: { effort: this.reasoningEffort.current },
    };
  }

  private send(obj: Record<string, unknown>): void {
    this.session.send(obj);
  }

  /** 已连接且配置生效则立即执行,未连接排队(语义见 Outbox.dispatch)。 */
  private dispatch(action: () => void): boolean {
    return this.session.dispatch(action);
  }

  /** 僵尸会话自愈(Outbox.dispatch 的 revive 钩子):失败经 errorCb 上报。 */
  private revive(): void {
    void this.start().catch((err) => {
      const msg = errMsg(err);
      this.errorCb?.(T.voice.reconnectFailed(msg));
    });
  }

  /** response.create;进行中则排队(response.done 后 flush,等空闲)。 */
  private queueResponse(responseParams: Record<string, unknown> | null): void {
    if (this.responseInFlight || this.pendingCreate) {
      this.pendingResponses.push(responseParams);
      return;
    }
    this.createResponse(responseParams);
  }

  private createResponse(responseParams: Record<string, unknown> | null): void {
    const params = { ...(responseParams ?? {}) };
    // 无音频通道(文本模式)→ 文字回复;语音开着 → 语音回答(一步到位)。
    if (!this.audioActive()) params.output_modalities = ["text"];
    // 占位在入队时刻而非 dispatch 闭包内:闭包只在 flush 时才执行,断线期两次
    // requestResponse 会各自看到"无进行中 response"而双发 create,重连后第二个
    // 被服务器拒绝、该轮输入丢失。
    this.pendingCreate = true;
    const queued = this.dispatch(() => {
      this.pendingCreate = false;
      this.responseInFlight = true;
      this.responseStarted = false;
      this.eventIdSeq += 1;
      this.pendingCreateEventId = `rva_resp_${this.eventIdSeq}`;
      this.send({
        type: "response.create",
        event_id: this.pendingCreateEventId,
        ...(Object.keys(params).length > 0 ? { response: params } : {}),
      });
    });
    if (!queued) this.pendingCreate = false; // 溢出丢弃:create 不会发生,放行队列下一条
  }

  private flushPendingResponses(): void {
    const next = this.pendingResponses.shift();
    if (next !== undefined) this.createResponse(next);
  }

  private audioActive(): boolean {
    return this.uplink.active;
  }

  // ── 内部:音频管道(采音门控见 audio-uplink-pipeline.ts;播放在此) ──────

  private startAudioPipeline(): void {
    if (!this.audio || this.uplink.active) return;
    this.uplink.start(this.audio, this.captureRate);
    this.playback = this.audio.startPlayback();
  }

  /**
   * 停音频管道。返回 drain promise(close 的 dispose 路径应 await 它,
   * 防止采音循环尚在迭代时音频资源被并发释放)。
   */
  private stopAudioPipeline(): Promise<void> {
    const drained = this.uplink.stop();
    this.playbackChunker.clear();
    this.playback?.stop();
    this.playback = null;
    return drained;
  }

  /** 采音流自身死亡:拆管道 + 上报;WS 会话保留,回复自动降级文本模态。 */
  private onCaptureDead(reason: string): void {
    void this.stopAudioPipeline();
    this.errorCb?.(T.voice.captureStoppedSession(reason));
    if (this._state !== "thinking") this.setState("idle"); // thinking 留给在途 response 的 done 收尾
  }

  private scheduleGateTail(): void {
    this.uplink.scheduleTail();
  }

  private pushPlaybackChunk(pcm24: Buffer): void {
    if (this._state !== "speaking") return; // 打断后丢弃残留(与 Cascading 一致)
    this.playbackChunker.push(pcm24);
  }

  // ── 内部:打断与断连 ───────────────────────────────────────

  /** 语音 barge-in(播报中用户开口,服务器已自动 cancel response)。 */
  private bargeIn(): void {
    voiceLog("realtime", "barge-in (speech during playback)");
    this.stopPlaybackAndTruncate();
    this.interruptCb?.("barge-in");
    this.setState("listening");
  }

  /** 停本地播放 + 服务器侧 truncate(清除未播部分的上下文)。 */
  private stopPlaybackAndTruncate(): void {
    if (this.currentResponseId) this.cancelledResponses.add(this.currentResponseId);
    // 实际播到的位置 = 已写入时长 − 队列里还没播出的部分(须在清队列前取)。此前
    // 按已写入字节算,生成快于实时时远超实际收听位置,服务端以为用户全听到了。
    const unplayedMs = this.playbackRemainingMs();
    this.stopLocalPlayback();
    const itemId = this.currentAssistantItemId;
    this.currentAssistantItemId = null;
    if (itemId) {
      const audioEndMs = Math.max(0, Math.floor(this.playedBytes / PCM24_BYTES_PER_MS - unplayedMs));
      this.send({
        type: "conversation.item.truncate",
        item_id: itemId,
        content_index: 0,
        audio_end_ms: audioEndMs,
      });
    }
  }

  /** 会话更换(断线重连/影子重建/resetSession)时清 item id:旧会话的 id 在新会话无效。 */
  private resetSessionItemIds(): void {
    this.currentAssistantItemId = null;
    this.lastUserItemId = null;
  }

  /**
   * 非主动断线的后端收尾(WsSessionCore.handleDisconnect 已清连接状态,随后
   * 调 onSessionReplaced 清 item id,再排重连)。
   */
  private onDisconnect(): void {
    this.wsOpen = false;
    // 断线落账(Live 同款):在途 response 不会再有 done——
    // 用户已听到的半句进时间线,装配层释放流式块(否则 activeStreamId
    // 卡在旧 id,之后的回复都不再流式上屏);停播并复位状态(否则停在 speaking,
    // 门控强制开闸、麦克风持续上行)。
    if (this.responseInFlight && this.responseStarted && !this.transcriptDoneSent) {
      this.transcriptDoneSent = true;
      const partial = this.transcriptAccum.trim();
      if (partial) this.shadow.push({ role: "assistant", content: partial });
      this.transcriptCb?.({ done: partial, cancelled: true, responseId: this.currentResponseId ?? undefined });
    }
    this.stopLocalPlayback();
    if (this._state === "speaking" || this._state === "thinking") {
      this.setState(this.audioActive() ? "listening" : "idle");
      this.scheduleGateTail();
    }
    this.cancelledResponses.clear(); // 旧会话的 response 不会再有事件
    this.responseInFlight = false; // 已上线路的 create 随连接消失,不会有 done
    this.responseStarted = false;
    // pendingCreate 不动:对应的 create 还在 outbox 里,重连 flush 后照常执行。
    this.pendingResponses = []; // 陈旧队列丢弃:重连后由用户新输入驱动
  }

  /** 回放影子会话(文本 item;摘要条照放)。 */
  private replayShadow(): void {
    for (const { role, content } of this.shadow) {
      this.send({
        type: "conversation.item.create",
        item: {
          type: "message",
          role,
          // content type 按 role:user=input_text / assistant=output_text(官方
          // 枚举;2026-08-31 实测:assistant 用 "text" 被全数拒收,历史上下文
          // 只剩用户消息 → 模型接错话题、幻觉任务)。
          content: [{ type: role === "user" ? "input_text" : "output_text", text: content }],
        },
      });
    }
    voiceLog("realtime", "shadow replayed", { items: this.shadow.length });
  }

  // ── 内部:用量与状态 ───────────────────────────────────────

  /** response.done 的 usage 累计(input/output × audio/text 细分)。 */
  private accumulateUsage(usage: Record<string, unknown> | undefined): void {
    if (!usage) return;
    // Number.isFinite 防御:非有限值毒化累计(NaN 会绕过 > 阈值判断)且显示 NaN%。
    const num = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) ? v : 0;
    const inDetails = (usage.input_token_details ?? {}) as Record<string, unknown>;
    const outDetails = (usage.output_token_details ?? {}) as Record<string, unknown>;
    this.usage.inputAudio += num(inDetails.audio_tokens);
    this.usage.inputText += num(inDetails.text_tokens);
    this.usage.outputAudio += num(outDetails.audio_tokens);
    this.usage.outputText += num(outDetails.text_tokens) + num(outDetails.reasoning_tokens);
    this.usage.contextTokens = num(usage.input_tokens) + num(usage.output_tokens);
    // 逼近 128k → 通知装配层影子重建(用压缩时间线 replay)。
    if (this.usage.contextTokens > CONTEXT_REBUILD_THRESHOLD) {
      this.noticeCb?.(NOTICE_CONTEXT_LIMIT);
    }
  }
  /** 停本地播放:丢弃未合并的块 + 清空播放队列(播放进程已死则忽略)。 */
  private stopLocalPlayback(): void {
    this.playbackChunker.clear();
    this.playbackEndsAt = 0;
    if (this.playbackTailTimer) clearTimeout(this.playbackTailTimer);
    this.playbackTailTimer = null;
    try {
      this.playback?.flush();
    } catch {
      // 忽略。
    }
  }


  private playbackRemainingMs(): number {
    return Math.max(0, this.playbackEndsAt - Date.now());
  }

  /**
   * 生成结束后的状态收尾:播报态且本地还有未播音频 → 到点重查(期间新写入顺延);
   * 否则回 listening(语音模态,麦克风在线)/ idle(文本模态——没有麦克风却显示
   * 「正在聆听」会与「文本」模式标签矛盾,2026-08-31 实测)并挂门控拖尾。
   */
  private settleSpeakingAfterPlayback(): void {
    if (this.playbackTailTimer) clearTimeout(this.playbackTailTimer);
    this.playbackTailTimer = null;
    const remaining = this.playbackRemainingMs();
    if (this._state === "speaking" && remaining > 0) {
      this.playbackTailTimer = setTimeout(() => {
        this.playbackTailTimer = null;
        this.settleSpeakingAfterPlayback();
      }, remaining);
      this.playbackTailTimer.unref?.();
      return;
    }
    if (this._state !== "idle") this.setState(this.audioActive() ? "listening" : "idle");
    this.scheduleGateTail();
  }

  private setState(s: ConversationState): void {
    if (this._state === s) return;
    this._state = s;
    // sent = 累计上行字节:对照前后状态值可判断各阶段(尤其 speaking)上行是否持续
    voiceLog("realtime", `state → ${s}`, { sent: this.uplink.sentBytes });
    this.stateCb?.(s);
  }
}
