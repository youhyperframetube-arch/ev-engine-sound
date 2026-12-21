// Bluetooth LE link to an ELM327 / STN adapter (Vgate vLinker MC BT4.0) and
// passive decoding of Tesla Model 3 / Y vehicle-bus CAN frames.
//
// Tesla does not answer the standard OBD-II PIDs, so the adapter is put into
// CAN monitor mode and the two frames we need are filtered out:
//   0x118 DI_systemStatus : DI_accelPedalPos (byte 4, 0.4 %/bit), DI_gear (bits 21..23)
//   0x257 DI_speed        : DI_vehicleSpeed (bits 12..23, 0.08 kph/bit, -40 offset)
//   0x399 Autopilot state, 0x3B6 odometer, 0x33A UI range + state of charge, 0x312 battery pack temperature
// Signal layout from https://github.com/joshwardell/model3dbc

const SERVICES = [
   'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Vgate vLinker BLE
   0x18f0,                                  // Vgate iCar / vLinker
   0xfff0, 0xffe0, 0xabf0,                  // generic ELM327 BLE clones
   '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip transparent UART
   '6e400001-b5a3-f393-e0a9-e50e24dcca9e'  // Nordic UART
];

const NAME_FILTERS = ['vLinker', 'VLINKER', 'V-LINK', 'Vlink', 'IOS-Vlink', 'Android-Vlink', 'OBD', 'Vgate', 'iCar']
   .map(namePrefix => ({ namePrefix }));

const GEARS = { 1: 'P', 2: 'R', 3: 'N', 4: 'D' };
// 0x399 (Autopilot) is listed on the chassis bus, so it is only seen if the cable carries that bus
const WATCH_IDS = ['118', '257', '3B6', '33A', '312', '332', '321', '399'];
const SCAN_IDS = WATCH_IDS;
const SCAN_NAMES = { '118': '페달/기어', '257': '속도', '3B6': '주행거리', '33A': '잔여거리/배터리',
   '312': '배터리 온도', '332': '배터리 셀 온도', '321': '배터리 냉각수 온도', '399': '오토파일럿' };
