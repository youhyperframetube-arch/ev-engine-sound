import { ENGINES, MODES, Powertrain } from './powertrain.js?v=28';
import { TeslaObdLink } from './obd.js?v=28';
import { SamplePlayer } from './sampler.js?v=28';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const settings = Object.assign({ engine: 'b-v8', mode: 'normal', volume: 70, showAll: false },
   JSON.parse(localStorage.getItem('ev-engine-sound') || '{}'));
if (!settings.v2) { settings.v2 = true; settings.engine = 'b-v8'; } // recorded engines became the default
if (!ENGINES[settings.engine]) settings.engine = 'b-v8';
const save = () => localStorage.setItem('ev-engine-sound', JSON.stringify(settings));

// live vehicle state, written by the OBD link or by the demo pads
const car = { pedal: 0, speedKph: 0, gear: 'P', lastUpdate: 0,
              odometerKm: null, rangeKm: null, soc: null, battTempC: null, autopilot: false };
let source = 'none'; // 'none' | 'obd' | 'demo'
const powertrain = new Powertrain(ENGINES[settings.engine]);
powertrain.mode = MODES[settings.mode] || MODES.normal;

/* ---------------------------------------------------------------- audio */

const audio = {
   ctx: null,

   async start () {
      if (!this.ctx) {
         const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
         const sampleBus = this.sampleBus = ctx.createGain();
         this.sampler = new SamplePlayer(ctx, sampleBus);

         const highpass = ctx.createBiquadFilter();
         highpass.type = 'highpass'; highpass.frequency.value = 28;
         this.tone = ctx.createBiquadFilter();           // opens up with load and rpm
         this.tone.type = 'lowpass'; this.tone.Q.value = 0.4;
         this.drive = ctx.createGain();                  // how hard the saturation is pushed
         const shaper = ctx.createWaveShaper();          // soft saturation = exhaust rasp under load
         const curve = new Float32Array(2049);
         for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh(1.6 * (i / 1024 - 1));
         shaper.curve = curve; shaper.oversample = '2x';
         const comp = ctx.createDynamicsCompressor();
         comp.threshold.value = -16; comp.ratio.value = 5; comp.attack.value = 0.004; comp.release.value = 0.12;
         this.master = ctx.createGain();
         this.master.gain.value = 0;
         const limiter = ctx.createDynamicsCompressor();   // keeps the louder output from clipping
         limiter.threshold.value = -4; limiter.knee.value = 3; limiter.ratio.value = 20;
         limiter.attack.value = 0.002; limiter.release.value = 0.08;
         const trim = ctx.createGain(); trim.gain.value = 0.85;   // headroom for the limiter's make-up gain

         sampleBus.connect(highpass).connect(this.tone).connect(this.drive).connect(shaper)
            .connect(comp).connect(this.master).connect(limiter).connect(trim).connect(ctx.destination);
         this.outTap = trim;
         this.applyEngine();
      }
      await this.ctx.resume();
   },

   applyEngine () {
      if (!this.ctx) return;
      const e = powertrain.engine;
      this.sampleBus.gain.value = 0.7 * e.gain;
      note('');
      this.sampler.load(e.samples).catch((err) => note(err.message + ' (인터넷 연결 확인)'));
   },

   update () {
      if (!this.master || this.ctx.state !== 'running') return;
      const t = this.ctx.currentTime;
      const e = powertrain.engine;
      const load = powertrain.load;
      const rev = clamp(powertrain.rpm / e.redline, 0, 1);
      this.sampler.update(powertrain.rpm, t);
      // Loudness and brightness follow rpm first, like a real car: quiet and dark at idle and
      // when pulling away, opening up only as the revs climb. Load adds some on top.
      const r = clamp((powertrain.rpm - e.idle) / (e.redline - e.idle), 0, 1);
      const rr = Math.pow(r, 1.7);
      this.tone.frequency.setTargetAtTime((420 + 6800 * rr + 1400 * load * Math.sqrt(r)) * e.tone, t, 0.06);
      this.drive.gain.setTargetAtTime(0.35 + 1.4 * rr * (0.4 + 0.6 * load), t, 0.06);
      const level = powertrain.running ? 0.2 + 0.8 * rr * (0.45 + 0.55 * load) + 0.12 * load : 0;
      this.master.gain.setTargetAtTime(level * Math.pow(settings.volume / 100, 2) * 8, t, 0.04);
   }
};

/* ------------------------------------------------------------- OBD link */

function setStatus (state, text) {
   const el = $('status');
   el.dataset.state = state;
   el.querySelector('span').textContent = text;
}
function log (msg) {
   const el = $('log');
   el.textContent = (el.textContent + new Date().toTimeString().slice(0, 8) + ' ' + msg + '\n').slice(-4000);
   el.scrollTop = el.scrollHeight;
}
let toastTimer = null;
function note (text) {
   $('toast').textContent = text || '';
   $('toast').classList.toggle('show', !!text);
   clearTimeout(toastTimer);
   if (text) toastTimer = setTimeout(() => $('toast').classList.remove('show'), 7000);
}

const link = new TeslaObdLink({
   onData (d) {
      if (source !== 'obd') return;
      if (d.pedal !== undefined) car.pedal = d.pedal;
      if (d.speedKph !== undefined) car.speedKph = Math.max(0, Math.abs(d.speedKph) < 0.3 ? 0 : d.speedKph);
      if (d.gear) car.gear = d.gear;
      for (const k of ['odometerKm', 'rangeKm', 'soc', 'autopilot']) if (d[k] !== undefined) car[k] = d[k];
      // battery temperature: prefer pack temperature, fall back to cell or coolant temperature
      if (d.battTempC !== undefined) {
         const now = performance.now();
         if (d.battTempSrc <= (car.battTempSrc || 9) || now - (car.battTempAt || 0) > 5000) {
            car.battTempC = d.battTempC; car.battTempSrc = d.battTempSrc; car.battTempAt = now;
         }
      }
      if (d.odometerKm !== undefined) {
         if (settings.tripStart == null || d.odometerKm < settings.tripStart) { settings.tripStart = d.odometerKm; save(); }
      }
      car.lastUpdate = performance.now();
   },
   onStatus (state, text) { if (source === 'obd' || state === 'idle') setStatus(state, text); },
   onLog: log
});

async function toggleObd () {
   if (source === 'obd') {
      await link.disconnect();
      source = 'none';
      car.pedal = 0;
      $('btnObd').classList.remove('on');
      $('btnObd').textContent = 'OBD 연결';
      return;
   }
   if (!TeslaObdLink.supported) {
      note('이 브라우저는 웹 블루투스를 지원하지 않습니다. 안드로이드 Chrome에서 https 주소로 열어 주세요. (아이폰은 Bluefy 브라우저)');
      return;
   }
   setDemo(false);
   source = 'obd';
   note('');
   try {
      await link.connect(settings.showAll); // must come first: needs the tap's user activation
      await ensureEngine();
      $('btnObd').classList.add('on');
      $('btnObd').textContent = '연결 해제';
      openSheet(false);
   } catch (e) {
      source = 'none';
      log('연결 실패: ' + e.message);
      if (e.name === 'NotFoundError') setStatus('idle', '연결 안 됨');
      else { setStatus('error', '연결 실패'); note('연결 실패: ' + e.message); }
   }
}

/* ------------------------------------------------------------ demo mode */

const demo = { gas: 0, brake: 0 };

function setDemo (on) {
   if (on && source === 'obd') return;
   source = on ? 'demo' : (source === 'demo' ? 'none' : source);
   $('demo').classList.toggle('show', on);
   $('btnDemo').classList.toggle('on', on);
   if (on) { setStatus('demo', '데모 주행'); car.gear = 'D'; car.speedKph = 0; markGear(); }
   else if (source === 'none') { setStatus('idle', '연결 안 됨'); car.pedal = 0; car.speedKph = 0; car.gear = 'P'; car.autopilot = false; $('btnAp').classList.remove('on'); }
}

