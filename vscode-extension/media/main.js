// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById("game"));
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));

  // ─── Config (la extensión la pisa con los settings de VS Code) ───
  let config = { idleTimeout: 5, speed: "auto", color: "#00e6ff", structureColor: "auto" };

  // Los beats los detecta la extensión (src/audio.js); acá solo los usamos. Con tempo, vienen de
  // una grilla que sigue la fase de la canción (uno por beat, aunque ese golpe no suene fuerte).
  const BEAT_MEMORY = 2000; // ms sin beats → consideramos que no hay música
  let lastBeat = 0;             // performance.now() del último beat (puede estar unos ms en el futuro)
  let spectrum = new Uint8Array(128);

  // Velocidad según la canción: BPM, intensidad y golpes de bombo por segundo que calcula la extensión
  let bpm = 0;
  let intensity = 1;
  let density = 0;
  let energyMsg = null;         // energía de la parte actual 0..1 que calcula la extensión (graves + volumen)
  // Parte de la canción (la detecta la extensión): normal, breakdown, buildup o drop
  let musicSection = "normal";
  let buildProgress = 0;        // 0..1 dentro del build-up
  let sectionFx = 0;            // cartel de la sección, decae
  let lastDownbeat = 0;         // performance.now() del último 1 del compás
  let barKnown = false;         // la extensión nos dice qué número de beat es cada uno

  // ─── Color de las estructuras: uno por canción ───
  const SONG_COLORS = {
    celeste: [56, 214, 255],
    rojo: [255, 42, 58],
    blanco: [238, 242, 255],
    fucsia: [255, 43, 208],
    verde: [45, 255, 106],
  };
  const COLOR_NAMES = Object.keys(SONG_COLORS);
  // Color de acento de cada uno (sierras y detalles), como el amarillo sobre rojo de los niveles de GD
  const ACCENTS = {
    celeste: [255, 210, 63],
    rojo: [255, 200, 40],
    blanco: [255, 60, 110],
    fucsia: [255, 214, 64],
    verde: [255, 70, 200],
  };
  let songColor = "fucsia";     // el de la canción actual (en "auto")
  let structRGB = SONG_COLORS.fucsia.slice(); // el que se dibuja: va hacia el de la canción en ~0,5 s
  let accentRGB = ACCENTS.fucsia.slice();
  let trackKey = "";

  // Las 5 velocidades de Geometry Dash (bloques por segundo, 1 bloque = 30 unidades del juego).
  // No hay valores intermedios: se cambia de golpe al pasar un portal de velocidad.
  const SPEEDS = [
    { name: "-1", bps: 251.16 / 30, color: "#ffb23f", arrows: -1 },
    { name: "1", bps: 311.58 / 30, color: "#4fb8ff", arrows: 1 },
    { name: "2", bps: 387.42 / 30, color: "#40ff8a", arrows: 2 },
    { name: "3", bps: 468.0 / 30, color: "#ff5ad2", arrows: 3 },
    { name: "4", bps: 576.0 / 30, color: "#ff4040", arrows: 4 },
  ];
  let speedLvl = 1;             // la que lleva el wave ahora
  let plannedSpeed = 1;         // la de los tramos que se están armando (cambia en un portal)
  let speedChanged = 0;

  // ─── Estado ───
  let W = 0, H = 0, dpr = 1;
  let holding = false;          // manual: botón apretado
  let autoUp = false;           // auto: dirección actual
  let autoMode = false;
  let lastInteract = performance.now();
  let edgeSince = 0;
  let waveY = 0;
  let angle = Math.PI / 4;
  let bgOffset = 0;
  let pulse = 0;                // 1 en el beat, decae
  let trail = [];
  let particles = [];
  let audioStatus = { ok: false, message: "Esperando audio…" };
  let track = null;

  // ─── Pirámides estilo Nine Circles (toggle arriba a la derecha) ───
  const saved = vscode.getState() || {};
  let pyramids = !!saved.pyramids;
  let sections = [];            // tramos de pirámides, en x de mundo (misma escala que bgOffset)
  let steering = false;         // auto: el piloto está siguiendo un canal
  let shake = 0, flash = 0;
  let btn = { x: 0, y: 0, w: 0, h: 0 };

  // ─── Récord (solo en manual, dentro del laberinto) ───
  // Se mide en bloques (1 bloque = 1/10 del alto, así no depende del tamaño del panel); el mini vale doble.
  // El récord lo guarda la extensión (globalState), así sobrevive a reinicios.
  let best = 0;
  let run = 0;                  // bloques de la partida actual
  let beatBest = false;         // esta partida ya superó el récord anterior
  let lastSaved = 0;
  let recordFx = 0;             // cartel de "nuevo récord", decae

  // ─── Mini wave: más chico, sube y baja al doble (pendiente 2:1, como en GD) ───
  const MINI_SCALE = 0.55;
  let mini = false;
  let sizeScale = 1;            // se anima hacia 1 o MINI_SCALE
  let portals = [];             // { x (mundo), mini }
  let plannedMini = false;      // modo en el que va a estar el wave al final de lo ya generado
  let miniWant = false;         // lo que pide la canción (auto) o el azar (manual)
  let miniChanged = 0;
  let heat = 0;                 // segundos acumulados de "parte intensa" (negativo = tranquila)
  let randomSwitchAt = performance.now() + 15000;

  // ─── Medidas que dependen del tamaño del panel ───
  const waveSize = () => Math.max(14, Math.min(40, H * 0.085));
  // px/s: el alto del panel son 10 bloques, como la zona jugable del wave en GD. El mini va a la misma velocidad.
  const speedPx = (lvl = speedLvl) => (H / 10) * SPEEDS[lvl].bps;
  const waveX = () => Math.min(W * 0.3, 260);
  const curSize = () => waveSize() * sizeScale;
  const slope = () => (mini ? 2 : 1);

  function resize() {
    dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    const prevH = H;
    W = Math.max(1, r.width);
    H = Math.max(1, r.height);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    waveY = prevH ? (waveY / prevH) * H : H / 2;
    trail = [];
    if (H !== prevH) { sections = []; portals = []; plannedMini = mini; plannedSpeed = speedLvl; } // la geometría depende del alto
  }
  new ResizeObserver(resize).observe(canvas);

  // color: "#rrggbb" o [r, g, b]
  const col3 = (c, f) => c.map((v) => v * f);
  function rgba(hex, a) {
    if (Array.isArray(hex)) return `rgba(${hex[0] | 0},${hex[1] | 0},${hex[2] | 0},${a})`;
    const m = /^#?([0-9a-f]{6})$/i.exec(hex) || [null, "00e6ff"];
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  // ─── Input manual ───
  function setHold(v) {
    holding = v;
    lastInteract = performance.now();
    if (autoMode) {
      autoMode = false;
    }
  }
  const inBtn = (x, y) => x >= btn.x && x <= btn.x + btn.w && y >= btn.y && y <= btn.y + btn.h;
  function saveBest() {
    vscode.postMessage({ type: "highscore", value: best });
    lastSaved = performance.now();
  }

  function endRun() {
    if (beatBest) {
      saveBest();
      recordFx = 1;
    }
    run = 0;
    beatBest = false;
  }

  function togglePyramids() {
    endRun();
    pyramids = !pyramids;
    vscode.setState({ ...saved, pyramids });
  }
  canvas.addEventListener("mousedown", (e) => {
    e.preventDefault();
    canvas.focus();
    if (inBtn(e.offsetX, e.offsetY)) return togglePyramids();
    setHold(true);
  });
  canvas.addEventListener("mousemove", (e) => { canvas.style.cursor = inBtn(e.offsetX, e.offsetY) ? "pointer" : ""; });
  window.addEventListener("mouseup", () => { if (holding) setHold(false); });
  canvas.addEventListener("touchstart", (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect(), t = e.touches[0];
    if (t && inBtn(t.clientX - r.left, t.clientY - r.top)) return togglePyramids();
    setHold(true);
  }, { passive: false });
  canvas.addEventListener("touchend", (e) => { e.preventDefault(); setHold(false); }, { passive: false });
  const KEYS = ["Space", "ArrowUp", "KeyW"];
  window.addEventListener("keydown", (e) => {
    if (e.code === "KeyP" && !e.repeat) return togglePyramids();
    if (KEYS.includes(e.code)) { e.preventDefault(); setHold(true); }
  });
  window.addEventListener("keyup", (e) => { if (KEYS.includes(e.code)) { e.preventDefault(); setHold(false); } });
  window.addEventListener("blur", () => { if (holding) setHold(false); });

  // ─── Mensajes desde la extensión ───
  // Todo lo que llega se valida: un valor raro (NaN, un objeto donde iba un número…) no puede
  // terminar en el dibujo, porque el canvas tira excepción con colores/gradientes inválidos.
  const num = (v, def, min = -Infinity, max = Infinity) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return def;
    return v < min ? min : v > max ? max : v;
  };
  let errorReported = false;
  function reportError(where, err) {
    if (errorReported) return;
    errorReported = true;
    const text = `${where}: ${err && err.stack ? err.stack : err}`;
    console.error("[wave-gd]", text);
    try { vscode.postMessage({ type: "error", message: text }); } catch (_) { /* nada */ }
  }

  function onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "spectrum") {
      if (Array.isArray(msg.bins) || ArrayBuffer.isView(msg.bins)) spectrum = Uint8Array.from(msg.bins);
    } else if (msg.type === "beat") {
      // forma actual: { strength, offset, index }; toleramos la vieja (strength anidado o suelto)
      const b = msg.strength && typeof msg.strength === "object" ? msg.strength : msg;
      lastBeat = performance.now() + num(b.offset, 0, -2000, 2000);
      const index = Number.isInteger(b.index) && b.index >= 0 && b.index < 4 ? b.index : null;
      if (index !== null && bpm > 0) {
        lastDownbeat = lastBeat - (index * 60000) / bpm;
        barKnown = true;
      } else if (!barKnown || !bpm) {
        lastDownbeat = lastBeat;
      }
      onBeat(num(b.strength, 0.5, 0, 1), index);
    } else if (msg.type === "tempo") {
      bpm = num(msg.bpm, 0, 0, 400);
      intensity = num(msg.intensity, 1, 0, 2);
      density = num(msg.density, 0, 0, 50);
      energyMsg = typeof msg.energy === "number" && Number.isFinite(msg.energy) ? num(msg.energy, 0, 0, 1) : null;
      if (SECTION_KINDS.includes(msg.section) && msg.section !== musicSection) onSection(msg.section);
      buildProgress = num(msg.progress, 0, 0, 1);
      if (!bpm) barKnown = false;
    } else if (msg.type === "section") {
      if (SECTION_KINDS.includes(msg.kind)) {
        buildProgress = num(msg.progress, 0, 0, 1);
        if (msg.kind !== musicSection) onSection(msg.kind);
      }
    } else if (msg.type === "song") {
      // terminó una canción y empezó otra (después de un silencio). Si sabemos el tema, manda el título.
      if (!(track && track.title)) pickSongColor(null);
    } else if (msg.type === "config") {
      const c = msg.config && typeof msg.config === "object" ? msg.config : {};
      config = {
        idleTimeout: num(c.idleTimeout, config.idleTimeout, 1, 3600),
        speed: c.speed === undefined || c.speed === null ? config.speed : String(c.speed),
        color: typeof c.color === "string" ? c.color : config.color,
        structureColor: typeof c.structureColor === "string" ? c.structureColor : config.structureColor,
      };
    } else if (msg.type === "audioStatus") {
      audioStatus = { ok: !!msg.ok, message: String(msg.message || "") };
    } else if (msg.type === "track") {
      const t = msg.track;
      track = t && typeof t === "object"
        ? { playing: !!t.playing, title: String(t.title || ""), artist: String(t.artist || "") }
        : null;
      const key = track && track.title ? `${track.title}|${track.artist}` : "";
      if (key && key !== trackKey) pickSongColor(key);
      trackKey = key || trackKey;
    } else if (msg.type === "highscore") {
      best = num(msg.value, 0, 0);
      if (Math.floor(run) <= best) beatBest = false;
    }
  }
  window.addEventListener("message", (e) => {
    try { onMessage(e.data); } catch (err) { reportError("mensaje", err); }
  });

  // Color de la canción: con título, sale de un hash (el mismo tema, el mismo color); sin título, al azar.
  // Nunca repite el de la canción anterior.
  function pickSongColor(key) {
    let i;
    if (key) {
      let h = 2166136261;
      for (let c = 0; c < key.length; c++) h = Math.imul(h ^ key.charCodeAt(c), 16777619);
      i = (h >>> 0) % COLOR_NAMES.length;
    } else {
      i = Math.floor(Math.random() * COLOR_NAMES.length);
    }
    if (COLOR_NAMES[i] === songColor) i = (i + 1) % COLOR_NAMES.length;
    songColor = COLOR_NAMES[i];
  }

  function structTarget() {
    return SONG_COLORS[config.structureColor] || SONG_COLORS[songColor];
  }
  function accentTarget() {
    return ACCENTS[config.structureColor] || ACCENTS[songColor];
  }

  const SECTION_KINDS = ["normal", "breakdown", "buildup", "drop"];
  const SECTION_LABEL = { breakdown: "BREAKDOWN", buildup: "BUILD-UP", drop: "DROP" };

  // Cambió la parte de la canción: las estructuras que todavía no se ven se rearman con el estilo
  // nuevo (así el drop llega al wave lo antes posible) y, en el drop, todo explota.
  function onSection(kind) {
    const was = musicSection;
    musicSection = kind;
    sectionFx = kind === "normal" ? 0 : 1;
    if (kind === "drop" && bpm > 0) {
      // el drop cae en el 1: el beat de la grilla más cercano al golpe (que se detecta ~0,15 s tarde)
      const beatMs = 60000 / bpm;
      const at = performance.now() - 150;
      lastDownbeat = lastBeat + Math.round((at - lastBeat) / beatMs) * beatMs;
      flash = Math.max(flash, 0.6);
      shake = Math.max(shake, 0.5);
      strobe = 1;
      pulse = 1;
      burst(30, 2, rgba(structRGB, 1));
    }
    // en el drop se rearma todo lo que está delante del wave (el destello tapa el cambio), así las
    // estructuras del drop llegan en menos de un compás; en los demás cambios, solo lo que no se ve
    if (was !== kind) rebuildAhead(kind === "drop" ? bgOffset + waveX() + curSize() * 2 : bgOffset + W);
    speedChanged = 0; // la velocidad puede cambiar ya, sin esperar
    miniChanged = 0;
  }

  // Descarta los tramos (y sus portales) que todavía no entraron en pantalla
  function rebuildAhead(cut) {
    const keep = [];
    for (const s of sections) {
      if (s.x1 <= cut) keep.push(s);
      else if (s.x0 < cut) {
        // el que está debajo del corte se corta ahí (si queda algo razonable)
        const c = s.x1 - cut > curSize() ? cutSection(s, cut) : null;
        keep.push(c || s);
      }
    }
    if (keep.length === sections.length && keep.every((s, i) => s === sections[i])) return;
    sections = keep;
    const end = keep.length ? keep[keep.length - 1].x1 : bgOffset + waveX();
    portals = portals.filter((p) => p.x <= end);
    plannedMini = mini;
    plannedSpeed = speedLvl;
    for (const p of portals) {
      if (p.speed !== undefined) plannedSpeed = p.speed;
      else plannedMini = p.mini;
    }
  }

  function onBeat(strength, index = null) {
    pulse = Math.max(pulse, 0.5 + strength * 0.5);
    if (index === 0) pulse = 1; // el 1 del compás pega más fuerte
    beatFx(strength, index === null ? beatFxN % 4 === 3 : index === 0);
    if (sections.some((s) => s.hot && s.x0 - bgOffset < W && s.x1 - bgOffset > 0)) strobe = 0.6 + strength * 0.4;
    if (autoMode && !steering) {
      // Cerca de un borde ignoramos el beat que lo mandaría más contra ese borde
      const rel = waveY / H;
      const next = !autoUp;
      if ((rel < 0.25 && next) || (rel > 0.75 && !next)) return;
      autoUp = next;
      burst(6 + Math.round(strength * 8));
    }
  }

  function burst(n, power = 1, color = null) {
    const x = waveX(), y = waveY;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = (40 + Math.random() * 120) * power;
      particles.push({ x, y, vx: Math.cos(a) * v - speedPx() * 0.5, vy: Math.sin(a) * v, life: 1, color });
    }
  }

  const hasMusic = () => performance.now() - lastBeat < BEAT_MEMORY;

  // Qué velocidad de GD pide la canción: según el BPM, empujado un poco por la intensidad.
  // Con histéresis para que no salte de una a otra en el borde de un rango.
  const SPEED_BPM = [95, 125, 145, 165]; // límites entre -1|1|2|3|4
  function targetSpeedLvl() {
    const fixed = SPEEDS.findIndex((sp) => sp.name === String(config.speed));
    if (fixed >= 0) return fixed;
    if (!hasMusic() || !bpm) return 1;
    const eff = bpm * (0.9 + 0.1 * Math.max(0, Math.min(2, intensity)));
    let lvl = SPEED_BPM.filter((b) => eff >= b).length;
    if (lvl > plannedSpeed && eff < SPEED_BPM[lvl - 1] + 5) lvl--;
    else if (lvl < plannedSpeed && eff > SPEED_BPM[lvl] - 5) lvl++;
    // el drop de una canción rápida sube una velocidad; el breakdown baja una
    if (musicSection === "drop" && bpm > 160) lvl++;
    if (musicSection === "breakdown") lvl--;
    return Math.max(0, Math.min(SPEEDS.length - 1, lvl));
  }

  // Cuánto falta (ms) para que el wave llegue a x (mundo), contando los portales de velocidad del medio
  function timeTo(x) {
    let t = 0, from = bgOffset + waveX(), lvl = speedLvl;
    for (const p of portals) {
      if (p.speed === undefined || p.x <= from) continue;
      if (p.x >= x) break;
      t += (p.x - from) / speedPx(lvl);
      from = p.x;
      lvl = p.speed;
    }
    return performance.now() + ((x - from) / speedPx(lvl)) * 1000 + t * 1000;
  }

  // ─── Pirámides y rombos ───
  // Cada tramo es un camino en zigzag con la misma pendiente que el wave (1 normal, 2 mini).
  // Piso y techo quedan a G/2 del camino: como paredes con pirámides o como rombos flotantes
  // metidos en cada vuelta. Los largos de cada tramo cambian según un patrón, así que salen
  // pirámides grandes, chicas, escalonadas, etc.
  const HAZARD = "#ff2d55";
  const PORTAL_MINI = "#ff5ad2";
  const PORTAL_NORMAL = "#40ff8a";
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  let strobe = 0; // destello en los beats mientras hay un tramo intenso en pantalla

  // Luces de las estructuras, como en los niveles de GD: cada estructura está hecha de anillos
  // paralelos al borde (V anidadas en las paredes, rombos dentro de rombos) en un tono oscuro.
  // En cada beat se prende el anillo siguiente (del centro hacia el borde) y se apaga rápido;
  // en el 1 del compás, además, destella el fondo.
  // LAYERS anillos que se repiten hacia adentro (0 = centro, la última = borde).
  // 6 = múltiplo del patrón de 3 (uno prendido, dos apagados): con un patrón de 2 (uno sí, uno no)
  // correrlo un anillo es lo mismo que invertirlo, y a la vista parece que sube y baja.
  const LAYERS = 6;
  const RING_PERIOD = 3;
  const layerLit = new Array(LAYERS).fill(0);
  let layerIdx = -1, layerTimer = 0, beatFxN = 0;
  let halfStepAt = 0; // con tempo, otro anillo a mitad del beat (dos por beat)
  let bgFlash = 0; // destello de fondo 0..1, decae
  function stepLayers() {
    layerIdx = (layerIdx + 1) % LAYERS; // del centro hacia el borde
    layerLit[layerIdx] = 1;
    layerTimer = 0;
  }
  function beatFx(strength = 0.8, downbeat = false) {
    beatFxN++;
    stepLayers();
    halfStepAt = hasMusic() && bpm > 0 ? performance.now() + 30000 / bpm : 0;
    if (downbeat) bgFlash = Math.max(bgFlash, 0.6 + strength * 0.4);
  }

  // Energía de la canción 0..1 (con qué tan fuerte está la parte actual y la densidad de beats)
  function songEnergy() {
    if (!hasMusic()) return null;
    const old = Math.max(0, Math.min(1, Math.max((intensity - 0.8) / 0.6, (density - 1.5) / 2.5)));
    return energyMsg === null ? old : Math.max(0, Math.min(1, 0.6 * energyMsg + 0.4 * old));
  }

  // Largo de un beat en px (lo que avanza el wave entre beats), o 0 si no hay tempo
  const beatPx = (lvl = plannedSpeed) => (hasMusic() && bpm > 0 ? (speedPx(lvl) * 60) / bpm : 0);

  // ─── Patrones por compás ───
  // Duraciones de cada tramo recto en semicorcheas (16 = un compás de 4/4). El camino sube y baja
  // alternando, y cada patrón vuelve a la misma altura al terminar, así se repite prolijo compás tras
  // compás. Las vueltas caen en los límites del patrón: en el beat, en el contratiempo o en la
  // síncopa típica de cada estilo.
  const PATTERNS = {
    half: [8, 8],                    // una vuelta cada 2 beats: breakdowns
    beat: [4, 4, 4, 4],              // una por beat
    pump: [6, 2, 2, 6],              // largo-corto-corto-largo
    tresillo: [3, 3, 2, 3, 3, 2],    // 3-3-2: dubstep, phonk, reggaetón, moombah
    zig: [4, 2, 2, 4, 2, 2],
    drop: [2, 2, 4, 2, 2, 4],
    gallop: [3, 1, 1, 3, 3, 1, 1, 3],
    eighth: [2, 2, 2, 2, 2, 2, 2, 2], // una por corchea
    sixteenth: new Array(16).fill(1), // final del build-up
  };
  // altura que ocupa cada patrón (en semicorcheas de subida)
  const SPAN = {};
  for (const [name, p] of Object.entries(PATTERNS)) {
    let y = 0, lo = 0, hi = 0;
    p.forEach((len, i) => { y += i % 2 ? -len : len; lo = Math.min(lo, y); hi = Math.max(hi, y); });
    SPAN[name] = hi - lo;
  }

  // Qué patrones van con cada parte de la canción (en orden de preferencia; se usa el primero que entra)
  function patternChoices(kind, e, progress) {
    if (kind === "breakdown") return ["half", "beat", "eighth"];
    if (kind === "buildup") return progress < 0.4 ? ["beat", "eighth"] : progress < 0.75 ? ["eighth", "sixteenth"] : ["sixteenth"];
    if (kind === "drop") return [pick(["drop", "tresillo", "zig", "gallop"]), "drop", "eighth", "sixteenth"];
    if (e < 0.35) return [pick(["beat", "beat", "pump"]), "beat", "eighth"];
    if (e < 0.7) return [pick(["beat", "tresillo", "zig", "pump"]), "beat", "eighth"];
    return [pick(["drop", "tresillo", "gallop", "zig"]), "eighth", "sixteenth"];
  }

  // Parte de la canción para armar estructuras: la que detecta la extensión, o por energía si no hay
  function musicKind() {
    if (!hasMusic()) return "none";
    return musicSection;
  }

  // Arma un tramo de (hasta) un compás que termina en el 1 del compás siguiente.
  // fromY: altura donde termina el tramo anterior, para que el laberinto siga sin cortes
  // prev: tramo anterior pegado a este (para seguir su estilo y empalmar el ancho del canal)
  function makeSection(x0, isMini, fromY = null, prev = null) {
    const k = isMini ? 2 : 1;
    const ws = waveSize() * (isMini ? MINI_SCALE : 1);
    const L = H - 4;
    const kind = musicKind();
    const music = songEnergy();
    const e = music ?? Math.random() * 0.6;
    const eq = Math.round(e * 2) / 2;
    const lvl = plannedSpeed;
    const bp = beatPx(lvl);

    // Hueco del canal según la parte: amplio en el breakdown, se va cerrando en el build-up, angosto
    // en el drop. Primero se elige el patrón que pide la parte y después el hueco se achica (hasta un
    // mínimo por parte) para que el patrón entre en el alto.
    const prog = kind === "buildup" ? buildProgress : 0;
    let frac, minFrac;
    if (kind === "breakdown") { frac = 0.46; minFrac = 0.32; }
    else if (kind === "buildup") { frac = 0.4 - 0.14 * prog; minFrac = 0.3 - 0.08 * prog; }
    else if (kind === "drop") { frac = 0.28; minFrac = 0.22; }
    else { frac = 0.42 - 0.14 * eq; minFrac = 0.3 - 0.06 * eq; }
    if (isMini) { frac = 0.3 + frac * 0.2; minFrac = Math.min(frac, 0.28 + minFrac * 0.1); }
    const absMin = isMini ? ws * 4 : ws * 2.4;
    const margin = L * 0.05;
    const top = 2 + margin, bot = H - 2 - margin; // entre estos tienen que quedar los bordes del canal
    const span0 = bot - top;
    const Gmax = fromY !== null ? Math.max(absMin, 2 * Math.min(fromY - top, bot - fromY)) : Infinity;

    // Unidad = semicorchea en px. Sin tempo, una unidad fija.
    let u = bp ? bp / 4 : L * 0.035;
    const choices = patternChoices(kind === "none" ? "normal" : kind, e, prog);
    let pattern = null, G = 0;
    // el primero de la lista que entra con un hueco razonable; si ninguno, el doble de rápido (fusas)
    for (const scale of [1, 0.5]) {
      for (const p of choices) {
        const fit = span0 - k * SPAN[p] * u * scale; // hueco máximo con el que entra el patrón
        const g = Math.min(L * frac, fit, Gmax);
        if (g >= Math.max(absMin, L * minFrac) || (p === choices[choices.length - 1] && g >= absMin)) {
          pattern = p; G = g; u *= scale; break;
        }
      }
      if (pattern) break;
    }
    if (!pattern) {
      pattern = "sixteenth";
      G = Math.max(absMin, Math.min(L * frac, Gmax));
      while (k * u > span0 - G && u > 1) u /= 2;
    }
    const ymin = top + G / 2, ymax = bot - G / 2;
    const room = Math.max(1, ymax - ymin);
    // casi siempre seguimos con el patrón del tramo anterior dentro de la misma parte: se ve parejo
    if (prev && prev.kind === kind && prev.mini === isMini && prev.lvl === lvl && Math.abs(prev.u - u) < 0.01
      && k * SPAN[prev.pattern] * u <= room + 0.5 && Math.random() < 0.75) {
      pattern = prev.pattern;
    }
    const seq = PATTERNS[pattern];
    const bounds = [0];
    for (const len of seq) bounds.push(bounds[bounds.length - 1] + len);

    // ¿En qué semicorchea del compás llega el wave a x0? Arrancamos por el próximo límite del patrón.
    let pos = 0;
    if (bp) {
      const beatMs = 60000 / bpm;
      const arrive = timeTo(x0);
      pos = ((((arrive - lastDownbeat) / beatMs) * 4) % 16 + 16) % 16;
      if (pos > 15.9) pos = 0;
    }
    let seg = bounds.findIndex((b) => b > pos + 0.1);
    if (seg < 0) seg = 0;
    // largo del tramo: hasta el final del compás (tramos cortos: reaccionan rápido a la música)
    const extraBars = 0;

    let x = x0;
    let y = fromY !== null ? Math.max(ymin, Math.min(ymax, fromY)) : ymin + room * (0.3 + Math.random() * 0.4);
    const pts = [[x, y]];
    // dirección inicial: hacia donde el patrón entra mejor desde esta altura
    let dir = y - ymin > ymax - y ? -1 : 1; // -1 = sube
    const avail = (d) => Math.max(0, (d < 0 ? y - ymin : ymax - y) + 0.5) / (k * u); // semicorcheas que entran
    // Un tramo recto de `len` semicorcheas. Si no entra para ese lado, probamos el otro; si no entra
    // entero en ninguno, llegamos al borde y volvemos, siempre en semicorcheas enteras: nunca queda
    // un tramo plano (el wave no puede ir horizontal) y las vueltas siguen en la grilla.
    const step = (len) => {
      if (avail(dir) < len && avail(-dir) >= len) dir = -dir;
      let rem = len;
      for (let g = 0; rem > 1e-6 && g < 6; g++) {
        const a = avail(dir);
        // entra entero / hasta el borde en semicorcheas enteras / si ni una entera entra (canal
        // muy finito y estamos en el medio), hasta el borde con una fracción
        let m = a >= rem ? rem : Math.floor(a);
        if (m <= 0) m = a >= avail(-dir) && a > 0.05 ? a : 0;
        if (m <= 0) { dir = -dir; continue; }
        x += m * u;
        y = Math.max(ymin, Math.min(ymax, y + dir * k * m * u));
        pts.push([x, y]);
        rem -= m;
        if (rem > 1e-6) dir = -dir;
      }
      if (rem > 1e-6) { x += rem * u; pts.push([x, y]); } // no debería pasar (canal más finito que una semicorchea)
      dir = -dir;
    };
    // primer tramo: desde donde llegamos hasta el próximo límite (si es muy corto, lo sumamos al siguiente)
    let first = bp ? bounds[seg] - pos : 0;
    if (first > 0 && first < 0.6) { first += seq[seg % seq.length]; seg++; }
    if (first > 0) step(first);
    // el resto del compás y los compases extra, siguiendo el patrón
    let bar = 0, guard = 0;
    for (; guard < 200; guard++) {
      if (seg >= seq.length) {
        if (bar >= extraBars) break;
        seg = 0;
        bar++;
      }
      step(seq[seg]);
      seg++;
    }

    // Estilo: paredes y/o rombos según la parte
    const styles = kind === "drop"
      ? [["diamond", "wall"], ["wall", "diamond"], ["diamond", "diamond"]]
      : kind === "breakdown" || e < 0.4
        ? [["wall", "wall"], ["wall", "wall"], ["diamond", "wall"], ["wall", "diamond"]]
        : [["wall", "wall"], ["diamond", "wall"], ["wall", "diamond"], ["diamond", "diamond"]];
    const keep = prev && prev.kind === kind && prev.mini === isMini && Math.random() < 0.85;
    const [floor, ceil] = keep ? [prev.floor, prev.ceil] : pick(styles);
    // Relleno de las paredes: damero, rejilla de rombos o bloques con marco. Se mantiene dentro de la
    // misma parte de la canción (las paredes pegadas se dibujan con el del primer tramo)
    const decos = kind === "drop" ? ["lattice", "lattice", "checker"]
      : kind === "breakdown" ? ["checker", "blocks"] : ["checker", "lattice", "blocks"];
    const deco = prev && prev.kind === kind && prev.deco ? prev.deco : pick(decos);
    // Parte de los rombos se vuelven sierras (misma zona segura: el círculo va inscripto en el rombo)
    const sawRate = kind === "breakdown" ? 0 : kind === "drop" ? 0.34 : e >= 0.7 ? 0.25 : 0.12;

    // Hueco por punto: el primero arranca con el del tramo anterior y pasa al nuevo a lo largo
    // del primer segmento, así las paredes empalman sin escalón.
    const gs = pts.map(() => G);
    if (prev) gs[0] = Math.min(prev.gs[prev.gs.length - 1], 2 * Math.min(pts[0][1] - 2, H - 2 - pts[0][1]));
    return buildShape({ x0, x1: x, pts, gs, G, k, floor, ceil, deco, sawRate, mini: isMini, speed: lvl, lvl, pattern, kind, u, eq, hot: kind === "drop" || e >= 0.7 });
  }

  // Polígonos (en coordenadas de mundo) de un tramo a partir de su camino: paredes de piso y techo
  // a G/2 del camino, o rombos metidos en cada vuelta
  let secId = 0;
  function buildShape(sec) {
    const { pts, gs, k, floor, ceil, x0, x1, sawRate = 0 } = sec;
    // al azar pero fijo por posición: si el tramo se recorta y se rearma, quedan las mismas sierras
    const isSaw = (px) => {
      const h = Math.sin(px * 12.9898 + 78.233) * 43758.5453;
      return h - Math.floor(h) < sawRate;
    };
    // círculo inscripto en el rombo de centro (cx, cy) y medio ancho `half`
    const saw = (cx, cy, half, diamond) =>
      ({ kind: "saw", cx, cy, r: (half * k) / Math.sqrt(1 + k * k), spin: isSaw(cx + 1) ? 1 : -1, pts: diamond });
    const baseLine = (sign) => pts.map(([px, py], i) => [px, py + (sign * gs[i]) / 2]);
    // con las puntas en rampa (capWalls) cuando la pared empieza o termina sin otra pared pegada
    const wallLine = (sign) => {
      const c = sec.caps && sec.caps[sign > 0 ? "floor" : "ceil"];
      const l = baseLine(sign);
      return c ? [...c.start, ...l, ...c.end] : l;
    };
    sec.baseLine = baseLine;
    sec.id = ++secId;
    const polys = [];
    if (floor === "wall") polys.push({ kind: "floor", pts: [...wallLine(1), [x1, H + 10], [x0, H + 10]] });
    if (ceil === "wall") polys.push({ kind: "ceil", pts: [...wallLine(-1), [x1, -10], [x0, -10]] });
    for (let i = 1; i < pts.length - 1; i++) {
      const [px, py] = pts[i];
      const peak = py < pts[i - 1][1] && py < pts[i + 1][1];
      const valley = py > pts[i - 1][1] && py > pts[i + 1][1];
      const half = Math.min(px - pts[i - 1][0], pts[i + 1][0] - px) * 0.92;
      if (half < 2) continue;
      if (peak && floor === "diamond") {
        const t = py + gs[i] / 2;
        const d = [[px, t], [px + half, t + k * half], [px, t + 2 * k * half], [px - half, t + k * half]];
        polys.push(isSaw(px) ? saw(px, t + k * half, half, d) : { kind: "diamond", pts: d, deco: sec.deco });
      } else if (valley && ceil === "diamond") {
        const b = py - gs[i] / 2;
        const d = [[px, b], [px + half, b - k * half], [px, b - 2 * k * half], [px - half, b - k * half]];
        polys.push(isSaw(px) ? saw(px, b - k * half, half, d) : { kind: "diamond", pts: d, deco: sec.deco });
      }
    }
    sec.wallLine = wallLine;
    sec.polys = polys;
    return sec;
  }

  // Borde del canal (piso sign=1, techo sign=-1) de un tramo en x
  function edgeY(s, x, sign) {
    const p = s.pts, g = s.gs;
    let i = 1;
    while (i < p.length - 1 && p[i][0] < x) i++;
    const [ax, ay] = p[i - 1], [bx, by] = p[i];
    const t = Math.max(0, Math.min(1, (x - ax) / Math.max(1e-6, bx - ax)));
    return ay + (by - ay) * t + (sign * (g[i - 1] + (g[i] - g[i - 1]) * t)) / 2;
  }

  // Una pared que empieza o termina sin otra pared pegada no se corta en vertical: baja (o sube)
  // en rampa hasta el borde de la pantalla, con la misma pendiente que la estructura (la del wave).
  // Si hay un tramo pegado, la rampa no se mete en su canal.
  const CAP_SLOPE = 1;
  function rampPts(x, y, dirX, sign, k, nb) {
    const edge = sign > 0 ? H + 10 : -10;
    const m = CAP_SLOPE * k;
    const out = [];
    const len = Math.abs(edge - y) / m;
    const step = Math.max(3, len / 60);
    for (let d = step; d < len; d += step) {
      const px = x + dirX * d;
      let py = y + sign * m * d;
      if (nb && px >= nb.x0 && px <= nb.x1) {
        const e = edgeY(nb, px, sign);
        py = sign > 0 ? Math.max(py, e) : Math.min(py, e);
        if ((sign > 0 && py >= edge) || (sign < 0 && py <= edge)) break;
      }
      out.push([px, py]);
    }
    out.push([x + dirX * len, edge]);
    return dirX < 0 ? out.reverse() : out;
  }
  function capWalls() {
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      const prev = i > 0 && Math.abs(s.x0 - sections[i - 1].x1) < 1 ? sections[i - 1] : null;
      const next = i < sections.length - 1 && Math.abs(sections[i + 1].x0 - s.x1) < 1 ? sections[i + 1] : null;
      const key = `${prev ? prev.id : "-"}|${next ? next.id : "-"}`;
      if (s.capKey === key) continue;
      s.capKey = key;
      s.caps = {};
      let hx0 = s.x0, hx1 = s.x1;
      for (const side of ["floor", "ceil"]) {
        if (s[side] !== "wall") continue;
        const sign = side === "floor" ? 1 : -1;
        const l = s.baseLine(sign);
        const start = prev && prev[side] === "wall" ? [] : rampPts(l[0][0], l[0][1], -1, sign, s.k, prev);
        const end = next && next[side] === "wall" ? [] : rampPts(l[l.length - 1][0], l[l.length - 1][1], 1, sign, s.k, next);
        s.caps[side] = { start, end };
        if (start.length) hx0 = Math.min(hx0, start[0][0]);
        if (end.length) hx1 = Math.max(hx1, end[end.length - 1][0]);
      }
      s.hx0 = hx0; s.hx1 = hx1;
      s.polys = s.polys.filter((p) => p.kind !== "floor" && p.kind !== "ceil");
      for (const side of ["floor", "ceil"]) {
        if (s[side] !== "wall") continue;
        const edge = side === "floor" ? H + 10 : -10;
        const l = s.wallLine(side === "floor" ? 1 : -1);
        s.polys.push({ kind: side, pts: [...l, [l[l.length - 1][0], edge], [l[0][0], edge]] });
      }
    }
  }

  // Corta un tramo en x (el camino sigue igual hasta ahí): para que una sección nueva empiece ya
  function cutSection(sec, x) {
    const pts = [], gs = [];
    for (let i = 0; i < sec.pts.length; i++) {
      if (sec.pts[i][0] < x - 0.5) { pts.push(sec.pts[i]); gs.push(sec.gs[i]); continue; }
      pts.push([x, pathY(sec, x)]);
      gs.push(sec.gs[Math.max(0, i - 1)]);
      break;
    }
    if (pts.length < 2) return null;
    return buildShape({ ...sec, pts, gs, x1: x, caps: null, capKey: null });
  }

  // y del centro del camino en x de mundo
  function pathY(s, x) {
    const p = s.pts;
    if (x <= p[0][0]) return p[0][1];
    for (let i = 1; i < p.length; i++) {
      if (x <= p[i][0]) {
        const [ax, ay] = p[i - 1], [bx, by] = p[i];
        return ay + ((by - ay) * (x - ax)) / Math.max(1e-6, bx - ax);
      }
    }
    return p[p.length - 1][1];
  }

  // Los tramos van pegados: cada uno arranca donde termina el anterior (o en el portal que los separa),
  // así siempre hay laberinto. Solo el primero arranca fuera de pantalla, en un beat.
  function spawnSections() {
    if (!pyramids) return;
    const last = sections[sections.length - 1];
    if (last && last.x1 > bgOffset + W * 1.5) return;
    const lp = portals[portals.length - 1];
    if (last && last.x1 > bgOffset) {
      const x0 = Math.max(last.x1, lp ? lp.x : -Infinity);
      const joined = x0 === last.x1;
      sections.push(makeSection(x0, plannedMini, joined ? last.pts[last.pts.length - 1][1] : null, joined ? last : null));
      return;
    }

    let x0 = bgOffset + W + 20;
    if (lp) x0 = Math.max(x0, lp.x + H * 1.3); // lugar para acomodarse después del portal
    // Corremos el inicio para que el wave llegue justo en un beat
    const bp = beatPx();
    if (bp) {
      const v = speedPx(plannedSpeed), beatMs = 60000 / bpm;
      const arrive = timeTo(x0);
      const onBeat = lastBeat + Math.ceil((arrive - lastBeat) / beatMs) * beatMs;
      x0 += ((onBeat - arrive) / 1000) * v;
    }
    sections.push(makeSection(x0, plannedMini));
  }

  // ¿Mini o normal? En auto con música: según qué tan intensa/rápida está la canción.
  // Si no, alterna cada tanto para que igual aparezcan portales.
  function updateMiniWant(now, dt) {
    if (hasMusic() && bpm && musicSection !== "normal") {
      // Con secciones: en el drop, mini (en canciones muy rápidas el drop sube la velocidad en su lugar);
      // en breakdown y build-up, normal
      miniWant = musicSection === "drop" && bpm <= 160;
      heat = 0;
      randomSwitchAt = now + 15000;
    } else if (autoMode && hasMusic()) {
      const hot = intensity > 1.25 || (bpm >= 150 && intensity > 1.05) || density > 3.2;
      heat = Math.max(-2, Math.min(2, heat + (hot ? dt : -dt)));
      if (now - miniChanged > 4000) {
        if (!miniWant && heat > 1.2) { miniWant = true; miniChanged = now; }
        else if (miniWant && heat < -1.5) { miniWant = false; miniChanged = now; }
      }
      randomSwitchAt = now + 15000;
    } else if (now >= randomSwitchAt) {
      miniWant = !miniWant;
      miniChanged = now;
      randomSwitchAt = now + (miniWant ? 6000 + Math.random() * 6000 : 12000 + Math.random() * 12000);
    }

    if (miniWant !== plannedMini) {
      portals.push({ x: portalX(), mini: miniWant });
      plannedMini = miniWant;
    }
  }

  // Dónde va el próximo portal: con laberinto, justo en la unión con el próximo tramo
  // (un portal de mini y uno de velocidad pueden compartir la misma unión)
  function portalX() {
    let x = bgOffset + W + 20;
    const last = sections[sections.length - 1];
    const joint = pyramids && last && last.x1 > bgOffset;
    if (last) x = joint ? last.x1 : Math.max(x, last.x1 + H * 0.5);
    const lp = portals[portals.length - 1];
    if (lp && !(joint && lp.x === x)) x = Math.max(x, lp.x + H * 0.5);
    return x;
  }

  // Velocidad: igual que en GD, solo cambia en un portal de velocidad (mínimo 4 s entre cambios)
  function updateSpeedWant(now) {
    const want = targetSpeedLvl();
    if (want === plannedSpeed || now - speedChanged < 4000) return;
    portals.push({ x: portalX(), speed: want });
    plannedSpeed = want;
    speedChanged = now;
  }

  function passPortals() {
    const wx = bgOffset + waveX();
    while (portals.length && portals[0].x <= wx) {
      const p = portals.shift();
      if (p.speed !== undefined) {
        if (p.speed !== speedLvl) { speedLvl = p.speed; burst(16, 1.3, SPEEDS[p.speed].color); }
      } else if (p.mini !== mini) {
        mini = p.mini;
        pulse = 1;
        burst(24, 1.6, p.mini ? PORTAL_MINI : PORTAL_NORMAL);
      }
    }
  }

  function inPoly(pts, x, y) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function segDist(x, y, [ax, ay], [bx, by]) {
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy);
  }

  function hitSection() {
    const wx = bgOffset + waveX();
    const r = curSize() * 0.18; // hitbox chiquita, como en GD
    for (const s of sections) {
      if (wx + r < (s.hx0 ?? s.x0) || wx - r > (s.hx1 ?? s.x1)) continue;
      for (const poly of s.polys) {
        if (poly.kind === "saw") {
          if (Math.hypot(wx - poly.cx, waveY - poly.cy) < poly.r * 0.8 + r) return s;
          continue;
        }
        if (inPoly(poly.pts, wx, waveY)) return s;
        for (let i = 0; i < poly.pts.length; i++) {
          if (segDist(wx, waveY, poly.pts[i], poly.pts[(i + 1) % poly.pts.length]) < r) return s;
        }
      }
    }
    return null;
  }

  function crash(s) {
    if (!autoMode) endRun();
    sections.splice(sections.indexOf(s), 1);
    shake = 1;
    flash = 1;
    burst(40, 2.2, rgba(structRGB, 1));
    burst(20, 1.4);
  }

  // Piloto automático: devuelve la dirección para seguir el centro del camino, o null si no hay tramo cerca
  function steer(dx) {
    const wx = bgOffset + waveX();
    const s = sections.find((s) => s.x1 > wx);
    if (!s) return null;
    const cy = pathY(s, Math.max(s.x0, wx + dx));
    const inside = wx + dx >= s.x0;
    if (!inside && s.x0 - wx > Math.abs(waveY - cy) / slope() + H * 0.15) return null;
    // Antes de entrar: seguir en la misma dirección mientras se pueda llegar justo a la entrada.
    // Si corrigiera en cada paso, el wave quedaría temblando y se vería una línea plana.
    if (!inside && Math.abs(cy - waveY) < (s.x0 - wx) * slope() - dx * slope()) return autoUp;
    return cy < waveY;
  }

  // Arma las formas a dibujar: las paredes de tramos pegados se unen en una sola pieza
  // (sin bordes verticales en las uniones); los rombos van sueltos.
  function shapesOnScreen() {
    const shapes = [];
    const runs = { floor: null, ceil: null };
    const close = (side) => {
      const r = runs[side];
      if (!r) return;
      const edge = side === "floor" ? H + 10 : -10;
      shapes.push({ kind: side, pts: [...r.line, [r.line[r.line.length - 1][0], edge], [r.line[0][0], edge]], line: r.line, deco: r.deco, mini: r.mini });
      runs[side] = null;
    };
    let prevS = null;
    for (const s of sections) {
      const visible = (s.hx1 ?? s.x1) - bgOffset > 0 && (s.hx0 ?? s.x0) - bgOffset < W;
      const joined = prevS && Math.abs(s.x0 - prevS.x1) < 1;
      for (const side of ["floor", "ceil"]) {
        if (!joined) close(side);
        if (s[side] !== "wall") { close(side); continue; }
        if (!visible && !runs[side]) continue;
        const line = s.wallLine(side === "floor" ? 1 : -1);
        if (runs[side]) runs[side].line.push(...line.slice(1));
        else runs[side] = { line: line.slice(), deco: s.deco || "checker", mini: s.mini };
      }
      if (visible) for (const poly of s.polys) if (poly.kind === "diamond" || poly.kind === "saw") shapes.push(poly);
      if (!visible && s.x0 - bgOffset >= W) { close("floor"); close("ceil"); break; }
      prevS = s;
    }
    close("floor");
    close("ceil");
    return shapes;
  }

  // y de una línea de pared (puntos con x creciente) en x; `h` guarda el índice para recorrer en orden
  // y deja en h.m la pendiente del segmento
  function lineYAt(line, x, h) {
    let i = h.i;
    while (i < line.length - 1 && line[i + 1][0] < x) i++;
    h.i = i;
    if (i >= line.length - 1) { h.m = 0; return line[line.length - 1][1]; }
    const [ax, ay] = line[i], [bx, by] = line[i + 1];
    h.m = (by - ay) / Math.max(1e-6, bx - ax);
    if (x <= ax) return ay;
    return ay + h.m * (x - ax);
  }

  // Separación entre anillos de las paredes de cada estilo (fracción del alto del panel)
  const RING_GAP = { lattice: 0.055, checker: 0.065, blocks: 0.075 };

  // Estructuras estilo GD: rellenas, hechas de anillos lisos paralelos al borde en un tono oscuro del
  // color de la canción; el anillo del beat se prende. Las paredes llevan V anidadas (copias del borde
  // corridas hacia adentro) y los rombos, rombos concéntricos con un rombo sólido al centro.
  // Todo en el color de la canción; el acento queda para las sierras.
  function drawPyramids(now) {
    if (!sections.length) return;
    ctx.save();
    ctx.lineJoin = "miter";
    const col = structRGB;
    const ringRGB = col.map((v) => v + (255 - v) * 0.15); // apenas más claro que el color
    const lit = layerLit;
    const ringPaths = () => Array.from({ length: LAYERS }, () => new Path2D());

    // Paredes: el anillo j es la franja entre las copias del borde corridas d1 y d2 hacia adentro.
    // Correr toda la línea en vertical mantiene las pendientes (las esquinas quedan a inglete).
    const wallRings = (shape) => {
      const paths = ringPaths();
      const line = shape.line, sgn = shape.kind === "floor" ? 1 : -1;
      const f = Math.sqrt(1 + (shape.mini ? 4 : 1)); // perpendicular → vertical
      const gap = H * (RING_GAP[shape.deco] || RING_GAP.checker), w = gap * 0.6;
      // solo la parte en pantalla
      let a = 0, b = line.length - 1;
      while (a < b && line[a + 1][0] < bgOffset) a++;
      while (b > a && line[b - 1][0] > bgOffset + W) b--;
      const seg = line.slice(a, b + 1);
      let top = Infinity;
      for (const [, y] of seg) top = Math.min(top, sgn > 0 ? y : H - y);
      for (let j = 0; j * gap * f < H - top + gap; j++) {
        const p = paths[LAYERS - 1 - (j % LAYERS)];
        const d1 = sgn * j * gap * f, d2 = sgn * (j * gap + w) * f;
        seg.forEach(([x, y], q) => (q ? p.lineTo(x - bgOffset, y + d1) : p.moveTo(x - bgOffset, y + d1)));
        for (let q = seg.length - 1; q >= 0; q--) p.lineTo(seg[q][0] - bgOffset, seg[q][1] + d2);
        p.closePath();
      }
      return paths;
    };

    // Rombos: anillos concéntricos del mismo grosor y separación que las V de las paredes
    // (medidos perpendicular al borde); el del centro, si no entra un anillo entero, es sólido.
    const diamondRings = (shape) => {
      const paths = ringPaths();
      const cx = shape.pts[0][0] - bgOffset, cy = (shape.pts[0][1] + shape.pts[2][1]) / 2;
      const h = shape.pts[1][0] - shape.pts[0][0], v = Math.abs(shape.pts[2][1] - shape.pts[0][1]) / 2;
      const dia = (p, s, ccw) => {
        const pts = [[cx, cy - v * s], [cx + h * s, cy], [cx, cy + v * s], [cx - h * s, cy]];
        if (ccw) pts.reverse();
        pts.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
        p.closePath();
      };
      const ap = (h * v) / Math.hypot(h, v); // del centro al borde, en perpendicular
      const gap = H * (RING_GAP[shape.deco] || RING_GAP.checker), w = gap * 0.6;
      for (let k = 0; k * gap < ap; k++) {
        const p = paths[LAYERS - 1 - (k % LAYERS)];
        const so = 1 - (k * gap) / ap, si = 1 - (k * gap + w) / ap;
        dia(p, so, false);
        if (si > 0.02) dia(p, si, true); // al revés: queda hueco
      }
      return paths;
    };

    for (const shape of shapesOnScreen()) {
      if (shape.kind === "saw") { drawSaw(shape, now); continue; }
      const trace = () => {
        ctx.beginPath();
        shape.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x - bgOffset, y) : ctx.moveTo(x - bgOffset, y)));
        ctx.closePath();
      };
      // relleno: casi negro
      trace();
      ctx.fillStyle = "#020004";
      ctx.fill();

      ctx.save();
      trace();
      ctx.clip();
      const paths = shape.kind === "diamond" ? diamondRings(shape) : wallRings(shape);
      for (let i = 0; i < LAYERS; i++) {
        // la base es negra (el relleno de la forma); el anillo del beat va de negro al color
        if (lit[i] < 0.02) continue;
        ctx.fillStyle = rgba(col3(ringRGB, lit[i]), 1);
        ctx.fill(paths[i]);
      }
      ctx.restore();
      // borde de 1 px muy tenue: solo para que entre beats se vea por dónde pasar
      trace();
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(col, 0.2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Sierra giratoria: dientes oscuros, un aro en estrella del color de la canción y el centro hueco
  function drawSaw(s, now) {
    const x = s.cx - bgOffset, y = s.cy, r = s.r;
    if (x < -r || x > W + r) return;
    const teeth = Math.max(9, Math.min(14, Math.round(r / 4)));
    const rot = (now / 1000) * 3.2 * s.spin;
    const lit = Math.min(1, Math.max(0.25, bgFlash, layerIdx >= 0 ? layerLit[layerIdx] : 0) + strobe * 0.4);
    const star = (n, ro, ri, off = 0) => {
      ctx.beginPath();
      for (let i = 0; i < n * 2; i++) {
        const a = ((i + off) / (n * 2)) * Math.PI * 2, rr = i & 1 ? ri : ro;
        i ? ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr) : ctx.moveTo(Math.cos(a) * rr, Math.sin(a) * rr);
      }
      ctx.closePath();
    };
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.lineJoin = "miter";
    // dientes: tono oscuro del color
    star(teeth, r, r * 0.8);
    ctx.fillStyle = rgba(col3(structRGB, 0.22 + 0.12 * lit), 1);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = rgba(structRGB, 0.35 + 0.5 * lit);
    ctx.stroke();
    // aro en estrella, claro
    star(teeth, r * 0.66, r * 0.52, 0.5);
    ctx.fillStyle = rgba(structRGB, 0.55 + 0.45 * lit);
    ctx.fill();
    // centro hueco (estrella más chica) y eje
    star(teeth, r * 0.46, r * 0.36);
    ctx.fillStyle = "#030008";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.12, 0, Math.PI * 2);
    ctx.fillStyle = rgba(accentRGB, 0.6 + 0.4 * lit);
    ctx.fill();
    ctx.restore();
  }

  // Destello de fondo del estrobo, teñido con el color del tramo intenso en pantalla
  function drawStrobe() {
    if (strobe < 0.03) return;
    const s = sections.find((s) => s.hot && s.x0 - bgOffset < W && s.x1 - bgOffset > 0);
    if (!s) return;
    ctx.fillStyle = rgba(structRGB, strobe * 0.12);
    ctx.fillRect(0, 0, W, H);
  }

  function drawPortals(now) {
    ctx.save();
    for (const p of portals) {
      const x = p.x - bgOffset;
      if (x < -50 || x > W + 50) continue;
      if (p.speed !== undefined) {
        // si comparte la unión con un portal de mini, las flechas van un poco antes
        const shared = portals.some((o) => o !== p && o.speed === undefined && o.x === p.x);
        drawSpeedPortal(shared ? x - H * 0.22 : x, SPEEDS[p.speed]);
        continue;
      }
      const col = p.mini ? PORTAL_MINI : PORTAL_NORMAL;
      const ry = H * (p.mini ? 0.26 : 0.34), rx = Math.max(6, H * 0.05);
      ctx.fillStyle = rgba(col, 0.08);
      ctx.fillRect(x - rx * 0.4, 0, rx * 0.8, H);
      ctx.shadowColor = col;
      ctx.shadowBlur = 16 + pulse * 10;
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(3, rx * 0.45);
      ctx.beginPath();
      ctx.ellipse(x, H / 2, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(255,255,255,0.8)";
      ctx.beginPath();
      ctx.ellipse(x, H / 2, rx * 0.55, ry * (0.85 + 0.05 * Math.sin(now / 120)), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Portal de velocidad: flechas como en GD (< lenta, > normal, >> doble, >>> triple, >>>> cuádruple)
  function drawSpeedPortal(x, sp) {
    const h = H * 0.24, w = h * 0.4, gap = w * 0.8;
    const n = Math.abs(sp.arrows), dir = Math.sign(sp.arrows);
    const x0 = x - ((n - 1) * gap) / 2;
    const arrows = () => {
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const cx = x0 + i * gap;
        ctx.moveTo(cx - (dir * w) / 2, H / 2 - h / 2);
        ctx.lineTo(cx + (dir * w) / 2, H / 2);
        ctx.lineTo(cx - (dir * w) / 2, H / 2 + h / 2);
      }
    };
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.fillStyle = rgba(sp.color, 0.08);
    ctx.fillRect(x - ((n - 1) * gap) / 2 - w, 0, (n - 1) * gap + 2 * w, H);
    // borde oscuro para que se lea encima de las estructuras
    arrows();
    ctx.strokeStyle = "rgba(0,0,0,0.85)";
    ctx.lineWidth = Math.max(7, h * 0.3);
    ctx.stroke();
    ctx.shadowColor = sp.color;
    ctx.shadowBlur = 14 + pulse * 8;
    ctx.strokeStyle = sp.color;
    ctx.lineWidth = Math.max(4, h * 0.18);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.lineWidth = Math.max(1.5, h * 0.05);
    ctx.stroke();
    ctx.restore();
  }

  // ─── Dibujo ───
  function drawBg() {
    if (pyramids) {
      // casi negro; en el destello, color de la canción con una franja más brillante al medio
      ctx.fillStyle = "#030005";
      ctx.fillRect(0, 0, W, H);
      if (bgFlash > 0.01) {
        const g = ctx.createLinearGradient(0, 0, 0, H);
        g.addColorStop(0, rgba(col3(structRGB, 0.25), bgFlash));
        g.addColorStop(0.5, rgba(col3(structRGB, 0.85), bgFlash));
        g.addColorStop(1, rgba(col3(structRGB, 0.25), bgFlash));
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);
      }
    }
    const g = ctx.createLinearGradient(0, 0, 0, H);
    // un poco más claro que las estructuras (negras) para que se recorten bien
    g.addColorStop(0, `rgb(${24 + pulse * 10},${20 + pulse * 12},${50 + pulse * 30})`);
    g.addColorStop(1, "#0e0c24");
    if (!pyramids) {
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    }

    // damero tenue que se mueve a mitad de velocidad (profundidad)
    const cell = Math.max(16, H / 10);
    const off = bgOffset * 0.5;
    const ix0 = Math.floor(off / cell);
    ctx.fillStyle = rgba(structRGB, pyramids ? 0.012 + 0.07 * bgFlash : 0.035 + pulse * 0.03);
    ctx.beginPath();
    for (let ix = ix0; (ix - ix0 - 1) * cell < W; ix++) {
      const x = ix * cell - off;
      for (let iy = 0; iy * cell < H; iy++) if (!((ix + iy) & 1)) ctx.rect(x, iy * cell, cell, cell);
    }
    ctx.fill();

    // engranajes gigantes de fondo, más lejos todavía, girando despacio
    const tile = H * 1.4, par = 0.25, goff = bgOffset * par;
    const hash = (n) => { const h = Math.sin(n * 91.345 + 12.9) * 43758.5453; return h - Math.floor(h); };
    const t = performance.now() / 1000;
    ctx.save();
    for (let i = Math.floor(goff / tile) - 1; (i - 1) * tile < goff + W; i++) {
      if (hash(i) < 0.35) continue;
      const r = H * (0.22 + hash(i + 0.5) * 0.25);
      const x = i * tile + hash(i + 0.25) * tile * 0.6 - goff;
      const y = hash(i + 0.75) < 0.5 ? H * 0.1 : H * 0.9;
      const teeth = 10 + Math.floor(hash(i + 0.6) * 6);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(t * 0.3 * (i & 1 ? 1 : -1));
      ctx.beginPath();
      for (let k = 0; k < teeth * 2; k++) {
        const a0 = (k / (teeth * 2)) * Math.PI * 2, a1 = ((k + 1) / (teeth * 2)) * Math.PI * 2;
        const rr = k & 1 ? r * 0.86 : r;
        ctx.arc(0, 0, rr, a0, a1);
      }
      ctx.closePath();
      ctx.moveTo(r * 0.45, 0);
      ctx.arc(0, 0, r * 0.45, 0, Math.PI * 2, true);
      ctx.fillStyle = rgba(structRGB, pyramids ? 0.015 + 0.08 * bgFlash : 0.045 + pulse * 0.03);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(accentRGB, 0.06 + pulse * 0.06);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  function drawSpectrum() {
    const bars = Math.min(96, Math.floor(W / 6));
    if (bars < 4) return;
    const bw = W / bars;
    const maxH = H * 0.22;
    ctx.save();
    for (let i = 0; i < bars; i++) {
      // escala aproximadamente logarítmica sobre los 128 bins
      const bin = Math.min(127, Math.floor(Math.pow(i / bars, 1.6) * 120) + 1);
      const v = spectrum[bin] / 255;
      const bh = Math.max(1, v * v * maxH);
      ctx.fillStyle = rgba(config.color, 0.08 + v * 0.22);
      ctx.fillRect(i * bw + 1, H - bh, bw - 2, bh);
    }
    ctx.restore();
  }

  function drawEdges() {
    ctx.save();
    ctx.shadowColor = config.color;
    ctx.shadowBlur = 8 + pulse * 12;
    ctx.fillStyle = rgba(config.color, 0.5 + pulse * 0.4);
    ctx.fillRect(0, 0, W, 2);
    ctx.fillRect(0, H - 2, W, 2);
    ctx.restore();
  }

  function drawTrail() {
    if (trail.length < 2) return;
    const path = () => {
      ctx.beginPath();
      ctx.moveTo(trail[0].x, trail[0].y);
      for (let i = 1; i < trail.length; i++) ctx.lineTo(trail[i].x, trail[i].y);
    };
    ctx.save();
    ctx.lineJoin = "miter";
    ctx.lineCap = "butt";
    // halo
    path();
    ctx.strokeStyle = rgba(config.color, 0.18 + pulse * 0.15);
    ctx.lineWidth = curSize() * 0.55;
    ctx.stroke();
    // núcleo
    path();
    ctx.strokeStyle = rgba(config.color, 0.85);
    ctx.shadowColor = config.color;
    ctx.shadowBlur = 12;
    ctx.lineWidth = Math.max(1.5, curSize() * 0.12);
    ctx.stroke();
    path();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = "rgba(255,255,255,0.8)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  // Sprite del wave (vector, mismas proporciones que la imagen del prototipo; apunta hacia arriba)
  const ARROW = [[0, -0.4], [0.32, 0.3], [0, 0.19], [-0.32, 0.3]];
  const CHEVRON = [[-0.19, 0.4], [-0.13, 0.27], [0, 0.23], [0.13, 0.27], [0.19, 0.4], [0, 0.33]];

  function poly(pts, s) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x * s, y * s) : ctx.moveTo(x * s, y * s)));
    ctx.closePath();
  }

  function drawWave() {
    const s = curSize() * 1.6 * (1 + pulse * 0.15);
    ctx.save();
    ctx.translate(waveX(), waveY);
    ctx.rotate(angle);
    ctx.lineJoin = "miter";
    ctx.shadowColor = config.color;
    ctx.shadowBlur = 14 + pulse * 16;
    poly(ARROW, s);
    ctx.fillStyle = config.color;
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, s * 0.04);
    ctx.strokeStyle = "#000";
    ctx.stroke();
    poly(CHEVRON, s);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function drawParticles(dt) {
    ctx.save();
    for (const p of particles) {
      p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt * 1.8;
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fillStyle = p.color || config.color;
      ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
    }
    ctx.restore();
    particles = particles.filter((p) => p.life > 0);
  }

  function drawHUD(now) {
    const fs = Math.max(8, Math.min(12, H * 0.07));
    const pad = Math.max(5, Math.min(10, H * 0.05));
    const fit = (txt, maxW) => {
      if (ctx.measureText(txt).width <= maxW) return txt;
      while (txt.length > 2 && ctx.measureText(txt + "…").width > maxW) txt = txt.slice(0, -1);
      return txt + "…";
    };
    ctx.save();
    ctx.font = `bold ${fs}px 'Courier New', monospace`;
    ctx.textBaseline = "top";

    // Toggle de pirámides
    const label = W < 220 ? "▲" : "▲ PIRÁMIDES";
    const bp = fs * 0.5;
    btn = { w: ctx.measureText(label).width + bp * 2, h: fs + bp * 1.4, x: 0, y: pad - bp * 0.7 };
    btn.x = W - pad - btn.w;
    const sc = rgba(structRGB, 1);
    ctx.fillStyle = pyramids ? rgba(structRGB, 0.25) : "rgba(0,0,0,0.35)";
    ctx.fillRect(btn.x, btn.y, btn.w, btn.h);
    ctx.strokeStyle = pyramids ? sc : "rgba(255,255,255,0.3)";
    ctx.lineWidth = 1;
    ctx.strokeRect(btn.x + 0.5, btn.y + 0.5, btn.w - 1, btn.h - 1);
    ctx.fillStyle = pyramids ? sc : "rgba(255,255,255,0.5)";
    ctx.shadowColor = sc;
    ctx.shadowBlur = pyramids ? 8 : 0;
    ctx.fillText(label, btn.x + bp, pad);
    ctx.shadowBlur = 0;
    const textW = btn.x - pad * 2;

    // Puntaje y récord, debajo del botón
    if (pyramids && H >= 60) {
      const RECORD = "#ffd23f";
      const txt = autoMode ? `★ ${best}` : `${Math.floor(run)}  ★ ${best}`;
      ctx.textAlign = "right";
      ctx.fillStyle = beatBest && !autoMode ? RECORD : "rgba(255,255,255,0.75)";
      ctx.shadowColor = RECORD;
      ctx.shadowBlur = beatBest && !autoMode ? 8 : 0;
      ctx.fillText(txt, W - pad, btn.y + btn.h + fs * 0.4);
      ctx.shadowBlur = 0;
      ctx.textAlign = "left";
      if (recordFx > 0) {
        const big = Math.max(12, Math.min(26, H * 0.12));
        ctx.save();
        ctx.font = `bold ${big}px 'Courier New', monospace`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.globalAlpha = Math.min(1, recordFx * 2);
        ctx.fillStyle = RECORD;
        ctx.shadowColor = RECORD;
        ctx.shadowBlur = 16;
        ctx.fillText("¡NUEVO RÉCORD!", W / 2, H * 0.5 - (1 - recordFx) * H * 0.1);
        ctx.restore();
      }
    }

    // Cartel del drop: grande, en el color de la canción, se desvanece en ~1,5 s
    if (sectionFx > 0 && musicSection === "drop" && H >= 60) {
      const big = Math.max(14, Math.min(34, H * 0.16));
      ctx.save();
      ctx.font = `bold ${big}px 'Courier New', monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.globalAlpha = Math.min(1, sectionFx * 1.5);
      ctx.fillStyle = rgba(structRGB, 1);
      ctx.shadowColor = rgba(structRGB, 1);
      ctx.shadowBlur = 18;
      ctx.fillText("DROP", W / 2, H * 0.5 - (1 - sectionFx) * H * 0.12);
      ctx.restore();
    }

    let badge, col;
    if (autoMode) {
      badge = "◉ AUTO";
      col = "#00ff88";
    } else {
      const left = Math.max(0, Math.ceil(config.idleTimeout - (now - lastInteract) / 1000));
      badge = holding ? "◎ MANUAL" : `◎ MANUAL ${left}s`;
      col = "rgba(255,255,255,0.45)";
    }
    if (mini) badge += " · MINI";
    badge += ` · ${SPEEDS[speedLvl].name}x`;
    if (hasMusic() && bpm) badge += ` · ${Math.round(bpm)} BPM`;
    if (hasMusic() && SECTION_LABEL[musicSection]) badge += ` · ${SECTION_LABEL[musicSection]}`;
    ctx.fillStyle = col;
    ctx.shadowColor = col;
    ctx.shadowBlur = autoMode ? 8 : 0;
    ctx.fillText(fit(badge, textW), pad, pad);

    ctx.shadowBlur = 0;
    let line2 = null;
    if (track && track.title) {
      line2 = `${track.playing ? "♪" : "❚❚"} ${track.title}${track.artist ? " — " + track.artist : ""}`;
    } else if (!audioStatus.ok) {
      line2 = `⚠ ${audioStatus.message}`;
    }
    if (line2 && H >= 80) {
      ctx.fillStyle = audioStatus.ok ? rgba(config.color, 0.7) : "#ff6680";
      ctx.font = `${fs}px 'Courier New', monospace`;
      ctx.fillText(fit(line2, textW), pad, pad + fs * 1.4);
    }
    ctx.restore();
  }

  // ─── Loop ───
  let prev = performance.now();
  // El loop nunca se corta: si un frame falla, se loguea una vez, se sanea el estado y se sigue.
  function loop(now) {
    requestAnimationFrame(loop);
    try {
      frame(now);
    } catch (err) {
      reportError("frame", err);
      heal();
    }
  }

  // Deja el estado en valores dibujables después de un error
  function heal() {
    try {
      for (let i = 0; i < 8; i++) ctx.restore(); // el frame pudo cortarse con save() sin cerrar
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
    } catch (_) { /* nada */ }
    const ok = Number.isFinite;
    if (!ok(pulse)) pulse = 0;
    if (!ok(strobe)) strobe = 0;
    if (!ok(bgFlash)) bgFlash = 0;
    if (!ok(shake)) shake = 0;
    if (!ok(flash)) flash = 0;
    if (!ok(recordFx)) recordFx = 0;
    if (!ok(sizeScale)) sizeScale = mini ? MINI_SCALE : 1;
    if (!ok(waveY)) waveY = H / 2;
    if (!ok(angle)) angle = Math.PI / 4;
    if (!ok(bgOffset)) { bgOffset = 0; sections = []; portals = []; plannedMini = mini; plannedSpeed = speedLvl; }
    if (!ok(run)) run = 0;
    if (!ok(heat)) heat = 0;
    if (!ok(bpm)) bpm = 0;
    if (!ok(intensity)) intensity = 1;
    if (!ok(density)) density = 0;
    if (!ok(lastBeat)) lastBeat = 0;
    if (!structRGB.every(ok)) structRGB = structTarget().slice();
    if (!accentRGB.every(ok)) accentRGB = accentTarget().slice();
    trail = trail.filter((p) => ok(p.x) && ok(p.y));
    particles = [];
  }

  function frame(now) {
    const dt = Math.max(0, Math.min(0.05, (now - prev) / 1000)) || 0;
    prev = now;

    if (holding) lastInteract = now;
    if (!autoMode && now - lastInteract >= config.idleTimeout * 1000) {
      autoMode = true;
      autoUp = holding;
      endRun();
    }

    sizeScale += ((mini ? MINI_SCALE : 1) - sizeScale) * Math.min(1, dt * 10);
    const half = curSize() / 2;
    const top = half + 4, bottom = H - half - 4;

    updateMiniWant(now, dt);
    updateSpeedWant(now);
    spawnSections();
    capWalls();
    sections = sections.filter((s) => s.x1 > bgOffset - 50);

    // Física a 240 Hz como GD: a 60 fps y velocidad 4 el wave saltaría demasiado entre frames
    const sub = Math.max(1, Math.ceil(dt * 240));
    for (let si = 0; si < sub; si++) {
      passPortals();
      const dx = (speedPx() * dt) / sub;
      const atTop = waveY <= top + 0.5, atBottom = waveY >= bottom - 0.5;

      // En auto, si viene un canal de pirámides lo seguimos; si no, mandan los beats
      const dir = autoMode ? steer(dx) : null;
      steering = dir !== null;
      if (steering) autoUp = dir;

      // En auto, si quedó pegado a un borde un rato (silencio o pocos beats), rebota
      if (autoMode && !steering) {
        if ((atTop && autoUp) || (atBottom && !autoUp)) {
          if (!edgeSince) edgeSince = now;
          if (now - edgeSince > (hasMusic() ? 400 : 0)) { autoUp = !autoUp; edgeSince = 0; }
        } else {
          edgeSince = 0;
        }
      }

      const up = autoMode ? autoUp : holding;
      bgOffset += dx;
      const k = slope();
      waveY += up ? -dx * k : dx * k;
      waveY = Math.max(top, Math.min(bottom, waveY));

      const onEdge = (waveY <= top + 0.5 && up) || (waveY >= bottom - 0.5 && !up);
      const tilt = Math.atan(k);
      const target = onEdge ? Math.PI / 2 : up ? Math.PI / 2 - tilt : Math.PI / 2 + tilt;
      // giro muy corto (~30 ms): sin él la punta salta de golpe y se ve tosco; más largo se siente pesado
      angle += (target - angle) * (1 - Math.exp(-(dt / sub) * 35));

      for (const p of trail) p.x -= dx;
      while (trail.length && trail[0].x < -20) trail.shift();
      trail.push({ x: waveX(), y: waveY });

      // Puntaje: solo en manual y mientras el wave está dentro del laberinto
      const wxNow = bgOffset + waveX();
      if (pyramids && !autoMode && sections.some((s) => s.x0 <= wxNow && s.x1 >= wxNow)) {
        run += (dx / (H / 10)) * (mini ? 2 : 1);
        if (Math.floor(run) > best) {
          if (!beatBest && best > 0) recordFx = 1; // lo acabás de pasar
          beatBest = true;
          best = Math.floor(run);
          if (now - lastSaved > 2000) saveBest();
        }
      }
      const hit = hitSection();
      if (hit) { crash(hit); break; }
    }
    recordFx = Math.max(0, recordFx - dt * 0.6);
    sectionFx = Math.max(0, sectionFx - dt * 0.7);

    pulse *= Math.exp(-dt * 5);
    strobe *= Math.exp(-dt * 14);
    const tc = structTarget(), ca = 1 - Math.exp(-dt * 5);
    const ac = accentTarget();
    for (let i = 0; i < 3; i++) {
      structRGB[i] += (tc[i] - structRGB[i]) * ca;
      accentRGB[i] += (ac[i] - accentRGB[i]) * ca;
    }
    // sin música la onda sigue sola, a un ritmo fijo
    layerTimer += dt;
    if (!hasMusic() && layerTimer >= 0.18) beatFx(0.8, beatFxN % 8 === 7);
    if (halfStepAt && now >= halfStepAt) { halfStepAt = 0; stepLayers(); }
    // el anillo prendido se va apagando a lo largo del beat; el destello, un poco más rápido
    // Siempre hay luz: un anillo prendido cada RING_PERIOD, a pleno brillo; en cada paso el patrón
    // corre un anillo hacia el borde (las capas más altas están más afuera), así se ve siempre subir.
    if (layerIdx < 0) stepLayers();
    for (let i = 0; i < LAYERS; i++) {
      const target = (i - layerIdx + LAYERS) % RING_PERIOD === 0 ? 1 : 0;
      layerLit[i] += (target - layerLit[i]) * (1 - Math.exp(-dt * (target > layerLit[i] ? 60 : 25)));
    }
    bgFlash *= Math.exp(-dt * 7);
    shake *= Math.exp(-dt * 8);
    flash *= Math.exp(-dt * 6);

    ctx.save();
    if (shake > 0.02) {
      const m = shake * Math.min(8, H * 0.04);
      ctx.translate((Math.random() * 2 - 1) * m, (Math.random() * 2 - 1) * m);
    }
    drawBg();
    drawStrobe();
    drawSpectrum();
    drawPyramids(now);
    drawPortals(now);
    drawTrail();
    drawParticles(dt);
    drawWave();
    drawEdges();
    ctx.restore();
    if (flash > 0.02) {
      ctx.fillStyle = rgba(HAZARD, flash * 0.3);
      ctx.fillRect(0, 0, W, H);
    }
    drawHUD(now);
  }

  resize();
  requestAnimationFrame(loop);
  vscode.postMessage({ type: "ready" });
})();
