// Sample-based engine voice: recorded loops at fixed rpm steps, pitch-shifted to the
// current rpm and cross-faded between the two nearest recordings.
//
// Recordings: Stunt Rally 3 engine sets by CryHam (CC-BY-4.0), captured from
// engine-sim at steady 1000 rpm steps. See THIRD_PARTY_LICENSES.txt.

export class SamplePlayer {
   constructor (ctx, output) {
      this.ctx = ctx;
      this.output = output;
      this.voices = [];
      this.cache = new Map();
      this.token = 0;
   }

   async _buffers (set) {
      if (!this.cache.has(set.prefix)) {
         const jobs = [];
         for (let n = 1; n <= set.count; n++) {
            jobs.push(fetch(`samples/${set.prefix}-${n}.ogg`)
               .then(r => { if (!r.ok) throw new Error('엔진 음원을 받지 못했습니다'); return r.arrayBuffer(); })
               .then(b => this.ctx.decodeAudioData(b)));
         }
         this.cache.set(set.prefix, Promise.all(jobs));
         this.cache.get(set.prefix).catch(() => this.cache.delete(set.prefix));
      }
      return this.cache.get(set.prefix);
   }

   // set: { prefix, count } with recording n made at n * 1000 rpm
   async load (set) {
      const token = ++this.token;
      const buffers = await this._buffers(set);
      if (token !== this.token) return; // a newer engine was selected meanwhile
      this.stop();
      this.voices = buffers.map((buffer, i) => {
         const src = this.ctx.createBufferSource();
         src.buffer = buffer;
         src.loop = true;
         const gain = this.ctx.createGain();
         gain.gain.value = 0;
         src.connect(gain).connect(this.output);
         src.start(0, Math.random() * buffer.duration);
         return { src, gain, rpm: (i + 1) * 1000 };
      });
   }

   stop () {
      this.token++;
      for (const v of this.voices) { try { v.src.stop(); } catch (e) {} v.gain.disconnect(); }
      this.voices = [];
   }

   update (rpm, t) {
      const v = this.voices;
      if (!v.length) return;
      // position between recordings: 0 = first, v.length - 1 = last
      const pos = Math.min(v.length - 1, Math.max(0, rpm / 1000 - 1));
      const lo = Math.min(v.length - 2, Math.floor(pos));
      const f = v.length > 1 ? pos - lo : 0;
      for (let i = 0; i < v.length; i++) {
         let g = 0;
         if (v.length === 1) g = 1;
         else if (i === lo) g = Math.cos(f * Math.PI / 2);      // equal-power crossfade
         else if (i === lo + 1) g = Math.sin(f * Math.PI / 2);
         v[i].gain.gain.setTargetAtTime(g, t, 0.025);
         const rate = Math.min(4, Math.max(0.2, rpm / v[i].rpm));
         v[i].src.playbackRate.setTargetAtTime(rate, t, 0.02);
      }
   }
}
