/**
 * realtime / live 两个 WS 语音后端的共用骨架。
 *
 * 为什么提取:两个后端的握手、重连、outbox、采音管道此前是两份逐字副本,
 * 每次修复都要改两遍。这里只放**协议无关、语义完全相同**的部分。
 *
 * 不放进来的(有意分化):轮次状态机、三工具 vs 委派、
 * item create/delete/truncate、token 用量 vs 时长计费、影子回放 vs input 种子、
 * 播报状态投影、barge-in 触发源、interrupt 语义、speak 语义、握手时序、
 * close 排水、静音 keep-alive。
 */

import { Buffer } from "node:buffer";
import WebSocket from "ws";
import { voiceLog } from "../logging/voice-log.js";
import { errMsg } from "../errors.js";
import { T } from "../i18n/index.js";

/** ws 兼容的最小 socket 形状(组件测试注入 mock 用)。 */
export interface RealtimeSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((err: unknown) => void) | null;
}

/** 后端日志 tag(voice.log 分线;两后端日志格式保持原样)。 */
export type WsBackendTag = "realtime" | "live";

// ── 两后端同值常量(全部可在此调整;禁止散落;采音管道常量见 audio-uplink-pipeline.ts)──
/** 播放缓冲合并块:~40ms @24k(与 CascadingBackend 一致)。 */
export const PLAYBACK_CHUNK_BYTES = 24000 * 2 * 0.04;
/** 重连退避:1s 起指数递增,封顶 30s,无限重试(文本输入排队,不丢)。 */
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 30000;
/**
 * 握手超时:配置被服务器拒绝(realtime session.update / live session.start)
 * 只回 'error' 事件、socket 保持打开(官方文档明确 session will stay open)——
 * onerror/onclose 都不会来,没有超时则 readyPromise 永久 pending,
 * start()/reconnect()/resetSession() 全部挂死。
 */
export const CONNECT_TIMEOUT_MS = 10_000;
/** 未连接时高层调用排队上限(防溢出;超限报错丢弃)。 */
export const OUTBOX_MAX = 100;

/** 默认 socket 工厂:ws 包 + Authorization header(+ 可选 Safety-Identifier)。 */
export function openWebSocket(url: string, apiKey: string, safetyId?: string): RealtimeSocket {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  if (safetyId) headers["OpenAI-Safety-Identifier"] = safetyId;
  // onopen/onmessage 等回调由调用方在返回后统一赋值。
  return new WebSocket(url, { headers }) as unknown as RealtimeSocket;
}

/** JSON 发送;无连接静默跳过,发送异常只记日志(连接状态由 onclose 驱动)。 */
export function sendJson(ws: RealtimeSocket | null, obj: Record<string, unknown>, tag: WsBackendTag): void {
  if (!ws) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch (err) {
    voiceLog(tag, "send failed", { err: String(err), type: obj.type as string });
  }
}

/**
 * 未连接时高层调用的排队重放(闭包在连接后执行才记账——realtime 的影子追加
 * 因此与 replay 不重复)。上限 OUTBOX_MAX 防溢出。
 */
export class Outbox {
  private queue: Array<() => void> = [];

  constructor(private readonly onOverflow: (msg: string) => void) {}

  /**
   * ready 则立即执行,否则排队(重连成功后 flush)。返回是否已执行/入队
   * (false = 溢出丢弃)——realtime createResponse 据此回滚占位,防一个永不
   * 发生的 create 把 response 队列卡死。
   *
   * revive:会话从未建立(首连失败后 running=false,且不在重连中)时由调用方
   * 传入的重连入口——借本次输入触发重连,否则消息只进 outbox 静默排队成
   * 僵尸会话(Live 同款)。必须先于入队调用:start() 同步
   * 建 socket,本次动作随后入队,连接就绪时一起 flush。
   */
  dispatch(action: () => void, ready: boolean, revive?: () => void): boolean {
    if (ready) {
      action();
      return true;
    }
    revive?.();
    if (this.queue.length >= OUTBOX_MAX) {
      this.onOverflow(T.voice.queueOverflow);
      return false;
    }
    this.queue.push(action);
    return true;
  }

  flush(): void {
    const actions = this.queue;
    this.queue = [];
    for (const action of actions) action();
  }

  clear(): void {
    this.queue = [];
  }
}

/** WsSessionCore 的时长参数(生产缺省 = 上方常量;组件测试经后端 timings 注入)。 */
export interface WsSessionOptions {
  tag: WsBackendTag;
  connectTimeoutMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
}

