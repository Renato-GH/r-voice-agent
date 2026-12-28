/**
 * CascadingBackend — Stepfun Cascading 语音后端,实现 VoiceConversationBackend。
 *
 * 三层架构的上层,含 VAD 主循环/打断/音频编排与 ASR/TTS 调用:
 *   - 不含 LLM + [[AGENT]] 路由:所有 ASR 文本直接通过 onUserText 交给装配层,
 *     由装配层调 AgentBridge。CascadingBackend 只管"语音→文本"和"文本→语音"。
 *   - 回调驱动,没有事件流。
 *
 * 关键逻辑(踩坑验证过):
 *   - VAD 主循环(音频帧 → vad.processFrame → speech_end 时 commit ASR)
 *   - 打断 barge-in(flush playback + abort + drainPreBargeInBuffer)
 *   - preBargeInBuffer(打断后首字不丢,~400ms 滚动窗口)
 *   - 互斥锁(pipelineRunning,防回声误触并发)
 *   - cooldownMs(无 AEC 时衰减回声)
 *   - Chrome AEC 优先,sox 降级
 *   - TTS SSE 边收边播 + chunk 合并(~40ms)
 */

import { Buffer } from "node:buffer";
import { voiceLog } from "../logging/voice-log.js";
import type {
  VoiceConversationBackend,
  ConversationState,
  ConversationCapabilities,
  InterruptKind,
} from "./backend.js";
import type { AudioDriver, AudioPlaybackHandle } from "../types/audio.js";
import type { VadAdapter } from "../vad/types.js";
import { PlaybackChunker, RollingBuffer } from "../audio/playback-merge.js";
import { SAMPLE_RATE, AEC_SAMPLE_RATE, type RvaConfig } from "../config.js";
import { transcribe } from "../voice/stepfun/asr.js";
import { speakStream } from "../voice/stepfun/tts.js";
import { upsample24to48, toPcm24 } from "../audio/resample.js";
import { errMsg } from "../errors.js";
import { T } from "../i18n/index.js";
import { A } from "../i18n/assistant.js";

export interface CascadingBackendOptions {
  config: RvaConfig;
  audio: AudioDriver;
  vad: VadAdapter;
  /**
   * 采音采样率(Hz)。AEC 浏览器链路 = 48000,sox(--no-aec / AEC 降级)= 24000。
   * 决定 ASR 是否降采样到 24k 与 preBargeIn 滚动窗口的字节数。默认 48000
   * (历史行为);装配层应显式传 captureRateFor(audio) —— 此前一律按 48k
   * 处理,sox 24k 采集被无条件再降采样(倍速/花栗鼠音频 → 转写乱码),
   * VAD 计时以半速壁钟运行。
   */
  captureRate?: number;
  /** TTS 播报后的冷却期(ms),让播放缓冲排空 + 回声衰减。默认 600。 */
  cooldownMs?: number;
}

export class CascadingBackend implements VoiceConversationBackend {
  readonly capabilities: ConversationCapabilities = {
    backendKind: "cascading",
    streamingAsr: false, // 套餐无流式 ASR,整段 SSE
    streamingTts: true, // SSE 边收边播
    fullDuplex: true, // 靠 VAD 在 speaking 期间继续采集模拟全双工
  };

  private _state: ConversationState = "idle";

  private readonly config: RvaConfig;
  private readonly audio: AudioDriver;
  private readonly vad: VadAdapter;
  private readonly captureRate: number;
  private readonly cooldownMs: number;

  // 回调注册
  private userTextCb: ((text: string) => void) | null = null;
  private interruptCb: ((kind: InterruptKind) => void) | null = null;
  private stateCb: ((s: ConversationState) => void) | null = null;
  private errorCb: ((m: string) => void) | null = null;

