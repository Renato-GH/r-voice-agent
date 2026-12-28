/**
 * PCM16 重采样工具 — 24kHz ↔ 48kHz 转换(线性插值)。
 *
 * Chrome AEC 用 48kHz(匹配 CoreAudio 原生,避免 Chrome 内部实时重采样劣化);
 * Stepfun ASR/TTS 用 24kHz(API 限制)。
 *
 * 之前用零阶保持(ZOH,每样本硬重复)→ 引入 12kHz 高频镜像 → 杂音。
 * 现改用线性插值(相邻样本间线性过渡),高频镜像显著降低。
 */

import { Buffer } from "node:buffer";
import { AEC_SAMPLE_RATE } from "../config.js";
import { T } from "../i18n/index.js";

/**
 * 升采样 24kHz → 48kHz(2x):线性插值。
 * 偶数位置取原样本,奇数位置取相邻两样本的中点。
 *
 * ⚠️ 输入长度必须为偶数(PCM16 每样本 2 字节)。
 * 奇数长度会让 `Int16Array` 视图截断 1 字节,该字节会"泄漏"到调用方
 * 下一次拼接的字节流里,翻转后续数据的 Int16 对齐 → 高低字节互换 →
 * 伪随机满幅振荡(听感为刺耳爆破音)。调用方必须保证传入偶数长度。
 */
export function upsample24to48(pcm: Buffer): Buffer {
  if (pcm.length & 1) {
    throw new Error(
      T.voice.oddLength(pcm.length),
    );
  }
  const input = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >>> 1);
  const output = new Int16Array(input.length * 2);
  for (let i = 0; i < input.length; i++) {
    const cur = input[i]!;
    const next = input[i + 1] ?? cur;
    output[i * 2] = cur;
    output[i * 2 + 1] = (cur + (next as number)) >> 1;
  }
  return Buffer.from(output.buffer, output.byteOffset, output.byteLength);
}

/**
 * 降采样 48kHz → 24kHz(0.5x):每隔一个样本取一个(抽取)。
 */
export function downsample48to24(pcm: Buffer): Buffer {
  const input = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >>> 1);
  const output = new Int16Array(Math.floor(input.length / 2));
  for (let i = 0; i < output.length; i++) {
    output[i] = input[i * 2]!;
  }
  return Buffer.from(output.buffer, output.byteOffset, output.byteLength);
}

/** 采集帧 → 模型侧 24k:AEC 48k 采集降采样,sox 24k 采集原样返回(采集率由 captureRateFor 判定)。 */
export function toPcm24(captureRate: number, pcm: Buffer): Buffer {
  return captureRate === AEC_SAMPLE_RATE ? downsample48to24(pcm) : pcm;
}
