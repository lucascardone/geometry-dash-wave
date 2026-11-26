const { spawn, spawnSync } = require("child_process");
const { EventEmitter } = require("events");
const { hostEnv, hostCommand, sandboxName } = require("./host");

// ─── Config de análisis (equivalente al AnalyserNode del prototipo) ───
const SAMPLE_RATE = 22050;
const FFT_SIZE = 1024; // 22050/1024 ≈ 21.5 Hz por bin
const HOP = 512;       // ~23ms entre frames → ~43 frames/s
const BINS_OUT = 128;  // mandamos hasta ~2.7 kHz al webview
const SMOOTHING = 0.8;
const MIN_DB = -100;
const MAX_DB = -30;

// ─── Onsets ───
// El bombo (graves) da la fuerza de cada golpe y los golpes "sueltos" mientras no hay tempo.
// Para el tempo usamos el flux de todo el espectro por bandas: bombo, redoblante/voces y hi-hats.
// Solo con los graves, un rock a 170 con bombo en 1 y 3 se detectaba a 85.
const KICK_LOW = 2;       // ~43 Hz
const KICK_HIGH = 12;     // ~260 Hz
const PUNCH_HIGH = 7;     // ~150 Hz: graves para la curva de golpes en energía lineal
const BANDS = [[2, 12, 1.6], [13, 93, 1], [94, 232, 0.6]]; // [desde, hasta, peso]: graves, medios (hasta 2 kHz), agudos (hasta 5 kHz)
const MAX_BIN = 232;
const FLUX_HISTORY = 43;  // ~1s para el umbral adaptativo
const BEAT_COOLDOWN = 200; // ms
const MIN_FLUX = 1.5;

// ─── Tempo (autocorrelación del flux), grilla de beats e intensidad ───
const FPS = SAMPLE_RATE / HOP;   // ~43 frames/s
const FRAME_MS = 1000 / FPS;
const TEMPO_WINDOW = 512;        // ~12s de flux
const TEMPO_EVERY = 22;          // recalculamos ~2 veces por segundo
const TEMPO_MIN_FRAMES = Math.round(FPS * 3);
const MIN_BPM = 60;
const MAX_BPM = 190;
// Cuánto pulso (sin hi-hats) tiene que haber en la mitad del período, comparado con el período,
// para quedarnos con el doble de BPM. Más exigente cuanto más rápido quedaría.
const upRatio = (bpm) => (bpm <= 100 ? 0.6 : bpm <= 150 ? 0.8 : 0.85);
const SLOW_BPM = 90;             // por debajo, si hay pulso en la mitad del período → half-time, contamos al doble
const HALF_TIME_RATIO = 0.45;
const BAR_WEIGHT = 4;            // en el chequeo de compás, cuánto pesa la repetición de 4 beats frente a la de 2
const BAR_OVERRIDE = 1.15;       // cuánto mejor tiene que explicar el compás para pisar al estimado
const NOV_LOW = 3, NOV_HIGH = 60; // ~65 Hz – 1,3 kHz: donde se oyen los cambios de acorde y de nota del bajo
const NOV_SEG = 9;               // compara el espectro medio de ~0,2 s después contra ~0,2 s antes
const NOV_BINS = NOV_HIGH - NOV_LOW + 1;
const NOV_WEIGHT = 2;            // peso del cambio armónico (desempata entre el 1 y el 3)
const SNARE_KICK_SUB = 1.5;      // cuánto del golpe de graves se le resta a la curva de redoblante
const ALL_WEIGHT = 0.3;          // cualquier golpe en los 4 beats
const SNARE_CONTRAST = 0.25;    // cuánto resta un golpe de medios en 1 y 3 al backbeat
const HALF_WEIGHT = 1.6;         // redoblante solo en el 3 (half-time: dubstep, phonk)
const KICK3_WEIGHT = 0.8;        // bombo en el 3
const BAR_VOTES = 3;             // ~1,5 s seguidos marcando otro 1 para moverlo
const PHASE_DELAY_MS = 20;       // los picos de la envolvente llegan un poco después del golpe
const PHASE_HYSTERESIS = 1.08;   // la fase nueva tiene que puntuar 8% más que la actual para saltar
const PHASE_JUMP = 1.25;         // …y 25% más si el salto es de más de un cuarto de beat
const BPM_TOLERANCE = 0.04;      // ±4% = mismo tempo (se suaviza); más que eso necesita votos
const BPM_VOTES = 4;             // ~2 s seguidos con otro tempo para cambiarlo
const PHASE_SPAN = Math.round(FPS * 6); // la fase se calcula con los últimos ~6 s
const PLL_GAIN = 0.35;           // cuánto corregimos la grilla hacia la fase medida en cada cálculo
const LEAD_MS = 50;              // mandamos el beat un poco antes: compensa el retardo de captura y del análisis
const SILENCE_RMS = 0.004;
const SILENCE_RESET_MS = 800;    // silencio así de largo = terminó la canción
const LOUD_FAST = 1 - 1 / (FPS * 0.1);  // EMA ~0.1s (para detectar silencios)
const LOUD_SHORT = 1 - 1 / (FPS * 1.5); // EMA ~1.5s
const LOUD_LONG = 1 - 1 / (FPS * 20);   // EMA ~20s
const DENSITY_WINDOW = 4000;     // ms para medir golpes por segundo

