/**
 * realtime / live 共用的采音上行管道:采音主循环 + 发送门控
 * (energy VAD 闸门 / 1.5s 预滚 / 3s 拖尾 / 播报期强制开闸)+ 上行批量。
 *
 * 独立文件、独立提交:音频路径出回归时能单独定位(采样率类错位只在实听时暴露)。
 *
 * 不在这里的:播放(PlaybackChunker + playback handle 仍归后端——Live 下行有
 * 能量检测与 Esc 抑制,realtime 按 responseId 丢弃已取消音频,两边播放语义
 * 不同);播报状态(isForcing 由后端回答,状态字段归后端所有)。
 */

import { Buffer } from "node:buffer";
import { voiceLog } from "../logging/voice-log.js";
import type { AudioDriver, AudioCaptureHandle } from "../types/audio.js";
import { EnergyVadAdapter } from "../vad/energy-adapter.js";
import { toPcm24 } from "../audio/resample.js";
import { RollingBuffer } from "../audio/playback-merge.js";
import type { WsBackendTag } from "./ws-session-core.js";
import { AEC_SAMPLE_RATE } from "../config.js";
import { T } from "../i18n/index.js";

/** 预滚缓冲上限:1.5s @24k PCM16(句首不丢,preBargeInBuffer 模式重生)。 */
export const PREROLL_MAX_BYTES = 24000 * 2 * 1.5;
/**
 * 人声结束/播放结束后的拖尾:继续发送 3s 静音。realtime 下给服务器 VAD 足够
 * 断句信号;Live 时长计费下拖尾不再省线,保留为「给服务器侧
 * 断句/委派时机判断一个静音信号」;缩短与否列入实测观察项(候选 1s)。
 */
export const GATE_TAIL_MS = 3000;
/** 上行音频批量:~100ms @24k(降低 WS 帧频率;Live 静音 keep-alive 帧同尺寸)。 */
export const SEND_BATCH_BYTES = 4800;
/** stop() 等采音主循环退出的兜底超时。 */
export const CLOSE_DRAIN_MS = 200;

export interface AudioUplinkHooks {
  tag: WsBackendTag;
  /** 拖尾时长(后端 timings.gateTailMs;组件测试缩短)。 */
  gateTailMs: number;
  /**
   * 播报中:强制开闸(服务器/模型侧打断检测依赖连续上行音频),且拖尾不在
   * 播报期关闸。状态归后端,这里只问。
   */
  isForcing(): boolean;
  /**
   * 播报中检测到人声。Live = 本地 barge-in(清本地播放 + 回聆听);
   * realtime 不传——它的 barge-in 由服务端 speech_started 触发。
   * 在开闸与本帧发送判定之前调用:钩子里改状态会影响本帧是否算强制开闸。
   */
  onSpeechStartWhileForcing?(): void;
  /** 采音流自身死亡(调用时 active 已为 false):后端拆管道 + 上报 + 复位状态。 */
  onCaptureDead(reason: string): void;
  /** 能否上行:realtime = socket 已 open(握手窗口照发);Live 握手窗口(session.started 未到)不发。 */
  canSend(): boolean;
  /** 发一批上行音频(base64;事件名两后端不同)。 */
  sendAudio(base64: string): void;
}

export class AudioUplinkPipeline {
  private gate: EnergyVadAdapter | null = null;
  private captureHandle: AudioCaptureHandle | null = null;
  private captureLoopPromise: Promise<void> | null = null;
  private captureRate = AEC_SAMPLE_RATE;
  /** 预滚缓冲(句首不丢;上限见 PREROLL_MAX_BYTES)。 */
  private readonly preroll = new RollingBuffer(PREROLL_MAX_BYTES);
  private gateOpen = false;
  private gateTailTimer: NodeJS.Timeout | null = null;
  private sendBatch: Buffer[] = [];
  private sendBatchBytes = 0;
  /** 累计上行字节(状态切换日志输出,打断诊断:播报期 sent 是否增长)。 */
  private totalSentBytes = 0;

  constructor(private readonly hooks: AudioUplinkHooks) {}

  /** 麦克风管道在线(后端据此判语音/文本模态)。 */
  get active(): boolean {
    return this.captureHandle !== null;
  }

  get sentBytes(): number {
    return this.totalSentBytes;
  }

  /** 起采音(已在线则忽略)。播放由后端在同一同步段里起,早于首帧处理。 */
  start(audio: AudioDriver, captureRate: number): void {
    if (this.captureHandle) return;
    this.captureRate = captureRate;
    this.gate = new EnergyVadAdapter({ sampleRate: captureRate });
    this.captureHandle = audio.startCapture();
    this.captureLoopPromise = this.runCaptureLoop(this.captureHandle);
  }

  /**
   * 停采音。返回 drain promise(close 的 dispose 路径应 await 它,防止采音
   * 循环尚在迭代时音频资源被并发释放)。
   */
  stop(): Promise<void> {
    if (this.gateTailTimer) clearTimeout(this.gateTailTimer);
    this.gateTailTimer = null;
    this.gate = null;
    this.preroll.clear();
    this.sendBatch = [];
    this.sendBatchBytes = 0;
    this.gateOpen = false;
    this.captureHandle?.stop();
    this.captureHandle = null;
    const loop = this.captureLoopPromise;
    this.captureLoopPromise = null;
    return Promise.race([
      loop?.catch(() => {}) ?? Promise.resolve(),
      new Promise((r) => setTimeout(r, CLOSE_DRAIN_MS)),
    ]).then(() => undefined);
  }

