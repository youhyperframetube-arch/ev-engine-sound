import { ENGINES, MODES, Powertrain } from './powertrain.js';
import { TeslaObdLink } from './obd.js';
import { SamplePlayer } from './sampler.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const settings = Object.assign({ engine: 'b-v8', mode: 'normal', volume: 70, showAll: false },
   JSON.parse(localStorage.getItem('ev-engine-sound') || '{}'));
if (!settings.v2) { settings.v2 = true; settings.engine = 'b-v8'; } // recorded engines became the default
if (!ENGINES[settings.engine]) settings.engine = 'b-v8';
const save = () => localStorage.setItem('ev-engine-sound', JSON.stringify(settings));

// live vehicle state, written by the OBD link or by the demo pads
const car = { pedal: 0, speedKph: 0, gear: 'P', lastUpdate: 0 };
let source = 'none'; // 'none' | 'obd' | 'demo'
const powertrain = new Powertrain(ENGINES[settings.engine]);
powertrain.mode = MODES[settings.mode] || MODES.normal;

/* ---------------------------------------------------------------- audio */

const audio = {
   ctx: null, node: null,

   async start () {
      if (!this.ctx) {
         const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
         await ctx.audioWorklet.addModule('engine-worklet.js');
         this.node = new AudioWorkletNode(ctx, 'engine-sound-processor', {
            numberOfInputs: 0, numberOfOutputs: 3, outputChannelCount: [1, 1, 1],
            processorOptions: ENGINES.v6.synth
         });
         this.rpm = this.node.parameters.get('rpm');
         this.throttle = this.node.parameters.get('throttle');

         this.mix = [ctx.createGain(), ctx.createGain(), ctx.createGain()]; // intake, block, outlet
         const synthBus = this.synthBus = ctx.createGain(); // brings the raw waveguide output to roughly +-1
         this.mix.forEach((g, i) => { this.node.connect(g, i); g.connect(synthBus); });
         const sampleBus = this.sampleBus = ctx.createGain();
         this.sampler = new SamplePlayer(ctx, sampleBus);

         const highpass = ctx.createBiquadFilter();
         highpass.type = 'highpass'; highpass.frequency.value = 28;
         this.tone = ctx.createBiquadFilter();           // opens up with load and rpm
         this.tone.type = 'lowpass'; this.tone.Q.value = 0.4;
         const body = ctx.createBiquadFilter();          // low-end weight
         body.type = 'lowshelf'; body.frequency.value = 160; body.gain.value = 5;
         const shaper = ctx.createWaveShaper();          // soft saturation = exhaust rasp under load
         const curve = new Float32Array(2049);
         for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh(1.6 * (i / 1024 - 1));
         shaper.curve = curve; shaper.oversample = '2x';
         const comp = ctx.createDynamicsCompressor();
         comp.threshold.value = -16; comp.ratio.value = 5; comp.attack.value = 0.004; comp.release.value = 0.12;
         this.master = ctx.createGain();
         this.master.gain.value = 0;

         synthBus.connect(body).connect(highpass);
         sampleBus.connect(highpass);
         highpass.connect(this.tone).connect(shaper)
            .connect(comp).connect(this.master).connect(ctx.destination);
         this.applyEngine();
      }
      await this.ctx.resume();
   },

   applyEngine () {
      if (!this.node) return;
      const e = powertrain.engine;
      if (e.samples) {
         this.node.port.postMessage({ bypass: true });
         this.synthBus.gain.value = 0;
         this.sampleBus.gain.value = 0.7 * e.gain;
         note('');
         this.sampler.load(e.samples).catch((err) => note(err.message + ' (인터넷 연결 확인)'));
      } else {
         this.sampler.stop();
         this.node.port.postMessage({ bypass: false });
         this.node.port.postMessage(e.synth);
         this.mix[0].gain.value = e.mix.intake;
         this.mix[1].gain.value = e.mix.block;
         this.mix[2].gain.value = e.mix.outlet;
         this.sampleBus.gain.value = 0;
         this.synthBus.gain.value = 0.16 * e.gain;
      }
   },

   update () {
      if (!this.master || this.ctx.state !== 'running') return;
      const t = this.ctx.currentTime;
      const e = powertrain.engine;
      const load = powertrain.load;
      const rev = clamp(powertrain.rpm / e.redline, 0, 1);
      this.rpm.setTargetAtTime(powertrain.rpm, t, 0.02);
      this.throttle.setTargetAtTime(load, t, 0.02);
      this.sampler.update(powertrain.rpm, t);
      this.tone.frequency.setTargetAtTime((900 + 5200 * load + 3800 * rev) * e.tone, t, 0.05);
      const level = powertrain.running ? (0.32 + 0.68 * Math.pow(load, 0.7)) * (0.7 + 0.3 * rev) : 0;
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
function note (text) {
   $('note').textContent = text || '';
   $('note').classList.toggle('show', !!text);
}

const link = new TeslaObdLink({
   onData (d) {
      if (source !== 'obd') return;
      if (d.pedal !== undefined) car.pedal = d.pedal;
      if (d.speedKph !== undefined) car.speedKph = Math.max(0, Math.abs(d.speedKph) < 0.3 ? 0 : d.speedKph);
      if (d.gear) car.gear = d.gear;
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
   else if (source === 'none') { setStatus('idle', '연결 안 됨'); car.pedal = 0; car.speedKph = 0; car.gear = 'P'; }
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
   // stale data: never leave the engine screaming if the link drops
   if (source === 'obd' && now - car.lastUpdate > 1500) car.pedal = 0;
   powertrain.update(dt, car.pedal, car.speedKph, source === 'none' ? 'P' : car.gear);
   audio.update();
}
setInterval(tick, 16);

/* ---------------------------------------------------------------- gauge */

const canvas = $('tacho');
const g2d = canvas.getContext('2d');
const A0 = Math.PI * 0.8, A1 = Math.PI * 2.2; // sweep

function draw () {
   requestAnimationFrame(draw);
   const dpr = Math.min(3, window.devicePixelRatio || 1);
   const w = canvas.clientWidth, h = canvas.clientHeight;
   if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
   }
   g2d.setTransform(dpr, 0, 0, dpr, 0, 0);
   g2d.clearRect(0, 0, w, h);

   const e = powertrain.engine;
   const max = Math.ceil((e.redline + 600) / 1000) * 1000;
   const cx = w / 2, r = Math.min(w / 2 - 14, (h - 14) / 1.62), cy = r + 12;
   const ang = (rpm) => A0 + (A1 - A0) * clamp(rpm / max, 0, 1);
   const arc = (from, to, color, width) => {
      g2d.beginPath(); g2d.arc(cx, cy, r, ang(from), ang(to));
      g2d.strokeStyle = color; g2d.lineWidth = width; g2d.lineCap = 'round'; g2d.stroke();
   };
   arc(0, max, '#1b2027', 12);
   arc(e.redline, max, 'rgba(255,59,48,.45)', 12);
   const rpm = powertrain.rpm;
   if (rpm > 30) arc(0, rpm, rpm > e.redline - 400 ? '#ff3b30' : '#ff9f0a', 12);

   g2d.fillStyle = '#8a94a1'; g2d.font = '600 12px system-ui'; g2d.textAlign = 'center'; g2d.textBaseline = 'middle';
   for (let k = 0; k <= max / 1000; k++) {
      const a = ang(k * 1000);
      g2d.fillStyle = k * 1000 >= e.redline ? '#ff3b30' : '#8a94a1';
      g2d.fillText(String(k), cx + Math.cos(a) * (r - 26), cy + Math.sin(a) * (r - 26));
   }

   $('rpm').textContent = Math.round(rpm / 10) * 10;
   $('speed').textContent = Math.round(car.speedKph);
   const drive = source === 'none' ? 'P' : car.gear;
   $('gear').textContent = !powertrain.running ? '–' : drive === 'D' ? 'D' + (powertrain.gear + 1) : drive;
   $('pedalBar').style.width = car.pedal * 100 + '%';
   $('pedalPct').textContent = Math.round(car.pedal * 100) + '%';
}
draw();

/* ------------------------------------------------------------------- UI */

const sel = $('selEngine');
for (const [key, e] of Object.entries(ENGINES)) sel.add(new Option(e.name, key));
sel.value = settings.engine;
sel.onchange = () => {
   settings.engine = sel.value; save();
   powertrain.setEngine(ENGINES[sel.value]);
   audio.applyEngine();
};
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

$('btnEngine').onclick = toggleEngine;
$('btnObd').onclick = toggleObd;
$('btnDemo').onclick = async () => {
   const on = source !== 'demo';
   if (on && source === 'obd') await toggleObd();
   setDemo(on);
   if (on) try { await ensureEngine(); } catch (e) { note('오디오를 시작하지 못했습니다: ' + e.message); }
};
bindPad($('padGas'), 'gas');
bindPad($('padBrake'), 'brake');
$('segGear').onclick = (ev) => { if (ev.target.dataset.g) { car.gear = ev.target.dataset.g; markGear(); } };

document.addEventListener('visibilitychange', () => {
   if (document.visibilityState === 'visible' && powertrain.running) {
      keepAwake();
      if (audio.ctx) audio.ctx.resume();
   }
});

if (!window.isSecureContext) note('블루투스 연결은 https 주소에서만 동작합니다. (데모 주행은 가능)');
else if (!TeslaObdLink.supported) note('이 브라우저는 웹 블루투스를 지원하지 않습니다. 안드로이드 Chrome으로 열어 주세요. 데모 주행은 가능합니다.');

// install to home screen
let installEvent = null;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
window.addEventListener('beforeinstallprompt', (ev) => {
   ev.preventDefault();
   installEvent = ev;
   $('btnInstall').hidden = false;
});
window.addEventListener('appinstalled', () => { $('btnInstall').hidden = true; installEvent = null; });
$('btnInstall').onclick = async () => {
   if (installEvent) {
      installEvent.prompt();
      const { outcome } = await installEvent.userChoice;
      if (outcome === 'accepted') $('btnInstall').hidden = true;
      installEvent = null;
   } else {
      note('Chrome 오른쪽 위 메뉴(⋮) → "홈 화면에 추가" 또는 "앱 설치"를 누르세요.');
   }
};
// show the button (with manual instructions) even before Chrome offers the prompt
if (!standalone && window.isSecureContext) setTimeout(() => { if (!installEvent) $('btnInstall').hidden = false; }, 3000);

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});

// test hooks
window.__app = { car, powertrain, audio, link };
