/**
 * 音频驱动接口 — 与底层 IO 的契约。
 *
 * 复用自 Step-Realtime-CLI packages/realtime/src/types/audio.ts,零改动。
 * 设计要点:capture 是 pull-based AsyncIterable(由消费者按需拉取),
 * playback 是 push-based(write/flush/stop,由生产者推入)。
 * 这种分离让会话层对具体音频后端(sox / arecord / 浏览器)完全无感。
 */

/** 录音句柄:stream 是 PCM16LE mono 的异步可迭代流;采集率依驱动而定(AEC 48k / sox 24k,装配层 captureRateFor 判定)。 */
export interface AudioCaptureHandle {
  readonly stream: AsyncIterable<Buffer>;
  stop(): void;
}

/** 播放句柄:推入 PCM16LE mono 数据(三后端写入前统一 upsample24to48,即 48kHz)。 */
export interface AudioPlaybackHandle {
  write(pcm: Buffer): void;
  flush(): void;
  stop(): void;
}

/** 设备探测结果。 */
export interface AudioProbeResult {
  captureAvailable: boolean;
  playbackAvailable: boolean;
  captureDevice?: string;
  playbackDevice?: string;
}

/** 音频驱动:负责起停录音/播放子进程。 */
export interface AudioDriver {
  startCapture(): AudioCaptureHandle;
  startPlayback(): AudioPlaybackHandle;
  probe(): Promise<AudioProbeResult>;
  dispose(): Promise<void>;
}
