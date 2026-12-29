/**
 * LiveBackend — OpenAI GPT-Live(gpt-live-1.2)全双工 speech-to-speech 后端。
 *
 * 实现 LiveConversationBackend:
 *   - 无轮次概念:音频持续流式上行,模型自主何时说/何时委派
 *   - 理解路由 = 模型内建委派(session.delegation.created → app 组装任务)
 *   - 结果回填三通道:commentary(说出)/ thinking(静默)/ instructions(行为)
 *   - 会话状态:SessionTimeline 唯一权威,本会话只是运行时——重连/重置 =
 *     新会话 + input 种子(≤128 条 / 8,192 token),影子重建机制退役
 *     (服务端 90% 自动换引擎)
 *   - 发送门控:静音不上行为上下文预算控制(少占 128k 窗口
 *     audio token,延缓自动换引擎),不再为省钱;播放期强制开闸(全双工
 *     输入侧保障 + 本地打断加速的人声检测依赖此期上行)
 *
 * 与 realtime 共用骨架:连接/握手/outbox/重连在 ws-session-core.ts
 * (WsSessionCore),采音门控在 audio-uplink-pipeline.ts。本文件只有 Live 专属
 * 部分:委派组装、聚段、下行能量检测与 Esc 抑制、静音 keep-alive、close 排水。
 * realtime 的轮次状态机、三工具分支、item create/delete/truncate、token usage
 * 累计在 Live 无对应概念,不存在。
 *
 * 协议事实(developers.openai.com 2026-09-12 核实):
 *   - Live 无 session.created(那是 Realtime);ws open 后直接发 session.start,
 *     配置包在 session 键下,等 session.started 才发音频
 *   - audio.format 是对象 {type:"audio/pcm", rate:24000},非 "pcm16" 字符串
 *   - transcript delta = {delta, start_ms, end_ms},无 item ID、无权威轮次完成
 *     事件、无 done 形态——段落封口是 app 侧近似(间隙切段,误差一句以内)
 *   - 运行中无文本输入通道:submitTextInput = thinking.append 镜像(官方
 *     client-delegation 指引),任务路由由装配层直交 TaskRunner
 *   - 无 output-audio-done/response.done:播放完成客户端自管;Esc 后丢弃
 *     下行直到被叫停的那段播报按间隙封口(模型停止生成的近似)
 */

import { Buffer } from "node:buffer";
import { voiceLog } from "../logging/voice-log.js";
import type {
  LiveConversationBackend,
  LiveDelegation,
  LiveUsageSnapshot,
  RealtimeTranscriptChunk,
  ConversationState,
  ConversationCapabilities,
  InterruptKind,
} from "./backend.js";
import type { AudioDriver, AudioPlaybackHandle } from "../types/audio.js";
import { upsample24to48 } from "../audio/resample.js";
import { PlaybackChunker } from "../audio/playback-merge.js";
import { AEC_SAMPLE_RATE, LIVE_WS_BASE } from "../config.js";
import { errMsg } from "../errors.js";
import { T } from "../i18n/index.js";
import { A } from "../i18n/assistant.js";
import {
  type RealtimeSocket,
  openWebSocket,
  WsSessionCore,
  PLAYBACK_CHUNK_BYTES,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  CONNECT_TIMEOUT_MS,
} from "./ws-session-core.js";
import { AudioUplinkPipeline, GATE_TAIL_MS, SEND_BATCH_BYTES } from "./audio-uplink-pipeline.js";

/** input 种子条目(role 映射后的形状;developer/user→input_text,assistant→output_text)。 */
export interface LiveSeedMessage {
  role: "user" | "assistant" | "developer";
  content: string;
}

export interface LiveBackendOptions {
  /** RVA 运行时配置(liveModel/liveVoice)。 */
  config: {
    liveModel: string;
    liveVoice: string;
  };
  /** OpenAI API key(RVA_OPENAI_API_KEY,装配层已校验非空;与 realtime 同变量)。 */
  apiKey: string;
  /** session instructions(装配层组装:人格 + 委派指引,短)。 */
  instructions: string;
  /** OpenAI-Safety-Identifier(同 realtime 现状)。 */
  safetyId?: string;
  /**
   * 音频驱动(语音模式);null = 纯文本会话(--text 启动,/voice off)。
   * /voice on 经 setAudioDriver/setAudioMuted 切换。
   */
  audio?: AudioDriver | null;
  /** capture 流采样率(AEC=48000,sox=24000;决定是否降采样到 24k 再发送)。 */
  captureRate?: number;
  /** socket 工厂(组件测试注入 mock;默认 ws 包 + Authorization header)。 */
  connectSocket?: () => RealtimeSocket;
  /** 握手超时(组件测试缩短等待用;默认 CONNECT_TIMEOUT_MS)。 */
  connectTimeoutMs?: number;
  /**
   * 种子供给函数(启动/重连 = 新会话 + input 种子,从 timeline.view() 映射)。
   * 每次建连(session.start 组包时)调用取当前值——断线自愈/服务端终结的自动
   * 重连因此携带会话期最新上下文,而非进程启动时的陈旧快照(重连失忆)。/clear 语义由装配层保证:timeline.clear() 先于 resetSession。
   */
  seedProvider?: () => ReadonlyArray<{ role: "user" | "assistant" | "developer"; content: string }>;
  /** 时长参数覆盖(组件测试缩短等待;生产缺省 = 文件头常量)。 */
  timings?: Partial<LiveTimings>;
}

interface LiveTimings {
  segmentGapMs: number;
  delegationSettleMs: number;
  delegationSettleMaxMs: number;
  audioIdleMs: number;
  suppressClearMs: number;
  bargeRevokeMs: number;
  gateTailMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  closeTimeoutMs: number;
}

// ── 时间/尺寸常量(Live 专属;两后端同值常量见 ws-session-core.ts) ──────────
/** close() 发 session.close 后等 session.closed 的排水上限(官方示例 15s,取紧)。 */
const LIVE_CLOSE_TIMEOUT_MS = 5_000;
/**
 * transcript 聚段间隙:fragment 间隙超过此值 = 段封口(官方无权威
 * 轮次完成事件,间隙切段是近似,段边界误差一句以内可接受)。
 */