function bindPad (el, key) {
   const fill = el.querySelector('.fill');
   const set = (ev) => {
      const r = el.getBoundingClientRect();
      demo[key] = clamp(1 - (ev.clientY - r.top) / r.height, 0, 1);
      fill.style.height = demo[key] * 100 + '%';
   };
   const release = () => { demo[key] = 0; fill.style.height = '0'; };
   el.addEventListener('pointerdown', (ev) => { el.setPointerCapture(ev.pointerId); set(ev); });
   el.addEventListener('pointermove', (ev) => { if (el.hasPointerCapture(ev.pointerId)) set(ev); });
   el.addEventListener('pointerup', release);
   el.addEventListener('pointercancel', release);
}

function markGear () {
   document.querySelectorAll('#segGear button').forEach(b => b.classList.toggle('on', b.dataset.g === car.gear));
}

// crude longitudinal model so the app can be tried without the car
function demoStep (dt) {
   car.pedal = demo.gas;
   let v = car.speedKph / 3.6;
   const driving = car.gear === 'D' || car.gear === 'R';
   let a = -0.12 - 0.00045 * v * v - demo.brake * 8;
   if (driving) {
      a += demo.gas * 5.2 * Math.max(0, 1 - v / (car.gear === 'R' ? 8 : 64));
      if (demo.gas < 0.03) a -= Math.min(1.6, v * 0.4); // regen
   }
   v = Math.max(0, v + a * dt);
   car.speedKph = v * 3.6;
   car.lastUpdate = performance.now();
}

/* ------------------------------------------------------------ main loop */

let wakeLock = null;
async function keepAwake () {
   try { if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
   } } catch (e) {}
}

async function ensureEngine () {
   await audio.start();
   if (!powertrain.running) {
      powertrain.start();
      $('btnEngine').textContent = '시동 끄기';
      $('btnEngine').classList.remove('primary');
      keepAwake();
   }
}

async function toggleEngine () {
   if (powertrain.running) {
      powertrain.stop();
      $('btnEngine').textContent = '시동';
      $('btnEngine').classList.add('primary');
      if (wakeLock) wakeLock.release();
   } else {
      try { await ensureEngine(); } catch (e) { note('오디오를 시작하지 못했습니다: ' + e.message); }
   }
}

let last = performance.now();
function tick () {
   const now = performance.now();
   const dt = Math.min(0.1, (now - last) / 1000);
   last = now;
   if (source === 'demo') demoStep(dt);
   if (car.odometerKm == null) tripKm += car.speedKph * dt / 3600; // demo: count locally
   // stale data: never leave the engine screaming if the link drops
   if (source === 'obd' && now - car.lastUpdate > 1500) { car.pedal = 0; car.autopilot = false; }
   powertrain.update(dt, car.pedal, car.speedKph, source === 'none' ? 'P' : car.gear);
   audio.update();
}
setInterval(tick, 16);

/* -------------------------------------------------------------- cluster */

const canvas = $('cluster');
const g = canvas.getContext('2d');
const A0 = Math.PI * 0.75, A1 = Math.PI * 2.25;   // 270 degree sweep, open at the bottom
const SPEED_MAX = 260;
const shown = { speed: 0, rpm: 0 };               // eased values for smooth needles
let tripKm = 0;
let engineFlash = 0;
let engineHit = null; // screen rectangle of the engine name, set while drawing

function ringGradient (cx, cy, r) {
   const gr = g.createLinearGradient(cx, cy - r, cx, cy + r);
   gr.addColorStop(0, '#c9ced6'); gr.addColorStop(0.5, '#4b5058'); gr.addColorStop(1, '#1a1c20');
   return gr;
}

// value arc with a glowing edge and a lit pointer at the current value
function dial ({ cx, cy, r, max, value, major, minor, label, redFrom, fmt }) {
   const ang = (v) => A0 + (A1 - A0) * clamp(v / max, 0, 1);
   const s = r / 200;

   // bezel
   g.lineCap = 'butt';
   g.beginPath(); g.arc(cx, cy, r, A0 - 0.06, A1 + 0.06);
   g.strokeStyle = ringGradient(cx, cy, r); g.lineWidth = 3 * s; g.stroke();

   // dark face
   const face = g.createRadialGradient(cx, cy, r * 0.1, cx, cy, r);
   face.addColorStop(0, '#0c0d10'); face.addColorStop(0.85, '#07080a'); face.addColorStop(1, '#000');
   g.beginPath(); g.arc(cx, cy, r - 2 * s, 0, Math.PI * 2); g.fillStyle = face; g.fill();

   // swept area glow
   const vAng = ang(value);
   if (value > max * 0.003) {
      const sweep = g.createRadialGradient(cx, cy, r * 0.55, cx, cy, r * 0.96);
      sweep.addColorStop(0, 'rgba(255,40,20,0)');
      sweep.addColorStop(0.75, 'rgba(255,50,25,.16)');
      sweep.addColorStop(1, 'rgba(255,70,30,.42)');
      g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, r * 0.96, A0, vAng); g.closePath();
      g.fillStyle = sweep; g.fill();
   }

   // red zone
   if (redFrom) {
      g.beginPath(); g.arc(cx, cy, r * 0.9, ang(redFrom), A1);
      g.strokeStyle = 'rgba(255,45,30,.75)'; g.lineWidth = 7 * s; g.stroke();
   }

   // ticks
   for (let v = 0; v <= max + 1e-6; v += minor) {
      const a = ang(v), isMajor = Math.abs(v / major - Math.round(v / major)) < 1e-6;
      const r1 = r * 0.955, r2 = r * (isMajor ? 0.86 : 0.91);
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      g.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
      g.strokeStyle = v <= value ? '#ffb199' : (redFrom && v >= redFrom ? '#ff4b3a' : '#9aa0a8');
      g.lineWidth = (isMajor ? 3 : 1.4) * s; g.stroke();
      if (isMajor) {
         const rt = r * 0.74;
         g.fillStyle = redFrom && v >= redFrom ? '#ff4b3a' : '#e8ebef';
         g.font = `600 ${Math.round(26 * s)}px system-ui, sans-serif`;
         g.textAlign = 'center'; g.textBaseline = 'middle';
         g.fillText(fmt(v), cx + Math.cos(a) * rt, cy + Math.sin(a) * rt);
      }
   }

   // pointer: a short lit blade near the rim
   g.save();
   g.shadowColor = 'rgba(255,60,30,.95)'; g.shadowBlur = 18 * s;
   g.beginPath();
   g.moveTo(cx + Math.cos(vAng) * r * 0.6, cy + Math.sin(vAng) * r * 0.6);
   g.lineTo(cx + Math.cos(vAng) * r * 0.97, cy + Math.sin(vAng) * r * 0.97);
   g.strokeStyle = '#ff5a36'; g.lineWidth = 5 * s; g.lineCap = 'round'; g.stroke();
   g.beginPath();
   g.moveTo(cx + Math.cos(vAng) * r * 0.62, cy + Math.sin(vAng) * r * 0.62);
   g.lineTo(cx + Math.cos(vAng) * r * 0.95, cy + Math.sin(vAng) * r * 0.95);
   g.strokeStyle = '#fff1ea'; g.lineWidth = 1.6 * s; g.stroke();
   g.restore();

   // unit label on the open bottom
   g.fillStyle = '#7d848e'; g.font = `500 ${Math.round(15 * s)}px system-ui, sans-serif`;
   g.textAlign = 'center'; g.textBaseline = 'middle';
   g.fillText(label, cx, cy + r * 0.78);
}