// ─── Secciones: breakdown, build-up, drop ───
const ema = (sec) => 1 - 1 / (FPS * sec);
const BASS_FAST = ema(0.25), BASS_SLOW = ema(1.5), BASS_LONG = ema(25);
const HIGH_SLOW = ema(1);
const BREAK_RATIO = 0.35;        // graves (1,5 s) por debajo de esto × el promedio del tema = breakdown
const LOW_BASS = 0.6;            // graves bajos: condición para build-up
const RISE_RATIO = 1.3;          // agudos subiendo así en ~2 s = build-up (riser)
const RISE_HOLD = 1.5;          // s que tiene que sostenerse la subida
const ROLL_RATE = 5;             // golpes de medios por segundo = redoble de build-up
const DROP_JUMP = 2.5;           // los graves saltan así sobre el mínimo reciente…
const DROP_LEVEL = 0.75;         // …y llegan al menos a esto × el promedio = drop
const SECTION_MIN_MS = 1200;     // una sección dura al menos esto antes de cambiar (salvo el drop)
const DROP_MIN_BEATS = 32;       // el drop dura al menos 8 compases

function hasCommand(cmd) {
  const [c, a] = hostCommand("sh", ["-c", `command -v ${cmd}`]);
  return spawnSync(c, a, { env: hostEnv(), timeout: 3000 }).status === 0;
}

function defaultCommand() {
  if (hasCommand("pw-record")) {
    return ["pw-record", ["-P", "{ stream.capture.sink=true }", "--rate", String(SAMPLE_RATE),
      "--channels", "1", "--format", "s16", "-"]];
  }
  if (hasCommand("parec")) {
    return ["parec", ["--device=@DEFAULT_MONITOR@", `--rate=${SAMPLE_RATE}`, "--channels=1",
      "--format=s16le", "--raw"]];
  }
  return null;
}

// FFT radix-2 iterativa, in-place
function makeFFT(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const k = j * step;
          const a = i + j, b = a + half;
          const tre = re[b] * cos[k] + im[b] * sin[k];
          const tim = -re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tre; im[b] = im[a] - tim;
          re[a] += tre; im[a] += tim;
        }
      }
    }
  };
}

const toByte = (mag) => {
  const v = ((20 * Math.log10(mag + 1e-12) - MIN_DB) / (MAX_DB - MIN_DB)) * 255;
  return v < 0 ? 0 : v > 255 ? 255 : v;
};

/**
 * Captura el audio del sistema (monitor de la salida por defecto) y emite:
 * - 'frame': Uint8Array de magnitudes por bin (0..255, igual que AnalyserNode.getByteFrequencyData)
 * - 'beat': { strength (0..1), offset (ms hasta el beat; negativo = ya pasó) }. Con tempo, los beats
 *   salen de una grilla que sigue la fase de la canción; sin tempo, son los golpes del bombo.
 * - 'tempo': { bpm, intensity, density } ~2 veces por segundo
 * - 'song': empezó otra canción (después de un silencio)
 * - 'status': { ok, message }
 */
