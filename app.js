'use strict';
// Trumpet Amp — mic → EQ → (dry + reverb) → headphones, with meter, tuner and latency test.

const $ = (id) => document.getElementById(id);
const VERSION = 'v1';
$('ver').textContent = VERSION;

// ---------- settings ----------
const DEFAULTS = { inGain: 0, vol: 80, wet: 25, size: 1.8, damp: 6000, low: 0, mid: 0, high: 0, transpose: 'Bb', a4: 440, deviceId: '' };
let S = { ...DEFAULTS };
try { Object.assign(S, JSON.parse(localStorage.getItem('trumpetAmp') || '{}')); } catch {}
const save = () => localStorage.setItem('trumpetAmp', JSON.stringify(S));

// ---------- audio state ----------
let ctx, stream, src, N = {}, monitorOn = true, wakeLock = null, testing = false;
const dB = (x) => Math.pow(10, x / 20);

const MIC_CONSTRAINTS = {
  echoCancellation: false, noiseSuppression: false, autoGainControl: false,
  // Chrome-specific legacy flags, harmless elsewhere
  googEchoCancellation: false, googNoiseSuppression: false, googAutoGainControl: false, googHighpassFilter: false,
  channelCount: 1, latency: 0,
};

async function openMic(deviceId) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  const audio = { ...MIC_CONSTRAINTS };
  if (deviceId) audio.deviceId = { exact: deviceId };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (e) {
    if (deviceId) { S.deviceId = ''; save(); return openMic(''); }
    throw e;
  }
  if (src) src.disconnect();
  if (ctx) { src = ctx.createMediaStreamSource(stream); src.connect(N.inGain); }
  stream.getAudioTracks()[0].addEventListener('ended', () => setStatus('Microphone disconnected. Reconnect it and choose it in "Mic".'));
}

async function listDevices() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const sel = $('device');
  sel.innerHTML = '';
  const cur = stream && stream.getAudioTracks()[0].getSettings().deviceId;
  devs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || `Microphone ${i + 1}`;
    if (d.deviceId === cur) o.selected = true;
    sel.appendChild(o);
  });
}

function makeImpulse(seconds, decay = 3) {
  const sr = ctx.sampleRate, len = Math.max(1, Math.floor(sr * seconds));
  const ir = ctx.createBuffer(2, len, sr);
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return ir;
}

