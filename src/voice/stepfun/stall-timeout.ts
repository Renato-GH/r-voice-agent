/**
 * 卡住超时:与外部 signal 合并的 AbortSignal,每收到数据调 kick() 重新计时;
 * 超过 ms 无进展即中止。timedOut 区分超时与外部取消——
 * 调用方据此抛可读错误,外部取消仍按原 AbortError 语义走中断路径。
 */

import { T } from "../../i18n/index.js";

export interface StallTimeout {
  readonly signal: AbortSignal;
  readonly timedOut: boolean;
  kick(): void;
  dispose(): void;
}

export function createStallTimeout(ms: number, external?: AbortSignal): StallTimeout {
  const ctrl = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;
  const kick = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error(T.voice.stalled(ms / 1000)));
    }, ms);
    timer.unref?.();
  };
  kick();
  return {
    signal: external ? AbortSignal.any([external, ctrl.signal]) : ctrl.signal,
    get timedOut() {
      return timedOut;
    },
    kick,
    dispose: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * 带卡住超时执行一次流式请求:fn 拿合并后的 signal 与 kick(每收到数据调用)。
 * 超时抛「<label> 超时:Ns 无响应」,外部取消原样抛出(调用方据外部 signal
 * 判断中断)。ASR/TTS 共用。
 */
export async function withStallTimeout<T>(
  ms: number,
  external: AbortSignal | undefined,
  label: string,
  fn: (signal: AbortSignal, kick: () => void) => Promise<T>,
): Promise<T> {
  const stall = createStallTimeout(ms, external);
  try {
    return await fn(stall.signal, stall.kick);
  } catch (err) {
    if (stall.timedOut) throw new Error(T.voice.stalledLabel(label, ms / 1000));
    throw err;
  } finally {
    stall.dispose();
  }
}
