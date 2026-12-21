// Sample-based engine voice.
//
// Every engine has loops at ~17 engine speeds, each in three throttle states:
//   on   = full throttle (pulling hard)
//   part = light throttle (cruising)
//   off  = closed throttle (overrun / engine braking)
// plus a free-running idle and one-shot start and stop clips. The player pitches the two
// loops either side of the current rpm (never far from the speed they were rendered at),
// cross-fades them with equal power, and cross-fades the throttle layers by engine load.
//
// Loops: engine-sim renders from the tesla-pi project. See THIRD_PARTY_LICENSES.txt.

const PAD = 0.05;            // seconds of wrap-around padding at both ends of every loop file
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// throttle place: 0 = overrun, 1 = light throttle, 2 = full throttle
function layerMix (place, out) {
   const lo = place <= 1, t = (lo ? place : place - 1) * Math.PI / 2;
   out.off = lo ? Math.cos(t) : 0;
   out.part = lo ? Math.sin(t) : Math.cos(t);
   out.on = lo ? 0 : Math.sin(t);
   return out;
}

export class SamplePlayer {
   constructor (ctx, output) {
      this.ctx = ctx;
      this.loopBus = ctx.createGain();   // the running engine
      this.shotBus = ctx.createGain();   // start / stop clips
      this.loopBus.connect(output);
      this.shotBus.connect(output);
      this.voices = [];
      this.grid = [];                    // rpm of every rev point, idle first
      this.token = 0;
      this.amp = { off: 0, part: 0, on: 0 };
      this.shot = null;
      this.starting = 0;                 // context time the start clip ends, 0 = not starting
   }

   // one file; a second try on failure, then null so one bad file cannot silence the engine
   async _get (name) {
      for (let attempt = 0; attempt < 2; attempt++) {
         try {
            const r = await fetch(`samples/${name}.ogg`);
            if (!r.ok) throw new Error(r.status);
            return await this.ctx.decodeAudioData(await r.arrayBuffer());
         } catch (e) { this.lastError = `${name}: ${e.message || e}`; }
      }
      return null;
   }

   // set: { prefix, points: [rpm...], idleRpm, idleLen: [seconds, seconds] }
   async load (set) {
      const token = ++this.token;
      const defs = [
         { name: 'idle-a', rpm: set.idleRpm, layer: 'idle', len: set.idleLen[0] },
         { name: 'idle-b', rpm: set.idleRpm, layer: 'idle', len: set.idleLen[1] }
      ];
      for (const rpm of set.points) {
         const cycle = 120 / rpm;                              // one four-stroke cycle
         const len = Math.max(1, Math.round(4 / cycle)) * cycle;
         for (const layer of ['on', 'part', 'off']) defs.push({ name: `${layer}-${rpm}`, rpm, layer, len });
      }
      this.lastError = '';
      const [buffers, start, stop] = await Promise.all([
         Promise.all(defs.map(d => this._get(`${set.prefix}-${d.name}`))),
         this._get(`${set.prefix}-start`),
         this._get(`${set.prefix}-stop`)
      ]);
      if (token !== this.token) return;   // a newer engine was selected meanwhile
      this._silence();
      this.voices = defs.map((d, i) => ({ ...d, buffer: buffers[i], src: null, gain: null, idleAt: 0 }))
         .filter(v => v.buffer);
      const missing = defs.length - this.voices.length;
      if (missing) throw new Error(`엔진 음원 ${missing}개를 받지 못했습니다 (${this.lastError})`);
      this.grid = [set.idleRpm, ...set.points];
      this.clips = { start, stop };
   }

   _silence () {
      for (const v of this.voices) this._drop(v);
      this.voices = [];
      this._endShot(0);
   }

   _drop (v) {
      if (!v.src) return;
      try { v.src.stop(); } catch (e) {}
      v.src.disconnect(); v.gain.disconnect();
      v.src = v.gain = null;
   }

   _endShot (fade) {
      const s = this.shot;
      if (!s) return;
      this.shot = null;
      const t = this.ctx.currentTime;
      s.gain.gain.setTargetAtTime(0, t, Math.max(0.001, fade / 3));
      try { s.src.stop(t + fade + 0.05); } catch (e) {}
   }

   _play (buffer) {
      this._endShot(0.05);
      const src = this.ctx.createBufferSource(), gain = this.ctx.createGain();
      src.buffer = buffer;
      src.connect(gain).connect(this.shotBus);
      src.start();
      this.shot = { src, gain };
      return buffer.duration;
   }

   // Engine start: the clip cranks, catches, flares and settles into the idle; the loops
   // take over as it ends (or at once when the driver sets off, see update()).
   playStart () {
      const t = this.ctx.currentTime;
      this.loopBus.gain.cancelScheduledValues(t);
      if (!this.clips || !this.clips.start) { this.loopBus.gain.setValueAtTime(1, t); this.starting = 0; return 0; }
      const d = this._play(this.clips.start);
      this.loopBus.gain.setValueAtTime(0, t);
      this.starting = t + d;
      return d;
   }

   playStop () {
      const t = this.ctx.currentTime;
      this.starting = 0;
      this.loopBus.gain.cancelScheduledValues(t);
      this.loopBus.gain.setTargetAtTime(0, t, 0.04);
      if (this.clips && this.clips.stop) this._play(this.clips.stop);
      else this._endShot(0.1);
   }

   // rpm: engine speed; place: 0 overrun .. 1 light throttle .. 2 full throttle;
   // away: true once the driver has set off (ends the start clip early)
   update (rpm, place, t, away) {
      if (this.starting) {
         const left = this.starting - t;
         if (away || left < 0.6) {
            const fade = away ? 0.25 : 0.5;
            this.loopBus.gain.setTargetAtTime(1, t, fade / 3);
            this._endShot(fade);
            this.starting = 0;
         }
      }
      const grid = this.grid, n = grid.length;
      if (!n) return;
      // the two rev points either side of rpm, equal-power
      let i = 0;
      while (i < n - 2 && rpm > grid[i + 1]) i++;
      const f = clamp((rpm - grid[i]) / (grid[i + 1] - grid[i]), 0, 1);
      const wLo = Math.cos(f * Math.PI / 2), wHi = Math.sin(f * Math.PI / 2);
      const amp = layerMix(clamp(place, 0, 2), this.amp);

      for (const v of this.voices) {
         const w = v.rpm === grid[i] ? wLo : v.rpm === grid[i + 1] ? wHi : 0;
         const g = w * (v.layer === 'idle' ? 1 : amp[v.layer]);
         if (g > 0.003) {
            if (!v.src) {
               v.src = this.ctx.createBufferSource();
               v.src.buffer = v.buffer;
               v.src.loop = true;
               v.src.loopStart = PAD;
               v.src.loopEnd = PAD + v.len;
               v.gain = this.ctx.createGain();
               v.gain.gain.value = 0;
               v.src.connect(v.gain).connect(this.loopBus);
               v.src.playbackRate.value = clamp(rpm / v.rpm, 0.4, 2.5);
               v.src.start(t, PAD + Math.random() * v.len);
            }
            v.idleAt = 0;
         } else if (v.src) {
            if (!v.idleAt) v.idleAt = t;
            else if (t - v.idleAt > 0.4) { this._drop(v); continue; }   // faded out: free it
         }
         if (v.src) {
            v.gain.gain.setTargetAtTime(g > 0.003 ? g : 0, t, 0.03);
            v.src.playbackRate.setTargetAtTime(clamp(rpm / v.rpm, 0.4, 2.5), t, 0.02);
         }
      }
   }
}