function buildGraph() {
  N.inGain = ctx.createGain();
  N.analyser = ctx.createAnalyser(); N.analyser.fftSize = 2048;
  N.low = ctx.createBiquadFilter(); N.low.type = 'lowshelf'; N.low.frequency.value = 200;
  N.mid = ctx.createBiquadFilter(); N.mid.type = 'peaking'; N.mid.frequency.value = 1200; N.mid.Q.value = 0.9;
  N.high = ctx.createBiquadFilter(); N.high.type = 'highshelf'; N.high.frequency.value = 5000;
  N.dry = ctx.createGain();
  N.revLP = ctx.createBiquadFilter(); N.revLP.type = 'lowpass';
  N.conv = ctx.createConvolver();
  N.wet = ctx.createGain();
  N.master = ctx.createGain();
  N.gate = ctx.createGain();
  N.rec = new AudioWorkletNode(ctx, 'recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  N.silent = ctx.createGain(); N.silent.gain.value = 0;

  N.inGain.connect(N.analyser);
  N.inGain.connect(N.low); N.low.connect(N.mid); N.mid.connect(N.high);
  N.high.connect(N.dry); N.dry.connect(N.master);
  N.high.connect(N.revLP); N.revLP.connect(N.conv); N.conv.connect(N.wet); N.wet.connect(N.master);
  N.master.connect(N.gate); N.gate.connect(ctx.destination);
  N.inGain.connect(N.rec); N.rec.connect(N.silent); N.silent.connect(ctx.destination);
}

let irTimer;
function apply(key) {
  if (!ctx) return;
  const t = ctx.currentTime, k = 0.03;
  switch (key) {
    case 'inGain': N.inGain.gain.setTargetAtTime(dB(S.inGain), t, k); break;
    case 'vol': N.master.gain.setTargetAtTime(S.vol / 100, t, k); break;
    case 'wet': {
      // equal-ish power mix; keeps dry fully present at low mix
      const w = S.wet / 100;
      N.wet.gain.setTargetAtTime(w * 1.2, t, k);
      N.dry.gain.setTargetAtTime(Math.min(1, 1.6 * (1 - w)), t, k);
      break;
    }
    case 'size': clearTimeout(irTimer); irTimer = setTimeout(() => { N.conv.buffer = makeImpulse(S.size); }, 150); break;
    case 'damp': N.revLP.frequency.setTargetAtTime(S.damp, t, k); break;
    case 'low': case 'mid': case 'high': N[key].gain.setTargetAtTime(S[key], t, k); break;
  }
}

// ---------- UI controls ----------
const FMT = {
  inGain: (v) => (v > 0 ? '+' : '') + v + ' dB', vol: (v) => v + '%', wet: (v) => v + '%',
  size: (v) => (+v).toFixed(1) + ' s', damp: (v) => (v / 1000).toFixed(1) + 'k',
  low: (v) => (v > 0 ? '+' : '') + v, mid: (v) => (v > 0 ? '+' : '') + v, high: (v) => (v > 0 ? '+' : '') + v,
  a4: (v) => v + ' Hz',
};
for (const key of Object.keys(FMT)) {
  const el = $(key), out = $(key + 'V');
  el.value = S[key]; out.textContent = FMT[key](S[key]);
  el.addEventListener('input', () => { S[key] = +el.value; out.textContent = FMT[key](S[key]); apply(key); save(); });
  // double-tap resets EQ / gain sliders
  el.addEventListener('dblclick', () => { S[key] = DEFAULTS[key]; el.value = S[key]; out.textContent = FMT[key](S[key]); apply(key); save(); });
}
document.querySelectorAll('#transpose button').forEach((b) => {
  b.classList.toggle('sel', b.dataset.v === S.transpose);
  b.addEventListener('click', () => {
    S.transpose = b.dataset.v; save();
    document.querySelectorAll('#transpose button').forEach((x) => x.classList.toggle('sel', x === b));
  });
});

$('device').addEventListener('change', async (e) => {
  S.deviceId = e.target.value; save();
  await openMic(S.deviceId); showInfo();
});

$('monBtn').addEventListener('click', () => {
  monitorOn = !monitorOn;
  if (!testing) N.gate.gain.setTargetAtTime(monitorOn ? 1 : 0, ctx.currentTime, 0.02);
  $('monBtn').textContent = monitorOn ? 'Monitor ON' : 'Monitor OFF';
  $('monBtn').classList.toggle('on', monitorOn);
});

$('startBtn').addEventListener('click', async () => {
  $('startBtn').disabled = true; $('startBtn').textContent = 'Starting…';
  try {
    try { ctx = new AudioContext({ latencyHint: 0 }); } catch { ctx = new AudioContext({ latencyHint: 'interactive' }); }
    await ctx.audioWorklet.addModule('worklet.js');
    buildGraph();
    await openMic(S.deviceId);
    for (const k of ['inGain', 'vol', 'wet', 'damp', 'low', 'mid', 'high']) apply(k);
    N.conv.buffer = makeImpulse(S.size);
    await ctx.resume();
    await listDevices();
    $('startBtn').classList.add('hidden'); $('app').classList.remove('hidden');
    keepAwake();
    showInfo();
    requestAnimationFrame(loop);
  } catch (e) {
    $('startBtn').disabled = false; $('startBtn').textContent = '▶ Start';
    alert('Could not start audio: ' + (e.message || e) + '\n\nAllow microphone access and make sure the page is opened over https.');
  }
});

navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (ctx) listDevices(); });

async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ctx) { keepAwake(); ctx.resume(); }
});

