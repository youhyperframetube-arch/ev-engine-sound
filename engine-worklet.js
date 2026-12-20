/*
 * Physically informed engine sound synthesis (digital waveguide model).
 *
 * Based on "engine-sound-generator" by Antonio-R1
 *   https://github.com/Antonio-R1/engine-sound-generator
 *   Copyright (c) 2021-2022 Antonio-R1 — MIT License (see THIRD_PARTY_LICENSES.txt)
 * which implements: Baldan, Lachambre, Delle Monache, Boussard (2015),
 *   "Physically informed car engine sound synthesis for virtual and augmented environments".
 *
 * Changes in this copy:
 *   - throttle (engine load) now drives combustion strength and intake noise
 *   - waveguide lengths / filters follow the real sample rate (phones run at 48 kHz)
 *   - even firing interval by default (optional spread), collector backflow scaled so 8 cylinders stay stable
 *   - delay line read simplified, DC blocking on every output
 */

const TWO_PI = 2.0 * Math.PI;
const FOUR_PI = 4.0 * Math.PI;

class LowpassFilter {
   constructor (frequency) {
      const k = TWO_PI * frequency / sampleRate;
      this.alpha = k / (k + 1.0);
      this.lastValue = 0.0;
   }
   getFilteredValue (value) {
      this.lastValue += this.alpha * (value - this.lastValue);
      return this.lastValue;
   }
}

class DcBlocker {
   constructor () { this.x1 = 0.0; this.y1 = 0.0; }
   process (x) {
      const y = x - this.x1 + 0.995 * this.y1;
      this.x1 = x;
      this.y1 = y;
      return y;
   }
}

class DelayLine {
   constructor (length) {
      this.data = new Float32Array(Math.max(1, length));
      this.index = 0;
   }
   updateLeft (value) {
      this.data[this.index] = value;
      if (++this.index >= this.data.length) this.index = 0;
   }
   updateRight (value) {
      this.data[this.index] = value;
      if (--this.index < 0) this.index = this.data.length - 1;
   }
   get () { return this.data[this.index]; }
}

class Waveguide {
   constructor (length, reflectionFactorLeft, reflectionFactorRight) {
      this.upper = new DelayLine(length);
      this.lower = new DelayLine(length);
      this.reflectionFactorLeft = reflectionFactorLeft;
      this.reflectionFactorRight = reflectionFactorRight;
      this.outputLeft = 0.0;
      this.outputRight = 0.0;
   }
   add (valueLeft, valueRight) {
      const lower = this.lower.get();
      const upper = this.upper.get();
      this.outputLeft = lower * (1.0 - this.reflectionFactorLeft);
      this.outputRight = upper * (1.0 - this.reflectionFactorRight);
      this.upper.updateRight(valueLeft + lower * this.reflectionFactorLeft);
      this.lower.updateLeft(valueRight + upper * this.reflectionFactorRight);
   }
}

class Cylinder {
   constructor (p) {
      this.cylinderWaveguide = new Waveguide(p.cylinderLength, 0.75, 0.75);
      this.intakeWaveguide = new Waveguide(p.intakeWaveguideLength, 0.01, p.intakeOpenReflectionFactor);
      this.exhaustWaveguide = new Waveguide(p.exhaustWaveguideLength, p.exhaustClosedReflectionFactor, 0.01);
      this.extractorWaveguide = new Waveguide(p.extractorWaveguideLength, 0.01, 0.01);
      this.intakeOpen = p.intakeOpenReflectionFactor;
      this.intakeClosed = p.intakeClosedReflectionFactor;
      this.exhaustOpen = p.exhaustOpenReflectionFactor;
      this.exhaustClosed = p.exhaustClosedReflectionFactor;
      this.ignitionTime = p.ignitionTime;
   }