// small side gauge on the outer edge of a dial.
// from/to are angles; marks: [[fraction, text], ...]; value 0..1 or null (no data)
function sideGauge ({ cx, cy, r, from, to, ccw, value, marks, warnBelow, warnAbove, icon, caption }) {
   const s = r / 120;
   const at = (f) => from + (to - from) * f;
   g.lineCap = 'butt';
   g.beginPath(); g.arc(cx, cy, r, from, to, ccw);
   g.strokeStyle = '#1c1f24'; g.lineWidth = 10 * s; g.stroke();
   if (value != null) {
      const v = clamp(value, 0, 1);
      const warn = (warnBelow != null && v < warnBelow) || (warnAbove != null && v > warnAbove);
      g.save(); g.shadowColor = warn ? 'rgba(255,170,0,.9)' : 'rgba(255,60,30,.85)'; g.shadowBlur = 12 * s;
      g.beginPath(); g.arc(cx, cy, r, from, at(v), ccw);
      g.strokeStyle = warn ? '#ffb000' : '#ff4a2a'; g.lineWidth = 10 * s; g.stroke(); g.restore();
   }
   g.fillStyle = '#c9ced6'; g.font = `600 ${Math.round(13 * s)}px system-ui, sans-serif`;
   g.textAlign = 'center'; g.textBaseline = 'middle';
   for (const [f, text] of marks) {
      const a = at(f);
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * (r - 7 * s), cy + Math.sin(a) * (r - 7 * s));
      g.lineTo(cx + Math.cos(a) * (r + 7 * s), cy + Math.sin(a) * (r + 7 * s));
      g.strokeStyle = '#c9ced6'; g.lineWidth = 2 * s; g.stroke();
      const rt = r + 20 * s;
      g.fillText(text, cx + Math.cos(a) * rt, cy + Math.sin(a) * rt);
   }
   const ia = at(0.5), ir = r + 30 * s;
   const ix = cx + Math.cos(ia) * ir, iy = cy + Math.sin(ia) * ir;
   g.font = `${Math.round(18 * s)}px system-ui, sans-serif`;
   g.fillText(icon, ix, iy);
   if (caption) {
      // value next to the empty/cold end, on the side facing the dial
      const ea = at(0), er = r + 20 * s;
      const inward = Math.cos(ea) < 0 ? 1 : -1;
      const x = cx + Math.cos(ea) * er + inward * 22 * s, y = cy + Math.sin(ea) * er + 10 * s;
      g.textAlign = inward > 0 ? 'left' : 'right';
      g.textBaseline = 'middle';
      g.fillStyle = '#eef1f4'; g.font = `700 ${Math.round(24 * s)}px system-ui, sans-serif`;
      const w = g.measureText(caption[0]).width;
      g.fillText(caption[0], x, y);
      g.fillStyle = '#7d848e'; g.font = `600 ${Math.round(13 * s)}px system-ui, sans-serif`;
      g.fillText(caption[1], x + inward * (w + 5 * s), y + 3 * s);
      g.textAlign = 'center';
   }
}

// road in the centre column: lane lines that scroll with speed, a rainbow road while
// Autopilot is steering, and the car seen from behind once it is moving
let roadPhase = 0, lastRoad = performance.now(), carShow = 0;
function drawRoad (cx, y0, y1, s) {
   const now = performance.now();
   const dt = Math.min(0.1, (now - lastRoad) / 1000); lastRoad = now;
   roadPhase = (roadPhase + dt * car.speedKph / 40) % 1;
   // show the car once it is in drive or reverse, or moving
   const moving = source !== 'none' && (car.speedKph > 1 || car.gear === 'D' || car.gear === 'R');
   carShow += ((moving ? 1 : 0) - carShow) * Math.min(1, dt * 4);

   const top = 12 * s, bot = 92 * s;                 // half widths at the horizon / at the bottom
   const P = (t) => t * t;                           // perspective: rows bunch up near the horizon
   const yAt = (t) => y0 + (y1 - y0) * P(t);
   const wAt = (t) => top + (bot - top) * P(t);

   if (car.autopilot) {
      // rainbow road
      const rows = 26;
      for (let i = 0; i < rows; i++) {
         const ta = i / rows, tb = (i + 1) / rows;
         const hue = (i * 22 - now * 0.15) % 360;
         g.fillStyle = `hsla(${hue < 0 ? hue + 360 : hue}, 95%, 58%, ${0.25 + 0.5 * tb})`;
         g.beginPath();
         g.moveTo(cx - wAt(ta), yAt(ta)); g.lineTo(cx + wAt(ta), yAt(ta));
         g.lineTo(cx + wAt(tb), yAt(tb)); g.lineTo(cx - wAt(tb), yAt(tb));
         g.closePath(); g.fill();
      }
      g.save(); g.shadowColor = 'rgba(255,255,255,.8)'; g.shadowBlur = 8 * s;
      g.strokeStyle = 'rgba(255,255,255,.85)'; g.lineWidth = 2 * s;
      g.beginPath();
      g.moveTo(cx - wAt(0), yAt(0)); g.lineTo(cx - wAt(1), yAt(1));
      g.moveTo(cx + wAt(0), yAt(0)); g.lineTo(cx + wAt(1), yAt(1));
      g.stroke(); g.restore();
   } else {
      g.strokeStyle = 'rgba(255,60,30,.38)'; g.lineWidth = 1.5 * s;
      g.beginPath();
      g.moveTo(cx - wAt(0), yAt(0)); g.lineTo(cx - wAt(1), yAt(1));
      g.moveTo(cx + wAt(0), yAt(0)); g.lineTo(cx + wAt(1), yAt(1));
      g.stroke();
   }
   // centre dashes scrolling towards the driver
   g.fillStyle = car.autopilot ? 'rgba(255,255,255,.7)' : 'rgba(255,90,50,.45)';
   for (let k = 0; k < 6; k++) {
      const ta = (k + roadPhase) / 6, tb = ta + 0.07;
      if (tb > 1) continue;
      const wa = 0.9 * s + 2.2 * s * P(ta), wb = 0.9 * s + 2.2 * s * P(tb);
      g.beginPath();
      g.moveTo(cx - wa, yAt(ta)); g.lineTo(cx + wa, yAt(ta));
      g.lineTo(cx + wb, yAt(tb)); g.lineTo(cx - wb, yAt(tb)); g.closePath(); g.fill();
   }

   if (carShow > 0.02) drawCar(cx, yAt(0.74), 64 * s, carShow);
}