const SEGMENT_GAP_MS = 2000;
/** 委派组装窗口:delegation.created 后等转写滞后追平再拼接任务文本。 */
const DELEGATION_SETTLE_MS = 400;
/** 委派组装兜底上限:首段迟迟不封口也强制提交(空文本走 instructions 告知)。 */
const DELEGATION_SETTLE_MAX_MS = 2000;
/** 委派对话背景段数上限:被话题边界排除段中取最近 N 段附给执行 prompt。 */
const DELEGATION_CONTEXT_SEGS = 3;
/**
 * gpt-live-1 转写的非语言注记剥离(2026-09-12 三轮实测:任务文本带
 * [inhale]/[clear throat],词表官方未文档化,按实测 + 常见呼吸/笑声类收集;
 * 注记可被段间隙切开——「[inhale」与「]」分属两段,故须在拼接后的完整文本
 * 上过滤)。只作用于任务文本/对话背景;「你:」行与时间线仍记转写原文。
 * 变体后缀:词表词条是常见变体的前缀(laugh ⊂ laughs/laughing、
 * breath ⊂ breathing),无容忍会把变体剥成「碎括号+残字母」残渣,比不剥更糟;
 * laughter = laugh+ter 由后缀覆盖。句中注记剥后残留单空格(尾部不吞 [ \t]*:
 * 英文任务文本会粘连),观察项级,不动。
 */
const NONVERBAL_TAG_RE =
  /[ \t]*\[\s*(?:inhale|exhale|breathe|breath|sigh|clear throat|cough|sniff|laugh|giggle|chuckle)(?:ter|s|es|ed|ing)?\s*\]?/gi;

function stripNonverbalTags(text: string): string {
  return text.replace(NONVERBAL_TAG_RE, "").trim();
}
/** 下行音频静默判定:最后一个 audio delta 后无新增即认为本轮播报结束(无 done 事件)。 */
const AUDIO_IDLE_MS = 1500;
/**
 * 下行可闻阈值(PCM16 RMS):Live 下行是连续流——模型不出声时
 * 也推静音填充帧,2026-09-12 二轮实测 speaking 占墙钟 98%,"有无块到达"不能当"在播报"。语音块典型 RMS 500-8000、编解码
 * 静音填充 <100,取 300 偏保守(宁可多显示播报,不可漏);偏离实测再调。
 */
const DOWNLINK_AUDIBLE_RMS = 300;
/**
 * 合成静音 keep-alive 节奏:100ms 静音帧实时 pace。协议事实(2026-09-12 实测):**音频帧是上下文
 * 注入的推进条件**——零帧会话里 commentary/instructions 注入永久挂起(ack
 * 不来、模型不说、关会话报 context_injection_incomplete);喂静音即恢复,
 * 且 muted 状态下静音帧照常推进注入(官方问候流程同款要求 "Keep input
 * audio running, including silence")。无麦克风管道的形态(文本起步/
 * /voice off/采音死亡)必须持续喂。
 */
const SILENCE_KEEPALIVE_MS = 100;
/** 已封口用户段保留上限(委派组装的「未消费段」池;防长会话膨胀)。 */
const SEALED_SEGS_MAX = 50;
/**
 * Esc 抑制解除窗口:被叫停播报的尾巴若持续到达则顺延,静默此窗口后解除
 * (抑制标志此前锚在「下一段封口」上——模型听话闭嘴时永不解除,
 * Esc 后第一条完整回复被整体吞掉;改为时间界定的独立窗口)。
 */
const SUPPRESS_CLEAR_MS = 2500;
/**
 * 本地 barge-in 后,同一播报段超过此时长仍有有声音频 = 模型没让步(误触发:回声
 * 残留、附和声、句尾拖音),撤销「(播报被打断)」注记。真让步时服务端还会因延迟
 * 再流一小段已生成音频(模型侧停止滞后 1.5s+),所以不能「一来音频就撤」;
 * 实测两次误触发都是打断后又连续播了 3-12s。放弃项:被清掉的那一小段音频
 * 不补播。
 */
const BARGE_REVOKE_MS = 2000;
/** input 种子预算(官方硬限):≤128 条 / 合计 8,192 token,超限取最近。 */
const SEED_MAX_MESSAGES = 128;
const SEED_MAX_TOKENS = 8192;
/**
 * token 估算比(字符 → token):中文为主的混合文本 ~0.7-1 token/字符,取
 * 0.75 偏保守——宁可少带几条也不能超 8,192 被服务器拒(整包拒绝=全部丢失)。
 */
const SEED_TOKENS_PER_CHAR = 0.75;
/**
 * 单条种子上限(预算的 1/4):超长条目(键盘粘贴的大段日志 + 含原文的转交行)
 * 截断保头部再计入——此前单条超预算直接 break,种子为空,重连后模型完全失忆;只截不跳,保证最新一句仍在上下文里。
 */
const SEED_ENTRY_MAX_CHARS = Math.floor(SEED_MAX_TOKENS / 4 / SEED_TOKENS_PER_CHAR);
const SEED_TRUNCATED_MARK = A.truncatedSeed;

/** 转写段(聚段器的当前开段;sealed 后按用途分发)。 */
interface TranscriptSeg {
  text: string;
  startMs: number;
  endMs: number;
}

/**
 * 转写聚段器(用户段与播报段共用):fragment 与当前段间隙
 * < gapMs 并入(迟到 fragment 负间隙同并入),超限先封口旧段再开新段;封口
 * 计时随每个 delta 重置,转写停歇一个间隙即确认(官方无权威轮次完成事件,
 * 间隙切段是近似)。
 *
 * 只管段的生命周期,不管封口副作用——两边完全不同:用户段入未消费池、
 * onUserSegment、联动委派组装(且强制封口不得提前终结组装);
 * 播报段前移话题边界、处理 cancelled 注记、合成 done。所以封口一律回调
 * 后端的 seal 函数,由它 take() 取段再做各自的事。
 */
class SegmentAssembler {
  private seg: TranscriptSeg | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly gapMs: number,
    private readonly seal: () => void,
  ) {}

  /** 当前开段(未封口);只读。 */
  get open(): TranscriptSeg | null {
    return this.seg;
  }

  /** 并入或开新段。返回 true = 开了新段(首段,或间隙超限已封口旧段)。 */
  push(delta: string, startMs: number, endMs: number): boolean {
    let opened = false;
    if (!this.seg) {
      this.seg = { text: delta, startMs, endMs };
      opened = true;
    } else if (startMs - this.seg.endMs < this.gapMs) {
      this.seg.text += delta;
      this.seg.endMs = Math.max(this.seg.endMs, endMs);
    } else {
      this.seal();
      this.seg = { text: delta, startMs, endMs };
      opened = true;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.seal();
    }, this.gapMs);
    this.timer.unref?.();
    return opened;
  }

  /** 取走当前开段并停封口计时(封口副作用由调用方做)。 */
  take(): TranscriptSeg | null {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const seg = this.seg;
    this.seg = null;
    return seg;
  }

  /** 丢弃开段(会话更换:旧会话的时间线区间对新会话无意义)。 */
  clear(): void {
    this.take();
  }
}