  // 音频
  private playback: AudioPlaybackHandle | null = null;
  /** TTS 播放块合并器(攒块/奇字节对齐共用实现,见 audio/playback-merge.ts)。 */
  private readonly playbackChunker: PlaybackChunker;
  /** TTS 文本上限(字符)。超过则截断,避免大段代码/日志全量朗读烧配额;全文仍显示在 TUI。 */
  private static readonly TTS_MAX_CHARS = 800;

  // TTS 管线:中断时 abort 正在进行的 SSE 请求,避免请求泄漏 + 残留 speak() 走冷却期覆盖新状态。
  private ttsAbort: AbortController | null = null;
  // 播报排队:speak 在「正在播报」「ASR 在途(thinking)」或「用户话轮进行中」
  // 时入队,而非抢占。防三类竞态:① 后台任务完成播报覆盖正在跑的 ASR 状态机
  // (cooldown 的 setState("listening") 会砍掉播报);② 极速完成的任务截断"已开始"
  // 播报;③ 用户停顿后接着说,上半句的回复恰在此时生成好——此前直接开播,播报态
  // 下的帧只进前置窗口,整段后半句没送 ASR 就丢了,残留的话轮音频还拼进下一轮
  // 开头成了乱码(2026-10-05 实测)。现在等这句说完、ASR 跑完,在冷却点补播。
  // barge-in 保留队列(打断后按序补播);Esc interrupt 清空队列(明确全停)。
  private speakQueue: string[] = [];
  private speakInFlight = false;

  // ASR 管线
  /** 当前话轮已采集的语音(speech_start 起累积,speech_end 时整段送 ASR)。 */
  private pendingAudio: Buffer[] = [];
  private pendingBytes = 0;
  /**
   * listening 下是否处于话轮内(speech_start 之后、speech_end 之前)。话轮外的
   * 帧只进前置滚动窗口,不进 pendingAudio——此前每帧(含静音)都累积、只在
   * speech_end 清空,委派后静默 10 分钟积压 ~57MB,下一句 ASR 请求被拒/极慢
   * 而丢失,静音期的低能量杂音也拼到转写前面。
   */
  private inSpeech = false;
  /** 单个话轮的音频上限(秒):VAD 卡在"说话中"(电视/持续噪音)时到点强制送 ASR,防无界累积。 */
  private static readonly MAX_UTTERANCE_SEC = 60;
  /**
   * 冷却期代号:bargeIn/interrupt 递增使在途冷却作废。冷却期内 state 仍是
   * speaking,barge-in 回 listening 后,旧冷却到点若照常 vad.reset() + 补播,
   * 会清掉用户正在说的话轮状态、在用户说话时开播下一条。
   */
  private cooldownGen = 0;
  private asrRunning = false;
  private asrAbort: AbortController | null = null;

  // 运行控制
  private running = false;
  private captureStopped = false;
  /** start() 主循环的 promise,close() 等它退出后再销毁 vad/audio,避免 use-after-dispose 竞态。 */
  private startPromise: Promise<void> | null = null;
  /** close() 等主循环退出的兜底超时(主循环 ~40ms 一帧,200ms 足够且防死锁)。 */
  private static readonly CLOSE_DRAIN_MS = 200;

  // 前置缓冲(VAD 确认窗口 ~256ms 内的前置语音,避免首字被吞):speaking 期间
  // 供 barge-in 回灌,listening 话轮外供 speech_start 回灌(两用途时间上不重叠)。
  /** 滚动窗口 ~400ms,按实际采音率折算字节(此前写死 48k,sox 24k 下窗口翻倍)。 */
  private readonly preBargeIn: RollingBuffer;

