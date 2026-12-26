/**
 * Silero VAD 适配器 — 包装 avr-vad 的 RealTimeVAD,实现 VadAdapter 契约。
 *
 * 复用自 Step-Realtime-CLI extensions/realtime-vad-silero/src/silero-adapter.ts。
 * 改动:import @step-cli/realtime → 本地 types/vad;logger → console shim。
 *
 * avr-vad 的 API:
 *   - RealTimeVAD.new(options) — 异步工厂(ONNX 模型加载)
 *   - processAudio(Float32Array) — 接受任意采样率(avr-vad 内部重采样到 16kHz)
 *   - 语音事件通过回调:onSpeechStart, onSpeechEnd, onVADMisfire
 *
 * 重采样:不用自己做 — avr-vad 内部处理 24k→16k。我们只做 PCM16 LE → Float32。
 *
 * 相比 energy VAD:Silero 是神经网络模型,靠语音特征而非能量判定,
 * 能真正区分人声和空调/风扇等稳态噪音。适合嘈杂环境。
 */

import type { VadAdapter, VadEvent } from "./types.js";
import { voiceLog } from "../logging/voice-log.js";
import { AEC_SAMPLE_RATE } from "../config.js";

// logger shim:用 console 替代原 pino logger。
// RVA_VAD_DEBUG=1 时显示诊断日志(started 参数、speech_start/end、逐帧);
// 默认全静默 — TUI 是全屏渲染,任何 stderr 输出都会混进对话画面
// (实测语音会话期间 [VAD-DIAG] 行逐轮刷屏,现改为默认关)。
// warn(真实错误)保留:低频且排障必需。
// 全部写 stderr — TUI 运行时 stdout 是 Pi TUI 的渲染通道,任何 console.log
// 写入都会破坏同步输出(CSI 2026)画面。
//
// 双通道:info/warn(生命周期 + 语音边界事件,低频)始终镜像到
// voice.log 落盘;逐帧 diag(每 25 帧电平/概率)仅 debug 时落盘。
// 文件通道只写文件不回终端,见 logging/voice-log.ts。
const debug = process.env.RVA_VAD_DEBUG === "1";
const log = {
  info: (objOrMsg: unknown, msg?: string) => {
    if (debug) {
      if (msg === undefined) console.error(`[silero] ${String(objOrMsg)}`);
      else console.error(`[silero] ${msg}`, objOrMsg);
    }
    if (msg === undefined) voiceLog("vad", String(objOrMsg));
    else voiceLog("vad", msg, objOrMsg);
  },
  warn: (objOrMsg: unknown, msg?: string) => {
    if (msg === undefined) console.error(`[silero] ${String(objOrMsg)}`);
    else console.error(`[silero] ${msg}`, objOrMsg);
    if (msg === undefined) voiceLog("vad", String(objOrMsg));
    else voiceLog("vad", msg, objOrMsg);
  },
};
/** 诊断日志(逐帧),默认关闭。RVA_VAD_DEBUG=1 开启(终端 + voice.log)。 */
const diag = (obj: unknown, msg: string) => {
  if (!debug) return;
  log.info(obj, msg);
};

export interface SileroOptions {
  /** 模型版本。默认 v5(更新更准)。 */
  model?: "v5" | "legacy";
  /** 判定语音的概率上限阈值(0-1)。默认 0.6(非 Silero 的 0.5)。
   *  0.5 太松会让低能量噪音/回声残留被判为语音。0.6 要求更确信。 */
  positiveSpeechThreshold?: number;
  /** 判定静音的概率下限阈值(0-1)。默认 0.4。 */
  negativeSpeechThreshold?: number;
  /** 多少帧静音后发 speech_end。默认 48(≈1.5s),适配语速慢/停顿长的说话风格。
   *  V5 模型 frameSamples=512 @16kHz = 32ms/帧,48 帧 ≈ 1536ms。
   *  演进:16(实际仅 0.5s,曾误算 ~1.5s)→ 32(≈1.0s)→ 48(2026-08-30 实测
   *  说话慢间隔久仍被切句后上调;再切句可继续调高或设
   *  RVA_VAD_REDEMPTION_FRAMES 覆盖)。 */
  redemptionFrames?: number;
  /** 多少帧持续语音后发 speech_start。默认 8(8×32ms≈256ms),过滤短噪音脉冲(3 帧易被短噪音误触发)。 */
  minSpeechFrames?: number;
  /** 语音前缓冲帧数。默认 1。 */
  preSpeechPadFrames?: number;
  /**
   * 输入 PCM 采样率(Hz),声明给 avr-vad(其内部再重采样到 16k 进模型)。
   * 默认 48000(AEC 链路);sox 24k 采集必须显式传 24000——声明 48k 而实际
   * 24k 会让模型看到半速音频(等效 8k 内容),判定劣化。
   */
  sampleRate?: number;
}

interface AvrVadInstance {
  start(): void;
  pause(): void;
  processAudio(audioData: Float32Array): Promise<void>;
  flush(): Promise<void>;
  reset(): void;
  destroy(): Promise<void>;
}

interface AvrVadModule {
  RealTimeVAD: {
    new: (options?: Record<string, unknown>) => Promise<AvrVadInstance>;
  };
}