function setStatus(msg) { $('status').textContent = msg; }
function showInfo() {
  const tr = stream.getAudioTracks()[0], st = tr.getSettings();
  const onOff = (v) => (v === undefined ? '?' : v ? 'ON ⚠' : 'off');
  setStatus(
    `Mic: ${tr.label || 'unknown'}\n` +
    `Sample rate: ${ctx.sampleRate} Hz\n` +
    `Echo cancel: ${onOff(st.echoCancellation)} · Noise suppr.: ${onOff(st.noiseSuppression)} · Auto gain: ${onOff(st.autoGainControl)}`
  );
  const ms = (x) => (x ? (x * 1000).toFixed(1) + ' ms' : 'n/a');
  $('latEst').textContent = `Browser-reported (rough): processing ${ms(ctx.baseLatency)}, output ${ms(ctx.outputLatency)}, input ${ms(st.latency)}`;
}

// ---------- meter + tuner loop ----------
const td = new Float32Array(2048);
let peakHold = 0, peakHoldT = 0, clipT = 0, lastTune = 0, smoothF = 0;
function loop(now) {
  N.analyser.getFloatTimeDomainData(td);
  let pk = 0, sum = 0;
  for (let i = 0; i < td.length; i++) { const a = Math.abs(td[i]); if (a > pk) pk = a; sum += td[i] * td[i]; }
  const rms = Math.sqrt(sum / td.length);
  const db = pk > 0 ? 20 * Math.log10(pk) : -Infinity;
  const pct = (d) => Math.max(0, Math.min(100, ((d + 60) / 60) * 100));
  $('meterCover').style.width = 100 - pct(db) + '%';
  if (pk >= peakHold || now - peakHoldT > 1200) { peakHold = pk; peakHoldT = now; }
  $('meterPeak').style.left = `calc(${pct(peakHold > 0 ? 20 * Math.log10(peakHold) : -99)}% - 1px)`;
  $('meterDb').textContent = (isFinite(db) ? db.toFixed(1) : '−∞') + ' dB';
  if (pk >= 0.99) clipT = now;
  $('clip').classList.toggle('on', now - clipT < 1500);

  if (now - lastTune > 60) { lastTune = now; tune(rms); }
  requestAnimationFrame(loop);
}

const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
function tune(rms) {
  const f = rms > 0.005 ? yin(td, ctx.sampleRate) : -1;
  if (f <= 0) { $('note').innerHTML = '–'; $('cents').innerHTML = '&nbsp;'; $('freq').innerHTML = '&nbsp;'; $('tick').style.left = 'calc(50% - 3px)'; $('tick').style.background = 'var(--dim)'; smoothF = 0; return; }
  smoothF = smoothF && Math.abs(f / smoothF - 1) < 0.03 ? smoothF * 0.6 + f * 0.4 : f;
  const midi = 69 + 12 * Math.log2(smoothF / S.a4);
  const shown = Math.round(midi) + (S.transpose === 'Bb' ? 2 : 0);
  const cents = Math.round((midi - Math.round(midi)) * 100);
  $('note').innerHTML = `${NAMES[((shown % 12) + 12) % 12]}<sub>${Math.floor(shown / 12) - 1}</sub>`;
  $('cents').textContent = (cents > 0 ? '+' : '') + cents + '¢';
  $('freq').textContent = smoothF.toFixed(1) + ' Hz concert';
  $('tick').style.left = `calc(${50 + cents}% - 3px)`;
  $('tick').style.background = Math.abs(cents) <= 5 ? 'var(--ok)' : Math.abs(cents) <= 15 ? 'var(--warn)' : 'var(--bad)';
}

