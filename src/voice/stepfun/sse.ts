/**
 * Stepfun SSE 请求骨架(ASR/TTS 共用):POST JSON → 逐行解析 `data:` 事件。
 *
 * Stepfun 响应 Content-Type 是 text/plain(非标准 SSE),手动按行扫描 `data:`
 * 前缀;无法 JSON.parse 的行跳过。`data: [DONE]` 为流终止标记(TTS 文档约定)。
 */

import { T } from "../../i18n/index.js";


/**
 * 发请求并把每个 data 事件交给 onEvent;onEvent 返回 true 即提前结束。
 * 返回 true = 由 onEvent 或 [DONE] 正常收尾,false = 流自然读完未见终止。
 * 每收到一块数据调用 kick(卡住超时续期)。
 */
export async function postSse(
  url: string,
  payload: unknown,
  apiKey: string,
  label: string,
  signal: AbortSignal,
  kick: () => void,
  onEvent: (data: Record<string, unknown>, raw: string) => boolean | void,
): Promise<boolean> {
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`${label} HTTP ${resp.status}: ${text}`);
  }
  if (!resp.body) {
    throw new Error(T.voice.noBody(label));
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) return false;
    kick();
    buffer += decoder.decode(value, { stream: true });

    // 按行切分,保留最后不完整的行。
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const raw = trimmed.slice("data:".length).trim();
      if (raw === "[DONE]") return true;
      if (!raw) continue;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(raw);
      } catch {
        continue;
      }
      if (onEvent(data, raw)) return true;
    }
  }
}