export class SileroVadAdapter implements VadAdapter {
  private disposed = false;
  /** 单次 processFrame 调用期间累积的事件队列。 */
  private pendingEvents: VadEvent[] = [];
  private _inDiag = 0;

  private constructor(private readonly vad: AvrVadInstance) {}

  static async create(options: SileroOptions = {}): Promise<SileroVadAdapter> {
    // avr-vad 是可选依赖(拉 onnxruntime-node ~50MB 原生二进制)。
    // 用 string-typed specifier 避免未安装时 tsc 报 TS2307。
    const moduleName: string = "avr-vad";
    const mod = (await import(moduleName)) as unknown as AvrVadModule;

    let adapter: SileroVadAdapter | null = null;

    // 默认值的取舍见 SileroOptions 各字段注释。
    const posThreshold = options.positiveSpeechThreshold ?? 0.6;
    const negThreshold = options.negativeSpeechThreshold ?? 0.4;
    const redemptionFrames = options.redemptionFrames ?? 48;
    const minSpeechFrames = options.minSpeechFrames ?? 8;

    let segMaxProb = 0;
    let diagCount = 0;
    // 声明采样率 = 实际采音率(avr-vad 据此重采样到 16k 进模型);默认 48k
    // 保 AEC 行为,sox 24k 由装配层显式传入。
    const inputRate = options.sampleRate ?? AEC_SAMPLE_RATE;
    log.info(
      {
        posThreshold,
        negThreshold,
        redemptionFrames,
        minSpeechFrames,
        inputRate,
        model: options.model ?? "v5",
      },
      "silero VAD started",
    );

    const vadOpts: Record<string, unknown> = {
      model: options.model ?? "v5",
      sampleRate: inputRate,
      positiveSpeechThreshold: posThreshold,
      negativeSpeechThreshold: negThreshold,
      redemptionFrames,
      minSpeechFrames,
      preSpeechPadFrames: options.preSpeechPadFrames ?? 1,
      onFrameProcessed: (probabilities: { isSpeech: number }) => {
        const p = probabilities.isSpeech;
        if (p > segMaxProb) segMaxProb = p;
        if (++diagCount % 25 === 0) {
          diag(
            { isSpeech: Number(p.toFixed(3)), posThreshold },
            "[VAD-DIAG] silero frame",
          );
        }
      },
      onSpeechRealStart: () => {},
      onVADMisfire: () => {
        // avr-vad 发了 onSpeechStart 但片段太短不是真语音,现在撤回。
        // 我们已经报了 speech_start,必须配对发 speech_end,否则话轮永远开着。
        // info 级(非 diag):罕见且是"话轮永不提交"类问题的第一线索,始终落盘。
        log.info(
          { segMaxProb: Number(segMaxProb.toFixed(3)) },
          "[VAD-DIAG] misfire → speech_end (close stray turn)",
        );
        segMaxProb = 0;
        if (adapter && !adapter.disposed) {
          adapter.pendingEvents.push({ type: "speech_end" });
        }
      },
      onSpeechStart: () => {
        log.info("[VAD-DIAG] speech_start");
        segMaxProb = 0;
        if (adapter && !adapter.disposed) {
          adapter.pendingEvents.push({ type: "speech_start" });
        }
      },
      onSpeechEnd: (_audio: Float32Array) => {
        log.info(
          { segMaxProb: Number(segMaxProb.toFixed(3)) },
          "[VAD-DIAG] speech_end",
        );
        if (adapter && !adapter.disposed) {
          adapter.pendingEvents.push({ type: "speech_end" });
        }
      },
    };

    const instance = await mod.RealTimeVAD.new(vadOpts);
    instance.start();

    adapter = new SileroVadAdapter(instance);
    return adapter;
  }

  async processFrame(pcm: Buffer): Promise<VadEvent | null> {
    if (this.disposed || pcm.length === 0) return null;

    // PCM16 LE → Float32 in [-1, 1]。avr-vad 按声明的 inputRate 重采样到 16k。
    const samples = new Int16Array(
      pcm.buffer,
      pcm.byteOffset,
      pcm.length >>> 1,
    );
    const float = new Float32Array(samples.length);
    let maxAbs = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i]! / 32768;
      float[i] = v;
      const a = v < 0 ? -v : v;
      if (a > maxAbs) maxAbs = a;
    }
    if (++this._inDiag % 25 === 0) {
      diag(
        { maxAbs: Number(maxAbs.toFixed(4)), samples: samples.length },
        "[VAD-DIAG] silero input level",
      );
    }

    try {
      await this.vad.processAudio(float);
    } catch (err) {
      log.warn({ err: String(err) }, "processAudio threw");
      return null;
    }

    // 排空队列。单次调用多个事件时(罕见),返回最新的(最新状态转换)。
    if (this.pendingEvents.length === 0) return null;
    const last = this.pendingEvents[this.pendingEvents.length - 1]!;
    this.pendingEvents = [];
    return last;
  }

  reset(): void {
    this.pendingEvents = [];
    try {
      this.vad.reset();
    } catch (err) {
      log.warn({ err: String(err) }, "reset threw");
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingEvents = [];
    try {
      await this.vad.destroy();
    } catch (err) {
      log.warn({ err: String(err) }, "destroy threw");
    }
  }
}