// YIN pitch detector, limited to ~70–1600 Hz (trumpet range with margin)
function yin(buf, sr) {
  const half = buf.length >> 1, minT = Math.floor(sr / 1600), maxT = Math.min(half - 1, Math.ceil(sr / 70));
  const d = new Float32Array(maxT + 2);
  for (let tau = 1; tau <= maxT + 1; tau++) {
    let s = 0;
    for (let i = 0; i < half; i++) { const v = buf[i] - buf[i + tau]; s += v * v; }
    d[tau] = s;
  }
  let run = 0; d[0] = 1;
  for (let tau = 1; tau <= maxT + 1; tau++) { run += d[tau]; d[tau] = run ? (d[tau] * tau) / run : 1; }
  let tau = minT;
  for (; tau <= maxT; tau++) {
    if (d[tau] < 0.15) { while (tau + 1 <= maxT && d[tau + 1] < d[tau]) tau++; break; }
  }
  if (tau > maxT) return -1;
  const x0 = d[tau - 1], x1 = d[tau], x2 = d[tau + 1], den = x0 + x2 - 2 * x1;
  return sr / (tau + (den ? (x0 - x2) / (2 * den) : 0));
}

// ---------- latency test ----------
$('latBtn').addEventListener('click', measureLatency);
async function measureLatency() {
  if (testing) return;
  testing = true; $('latBtn').disabled = true;
  $('latResult').textContent = 'Listening…'; $('latDetail').textContent = '';
  const sr = ctx.sampleRate, CLICKS = 6, GAP = 0.45;
  N.gate.gain.setTargetAtTime(0, ctx.currentTime, 0.01); // stop monitoring so clicks don't loop

  const chunks = [];
  const done = new Promise((res) => {
    N.rec.port.onmessage = (e) => { if (e.data.type === 'chunk') chunks.push(e.data); else if (e.data.type === 'stopped') res(); };
  });
  N.rec.port.postMessage('start');
  const t0 = ctx.currentTime + 0.5;
  const clickTimes = [];
  for (let i = 0; i < CLICKS; i++) {
    const t = t0 + i * GAP; clickTimes.push(t);
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 2000; g.gain.value = 0;
    g.gain.setValueAtTime(0.8, t); g.gain.setValueAtTime(0, t + 0.004);
    o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.01);
  }
  await new Promise((r) => setTimeout(r, (0.5 + CLICKS * GAP + 0.4) * 1000));
  N.rec.port.postMessage('stop');
  await done;
  N.gate.gain.setTargetAtTime(monitorOn ? 1 : 0, ctx.currentTime, 0.02);
  testing = false; $('latBtn').disabled = false;

  if (!chunks.length) { $('latResult').textContent = 'No input recorded'; return; }
  const startF = chunks[0].frame, endF = chunks[chunks.length - 1].frame + chunks[chunks.length - 1].data.length;
  const x = new Float32Array(endF - startF);
  for (const c of chunks) x.set(c.data, c.frame - startF);

  // noise floor: everything before the first click is heard
  const firstF = Math.round(clickTimes[0] * sr) - startF;
  let noise = 0;
  for (let i = 0; i < Math.max(0, firstF); i++) noise = Math.max(noise, Math.abs(x[i]));
  const thr = Math.max(0.02, noise * 3);

  const lat = [];
  for (const t of clickTimes) {
    const cf = Math.round(t * sr) - startF;
    const end = Math.min(x.length, cf + Math.round(0.4 * sr));
    for (let i = Math.max(0, cf); i < end; i++) if (Math.abs(x[i]) > thr) { lat.push(((i - cf) / sr) * 1000); break; }
  }
  if (lat.length < CLICKS / 2) {
    $('latResult').textContent = 'Clicks not detected';
    $('latDetail').textContent = `Heard ${lat.length}/${CLICKS}. Hold the earpiece closer to the mic, raise Volume, keep quiet, and try again. (noise peak ${noise.toFixed(3)})`;
    return;
  }
  lat.sort((a, b) => a - b);
  const med = lat[lat.length >> 1];
  const verdict = med < 20 ? 'excellent – feels natural' : med < 35 ? 'OK for most playing' : med < 60 ? 'noticeable on fast passages' : 'too slow for comfortable playing';
  $('latResult').textContent = `${med.toFixed(0)} ms`;
  $('latDetail').textContent = `${verdict}. Detected ${lat.length}/${CLICKS}: ${lat.map((v) => v.toFixed(0)).join(', ')} ms.`;
}

// ---------- PWA ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