class AudioCapture extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.fft = makeFFT(FFT_SIZE);
    this.window = new Float64Array(FFT_SIZE);
    for (let i = 0; i < FFT_SIZE; i++) {
      this.window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
    }
    this.ring = new Float64Array(FFT_SIZE);
    this.ringPos = 0;
    this.sinceHop = 0;
    this.smoothed = new Float64Array(BINS_OUT);
    this.re = new Float64Array(FFT_SIZE);
    this.im = new Float64Array(FFT_SIZE);
    this.leftover = null;
    this.sensitivity = 1.5;
    this.prevRaw = new Float64Array(MAX_BIN + 1);
    this.fluxHistory = new Float64Array(FLUX_HISTORY);
    this.fluxIdx = 0;
    this.prevFlux = 0;
    this.time = 0;
    this.lastBeat = -Infinity;
    this.onsets = [];
    this.envHistory = new Float64Array(FLUX_HISTORY);
    this.envIdx = 0;
    this.tempoBuf = new Float64Array(TEMPO_WINDOW);
    this.bodyBuf = new Float64Array(TEMPO_WINDOW); // igual pero sin agudos (bombo + redoblante/voces)
    this.punchBuf = new Float64Array(TEMPO_WINDOW); // subidas de energía lineal en graves: el bombo manda
    this.prevLow = 0;
    this.specBuf = new Float32Array(TEMPO_WINDOW * NOV_BINS); // espectro en dB (para el cambio armónico)
    this.snareBuf = new Float64Array(TEMPO_WINDOW); // flux de medios (redoblante, clap)
    this.loudFast = 0;
    this.loudShort = 0;
    this.loudLong = 0;
    this.silentSince = null;
    this.pending = [];
    this.resetTempo();
    this._resetSections();
  }

  _resetSections() {
    this.bassFast = 0;
    this.bassSlow = 0;
    this.bassLong = 0;
    this.bassFrames = 0;
    this.bassMinHist = [];   // mínimo de graves (lento) por ~0,25 s, últimos ~3 s
    this.highSlow = 0;
    this.highHist = [];      // agudos (lento) cada ~0,25 s, últimos ~3 s
    this.midOnsets = [];     // golpes de medios (redobles)
    this.midPrev = 0;
    this.midMean = 0;
    this.section = "normal";
    this.sectionSince = this.time;
    this.dropBeats = 0;
    this.lastBeatTime = null;
  }

  // Olvida el tempo (otra canción): la grilla se apaga hasta volver a medirlo
  resetTempo() {
    this.tempoBuf.fill(0);
    this.bodyBuf.fill(0);
    this.punchBuf.fill(0);
    this.specBuf.fill(0);
    this.snareBuf.fill(0);
    this.barPos = 0;      // posición en el compás (0 = el 1) del beat que se va a emitir en nextBeat
    this.barVotes = 0;
    this.barCandidate = -1;
    this.barAnchored = false;
    this.jumpVotes = 0;
    this.beatCount = 0;
    this.tempoPos = 0;
    this.tempoFrames = 0;
    this.bpm = 0;
    this.bpmCandidate = 0;
    this.bpmVotes = 0;
    this.nextBeat = null; // ms (en this.time) del próximo beat de la grilla; null = sin grilla
  }

  start(customCommand) {
    if (this.proc) return;
    let cmd;
    if (customCommand && customCommand.trim()) {
      cmd = hostCommand("sh", ["-c", customCommand]);
    } else {
      cmd = defaultCommand();
      if (cmd) cmd = hostCommand(cmd[0], cmd[1]);
    }
    if (!cmd) {
      const sb = sandboxName();
      this.emit("status", { ok: false, message: "No encontré pw-record ni parec para capturar audio" +
        (sb ? ` (VS Code corre en ${sb})` : "") });
      return;
    }

    const proc = spawn(cmd[0], cmd[1], { stdio: ["ignore", "pipe", "pipe"], env: hostEnv() });
    this.proc = proc;
    let stderr = "";
    proc.stdout.on("data", (buf) => this._onData(buf));
    proc.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-500); });
    proc.on("error", (err) => {
      this.emit("status", { ok: false, message: `Error de captura: ${err.message}` });
    });
    proc.on("exit", (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
        if (signal !== "SIGTERM") {
          this.emit("status", { ok: false, message: `La captura terminó (${code ?? signal}) ${stderr.trim()}` });
        }
      }
    });
    this.emit("status", { ok: true, message: `Capturando audio del sistema (${cmd[1][0] === "--host" ? cmd[1][1] : cmd[0]})` });
  }

  stop() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    p.kill("SIGTERM");
  }

  _onData(buf) {
    if (this.leftover) {
      buf = Buffer.concat([this.leftover, buf]);
      this.leftover = null;
    }
    const n = buf.length >> 1;
    if (buf.length & 1) this.leftover = buf.subarray(buf.length - 1);
    for (let i = 0; i < n; i++) {
      this.ring[this.ringPos] = buf.readInt16LE(i * 2) / 32768;
      this.ringPos = (this.ringPos + 1) % FFT_SIZE;
      if (++this.sinceHop >= HOP) {
        this.sinceHop = 0;
        this._analyse();
      }
    }
    // Los datos llegan en bloques: los beats se mandan al final, con su distancia al último frame
    // (≈ ahora), así el webview los ubica bien en el tiempo aunque se hayan procesado de golpe.
    for (const b of this.pending) {
      const beat = { strength: b.strength, offset: b.time - this.time };
      if (b.index !== undefined) beat.index = b.index; // 0 = el 1 del compás (solo con grilla)
      this.emit("beat", beat);
    }
    this.pending.length = 0;
  }

  _analyse() {
    const { re, im, ring, window: w } = this;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = ring[(this.ringPos + i) % FFT_SIZE] * w[i];
      im[i] = 0;
    }
    let energy = 0;
    for (let i = 0; i < FFT_SIZE; i++) energy += ring[i] * ring[i];
    const rms = Math.sqrt(energy / FFT_SIZE);
    this.fft(re, im);
    const out = new Uint8Array(BINS_OUT);
    const bandFlux = new Float64Array(BANDS.length);
    let kick = 0, low = 0, high = 0;
    for (let k = 0; k <= MAX_BIN; k++) {
      const mag = Math.hypot(re[k], im[k]) / FFT_SIZE;
      if (k >= 1 && k <= PUNCH_HIGH) low += mag * mag;
      if (k >= BANDS[2][0]) high += mag * mag;
      const raw = toByte(mag);
      if (k >= NOV_LOW && k <= NOV_HIGH) this.specBuf[this.tempoPos * NOV_BINS + k - NOV_LOW] = raw;
      const d = Math.max(0, raw - this.prevRaw[k]);
      this.prevRaw[k] = raw;
      if (k >= KICK_LOW && k <= KICK_HIGH) kick += d;
      for (let b = 0; b < BANDS.length; b++) if (k >= BANDS[b][0] && k <= BANDS[b][1]) bandFlux[b] += d;
      if (k < BINS_OUT) {
        this.smoothed[k] = SMOOTHING * this.smoothed[k] + (1 - SMOOTHING) * mag;
        out[k] = toByte(this.smoothed[k]);
      }
    }
    kick /= KICK_HIGH - KICK_LOW + 1;
    // envolvente de onsets: promedio pesado de las bandas (cada una normalizada por su ancho)
    let env = 0, wsum = 0, body = 0, bsum = 0;
    BANDS.forEach(([lo, hi, wt], b) => {
      const v = (wt * bandFlux[b]) / (hi - lo + 1);
      env += v; wsum += wt;
      if (b < 2) { body += v; bsum += wt; }
    });
    env /= wsum;
    body /= bsum;
    // solo medios: con agudos, los hi-hats en corcheas cuentan como redoblante a contratiempo
    this.snareBuf[this.tempoPos] = bandFlux[1] / (BANDS[1][1] - BANDS[1][0] + 1);

    // En escala lineal (no dB) el bombo pesa mucho más que un bajo a contratiempo: sirve para la fase
    const punch = Math.max(0, Math.sqrt(low) - Math.sqrt(this.prevLow));
    this.prevLow = low;
    this.punchBuf[this.tempoPos] = punch;

    this.time += FRAME_MS;
    this._detectBeat(kick);
    this._sections(Math.sqrt(low), Math.sqrt(high), bandFlux[1] / (BANDS[1][1] - BANDS[1][0] + 1));
    this._trackTempo(env, body, rms);
    this._clock(env);
    this.emit("frame", out);
  }

  _trackTempo(env, body, rms) {
    this.tempoBuf[this.tempoPos] = env;
    this.bodyBuf[this.tempoPos] = body;
    this.tempoPos = (this.tempoPos + 1) % TEMPO_WINDOW;
    this.envHistory[this.envIdx++ % FLUX_HISTORY] = env;
    this.loudFast = LOUD_FAST * this.loudFast + (1 - LOUD_FAST) * rms;
    this.loudShort = LOUD_SHORT * this.loudShort + (1 - LOUD_SHORT) * rms;
    // al principio promediamos todo lo escuchado, después ~20s
    const longAlpha = Math.max(1 - LOUD_LONG, 1 / (this.tempoFrames + 1));
    this.loudLong += longAlpha * (rms - this.loudLong);

    // Silencio largo = se terminó la canción: olvidamos el tempo y avisamos cuando arranque otra
    if (this.loudFast < SILENCE_RMS) {
      if (this.silentSince === null) this.silentSince = this.time;
      if (this.time - this.silentSince >= SILENCE_RESET_MS && this.tempoFrames) {
        this.resetTempo();
        this.loudShort = 0;
        this._resetSections();
        this.emit("tempo", { bpm: 0, intensity: 0, density: 0, energy: 0, section: "normal", progress: 0 });
      }
      return;
    }
    if (this.silentSince !== null) {
      if (this.time - this.silentSince >= SILENCE_RESET_MS) this.emit("song");
      this.silentSince = null;
    }

    if (++this.tempoFrames % TEMPO_EVERY) return;
    // intensidad: parte actual vs el promedio del tema (1 = normal)
    const intensity = this.loudLong > 1e-4 ? Math.min(2, this.loudShort / this.loudLong) : 0;
    this.onsets = this.onsets.filter((t) => this.time - t < DENSITY_WINDOW);
    const density = (this.onsets.length * 1000) / DENSITY_WINDOW;
    // energía de la parte actual 0..1 (graves y volumen frente al promedio del tema)
    const bassRel = this.bassLong > 1e-6 ? this.bassSlow / this.bassLong : 1;
    const energy = Math.max(0, Math.min(1, 0.5 * (intensity - 0.6) + 0.5 * (bassRel - 0.4)));

    const n = Math.min(this.tempoFrames, TEMPO_WINDOW);
    if (n >= TEMPO_MIN_FRAMES) {
      const y = this._onsetCurve(this.tempoBuf, n);
      const yb = this._onsetCurve(this.bodyBuf, n);
      const bpm = estimateTempo(y, yb);
      if (bpm) {
        const kick = norm(this._onsetCurve(this.punchBuf, n));
        const snare = norm(this._onsetCurve(this.snareBuf, n));
        // lo que suena en medios justo con un golpe de graves suele ser el armónico del bombo/808/bajo,
        // no un redoblante: se lo restamos
        for (let i = 0; i < n; i++) snare[i] = Math.max(0, snare[i] - SNARE_KICK_SUB * kick[i]);
        this._updateBpm(bpm, { all: norm(yb), kick, snare, nov: norm(this._novelty(n)) });
      }
    }
    this.emit("tempo", { bpm: this.bpm, intensity, density, energy, section: this.section, progress: this._progress() });
  }

  // Últimos n frames de la envolvente en orden, sin la media local (~0,4 s) y rectificados:
  // quedan solo los picos (los golpes)
  _onsetCurve(buf, n) {
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = buf[(this.tempoPos - n + i + TEMPO_WINDOW) % TEMPO_WINDOW];
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + x[i];
    const r = new Float64Array(n);
    const half = 8;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
      r[i] = Math.max(0, x[i] - (pre[b] - pre[a]) / (b - a));
    }
    // Ensanchamos cada pico (±2 frames): el período casi nunca es un número entero de frames y,
    // con picos de 1 frame, la autocorrelación del período real se reparte entre dos lags y pierde.
    const y = new Float64Array(n);
    const K = [1, 2, 3, 2, 1];
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = -2; j <= 2; j++) if (i + j >= 0 && i + j < n) s += K[j + 2] * r[i + j];
      y[i] = s / 9;
    }
    return y;
  }

  // Cambio armónico por frame: espectro medio de los NOV_SEG frames siguientes contra los anteriores.
  // Un golpe suelto apenas lo mueve (dura poco frente a la ventana); un acorde o una nota de bajo nueva sí.
  _novelty(n) {
    const out = new Float64Array(n);
    const W = NOV_SEG;
    if (n < 2 * W + 1) return out;
    const pre = new Float64Array((n + 1) * NOV_BINS); // sumas acumuladas por bin
    for (let i = 0; i < n; i++) {
      const src = ((this.tempoPos - n + i + TEMPO_WINDOW) % TEMPO_WINDOW) * NOV_BINS;
      for (let b = 0; b < NOV_BINS; b++) pre[(i + 1) * NOV_BINS + b] = pre[i * NOV_BINS + b] + this.specBuf[src + b];
    }
    for (let i = W; i + W <= n; i++) {
      let d = 0;
      for (let b = 0; b < NOV_BINS; b++) {
        const before = pre[i * NOV_BINS + b] - pre[(i - W) * NOV_BINS + b];
        const after = pre[(i + W) * NOV_BINS + b] - pre[i * NOV_BINS + b];
        d += Math.abs(after - before);
      }
      out[i] = d / (W * NOV_BINS);
    }
    return out;
  }

  // Suaviza el BPM; un cambio grande (otra canción o un error de octava corregido) tiene que repetirse
  _updateBpm(bpm, curves) {
    if (!(bpm >= MIN_BPM * 0.9 && bpm <= MAX_BPM * 1.1)) return;
    const same = (a, b) => Math.abs(a - b) <= b * BPM_TOLERANCE;
    let reset = false;
    if (!this.bpm || same(bpm, this.bpm)) {
      this.bpm = this.bpm ? 0.75 * this.bpm + 0.25 * bpm : bpm;
      this.bpmVotes = 0;
      reset = !this.nextBeat;
    } else if (same(bpm, this.bpmCandidate)) {
      this.bpmCandidate = 0.5 * (this.bpmCandidate + bpm);
      if (++this.bpmVotes >= BPM_VOTES) {
        this.bpm = this.bpmCandidate;
        this.bpmVotes = 0;
        reset = true;
      }
    } else {
      this.bpmCandidate = bpm;
      this.bpmVotes = 1;
    }
    this._syncPhase(curves, reset);
  }

  // Busca dónde cae el 1 del compás con una plantilla de batería, plegando las curvas cada 4 beats:
  // bombo en el 1 (y algo en el 3), redoblante/clap en 2 y 4 (o en el 3 si es half-time, como en
  // dubstep y phonk), algo de golpe en los 4 beats y el cambio armónico del 1 para desempatar.
  // Así la grilla no se engancha a un bombo o un 808 a contratiempo (DnB, dubstep, phonk), y de
  // paso sabemos qué número es cada beat en el compás.
  _syncPhase(curves, reset) {
    const P = (60 * FPS) / this.bpm; // frames por beat
    if (!(P >= 5 && P <= 60)) return;
    const { all, kick, snare, nov } = curves;
    const n = all.length;
    const bar = 4 * P;
    const span = Math.min(n, Math.max(PHASE_SPAN, Math.ceil(bar * 3)));
    const at = (c, pos) => {
      const i = Math.floor(pos), f = pos - i;
      return i < 0 || i + 1 >= n ? 0 : c[i] * (1 - f) + c[i + 1] * f;
    };
    const novAt = (pos) => Math.max(at(nov, pos - 2), at(nov, pos), at(nov, pos + 2));
    // puntaje de un 1 candidato a d frames del final; con nov = false no mira el cambio armónico
    // (solo compases completos y promediado: si no, un candidato con un compás a medio terminar
    // o con un compás más en la ventana gana o pierde por la cantidad de datos, no por el ritmo)
    const score = (d, withNov) => {
      let s = 0, wsum = 0;
      for (let k = 0; d + k * bar < span; k++) {
        const p0 = n - 1 - d - k * bar; // un 1 candidato, k compases atrás
        if (p0 + 3 * P > n - 1 || p0 < 0) continue;
        const b = (j) => p0 + j * P;
        // contraste: redoblante en 2 y 4 (o en 3) más que en los otros
        const s0 = at(snare, b(0)), s1 = at(snare, b(1)), s2 = at(snare, b(2)), s3 = at(snare, b(3));
        const back = Math.max(0, s1 + s3 - SNARE_CONTRAST * (s0 + s2));
        const half = HALF_WEIGHT * Math.max(0, s2 - (SNARE_CONTRAST * (s0 + s1 + s3)) / 1.5);
        let v = at(kick, b(0)) + KICK3_WEIGHT * at(kick, b(2)) + Math.max(back, half)
          + ALL_WEIGHT * (at(all, b(0)) + at(all, b(1)) + at(all, b(2)) + at(all, b(3)));
        if (withNov) v += NOV_WEIGHT * novAt(b(0));
        const w = 1 - (0.5 * k * bar) / span; // un poco más de peso a lo reciente
        s += v * w;
        wsum += w;
      }
      return wsum ? s / wsum : 0;
    };
    // 1) la fase del beat, solo con la batería (el cambio armónico llega con retraso y la correría)
    let best = 0, bestScore = -1;
    for (let d = 0; d < bar; d += 0.5) {
      const s = score(d, false);
      if (s > bestScore) { bestScore = s; best = d; }
    }
    // Histéresis: si la fase que ya tiene la grilla puntúa casi igual, nos quedamos cerca de ella
    // (afinando ±2 frames). Si no, la medición salta entre candidatos casi empatados y la grilla tiembla.
    if (!reset && this.nextBeat !== null) {
      const cur = ((((this.time - this.nextBeat + PHASE_DELAY_MS) / FRAME_MS + P) % P) + P) % P; // frames desde el último beat de la grilla
      let local = cur, localScore = -1;
      for (let j = 0; j < 4; j++) {
        for (let e = -2; e <= 2; e += 0.5) {
          const d = (((cur + j * P + e) % bar) + bar) % bar; // da la vuelta: cerca de 0 también es cerca de bar
          const sc = score(d, false);
          if (sc > localScore) { localScore = sc; local = d; }
        }
      }
      // un salto grande (cerca de medio beat: el error típico, engancharse al contratiempo) necesita
      // mucha más evidencia y repetirse dos veces seguidas
      let dist = Math.abs(((best - local) % P + P) % P);
      dist = Math.min(dist, P - dist);
      const big = dist > P / 4;
      const wins = bestScore >= localScore * (big ? PHASE_JUMP : PHASE_HYSTERESIS);
      if (wins && big && ++this.jumpVotes < 2) best = local;
      else if (!wins) { best = local; this.jumpVotes = 0; }
      else this.jumpVotes = 0;
    }
    // 2) cuál de los 4 beats es el 1, ahora sí sumando el cambio armónico
    const phi0 = best % P;
    let bestNov = -1;
    for (let j = 0; j < 4; j++) {
      const s = score(phi0 + j * P, true);
      if (s > bestNov) { bestNov = s; best = phi0 + j * P; }
    }
    if (bestScore <= 0) return;
    const period = P * FRAME_MS;
    const phi = best % P;                         // frames desde el último beat
    const lastIdx = Math.floor(best / P + 1e-9) % 4; // ese beat qué número es en el compás
    let next = this.time - phi * FRAME_MS + period - PHASE_DELAY_MS;
    let nextIdx = (lastIdx + 1) % 4;
    if (reset || this.nextBeat === null) {
      if (next < this.time - period * 0.25) {
        const m = Math.ceil((this.time - period * 0.25 - next) / period);
        next += m * period;
        nextIdx = (nextIdx + m) % 4;
      }
      this.nextBeat = next;
      this.barPos = nextIdx;
      this.barVotes = 0;
      return;
    }
    // En un breakdown (sin batería) la medición es ruido: la grilla sigue sola a tempo
    if (this.section === "breakdown") return;
    // error de fase en [-período/2, período/2]
    let err = (next - this.nextBeat) % period;
    if (err > period / 2) err -= period;
    if (err < -period / 2) err += period;
    // qué número del compás le corresponde al beat de this.nextBeat según esta medición
    const shift = Math.round((this.nextBeat + err - next) / period);
    const want = (((nextIdx + shift) % 4) + 4) % 4;
    this.nextBeat += PLL_GAIN * err;
    // en el build-up el redoble va en todos los tiempos: no sirve para saber cuál es el 1
    if (want === this.barPos || this.section === "buildup") { this.barVotes = 0; return; }
    if (want === this.barCandidate) {
      // después de un drop el 1 quedó anclado: hace falta mucha más evidencia para moverlo
      if (++this.barVotes >= (this.barAnchored ? BAR_VOTES * 4 : BAR_VOTES)) { this.barPos = want; this.barVotes = 0; }
    } else {
      this.barCandidate = want;
      this.barVotes = 1;
    }
  }

  // Grilla de beats: un beat por período, un poco adelantado (LEAD_MS) para que el dibujo caiga
  // en el golpe que se escucha
  _clock(env) {
    if (this.nextBeat === null || !this.bpm || this.silentSince !== null) return;
    const period = 60000 / this.bpm;
    if (!(period >= 250 && period <= 1200) || !Number.isFinite(this.nextBeat)) { this.nextBeat = null; return; }
    // si la grilla quedó muy atrás (no debería), la traemos al presente en vez de disparar beats viejos
    if (this.time - this.nextBeat > period * 2) this.nextBeat += Math.floor((this.time - this.nextBeat) / period) * period;
    while (this.nextBeat - LEAD_MS <= this.time) {
      const h = this.envHistory;
      let mean = 0, max = 0;
      for (let i = 0; i < h.length; i++) { mean += h[i]; max = Math.max(max, h[i]); }
      mean /= h.length;
      // fuerza: qué tanto se destaca el golpe de estos frames sobre el último segundo
      let recent = env;
      for (let i = 1; i <= 2; i++) recent = Math.max(recent, h[(this.envIdx - 1 - i + h.length * 2) % h.length]);
      const strength = max > mean ? Math.max(0, Math.min(1, (recent - mean) / (max - mean))) : 0;
      this.pending.push({ time: this.nextBeat, strength, index: this.barPos });
      this.lastBeatTime = this.nextBeat;
      if (this.section === "drop") this.dropBeats++;
      this.barPos = (this.barPos + 1) % 4;
      this.nextBeat += period;
    }
  }

  // ─── Secciones ───
  // Breakdown: se van los graves. Build-up: sin graves, suben los agudos (riser) o se acelera el
  // redoble. Drop: los graves vuelven de golpe después de un breakdown/build-up. El beat del drop
  // pasa a ser el 1 del compás (los drops caen en el 1 de una frase).
  _sections(bass, high, mid) {
    this.bassFast = BASS_FAST * this.bassFast + (1 - BASS_FAST) * bass;
    this.bassSlow = BASS_SLOW * this.bassSlow + (1 - BASS_SLOW) * bass;
    const a = Math.max(1 - BASS_LONG, 1 / (++this.bassFrames));
    this.bassLong += a * (bass - this.bassLong);
    this.highSlow = HIGH_SLOW * this.highSlow + (1 - HIGH_SLOW) * high;
    // redoble: golpes en medios por encima de su media
    this.midMean = 0.97 * this.midMean + 0.03 * mid;
    if (mid > this.midMean * 2 && mid > this.midPrev * 1.5 && (!this.midOnsets.length || this.time - this.midOnsets[this.midOnsets.length - 1] > 60)) {
      this.midOnsets.push(this.time);
    }
    this.midPrev = mid;
    if (this.bassFrames % 11 === 0) { // ~4 veces por segundo
      this.bassMinHist.push(this.bassSlow);
      this.highHist.push(this.highSlow);
      if (this.bassMinHist.length > 12) this.bassMinHist.shift();
      if (this.highHist.length > 12) this.highHist.shift();
      this.midOnsets = this.midOnsets.filter((t) => this.time - t < 2000);
    }
    if (this.bassFrames < FPS * 6 || this.silentSince !== null) return; // primero conocer el tema

    const long = this.bassLong;
    const since = this.time - this.sectionSince;
    const was = this.section;
    const lowBass = this.bassSlow < LOW_BASS * long;
    const minRecent = Math.min(...this.bassMinHist);

    // drop: los graves vuelven de golpe
    if ((was === "breakdown" || was === "buildup") && this.bassFast > DROP_LEVEL * long && this.bassFast > DROP_JUMP * minRecent) {
      this._setSection("drop");
      this._anchorDownbeat();
      return;
    }
    if (was === "drop" && this.dropBeats < DROP_MIN_BEATS && this.bassSlow > BREAK_RATIO * long) return;
    if (since < SECTION_MIN_MS) return;

    // riser: los agudos vienen subiendo de forma sostenida (no un platillo suelto)
    const h = this.highHist;
    const climbing = h.length >= 8 && this.highSlow > RISE_RATIO * h[0] && h[h.length - 1] > h[h.length - 5] * 1.08;
    this.riseFrames = climbing ? (this.riseFrames || 0) + 1 : 0;
    const rising = this.riseFrames > FPS * RISE_HOLD;
    const roll = this.midOnsets.length / 2 >= ROLL_RATE;
    let next = "normal";
    if (this.bassSlow < BREAK_RATIO * long) next = rising || roll || was === "buildup" ? "buildup" : "breakdown";
    else if (lowBass && (rising || roll)) next = "buildup";
    else if (was === "buildup" && lowBass) next = "buildup";
    else if (was === "drop" && this.bassSlow > 0.7 * long) next = "drop";
    if (next === "buildup" && was === "breakdown" && !(rising || roll)) next = "breakdown";
    if (next !== was) this._setSection(next);
  }

  _setSection(kind) {
    this.section = kind;
    this.sectionSince = this.time;
    if (kind === "drop") this.dropBeats = 0;
    if (kind === "buildup") this.buildStart = this.time;
    this.emit("section", { kind, progress: this._progress() });
  }

  // avance del build-up (0..1), suponiendo que dura 8 compases
  _progress() {
    if (this.section !== "buildup" || !this.bpm) return 0;
    return Math.max(0, Math.min(1, (this.time - this.buildStart) / ((60000 / this.bpm) * 32)));
  }

  // El beat más cercano al drop pasa a ser el 1
  _anchorDownbeat() {
    if (this.nextBeat === null || !this.bpm) return;
    const period = 60000 / this.bpm;
    // el golpe del drop se detecta ~0,1-0,2 s tarde: buscamos el beat de la grilla más cercano a eso
    const dropAt = this.time - 150;
    const k = Math.round((this.nextBeat - dropAt) / period); // beats desde el del drop hasta nextBeat
    this.barPos = ((k % 4) + 4) % 4;
    this.barVotes = 0;
    this.barAnchored = true;
  }

  // Golpe de bombo = el flux supera promedio + sensitivity·desvío del último segundo
  // y es un pico local (el frame anterior fue el máximo). Sirve para medir la densidad
  // y, mientras no hay tempo, como beat.
  _detectBeat(flux) {
    const h = this.fluxHistory;
    let mean = 0;
    for (let i = 0; i < h.length; i++) mean += h[i];
    mean /= h.length;
    let variance = 0;
    for (let i = 0; i < h.length; i++) variance += (h[i] - mean) ** 2;
    const std = Math.sqrt(variance / h.length);

    const prev = this.prevFlux;
    const threshold = mean + this.sensitivity * std;
    if (prev > threshold && prev >= flux && prev > MIN_FLUX && this.time - this.lastBeat > BEAT_COOLDOWN) {
      this.lastBeat = this.time;
      this.onsets.push(this.time);
      if (this.nextBeat === null) {
        this.pending.push({ time: this.time - FRAME_MS, strength: Math.min(1, (prev - mean) / (std * 4 + 1e-6)) });
      }
    }
    h[this.fluxIdx++ % h.length] = flux;
    this.prevFlux = flux;
  }
}