// generic red electric sedan seen from behind (original drawing, no brand marks)
function drawCar (cx, cy, w, alpha) {
   const h = w * 0.62;
   const bob = Math.sin(performance.now() / 140) * 0.01 * w * Math.min(1, car.speedKph / 30);
   const coasting = car.pedal < 0.02;
   g.save();
   g.globalAlpha = alpha;
   g.translate(cx, cy + bob);

   // ground shadow
   const sh = g.createRadialGradient(0, h * 0.42, 0, 0, h * 0.42, w * 0.7);
   sh.addColorStop(0, 'rgba(0,0,0,.85)'); sh.addColorStop(1, 'rgba(0,0,0,0)');
   g.fillStyle = sh; g.beginPath(); g.ellipse(0, h * 0.42, w * 0.68, h * 0.16, 0, 0, Math.PI * 2); g.fill();

   // tyres with a hint of rim
   for (const x of [-0.5, 0.33]) {
      g.fillStyle = '#08080a';
      g.beginPath(); g.roundRect(w * x, h * 0.12, w * 0.17, h * 0.38, w * 0.045); g.fill();
      g.fillStyle = '#2b2e33';
      g.beginPath(); g.roundRect(w * (x + 0.035), h * 0.2, w * 0.1, h * 0.2, w * 0.02); g.fill();
   }

   // mirrors
   g.fillStyle = '#9e0d15';
   g.beginPath(); g.ellipse(-w * 0.47, -h * 0.3, w * 0.06, h * 0.045, -0.2, 0, Math.PI * 2); g.fill();
   g.beginPath(); g.ellipse(w * 0.47, -h * 0.3, w * 0.06, h * 0.045, 0.2, 0, Math.PI * 2); g.fill();

   // body
   const body = g.createLinearGradient(0, -h * 0.6, 0, h * 0.42);
   body.addColorStop(0, '#ff6b6f'); body.addColorStop(0.35, '#e0222b'); body.addColorStop(0.7, '#a50f17'); body.addColorStop(1, '#4a0508');
   g.fillStyle = body;
   g.beginPath();
   g.moveTo(-w * 0.29, -h * 0.58);
   g.quadraticCurveTo(0, -h * 0.68, w * 0.29, -h * 0.58);      // roof
   g.quadraticCurveTo(w * 0.4, -h * 0.28, w * 0.52, -h * 0.1);  // C-pillar to hip
   g.quadraticCurveTo(w * 0.58, h * 0.08, w * 0.52, h * 0.34);
   g.quadraticCurveTo(0, h * 0.4, -w * 0.52, h * 0.34);
   g.quadraticCurveTo(-w * 0.58, h * 0.08, -w * 0.52, -h * 0.1);
   g.quadraticCurveTo(-w * 0.4, -h * 0.28, -w * 0.29, -h * 0.58);
   g.closePath(); g.fill();

   // side light on the hips
   const hip = g.createLinearGradient(-w * 0.55, 0, w * 0.55, 0);
   hip.addColorStop(0, 'rgba(255,255,255,.18)'); hip.addColorStop(0.15, 'rgba(255,255,255,0)');
   hip.addColorStop(0.85, 'rgba(255,255,255,0)'); hip.addColorStop(1, 'rgba(255,255,255,.12)');
   g.fillStyle = hip; g.fill();

   // rear glass
   const glass = g.createLinearGradient(0, -h * 0.56, 0, -h * 0.16);
   glass.addColorStop(0, '#3a414c'); glass.addColorStop(0.5, '#141820'); glass.addColorStop(1, '#06070a');
   g.fillStyle = glass;
   g.beginPath();
   g.moveTo(-w * 0.24, -h * 0.53);
   g.quadraticCurveTo(0, -h * 0.61, w * 0.24, -h * 0.53);
   g.lineTo(w * 0.36, -h * 0.17);
   g.quadraticCurveTo(0, -h * 0.13, -w * 0.36, -h * 0.17);
   g.closePath(); g.fill();
   // glass reflection streak
   g.fillStyle = 'rgba(255,255,255,.12)';
   g.beginPath();
   g.moveTo(-w * 0.12, -h * 0.55); g.lineTo(-w * 0.03, -h * 0.55); g.lineTo(-w * 0.18, -h * 0.18); g.lineTo(-w * 0.27, -h * 0.18);
   g.closePath(); g.fill();
   // roof highlight
   g.strokeStyle = 'rgba(255,200,200,.45)'; g.lineWidth = w * 0.012;
   g.beginPath(); g.moveTo(-w * 0.2, -h * 0.6); g.quadraticCurveTo(0, -h * 0.665, w * 0.2, -h * 0.6); g.stroke();

   // trunk lip / spoiler line
   g.strokeStyle = 'rgba(0,0,0,.4)'; g.lineWidth = w * 0.012;
   g.beginPath(); g.moveTo(-w * 0.42, -h * 0.12); g.quadraticCurveTo(0, -h * 0.07, w * 0.42, -h * 0.12); g.stroke();

   // tail lights: wrap-around clusters joined by a thin light strip
   const glow = coasting ? 1 : 0.55;
   g.save();
   g.shadowColor = '#ff2a1a'; g.shadowBlur = w * 0.2 * glow;
   g.fillStyle = '#ff3b24';
   g.beginPath();
   g.moveTo(-w * 0.53, -h * 0.06); g.lineTo(-w * 0.24, -h * 0.03); g.lineTo(-w * 0.26, h * 0.04); g.lineTo(-w * 0.52, h * 0.04);
   g.closePath(); g.fill();
   g.beginPath();
   g.moveTo(w * 0.53, -h * 0.06); g.lineTo(w * 0.24, -h * 0.03); g.lineTo(w * 0.26, h * 0.04); g.lineTo(w * 0.52, h * 0.04);
   g.closePath(); g.fill();
   g.fillStyle = `rgba(255,90,60,${0.45 + 0.4 * glow})`;
   g.fillRect(-w * 0.24, -h * 0.015, w * 0.48, h * 0.018);
   g.restore();
   // light inner detail
   g.fillStyle = '#ffd3c9';
   g.fillRect(-w * 0.48, -h * 0.025, w * 0.13, h * 0.014);
   g.fillRect(w * 0.35, -h * 0.025, w * 0.13, h * 0.014);

   // plate recess
   g.fillStyle = 'rgba(0,0,0,.35)';
   g.beginPath(); g.roundRect(-w * 0.13, h * 0.08, w * 0.26, h * 0.1, w * 0.015); g.fill();
   g.fillStyle = 'rgba(230,232,236,.85)';
   g.beginPath(); g.roundRect(-w * 0.11, h * 0.095, w * 0.22, h * 0.07, w * 0.01); g.fill();

   // diffuser and reflectors
   g.fillStyle = '#121316';
   g.beginPath();
   g.moveTo(-w * 0.44, h * 0.24); g.lineTo(w * 0.44, h * 0.24); g.lineTo(w * 0.4, h * 0.36); g.lineTo(-w * 0.4, h * 0.36);
   g.closePath(); g.fill();
   g.strokeStyle = '#26282d'; g.lineWidth = w * 0.008;
   for (const x of [-0.18, -0.06, 0.06, 0.18]) {
      g.beginPath(); g.moveTo(w * x, h * 0.25); g.lineTo(w * x * 0.95, h * 0.35); g.stroke();
   }
   g.fillStyle = '#7a0b10';
   g.fillRect(-w * 0.43, h * 0.2, w * 0.07, h * 0.025);
   g.fillRect(w * 0.36, h * 0.2, w * 0.07, h * 0.025);
   g.restore();
}

/* ---------------------------------------------------------------- views */
// Every view draws into a 1050 x 500 unit box (c.s = pixels per unit, origin c.ox / c.oy).

const F = (c, px, weight = 600, mono = false) => `${weight} ${Math.max(1, Math.round(px * c.s))}px ${mono ? 'ui-monospace, monospace' : 'system-ui, sans-serif'}`;
function txt (c, str, x, y, px, color, { weight = 600, align = 'center', mono = false } = {}) {
   g.font = F(c, px, weight, mono); g.fillStyle = color; g.textAlign = align; g.textBaseline = 'middle';
   g.fillText(str, c.ox + x * c.s, c.oy + y * c.s);
}
const X = (c, x) => c.ox + x * c.s, Y = (c, y) => c.oy + y * c.s;

// tappable engine name
function engineChip (c, x, y, dark = true) {
   const s = c.s, cx = X(c, x), ny = Y(c, y);
   g.font = F(c, 16); g.textAlign = 'center'; g.textBaseline = 'middle';
   const label = c.e.name + '  ›';
   const w = g.measureText(label).width + 26 * s, h = 30 * s;
   const flash = clamp(1 - (performance.now() - engineFlash) / 400, 0, 1);
   g.beginPath(); g.roundRect(cx - w / 2, ny - h / 2, w, h, h / 2);
   g.fillStyle = `rgba(255,74,42,${0.08 + 0.35 * flash})`; g.fill();
   g.strokeStyle = dark ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.18)'; g.lineWidth = 1; g.stroke();
   g.fillStyle = dark ? '#e3e6ea' : '#20242a'; g.fillText(label, cx, ny + 1 * s);
   const pad = 10 * s;
   engineHit = { x0: cx - w / 2 - pad, x1: cx + w / 2 + pad, y0: ny - h / 2 - pad, y1: ny + h / 2 + pad };
}

// 270 degree ring: track plus a coloured value arc
function ring (c, x, y, r, frac, color, width = 10, track = 'rgba(255,255,255,.1)') {
   const cx = X(c, x), cy = Y(c, y), R = r * c.s;
   g.lineCap = 'round'; g.lineWidth = width * c.s;
   g.beginPath(); g.arc(cx, cy, R, A0, A1); g.strokeStyle = track; g.stroke();
   if (frac != null && frac > 0.002) {
      g.beginPath(); g.arc(cx, cy, R, A0, A0 + (A1 - A0) * clamp(frac, 0, 1)); g.strokeStyle = color; g.stroke();
   }
   g.lineCap = 'butt';
}

// horizontal bar with a value fill
function bar (c, x, y, w, h, frac, color, track = 'rgba(255,255,255,.1)') {
   g.beginPath(); g.roundRect(X(c, x), Y(c, y), w * c.s, h * c.s, h * c.s / 2); g.fillStyle = track; g.fill();
   if (frac != null && frac > 0.002) {
      g.beginPath(); g.roundRect(X(c, x), Y(c, y), Math.max(h, w * clamp(frac, 0, 1)) * c.s, h * c.s, h * c.s / 2);
      g.fillStyle = color; g.fill();
   }
}

function statusDot (c, x, y, color = '#7d848e') {
   const st = $('status').dataset.state;
   const dotColor = { live: '#30d158', demo: '#30d158', connecting: '#ff8a1f', connected: '#ff8a1f', error: '#ff3b2f' }[st] || '#4a525d';
   g.beginPath(); g.arc(X(c, x), Y(c, y), 4.5 * c.s, 0, Math.PI * 2); g.fillStyle = dotColor; g.fill();
   txt(c, source === 'obd' ? 'OBD' : source === 'demo' ? 'DEMO' : 'OFF', x + 10, y, 13, color, { align: 'left' });
}