/**
 * 后端接入骨架的钩子。生命周期锚点在两个后端里含义不同(复用时须逐点重映射),
 * 所以全部显式参数化,骨架本身不假设任何协议事件。
 */
export interface WsSessionHooks {
  /** 建 socket(组件测试注入 mock;生产 = openWebSocket)。 */
  connectSocket(): RealtimeSocket;
  /** 握手超时的错误文案(写明等的是哪个事件,排障看日志用)。 */
  timeoutMessage: string;
  /** ws open:realtime 只记日志(等 session.created);Live 在此发 session.start。 */
  onOpen?(): void;
  /** 服务器事件分发;返回 "session-ready" = 会话配置已生效,握手完成。 */
  onServerEvent(ev: Record<string, unknown>): "session-ready" | undefined;
  /**
   * 非主动断线(此时连接状态已清):后端落账 + 复位。realtime = 在途 response
   * 半句落账、停播、轮次状态清零;Live = 排水 resolve、播报段落账、停
   * keep-alive / 抑制 / 委派组装。
   */
  onDisconnect(): void;
  /** 会话更换(断线、重连、重置):旧会话的 item id / 聚段区间对新会话无意义。 */
  onSessionReplaced(): void;
  /** 重连握手成功、flush outbox 之前:realtime 回放影子;Live 补起静音 keep-alive。 */
  onReconnected(): void;
  /** 僵尸会话自愈入口(= 后端 start(),失败经 errorCb 上报;见 Outbox.dispatch)。 */
  revive(): void;
  onError(msg: string): void;
  onNotice(msg: string): void;
}

/**
 * 连接骨架:握手(超时/身份守卫/主动 fail/readyAdopt 接管)、outbox、
 * 断线自愈(指数退避 + 重入守卫)、close 的连接部分。
 *
 * 状态字段对后端只读公开(running/sessionReady/sessionId/ws),写入只经本类
 * 方法——此前两份副本各自直接改这些字段,修一处漏一处。sessionId 由后端在各自的就绪事件里写(realtime 是
 * session.created、Live 是 session.started),这是唯一的例外。
 */
export class WsSessionCore {
  ws: RealtimeSocket | null = null;
  sessionId: string | null = null;
  /** 会话配置已确认(realtime session.updated / Live session.started),可发命令。 */
  sessionReady = false;
  running = false;
  manuallyClosed = false;

  private readyPromise: Promise<void> | null = null;
  /** 握手期 readyPromise 的 reject 入口(服务器 'error' 事件拒绝配置时主动 fail)。 */
  private readyFail: ((err: Error) => void) | null = null;
  /**
   * 在途握手的接管入口:重连/close 作废它时,传新连接的 promise = 让旧握手跟随
   * 新连接的结果,传 null = 以「连接已关闭」收尾。此前直接把 readyPromise 置空,
   * 旧握手 10s 后超时 reject 外层 start(),fail() 还会清掉新连接的 readyPromise。
   */
  private readyAdopt: ((next: Promise<void> | null) => void) | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** 在飞的重连实例(重入守卫,见 reconnect 注释)。 */
  private reconnectInFlight: Promise<void> | null = null;
  private readonly outbox: Outbox;

  constructor(
    private readonly opts: WsSessionOptions,
    private readonly hooks: WsSessionHooks,
  ) {
    this.outbox = new Outbox((m) => hooks.onError(m));
  }

  // ── 发送与排队 ─────────────────────────────────────────────

  send(obj: Record<string, unknown>): void {
    sendJson(this.ws, obj, this.opts.tag);
  }

  /** 已连接且配置生效则立即执行,未连接排队(语义见 Outbox.dispatch)。 */
  dispatch(action: () => void): boolean {
    // 会话从未建立(首连失败后 running=false,且不在重连中):借本次输入触发
    // 重连——/voice off→on 此前也因 running=false 无法重启,唯一出路是重启
    // 进程。每次输入至多重试一次连接。
    const canRevive = !this.running && !this.manuallyClosed && !this.reconnectTimer && !this.readyPromise;
    return this.outbox.dispatch(action, this.sessionReady, canRevive ? () => this.hooks.revive() : undefined);
  }

  flushOutbox(): void {
    this.outbox.flush();
  }

  clearOutbox(): void {
    this.outbox.clear();
  }

  // ── 生命周期 ──────────────────────────────────────────────

