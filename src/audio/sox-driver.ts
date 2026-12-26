import { spawn, type ChildProcess } from "node:child_process";
import { platform } from "node:os";
import { SAMPLE_RATE, PLAYBACK_SAMPLE_RATE, CHANNELS, BIT_DEPTH } from "../config.js";
import type {
  AudioDriver,
  AudioCaptureHandle,
  AudioPlaybackHandle,
  AudioProbeResult,
} from "../types/audio.js";

type AudioCommand = { cmd: string; args: string[] };

type SoxAudioCommandOptions = {
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
};

function trimmedEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function resolveSoxAudioCommands(options: SoxAudioCommandOptions = {}): {
  capture: AudioCommand;
  playback: AudioCommand;
} {
  const currentPlatform = options.platform ?? platform();
  const env = options.env ?? process.env;

  if (currentPlatform === "win32") {
    throw new Error(
      "SoxAudioDriver is not supported on Windows; use BrowserAudioDriver instead.",
    );
  }

  if (currentPlatform === "darwin") {
    // 某些 sox 构建(conda/micromamba coreaudio 后端)无法用 `-d` 解析默认设备
    // ("no default audio device configured"),会静默录到空音。
    // RVA_SOX_INPUT_DEVICE 让用户固定一个 CoreAudio 设备名(如 "MacBook Pro麦克风")。
    // 未设置时回退 `-d`。
    const inputDevice = trimmedEnv(env, "RVA_SOX_INPUT_DEVICE");
    const outputDevice = trimmedEnv(env, "RVA_SOX_OUTPUT_DEVICE");
    const input = inputDevice ? ["-t", "coreaudio", inputDevice] : ["-d"];
    const output = outputDevice ? ["-t", "coreaudio", outputDevice] : ["-d"];
    return {
      capture: {
        cmd: "sox",
        args: [
          ...input,
          "-t",
          "raw",
          "-r",
          String(SAMPLE_RATE),
          "-e",
          "signed",
          "-b",
          String(BIT_DEPTH),
          "-c",
          String(CHANNELS),
          "-",
        ],
      },
      playback: {
        cmd: "sox",
        args: [
          "-t",
          "raw",
          "-r",
          String(PLAYBACK_SAMPLE_RATE),
          "-e",
          "signed",
          "-b",
          String(BIT_DEPTH),
          "-c",
          String(CHANNELS),
          "-",
          ...output,
        ],
      },
    };
  }

  return {
    capture: {
      cmd: "arecord",
      args: [
        "-f",
        "S16_LE",
        "-r",
        String(SAMPLE_RATE),
        "-c",
        String(CHANNELS),
        "-t",
        "raw",
        "-",
      ],
    },
    playback: {
      cmd: "aplay",
      args: [
        "-f",
        "S16_LE",
        "-r",
        String(PLAYBACK_SAMPLE_RATE),
        "-c",
        String(CHANNELS),
        "-t",
        "raw",
      ],
    },
  };
}

export class SoxAudioDriver implements AudioDriver {
  private processes: ChildProcess[] = [];

  startCapture(): AudioCaptureHandle {
    const { cmd, args } = resolveSoxAudioCommands().capture;
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    // proc error 无监听器会崩进程(spawn ENOENT 等)。
    // stdout 消费走下方 for await,管道断裂由循环自然吸收。
    proc.on("error", () => {});
    this.processes.push(proc);

    let stopped = false;
    const stream = (async function* () {
      const stdout = proc.stdout!;
      // 管道读取按可用字节切块,不保证 16-bit 采样对齐:奇数块若被下游截掉
      // 1 字节,之后的 PCM 全部高低字节错位成满幅噪声。
      // 余字节留到下一块拼上,保证每块都是整采样。
      let carry: Buffer | null = null;
      for await (const raw of stdout) {
        if (stopped) break;
        let chunk: Buffer = carry ? Buffer.concat([carry, raw as Buffer]) : (raw as Buffer);
        carry = null;
        if (chunk.length & 1) {
          carry = chunk.subarray(chunk.length - 1);
          chunk = chunk.subarray(0, chunk.length - 1);
        }
        if (chunk.length > 0) yield chunk;
      }
    })();

    return {
      stream,
      stop() {
        stopped = true;
        proc.kill("SIGTERM");
      },
    };
  }

  startPlayback(): AudioPlaybackHandle {
    const spawnPlayback = (): ChildProcess => {
      const { cmd, args } = resolveSoxAudioCommands().playback;
      const proc = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
      // 播放链路没有消费者循环:sox 外部死亡(macOS 切音频设备是日常场景)后
      // write() 的 EPIPE 是异步 error 事件,调用方 try/catch 捕不到,无监听器
      // 即 uncaught exception 崩进程——挂 no-op 监听,
      // 与 browser-audio-driver 对 chrome 的 once("error") 同款防御。
      proc.on("error", () => {});
      proc.stdin?.on("error", () => {});
      this.processes.push(proc);
      return proc;
    };

    // 可变,以便 flush() 能换入新 sox 而不留旧进程。旧实现用 Object.assign,
    // 会留下半拷贝的 ChildProcess 且可能让旧 sox 继续播放 → 音频重叠。
    let proc = spawnPlayback();

    return {
      write(pcm: Buffer) {
        if (!proc.killed && proc.stdin?.writable) {
          proc.stdin.write(pcm);
        }
      },
      flush() {
        const old = proc;
        proc = spawnPlayback();
        if (!old.killed) {
          old.stdin?.end();
          old.kill("SIGTERM");
        }
      },
      stop() {
        if (!proc.killed) {
          proc.stdin?.end();
          proc.kill("SIGTERM");
        }
      },
    };
  }

  async probe(): Promise<AudioProbeResult> {
    const captureCmd = resolveSoxAudioCommands().capture.cmd;
    const captureAvailable = await commandExists(captureCmd);
    const playbackCmd = resolveSoxAudioCommands().playback.cmd;
    const playbackAvailable = await commandExists(playbackCmd);
    return {
      captureAvailable,
      playbackAvailable,
      captureDevice: captureAvailable ? `${captureCmd} (default)` : undefined,
      playbackDevice: playbackAvailable
        ? `${playbackCmd} (default)`
        : undefined,
    };
  }

  async dispose(): Promise<void> {
    for (const proc of this.processes) {
      if (!proc.killed) proc.kill("SIGTERM");
    }
    this.processes = [];
  }
}

async function commandExists(cmd: string): Promise<boolean> {
  const which = platform() === "win32" ? "where" : "which";
  return new Promise((resolve) => {
    const proc = spawn(which, [cmd], { stdio: "ignore" });
    proc.on("close", (code) => resolve(code === 0));
    proc.on("error", () => resolve(false));
  });
}