  constructor(opts: CascadingBackendOptions) {
    this.config = opts.config;
    this.audio = opts.audio;
    this.vad = opts.vad;
    this.captureRate = opts.captureRate ?? AEC_SAMPLE_RATE;
    this.preBargeIn = new RollingBuffer(Math.floor(this.captureRate * 2 * 0.4));
    this.playbackChunker = new PlaybackChunker(
      SAMPLE_RATE * 2 * 0.04, // ~40ms @24kHz
      (merged) => {
        const pcm48k = upsample24to48(merged);
        try {
          this.playback?.write(pcm48k);
        } catch {
          // playback 已关闭,忽略。
        }
      },
    );
    this.cooldownMs = opts.cooldownMs ?? 600;
  }

  /** 当前对话状态(渲染层(FooterPane 右列)订阅)。 */
  get state(): ConversationState {
    return this._state;
  }

  // ── 回调注册 ──────────────────────────────────────────────

  onUserText(cb: (text: string) => void): void {
    this.userTextCb = cb;
  }
  onInterrupt(cb: (kind: InterruptKind) => void): void {
    this.interruptCb = cb;
  }
  onStateChange(cb: (s: ConversationState) => void): void {
    this.stateCb = cb;
  }
  onError(cb: (m: string) => void): void {
    this.errorCb = cb;
  }

  // ── 生命周期 ──────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.captureStopped = false;
    voiceLog("voice", "session start", { cooldownMs: this.cooldownMs });
    this.setState("listening");

    const capture = this.audio.startCapture();
    this.playback = this.audio.startPlayback();