  /**
   * 人声/播放结束后继续发送一个拖尾再关闸(服务器 VAD 需要足够静音才断句)。
   * 播报中不关:realtime 由 response.done 补挂,Live 由下行静默计时补挂。
   */
  scheduleTail(): void {
    if (!this.gateOpen || this.hooks.isForcing()) return;
    if (this.gateTailTimer) clearTimeout(this.gateTailTimer);
    this.gateTailTimer = setTimeout(() => {
      this.gateTailTimer = null;
      this.gateOpen = false;
      this.flushSendBatch();
    }, this.hooks.gateTailMs);
    this.gateTailTimer.unref?.();
  }

  /**
   * 采音主循环。两类死亡都收敛到这里处理:
   *   - 流 reject(sox/AEC 驱动报错):不接住就是 unhandledRejection,
   *     Node 15+ 默认直接杀整个 RVA 进程;
   *   - 流"未被我们停止却正常结束"(sox 进程被杀后 stdout 静默 EOF、
   *     AEC 浏览器 ws 断开):此前同样无人处理,语音无声死亡而 UI 仍显示聆听。
   * 处理方式:摘牌后交给后端(拆管道 + errorCb 上报,WS 会话保留、回复降级
   * 文本模态,/voice off→on 重建音频)。绝不静默、绝不崩进程。
   */
  private async runCaptureLoop(capture: AudioCaptureHandle): Promise<void> {
    let streamError: unknown = null;
    try {
      try {
        for await (const pcm of capture.stream) {
          // 用"自己是否仍是当前 handle"判退出(而非 handle 是否为 null):
          // 快速 /voice off→on 会先置 null 再设新 handle,按 null 判断的旧循环
          // 会被新值盖住而不退出,继续消费旧流缓冲 → 陈旧帧混入新管道。
          if (this.captureHandle !== capture) break;
          await this.handleCaptureFrame(pcm);
        }
      } catch (err) {
        streamError = err;
      }
    } finally {
      if (this.captureHandle !== capture) {
        // 上层已换/停管道(快速 /voice off→on、close):旧循环安静退场。
        capture.stop();
        return;
      }
      // 仍是当前 handle 却退出循环 = 音源自身死亡。
      const reason =
        streamError !== null
          ? T.voice.captureError(streamError instanceof Error ? streamError.message : String(streamError))
          : T.voice.captureEnded;
      voiceLog(this.hooks.tag, "capture loop dead", { reason });
      this.captureHandle = null; // 先摘牌:后端 stop 据此跳过二次 stop,响应状态机据此切文本模态
      this.hooks.onCaptureDead(reason);
    }
  }

  /**
   * 发送门控:静音只进预滚缓冲;人声开闸先 flush 预滚(句首完整);
   * 播放期间强制开闸。
   */
  private async handleCaptureFrame(pcm: Buffer): Promise<void> {
    if (!this.gate) return;
    // 帧字节数防御:奇数截断保对齐(resample 的 Int16 视图要求)。两个驱动都已
    // 保证整采样(AEC 是 Int16Array 帧,sox 驱动拼接余字节),这里只是兜底。
    let frame = pcm;
    if (frame.length & 1) frame = frame.subarray(0, frame.length - 1);
    if (frame.length === 0) return;

    const event = await this.gate.processFrame(frame);
    if (event?.type === "speech_start") {
      if (this.hooks.isForcing()) this.hooks.onSpeechStartWhileForcing?.();
      this.openGate();
    } else if (event?.type === "speech_end") {
      this.scheduleTail();
    }

    if (this.gateOpen || this.hooks.isForcing()) {
      this.queueOutgoingAudio(toPcm24(this.captureRate, frame));
    } else {
      this.preroll.push(toPcm24(this.captureRate, frame));
    }
  }

  private openGate(): void {
    if (this.gateTailTimer) clearTimeout(this.gateTailTimer);
    this.gateTailTimer = null;
    if (this.gateOpen) return;
    this.gateOpen = true;
    // 句首不丢:先 flush 预滚(服务器看到完整句首),再进实时流。
    for (const buf of this.preroll.drain()) this.queueOutgoingAudio(buf);
  }

  private queueOutgoingAudio(pcm24: Buffer): void {
    this.sendBatch.push(pcm24);
    this.sendBatchBytes += pcm24.length;
    if (this.sendBatchBytes >= SEND_BATCH_BYTES) this.flushSendBatch();
  }

  private flushSendBatch(): void {
    if (this.sendBatch.length === 0) return;
    if (!this.hooks.canSend()) {
      this.sendBatch = [];
      this.sendBatchBytes = 0;
      return;
    }
    const merged = Buffer.concat(this.sendBatch);
    this.sendBatch = [];
    this.sendBatchBytes = 0;
    this.totalSentBytes += merged.length;
    this.hooks.sendAudio(merged.toString("base64"));
  }
}