   update (intakeNoise, straightPipeOutputLeft, x, combustion) {
      const exhaustValve = (x > 0.75 && x < 1.0) ? -Math.sin(FOUR_PI * x) : 0.0;
      const intakeValve = (x > 0.0 && x < 0.25) ? Math.sin(FOUR_PI * x) : 0.0;
      const pistonMotion = Math.cos(FOUR_PI * x);
      const t = this.ignitionTime;
      const fuelIgnition = (x > 0.0 && x < 0.5 * t) ? Math.sin(TWO_PI * (x / t)) : 0.0;

      const intakeRefl = this.intakeOpen * intakeValve + this.intakeClosed * (1.0 - intakeValve);
      const exhaustRefl = this.exhaustOpen * exhaustValve + this.exhaustClosed * (1.0 - exhaustValve);
      this.intakeWaveguide.reflectionFactorRight = intakeRefl;
      this.cylinderWaveguide.reflectionFactorLeft = intakeRefl;
      this.exhaustWaveguide.reflectionFactorLeft = exhaustRefl;
      this.cylinderWaveguide.reflectionFactorRight = exhaustRefl;

      const cylinderAmplitude = pistonMotion * 1.5 + fuelIgnition * 5.0 * combustion;

      const extractorOutputLeft = this.extractorWaveguide.outputLeft;
      const cylinderOutputLeft = this.cylinderWaveguide.outputLeft;
      const cylinderOutputRight = this.cylinderWaveguide.outputRight;
      const intakeOutputRight = this.intakeWaveguide.outputRight;

      this.extractorWaveguide.add(this.exhaustWaveguide.outputRight, straightPipeOutputLeft);
      this.exhaustWaveguide.add(cylinderOutputRight, extractorOutputLeft);
      this.cylinderWaveguide.add(cylinderAmplitude + intakeOutputRight * (1.0 - intakeRefl),
                                 extractorOutputLeft * (1.0 - exhaustRefl));
      this.intakeWaveguide.add(intakeNoise * intakeValve, cylinderOutputLeft * (1.0 - intakeRefl));
   }
}

class Muffler {
   constructor (elementLengths, action) {
      this.elements = elementLengths.map(l => new Waveguide(l, 0.0, action));
      this.inv = 1.0 / this.elements.length;
      this.outputLeft = 0.0;
      this.outputRight = 0.0;
   }
   update (mufflerInput, outletValue) {
      mufflerInput *= this.inv;
      outletValue *= this.inv;
      let l = 0.0, r = 0.0;
      for (let i = 0; i < this.elements.length; i++) {
         const e = this.elements[i];
         l += e.outputLeft;
         r += e.outputRight;
         e.add(mufflerInput, outletValue);
      }
      this.outputLeft = l;
      this.outputRight = r;
   }
}

class EngineSoundProcessor extends AudioWorkletProcessor {

   static get parameterDescriptors () {
      return [
         { name: 'throttle', defaultValue: 0.0, minValue: 0.0, maxValue: 1.0, automationRate: 'k-rate' },
         { name: 'rpm', defaultValue: 0.0, minValue: 0.0, maxValue: 12000.0, automationRate: 'a-rate' }
      ];
   }

   constructor (options) {
      super();
      this.currentRevolution = 0.0;
      this.intakeNoiseLowPassFilter = new LowpassFilter(11000.0);
      this.crankshaftLowPassFilter = new LowpassFilter(75.0);
      this.engineLowPassFilter = new LowpassFilter(125.0);
      this.dc = [new DcBlocker(), new DcBlocker(), new DcBlocker()];
      this.load = 0.0;
      this.updateParameters(options.processorOptions);
      this.bypass = false;
      this.port.onmessage = (event) => {
         if (event.data.bypass !== undefined) this.bypass = event.data.bypass; // a recorded engine is playing
         else this.updateParameters(event.data);
      };
   }