  /**
   * 首次连接。返回 false = 握手期间被 close(不是连接失败,后端静默返回);
   * 失败直接抛给后端/装配层,不进重连环(重连只服务「用着用着断了」)。
   * 调用方先判 running(幂等守卫 + 只在真正启动时写 session start 日志)。
   */
  async start(): Promise<boolean> {
    this.running = true;
    this.manuallyClosed = false;
    try {
      await this.connect();
    } catch (err) {
      this.running = false;
      if (this.manuallyClosed) return false;
      throw err;
    }
    return true;
  }

  /**
   * 握手期被服务器 'error' 拒绝(配置非法等):socket 不关(官方语义 session
   * stays open),必须主动 fail readyPromise,否则 start()/reconnect() 永久挂起。返回 true = 已按握手失败处理;会话建立后的运行期错误返回
   * false,由后端自己决定(只上报不动连接)。
   */
  failHandshake(msg: string): boolean {
    if (this.sessionReady || !this.readyPromise || !this.ws) return false;
    this.readyFail?.(new Error(T.voice.configRejected(msg)));
    return true;
  }

  /** close 前半段:停重连、标记主动关闭。返回 false = 本就未运行(后端直接返回)。 */
  beginClose(): boolean {
    if (!this.running && !this.ws) return false;
    this.running = false;
    this.manuallyClosed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    return true;
  }

  /**
   * close 后半段:关 socket + 收尾在途握手(readyAdopt(null) 让它以「连接已
   * 关闭」结束,start() 据 manuallyClosed 静默返回)。后端在两段之间做自己的
   * 排水(Live 等 session.closed 读最终用量)与音频收尾。
   */
  finishClose(): void {
    try {
      this.ws?.close();
    } catch {
      // 忽略。
    }
    this.ws = null;
    this.sessionId = null;
    this.sessionReady = false;
    this.readyAdopt?.(null);
    this.readyPromise = null;
    this.readyFail = null;
    this.readyAdopt = null;
  }

