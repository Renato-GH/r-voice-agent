/**
 * VAD (Voice Activity Detection) 接口与类型。
 *
 * 复用自 Step-Realtime-CLI packages/realtime/src/vad/types.ts,删去了
 * 插件工厂面(VadFactory/selfDebounced)——RVA 的 VAD 由装配层直接构造,
 * 无插件加载点。内置 EnergyVadAdapter(见 energy-adapter.ts)与
 * SileroVadAdapter(见 silero-adapter.ts)。
 */

/**
 * 客户端语音活动检测适配器。
 *
 * 在双工模式下驱动话轮边界:用户开始说话时发 speech_start,
 * 停止时发 speech_end。会话层用这些事件决定何时开始/提交用户音频。
 *
 * 适配器职责:
 *   - 把任意大小的输入重新分帧为算法所需大小(Silero 需 16kHz 1536 样本定长帧,energy 检测器接受任意 chunk)
 *   - 如算法需要不同采样率,自行重采样
 *   - 维护自己的状态机,SDK 不窥探内部
 *
 * 输入音频为采集率的 PCM16 little-endian mono(sox 路径 24kHz / AEC 路径
 * 48kHz,装配层直接转发采集帧)。适配器不得假设固定 chunk 大小。
 */
export interface VadAdapter {
  /**
   * 喂入一段采集率的 PCM16 mono 音频。
   *
   * 如果这段音频触发了边界转换,返回一个 VadEvent;无状态变化返回 null。
   * 单 buffer 内发生多次转换时返回最新事件,较早转换视为瞬时翻转被合并
   * (重新分帧后单帧多转换罕见;silero 实现即此语义)。
   *
   * 实现应足够轻量,能同步处理每个音频帧;Promise 返回类型是为 ML 适配器(Silero ONNX 推理)预留。
   */
  processFrame(pcm: Buffer): Promise<VadEvent | null>;

  /** 重置内部状态(新话轮边界,如用户中途切 PTT)。幂等。 */
  reset(): void;

  /** 释放资源(会话关闭或换 VAD)。ONNX 适配器释放推理会话;energy 适配器空操作。幂等。 */
  dispose(): Promise<void>;
}

/**
 * VAD 适配器发出的边界事件。
 *
 * speech_start — 持续能量/概率超阈值达到预滚时长。用于开始用户音频话轮(及检测 barge-in)。
 * speech_end   — 持续静音低于阈值达到静音时长。用于提交用户音频缓冲并请求后端响应。
 */
export type VadEvent = { type: "speech_start" } | { type: "speech_end" };