// Normaliza una curva por su media y la comprime (raíz): al buscar la fase cuenta más cuántos golpes
// caen donde corresponde que lo fuerte de uno solo
function norm(c) {
  const n = c.length;
  let m = 0;
  for (let i = 0; i < n; i++) m += c[i];
  m = m / n || 1;
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) y[i] = Math.sqrt(c[i] / m);
  return y;
}

function autocorr(y, top) {
  const n = y.length;
  const ac = new Float64Array(top + 2);
  for (let lag = 0; lag <= top + 1; lag++) {
    let sum = 0;
    for (let i = lag; i < n; i++) sum += y[i] * y[i - lag];
    ac[lag] = sum / (n - lag);
  }
  // normalizada (ac[0] = 1) para poder mezclar curvas distintas
  const a0 = ac[0] > 0 ? ac[0] : 1;
  for (let i = 0; i < ac.length; i++) ac[i] /= a0;
  // valor del pico más cercano a un lag (no entero)
  ac.near = (l) => {
    const r = Math.round(l);
    let m = 0;
    for (let i = r - 1; i <= r + 1; i++) if (i > 0 && i <= top) m = Math.max(m, ac[i]);
    return m;
  };
  return ac;
}

/**
 * Estima el BPM de una curva de onsets (frames a FPS). `body` es la misma curva sin agudos.
 * 1. El período con más pulso (sumando sus múltiplos, para no caer en 3/2 o 2/3).
 * 2. Error de octava: bajamos al período más lento que siga teniendo pulso (≥ MIN_BPM) y después
 *    subimos al doble mientras la mitad del período tenga casi tanto pulso como el período,
 *    mirando la curva sin hi-hats (que rellenan todas las subdivisiones). Así un rock a 170
 *    (bombo-redoblante alternados) queda en 170, pero un hip-hop a 85 o una balada a 70 no se duplican.
 */