  /** 建立 WS 会话直到后端报告 session-ready。 */
  private connect(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    const tag = this.opts.tag;
    this.manuallyClosed = false;
    this.sessionReady = false;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = this.hooks.connectSocket();
      this.ws = ws;
      let handshakeTimer: NodeJS.Timeout | null = null;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        if (handshakeTimer) clearTimeout(handshakeTimer);
        if (this.readyFail === fail) {
          this.readyPromise = null;
          this.readyFail = null;
          this.readyAdopt = null;
        }
        // 先摘当前连接标记再关 socket:close 同步触发的 onclose 会撞上身份守卫
        // 直接返回,不再多跑一次 handleDisconnect(那会把重连双重排程)。
        if (this.ws === ws) this.ws = null;
        try {
          ws.close();
        } catch {
          // 忽略。
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      this.readyFail = fail;
      this.readyAdopt = (next) => {
        if (settled) return;
        settled = true;
        if (handshakeTimer) clearTimeout(handshakeTimer);
        if (next) resolve(next);
        else reject(new Error(T.voice.connectionClosed));
      };
      // 握手超时兜底:见 CONNECT_TIMEOUT_MS 注释(服务器拒配置不关 socket,
      // 只能自己掐表)。
      handshakeTimer = setTimeout(() => {
        fail(new Error(this.hooks.timeoutMessage));
      }, this.opts.connectTimeoutMs);
      handshakeTimer.unref?.();
      ws.onopen = () => {
        voiceLog(tag, "ws open");
        this.hooks.onOpen?.();
      };
      ws.onerror = (err) => {
        voiceLog(tag, "ws error", { err: String(err) });
        // 陈旧连接的迟到事件(reconnect 主动关旧 socket 后异步晚到):
        // 不碰新会话状态——fail 会把 this.readyPromise 清空,handleDisconnect
        // 会把新连接整体作废。
        if (ws !== this.ws) return;
        fail(err);
      };
      ws.onclose = (ev) => {
        voiceLog(tag, "ws close", { code: ev?.code, reason: ev?.reason });
        if (ws !== this.ws) return;
        if (!settled) {
          // 握手期关闭:fail → reject 即可,重试由 start()/reconnect() 的 catch
          // 统一驱动——这里再 handleDisconnect 会把重连双重排程、reconnectAttempt
          // 每次失败 +2,退避序列直接翻倍。
          fail(new Error(T.voice.connectionClosedCode(String(ev?.code ?? "?"), String(ev?.reason ?? ""))));
          return;
        }
        this.handleDisconnect();
      };
      ws.onmessage = (ev) => {
        // 身份守卫:onerror/onclose 都挡迟到事件,onmessage 同样必须——
        // 旧 socket 缓冲的迟到服务器事件否则会直接打在新会话状态机上。
        if (ws !== this.ws) return;
        let parsed: unknown;
        try {
          const raw =
            typeof ev.data === "string"
              ? ev.data
              : Buffer.isBuffer(ev.data)
                ? ev.data.toString("utf8")
                : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
          parsed = JSON.parse(raw);
        } catch {
          voiceLog(tag, "ws parse error(忽略)");
          return;
        }
        if (this.hooks.onServerEvent(parsed as Record<string, unknown>) === "session-ready" && !settled) {
          settled = true;
          if (handshakeTimer) clearTimeout(handshakeTimer);
          this.readyFail = null;
          this.readyAdopt = null;
          this.sessionReady = true;
          this.reconnectAttempt = 0;
          resolve();
        }
      };
    });
    return this.readyPromise;
  }

  // ── 断连自愈 ──────────────────────────────────────────────

  /**
   * WS 非主动关闭 / 服务端终结(Live session.closed)→ 自动重连(指数退避,
   * 无限重试;输入排队不丢)。先清连接状态再走后端钩子:落账回调里若有
   * dispatch,看到的是「未连接」而排进 outbox,不会写向已死的 socket。
   */
  handleDisconnect(): void {
    const old = this.ws;
    this.ws = null;
    this.sessionId = null;
    this.sessionReady = false;
    this.readyPromise = null;
    this.readyFail = null;
    // 服务端终结路径(session.closed 后传输未必即断)显式关旧 socket,防悬挂;
    // onclose 路径重复 close 无害。
    try {
      old?.close();
    } catch {
      // 忽略。
    }
    this.hooks.onDisconnect();
    this.hooks.onSessionReplaced();
    if (!this.running || this.manuallyClosed) return;
    this.scheduleReconnect(T.voice.reasonDropped);
  }

  private scheduleReconnect(reason: string): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = Math.min(this.opts.reconnectBaseMs * 2 ** this.reconnectAttempt, this.opts.reconnectMaxMs);
    this.reconnectAttempt++;
    voiceLog(this.opts.tag, "reconnect scheduled", { attempt: this.reconnectAttempt, delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || this.manuallyClosed) return;
      void this.reconnect(reason);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  /**
   * 重建会话:重连 → onReconnected → flush 排队消息 → 用户提示。
   * 重入守卫:/clear 与上下文重建(realtime 影子 /
   * Live 种子)可能并发触发,无守卫时会互相关闭对方刚建立的连接。重入时
   * 复用在飞实例。
   */
  reconnect(reason: string): Promise<void> {
    if (this.manuallyClosed || !this.running) return Promise.resolve();
    if (this.reconnectInFlight) return this.reconnectInFlight;
    const attempt = this.doReconnect(reason).finally(() => {
      if (this.reconnectInFlight === attempt) this.reconnectInFlight = null;
    });
    this.reconnectInFlight = attempt;
    return attempt;
  }

  /** 等在飞的重连落地(没有则立即返回;重连本身不 reject)。 */
  async settleReconnect(): Promise<void> {
    if (this.reconnectInFlight) await this.reconnectInFlight.catch(() => {});
  }

  private async doReconnect(reason: string): Promise<void> {
    // 在途握手先交给新连接接管(见 readyAdopt 注释)——必须早于关旧 socket:
    // 同步 onclose 会让旧握手的 fail 先 reject 外层 start()。
    let handOff: (next: Promise<void>) => void = () => {};
    if (this.readyAdopt) {
      const adopt = this.readyAdopt;
      adopt(new Promise<void>((res, rej) => (handOff = (next) => next.then(res, rej))));
    }
    this.readyPromise = null;
    this.readyFail = null;
    this.readyAdopt = null;
    try {
      if (this.ws) {
        // 旧连接主动关闭:临时置 manuallyClosed 防其 onclose 再排一次重连。
        this.manuallyClosed = true;
        try {
          this.ws.close();
        } catch {
          // 忽略。
        }
        this.manuallyClosed = false;
      }
      this.ws = null;
      this.sessionId = null;
      this.sessionReady = false;
      this.readyPromise = null;
      this.hooks.onSessionReplaced();
      const next = this.connect();
      handOff(next);
      await next;
      this.hooks.onReconnected();
      this.outbox.flush();
      this.hooks.onNotice(T.voice.reconnected(reason));
    } catch (err) {
      voiceLog(this.opts.tag, "reconnect failed", { err: errMsg(err) });
      if (this.running && !this.manuallyClosed) this.scheduleReconnect(reason);
    }
  }
}
