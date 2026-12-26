// Browser-side assets served to the headless Chrome helper.
//
// 复用自 Step-Realtime-CLI extensions/realtime-aec/src/browser-assets.ts。
//
// The page does the whole AEC job via libwebrtc APM (getUserMedia
// echoCancellation):
//   - capture: getUserMedia → AudioWorklet → 24k mono int16 → WS → Node
//   - playback: WS PCM from Node → WebAudio → speaker (this is what makes the
//     echoCancellation work: the browser plays the far-end itself, so its APM
//     has an accurate render reference).
//
// PCM contract Node <-> browser: 48kHz (config AEC_SAMPLE_RATE), mono, signed 16-bit LE.
//
// 采样率说明:Chrome AudioContext 用 48kHz(匹配 macOS CoreAudio 原生,
// 避免 Chrome 内部实时重采样到硬件 48kHz 时质量劣化 — headless 下该
// 重采样会产生可闻杂音)。Stepfun ASR/TTS 用 24kHz,两者间用 Node 端
// 线性插值转换(零阶保持会引入 12kHz 高频镜像,已弃用)。

import { AEC_SAMPLE_RATE } from "../../config.js";

/** AudioWorklet that converts captured Float32 frames to Int16 and ships them
 *  to the main thread. Accumulates into ~40ms blocks (1920 samples @ 48kHz)
 *  before posting: the WebAudio render quantum is only 128 samples (~5ms),
 *  which is too small for the downstream VAD (silero/avr-vad needs larger
 *  blocks to produce frame probabilities). */
const CAPTURE_WORKLET = `
const CAP_BLOCK = 1920; // ~40ms @ 48kHz
class CapProc extends AudioWorkletProcessor {
  constructor() {
    super();
    this.acc = new Int16Array(CAP_BLOCK);
    this.pos = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        this.acc[this.pos++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.pos === CAP_BLOCK) {
          const out = this.acc;
          this.acc = new Int16Array(CAP_BLOCK);
          this.pos = 0;
          this.port.postMessage(out, [out.buffer]);
        }
      }
    }
    return true;
  }
}
registerProcessor("cap-proc", CapProc);
`;

/** AudioWorklet that plays Int16 PCM pushed from the main thread by pulling
 *  from an internal ring of queued frames. Keeps a small jitter buffer. */
const PLAYBACK_WORKLET = `
class PlayProc extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];      // Array<Float32Array>
    this.cur = null;
    this.curPos = 0;
    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg && msg.flush) {
        // barge-in: drop all queued + in-progress playback immediately
        this.queue = [];
        this.cur = null;
        this.curPos = 0;
        return;
      }
      const i16 = msg; // Int16Array
      const f = new Float32Array(i16.length);
      for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 0x8000;
      this.queue.push(f);
      // Backlog safety ceiling ONLY. The realtime backend delivers a whole
      // response's audio in a fast burst (far quicker than real-time playback),
      // so the queue legitimately holds many seconds of not-yet-played speech.
      // Dropping from the FRONT here discards audio that WILL be played → it
      // swallows words mid-response ("吞字"): a long reply whose spoken audio
      // exceeds this ceiling gets chopped. The 1s cap did it audibly; 30s still
      // clipped long coding explanations. Barge-in latency is handled by the
      // flush control message above, NOT by dropping frames, so this ceiling
      // exists only to bound memory against a runaway producer — set it well
      // beyond any real response (5min ≈ 58MB of Float32 @ 48kHz).
      const MAX_BACKLOG = ${AEC_SAMPLE_RATE} * 300; // ~5min; memory guard only
      let total = 0;
      for (const q of this.queue) total += q.length;
      while (total > MAX_BACKLOG && this.queue.length > 1) {
        total -= this.queue.shift().length;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (!this.cur || this.curPos >= this.cur.length) {
        this.cur = this.queue.shift() || null;
        this.curPos = 0;
      }
      out[i] = this.cur ? this.cur[this.curPos++] : 0;
    }
    return true;
  }
}
registerProcessor("play-proc", PlayProc);
`;

/** The page that wires capture + playback to a WebSocket on the given path.
 *  Binary WS messages: capture frames are sent Node-ward; the page treats
 *  incoming binary as playback PCM. JSON messages carry logs/control. */
export function buildPageHtml(): string {
  const cap = JSON.stringify(CAPTURE_WORKLET);
  const play = JSON.stringify(PLAYBACK_WORKLET);
  return `<!doctype html><meta charset="utf-8"><title>rva-aec</title><body>rva-aec helper<script>
(async () => {
  // 握手令牌由服务端注入页面 URL query:本机任意网页可跨源连
  // ws://127.0.0.1,无令牌的连接会被服务端拒绝。
  const token = new URLSearchParams(location.search).get("token") ?? "";
  const ws = new WebSocket("ws://127.0.0.1:" + location.port + "/aec?token=" + encodeURIComponent(token));
  ws.binaryType = "arraybuffer";
  const log = (m) => { try { ws.send(JSON.stringify({ log: String(m) })); } catch {} };
  await new Promise((r) => (ws.onopen = r));
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true,
               channelCount: 1, sampleRate: ${AEC_SAMPLE_RATE} },
    });
  } catch (e) { log("getUserMedia FAILED: " + e); return; }
  const ac = new AudioContext({ sampleRate: ${AEC_SAMPLE_RATE} });
  await ac.audioWorklet.addModule("data:text/javascript," + encodeURIComponent(${cap}));
  await ac.audioWorklet.addModule("data:text/javascript," + encodeURIComponent(${play}));

  // Capture: mic -> worklet -> WS (binary)
  const src = ac.createMediaStreamSource(stream);
  const capNode = new AudioWorkletNode(ac, "cap-proc");
  capNode.port.onmessage = (e) => { if (ws.readyState === 1) ws.send(e.data); };
  src.connect(capNode);

  // Playback: WS (binary) -> worklet -> speaker (far-end reference for AEC)
  const playNode = new AudioWorkletNode(ac, "play-proc");
  playNode.connect(ac.destination);
  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      // control message (JSON), e.g. {control:"flush"} on barge-in
      try {
        const o = JSON.parse(ev.data);
        if (o.control === "flush") playNode.port.postMessage({ flush: true });
      } catch {}
      return;
    }
    const i16 = new Int16Array(ev.data);
    playNode.port.postMessage(i16, [i16.buffer]);
  };

  const tr = stream.getAudioTracks()[0];
  log("aec ready @ " + ac.sampleRate + "Hz; ec=" + tr.getSettings().echoCancellation);
})();
</script></body>`;
}
