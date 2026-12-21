import { ENGINES, MODES, Powertrain } from './powertrain.js?v=22';
import { TeslaObdLink } from './obd.js?v=22';
import { SamplePlayer } from './sampler.js?v=22';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const settings = Object.assign({ engine: 'v8', mode: 'normal', volume: 70, showAll: false },
   JSON.parse(localStorage.getItem('ev-engine-sound') || '{}'));
if (!ENGINES[settings.engine]) settings.engine = 'v8';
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

         sampleBus.connect(highpass).connect(this.tone).connect(this.drive).connect(shaper)
            .connect(comp).connect(this.master).connect(ctx.destination);
         this.applyEngine();
      }
      await this.ctx.resume();
   },

   applyEngine () {
      if (!this.ctx) return;
      const e = powertrain.engine;
      this.sampleBus.gain.value = 0.7;
      note('엔진 음원 불러오는 중…');
      this.ready = this.sampler.load(e.samples)
         .then(() => note(''), (err) => note(err.message + ' (인터넷 연결 확인)'));
   },

   engineStarted () { if (this.sampler) this.sampler.playStart(); },
   engineStopped () {
      if (!this.sampler) return;
      this.sampler.playStop();
      this.stopUntil = this.ctx.currentTime + 1.8;   // let the stop clip ring out
   },

   update () {
      if (!this.master || this.ctx.state !== 'running') return;
      const t = this.ctx.currentTime;
      const e = powertrain.engine;
      const load = powertrain.load;
      const moving = Math.abs(car.speedKph) > 2;
      // which throttle layer: 0 overrun, 1 light throttle, 2 full throttle
      const place = load < 0.04 ? load / 0.04 : 1 + clamp((load - 0.12) / 0.38, 0, 1);
      this.sampler.update(Math.max(powertrain.rpm, 150), place, t,
         !(powertrain.cranking > 0) && (car.pedal > 0.03 || moving));
      // The loops already carry how loud and bright each rpm and throttle state is. On top,
      // the cabin: dark and quiet low in the revs, opening up as the engine climbs.
      const r = clamp((powertrain.rpm - e.idle) / (e.redline - e.idle), 0, 1);
      this.tone.frequency.setTargetAtTime(1000 + 7000 * Math.pow(r, 1.4) + 1500 * load, t, 0.06);
      this.drive.gain.setTargetAtTime(0.45 + 0.6 * r * load, t, 0.06);
      const on = powertrain.running || t < (this.stopUntil || 0);
      const level = on ? Math.pow(0.3, 1 - Math.pow(r, 0.8)) : 0;
      this.master.gain.setTargetAtTime(level * Math.pow(settings.volume / 100, 2) * 1.6, t, 0.04);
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
   await audio.ready;
   if (!powertrain.running) {
      powertrain.start();
      audio.engineStarted();
      $('btnEngine').textContent = '시동 끄기';
      $('btnEngine').classList.remove('primary');
      keepAwake();
   }
}

async function toggleEngine () {
   if (powertrain.running) {
      powertrain.stop();
      audio.engineStopped();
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
   const r = bh * 0.4;
   const cyD = oy + bh * 0.47;
   const cxL = ox + bw * 0.25, cxR = ox + bw * 0.75;
   const s = r / 200;

   // ambient floor glow
   const floor = g.createRadialGradient(ox + bw / 2, oy + bh * 1.05, 0, ox + bw / 2, oy + bh * 1.05, bw * 0.55);
   floor.addColorStop(0, 'rgba(255,40,20,.18)'); floor.addColorStop(1, 'rgba(255,40,20,0)');
   g.fillStyle = floor; g.fillRect(0, 0, W, H);

   const e = powertrain.engine;
   shown.speed += (car.speedKph - shown.speed) * 0.25;
   shown.rpm += (powertrain.rpm - shown.rpm) * 0.35;
   const rpmMax = Math.ceil((e.redline + 600) / 1000) * 1000;

   // side arcs: pedal on the far left, engine load on the far right
   // battery state of charge drawn like a fuel gauge, with the car's remaining range
   const soc = car.soc != null ? car.soc : (source === 'demo' ? 0.72 : null);
   const range = car.rangeKm != null ? Math.round(car.rangeKm) + '' : '---';
   sideGauge({ cx: cxL, cy: cyD, r: r * 1.13, from: Math.PI * 0.72, to: Math.PI * 0.96, ccw: false,
               value: soc, marks: [[0, 'E'], [0.5, ''], [1, 'F']], warnBelow: 0.15, icon: '🔋',
               caption: [range, 'km'] });
   // battery pack temperature drawn like a coolant gauge (C .. H, 0..60 C)
   const temp = car.battTempC != null ? car.battTempC : (source === 'demo' ? 28 : null);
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
