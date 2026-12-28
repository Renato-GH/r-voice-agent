/**
 * Stepfun TTS — 整段 HTTP + SSE 流式输出(stepaudio-2.5-tts)。
 *
 * 方案:
 *   整段请求质量好,但用 stream_format:"sse" 让服务端边合成边推 PCM 片段,
 *   边收边喂播放器,补偿首字延迟。
 *
 * HTTP SSE 协议事件:
 *   - speech.audio.delta  — 音频片段,audio 字段为 base64 PCM
 *   - speech.audio.done   — 生成完成,audio 为空串
 *   - speech.audio.error  — 出错
 *   - data: [DONE]        — 流终止标记
 *   ⚠️ 这是 HTTP 接口的事件名,不要和 WebSocket 流式 TTS 的 tts.response.audio.* 混淆。
 *
 * 实测坑:
 *   - 套餐自带 7 个音色(见 config.ts AVAILABLE_TTS_VOICES),其余系统音色 400;克隆音色 ID 可用
 *   - 单次请求 1000 字符上限
 *   - 必须走 /step_plan/v1 路径
 */

import {
  TTS_HTTP_URL,
  TTS_MODEL,
  SAMPLE_RATE,
  TTS_VOICE,
  STEPFUN_STALL_TIMEOUT_MS,
} from "../../config.js";
import { withStallTimeout } from "./stall-timeout.js";
import { postSse } from "./sse.js";
import { T } from "../../i18n/index.js";

export interface TtsStreamOptions {
  voice?: string;
  signal?: AbortSignal;
  /** 每收到一段 PCM 时回调(用于边收边喂播放器)。 */
  onAudio?: (pcm: Buffer) => void;
}

/**
 * 流式合成并播放文本(SSE 模式)。
 * 边解析 speech.audio.delta 边通过 onAudio 回调推 PCM,实现边合成边播。
 * 不在内存里累积整段 PCM(唯一调用方不消费返回值)。
 */
export async function speakStream(
  text: string,
  apiKey: string,
  opts: TtsStreamOptions = {},
): Promise<void> {
  const voice = opts.voice ?? TTS_VOICE;
  const payload = {
    model: TTS_MODEL,
    voice,
    input: text,
    response_format: "pcm",
    // SSE 流式输出:整段请求质量,SSE 协议边收边推。
    stream_format: "sse",
    sample_rate: SAMPLE_RATE,
  };

  let gotAudio = false;
  const finished = await withStallTimeout(STEPFUN_STALL_TIMEOUT_MS.tts, opts.signal, "TTS", (signal, kick) =>
    // HTTP SSE 协议事件名:speech.audio.delta / done / error
    // (注意:不是 WebSocket 协议的 tts.response.audio.*)
    postSse(TTS_HTTP_URL, payload, apiKey, "TTS", signal, kick, (data, raw) => {
      const mtype = (data.type as string | undefined) ?? "";
      if (mtype === "speech.audio.delta") {
        const audio = data.audio as string | undefined;
        if (audio) {
          gotAudio = true;
          opts.onAudio?.(Buffer.from(audio, "base64"));
        }
      } else if (mtype === "speech.audio.done") {
        return true;
      } else if (mtype === "speech.audio.error") {
        throw new Error(T.voice.ttsError((data.message as string | undefined) ?? raw));
      }
    }),
  );
  if (!finished && !gotAudio) {
    throw new Error(
      T.voice.ttsNoAudio,
    );
  }
}