    // 主循环单独成方法,close() 可 await 它的 promise 确保退出后再销毁 vad/audio。
    this.startPromise = this.runCaptureLoop(capture);
    await this.startPromise;
  }

  private async runCaptureLoop(capture: {
    stream: AsyncIterable<Buffer>;
    stop: () => void;
  }): Promise<void> {
    let streamError: unknown = null;
    try {
      try {
        for await (const pcm of capture.stream) {
          if (!this.running) break;
          await this.handleAudioFrame(pcm);
        }
      } catch (err) {
        streamError = err;
      }
      // 仍在运行却退出循环 = 音源自身死亡:sox 崩溃/切换输入设备 → stdout EOF,或 AEC Chrome helper 断开 → reader reject。两者同样记日志、
      // 报「采集中断」、回 idle,与 realtime/live 的 AudioUplinkPipeline 一致。
      // 此前异常分支直接抛给装配层 catch:屏幕报「语音异常」,但 voice.log 无记录、
      // 底栏卡在「正在聆听」(2026-10-05 实测)。close() 后的异常静默丢弃。
      if (this.running) {
        const reason =
          streamError !== null
            ? T.voice.captureError(streamError instanceof Error ? streamError.message : String(streamError))
            : T.voice.captureEnded;
        voiceLog("voice", "capture loop dead", { reason });
        this.errorCb?.(T.voice.captureStopped(reason));
        this.running = false;
        this.setState("idle");
      }
    } finally {
      this.running = false;
      if (!this.captureStopped) capture.stop();
      this.playback?.stop();
    }
  }

  /**
   * 关闭对话层。
   * @param options.disposeResources true(默认,程序退出)销毁 vad/audio;
   *   false 保留(/voice 临时关闭后重建复用,避免重载 VAD 模型 / Chrome AEC)。
   */
  async close(
    { disposeResources = true }: { disposeResources?: boolean } = {},
  ): Promise<void> {
    this.running = false;
    this.speakQueue = [];
    voiceLog("voice", "session close", { disposeResources });
    this.asrAbort?.abort();
    this.ttsAbort?.abort();
    // 等主循环退出再(可选)销毁 vad/audio,避免 processFrame/use-after-dispose 竞态
    // (running=false 后主循环至多 ~1 帧即 break;带超时兜底防死锁)。
    if (this.startPromise) {
      await Promise.race([
        this.startPromise.catch(() => {}),
        new Promise((resolve) =>
          setTimeout(resolve, CascadingBackend.CLOSE_DRAIN_MS),
        ),
      ]);
    }
    if (disposeResources) {
      try {
        await this.vad.dispose();
      } catch {
        // 忽略。
      }
      try {
        await this.audio.dispose();
      } catch {
        // 忽略。
      }
    }
    this.setState("idle");
  }

  // ── TTS 播报 ──────────────────────────────────────────────

  async speak(text: string): Promise<void> {
    if (!this.running) return;
    // 排队而非抢占(见 speakQueue 字段注释)。返回的 promise 立即解决——
    // 排队项的实际播报时机由队列驱动,调用方不依赖其完成时序。
    if (this.speakInFlight || this.state === "thinking" || this.inSpeech) {
      this.speakQueue.push(text);
      return;
    }
    await this.doSpeak(text);
  }

  private async doSpeak(text: string): Promise<void> {
    this.speakInFlight = true;
    // 超长文本截断(Agent 返回大段代码/日志时,全量朗读耗时长且烧配额;全文已在 TUI 显示)。
    const speech =
      text.length > CascadingBackend.TTS_MAX_CHARS
        ? text.slice(0, CascadingBackend.TTS_MAX_CHARS) + A.truncatedForSpeech
        : text;
    this.setState("speaking");
    voiceLog("voice", "tts speak", { chars: speech.length });
    const abort = new AbortController();
    this.ttsAbort = abort;
    let interrupted = false;
    try {
      try {
        await speakStream(speech, this.config.apiKey, {
          voice: this.config.ttsVoice,
          signal: abort.signal,
          onAudio: (pcm) => this.pushPlaybackChunk(pcm),
        });
        this.playbackChunker.flush();
      } catch (err) {
        if (abort.signal.aborted) {
          // barge-in / interrupt / close 中止了 TTS,后续不再走冷却期
          // (中断路径已自行切回 listening,否则残留 cooldownToListening 会覆盖新一轮 speaking)。
          voiceLog("voice", "tts interrupted (barge-in/interrupt/close)");
          interrupted = true;
        } else {
          const msg = errMsg(err);
          voiceLog("voice", "tts error", { err: msg });
          this.errorCb?.(msg);
        }
      } finally {
        this.ttsAbort = null;
      }
      // 仅在未被中断时走冷却期(中断路径 bargeIn/interrupt 已自行切回 listening)。
      // 冷却期内被 barge-in/interrupt 作废同样按中断处理:不驱动补播。
      if (!interrupted) {
        interrupted = !(await this.cooldownToListening());
      }
    } finally {
      // speakInFlight 必须覆盖整个 doSpeak 生命周期(SSE + 冷却窗口):此前
      // 在冷却前就清标志,600ms 窗口内 state 仍 speaking 但 speakInFlight=false,
      // speak() 判据漏掉冷却期直接并发第二个 doSpeak → 第一个冷却到点
      // setState("listening") 把第二个的剩余 TTS 音频全丢(正是
      // 播报队列要防的"极速完成任务截断播报"同款场景)。
      this.speakInFlight = false;
    }
    // 自然收尾的队列驱动点:cooldownToListening 内部的 flushSpeakQueue 因
    // speakInFlight 尚未清而 no-op,清标志后在此驱动。中断路径不驱动
    // (barge-in 保留队列等下轮 ASR 冷却补播;Esc 已清空队列)。
    if (!interrupted) this.flushSpeakQueue();
  }

  // ── 打断 ──────────────────────────────────────────────────

  interrupt(): void {
    // 仅在 speaking/thinking 时有意义;listening/idle 调用(如 Esc 误触)为 no-op,
    // 避免 vad.reset() 清掉正在累积的 pendingAudio。
    if (this.state !== "speaking" && this.state !== "thinking") return;
    voiceLog("voice", "interrupt", { from: this.state });
    // 全停:清空待播队列(Esc 是明确停止,排队中的播报一并丢弃;
    // barge-in 不清队列,打断后按序补播)。
    this.speakQueue = [];
    // 停 TTS。
    this.ttsAbort?.abort();
    this.stopLocalPlayback();
    // abort ASR(如果在跑)。
    this.asrAbort?.abort();
    // 通知装配层取消后台任务(Esc 全停)。
    this.interruptCb?.("stop");
    // 清空前置缓冲(非语音打断,缓冲里是回声/噪音)。
    this.preBargeIn.clear();
    this.resetTurn();
    this.cooldownGen++; // 作废在途冷却(见 cooldownGen 注释)
    this.setState("listening");
  }

  // ── 主循环:音频帧 → VAD ─────────────────────────────────

  private async handleAudioFrame(pcm: Buffer): Promise<void> {
    // thinking 期间不喂 VAD(ASR 在跑,打断意义不大)。
    if (this.state === "thinking" || this.state === "idle") return;

    const event = await this.vad.processFrame(pcm);

    if (this.state === "speaking") {
      // 全双工:speaking 期间继续喂 VAD 检测 barge-in。
      if (event?.type === "speech_start") {
        this.bargeIn();
      } else {
        // 未触发 barge-in:暂存前置语音(滚动窗口)。
        this.preBargeIn.push(pcm);
      }
      return;
    }

    // listening:话轮外帧只进前置窗口;speech_start 回灌窗口并开始累积;
    // speech_end(或话轮超长)提交一轮 ASR。
    if (!this.inSpeech) {
      if (event?.type !== "speech_start") {
        this.preBargeIn.push(pcm);
        return;
      }
      this.inSpeech = true;
      this.drainPreBargeInBuffer();
    }
    this.pushPending(pcm);
    const overLong =
      this.pendingBytes >= this.captureRate * 2 * CascadingBackend.MAX_UTTERANCE_SEC;
    if (event?.type === "speech_end" || overLong) {
      if (overLong) voiceLog("voice", "utterance too long, force submit");
      this.resetTurn();
      this.setState("thinking");
      void this.runAsr();
    }
  }

  private pushPending(pcm: Buffer): void {
    this.pendingAudio.push(pcm);
    this.pendingBytes += pcm.length;
  }

  /** 新话轮边界:VAD 状态与话轮标志一起复位。 */
  private resetTurn(): void {
    this.inSpeech = false;
    try {
      this.vad.reset();
    } catch {
      // 忽略。
    }
  }

  /** 语音 barge-in(speaking 期间用户开口)。与 interrupt 区别:回灌前置缓冲。 */
  private bargeIn(): void {
    voiceLog("voice", "barge-in (speech during playback)");
    this.ttsAbort?.abort();
    this.stopLocalPlayback();
    this.asrAbort?.abort();
    // barge-in 只停播报,不取消后台任务(装配层按 kind 区分)。
    this.interruptCb?.("barge-in");
    this.cooldownGen++; // 作废在途冷却(见 cooldownGen 注释)
    // 回灌前置缓冲:把确认窗口内的前置语音交给 ASR,避免首字被吞。
    this.drainPreBargeInBuffer();
    this.resetTurn();
    // 用户已在说话:直接进入话轮(VAD 刚复位,等它重新确认 speech_start 会丢掉中间帧)。
    this.inSpeech = true;
    this.setState("listening");
  }

  // ── ASR 管线 ──────────────────────────────────────────────

  private async runAsr(): Promise<void> {
    if (this.asrRunning) return;
    this.asrRunning = true;
    const abort = new AbortController();
    this.asrAbort = abort;

    try {
      const pcmAll = Buffer.concat(this.pendingAudio);
      this.pendingAudio = [];
      this.pendingBytes = 0;
      if (pcmAll.length === 0) {
        await this.cooldownToListening();
        return;
      }
      voiceLog("voice", "asr submit", { bytes: pcmAll.length, rate: this.captureRate });
      // ASR 契约 24k:48k 采集(AEC)降采样,24k 采集(sox)直送——此前无条件
      // 降采样,sox 24k 输入被压到一半采样率(倍速音频 → 转写乱码)。
      const pcm = toPcm24(this.captureRate, pcmAll);
      const transcript = await transcribe(pcm, this.config.apiKey, {
        signal: abort.signal,
      });
      if (abort.signal.aborted) {
        voiceLog("voice", "asr aborted (interrupt/barge-in)");
        return;
      }
      if (transcript.trim()) {
        voiceLog("voice", "asr transcript", {
          text: transcript.slice(0, 200),
        });
        this.userTextCb?.(transcript);
        // 转写交出即回 listening(带冷却期)——语音管线不再为理解层/
        // Agent 任务驻留 thinking,后台任务期间 VAD 全程有帧可吃。
        // thinking 语义收窄为"ASR 在途"。此处 cooldownToListening 结尾还会
        // flushSpeakQueue(任务完成播报若在本轮 ASR 期间入队,此刻补播)。
        await this.cooldownToListening();
      } else {
        // 空转写(噪音/静音),直接回 listening。
        voiceLog("voice", "asr empty transcript (noise/silence)");
        await this.cooldownToListening();
      }
    } catch (err) {
      if (abort.signal.aborted) {
        voiceLog("voice", "asr aborted (interrupt/barge-in)");
        // 被 interrupt/bargeIn 中止:它们已 setState("listening") + vad.reset(),
        // 这里不再 cooldown —— 否则 600ms 后的 setState("listening") 会覆盖
        // 期间用户新一轮 speech_end 启动的 thinking(状态机回退、新轮 ASR 丢失)。
        // 与 speak() 的 interrupted 路径一致(中断不走 cooldown)。
      } else {
        const msg = errMsg(err);
        voiceLog("voice", "asr error", { err: msg });
        this.errorCb?.(msg);
        await this.cooldownToListening();
      }
    } finally {
      this.asrAbort = null;
      this.asrRunning = false;
    }
  }

  // ── 播放缓冲合并(避免高频 WS 小包) ──────────────────────

  private pushPlaybackChunk(pcm: Buffer): void {
    if (this.state !== "speaking") return; // 打断后丢弃残留
    this.playbackChunker.push(pcm);
  }

  // ── 前置缓冲(滚动窗口) ─────────────────────────────────

  private drainPreBargeInBuffer(): void {
    for (const frame of this.preBargeIn.drain()) this.pushPending(frame);
  }

  // ── 状态管理 ──────────────────────────────────────────────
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
    this._state = s;
    voiceLog("voice", `state → ${s}`);
    this.stateCb?.(s);
  }

  /** 冷却后回 listening;返回 false = 冷却期内被 barge-in/interrupt 作废或已关闭。 */
  private async cooldownToListening(): Promise<boolean> {
    const gen = this.cooldownGen;
    await new Promise((resolve) => {
      // unref:冷却定时器不阻止进程退出(cleanup 后 beforeExit 路径不多挂 600ms)。
      const timer = setTimeout(resolve, this.cooldownMs);
      timer.unref?.();
    });
    if (!this.running || gen !== this.cooldownGen) return false;
    this.resetTurn();
    this.preBargeIn.clear();
    // 冷却点不可能有合法的未提交话轮(thinking 不喂 VAD、speaking 只进前置窗口),
    // 残留即被打断话轮的孤儿音频:丢弃,不让它拼到下一轮开头。
    this.pendingAudio = [];
    this.pendingBytes = 0;
    this.setState("listening");
    // 安静过渡点:补播排队中的播报(见 speakQueue 注释)。
    this.flushSpeakQueue();
    return true;
  }

  /** 队列非空且当前无播报时取下一条播放(doSpeak 自然收尾也经 cooldown 到此)。 */
  private flushSpeakQueue(): void {
    if (this.speakQueue.length === 0 || this.speakInFlight) return;
    if (!this.running) return;
    const next = this.speakQueue.shift()!;
    void this.doSpeak(next);
  }
}