function estimateTempo(y, body) {
  const n = y.length;
  const lagOf = (bpm) => (60 * FPS) / bpm;
  const minLag = Math.floor(lagOf(MAX_BPM)), maxLag = Math.ceil(lagOf(MIN_BPM));
  // hasta la mitad de la ventana: hace falta para ver la repetición del compás (4 beats)
  const top = Math.min(n - 2, Math.max(maxLag * 3 + 2, Math.floor(n / 2)));
  const ac = autocorr(y, top);
  if (ac[0] <= 0) return 0;
  const near = ac.near;
  // afina un lag al máximo local cercano (±2), con interpolación parabólica solo si es un pico
  // de verdad y como mucho medio frame: si no, la parábola puede dar cualquier cosa
  const refine = (l) => {
    const r = Math.max(2, Math.min(top - 1, Math.round(l)));
    let b = r;
    for (let i = r - 2; i <= r + 2; i++) if (i > 1 && i < top && ac[i] > ac[b]) b = i;
    const a = ac[b - 1], c = ac[b + 1], d = a - 2 * ac[b] + c;
    if (!(d < 0) || ac[b] < a || ac[b] < c) return b;
    return b + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d));
  };

  let best = 0, bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (ac[lag] < ac[lag - 1] || ac[lag] < ac[lag + 1]) continue; // solo máximos locales
    const score = ac[lag] + 0.5 * near(2 * lag) + 0.33 * near(3 * lag);
    if (score > bestScore) { bestScore = score; best = lag; }
  }
  if (!best || ac[best] <= ac[0] * 0.02) return 0;

  let lag = refine(best);
  // (cada bucle tiene un máximo de vueltas: con audio real no conviene confiar en que termine solo)
  for (let i = 0; i < 3 && lag * 2 <= maxLag && near(lag * 2) >= 0.5 * near(lag); i++) lag = refine(lag * 2);
  const bac = autocorr(body, top);
  for (let i = 0; i < 3 && lag / 2 >= minLag; i++) {
    const b = bac.near(lag);
    if (!(b > 0) || bac.near(lag / 2) < b * upRatio((60 * FPS) / (lag / 2))) break;
    lag = refine(lag / 2);
  }
  lag = checkBar(lag, ac, bac, top, minLag);
  lag = precise(lag, ac, bac, top);
  // Casi todo lo que se escucha acá (electrónica, dubstep, phonk, rock, GD) va de 90 a 190: si quedó
  // más lento y la mitad del período tiene bastante pulso (hi-hats incluidos), es un half-time
  // (dubstep, phonk) y lo contamos al doble, que es como se siente y como se juega.
  if ((60 * FPS) / lag < SLOW_BPM && lag / 2 >= minLag && ac.near(lag / 2) >= HALF_TIME_RATIO * ac.near(lag)) lag /= 2;
  const bpm = (60 * FPS) / lag;
  return Number.isFinite(bpm) && bpm >= MIN_BPM * 0.95 && bpm <= MAX_BPM * 1.05 ? bpm : 0;
}