/** 委派组装窗口状态(settle 到期或首段封口时 finalize)。 */
interface DelegationAssembly {
  delegationId: string;
  offsetMs: number;
  /** 话题边界快照:delegation.created 时刻的最近已封口播报段 startMs。 */
  boundaryMs: number;
  /** delegation.created 早于首段封口:等首段封口再组装(2s 兜底)。 */
  awaitingFirstSeal: boolean;
}

export class LiveBackend implements LiveConversationBackend {
  readonly capabilities: ConversationCapabilities = {
    backendKind: "live",
    streamingAsr: true, // input_transcript.delta 流
    streamingTts: true, // output_audio.delta 边收边播
    fullDuplex: true, // 真·全双工(边说边听,模型内建平滑打断)
  };

  private readonly opts: LiveBackendOptions;
  /** 运行时长参数(生产常量 + 测试覆盖)。 */
  private readonly t: LiveTimings;

  private _state: ConversationState = "idle";

  // 回调
  private userSegmentCb: ((text: string) => void) | null = null;
  private delegationCb: ((d: LiveDelegation) => void) | null = null;
  private interruptCb: ((kind: InterruptKind) => void) | null = null;
  private stateCb: ((s: ConversationState) => void) | null = null;
  private errorCb: ((m: string) => void) | null = null;
  private transcriptCb: ((chunk: RealtimeTranscriptChunk) => void) | null = null;
  private noticeCb: ((m: string) => void) | null = null;

  /** 连接骨架(握手/outbox/断线自愈;ws-session-core.ts)。 */
  private readonly session: WsSessionCore;
  /** close() 排水:session.closed 到达时 resolve(官方:closed 才算终结)。 */
  private closeDrained: (() => void) | null = null;
  /** 出站事件自增 id(error.client_event_id 指认被拒命令用)。 */
  private eventIdSeq = 0;

  // 种子(input 历史;重连/重置 = 新会话携带)
  private seed: LiveSeedMessage[] = [];

  // 用户语音聚段器
  private readonly input: SegmentAssembler;
  /** 自上次委派消费点以来封口确认的用户段(委派组装原料;endMs 供话题边界过滤)。 */
  private sealedSegs: Array<{ text: string; startMs: number; endMs: number }> = [];

  /**
   * 话题边界:最近一段已封口播报段的 startMs——模型口头回答过的
   * 话题不再进委派任务文本(二轮实测两次委派任务全是用户对话原话,根因=未消费
   * 段全量拼接;官方语义"应用弄清用户想要什么"=当前请求)。
   * 快照时机 = delegation.created(beginAssembly),随后的口头确认不追溯排除。
   */
  private lastReplyBoundaryMs = -1;

  // 委派组装窗口
  private assembling: DelegationAssembly | null = null;
  private settleTimer: NodeJS.Timeout | null = null;

  // RVA 播报投影(output 聚段:begin/delta/done 合成;Live 无 done 事件)
  private readonly output: SegmentAssembler;
  /** 在途播报段被本地 barge-in 截断过:收尾时带 cancelled,装配层补「(播报被打断)」。 */
  private outputBarged = false;
  /** 本地 barge-in 时刻(ms;判定模型是否让步,见 BARGE_REVOKE_MS)。 */
  private bargedAt = 0;
  /**
   * Esc 后丢弃被叫停播报的尾巴。时间界定的独立窗口(SUPPRESS_CLEAR_MS):
   * 尾巴 delta 持续到达则顺延,静默一个窗口即解除——不锚在下一段生命周期上
   * (模型听话闭嘴时抑制永不解除,Esc 后第一条回复被整体吞掉)。
   */
  private suppressOutput = false;
  private suppressTimer: NodeJS.Timeout | null = null;

  // 音频输入(采音门控;audio-uplink-pipeline.ts)
  private audio: AudioDriver | null = null;
  private captureRate = AEC_SAMPLE_RATE;
  private muted = false;
  private readonly uplink: AudioUplinkPipeline;
  /** 合成静音 keep-alive 定时器(见 SILENCE_KEEPALIVE_MS 注释)。 */
  private silenceTimer: NodeJS.Timeout | null = null;

  // 音频输出(播放)
  private playback: AudioPlaybackHandle | null = null;
  private readonly playbackChunker = new PlaybackChunker(
    PLAYBACK_CHUNK_BYTES,
    (merged) => {
      try {
        this.playback?.write(upsample24to48(merged));
      } catch {
        // playback 已关闭,忽略。
      }
    },
  );
  /** 下行音频静默计时(无 done 事件,超时回 listening)。 */
  private audioIdleTimer: NodeJS.Timeout | null = null;

  // 用量(session.usage.updated 快照;时长计费)
  private usage: LiveUsageSnapshot = { seconds: 0, usageRatio: 0 };

  constructor(opts: LiveBackendOptions) {
    this.opts = opts;
    this.t = {
      segmentGapMs: SEGMENT_GAP_MS,
      delegationSettleMs: DELEGATION_SETTLE_MS,
      delegationSettleMaxMs: DELEGATION_SETTLE_MAX_MS,
      audioIdleMs: AUDIO_IDLE_MS,
      suppressClearMs: SUPPRESS_CLEAR_MS,
      bargeRevokeMs: BARGE_REVOKE_MS,
      gateTailMs: GATE_TAIL_MS,
      reconnectBaseMs: RECONNECT_BASE_MS,
      reconnectMaxMs: RECONNECT_MAX_MS,
      closeTimeoutMs: LIVE_CLOSE_TIMEOUT_MS,
      ...opts.timings,
    };
    this.input = new SegmentAssembler(this.t.segmentGapMs, () => this.sealInputSegment());
    this.output = new SegmentAssembler(this.t.segmentGapMs, () => this.sealOutputSegment());
    this.session = new WsSessionCore(
      {
        tag: "live",
        connectTimeoutMs: opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
        reconnectBaseMs: this.t.reconnectBaseMs,
        reconnectMaxMs: this.t.reconnectMaxMs,
      },
      {
        connectSocket: () => (opts.connectSocket ? opts.connectSocket() : this.defaultConnect()),
        // session.start 被拒只回 error 不关 socket,只能自己掐表。
        timeoutMessage: T.voice.timeoutLive,
        // Live 无 session.created:open 即发配置,首条消息就是 session.start。
        onOpen: () => this.send(this.buildSessionStart()),
        onServerEvent: (ev) => this.handleServerEvent(ev),
        onDisconnect: () => this.onDisconnect(),
        onSessionReplaced: () => this.clearSegmenters(),
        // 种子已随 session.start 携带(无需回放);无麦克风管道则补起 keep-alive。
        onReconnected: () => {
          if (!this.uplink.active) this.startSilenceKeepAlive();
        },
        revive: () => this.revive(),
        onError: (m) => this.errorCb?.(m),
        onNotice: (m) => this.noticeCb?.(m),
      },
    );
    this.uplink = new AudioUplinkPipeline({
      tag: "live",
      gateTailMs: this.t.gateTailMs,
      // 播放期间强制开闸:Live 打断检测在模型侧,它要听到用户的附和与插话;
      // 本地打断加速也依赖此期人声检测。
      isForcing: () => this._state === "speaking",
      onSpeechStartWhileForcing: () => this.localBargeIn(),
      onCaptureDead: (reason) => this.onCaptureDead(reason),
      // 握手窗口(session.start 已发、session.started 未到)不发音频;丢弃
      // 与断线期间同语义——旧会话时间线的帧对新会话无意义(帧推进
      // 注入的前提是会话已建立)。
      canSend: () => this.session.sessionReady,
      // audio 字段、无 ack;偶数字节对齐官方要求(上游 frame 已保证)。
      sendAudio: (audio) => this.send({ type: "session.input_audio.append", audio }),
    });
    if (opts.audio) {
      this.audio = opts.audio;
      this.captureRate = opts.captureRate ?? AEC_SAMPLE_RATE;
    }
  }

