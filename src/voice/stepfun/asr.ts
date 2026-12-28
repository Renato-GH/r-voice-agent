/**
 * Stepfun ASR — 整段 SSE(stepaudio-2.5-asr)。
 *
 * 翻译自原 Python asr.py。把一段 PCM 整段 base64 上传,服务端 SSE 流式返回转录文本。
 * (实测:Stepfun 无流式音频上传接口,只能整段;Step Plan 路径可用。)
 *
 * SSE 解析:Stepfun 响应 Content-Type 是 text/plain(非标准),
 * 手动按行解析 `data:` 前缀,逐行读 transcript.text.delta/done。
 */

import { ASR_SSE_URL, ASR_MODEL, ASR_LANG, SAMPLE_RATE, STEPFUN_STALL_TIMEOUT_MS } from "../../config.js";
import { withStallTimeout } from "./stall-timeout.js";
import { postSse } from "./sse.js";
import { T } from "../../i18n/index.js";

export interface AsrOptions {
  language?: string;
  signal?: AbortSignal;
}

/**
 * 转录一段 PCM(24kHz/PCM16/mono)为文本。
 * 返回完整转录结果。失败抛异常。
 */
export async function transcribe(
  pcm: Buffer,
  apiKey: string,
  opts: AsrOptions = {},
): Promise<string> {
  const audioB64 = pcm.toString("base64");
  const payload = {
    audio: {
      data: audioB64,
      input: {
        transcription: {
          model: ASR_MODEL,
          language: opts.language ?? ASR_LANG,
          enable_itn: true,
        },
        format: {
          type: "pcm",
          codec: "pcm_s16le",
          rate: SAMPLE_RATE,
          bits: 16,
          channel: 1,
        },
      },
    },
  };

  let fullText = "";
  let finalText: string | undefined;
  await withStallTimeout(STEPFUN_STALL_TIMEOUT_MS.asr, opts.signal, "ASR", (signal, kick) =>
    postSse(ASR_SSE_URL, payload, apiKey, "ASR", signal, kick, (data, raw) => {
      const etype = (data.type as string | undefined) ?? "";
      if (etype === "transcript.text.delta") {
        fullText += (data.delta as string | undefined) ?? "";
      } else if (etype === "transcript.text.done") {
        finalText = (data.text as string | undefined) ?? fullText;
        return true;
      } else if (etype === "error") {
        throw new Error(T.voice.asrError((data.message as string | undefined) ?? raw));
      }
    }),
  );
  return finalText ?? fullText;
}