// Afina el período mirando el pico en 4 beats (si entra en la ventana): la misma incertidumbre de
// ±medio frame repartida en 4 beats da 4 veces más precisión. Un BPM corrido 1% hace que la grilla
// se vaya corriendo de a poco entre correcciones.
function precise(lag, ac, bac, top) {
  for (const m of [4, 2]) {
    const L = lag * m;
    if (L + 3 >= top) continue;
    const c = (i) => ac[i] + bac[i];
    let b = Math.round(L);
    for (let i = b - 2; i <= b + 2; i++) if (c(i) > c(b)) b = i;
    const a = c(b - 1), mid = c(b), d = c(b + 1), den = a - 2 * mid + d;
    if (!(den < 0) || mid < a || mid < d) continue;
    const peak = b + Math.max(-0.5, Math.min(0.5, (0.5 * (a - d)) / den));
    if (Math.abs(peak / m - lag) < 0.6) return peak / m;
  }
  return lag;
}

/**
 * Chequeo de compás. En patrones muy sincopados (dubstep con bombo en 1 y 3-y, phonk, DnB) casi no
 * hay pulso al nivel del beat y la autocorrelación puede elegir 3/2, 5/4… del tempo real. Lo que sí
 * se repite fuerte es el compás. Buscamos el beat T (= compás / 4) que mejor explica la repetición
 * a 2 y 4 beats; si el estimado no es de esa familia (½, 1 o 2 veces) y explica claramente peor,
 * nos quedamos con el del compás.
 */
