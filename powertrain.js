// Virtual combustion powertrain: turns (accelerator pedal, road speed, P/R/N/D)
// into engine rpm + engine load, with an automatic gearbox and torque converter.

export const ENGINES = {
   'b-v8': {
      name: 'V8 스포츠', idle: 800, redline: 7000,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 5.2,
      samples: { prefix: 'b-v8', count: 7 }, tone: 1.0, gain: 1.0
   },
   'exh': {
      name: 'V8 6.6L 핫로드', idle: 750, redline: 6500,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 5.2,
      samples: { prefix: 'exh', count: 9 }, tone: 1.0, gain: 1.0
   },
   'v8f': {
      name: 'V8 트윈터보 고회전', idle: 900, redline: 9000,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 5.2,
      samples: { prefix: 'v8f', count: 10 }, tone: 1.0, gain: 1.0
   },
   'v12d': {
      name: 'V12', idle: 900, redline: 9200,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 5.2,
      samples: { prefix: 'v12d', count: 10 }, tone: 1.0, gain: 1.0
   },
   'b-i6r': {
      name: '직렬 6기통', idle: 800, redline: 7600,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 5.2,
      samples: { prefix: 'b-i6r', count: 8 }, tone: 1.0, gain: 1.0
   },
   'su-ss': {
      name: '복서 4기통 터보', idle: 850, redline: 7500,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 5.2,
      samples: { prefix: 'su-ss', count: 8 }, tone: 1.0, gain: 1.0
   },
};

// Shift behaviour of a modern 8-speed torque-converter automatic.
// The gearbox reacts to a "drive demand" (0 = gentle, 1 = flat out) built from pedal
// position, how fast the pedal is pressed, and the car's real acceleration.
// Reference values (typical 8-speed automatic, petrol V8/I6):
//   gentle driving   : upshift ~1200-1600 rpm, coast-down downshift ~850-1000 rpm
//   half throttle    : upshift ~2500-3000 rpm
//   full throttle    : upshift close to the redline
//   kickdown         : drops 2-4 gears at once, revs jump to 4500-6500 rpm in ~0.3 s
//   converter stall  : ~1100-1300 rpm gentle launch, ~2200-2600 rpm full-throttle launch
// upLight/downLight in rpm, upFull/downFull as a fraction of the redline,
// stall: full-demand launch rpm, decay: seconds the gearbox stays "awake" after a hard input.
export const MODES = {
   normal: { name: '일반', upLight: 2300, upFull: 0.95, downLight: 1500, downFull: 0.66,
             stall: 2600, decay: 3.0, shift: [0.22, 0.09] },
   sport:  { name: '스포츠 (높은 rpm)', upLight: 3200, upFull: 0.98, downLight: 2200, downFull: 0.76,
             stall: 3000, decay: 6.0, shift: [0.16, 0.06] }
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
      this.downBlend = 0;
      this.demand = 0;        // 0 gentle .. 1 flat out (with slow release)
      this.accel = 0;         // filtered vehicle acceleration, m/s^2
      this.lastSpeed = null;
      this.lastPedal = 0;
      this.pedalRate = 0;     // pedal travel per second, filtered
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

      // --- driver demand: pedal, pedal speed and real acceleration ---
      if (this.lastSpeed === null) this.lastSpeed = speedKph;
      const aRaw = (speedKph - this.lastSpeed) / 3.6 / Math.max(dt, 1e-3);
      this.lastSpeed = speedKph;
      this.accel += (aRaw - this.accel) * Math.min(1, dt / 0.35);
      const rate = (pedal - this.lastPedal) / Math.max(dt, 1e-3);
      this.lastPedal = pedal;
      this.pedalRate += (rate - this.pedalRate) * Math.min(1, dt / 0.08);
      const fromPedal = Math.pow(pedal, 0.75);                          // eager: half pedal is already ~60 %
      const fromAccel = clamp((this.accel - 0.4) / 2.4, 0, 1);       // >~4.5 m/s^2 = flat out
      const stab = this.pedalRate > 1.2 && pedal > 0.25 ? clamp(pedal + 0.25, 0, 1) : 0; // stabbing the pedal
      const want = Math.max(fromPedal, fromAccel, stab);
      const rise = want > this.demand;
      this.demand += (want - this.demand) * Math.min(1, dt / (rise ? 0.07 : this.mode.decay));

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
         const m = this.mode;
         const d = this.demand;
         if (drive === 'R') {
            this.gear = 0;
         } else {
            const upRpm = lerp(m.upLight, e.redline * m.upFull, Math.pow(d, 1.35));
            // off the pedal the box only drops a gear when the revs are almost down at idle,
            // so slowing down never makes the engine jump up
            const coasting = pedal < 0.02;
            const downRpm = coasting ? e.idle + 250 : lerp(m.downLight, e.redline * m.downFull, Math.pow(d, 1.2));
            const now = this.gearedRpm(speedKph, this.gear);
            if (this.cooldown <= 0 && now > upRpm && this.gear < e.ratios.length - 1 &&
                this.gearedRpm(speedKph, this.gear + 1) > m.downLight) {
               this.gear++;
               this.shiftTimer = lerp(m.shift[0], m.shift[1], d);   // torque cut while shifting
               this.cooldown = this.shiftTimer + 0.15;
            } else if (this.gear > 0 && now < downRpm) {
               // kickdown: drop straight to the lowest gear that stays below the upshift point
               // (at most 3 gears, landing at or below ~62% of the redline, 1st only below 25 km/h)
               const ceiling = Math.min(upRpm * 0.92, e.redline * 0.8);
               const lowest = Math.abs(speedKph) < 25 ? 0 : 1;
               let g = this.gear;
               while (g > lowest && this.gear - g < (coasting ? 1 : 4) && this.gearedRpm(speedKph, g - 1) < ceiling &&
                      this.gearedRpm(speedKph, g) < downRpm) g--;
               if (g !== this.gear) { this.gear = g; this.shiftTimer = 0; this.cooldown = 0.35; this.downBlend = 0.7; }
            }
         }
         // torque converter: gentle pull-away barely above idle, flat out flares to stall speed
         const stall = e.idle + (Math.min(m.stall, e.redline * 0.45) - e.idle) * Math.pow(d, 1.3);
         const slip = lerp(e.idle, stall, clamp(1 - Math.abs(speedKph) / 35, 0, 1));
         target = Math.max(this.gearedRpm(speedKph, this.gear), d > 0.02 || pedal > 0.02 ? slip : e.idle);
         tauUp = lerp(0.16, 0.05, Math.pow(d, 0.7));        // calm drivers rev slowly
         // after a downshift the revs glide up to the new gear instead of snapping
         if (this.downBlend > 0) { this.downBlend -= dt; tauUp = Math.max(tauUp, pedal < 0.02 ? 0.45 : 0.28); }
         tauDown = this.shiftTimer > 0 ? 0.09 : 0.14;
         load = Math.max(pedal, d * 0.9);
         if (this.shiftTimer > 0) load *= 0.2;               // torque cut during upshift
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
