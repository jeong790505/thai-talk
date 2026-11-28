// Gemini Live Translate (WebSocket) — 브라우저 단독, 서버 불필요
// 모델: gemini-3.5-live-translate-preview (음성 → 번역 음성 + 자막, 무료 등급 있음)
const WS_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_MODEL = "gemini-3.5-live-translate-preview";

// 마이크 → 16kHz 16bit PCM, 100ms 단위 (기기 샘플레이트와 무관)
const WORKLET = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; this.ratio = sampleRate / 16000; this.pos = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (; this.pos < ch.length; this.pos += this.ratio) this.buf.push(ch[Math.floor(this.pos)]);
    this.pos -= ch.length;
    if (this.buf.length >= 1600) {
      const out = new Int16Array(this.buf.length);
      let peak = 0;
      for (let i = 0; i < this.buf.length; i++) {
        const s = Math.max(-1, Math.min(1, this.buf[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        peak = Math.max(peak, Math.abs(s));
      }
      this.port.postMessage({ pcm: out.buffer, peak }, [out.buffer]);
      this.buf = [];
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);`;

export function b64FromBuf(buf) {
  const bytes = new Uint8Array(buf); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function bufFromB64(b64) {
  const s = atob(b64); const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes.buffer;
}
const SILENCE_100MS = b64FromBuf(new Int16Array(1600).buffer);

// 16bit PCM(base64)이 사실상 무음인지 (최대 진폭 < 400/32768)
function isSilent(b64) {
  const s = atob(b64);
  for (let i = 0; i + 1 < s.length; i += 2) {
    let v = s.charCodeAt(i) | (s.charCodeAt(i + 1) << 8);
    if (v & 0x8000) v -= 0x10000;
    if (v > 400 || v < -400) return false;
  }
  return true;
}

export async function testKey(key, model = DEFAULT_MODEL) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}?key=${encodeURIComponent(key)}`);
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  const msg = data?.error?.message || `HTTP ${res.status}`;
  if (res.status === 400 || res.status === 403) throw new Error("API 키가 올바르지 않거나 권한이 없어요. (" + msg + ")");
  if (res.status === 404) throw new Error(`모델 "${model}"을 찾을 수 없어요. 설정에서 모델 이름을 확인해 주세요.`);
  if (res.status === 429) throw new Error("무료 사용량 한도에 걸렸어요. 잠시 후 다시 해주세요.");
  throw new Error(msg);
}

// ---------- 오디오 (마이크 + 재생) : 반드시 사용자 탭 안에서 init ----------
export class Audio {
  constructor() { this.playing = new Set(); this.nextTime = 0; this.lastEnd = 0; this.onChunk = null; this.onLevel = null; }

  async init() {
    if (this.ctx) { if (this.ctx.state !== "running") await this.ctx.resume(); return; }
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await this.ctx.resume();
    this.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    await this.ctx.audioWorklet.addModule(url);
    const src = this.ctx.createMediaStreamSource(this.mic);
    this.node = new AudioWorkletNode(this.ctx, "pcm-capture");
    this.node.port.onmessage = (e) => { this.onLevel?.(e.data.peak); this.onChunk?.(e.data.pcm); };
    src.connect(this.node);
    const mute = this.ctx.createGain(); mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);
  }

  // 스피커 소리가 마이크로 다시 들어가 재번역되는 것 방지용
  get busy() { return !!this.ctx && this.ctx.currentTime < this.lastEnd + 0.45 + Math.min(this.ctx.outputLatency || 0, 0.6); }

  play(b64, rate = 24000) {
    if (!this.ctx) return;
    const pcm = new Int16Array(bufFromB64(b64));
    if (!pcm.length) return;
    const buf = this.ctx.createBuffer(1, pcm.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
    const src = this.ctx.createBufferSource();
    src.buffer = buf; src.connect(this.ctx.destination);
    const start = Math.max(this.ctx.currentTime + 0.04, this.nextTime);
    src.start(start);
    this.nextTime = start + buf.duration; this.lastEnd = this.nextTime;
    this.playing.add(src);
    src.onended = () => this.playing.delete(src);
  }

  stop() {
    for (const s of this.playing) { try { s.stop(); } catch {} }
    this.playing.clear(); this.nextTime = 0; this.lastEnd = 0;
  }
}

/**
 * 한 방향 번역 세션 (targetLanguageCode 고정). 들어온 말이 이미 목표 언어면 조용히 무시(echo=false).
 * cb: { onInput(text, lang), onOutput(text), onAudio(b64, rate), onTurnDone(), onClose(reason) }
 */
export class TranslateSession {
  constructor({ key, model, target, instructions }, cb) {
    Object.assign(this, { key, model: model || DEFAULT_MODEL, target, instructions, cb });
    this.ws = null; this.ready = false; this.pending = []; this.connecting = null;
  }

  get open() { return this.ready && this.ws?.readyState === 1; }

  connect() {
    if (this.open) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.ready = false;
    this.connecting = new Promise((resolve, reject) => {
      const ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(this.key)}`);
      this.ws = ws;
      let settled = false;
      ws.onopen = () => {
        const setup = {
          model: `models/${this.model}`,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          generationConfig: {
            responseModalities: ["AUDIO"],
            translationConfig: { targetLanguageCode: this.target, echoTargetLanguage: false },
          },
        };
        if (this.instructions) setup.systemInstruction = { parts: [{ text: this.instructions }] };
        ws.send(JSON.stringify({ setup }));
      };
      ws.onmessage = async (ev) => {
        const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
        let msg; try { msg = JSON.parse(text); } catch { return; }
        if (msg.setupComplete) {
          this.ready = true;
          // 연결되는 동안 쌓인 음성 전송
          for (const c of this.pending.splice(0)) this._sendB64(c);
          if (!settled) { settled = true; this.connecting = null; resolve(); }
        }
        this.handle(msg);
      };
      ws.onerror = () => {};
      ws.onclose = (e) => {
        this.ready = false;
        if (ws !== this.ws) return;
        this.connecting = null;
        if (!settled) { settled = true; reject(new Error(closeReason(e))); return; }
        this.cb.onClose?.(closeReason(e));
      };
    });
    return this.connecting;
  }

  handle(msg) {
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.inputTranscription?.text) this.cb.onInput?.(sc.inputTranscription.text, sc.inputTranscription.languageCode || "");
    if (sc.outputTranscription?.text) this.cb.onOutput?.(sc.outputTranscription.text);
    for (const part of sc.modelTurn?.parts || []) {
      if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
        // 번역 모델은 말이 없을 때도 무음 오디오를 계속 보낸다 → 무음 조각은 버림
        // (안 버리면 재생이 끝나지 않아 자동 모드 마이크가 영원히 닫히고, 빈 말풍선이 생김)
        if (isSilent(part.inlineData.data)) continue;
        const rate = Number((part.inlineData.mimeType.match(/rate=(\d+)/) || [])[1]) || 24000;
        this.cb.onAudio?.(part.inlineData.data, rate);
      }
    }
    if (sc.turnComplete) this.cb.onTurnDone?.();
  }

  _sendB64(b64) {
    this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64, mimeType: "audio/pcm;rate=16000" } } }));
  }

  send(pcm) {
    this.cancelFlush();
    const b64 = b64FromBuf(pcm);
    if (this.open) return this._sendB64(b64);
    this.pending.push(b64);
    if (this.pending.length > 80) this.pending.shift(); // 연결 중엔 최근 8초만 보관
    this.connect().catch(() => {});
  }

  // 말이 끝난 뒤: 모델은 1~2초 늦게 따라오며 번역하므로, 무음을 실시간으로 3초 더 보내야 마지막 문장까지 나온다
  // (audioStreamEnd나 무음 한꺼번에 보내기로는 마지막 문장이 사라짐 — 실제 API로 확인)
  flush(sec = 3) {
    this.cancelFlush();
    let n = sec * 10;
    this.flushTimer = setInterval(() => {
      if (n-- <= 0) return this.cancelFlush();
      if (this.open) this._sendB64(SILENCE_100MS); else this.pending.push(SILENCE_100MS);
    }, 100);
  }
  cancelFlush() { clearInterval(this.flushTimer); this.flushTimer = null; }

  close() { this.cancelFlush(); this.pending = []; const ws = this.ws; this.ws = null; this.ready = false; this.connecting = null; try { ws?.close(); } catch {} }
}

function closeReason(e) {
  const r = e?.reason || "";
  if (/api key/i.test(r)) return "API 키가 올바르지 않아요. (" + r + ")";
  if (/quota|rate|exhaust/i.test(r)) return "무료 사용량 한도에 걸렸어요. 잠시 후 다시 해주세요. (" + r + ")";
  if (/not found|not supported/i.test(r)) return "모델 이름을 확인해 주세요. (" + r + ")";
  return r ? `연결 종료: ${r}` : `연결이 끊겼어요 (code ${e?.code ?? "?"})`;
}