function checkBar(lag, ac, bac, top, minLag) {
  const lagOf = (bpm) => (60 * FPS) / bpm;
  const q = (l) => (l < top ? 0.5 * (ac.near(l) + bac.near(l)) : NaN);
  const S = (T) => {
    const a = q(2 * T), b = q(4 * T);
    return Number.isNaN(a) || Number.isNaN(b) ? NaN : (a + BAR_WEIGHT * b) / (1 + BAR_WEIGHT);
  };
  let bestT = 0, bestS = -1;
  const lo = Math.ceil(lagOf(MAX_BPM) * 4), hi = Math.min(top - 1, Math.floor(lagOf(MIN_BPM) * 4));
  for (let B = lo; B <= hi; B++) {
    const s = S(B / 4);
    if (s > bestS) { bestS = s; bestT = B / 4; }
  }
  if (!bestT) return lag;
  const same = [0.5, 1, 2].some((r) => Math.abs(bestT / lag - r) / r < 0.04);
  const mine = Math.max(S(lag) || 0, S(lag * 2) || 0, S(lag / 2) || 0);
  if (same || !(bestS > mine * BAR_OVERRIDE)) return lag;
  let t = bestT;
  for (let i = 0; i < 3 && (60 * FPS) / t > MAX_BPM; i++) t *= 2;
  for (let i = 0; i < 3 && (60 * FPS) / t < MIN_BPM; i++) t /= 2;
  const up = (60 * FPS) / (t / 2);
  if (t / 2 >= minLag && bac.near(t / 2) >= bac.near(t) * upRatio(up)) t /= 2;
  return t;
}

module.exports = { AudioCapture, SAMPLE_RATE, FFT_SIZE, estimateTempo };
