// BrowserAudioDriver — an AudioDriver backed by a headless Chrome helper that
// does acoustic echo cancellation via getUserMedia({echoCancellation}) (i.e.
// libwebrtc APM). Capture and playback BOTH go through the browser so the
// browser's AEC has an accurate far-end (render) reference.
//
// 复用自 Step-Realtime-CLI extensions/realtime-aec/src/browser-audio-driver.ts。
// 改动:import @step-cli/realtime → 本地 types/audio;logger → console shim;
// 品牌名 step → rva(tmpdir、错误消息)。
//
// Data path:
//   mic → browser getUserMedia(AEC) → AudioWorklet → WS(binary) → here → stream
//   here.write(pcm) → WS(binary) → browser AudioWorklet → speaker (= far-end)
//
// PCM: 24kHz mono signed-16 LE everywhere (matches SoxAudioDriver canonical)。

import http from "node:http";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type {
  AudioDriver,
  AudioCaptureHandle,
  AudioPlaybackHandle,
  AudioProbeResult,
} from "../../types/audio.js";
import { buildPageHtml } from "./browser-assets.js";
import { findChrome } from "./find-chrome.js";
import { voiceLog } from "../../logging/voice-log.js";

// logger shim:用 console 替代原 pino logger。签名兼容 (obj, msg) 和 (msg)。
// RVA_AEC_DEBUG=1 时输出;默认静默 — TUI 是全屏渲染,stderr 输出会混进对话画面
// (实测启动语音时 [aec] launching/connected 行打在对话流上,2026-08-30 改为默认关)。
// error(真实故障)保留:低频且排障必需。
// 全部写 stderr — TUI 运行时 stdout 是 Pi TUI 的渲染通道,任何 console.log
// 写入都会破坏同步输出(CSI 2026)画面。
//
// 双通道:info/error(连接/启动/清理生命周期,低频)始终镜像到
// voice.log 落盘;文件通道只写文件不回终端,见 logging/voice-log.ts。
const debug = process.env.RVA_AEC_DEBUG === "1";
const log = {
  info: (objOrMsg: unknown, msg?: string) => {
    if (debug) {
      if (msg === undefined) console.error(`[aec] ${String(objOrMsg)}`);
      else console.error(`[aec] ${msg}`, objOrMsg);
    }
    if (msg === undefined) voiceLog("aec", String(objOrMsg));
    else voiceLog("aec", msg, objOrMsg);
  },
  error: (objOrMsg: unknown, msg?: string) => {
    if (msg === undefined) console.error(`[aec] ${String(objOrMsg)}`);
    else console.error(`[aec] ${msg}`, objOrMsg);
    if (msg === undefined) voiceLog("aec", String(objOrMsg));
    else voiceLog("aec", msg, objOrMsg);
  },
};

/**
 * helper 断开时附在报错上的排查指引。macOS 27 起,没有可见
 * 窗口、又不在「允许在后台」名单里的 App 会在约 30s 后被 loginwindow 强退
 * (BTM 判定 not allowed → _LSForceQuitApplication,Chrome 收到 SIGTERM)。headless
 * Chrome 正好命中,症状是「语音开启约 30s 就采集中断」。断开原因在 ws close 时还
 * 无法确定(close 先于 Chrome exit 事件到达),所以 macOS 上一律附提示,不做判定。
 */
const HELPER_DEATH_HINT =
  process.platform === "darwin"
    ? ";若语音开启约 30 秒就断开,检查 系统设置 → 通用 → 登录项与扩展 → 允许在后台 → Google Chrome 是否已打开"
    : "";

/** Browser.close 后等 Chrome 自行退出的上限,超时再进程组强杀(实测约 80ms 退出)。 */
const CHROME_CLOSE_TIMEOUT_MS = 2000;
/** profile 目录里记录本次 code_sign_clone 副本路径的标记文件(兜底清理用)。 */
const CLONE_MARKER = "rva-code-sign-clone";