   // Lengths are given in samples at 44.1 kHz (as in the original project) and rescaled here.
   updateParameters (p) {
      const s = sampleRate / 44100.0;
      const len = (n) => Math.max(1, Math.round(n * s));
      this.cylinders = [];
      for (let i = 0; i < p.cylinders; i++) {
         this.cylinders.push(new Cylinder({
            cylinderLength: len(10),
            intakeWaveguideLength: len(p.intakeWaveguideLength),
            exhaustWaveguideLength: len(p.exhaustWaveguideLength),
            extractorWaveguideLength: len(p.extractorWaveguideLength),
            intakeOpenReflectionFactor: p.intakeOpenReflectionFactor,
            intakeClosedReflectionFactor: p.intakeClosedReflectionFactor,
            exhaustOpenReflectionFactor: p.exhaustOpenReflectionFactor,
            exhaustClosedReflectionFactor: p.exhaustClosedReflectionFactor,
            ignitionTime: p.ignitionTime
         }));
      }
      // firingSpread > 0 makes the firing order uneven (burble), 0 = evenly spaced
      this.firingInterval = 1.0 / p.cylinders + (p.firingSpread || 0.0);
      this.backflow = Math.min(1.0, 4.0 / p.cylinders);
      this.straightPipe = new Waveguide(len(p.straightPipeWaveguideLength),
                                        p.straightPipeReflectionFactor, p.straightPipeReflectionFactor);
      this.muffler = new Muffler(p.mufflerElementsLength.map(len), p.action);
      this.outlet = new Waveguide(len(p.outletWaveguideLength), p.outletReflectionFactor, p.outletReflectionFactor);
   }

   process (inputs, outputs, parameters) {
      if (this.bypass) return true;
      const intakeOut = outputs[0][0];
      const blockOut = outputs[1][0];
      const outletOut = outputs[2][0];
      const rpmParam = parameters.rpm;
      const throttle = parameters.throttle[0];
      const cylinders = this.cylinders;
      const n = cylinders.length;
      const secondsPerSample = 1.0 / sampleRate;

      for (let i = 0; i < blockOut.length; i++) {
         const rpm = rpmParam.length > 1 ? rpmParam[i] : rpmParam[0];
         this.load += 0.002 * (throttle - this.load);
         // some combustion is always needed to keep the engine turning (idle / overrun)
         const combustion = 0.14 + 0.86 * this.load;

         let intakeNoise = this.intakeNoiseLowPassFilter.getFilteredValue(2.0 * Math.random() - 1.0);
         intakeNoise = rpm < 25.0 ? 0.0 : intakeNoise * (0.25 + 0.75 * this.load);

         // small random crankshaft irregularity around the nominal firing interval
         const interval = this.firingInterval +
                          this.crankshaftLowPassFilter.getFilteredValue(0.25 * Math.random()) - 0.125;
         // the wave travelling back from the collector splits between the runners
         const straightPipeLeft = this.straightPipe.outputLeft * this.backflow;
         let block = 0.0, intake = 0.0, straightPipeInput = 0.0;
         for (let c = 0; c < n; c++) {
            const x = (this.currentRevolution + c * interval) % 1;
            const cyl = cylinders[c];
            cyl.update(intakeNoise, straightPipeLeft, x, combustion);
            block += cyl.cylinderWaveguide.outputLeft;
            intake += cyl.intakeWaveguide.outputLeft;
            straightPipeInput += cyl.extractorWaveguide.outputRight;
         }

         this.currentRevolution += secondsPerSample * rpm / 120.0;
         if (this.currentRevolution > 1.0) this.currentRevolution -= 1.0;

         this.straightPipe.add(straightPipeInput, this.muffler.outputLeft);
         this.outlet.add(this.muffler.outputRight, 0.0);
         this.muffler.update(this.straightPipe.outputRight, this.outlet.outputLeft);

         intakeOut[i] = this.dc[0].process(intake);
         blockOut[i] = this.dc[1].process(this.engineLowPassFilter.getFilteredValue(block));
         outletOut[i] = this.dc[2].process(this.outlet.outputRight);
      }
      return true;
   }
}

registerProcessor('engine-sound-processor', EngineSoundProcessor);