const AP_STATES = { 0: '꺼짐(DISABLED)', 1: '사용 불가(UNAVAILABLE)', 2: '대기(AVAILABLE)', 3: '작동(ACTIVE)',
   4: '작동-제한(ACTIVE_RESTRICTED)', 5: '작동-NoA(ACTIVE_NAV)', 8: '해제 중(ABORTING)', 9: '해제(ABORTED)',
   14: '오류(FAULT)', 15: '신호 없음(SNA)' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export class TeslaObdLink {
   constructor ({ onData, onStatus, onLog }) {
      this.onData = onData;       // ({pedal, speedKph, gear})
      this.onStatus = onStatus;   // (state, text)
      this.onLog = onLog || (() => {});
      this.device = null;
      this.buf = '';
      this.pending = null;
      this.monitoring = false;
      this.wantConnected = false;
      this.lastFrame = 0;
      this.frames = 0;
      this.encoder = new TextEncoder();
      this.decoder = new TextDecoder();
      this._onNotify = (ev) => this._chunk(this.decoder.decode(ev.target.value));
      this._onDisconnect = () => this._disconnected();
   }

   static get supported () { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); }

   async connect (showAll) {
      this.onStatus('connecting', '어댑터 검색 중…');
      const opts = showAll ? { acceptAllDevices: true, optionalServices: SERVICES }
                           : { filters: NAME_FILTERS, optionalServices: SERVICES };
      this.device = await navigator.bluetooth.requestDevice(opts);
      this.device.addEventListener('gattserverdisconnected', this._onDisconnect);
      this.wantConnected = true;
      await this._open();
   }

   async disconnect () {
      this.wantConnected = false;
      clearInterval(this.watchdog);
      this.monitoring = false;
      try { if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); } catch (e) {}
      this.onStatus('idle', '연결 끊김');
   }

   async _open () {
      this.onStatus('connecting', `${this.device.name || '어댑터'} 연결 중…`);
      const server = await this.device.gatt.connect();
      const services = await server.getPrimaryServices();
      let notify = null, write = null;
      for (const s of services) {
         const chars = await s.getCharacteristics();
         const n = chars.find(c => c.properties.notify || c.properties.indicate);
         const w = chars.find(c => c.properties.writeWithoutResponse || c.properties.write);
         if (n && w) { notify = n; write = w; break; }
         notify = notify || n;
         write = write || w;
      }
      if (!notify || !write) throw new Error('이 기기에서 직렬 통신 특성을 찾지 못했습니다.');
      this.write = write;
      this.notify = notify;
      this.buf = '';
      notify.addEventListener('characteristicvaluechanged', this._onNotify);
      await notify.startNotifications();
      await this._init();
   }

   async _disconnected () {
      clearInterval(this.watchdog);
      this.monitoring = false;
      if (this.pending) { this.pending.reject(new Error('disconnected')); this.pending = null; }
      if (!this.wantConnected) return;
      for (let i = 0; i < 20 && this.wantConnected; i++) {
         this.onStatus('connecting', `재연결 시도 ${i + 1}…`);
         try { await this._open(); return; } catch (e) { this.onLog('재연결 실패: ' + e.message); }
         await sleep(2000);
      }
      this.onStatus('error', '어댑터와 연결이 끊어졌습니다.');
   }

   async _send (text) {
      const data = this.encoder.encode(text);
      if (this.write.properties.writeWithoutResponse) await this.write.writeValueWithoutResponse(data);
      else await this.write.writeValue(data);
   }

   // send an AT/ST command and collect the reply lines up to the '>' prompt
   // Any character interrupts monitor mode; a space is ignored by the adapter otherwise.
   async _stop () {
      try { await this.cmd(' ', 700, true); } catch (e) {}
   }

   async cmd (command, timeout = 2500, raw = false) {
      const lines = [];
      const done = new Promise((resolve, reject) => {
         const timer = setTimeout(() => { this.pending = null; reject(new Error(`${command}: 응답 없음`)); }, timeout);
         this.pending = { lines, resolve: () => { clearTimeout(timer); this.pending = null; resolve(); }, reject };
      });
      await this._send(raw ? command : command + '\r');
      await done;
      this.onLog(`${command} → ${lines.join(' | ')}`);
      return lines;
   }

   async _init () {
      this.onStatus('connecting', '어댑터 초기화 중…');
      this.monitoring = false;
      // leave any running monitor, then reset
      await this._stop();
      try { await this.cmd('ATZ', 4000); } catch (e) { await sleep(500); }
      for (const c of ['ATE0', 'ATL0', 'ATS0', 'ATH1', 'ATCAF0', 'ATSP6']) await this.cmd(c);

      // STN chips (vLinker MC) support several exact-match filters; plain ELM327 gets one mask.
      this.monitorCmd = 'ATMA';
      let stn = false;
      try { stn = !(await this.cmd('STI')).join('').includes('?'); } catch (e) {}
      if (stn) {
         const failed = await this._setFilters(WATCH_IDS);
         // pedal and speed are essential; the rest are optional extras
         if (!failed.includes('118') && !failed.includes('257')) this.monitorCmd = 'STM'; else stn = false;
         if (failed.length) this.onLog('필터 설정 실패: ' + failed.join(', '));
      }
      if (!stn) {
         // bits shared by 0x118 and 0x257
         await this.cmd('ATCF 010');
         await this.cmd('ATCM 4B0');
      }
      this.onLog(stn ? 'STN 필터 모드' : 'ELM327 마스크 모드');
      await this._startMonitor();

      clearInterval(this.watchdog);
      this.watchdog = setInterval(() => this._watch(), 1500);
   }

   async _setFilters (ids) {
      await this.cmd('STFAC');
      const failed = [];
      for (const id of ids) {
         let r = (await this.cmd(`STFPA ${id},7FF`)).join('');
         if (r.includes('?')) r = (await this.cmd(`STFAP ${id},7FF`)).join('');
         if (r.includes('?') || /ERR|FULL/i.test(r)) failed.push(id);
      }
      return failed;
   }

   // Diagnostic: listen to each id alone for a moment and report how many frames arrive.
   async scan (ids = SCAN_IDS, ms = 1500) {
      if (!this.write || this.monitorCmd !== 'STM') { this.onLog('점검은 STN 어댑터 연결 중에만 가능합니다.'); return null; }
      clearInterval(this.watchdog);
      this.scanning = true;
      const result = {};
      try {
         for (const id of ids) {
            this.monitoring = false;
            await this._stop();
            await this._setFilters([id]);
            this.scanCount = 0;
            this.monitoring = true;
            await this._send('STM\r');
            await sleep(ms);
            result[id] = this.scanCount;
            this.onLog(`점검 0x${id} (${SCAN_NAMES[id] || ''}): ${this.scanCount}개 수신`);
         }
      } finally {
         this.scanning = false;
         this.monitoring = false;
         await this._stop();
         await this._setFilters(WATCH_IDS);
         await this._startMonitor();
         this.watchdog = setInterval(() => this._watch(), 1500);
      }
      return result;
   }

   async _startMonitor () {
      this.monitoring = true;
      this.live = false;
      this.lastFrame = performance.now();
      await this._send(this.monitorCmd + '\r');
      this.onStatus('connected', '차량 데이터 대기 중…');
   }

   async _watch () {
      if (!this.monitoring || this.restarting) return;
      const silent = performance.now() - this.lastFrame;
      if (silent > 3000) {
         this.live = false;
         this.onStatus('connected', '차량 CAN 신호 없음 (차량이 깨어 있는지 확인)');
         await this._restartMonitor();
      }
   }

   async _restartMonitor () {
      if (this.restarting) return;
      this.restarting = true;
      try {
         this.monitoring = false;
         await this._stop();
         await this._startMonitor();
      } catch (e) {
         this.onLog('모니터 재시작 실패: ' + e.message);
      } finally {
         this.restarting = false;
      }
   }

   _chunk (text) {
      for (let i = 0; i < text.length; i++) {
         const ch = text[i];
         if (ch === '>') {
            this._line();
            if (this.pending) this.pending.resolve();
         } else if (ch === '\r' || ch === '\n') {
            this._line();
         } else {
            this.buf += ch;
         }
      }
   }

   _line () {
      const line = this.buf.trim();
      this.buf = '';
      if (!line) return;
      if (this.pending) { this.pending.lines.push(line); return; }
      if (!this.monitoring) return;
      const m = /^([0-9A-F]{3})((?:[0-9A-F]{2}){1,8})$/.exec(line.replace(/ /g, '').toUpperCase());
      if (m) { if (this.scanning) this.scanCount++; this._frame(parseInt(m[1], 16), m[2]); return; }
      if (/BUFFER|STOPPED|ERROR|NO DATA|UNABLE/.test(line)) {
         this.onLog('어댑터: ' + line);
         setTimeout(() => this._restartMonitor(), 150);
      }
   }

   _frame (id, hex) {
      const b = [];
      for (let i = 0; i < hex.length; i += 2) b.push(parseInt(hex.substr(i, 2), 16));
      if (id === 0x118 && b.length >= 5) {
         const out = {};
         if (b[4] !== 0xff) out.pedal = Math.min(1, b[4] * 0.4 / 100);
         const g = (b[2] >> 5) & 7;
         if (GEARS[g]) out.gear = GEARS[g];
         this._emit(out);
      } else if (id === 0x3b6 && b.length >= 4) {
         // Odometer3B6: 32 bit little endian, 0.001 km
         const raw = (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
         if (raw !== 0xffffffff) this._emit({ odometerKm: raw * 0.001 });
      } else if (id === 0x33a && b.length >= 7) {
         // UI_Range (bits 0..9, miles) and UI_SOC (bits 48..54, %)
         const out = {};
         const range = b[0] | ((b[1] & 0x03) << 8);
         if (range !== 0x3ff) out.rangeKm = range * 1.609344;
         const soc = b[6] & 0x7f;
         if (soc <= 100) out.soc = soc / 100;
         this._emit(out);
      } else if (id === 0x312 && b.length >= 8) {
         // BMSmaxPackTemperature: bits 53..61, 0.25 C, -25 offset
         const raw = (b[6] >> 5) | ((b[7] & 0x3f) << 3);
         this._emit({ battTempC: raw * 0.25 - 25, battTempSrc: 1 });
      } else if (id === 0x332 && b.length >= 3) {
         // BattBrickMinMax, multiplexer 0: BattBrickTempMax332 byte 2, 0.5 C, -40 offset
         if ((b[0] & 0x03) === 0) this._emit({ battTempC: b[2] * 0.5 - 40, battTempSrc: 2 });
      } else if (id === 0x321 && b.length >= 2) {
         // VCFRONT_tempCoolantBatInlet: bits 0..9, 0.125 C, -40 offset (battery coolant)
         const raw = b[0] | ((b[1] & 0x03) << 8);
         if (raw !== 0x3ff) this._emit({ battTempC: raw * 0.125 - 40, battTempSrc: 3 });
      } else if (id === 0x399 && b.length >= 1) {
         // DAS_autopilotState (bits 0..3): 3 ACTIVE_NOMINAL, 4 ACTIVE_RESTRICTED, 5 ACTIVE_NAV
         const st = b[0] & 0x0f;
         if (st !== this.apState) {
            this.apState = st;
            this.onLog(`오토파일럿 상태: ${AP_STATES[st] || st}`);
         }
         this._emit({ autopilot: st >= 3 && st <= 5 });
      } else if (id === 0x257 && b.length >= 3) {
         const raw = (b[1] >> 4) | (b[2] << 4);
         if (raw !== 0xfff) this._emit({ speedKph: raw * 0.08 - 40 });
      }
   }

   _emit (out) {
      this.lastFrame = performance.now();
      this.frames++;
      if (!this.live) { this.live = true; this.onStatus('live', '차량 데이터 수신 중'); }
      this.onData(out);
   }
}
