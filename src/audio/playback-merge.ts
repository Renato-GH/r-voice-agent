/**
 * 语音后端共用音频缓冲。
 *
 * 此前 CascadingBackend 与 RealtimeBackend 各持一份逐字同构的实现——
 * 奇字节对齐正是 resample.ts 注释警告的「高低字节互换 → 满幅振荡」故障点,
 * 两份副本修一漏一,两个后端表现不一致且难排查。
 *
 * PlaybackChunker 处理 24kHz PCM16(mono,播放路径);RollingBuffer 本身
 * 与采样率无关,窗口字节预算由调用方按各自信号率折算(cascading 前置缓冲
 * 按采音率 AEC 48k / sox 24k,realtime 预滚按 24k)。
 */

/**
 * 播放块合并器:高频小包攒到阈值再交给 sink。
 *
 * 奇数字节长度退回 1 字节留到下一批,保证 sink 收到的 merged 是偶数长度
 * (16-bit 采样整对齐)——升采样/写入若拿到奇数缓冲会高低字节互换出满幅
 * 振荡杂音。sink 内部自行做 24k→48k 升采样与播放写入(两个后端的 sink 各异:
 * Realtime 侧另有 playedBytes 统计),本类只管合并与对齐。
 */
export class PlaybackChunker {
  private parts: Buffer[] = [];

  constructor(
    /** 触发 flush 的累计字节阈值。 */
    private readonly chunkBytes: number,
    /** 对齐后的 24k merged 输出(本类不 catch:sink 抛错即调用方 write 失败,由 sink 自行处理)。 */
    private readonly sink: (merged24k: Buffer) => void,
  ) {}

  /** 攒块;累计超阈值自动 flush。 */
  push(pcm24: Buffer): void {
    this.parts.push(pcm24);
    const total = this.parts.reduce((s, b) => s + b.length, 0);
    if (total >= this.chunkBytes) this.flush();
  }

  /** 合并并交付 sink;空批次 no-op。 */
  flush(): void {
    if (this.parts.length === 0) return;
    let merged = Buffer.concat(this.parts);
    this.parts = [];
    // 奇数长度退回 1 字节,保证 16-bit 采样整对齐。
    if (merged.length & 1) {
      this.parts.push(merged.subarray(merged.length - 1));
      merged = merged.subarray(0, merged.length - 1);
    }
    if (merged.length === 0) return;
    this.sink(merged);
  }

  /** 全部丢弃(含奇字节尾巴;barge-in/打断时调,残留不再播)。 */
  clear(): void {
    this.parts = [];
  }
}

/**
 * 滚动窗口字节缓冲:push 超过 maxBytes 就从最旧端淘汰。
 * Cascading 的 barge-in 前置缓冲(~400ms)与 Realtime 的预滚缓冲(1.5s)
 * 同一算法,窗口大小是唯一差异。
 */
export class RollingBuffer {
  private parts: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  push(pcm: Buffer): void {
    this.parts.push(pcm);
    this.bytes += pcm.length;
    while (this.bytes > this.maxBytes && this.parts.length > 0) {
      const dropped = this.parts.shift()!;
      this.bytes -= dropped.length;
    }
  }

  /** 取出全部内容并清空。 */
  drain(): Buffer[] {
    const out = this.parts;
    this.parts = [];
    this.bytes = 0;
    return out;
  }

  /** 直接丢弃全部内容。 */
  clear(): void {
    this.parts = [];
    this.bytes = 0;
  }
}
