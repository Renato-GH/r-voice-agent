/**
 * 内置 energy VAD(基于 RMS 能量的语音活动检测)。
 *
 * 复用自 Step-Realtime-CLI packages/realtime/src/vad/energy-adapter.ts,算法/阈值/时序参数原样保留。
 * 这是经过线上验证的「安静房间、单人说话」场景方案。
 *
 * 算法:带滞后的 4 状态 FSM,基于 RMS 能量。
 *   silent   → 能量超 thresholdUp 持续 startMs    → speaking(发 speech_start)
 *   speaking → 能量低于 thresholdDown 持续 silenceMs → silent(发 speech_end)
 * 滞后(分离的 up/down 阈值)防止边缘抖动。
 *
 * 质量边界:
 *   - 「是否有持续声音」检测器,不是音素/语音检测器
 *   - 安静房间、单人说话效果好
 *   - 背景噪音/键盘/风扇会急剧劣化 → 换 PTT 或装 Silero 插件
 */

import type { VadAdapter, VadEvent } from "./types.js";
import { AEC_SAMPLE_RATE } from "../config.js";

export interface EnergyVadOptions {
  /** 开始判定语音起点的 RMS 阈值 (0..1)。默认 0.025。 */
  thresholdUp?: number;
  /** 一旦在说话,判定「静音」的 RMS 阈值 (0..1)。默认 0.012。 */
  thresholdDown?: number;
  /** 持续超 thresholdUp 多少毫秒后发 speech_start。默认 120。 */
  startMs?: number;
  /** 持续低于 thresholdDown 多少毫秒后发 speech_end。默认 600。 */
  silenceMs?: number;
  /** 输入采样率 (Hz)。默认 48000(AEC 链路规范率);装配层应显式传实际采音率
   *  (sox=24000)——startMs/silenceMs 的壁钟计时按此折算,错配会以倍速/半速
   *  偏差跑。 */
  sampleRate?: number;
}

type State = "silent" | "rising" | "speaking" | "falling";

export class EnergyVadAdapter implements VadAdapter {
  private readonly thresholdUp: number;
  private readonly thresholdDown: number;
  private readonly startMs: number;
  private readonly silenceMs: number;
  private readonly sampleRate: number;

  private state: State = "silent";
  /** 用样本数推算的壁钟时间 — 比 performance.now() 更抗 GC 停顿/事件循环抖动。 */
  private sampleClockMs = 0;
  /** 进入当前状态时的样本钟时间。 */
  private stateSinceMs = 0;

  constructor(opts: EnergyVadOptions = {}) {
    this.thresholdUp = opts.thresholdUp ?? 0.025;
    this.thresholdDown = opts.thresholdDown ?? 0.012;
    this.startMs = opts.startMs ?? 120;
    this.silenceMs = opts.silenceMs ?? 600;
    this.sampleRate = opts.sampleRate ?? AEC_SAMPLE_RATE;
  }

  async processFrame(pcm: Buffer): Promise<VadEvent | null> {
    if (pcm.length === 0) return null;

    // PCM16LE → Int16 视图,零拷贝。Buffer.byteOffset 必须 2 字节对齐;
    // Node 总是把 Buffer slab 分配在字边界,故成立。
    const int16 = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >>> 1);

    const rms = computeRms(int16);
    const chunkMs = (int16.length / this.sampleRate) * 1000;
    this.sampleClockMs += chunkMs;

    switch (this.state) {
      case "silent":
        if (rms >= this.thresholdUp) {
          this.state = "rising";
          this.stateSinceMs = this.sampleClockMs;
        }
        return null;

      case "rising":
        if (rms < this.thresholdDown) {
          // 持续前又跌回阈值下 — 抖动,退回 silent。
          this.state = "silent";
          return null;
        }
        if (this.sampleClockMs - this.stateSinceMs >= this.startMs) {
          this.state = "speaking";
          this.stateSinceMs = this.sampleClockMs;
          return { type: "speech_start" };
        }
        return null;

      case "speaking":
        if (rms <= this.thresholdDown) {
          this.state = "falling";
          this.stateSinceMs = this.sampleClockMs;
        }
        return null;

      case "falling":
        if (rms > this.thresholdUp) {
          // 恢复了 — 仍在说话。
          this.state = "speaking";
          return null;
        }
        if (this.sampleClockMs - this.stateSinceMs >= this.silenceMs) {
          this.state = "silent";
          return { type: "speech_end" };
        }
        return null;
    }
  }

  reset(): void {
    // 若重置时正在说话,调用者(会话层)已接管话轮管理 — 退回 silent,
    // 不发合成 speech_end(否则会重复触发 commitUserAudio)。
    this.state = "silent";
    this.sampleClockMs = 0;
    this.stateSinceMs = 0;
  }

  async dispose(): Promise<void> {
    // 无资源持有。
  }
}

/**
 * Int16 样本的 RMS,归一化到 [0, 1]。
 * 热路径 — 保持紧凑;每个音频 chunk 调用一次(约 10-50Hz)。
 */
function computeRms(samples: Int16Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