// P R N D row with the current position lit
function prnd (c, x, y, px, on, off, gap = 1.5) {
   ['P', 'R', 'N', 'D'].forEach((k, i) => txt(c, k, x + i * px * gap, y, px, k === c.drive ? on : off, { weight: k === c.drive ? 800 : 600 }));
}

const socColor = (v) => v == null ? '#4a525d' : v < 0.15 ? '#ff3b2f' : v < 0.3 ? '#ff8a1f' : '#30d158';
const tempColor = (t) => t == null ? '#4a525d' : t > 50 ? '#ff3b2f' : t < 10 ? '#56b4ff' : '#ffb347';

/* -- view: road. Big speed on the left, the road in the middle, the car's data on the right */
function viewRoad (c) {
   const e = c.e, hot = shown.rpm > e.redline * 0.9;
   txt(c, String(Math.round(car.speedKph)), 205, 190, 170, '#f4f6f8', { weight: 700 });
   txt(c, 'km/h', 205, 290, 22, '#7d848e', { weight: 500 });
   // rev bar
   bar(c, 60, 335, 290, 14, shown.rpm / c.rpmMax, hot ? '#ff3b2f' : '#ff7a3a');
   g.fillStyle = 'rgba(255,59,47,.55)';
   g.fillRect(X(c, 60 + 290 * e.redline / c.rpmMax), Y(c, 331), 2 * c.s, 22 * c.s);
   txt(c, String(Math.round(shown.rpm / 10) * 10) + ' rpm', 60, 372, 18, '#aeb4bd', { align: 'left', mono: true });
   txt(c, c.gearText, 350, 372, 22, '#f4f6f8', { align: 'right', weight: 800 });
   bar(c, 60, 400, 290, 6, car.pedal, '#56b4ff');
   txt(c, '페달 ' + Math.round(car.pedal * 100) + '%', 60, 422, 13, '#7d848e', { align: 'left' });

   if (car.autopilot) txt(c, 'AUTOPILOT', 525, 62, 18, '#56b4ff', { weight: 800 });
   else txt(c, c.modeName, 525, 62, 18, c.sport ? '#ff4a2a' : '#56b4ff', { weight: 800 });
   engineChip(c, 525, 98);
   drawRoad(X(c, 525), Y(c, 130), Y(c, 452), c.s * 1.9);

   // right column
   txt(c, c.clock, 990, 62, 24, '#d8dce1', { align: 'right' });
   prnd(c, 730, 62, 22, '#f4f6f8', '#4a525d');
   const rx = 720, rw = 270;
   txt(c, '배터리', rx, 132, 14, '#7d848e', { align: 'left' });
   txt(c, c.soc == null ? '--%' : Math.round(c.soc * 100) + '%', rx + rw, 132, 20, '#f4f6f8', { align: 'right', weight: 700 });
   bar(c, rx, 150, rw, 12, c.soc, socColor(c.soc));
   txt(c, '주행 가능', rx, 200, 14, '#7d848e', { align: 'left' });
   txt(c, c.range + ' km', rx + rw, 200, 26, '#f4f6f8', { align: 'right', weight: 700 });
   txt(c, '배터리 온도', rx, 250, 14, '#7d848e', { align: 'left' });
   txt(c, c.temp == null ? '--°C' : Math.round(c.temp) + '°C', rx + rw, 250, 26, tempColor(c.temp), { align: 'right', weight: 700 });
   txt(c, '트립', rx, 300, 14, '#7d848e', { align: 'left' });
   txt(c, c.trip.toFixed(1) + ' km', rx + rw, 300, 26, '#f4f6f8', { align: 'right', weight: 700 });
   txt(c, '엔진 부하', rx, 350, 14, '#7d848e', { align: 'left' });
   bar(c, rx + 90, 344, rw - 90, 10, powertrain.load, '#ff7a3a');
   txt(c, 'ODO ' + c.total + ' km', rx + rw, 420, 14, '#7d848e', { align: 'right', mono: true });
   statusDot(c, rx + 4, 420);
}

/* -- view: rings. Speed and revs in the middle ring, the rest in small rings around it */
function viewRings (c) {
   const e = c.e;
   // centre: speed outside, revs inside
   ring(c, 525, 240, 178, shown.speed / SPEED_MAX, '#56b4ff', 14);
   ring(c, 525, 240, 152, shown.rpm / c.rpmMax, shown.rpm > e.redline * 0.9 ? '#ff3b2f' : '#ff7a3a', 9);
   txt(c, String(Math.round(car.speedKph)), 525, 215, 110, '#f4f6f8', { weight: 700 });
   txt(c, 'km/h', 525, 285, 18, '#7d848e', { weight: 500 });
   txt(c, c.gearText, 525, 345, 34, '#f4f6f8', { weight: 800 });
   txt(c, String(Math.round(shown.rpm / 10) * 10) + ' rpm', 525, 386, 16, '#aeb4bd', { mono: true });

   // inner left: trip computer
   ring(c, 268, 250, 104, null, '#fff', 4);
   txt(c, '주행', 268, 188, 14, '#7d848e');
   txt(c, c.trip.toFixed(1) + ' km', 268, 222, 26, '#f4f6f8', { weight: 700 });
   txt(c, 'TRIP', 268, 246, 11, '#7d848e');
   txt(c, c.total, 268, 280, 20, '#d8dce1', { mono: true });
   txt(c, 'ODO km', 268, 302, 11, '#7d848e');
   // far left: battery temperature
   ring(c, 88, 250, 62, c.temp == null ? null : c.temp / 60, tempColor(c.temp), 7);
   txt(c, c.temp == null ? '--°' : Math.round(c.temp) + '°C', 88, 246, 26, '#f4f6f8', { weight: 700 });
   txt(c, '배터리 온도', 88, 334, 12, '#7d848e');
   // inner right: battery
   ring(c, 782, 250, 104, c.soc, socColor(c.soc), 9);
   txt(c, c.soc == null ? '--' : Math.round(c.soc * 100) + '%', 782, 226, 40, '#f4f6f8', { weight: 700 });
   txt(c, c.range + ' km', 782, 272, 22, '#d8dce1', { weight: 600 });
   txt(c, '주행 가능', 782, 298, 11, '#7d848e');
   // far right: clock
   ring(c, 962, 250, 62, (new Date().getSeconds()) / 60, '#7d848e', 4);
   txt(c, c.clock, 962, 246, 26, '#f4f6f8', { weight: 700 });
   txt(c, c.modeName, 962, 334, 12, c.sport ? '#ff4a2a' : '#56b4ff', { weight: 800 });

   // top and bottom rows
   engineChip(c, 525, 428);
   if (car.autopilot) txt(c, 'AUTOPILOT', 268, 110, 14, '#56b4ff', { weight: 800 });
   prnd(c, 730, 110, 18, '#f4f6f8', '#4a525d');
   txt(c, '페달', 180, 462, 12, '#7d848e', { align: 'right' });
   bar(c, 190, 457, 290, 8, car.pedal, '#56b4ff');
   txt(c, '부하', 580, 462, 12, '#7d848e', { align: 'right' });
   bar(c, 590, 457, 290, 8, powertrain.load, '#ff7a3a');
   statusDot(c, 60, 110);
}

