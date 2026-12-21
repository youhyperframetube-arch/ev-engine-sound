// Virtual combustion powertrain: turns (accelerator pedal, road speed, P/R/N/D)
// into engine rpm + engine load, with an automatic gearbox and torque converter.

export const ENGINES = {
   'b-v8': {
      name: 'V8 스포츠', idle: 800, redline: 7000,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.15,
      samples: { prefix: 'b-v8', count: 7 }, tone: 1.0, gain: 1.0
   },
   'exh': {
      name: 'V8 6.6L 핫로드', idle: 750, redline: 6500,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.15,
      samples: { prefix: 'exh', count: 9 }, tone: 1.0, gain: 1.0
   },
   'v8f': {
      name: 'V8 트윈터보 고회전', idle: 900, redline: 9000,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.7,
      samples: { prefix: 'v8f', count: 10 }, tone: 1.0, gain: 1.0
   },
   'v12d': {
      name: 'V12', idle: 900, redline: 9200,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.7,
      samples: { prefix: 'v12d', count: 10 }, tone: 1.0, gain: 1.0
   },
   'b-i6r': {
      name: '직렬 6기통', idle: 800, redline: 7600,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.15,
      samples: { prefix: 'b-i6r', count: 8 }, tone: 1.0, gain: 1.0
   },
   'su-ss': {
      name: '복서 4기통 터보', idle: 850, redline: 7500,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.45,
      samples: { prefix: 'su-ss', count: 8 }, tone: 1.0, gain: 1.0
   },
};

// Shift behaviour. up/down: shift rpm at zero and full pedal (up's full-pedal value is a
// fraction of the redline), curve: how quickly the pedal raises the upshift point,
// cooldown: minimum seconds between shifts [after upshift, after downshift].
export const MODES = {
   normal: { name: '일반 (낮은 rpm, 빠른 변속)', up: [1500, 0.62], curve: 1.3, down: [900, 2200], slip: 1100, cooldown: [0.25, 0.18] },
   sport:  { name: '스포츠 (높은 rpm)', up: [2100, 0.955], curve: 0.8, down: [1150, 3300], slip: 1700, cooldown: [0.45, 0.3] }
};

const TIRE_CIRCUMFERENCE = 2.08; // m, 235/45R18
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;

export class Powertrain {
   constructor (engine) {
      this.mode = MODES.normal;
      this.setEngine(engine);
      this.rpm = 0;
      this.load = 0;
      this.gear = 0;          // index into ratios
      this.shiftTimer = 0;    // > 0 while a shift is in progress
      this.cooldown = 0;
      this.limiter = 0;
      this.phase = 0;
      this.running = false;
      this.cranking = 0;
      this.flare = 0;
   }

   start () { this.running = true; this.rpm = 0; this.cranking = 0.75; this.flare = 0; }
   stop () { this.running = false; }

   setEngine (engine) {
      this.engine = engine;
      this.gear = Math.min(this.gear || 0, engine.ratios.length - 1);
   }

   gearedRpm (speedKph, gear) {
      const e = this.engine;
      return Math.abs(speedKph) / 3.6 / TIRE_CIRCUMFERENCE * 60 * e.ratios[gear] * e.finalDrive;
   }

   // drive: 'P' | 'R' | 'N' | 'D'
   update (dt, pedal, speedKph, drive) {
      const e = this.engine;
      pedal = clamp(pedal, 0, 1);
      this.cooldown -= dt;
      this.shiftTimer -= dt;
      this.phase += dt;

      if (!this.running) {
         this.rpm += (0 - this.rpm) * Math.min(1, dt / 0.25);
         this.load = 0;
         return;
      }

      let target, load = pedal, tauUp, tauDown;

      if (this.cranking > 0) {
         // starter motor turning the engine over, then the first firing flare
         this.cranking -= dt;
         this.rpm += (240 + 30 * Math.sin(this.phase * 40) - this.rpm) * Math.min(1, dt / 0.08);
         this.load = 0.5;
         if (this.cranking <= 0) this.flare = 0.45;
         return;
      }

      if (drive === 'P' || drive === 'N') {
         // free revving
         target = e.idle + Math.pow(pedal, 1.2) * (e.redline - e.idle);
         tauUp = 0.16; tauDown = 0.42;
         this.gear = 0;
      } else {
         if (drive === 'R') {
            this.gear = 0;
         } else if (this.cooldown <= 0) {
            const m = this.mode;
            const upRpm = lerp(m.up[0], e.redline * m.up[1], Math.pow(pedal, m.curve));
            const downRpm = lerp(m.down[0], m.down[1], pedal);
            const now = this.gearedRpm(speedKph, this.gear);
            if (now > upRpm && this.gear < e.ratios.length - 1) {
               this.gear++;
               this.shiftTimer = 0.14;
               this.cooldown = this.mode.cooldown[0];
            } else if (this.gear > 0 && now < downRpm &&
                       this.gearedRpm(speedKph, this.gear - 1) < upRpm * 0.85) {
               this.gear--;
               this.shiftTimer = 0.0;
               this.cooldown = this.mode.cooldown[1];
            }
         }
         // torque converter: lets the engine rev above road speed when pulling away
         const slip = e.idle + pedal * this.mode.slip * clamp(1 - Math.abs(speedKph) / 45, 0, 1);
         target = Math.max(this.gearedRpm(speedKph, this.gear), slip);
         tauUp = 0.08; tauDown = 0.11;
         if (this.shiftTimer > 0) load *= 0.15;              // torque cut during upshift
         if (pedal < 0.02 && Math.abs(speedKph) > 4) load = 0; // overrun / engine braking
      }

      if (this.flare > 0) { this.flare -= dt; target = Math.max(target, e.idle + 550); load = Math.max(load, 0.35); }

      // rev limiter
      if (target > e.redline) target = e.redline;
      if (this.rpm > e.redline - 60) this.limiter = 0.07;
      if (this.limiter > 0) { this.limiter -= dt; load = 0; target = Math.min(target, e.redline - 250); }

      // idle roughness
      if (target < e.idle + 150) {
         target += 14 * Math.sin(this.phase * 9.1) + 9 * Math.sin(this.phase * 23.7);
      }

      const tau = target > this.rpm ? tauUp : tauDown;
      this.rpm += (target - this.rpm) * Math.min(1, dt / tau);
      this.load += (load - this.load) * Math.min(1, dt / 0.04);
   }
}