  get state(): ConversationState {
    return this._state;
  }

  // ── 回调注册 ──────────────────────────────────────────────

  onUserSegment(cb: (text: string) => void): void { this.userSegmentCb = cb; }
  onDelegation(cb: (d: LiveDelegation) => void): void { this.delegationCb = cb; }
  onInterrupt(cb: (kind: InterruptKind) => void): void { this.interruptCb = cb; }
  onStateChange(cb: (s: ConversationState) => void): void { this.stateCb = cb; }
  onError(cb: (m: string) => void): void { this.errorCb = cb; }
  onAssistantTranscript(cb: (chunk: RealtimeTranscriptChunk) => void): void { this.transcriptCb = cb; }
  onNotice(cb: (m: string) => void): void { this.noticeCb = cb; }
  /** 基础接口满足用;Live 下不被调用(被 onUserSegment 取代)。 */
  onUserText(_cb: (text: string) => void): void { /* no-op */ }

  // ── 生命周期 ──────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.session.running) return;
    voiceLog("live", "session start", { model: this.opts.config.liveModel });
    // 初次连接失败直接抛给装配层,不进重连环(同 realtime);握手期间被 close
    // 返回 false,静默结束。
    if (!(await this.session.start())) return;
    this.session.flushOutbox();
    if (this.audio && !this.muted) {
      this.startAudioPipeline();
      this.setState("listening");
    } else {
      // 无麦克风管道:静音 keep-alive 保住注入推进(见 SILENCE_KEEPALIVE_MS)。
      this.startSilenceKeepAlive();
    }
  }

  private defaultConnect(): RealtimeSocket {
    // 不带 query 参数;配置全在首条 session.start。
    return openWebSocket(LIVE_WS_BASE, this.opts.apiKey, this.opts.safetyId);
  }

  /** session.start 载荷(全部不可中途改,未知字段被拒)。 */
  private buildSessionStart(): Record<string, unknown> {
    // 每次建连从权威时间线取当前种子(自动重连携带陈旧快照失忆)。
    if (this.opts.seedProvider) this.seed = budgetSeed(this.opts.seedProvider());
    return {
      type: "session.start",
      event_id: this.nextEventId(),
      session: {
        model: this.opts.config.liveModel,
        instructions: this.opts.instructions,
        input: this.seed.map(({ role, content }) => ({
          type: "message",
          role,
          content: [{ type: role === "assistant" ? "output_text" : "input_text", text: content }],
        })),
        delegation: { type: "client" },
        audio: {
          format: { type: "audio/pcm", rate: 24000 },
          output: { voice: this.opts.config.liveVoice },
        },
        store: false,
      },
    };
  }

  /** 服务器事件分发。返回 "session-ready" 表示会话配置已生效。 */
  private handleServerEvent(ev: Record<string, unknown>): "session-ready" | undefined {
    const type = ev.type as string;
    switch (type) {
      case "session.started": {
        this.session.sessionId = (ev.session as { id?: string } | undefined)?.id ?? null;
        voiceLog("live", "session started", { id: this.session.sessionId });
        return "session-ready";
      }
      case "error": {
        const err = ev.error as { message?: string; type?: string; client_event_id?: string } | undefined;
        const msg = err?.message ? `${err.type ?? "error"}: ${err.message}` : JSON.stringify(ev).slice(0, 300);
        voiceLog("live", "server error", { msg, clientEventId: err?.client_event_id });
        this.errorCb?.(msg);
        // 握手期被拒(session.start 非法参数等):主动 fail 握手(见 failHandshake)。
        if (this.session.failHandshake(msg)) return;
        // 运行期错误(append 被拒等):只上报不动连接,不重试(内容已过时)。
        return;
      }
      case "session.input_transcript.delta": {
        const delta = (ev.delta as string) ?? "";
        const startMs = num(ev.start_ms);
        const endMs = num(ev.end_ms);
        if (delta) this.onInputDelta(delta, startMs, endMs);
        return;
      }
      case "session.output_transcript.delta": {
        const delta = (ev.delta as string) ?? "";
        const startMs = num(ev.start_ms);
        const endMs = num(ev.end_ms);
        if (delta) this.onOutputDelta(delta, startMs, endMs);
        return;
      }
      case "session.output_audio.delta": {
        const buf = Buffer.from((ev.delta as string) ?? "", "base64");
        this.onOutputAudio(buf);
        return;
      }
      case "session.delegation.created": {
        const delegation = ev.delegation as { id?: string; target?: string } | undefined;
        const offsetMs = num(ev.offset_ms);
        const id = delegation?.id;
        if (!id) return;
        voiceLog("live", "delegation created", { id, offsetMs, target: delegation?.target });
        this.beginAssembly(id, offsetMs);
        return;
      }
      case "session.usage.updated": {
        const usage = ev.usage as { seconds?: unknown } | undefined;
        const ctx = ev.context_window as { usage_ratio?: unknown } | undefined;
        const seconds = num(usage?.seconds);
        const ratio = num(ctx?.usage_ratio);
        if (Number.isFinite(seconds)) this.usage.seconds = seconds;
        if (Number.isFinite(ratio)) this.usage.usageRatio = ratio;
        return;
      }
      case "session.closed": {
        const reason = (ev.reason as string | undefined) ?? "unknown";
        const usage = ev.usage as { seconds?: unknown } | undefined;
        voiceLog("live", "session closed", { reason, seconds: num(usage?.seconds) });
        if (num(usage?.seconds) > this.usage.seconds) this.usage.seconds = num(usage?.seconds);
        if (this.session.manuallyClosed) {
          // close() 排水完成(官方:closed 才算终结,读最终 usage 与 reason)。
          this.closeDrained?.();
          this.closeDrained = null;
          return;
        }
        // 服务端终结(expired/content/remote_hangup 等):自愈 = 重连新会话 +
        // 种子重建(僵尸会话自愈模式;断线还有 connection_lost)。
        this.errorCb?.(T.voice.endedByServer(reason));
        this.session.handleDisconnect();
        return;
      }
      case "session.input_audio.muted":
      case "session.input_audio.unmuted":
      case "session.thinking.appended":
      case "session.commentary.appended":
      case "session.instructions.appended": {
        // ack 只证注入被接受(非已说出);当前不驱动逻辑,debug 日志即可。
        voiceLog("live", "ack", { type, clientEventId: ev.client_event_id as string | undefined });
        return;
      }
      default:
        return;
    }
  }

  // ── 聚段器:用户语音 ───────────────────────────────

  /** 新 fragment 进用户段(聚段规则见 SegmentAssembler)。 */
  private onInputDelta(delta: string, startMs: number, endMs: number): void {
    this.input.push(delta, startMs, endMs);
  }

  /**
   * 段封口确认:入未消费池 + onUserSegment(→ 装配层 pushUser 时机)。
   * fromOutputDelta = 投影保序的强制封口(模型开口瞬间):只服务
   * 「你:」行先行上屏,不得提前终结委派组装——否则 awaitingFirstSeal 窗口
   * 里半句原话被当完整任务文本提交;组装仍由自然封口或
   * settleMax 收口,任务文本保持全句。
   */
  private sealInputSegment(fromOutputDelta = false): void {
    const seg = this.input.take();
    if (!seg || !seg.text.trim()) return;
    this.sealedSegs.push({ text: seg.text, startMs: seg.startMs, endMs: seg.endMs });
    if (this.sealedSegs.length > SEALED_SEGS_MAX) {
      this.sealedSegs.splice(0, this.sealedSegs.length - SEALED_SEGS_MAX);
    }
    voiceLog("live", "user segment sealed", { text: seg.text.slice(0, 200) });
    this.userSegmentCb?.(seg.text);
    // 委派组装在等首段封口(组装失败兜底):封口即组装(强制封口除外)。
    if (this.assembling?.awaitingFirstSeal && !fromOutputDelta) this.finishAssembly();
  }

  // ── 委派组装窗口 ─────────────────────────────────

  /**
   * delegation.created → 组装窗口:只纳入 offset_ms 之前开始的段;settle 计时
   * 等转写滞后追平(期间新 delta 属于用户未说完的继续并入当前段);到期
   * force-seal 合格开段 → 拼接 → onDelegation → 清空消费点。
   * 已有组装在途(模型连续两次委派,罕见):前一个立即以现有内容提交。
   */
  private beginAssembly(delegationId: string, offsetMs: number): void {
    if (this.assembling) this.finishAssembly();
    const hasEligible =
      this.sealedSegs.some((s) => s.startMs < offsetMs && s.endMs > this.lastReplyBoundaryMs) ||
      (this.input.open !== null && this.input.open.startMs < offsetMs);
    this.assembling = {
      delegationId,
      offsetMs,
      boundaryMs: this.lastReplyBoundaryMs,
      awaitingFirstSeal: !hasEligible,
    };
    this.setState("thinking"); // state 映射:thinking = 委派 settle 窗口
    if (this.settleTimer) clearTimeout(this.settleTimer);
    const delay = hasEligible ? this.t.delegationSettleMs : this.t.delegationSettleMaxMs;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.finishAssembly();
    }, delay);
    this.settleTimer.unref?.();
  }

  /**
   * 组装窗口取消(Esc 全停//clear 双清:settle 计时器不随全停拆除,
   * 到期后 delegationCb 在装配层把已叫停/已清掉的任务又跑起来)。
   */
  private cancelAssembly(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.assembling = null;
  }

  /** 组装收尾:拼接任务文本(用户原话,无理解层改写)→ onDelegation;消费点清空。 */
  private finishAssembly(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    const asm = this.assembling;
    this.assembling = null;
    if (!asm) return;
    // 合格开段(始于 offset 之前)force-seal:用户原话进时间线 + 进任务文本。
    const open = this.input.open;
    if (open && open.startMs < asm.offsetMs) this.sealInputSegment();
    // 话题边界过滤:只收快照边界之后的段——模型口头回答过的
    // 闲聊不再进任务;offset 之前开始的既定界定不变(之后的留给下一轮)。
    const eligible = this.sealedSegs.filter(
      (s) => s.startMs < asm.offsetMs && s.endMs > asm.boundaryMs,
    );
    const taskText = stripNonverbalTags(eligible.map((s) => s.text).join(""));
    // 对话背景(防澄清流程丢原请求):被边界排除的段不进任务
    // 文本,但取最近 3 段附给执行 prompt——「先澄清再委派」时原请求在被排除
    // 段中,Agent 凭背景还原;普通闲聊附上无害。
    const contextText = stripNonverbalTags(
      this.sealedSegs
        .filter((s) => s.startMs < asm.offsetMs && s.endMs <= asm.boundaryMs)
        .slice(-DELEGATION_CONTEXT_SEGS)
        .map((s) => s.text)
        .join("\n"),
    );
    // 消费点清空:之后的新段属于下一轮(即使本轮未用到也不回流)。
    this.sealedSegs = [];
    voiceLog("live", "delegation assembled", { id: asm.delegationId, text: taskText.slice(0, 200) });
    if (this._state === "thinking") this.setState(this.audioActive() ? "listening" : "idle");
    this.delegationCb?.({ delegationId: asm.delegationId, taskText, contextText });
  }

  // ── 播报投影:output 聚段(done 为合成事件) ──────────

  private onOutputDelta(delta: string, startMs: number, endMs: number): void {
    if (this.suppressOutput) {
      this.armSuppressClear(); // 尾巴还在来:顺延解除窗口
      return;
    }
    // 保序:回复开新段而用户段在途 → 先强制封口,让「你:」
    // 行先于回复块上屏。全双工下模型可在段封口(说完 + segmentGapMs)前开口,
    // 否则回复行排到所答提问上方(实测 10:36:51/10:37:02/10:37:06 三点错位)。
    // 代价:在途半句被切为两段(保序优先);回复中段的间隙切段不受影响
    //(用户段未在途)。抑制尾巴不封口——不渲染就无需抢位。强制封口带
    // fromOutputDelta 标记:不提前终结委派组装(半句不进任务文本)。
    if (this.input.open && !this.output.open) this.sealInputSegment(true);
    // 开新段(首段,或间隙超限:旧段已经 sealOutputSegment 合成 done):begin。
    if (this.output.push(delta, startMs, endMs)) {
      this.outputBarged = false; // 新段从干净状态开始(上一段的注记已随其封口消费)
      this.transcriptCb?.({ begin: true });
    }
    this.transcriptCb?.({ delta });
  }

  /** 播报段封口:合成 done(全量文本;Live 无 done 事件,间隙封口即收尾点)。 */
  private sealOutputSegment(cancelled = false): void {
    const seg = this.output.take();
    if (!seg) return;
    if (seg.text.trim()) {
      // 话题边界前移:播报段封口 = 模型对当前话题的回复完成,
      // 其之前的用户段视为已回答,不再进后续委派任务文本。
      this.lastReplyBoundaryMs = seg.startMs;
      // barge-in 截断注记与 Esc 同语义:cancelled 落账。
      this.transcriptCb?.({
        done: seg.text,
        ...(cancelled || this.outputBarged ? { cancelled: true } : {}),
      });
    }
    this.outputBarged = false;
  }

  /** 抑制解除计时:静默一个窗口(尾巴停止到达)即恢复投影。 */
  private armSuppressClear(): void {
    if (this.suppressTimer) clearTimeout(this.suppressTimer);
    this.suppressTimer = setTimeout(() => {
      this.suppressTimer = null;
      this.suppressOutput = false;
      voiceLog("live", "output suppression cleared");
    }, this.t.suppressClearMs);
    this.suppressTimer.unref?.();
  }

  private stopSuppress(): void {
    if (this.suppressTimer) clearTimeout(this.suppressTimer);
    this.suppressTimer = null;
    this.suppressOutput = false;
  }

  /**
   * 下行音频:无播放管道丢弃(mute/文本态,仅投影 transcript);静默超时回
   * listening。状态投影按**能量**而非"有块到达":只有有声音
   * 的块才进 speaking 并重置 idle 计时——静音填充帧照常播放(维持流时序)
   * 但不维持播报态;静默超 AUDIO_IDLE_MS 即回聆听(默认聆听,出声才播报中,
   * 与官方"播放控制客户端自管、无播报事件"定位一致)。
   */
  private onOutputAudio(buf: Buffer): void {
    if (this.suppressOutput) {
      // 被叫停的尾巴:音频丢弃;只有**有声**块顺延解除窗口——下行是连续流,静音填充帧也续期会让抑制永不解除、RVA 变哑
      // (判据与下方播报态投影同一能量门限)。
      if (pcm16Rms(buf) >= DOWNLINK_AUDIBLE_RMS) this.armSuppressClear();
      return;
    }
    if (this.playback) {
      this.playbackChunker.push(buf);
      if (pcm16Rms(buf) < DOWNLINK_AUDIBLE_RMS) return; // 静音填充帧:不维持播报态
      if (this.outputBarged && this.output.open && Date.now() - this.bargedAt > this.t.bargeRevokeMs) {
        // 打断后同一段还在持续出声:模型没让步,这段并没有被打断(见 BARGE_REVOKE_MS)。
        this.outputBarged = false;
        voiceLog("live", "barge-in revoked (model kept talking)");
      }
      if (this._state !== "speaking") this.setState("speaking");
      // 无 output-audio-done:有声静默一个窗口即认为本轮播报结束。
      if (this.audioIdleTimer) clearTimeout(this.audioIdleTimer);
      this.audioIdleTimer = setTimeout(() => {
        this.audioIdleTimer = null;
        if (this._state === "speaking") this.setState(this.audioActive() ? "listening" : "idle");
        // 播报结束 = 无 response.done 的收尾点:补挂门控拖尾(speech_end 落在 speaking 期被拖尾计时跳过后,门控卡开、
        // 静音持续上行烧 128k audio token——realtime 由 response.done 兜底,
        // Live 的对应收尾点在这里)。
        this.uplink.scheduleTail();
      }, this.t.audioIdleMs);
      this.audioIdleTimer.unref?.();
    }
  }

  // ── 高层接口(LiveConversationBackend) ────────────────────

  submitTextInput(text: string): Promise<void> {
    const content = text.trim();
    if (!content) return Promise.resolve();
    // 官方无运行中文本通道。thinking 镜像 = 语音模型知情(上下文不断);
    // 任务路由由装配层直接转交 TaskRunner(官方 client-delegation 指引)。
    this.sendThinking(A.liveTyped(content), null);
    return Promise.resolve();
  }

  sendCommentary(text: string, delegationId: string | null): void {
    const content = text.trim();
    if (!content) return;
    this.dispatch(() => {
      this.send({
        type: "session.commentary.append",
        event_id: this.nextEventId(),
        delegation_id: delegationId,
        content,
      });
    });
  }

  sendThinking(text: string, delegationId: string | null): void {
    const content = text.trim();
    if (!content) return;
    this.dispatch(() => {
      this.send({
        type: "session.thinking.append",
        event_id: this.nextEventId(),
        delegation_id: delegationId,
        content,
      });
    });
  }

  sendInstructions(text: string): void {
    const content = text.trim();
    if (!content) return;
    this.dispatch(() => {
      this.send({
        type: "session.instructions.append",
        event_id: this.nextEventId(),
        delegation_id: null, // 行为指令恒会话级(Esc 止语/单任务拒绝告知)
        content,
      });
    });
  }

  setAudioMuted(muted: boolean): void {
    const was = this.muted;
    this.muted = muted;
    if (muted) {
      // /voice off:服务端 mute(推理/委派不停,官方)+ 本地停采停播(下游音频
      // 丢弃、仅投影 transcript)。注意:时长计费不停(护栏在装配层)。
      if (!was) {
        this.dispatch(() => {
          this.send({ type: "session.input_audio.mute", event_id: this.nextEventId() });
        });
      }
      void this.stopAudioPipeline();
      if (this._state !== "idle") this.setState("idle");
      return;
    }
    if (was) {
      this.dispatch(() => {
        this.send({ type: "session.input_audio.unmute", event_id: this.nextEventId() });
      });
    }
    if (this.audio && this.session.running) {
      this.startAudioPipeline();
      this.setState("listening");
    }
  }

  setAudioDriver(audio: AudioDriver | null, captureRate: number): void {
    if (audio) {
      this.audio = audio;
      this.captureRate = captureRate;
      if (this.session.running && !this.muted) {
        this.startAudioPipeline();
        this.setState("listening");
      }
      return;
    }
    void this.stopAudioPipeline();
    this.setState("idle");
  }

  replayHistory(messages: ReadonlyArray<{ role: "user" | "assistant" | "developer"; content: string }>): void {
    this.seed = budgetSeed(messages);
    voiceLog("live", "replay history", { items: this.seed.length, of: messages.length });
    if (!this.session.running) return; // start() 连接时种子随 session.start 携带
    if (this.session.sessionId) {
      // 已有会话 → 种子重建(重连新会话)。
      void this.session.reconnect(T.voice.reasonSeed);
    }
  }

  async resetSession(): Promise<void> {
    voiceLog("live", "reset session(/clear)");
    this.seed = [];
    this.session.clearOutbox();
    this.clearSegmenters();
    this.stopSuppress();
    this.cancelAssembly();
    // 用量一并归零:/clear = 完全重新开始,底栏不得滞留旧会话值
    // (2026-09-11 realtime 同款教训;重连不清——种子回放让语义延续)。
    this.usage = { seconds: 0, usageRatio: 0 };
    if (!this.session.running) return;
    // 在飞重连可能已用旧种子发出 session.start(种子在建连 onopen 时刻快照):
    // 等它落地后再发起一次全新重连,保证 /clear 后的会话一定不带旧上下文
    // (多一次会话churn可接受,频率 = /clear 撞上重连握手)。
    await this.session.settleReconnect();
    await this.session.reconnect(T.voice.reasonClear);
  }

  getUsage(): LiveUsageSnapshot {
    return { ...this.usage };
  }

  // ── 基础接口(VoiceConversationBackend) ────────────────────

  /**
   * 兜底播报 = 会话级 commentary:模型「改写并说出」而非逐字 TTS
   * (固定话术软化)。≤500 token
   * 由调用方保证(装配层摘要天然口语化且短)。
   */
  async speak(text: string): Promise<void> {
    this.sendCommentary(text, null);
  }

  /**
   * Esc 全停(三方):本地清播放队列 + 丢弃被叫停播报的尾巴 →
   * TaskRunner.abort(经 onInterrupt)→ instructions 止语 → 已流式投影的
   * 部分落账(done 合成收尾,装配层补「(播报被打断)」事件行)。
   */
  interrupt(): void {
    // 在途委派组装先拆除:barge-in 即回 listening 后组装窗口
    // 仍可能在途(settle/settleMax 计时),状态守卫 early-return 会跳过下方
    // cancelAssembly → Esc 后 settle 到期任务复活。拆除幂等,无条件先行;
    // 全停也就含在途委派组装,下方同步路径不会产生新组装,无需再拆一次。
    this.cancelAssembly();
    if (this._state !== "speaking" && this._state !== "thinking") return;
    voiceLog("live", "interrupt", { from: this._state });
    // 1. 本地:清播放队列;开段先封口(部分落账)。
    this.stopLocalPlayback();
    if (this.output.open) {
      // Esc 时刻即收尾点:已流式投影的部分以 done(cancelled) 落账(装配层
      // 据 cancelled 补「(播报被打断)」事件行)。
      this.sealOutputSegment(true);
    }
    // 1.5 抑制被叫停的尾巴(无条件设定:转写段可能已封口而音频仍在流,锚
    // 播报段会漏;时间界定窗口保证不会吞掉 Esc 后的下一条完整回复)。
    this.suppressOutput = true;
    this.armSuppressClear();
    // 2. 取消边界归 app(官方:打断语音不自动取消 backend 工作)。
    this.interruptCb?.("stop");
    // 3. 止语指令(官方语义:可打断当前播报)。
    this.sendInstructions(A.liveStop);
    // 4. 状态回位。
    this.setState(this.audioActive() ? "listening" : "idle");
  }

  /**
   * 优雅关闭:收尾在途委派是装配层的事(TaskRunner 不归这里管);
   * 这里 = 停发新工作 → 发 session.close → 保持收事件排水等 session.closed
   * (最终 usage 与 reason)→ 释放;超时兜底不挂死。
   */
  async close({ disposeResources = true }: { disposeResources?: boolean } = {}): Promise<void> {
    if (!this.session.beginClose()) return;
    voiceLog("live", "session close", { disposeResources });
    this.stopSilenceKeepAlive();
    this.stopSuppress();
    this.clearSegmenters();
    this.cancelAssembly();
    if (this.audioIdleTimer) clearTimeout(this.audioIdleTimer);
    await this.stopAudioPipeline();
    if (this.session.ws && this.session.sessionReady) {
      // 排水:官方 15s 示例,这里取紧 5s;close 会拒绝后续命令,不重试。
      const drained = new Promise<void>((r) => (this.closeDrained = r));
      this.send({ type: "session.close", event_id: this.nextEventId() });
      await Promise.race([drained, new Promise((r) => setTimeout(r, this.t.closeTimeoutMs))]);
      this.closeDrained = null;
    }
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

  // ── 内部:发送与排队 ───────────────────────────────────────

  private nextEventId(): string {
    this.eventIdSeq += 1;
    return `rva_${this.eventIdSeq}`;
  }

  private send(obj: Record<string, unknown>): void {
    this.session.send(obj);
  }

  /**
   * 已连接且配置生效则立即执行,未连接排队(语义见 Outbox.dispatch)。
   * 僵尸会话自愈模式:会话从未建立时借本次调用触发重连,失败经
   * errorCb 可见(每次至多重试一次连接)。
   */
  private dispatch(action: () => void): boolean {
    return this.session.dispatch(action);
  }

  private revive(): void {
    void this.start().catch((err) => {
      const msg = errMsg(err);
      this.errorCb?.(T.voice.reconnectFailed(msg));
    });
  }

  /** 会话更换(重连/重置)时清聚段状态:旧会话的时间线区间对新会话无意义。 */
  private clearSegmenters(): void {
    this.input.clear();
    this.output.clear();
    this.sealedSegs = [];
    this.lastReplyBoundaryMs = -1; // 重连后音频位置重开,话题边界同步归位
    this.outputBarged = false; // 断线落账路径不复位,防未来 seal 路径误标
  }

  // ── 内部:音频管道(采音门控 + 播放;骨架同 realtime) ──────

  private audioActive(): boolean {
    return this.uplink.active;
  }

  private startAudioPipeline(): void {
    if (!this.audio || this.uplink.active) return;
    this.stopSilenceKeepAlive(); // 麦克风管道接管帧供给
    this.uplink.start(this.audio, this.captureRate);
    this.playback = this.audio.startPlayback();
  }

  /**
   * 合成静音 keep-alive:无麦克风管道时以实时 pace 持续喂 100ms 静音帧
   * (muted 不影响——实测 muted 帧照常推进注入)。自检退出:管道重建/
   * 会话失联/主动关闭时停拍,不需外部精确管理生命周期。
   */
  private startSilenceKeepAlive(): void {
    if (this.silenceTimer || !this.session.running || !this.session.sessionReady || this.uplink.active) return;
    const frame = Buffer.alloc(SEND_BATCH_BYTES).toString("base64"); // 100ms @24k 静音
    voiceLog("live", "silence keep-alive started");
    this.silenceTimer = setInterval(() => {
      if (!this.session.running || !this.session.sessionReady || !this.session.ws || this.uplink.active) {
        this.stopSilenceKeepAlive();
        return;
      }
      this.send({ type: "session.input_audio.append", audio: frame });
    }, SILENCE_KEEPALIVE_MS);
    this.silenceTimer.unref?.();
  }

  private stopSilenceKeepAlive(): void {
    if (!this.silenceTimer) return;
    clearInterval(this.silenceTimer);
    this.silenceTimer = null;
  }

  /** 停音频管道。返回 drain promise(close 的 dispose 路径应 await 它)。 */
  private stopAudioPipeline(): Promise<void> {
    const drained = this.uplink.stop();
    this.playbackChunker.clear();
    this.playback?.stop();
    this.playback = null;
    // 管道拆除后会话通常仍活着(text 模式//voice off/采音死亡):静音
    // keep-alive 接管帧供给(close 路径 running=false,守卫自然跳过)。
    this.startSilenceKeepAlive();
    return drained;
  }

  /** 采音流自身死亡:拆管道 + 上报;WS 会话保留、下行仅投影 transcript。 */
  private onCaptureDead(reason: string): void {
    void this.stopAudioPipeline();
    this.errorCb?.(T.voice.captureStoppedSession(reason));
    if (this._state !== "thinking") this.setState("idle");
  }

  /**
   * 本地打断加速(barge-in):播报中人声 = 立即清本地播放队列(不等模型
   * 侧停止)。本地推断行为,官方无对应事件;AEC 滤回声后可信。
   */
  private localBargeIn(): void {
    voiceLog("live", "local barge-in (voice during playback)");
    // 打断注记:用户插话掐断了在途播报的本地播放,该段
    // 收尾时以 cancelled 落账(装配层补「(播报被打断)」,时间线如实
    // 记"部分未播完";复用 Esc 语义,官方无对应推荐做法)。
    if (this.output.open) {
      this.outputBarged = true;
      this.bargedAt = Date.now();
    }
    this.stopLocalPlayback();
    // 状态投影「可听真相」:本地已停播即回聆听,不等
    // 服务端音频流间隙(全双工下模型侧停止滞后 1.5s+ 期间,底栏钉在
    // 播报中 = 实测卡态);后续音频块到达经 onOutputAudio 自然回
    // speaking。副作用为正:speaking 期不再挡拖尾,人声结束后 3s 拖尾
    // 即关闸,静音不再持续上行。
    this.setState(this.audioActive() ? "listening" : "idle");
  }

  // ── 内部:断连收尾(重连骨架见 ws-session-core.ts) ──────────────

  /**
   * 非主动断线 / 服务端终结的后端收尾(WsSessionCore.handleDisconnect 已清
   * 连接状态并关旧 socket,随后调 onSessionReplaced 清聚段,再排重连)。
   */
  private onDisconnect(): void {
    // close() 排水:传输先断时 session.closed 永不到来,顺手 resolve 免白等超时。
    this.closeDrained?.();
    this.closeDrained = null;
    // 播报中断线:已流式投影的部分以 done(cancelled) 落账(时间线
    // 记用户实际收到的内容;Esc 路径同款,断线路径不缺账)。
    const open = this.output.open;
    if (open?.text.trim()) {
      this.transcriptCb?.({ done: open.text, cancelled: true });
    }
    this.stopSilenceKeepAlive();
    this.stopSuppress();
    this.cancelAssembly();
  }

  /** 停本地播放:丢弃未合并的块 + 清空播放队列(播放进程已死则忽略)。 */
  private stopLocalPlayback(): void {
    this.playbackChunker.clear();
    try {
      this.playback?.flush();
    } catch {
      // 忽略。
    }
  }


  private setState(s: ConversationState): void {
    if (this._state === s) return;
    this._state = s;
    voiceLog("live", `state → ${s}`, { sent: this.uplink.sentBytes });
    this.stateCb?.(s);
  }
}