/* -- view: day. Light theme, speed left, the road on a dark panel, data cards right */
function viewDay (c) {
   const ink = '#16191e', dim = '#6b7280', track = 'rgba(0,0,0,.1)';
   g.fillStyle = '#e9edf2'; g.fillRect(0, 0, c.W, c.H);
   txt(c, String(Math.round(car.speedKph)), 190, 200, 170, ink, { weight: 700 });
   txt(c, 'km/h', 190, 300, 22, dim, { weight: 500 });
   bar(c, 50, 340, 280, 12, shown.rpm / c.rpmMax, shown.rpm > c.e.redline * 0.9 ? '#e0281c' : '#ff7a3a', track);
   txt(c, String(Math.round(shown.rpm / 10) * 10) + ' rpm', 50, 374, 18, dim, { align: 'left', mono: true });
   txt(c, c.gearText, 330, 374, 22, ink, { align: 'right', weight: 800 });
   txt(c, c.clock, 50, 438, 24, ink, { align: 'left' });
   prnd(c, 150, 438, 20, ink, '#b3bac4');

   // road on a dark panel
   g.beginPath(); g.roundRect(X(c, 370), Y(c, 28), 330 * c.s, 444 * c.s, 26 * c.s); g.fillStyle = '#0b0d10'; g.fill();
   g.save(); g.clip();
   txt(c, car.autopilot ? 'AUTOPILOT' : c.modeName, 535, 62, 16, car.autopilot || !c.sport ? '#56b4ff' : '#ff4a2a', { weight: 800 });
   engineChip(c, 535, 100);
   drawRoad(X(c, 535), Y(c, 135), Y(c, 455), c.s * 1.6);
   g.restore();

   const card = (y, label, value, frac, color) => {
      g.beginPath(); g.roundRect(X(c, 730), Y(c, y), 270 * c.s, 78 * c.s, 16 * c.s); g.fillStyle = '#fff'; g.fill();
      txt(c, label, 750, y + 24, 13, dim, { align: 'left' });
      txt(c, value, 980, y + 30, 26, ink, { align: 'right', weight: 700 });
      bar(c, 750, y + 56, 230, 7, frac, color, track);
   };
   card(28, '배터리 · ' + c.range + ' km', c.soc == null ? '--%' : Math.round(c.soc * 100) + '%', c.soc, socColor(c.soc));
   card(118, '배터리 온도', c.temp == null ? '--°C' : Math.round(c.temp) + '°C', c.temp == null ? null : c.temp / 60, tempColor(c.temp));
   card(208, '페달', Math.round(car.pedal * 100) + '%', car.pedal, '#2f8fe6');
   card(298, '엔진 부하', Math.round(powertrain.load * 100) + '%', powertrain.load, '#ff7a3a');
   txt(c, 'TRIP ' + c.trip.toFixed(1) + ' km', 750, 410, 15, ink, { align: 'left', weight: 700 });
   txt(c, 'ODO ' + c.total + ' km', 750, 438, 13, dim, { align: 'left', mono: true });
   statusDot(c, 290, 438, dim);
}

/* -- view: data. Every value the app knows, plus the last minute as a graph */
const history = [];
let lastSample = 0;
function sampleHistory () {
   const now = performance.now();
   if (now - lastSample < 250) return;
   lastSample = now;
   history.push([car.speedKph, powertrain.rpm, car.pedal]);
   if (history.length > 240) history.shift();
}
function viewData (c) {
   const e = c.e;
   txt(c, '차량 정보', 210, 40, 20, '#f4f6f8', { align: 'left', weight: 700 });
   txt(c, c.clock, 985, 40, 20, '#d8dce1', { align: 'right' });
   engineChip(c, 800, 40);
   const ap = car.autopilot ? '켜짐' : '꺼짐';
   const link = source === 'obd' ? 'OBD 수신' : source === 'demo' ? '데모' : '꺼짐';
   const cells = [
      ['속도', Math.round(car.speedKph) + '', 'km/h', '#f4f6f8'],
      ['엔진 회전', Math.round(shown.rpm / 10) * 10 + '', 'rpm', shown.rpm > e.redline * 0.9 ? '#ff3b2f' : '#f4f6f8'],
      ['기어', c.gearText, c.drive, '#f4f6f8'],
      ['주행 모드', c.sport ? '스포츠' : '일반', '', c.sport ? '#ff4a2a' : '#56b4ff'],
      ['가속 페달', Math.round(car.pedal * 100) + '', '%', '#56b4ff'],
      ['엔진 부하', Math.round(powertrain.load * 100) + '', '%', '#ff7a3a'],
      ['배터리', c.soc == null ? '--' : Math.round(c.soc * 100) + '', '%', socColor(c.soc)],
      ['주행 가능', c.range, 'km', '#f4f6f8'],
      ['배터리 온도', c.temp == null ? '--' : c.temp.toFixed(1), '°C', tempColor(c.temp)],
      ['총 주행', c.total, 'km', '#d8dce1'],
      ['트립', c.trip.toFixed(1), 'km', '#d8dce1'],
      ['오토파일럿', ap, link, car.autopilot ? '#56b4ff' : '#7d848e']
   ];
   const cw = 240, ch = 72, gx = 10, gy = 8, x0 = 30, y0 = 70;
   cells.forEach(([label, value, unit, color], i) => {
      const x = x0 + (i % 4) * (cw + gx), y = y0 + Math.floor(i / 4) * (ch + gy);
      g.beginPath(); g.roundRect(X(c, x), Y(c, y), cw * c.s, ch * c.s, 12 * c.s); g.fillStyle = 'rgba(255,255,255,.06)'; g.fill();
      txt(c, label, x + 14, y + 20, 12, '#7d848e', { align: 'left' });
      txt(c, value, x + 14, y + 48, 26, color, { align: 'left', weight: 700 });
      txt(c, unit, x + cw - 14, y + 50, 13, '#7d848e', { align: 'right' });
   });
   // last minute: speed (blue) and revs (orange)
   const gx0 = 30, gy0 = 318, gw = 990, gh = 150;
   g.beginPath(); g.roundRect(X(c, gx0), Y(c, gy0), gw * c.s, gh * c.s, 12 * c.s); g.fillStyle = 'rgba(255,255,255,.04)'; g.fill();
   const line = (idx, max, color) => {
      if (history.length < 2) return;
      g.beginPath();
      history.forEach((h, i) => {
         const x = X(c, gx0 + 10 + (gw - 20) * (i + 240 - history.length) / 239);
         const y = Y(c, gy0 + gh - 12 - (gh - 28) * clamp(h[idx] / max, 0, 1));
         i ? g.lineTo(x, y) : g.moveTo(x, y);
      });
      g.strokeStyle = color; g.lineWidth = 2 * c.s; g.lineJoin = 'round'; g.stroke();
   };
   line(1, c.rpmMax, '#ff7a3a'); line(0, SPEED_MAX, '#56b4ff');
   txt(c, '최근 1분', gx0 + 14, gy0 + 16, 12, '#7d848e', { align: 'left' });
   txt(c, '속도', gx0 + gw - 70, gy0 + 16, 12, '#56b4ff', { align: 'right' });
   txt(c, 'rpm', gx0 + gw - 14, gy0 + 16, 12, '#ff7a3a', { align: 'right' });
}

