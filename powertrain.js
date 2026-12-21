// Virtual combustion powertrain: turns (accelerator pedal, road speed, P/R/N/D)
// into engine rpm + engine load, with an automatic gearbox and torque converter.

export const ENGINES = {
   'v8': {
      name: 'V8 6.2L', idle: 690, redline: 6500,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.15,
      start: { crank: 205, catch: 1.25, flare: 1800 },
      samples: { prefix: 'v8', idleRpm: 690, idleLen: [6.36871, 6.36933],
                 points: [1200, 1450, 1800, 2100, 2500, 2850, 3200, 3600, 4000, 4400, 4800, 5200, 5600, 5950, 6300] }
   },
   'f136': {
      name: '플랫플레인 V8 4.5L', idle: 1058, redline: 9000,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.7,
      start: { crank: 200, catch: 2.15, flare: 1580 },
      samples: { prefix: 'f136', idleRpm: 1058, idleLen: [5.69869, 5.61335],
                 points: [1300, 1600, 2000, 2350, 2800, 3200, 3700, 4150, 4600, 5100, 5600, 6150, 6700, 7250, 7800, 8300, 8800] }
   },
   'lfa': {
      name: 'V10 4.8L', idle: 901, redline: 9000,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.7,
      start: { crank: 200, catch: 1.2, flare: 1950 },
      samples: { prefix: 'lfa', idleRpm: 901, idleLen: [5.57081, 5.55715],
                 points: [1300, 1600, 2000, 2350, 2800, 3200, 3700, 4150, 4600, 5100, 5600, 6150, 6700, 7250, 7800, 8300, 8800] }
   },
   'gt3': {
      name: '수평대향 6기통 4.0L', idle: 923, redline: 9000,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.7,
      start: { crank: 575, catch: 1.2, flare: 3390 },
      samples: { prefix: 'gt3', idleRpm: 923, idleLen: [4.76515, 6.59335],
                 points: [1400, 1700, 2100, 2450, 2900, 3300, 3800, 4250, 4800, 5300, 5800, 6300, 6800, 7300, 7800, 8300, 8800] }
   },
   'i6': {
      name: '직렬 6기통 3.0L', idle: 1023, redline: 6600,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.15,
      start: { crank: 200, catch: 1.9, flare: 2020 },
      samples: { prefix: 'i6', idleRpm: 1023, idleLen: [5.40644, 5.40648],
                 points: [1300, 1500, 1700, 1950, 2200, 2500, 2800, 3150, 3500, 3850, 4200, 4600, 5000, 5350, 5700, 6050, 6400] }
   },
   'boxer': {
      name: '복서 4기통 2.5L', idle: 750, redline: 6600,
      ratios: [4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67], finalDrive: 3.45,
      start: { crank: 505, catch: 1.05, flare: 2480 },
      samples: { prefix: 'boxer', idleRpm: 750, idleLen: [4.65444, 5.73304],
                 points: [1000, 1150, 1300, 1500, 1700, 1950, 2200, 2500, 2800, 3150, 3500, 3900, 4300, 4750, 5300, 5800, 6400] }
   },
   'i4': {
      name: '직렬 4기통 고회전', idle: 748, redline: 8400,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.9,
      start: { crank: 520, catch: 0.9, flare: 3460 },
      samples: { prefix: 'i4', idleRpm: 748, idleLen: [4.73506, 4.57215],
                 points: [1000, 1150, 1300, 1500, 1700, 1950, 2200, 2550, 2900, 3300, 3800, 4300, 4900, 5550, 6300, 7200, 8200] }
   },
   'v12': {
      name: 'V12', idle: 1406, redline: 9000,
      ratios: [3.9, 2.6, 1.9, 1.48, 1.2, 1.0, 0.84, 0.69], finalDrive: 3.7,
      start: { crank: 500, catch: 1.15, flare: 3700 },
      samples: { prefix: 'v12', idleRpm: 1406, idleLen: [5.64394, 4.90873],
                 points: [1900, 2200, 2500, 2850, 3200, 3600, 4000, 4450, 4900, 5400, 5900, 6450, 7000, 7500, 8000, 8450, 8900] }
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
   normal: { name: '일반 (부드럽게, 낮은 rpm)', upLight: 1250, upFull: 0.92, downLight: 850, downFull: 0.58,
             stall: 2300, decay: 1.8, shift: [0.32, 0.12] },
   sport:  { name: '스포츠 (높은 rpm)', upLight: 2100, upFull: 0.97, downLight: 1350, downFull: 0.7,
             stall: 2700, decay: 5.0, shift: [0.2, 0.08] }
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
      this.demand = 0;        // 0 gentle .. 1 flat out (with slow release)
      this.accel = 0;         // filtered vehicle acceleration, m/s^2
      this.lastSpeed = null;
      this.lastPedal = 0;
      this.pedalRate = 0;     // pedal travel per second, filtered
   }

   start () { this.running = true; this.rpm = 0; this.cranking = this.engine.start.catch; this.flare = 0; }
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
      const fromPedal = Math.pow(pedal, 1.6);
      const fromAccel = clamp((this.accel - 1.3) / 3.2, 0, 1);       // >~4.5 m/s^2 = flat out
      const stab = this.pedalRate > 2.2 && pedal > 0.45 ? clamp(pedal + 0.25, 0, 1) : 0; // stabbing the pedal
      const want = Math.max(fromPedal, fromAccel, stab);
      const rise = want > this.demand;
      this.demand += (want - this.demand) * Math.min(1, dt / (rise ? 0.12 : this.mode.decay));

      let target, load = pedal, tauUp, tauDown;

      if (this.cranking > 0) {
         // starter motor turning the engine over, then the first firing flare
         this.cranking -= dt;
         this.rpm += (e.start.crank + 25 * Math.sin(this.phase * 40) - this.rpm) * Math.min(1, dt / 0.08);
         this.load = 0.5;
         if (this.cranking <= 0) this.flare = 0.4;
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
            const upLight = Math.max(m.upLight, e.idle + 420), downLight = Math.max(m.downLight, e.idle + 110);
            const upRpm = lerp(upLight, e.redline * m.upFull, Math.pow(d, 1.35));
            const downRpm = lerp(downLight, e.redline * m.downFull, Math.pow(d, 1.2));
            const now = this.gearedRpm(speedKph, this.gear);
            if (this.cooldown <= 0 && now > upRpm && this.gear < e.ratios.length - 1 &&
                this.gearedRpm(speedKph, this.gear + 1) > downLight) {
               this.gear++;
               this.shiftTimer = lerp(m.shift[0], m.shift[1], d);   // torque cut while shifting
               this.cooldown = this.shiftTimer + 0.15;
            } else if (this.gear > 0 && now < downRpm) {
               // kickdown: drop straight to the lowest gear that stays below the upshift point
               // (at most 3 gears, landing at or below ~62% of the redline, 1st only below 25 km/h)
               const ceiling = Math.min(upRpm * 0.9, e.redline * 0.62);
               const lowest = Math.abs(speedKph) < 25 ? 0 : 1;
               let g = this.gear;
               while (g > lowest && this.gear - g < 3 && this.gearedRpm(speedKph, g - 1) < ceiling &&
                      this.gearedRpm(speedKph, g) < downRpm) g--;
               if (g !== this.gear) { this.gear = g; this.shiftTimer = 0; this.cooldown = 0.35; }
            }
         }
         // torque converter: gentle pull-away barely above idle, flat out flares to stall speed
         const stall = e.idle + (Math.min(m.stall, e.redline * 0.45) - e.idle) * Math.pow(d, 1.3);
         const slip = lerp(e.idle, stall, clamp(1 - Math.abs(speedKph) / 35, 0, 1));
         target = Math.max(this.gearedRpm(speedKph, this.gear), d > 0.02 || pedal > 0.02 ? slip : e.idle);
         tauUp = lerp(0.45, 0.07, Math.pow(d, 0.7));        // calm drivers rev slowly
         tauDown = this.shiftTimer > 0 ? 0.09 : 0.14;
         load = Math.max(pedal, d * 0.9);
         if (this.shiftTimer > 0) load *= 0.2;               // torque cut during upshift
         if (pedal < 0.02 && Math.abs(speedKph) > 4) load = 0; // overrun / engine braking
      }

      if (this.flare > 0) { this.flare -= dt; target = Math.max(target, e.start.flare); load = Math.max(load, 0.35); tauUp = 0.14; }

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