/** 数字字段防御(非有限值返回 NaN 供调用方 Number.isFinite 判断)。 */
function num(v: unknown): number {
  // 非有限值归 0:NaN 会静默污染段比较(endMs>boundary 恒假,
  // 任务文本全空)与话题边界赋值;归 0 = 退化为此前"无边界过滤"行为,可接受。
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * input 种子预算裁剪:≤128 条 / 估算 ≤8,192 token,超限取最近。
 * 估算比偏保守(见 SEED_TOKENS_PER_CHAR)——宁可少带,不可超限被整包拒绝。
 */
function budgetSeed(
  messages: ReadonlyArray<{ role: "user" | "assistant" | "developer"; content: string }>,
): LiveSeedMessage[] {
  const kept: LiveSeedMessage[] = [];
  let tokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const content =
      m.content.length > SEED_ENTRY_MAX_CHARS
        ? m.content.slice(0, SEED_ENTRY_MAX_CHARS - SEED_TRUNCATED_MARK.length) + SEED_TRUNCATED_MARK
        : m.content;
    const cost = Math.ceil(content.length * SEED_TOKENS_PER_CHAR);
    if (kept.length >= SEED_MAX_MESSAGES || tokens + cost > SEED_MAX_TOKENS) break;
    kept.unshift({ role: m.role, content });
    tokens += cost;
  }
  return kept;
}

/** PCM16(s16le mono)块均方根——下行能量检测用。 */
function pcm16Rms(buf: Buffer): number {
  let sum = 0;
  const n = buf.length >> 1;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2);
    sum += v * v;
  }
  return n ? Math.sqrt(sum / n) : 0;
}