/* -- view: classic twin dials */
function viewClassic (c) {
   const { W, H, bw, bh, ox, oy, s, e, soc, temp } = c;
   const r = bh * 0.4;
   const cyD = oy + bh * 0.47;
   const cxL = ox + bw * 0.25, cxR = ox + bw * 0.75;

   // ambient floor glow
   const floor = g.createRadialGradient(ox + bw / 2, oy + bh * 1.05, 0, ox + bw / 2, oy + bh * 1.05, bw * 0.55);
   floor.addColorStop(0, 'rgba(255,40,20,.18)'); floor.addColorStop(1, 'rgba(255,40,20,0)');
   g.fillStyle = floor; g.fillRect(0, 0, W, H);

   const rpmMax = Math.ceil((e.redline + 600) / 1000) * 1000;

   // side arcs: pedal on the far left, engine load on the far right
   // battery state of charge drawn like a fuel gauge, with the car's remaining range
   const range = car.rangeKm != null ? Math.round(car.rangeKm) + '' : '---';
   sideGauge({ cx: cxL, cy: cyD, r: r * 1.13, from: Math.PI * 0.72, to: Math.PI * 0.96, ccw: false,
               value: soc, marks: [[0, 'E'], [0.5, ''], [1, 'F']], warnBelow: 0.15, icon: '🔋',
               caption: [range, 'km'] });
   // battery pack temperature drawn like a coolant gauge (C .. H, 0..60 C)
   sideGauge({ cx: cxR, cy: cyD, r: r * 1.13, from: Math.PI * 0.28, to: Math.PI * 0.04, ccw: true,
               value: temp == null ? null : (temp - 0) / 60, marks: [[0, 'C'], [0.5, ''], [1, 'H']],
               warnAbove: 0.83, icon: '🌡',
               caption: [temp == null ? '--°C' : Math.round(temp) + '°C', ''] });

   dial({ cx: cxL, cy: cyD, r, max: SPEED_MAX, value: shown.speed, major: 50, minor: 10, label: '', fmt: (v) => String(v) });
   dial({ cx: cxR, cy: cyD, r, max: rpmMax, value: shown.rpm, major: 1000, minor: 500,
          label: 'rpm × 1000', redFrom: e.redline, fmt: (v) => String(v / 1000) });

   g.textAlign = 'center'; g.textBaseline = 'middle';
   // speed digits
   g.fillStyle = '#f4f6f8'; g.font = `700 ${Math.round(92 * s)}px system-ui, sans-serif`;
   g.fillText(String(Math.round(car.speedKph)), cxL, cyD + 4 * s);
   g.fillStyle = '#7d848e'; g.font = `500 ${Math.round(16 * s)}px system-ui, sans-serif`;
   g.fillText('km/h', cxL, cyD + 64 * s);

   // gear letter
   const drive = source === 'none' ? 'P' : car.gear;
   const gearText = !powertrain.running ? '–' : drive === 'D' ? 'D' + (powertrain.gear + 1) : drive;
   g.fillStyle = '#f4f6f8'; g.font = `700 ${Math.round(96 * s)}px system-ui, sans-serif`;
   g.fillText(gearText, cxR, cyD + 4 * s);
   g.fillStyle = '#7d848e'; g.font = `600 ${Math.round(17 * s)}px ui-monospace, monospace`;
   g.fillText(String(Math.round(shown.rpm / 10) * 10).padStart(4, ' ') + ' rpm', cxR, cyD + 64 * s);

   // centre column
   const cx = ox + bw / 2;
   const now = new Date();
   g.fillStyle = '#d8dce1'; g.font = `600 ${Math.round(24 * s)}px system-ui, sans-serif`;
   g.fillText(now.toTimeString().slice(0, 5), cx, oy + bh * 0.2);

   const mode = MODES[settings.mode] ? settings.mode : 'normal';
   g.font = `800 ${Math.round(20 * s)}px system-ui, sans-serif`;
   g.fillStyle = mode === 'sport' ? '#ff4a2a' : '#56b4ff';
   g.fillText(mode === 'sport' ? 'SPORT' : 'COMFORT', cx, oy + bh * 0.4);
   {
      const ny = oy + bh * 0.48;
      g.font = `600 ${Math.round(16 * s)}px system-ui, sans-serif`;
      const label = e.name + '  ›';
      const w = g.measureText(label).width + 26 * s, h = 30 * s;
      const flash = clamp(1 - (performance.now() - engineFlash) / 400, 0, 1);
      g.beginPath(); g.roundRect(cx - w / 2, ny - h / 2, w, h, h / 2);
      g.fillStyle = `rgba(255,74,42,${0.08 + 0.35 * flash})`; g.fill();
      g.strokeStyle = 'rgba(255,255,255,.16)'; g.lineWidth = 1; g.stroke();
      g.fillStyle = '#e3e6ea'; g.fillText(label, cx, ny + 1 * s);
      const pad = 10 * s;   // generous touch area
      engineHit = { x0: cx - w / 2 - pad, x1: cx + w / 2 + pad, y0: ny - h / 2 - pad, y1: ny + h / 2 + pad };
   }

   // link status dot
   const st = $('status').dataset.state;
   const dotColor = { live: '#30d158', demo: '#30d158', connecting: '#ff8a1f', connected: '#ff8a1f', error: '#ff3b2f' }[st] || '#4a525d';
   g.beginPath(); g.arc(cx - 34 * s, oy + bh * 0.58, 4.5 * s, 0, Math.PI * 2); g.fillStyle = dotColor; g.fill();
   g.fillStyle = '#7d848e'; g.font = `600 ${Math.round(13 * s)}px system-ui, sans-serif`; g.textAlign = 'left';
   g.fillText(source === 'obd' ? 'OBD' : source === 'demo' ? 'DEMO' : 'OFF', cx - 24 * s, oy + bh * 0.58);

   drawRoad(cx, oy + bh * 0.63, oy + bh * 0.93, s);

   // odometer strip
   g.textAlign = 'center'; g.fillStyle = '#7d848e'; g.font = `600 ${Math.round(13 * s)}px system-ui, sans-serif`;
   const total = car.odometerKm != null ? Math.floor(car.odometerKm).toString().padStart(6, '0') : '------';
   const trip = car.odometerKm != null && settings.tripStart != null ? car.odometerKm - settings.tripStart : tripKm;
   g.fillText('TOTAL ' + total + ' km     TRIP ' + trip.toFixed(1).padStart(6, '0') + ' km', cx, oy + bh * 0.97);
}

const VIEWS = {
   classic: ['트윈 다이얼', viewClassic],
   road: ['로드 뷰', viewRoad],
   rings: ['멀티 링', viewRings],
   day: ['데이 라이트', viewDay],
   data: ['차량 정보', viewData]
};
const VIEW_KEYS = Object.keys(VIEWS);
let slide = null;       // { from, dir, t0 } while one view slides out and the next slides in
let viewFlash = 0;
function setView (key, dir = 1) {
   if (!VIEWS[key] || key === settings.view) return;
   slide = { from: VIEWS[settings.view] ? settings.view : 'classic', dir, t0: performance.now() };
   settings.view = key; save();
   viewFlash = performance.now();
   const sel = $('selView'); if (sel) sel.value = key;
}
function stepView (dir) {
   const i = VIEW_KEYS.indexOf(VIEWS[settings.view] ? settings.view : 'classic');
   setView(VIEW_KEYS[(i + dir + VIEW_KEYS.length) % VIEW_KEYS.length], dir);
}

function draw () {
   requestAnimationFrame(draw);
   const dpr = Math.min(3, window.devicePixelRatio || 1);
   const W = canvas.clientWidth, H = canvas.clientHeight;
   if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
   }
   g.setTransform(dpr, 0, 0, dpr, 0, 0);
   g.fillStyle = '#000'; g.fillRect(0, 0, W, H);

   // layout box with a 2.1 : 1 aspect, centred
   const bw = Math.min(W, H * 2.1), bh = bw / 2.1;
   const ox = (W - bw) / 2, oy = (H - bh) / 2;
   const e = powertrain.engine;
   shown.speed += (car.speedKph - shown.speed) * 0.25;
   shown.rpm += (powertrain.rpm - shown.rpm) * 0.35;
   sampleHistory();
   const drive = source === 'none' ? 'P' : car.gear;
   const sport = settings.mode === 'sport';
   const c = {
      W, H, bw, bh, ox, oy, s: bh / 500, e, drive, sport,
      rpmMax: Math.ceil((e.redline + 600) / 1000) * 1000,
      soc: car.soc != null ? car.soc : (source === 'demo' ? 0.72 : null),
      temp: car.battTempC != null ? car.battTempC : (source === 'demo' ? 28 : null),
      range: car.rangeKm != null ? Math.round(car.rangeKm) + '' : '---',
      gearText: !powertrain.running ? '–' : drive === 'D' ? 'D' + (powertrain.gear + 1) : drive,
      total: car.odometerKm != null ? Math.floor(car.odometerKm).toString().padStart(6, '0') : '------',
      trip: car.odometerKm != null && settings.tripStart != null ? car.odometerKm - settings.tripStart : tripKm,
      clock: new Date().toTimeString().slice(0, 5),
      modeName: sport ? 'SPORT' : 'COMFORT'
   };
   const key = VIEWS[settings.view] ? settings.view : 'classic';
   engineHit = null;
   const paint = (k, dx) => {
      g.save(); g.translate(dx, 0);
      g.beginPath(); g.rect(0, 0, W, H); g.clip();
      g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
      VIEWS[k][1](c);
      g.restore();
   };
   const p = slide ? clamp((performance.now() - slide.t0) / 280, 0, 1) : 1;
   if (slide && p < 1) {
      const ease = 1 - Math.pow(1 - p, 3);
      paint(slide.from, -slide.dir * W * ease);
      paint(key, slide.dir * W * (1 - ease));
      engineHit = null;
   } else { slide = null; paint(key, 0); }

   // page dots, and the view's name for a moment after switching
   const fade = clamp(1 - (performance.now() - viewFlash - 1200) / 500, 0, 1);
   const light = key === 'day';
   VIEW_KEYS.forEach((k, i) => {
      g.beginPath(); g.arc(W / 2 + (i - (VIEW_KEYS.length - 1) / 2) * 12, H - 7, k === key ? 3 : 2, 0, Math.PI * 2);
      g.fillStyle = light ? (k === key ? '#16191e' : 'rgba(0,0,0,.25)') : (k === key ? '#f4f6f8' : 'rgba(255,255,255,.25)'); g.fill();
   });
   if (fade > 0) {
      g.globalAlpha = fade; g.font = '700 15px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      const label = VIEWS[key][0], w = g.measureText(label).width + 28;
      g.beginPath(); g.roundRect(W / 2 - w / 2, H - 50, w, 30, 15); g.fillStyle = 'rgba(20,22,26,.85)'; g.fill();
      g.fillStyle = '#f4f6f8'; g.fillText(label, W / 2, H - 34);
      g.globalAlpha = 1;
   }
}
draw();