/** 一次 headless Chrome 启动:进程 + 它的 code_sign_clone 副本 + 是否已正常关闭。 */
interface ChromeLaunch {
  proc: ChildProcess;
  /** macOS 上 Chrome 启动时 APFS 克隆自身的副本目录(按启动前后目录差认出后填入)。 */
  clone?: string;
  /** Browser.close 已获 Chrome 应答:它会自己拉起 code-sign-clone-cleanup 删副本。 */
  closeAcked: boolean;
}

interface PendingCapture {
  resolve: (v: IteratorResult<Buffer>) => void;
  reject: (e: Error) => void;
}

export class BrowserAudioDriver implements AudioDriver {
  private server?: http.Server;
  private wss?: WebSocketServer;
  private chrome?: ChromeLaunch;
  private sock?: WebSocket;
  private readonly chromePath?: string;
  private started = false;

  /**
   * AEC WS 握手令牌:每次 ensureStarted 随机生成,注入页面 URL query,
   * 页面发起 WS 时回传。本机任意网页可对 127.0.0.1 发起跨源 WS(WS 不受
   * CORS 约束),无令牌则恶意页面可注入伪造音频(直达 VAD→ASR→理解层)
   * 或顶替 this.sock 劫持播放。
   */
  private aecToken = "";

  // capture queue + async-iterator plumbing
  private captureBuf: Buffer[] = [];
  private capturePending: PendingCapture[] = [];
  private captureStopped = false;
  /**
   * 采集代次:每次 startCapture +1。队列与 stopped 标志是驱动级共享状态
   * (headless Chrome 只有一条 ws),旧 handle 迟到的 stop() 不得停掉新流——
   * 快速 /voice off→on 时旧采音循环还卡在 processFrame,退场时调旧 handle
   * 的 stop() 会把新流一起终结。
   */
  private captureGen = 0;

  constructor() {
    this.chromePath = findChrome();
  }