/* ------------------------------------------------------------------- UI */

const sel = $('selEngine');
for (const [key, e] of Object.entries(ENGINES)) sel.add(new Option(e.name, key));
sel.value = settings.engine;
function selectEngine (key) {
   settings.engine = key; save();
   sel.value = key;
   powertrain.setEngine(ENGINES[key]);
   audio.applyEngine();
}
sel.onchange = () => selectEngine(sel.value);

// tap the engine name in the middle of the cluster to step to the next engine
canvas.addEventListener('click', (ev) => {
   if (!engineHit) return;
   const r = canvas.getBoundingClientRect();
   let x = ev.clientX - r.left, y = ev.clientY - r.top;
   const h = HUD[settings.hud] || HUD.off;            // undo the HUD mirror
   if (h[1] < 0) x = r.width - x;
   if (h[2] < 0) y = r.height - y;
   const b = engineHit;
   if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) return;
   const keys = Object.keys(ENGINES);
   const next = keys[(keys.indexOf(settings.engine) + 1) % keys.length];
   selectEngine(next);
   engineFlash = performance.now();
});
const selView = $('selView');
for (const [key, v] of Object.entries(VIEWS)) selView.add(new Option(v[0], key));
selView.value = VIEWS[settings.view] ? settings.view : 'classic';
selView.onchange = () => setView(selView.value, 1);
$('btnView').onclick = () => { stepView(1); openSheet(false); };
// swipe left / right on the cluster to change the view
let swipe = null;
canvas.addEventListener('pointerdown', (ev) => { swipe = { x: ev.clientX, y: ev.clientY, t: performance.now() }; });
canvas.addEventListener('pointerup', (ev) => {
   if (!swipe) return;
   const dx = ev.clientX - swipe.x, dy = ev.clientY - swipe.y, quick = performance.now() - swipe.t < 800;
   swipe = null;
   if (!quick || Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
   const mirrored = (HUD[settings.hud] || HUD.off)[1] < 0;
   stepView((dx < 0 ? 1 : -1) * (mirrored ? -1 : 1));
});
canvas.addEventListener('pointercancel', () => { swipe = null; });
const selMode = $('selMode');
for (const [key, m] of Object.entries(MODES)) selMode.add(new Option(m.name, key));
selMode.value = MODES[settings.mode] ? settings.mode : 'normal';
selMode.onchange = () => {
   settings.mode = selMode.value; save();
   powertrain.mode = MODES[selMode.value];
};
$('rngVolume').value = settings.volume;
$('rngVolume').oninput = (ev) => { settings.volume = +ev.target.value; save(); };
$('chkAll').checked = settings.showAll;
$('chkAll').onchange = (ev) => { settings.showAll = ev.target.checked; save(); };

const HUD = { off: ['끔', 1, 1], vertical: ['HUD (상하 반전)', 1, -1], both: ['좌우 + 상하 반전', -1, -1], horizontal: ['좌우 반전', -1, 1] };
const selHud = $('selHud');
for (const [key, h] of Object.entries(HUD)) selHud.add(new Option(h[0], key));
function applyHud () {
   const h = HUD[settings.hud] || HUD.off;
   canvas.style.transform = `scale(${h[1]}, ${h[2]})`;
   document.body.classList.toggle('hud', settings.hud && settings.hud !== 'off');
}
selHud.value = HUD[settings.hud] ? settings.hud : 'off';
selHud.onchange = () => { settings.hud = selHud.value; save(); applyHud(); };
// quick toggle in the top-left corner: normal <-> HUD (upside down for the windshield)
$('btnHud').onclick = () => {
   settings.hud = settings.hud && settings.hud !== 'off' ? 'off' : 'vertical';
   selHud.value = settings.hud; save(); applyHud();
};
applyHud();

const sheet = $('sheet');
const openSheet = (open) => sheet.classList.toggle('open', open);
$('btnMenu').onclick = () => openSheet(true);
$('btnClose').onclick = () => openSheet(false);
$('scrim').onclick = () => openSheet(false);

// landscape lock works once the app is installed / full screen
async function lockLandscape () {
   try { await screen.orientation.lock('landscape'); } catch (e) {}
}
if (standaloneMode()) lockLandscape();
function standaloneMode () { return matchMedia('(display-mode: standalone)').matches || navigator.standalone; }

$('btnScan').onclick = async () => {
   if (source !== 'obd') { note('먼저 OBD에 연결하세요.'); return; }
   $('btnScan').disabled = true;
   note('신호 점검 중… (약 15초, 그동안 엔진음 반응이 멈춥니다)');
   try {
      const r = await link.scan();
      if (r) {
         const missing = Object.keys(r).filter(k => !r[k]);
         note(missing.length ? '받지 못한 신호: ' + missing.map(k => '0x' + k).join(', ') + ' (설정 아래 로그 참고)' : '모든 신호를 받고 있습니다.');
      }
   } finally { $('btnScan').disabled = false; }
};
$('btnTrip').onclick = () => {
   tripKm = 0;
   settings.tripStart = car.odometerKm != null ? car.odometerKm : null; save();
   note('트립을 0으로 초기화했습니다.');
};
$('btnEngine').onclick = toggleEngine;
$('btnObd').onclick = toggleObd;
$('btnDemo').onclick = async () => {
   const on = source !== 'demo';
   if (on) openSheet(false);
   if (on && source === 'obd') await toggleObd();
   setDemo(on);
   if (on) try { await ensureEngine(); } catch (e) { note('오디오를 시작하지 못했습니다: ' + e.message); }
};
bindPad($('padGas'), 'gas');
bindPad($('padBrake'), 'brake');
$('segGear').onclick = (ev) => {
   if (ev.target.id === 'btnAp') { car.autopilot = !car.autopilot; ev.target.classList.toggle('on', car.autopilot); return; }
   if (ev.target.dataset.g) { car.gear = ev.target.dataset.g; markGear(); }
};

document.addEventListener('visibilitychange', () => {
   if (document.visibilityState === 'visible' && powertrain.running) {
      keepAwake();
      if (audio.ctx) audio.ctx.resume();
   }
});

if (!window.isSecureContext) note('블루투스 연결은 https 주소에서만 동작합니다. (데모 주행은 가능)');
else if (!TeslaObdLink.supported) note('이 브라우저는 웹 블루투스를 지원하지 않습니다. 안드로이드 Chrome으로 열어 주세요. 데모 주행은 가능합니다.');

// install to home screen: a button in the settings and one on the cluster (browser only)
let installEvent = null;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const installBtns = [$('btnInstall'), $('btnInstall2')];
const showInstall = (on) => installBtns.forEach(b => { b.hidden = !on; });
window.addEventListener('beforeinstallprompt', (ev) => {
   ev.preventDefault();
   installEvent = ev;
   showInstall(true);
});
window.addEventListener('appinstalled', () => { showInstall(false); installEvent = null; note('설치되었습니다. 바탕화면의 아이콘으로 여세요.'); });
const install = async () => {
   if (installEvent) {
      installEvent.prompt();
      const { outcome } = await installEvent.userChoice;
      if (outcome === 'accepted') showInstall(false);
      installEvent = null;
   } else {
      note('Chrome 오른쪽 위 메뉴(⋮) → "홈 화면에 추가" → "설치"를 누르세요. 이미 설치되어 있으면 바탕화면 아이콘으로 여세요.');
   }
};
installBtns.forEach(b => { b.onclick = install; });
// in the browser, always offer it (with manual steps when Chrome gives no prompt)
if (!standalone && window.isSecureContext) showInstall(true);

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});

// test hooks
window.__app = { car, powertrain, audio, link };