  /** Boot the http+ws server and launch the headless Chrome helper. Idempotent. */
  private async ensureStarted(): Promise<void> {
    if (this.started) return;
    if (!this.chromePath) {
      throw new Error(
        "No Chrome/Chromium found for browser-helper AEC. Set RVA_CHROME_PATH " +
          "or install Chrome.",
      );
    }
    this.started = true;

    const html = buildPageHtml();
    this.server = http.createServer((req, res) => {
      if (req.url === "/" || (req.url ?? "").startsWith("/?")) {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(html);
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    const addr = this.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    this.aecToken = randomBytes(24).toString("hex");

    this.wss = new WebSocketServer({ server: this.server, path: "/aec" });
    this.wss.on("connection", (sock, req) => {
      // 握手校验:token 不符或 Origin 非本机 → 立即断开,不进
      // this.sock、不消费消息。合法 helper 的 Origin 是 http://127.0.0.1:<port>;
      // 非 Chrome 客户端(如 curl)无 Origin 头,token 足以拦截。
      const origin = req.headers.origin;
      const token = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("token");
      if ((origin && !origin.startsWith("http://127.0.0.1")) || token !== this.aecToken) {
        log.info({ origin: origin ?? "" }, "AEC WS rejected (token/origin mismatch)");
        sock.terminate();
        return;
      }
      this.sock = sock;
      log.info("browser AEC helper connected");
      sock.on("message", (data, isBinary) => {
        if (!isBinary) {
          try {
            const o = JSON.parse(data.toString());
            if (o.log) log.info({ page: o.log }, "aec page");
          } catch {
            /* ignore */
          }
          return;
        }
        const buf = Buffer.isBuffer(data)
          ? data
          : Buffer.from(data as ArrayBuffer);
        this.pushCapture(buf);
      });
      sock.on("close", () => {
        if (this.sock !== sock) return;
        this.sock = undefined;
        // helper 侧连接死亡:唤醒挂起的 reader(reject,让上层报"采集中断")
        // 并终结后续读取——此前只清 this.sock,流要么永久挂起、要么静默死亡,
        // UI 仍显示聆听。
        const err = new Error(`AEC 浏览器连接断开(Chrome helper 退出或页面关闭)${HELPER_DEATH_HINT}`);
        for (const w of this.capturePending) w.reject(err);
        this.capturePending = [];
        this.captureStopped = true;
        void this.resetAfterHelperDeath();
      });
    });

    const url = `http://127.0.0.1:${port}/?token=${this.aecToken}`;
    const profileDir = path.join(os.tmpdir(), `rva-aec-profile-${port}`);
    // 清理上次异常退出(tmux kill / kill -9 / 崩溃)残留的 headless Chrome 进程与
    // profile 目录。这些路径不走 dispose,且 SIGKILL 在 Node 层无法捕获,只能启动时兜底。
    // async 化不阻塞本次 spawn(校验/探测只涉及其它进程)。
    void this.cleanupStale();
    // 拍下现有副本,连上后比对出本次 Chrome 新建的那一个(启动约 0.1s 内创建)。
    const clonesBefore = listCodeSignClones();
    // 日志不带 token(voice.log 会落盘):握手令牌只该出现在 Chrome 启动参数里。
    log.info(
      { url: `http://127.0.0.1:${port}/`, chrome: this.chromePath },
      "launching headless Chrome AEC helper",
    );
    const chrome = spawn(
      this.chromePath,
      [
        "--headless=new",
        "--use-fake-ui-for-media-stream", // auto-grant mic, no prompt
        "--autoplay-policy=no-user-gesture-required",
        "--no-first-run",
        "--no-default-browser-check",
        // CDP 走 fd 3/4 管道(不开端口):关闭时发 Browser.close 让 Chrome 正常退出。
        "--remote-debugging-pipe",
        `--user-data-dir=${profileDir}`,
        url,
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: true },
    );
    const launch: ChromeLaunch = { proc: chrome, closeAcked: false };
    this.chrome = launch;
    chrome.once("error", (err) =>
      log.error({ err: String(err) }, "chrome spawn failed"),
    );
    // Chrome 先死时写管道报 EPIPE,不处理会变成未捕获异常。
    (chrome.stdio[3] as Writable).on("error", () => {});
    const cdpOut = chrome.stdio[4] as Readable;
    cdpOut.on("error", () => {});
    let cdpBuf = "";
    cdpOut.on("data", (d: Buffer) => {
      cdpBuf += d.toString();
      const msgs = cdpBuf.split("\0");
      cdpBuf = msgs.pop() ?? "";
      for (const m of msgs) {
        try {
          const o = JSON.parse(m);
          if (o.id === BROWSER_CLOSE_ID && !o.error) launch.closeAcked = true;
        } catch {
          /* ignore */
        }
      }
    });
    // Chrome 退出时清理引用——只清自己:helper 断开重置后可能已拉起新 Chrome,
    // 旧进程迟到的 exit 不得清掉新引用(否则 dispose 漏杀新 Chrome)。
    chrome.once("exit", (code, signal) => {
      log.info({ code, signal }, "headless Chrome exited");
      if (this.chrome === launch) this.chrome = undefined;
      // 非 Browser.close 的退出(SIGTERM/SIGKILL/后台策略强退/崩溃)Chrome 不删副本,
      // 这里代删;退出码分不出来(SIGTERM 也是 code 0),只认 Browser.close 应答。
      if (!launch.closeAcked && launch.clone) void removeCodeSignClone(launch.clone);
    });

    // Wait briefly for the browser to connect so the first capture isn't lost.
    await new Promise<void>((resolve) => {
      // 超时也要停掉轮询,否则 50ms interval 一直空转到进程退出。
      const t = setTimeout(() => {
        clearInterval(check);
        resolve();
      }, 4000);
      const check = setInterval(() => {
        if (this.sock) {
          clearTimeout(t);
          clearInterval(check);
          resolve();
        }
      }, 50);
    });
    this.recordCodeSignClone(launch, profileDir, clonesBefore);
  }

  /**
   * 认出本次 Chrome 的 code_sign_clone 副本,记到 launch 和 profile 目录的标记文件:
   * Chrome 非正常退出时据此代删;RVA 自己被 kill -9 时,下次启动由
   * cleanStaleProfiles 读标记清掉。进程本身查不到副本(lsof 实测主进程可执行文件
   * 不映射自副本),只能按启动前后的目录差认;差出不止一个(用户的 Chrome 恰好
   * 同时启动)就不认,宁可漏删也不误删。
   */
  private recordCodeSignClone(launch: ChromeLaunch, profileDir: string, before: string[]): void {
    const clone = newCodeSignClone(before, listCodeSignClones());
    if (!clone) return;
    launch.clone = clone;
    try {
      writeFileSync(path.join(profileDir, CLONE_MARKER), clone);
    } catch {
      /* profile 目录不可写:只剩进程内代删这一道 */
    }
    // 连接等待期间 Chrome 已非正常退出:exit 回调那时还不知道副本路径,补删。
    if (launch.proc.exitCode !== null || launch.proc.signalCode !== null) {
      if (!launch.closeAcked) void removeCodeSignClone(clone);
    }
  }

  private pushCapture(buf: Buffer): void {
    // stop 后 headless Chrome 仍在推麦克风帧(驱动跨 /voice off 复用不释放):
    // 不丢弃会全部堆进 captureBuf 直到下次 startCapture,文本模式长开约
    // 96KB/s 无界增长。
    if (this.captureStopped) return;
    const waiter = this.capturePending.shift();
    if (waiter) waiter.resolve({ value: buf, done: false });
    else this.captureBuf.push(buf);
  }

  startCapture(): AudioCaptureHandle {
    // Reset per-capture state on every entry. captureStopped is an instance
    // field (the headless-Chrome ws is shared across captures), so without
    // this reset a previous stop() leaves it stuck at true and the next
    // startCapture() returns a stream that is already done。
    // 旧流仍挂着的读者以 done 唤醒(旧采音循环据此退场),再清空共享队列。
    for (const w of this.capturePending) w.resolve({ value: undefined, done: true });
    this.captureStopped = false;
    this.captureBuf = [];
    this.capturePending = [];
    const gen = ++this.captureGen;
    void this.ensureStarted().catch((err) => {
      log.error({ err: String(err) }, "ensureStarted (capture) failed");
      // 启动失败同样唤醒挂起 reader(reject + 终结读取),与下方 ws close
      // 处理对齐——此前只记日志,流永久 pending、UI 仍显示聆听
      for (const w of this.capturePending) {
        w.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.capturePending = [];
      this.captureStopped = true;
    });
    const stream: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]: () => {
        return {
          next: (): Promise<IteratorResult<Buffer>> => {
            // 已被更新的 startCapture 取代:旧流就此结束,不抢新流的帧。
            if (this.captureStopped || gen !== this.captureGen) {
              return Promise.resolve({ value: undefined, done: true });
            }
            const queued = this.captureBuf.shift();
            if (queued) {
              return Promise.resolve({ value: queued, done: false });
            }
            return new Promise<IteratorResult<Buffer>>((resolve, reject) => {
              this.capturePending.push({ resolve, reject });
            });
          },
          return: (): Promise<IteratorResult<Buffer>> => {
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
    return {
      stream,
      stop: () => {
        if (gen !== this.captureGen) return; // 旧 handle:新流不归它管
        this.captureStopped = true;
        // wake any pending readers
        for (const w of this.capturePending) {
          w.resolve({ value: undefined, done: true });
        }
        this.capturePending = [];
      },
    };
  }

  startPlayback(): AudioPlaybackHandle {
    void this.ensureStarted().catch((err) =>
      log.error({ err: String(err) }, "ensureStarted (playback) failed"),
    );
    return {
      write: (pcm: Buffer) => {
        const sock = this.sock;
        if (sock && sock.readyState === 1 /* OPEN */) {
          sock.send(pcm, { binary: true });
        }
      },
      flush: () => {
        // Tell the browser to drop queued playback (barge-in)。
        const sock = this.sock;
        if (sock && sock.readyState === 1) {
          sock.send(JSON.stringify({ control: "flush" }));
        }
      },
      stop: () => {
        /* playback stops with dispose */
      },
    };
  }

  async probe(): Promise<AudioProbeResult> {
    const ok = !!this.chromePath;
    return {
      captureAvailable: ok,
      playbackAvailable: ok,
      captureDevice: ok ? `browser-aec (${this.chromePath})` : undefined,
      playbackDevice: ok ? "browser-aec" : undefined,
    };
  }

  async dispose(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.captureStopped = true;
    for (const w of this.capturePending) {
      w.resolve({ value: undefined, done: true });
    }
    this.capturePending = [];
    try {
      this.sock?.close();
    } catch {
      /* ignore */
    }
    await this.closeChrome();
    // 强制关闭所有 WS 连接(否则 wss.close/server.close 的 callback 会挂起,
    // 因为它们等所有连接关闭 — 半关闭的 Chrome WS 连接永不关闭 → dispose 卡死)。
    await this.forceCloseServer();
  }

  /**
   * helper 意外断开(非 dispose 引起)后把驱动退回「未启动」:拆掉旧 server、
   * 收掉残余 Chrome 进程组,下次 startCapture/startPlayback 经 ensureStarted 重新拉起。
   * 此前 started 一直为 true,ensureStarted 早退——上层提示的「/voice off→on 可重开
   * 语音」对 AEC 并不成立:新流永远等不到帧,底栏显示聆听但实际已死(2026-10-05
   * 实测:macOS 27 后台策略在 Chrome 启动约 30s 后强退它,见 HELPER_DEATH_HINT)。
   * 不在这里自动重拉 Chrome:断开原因未知时自动重启可能反复失败,何时重开交给用户。
   */
  private async resetAfterHelperDeath(): Promise<void> {
    if (!this.started) return; // dispose 主动关闭:由 dispose 自己收尾
    this.started = false;
    log.info({ chromeAlive: !!this.chrome }, "AEC helper 断开,驱动重置(下次采音重新拉起 Chrome)");
    // 先摘下旧引用再关:关闭期间若已有新的 ensureStarted 拉起新 server,不能误关新的。
    const { wss, server } = this;
    this.wss = undefined;
    this.server = undefined;
    await this.closeChrome();
    await this.forceCloseServer(wss, server);
  }

  /** 强制关闭 wss + http server,带超时兜底,绝不挂起。 */
  private async forceCloseServer(wss = this.wss, server = this.server): Promise<void> {
    try {
      wss?.clients.forEach((c) => {
        try {
          c.terminate();
        } catch {
          /* ignore */
        }
      });
    } catch {
      /* ignore */
    }
    // wss.close / server.close 都加 1.5s 超时,超时就 destroy(不 await callback)。
    await Promise.race([
      new Promise<void>((r) => {
        if (!wss) return r();
        wss.close(() => r());
      }),
      new Promise<void>((r) => setTimeout(r, 1500).unref?.()),
    ]);
    await Promise.race([
      new Promise<void>((r) => {
        if (!server) return r();
        server.close(() => r());
      }),
      new Promise<void>((r) => setTimeout(r, 1500).unref?.()),
    ]);
    // 最终兜底:destroy 任何残留 socket(server.close 可能因残留连接未完成)。
    try {
      server?.closeAllConnections?.();
    } catch {
      /* ignore */
    }
  }

  /**
   * 关掉 Chrome:先经 CDP 管道发 Browser.close 让它正常退出,超时再进程组强杀。
   * 只有正常关闭时 Chrome 才会拉起 code-sign-clone-cleanup(独立进程组,不受
   * 下面的组 kill 波及)删掉自己的 ~2GB 副本;SIGTERM 退出不删。
   */
  private async closeChrome(): Promise<void> {
    const launch = this.chrome;
    if (!launch) return;
    this.chrome = undefined;
    const exited = new Promise<boolean>((resolve) => {
      launch.proc.once("exit", () => resolve(true));
      setTimeout(() => resolve(false), CHROME_CLOSE_TIMEOUT_MS).unref();
    });
    try {
      (launch.proc.stdio[3] as Writable).write(
        JSON.stringify({ id: BROWSER_CLOSE_ID, method: "Browser.close" }) + "\0",
      );
    } catch {
      /* 管道已断:直接走强杀 */
    }
    if (await exited) return;
    log.info("Browser.close 超时,强杀 Chrome 进程组");
    this.killChromeTree(launch.proc);
  }

  /**
   * 杀掉 Chrome 整个进程树。
   *
   * spawn 时用 detached 让 Chrome 在自己的进程组,这里 kill 负 PID 杀整个组
   * (主进程 + GPU/renderer/utility 子进程),避免孤儿。
   */
  private killChromeTree(chrome: ChildProcess): void {
    try {
      // -PID 杀进程组(detached 启动时 Chrome 是组 leader)。
      if (chrome.pid) {
        try {
          process.kill(-chrome.pid, "SIGTERM");
        } catch {
          // 进程组 kill 失败,回退到单进程 kill。
          chrome.kill("SIGTERM");
        }
      }
    } catch {
      /* ignore */
    }
    // SIGTERM 后 500ms 仍存活则 SIGKILL 强杀。
    setTimeout(() => {
      try {
        if (chrome.pid) process.kill(-chrome.pid, 0);
        // 仍存活(上面的 kill -0 没抛),强杀。
        try {
          process.kill(-chrome.pid!, "SIGKILL");
        } catch {
          /* ignore */
        }
      } catch {
        // 进程已退出(-0 抛异常),正常。
      }
    }, 500).unref();
  }

  /**
   * 清理上次异常退出残留的 headless Chrome。
   *
   * tmux kill-session / `kill -9` / 进程崩溃 时 dispose 不会执行,而 Chrome 以
   * detached 进程组启动 → 成孤儿继续驻留(吃内存 + 锁 profile 目录)。SIGKILL 在
   * Node 层无法拦截,只能在每次启动 AEC 时扫描兜底。
   *
   * 活跃/残留判据 = 该 Chrome 的 profile 端口上是否还有 RVA server 在监听
   * (portAlive TCP 探测):并行实例的 server 活着 → 跳过;server 已死 → 孤儿,
   * 杀。仅凭命令行特征串区分不了活跃与残留(并行双实例端口必不相同,
   * currentPort 排除防不住互杀——批次 1 验证 2026-09-10 指出)。
   */
  private async cleanupStale(): Promise<void> {
    const stalePids: number[] = [];
    try {
      // 只认 Chrome 自己的 --user-data-dir 参数:按裸子串匹配会把正在
      // tail/vim/ls 该 profile 目录的进程一起杀掉。
      // `--` 结束选项解析:模式以 - 开头,否则 pgrep 报 illegal option。
      const out = spawnSync("pgrep", ["-f", "--", "--user-data-dir=.*rva-aec-profile-"], {
        encoding: "utf8",
      });
      if (out.stdout) {
        for (const line of out.stdout.split("\n")) {
          const pid = Number(line.trim());
          // 排除当前进程(pgrep 通常不列自己,双保险)。
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            stalePids.push(pid);
          }
        }
      }
    } catch {
      // pgrep 不可用(部分容器/Windows)→ 跳过进程清理,仅清目录。
    }

    // kill 前逐个校验:ps 确认命令行仍含特征串(pgrep 与 kill 之间 PID 可能被
    // 复用,复用进程不含特征串,不杀;ps 不可用时保守跳过该 pid)。
    const confirmed: number[] = [];
    for (const pid of stalePids) {
      try {
        const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
          encoding: "utf8",
        });
        const cmd = (ps.stdout ?? "").trim();
        const ports = profilePortsInCommand(cmd);
        if (ports.length === 0) continue;
        // 该 Chrome 的端口还有 RVA server 在监听 = 并行活跃实例,跳过。
        const alive = await Promise.all(ports.map((p) => this.portAlive(p)));
        if (alive.some(Boolean)) continue;
        confirmed.push(pid);
      } catch {
        /* ignore */
      }
    }

    if (confirmed.length) {
      log.info({ count: confirmed.length }, "清理上次残留的 headless Chrome");
    }
    for (const pid of confirmed) {
      // -pid 杀进程组(detached 启动时主进程是 leader,一杀覆盖全部 helper);
      // 非 leader 的 -pid 抛 ESRCH,回退单进程 kill 兜底。
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* ignore */
        }
      }
    }

    // SIGTERM 后短等再 SIGKILL 强杀,顺带清理 profile 目录(进程死后解锁)。
    // 异步化"等死"不阻塞本次 spawn;unref 避免阻止 Node 退出。
    setTimeout(() => {
      for (const pid of confirmed) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* ignore */
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
      void this.cleanStaleProfiles();
    }, 400).unref?.();
  }

  /** TCP 探测 127.0.0.1:port 是否有服务在监听(300ms 超时)。 */
  private portAlive(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (!Number.isInteger(port) || port <= 0) {
        resolve(false);
        return;
      }
      const sock = net.connect({ port, host: "127.0.0.1" });
      const done = (v: boolean) => {
        sock.destroy();
        resolve(v);
      };
      sock.setTimeout(300, () => done(false));
      sock.on("connect", () => done(true));
      sock.on("error", () => done(false));
    });
  }

  /**
   * 删除 tmpdir 里的孤儿 profile 目录:同样以端口活性判活跃——活跃实例的
   * server 在监听则目录正被使用,跳过(含本实例,server 必活)。
   */
  private async cleanStaleProfiles(): Promise<void> {
    try {
      const tmp = os.tmpdir();
      for (const name of readdirSync(tmp)) {
        if (!name.startsWith("rva-aec-profile-")) continue;
        const port = Number(name.slice("rva-aec-profile-".length));
        if (await this.portAlive(port)) continue;
        try {
          const clone = readFileSync(path.join(tmp, name, CLONE_MARKER), "utf8").trim();
          await removeCodeSignClone(clone);
        } catch {
          /* 没有标记(非 macOS / 查副本前就退出了):无副本可清 */
        }
        try {
          rmSync(path.join(tmp, name), { recursive: true, force: true });
        } catch {
          /* 被占用/权限等忽略,下次启动再清 */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

/**
 * 命令行里 RVA AEC Chrome 的 profile 端口(只认 --user-data-dir= 参数值)。
 * 空数组 = 不是我们拉起的 Chrome(PID 被复用,或只是路径里出现特征串的
 * 其它进程,如 `tail -f /tmp/rva-aec-profile-123/...`),不杀。
 */
export function profilePortsInCommand(cmd: string): number[] {
  return [...cmd.matchAll(/--user-data-dir=\S*rva-aec-profile-(\d+)/g)].map((m) => Number(m[1]));
}

/** Browser.close 的 CDP 请求 id(管道上只发这一条命令)。 */
const BROWSER_CLOSE_ID = 1;

/**
 * 只认 Chrome 的副本目录形状:.../X/<bundle id>.code_sign_clone/code_sign_clone.<后缀>。
 * 删除前的安全闸——标记文件内容或 lsof 输出异常时绝不 rm 别的路径。
 */
const CODE_SIGN_CLONE_RE = /^\/.+\/X\/[^/]+\.code_sign_clone\/code_sign_clone\.[A-Za-z0-9]+$/;

/** macOS 上所有 Chrome 系浏览器的 code_sign_clone 副本(位于 $TMPDIR 同级的 X 目录)。 */
function listCodeSignClones(): string[] {
  if (process.platform !== "darwin") return [];
  const xDir = path.resolve(os.tmpdir(), "..", "X");
  const out: string[] = [];
  try {
    for (const bundle of readdirSync(xDir)) {
      if (!bundle.endsWith(".code_sign_clone")) continue;
      try {
        for (const name of readdirSync(path.join(xDir, bundle))) {
          out.push(path.join(xDir, bundle, name));
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 无 X 目录 */
  }
  return out;
}

/** 启动前后副本列表的差:恰好新增一个且形状合法才返回。 */
export function newCodeSignClone(before: string[], after: string[]): string | undefined {
  const added = after.filter((p) => !before.includes(p));
  return added.length === 1 && CODE_SIGN_CLONE_RE.test(added[0]) ? added[0] : undefined;
}

/** 删除一个 code_sign_clone 副本;形状不符的路径一律不动。 */
export async function removeCodeSignClone(dir: string): Promise<boolean> {
  // 正常关闭后 Chrome 已自删,标记文件还在:不存在就不记日志。
  if (!CODE_SIGN_CLONE_RE.test(dir) || !existsSync(dir)) return false;
  try {
    await rm(dir, { recursive: true, force: true });
    log.info({ dir: path.basename(dir) }, "已清理 Chrome code_sign_clone 副本");
    return true;
  } catch {
    return false;
  }
}
