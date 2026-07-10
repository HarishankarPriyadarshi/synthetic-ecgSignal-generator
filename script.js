const SAMPLE_RATE = 500;
const MM_PER_SEC  = 25;
const SPF         = Math.round(SAMPLE_RATE / 60);

const MORPHOLOGY = {
  normal: {
    pAmp:0.12, qAmp:0.03,  rAmp:0.90, sAmp:0.15, tAmp:0.28,
    prFrac:0.18, qrsW:0.04, pW:0.04,  tW:0.07,  stFrac:0.08, tFrac:0.20
  },
  afib: {
    pAmp:0.00, qAmp:0.03,  rAmp:0.90, sAmp:0.15, tAmp:0.28,
    prFrac:0.18, qrsW:0.04, pW:0.04,  tW:0.07,  stFrac:0.08, tFrac:0.20
  },
  bradycardia: {
    pAmp:0.12, qAmp:0.025, rAmp:0.85, sAmp:0.12, tAmp:0.30,
    prFrac:0.18, qrsW:0.04, pW:0.045, tW:0.08,  stFrac:0.10, tFrac:0.22
  },
  tachycardia: {
    pAmp:0.10, qAmp:0.03,  rAmp:0.88, sAmp:0.14, tAmp:0.22,
    prFrac:0.14, qrsW:0.04, pW:0.035, tW:0.055, stFrac:0.06, tFrac:0.14
  }
};

const RHYTHMS = {
  normal:      'Normal sinus rhythm',
  afib:        'Atrial fibrillation',
  bradycardia: 'Sinus bradycardia',
  tachycardia: 'Sinus tachycardia'
};

const FourierECGGenerator = (() => {

  const TARGET_RESOLUTION = 1024;
  const coeffCache = {};

  function raisedCosinePulse(phase, center, halfWidth, amplitude) {
    let d = phase - center;
    d -= Math.round(d);
    if (Math.abs(d) > halfWidth) return 0;
    return amplitude * 0.5 * (1 + Math.cos(Math.PI * d / halfWidth));
  }

  function deriveWaveShape(m) {
    return {
      pAmp: m.pAmp, pCenter: m.prFrac * 0.5,                                pHW: Math.max(0.010, m.pW * 1.30),
      qAmp: m.qAmp, qCenter: m.prFrac - m.qrsW * 0.30,                      qHW: Math.max(0.003, m.qrsW * 0.25),
      rAmp: m.rAmp, rCenter: m.prFrac,                                     rHW: Math.max(0.003, m.qrsW * 0.25),
      sAmp: m.sAmp, sCenter: m.prFrac + m.qrsW * 0.30,                      sHW: Math.max(0.003, m.qrsW * 0.25),
      tAmp: m.tAmp, tCenter: m.prFrac + m.qrsW + m.stFrac + m.tFrac * 0.5,   tHW: Math.max(0.010, m.tW * 1.30)
    };
  }

  function targetWaveformAt(phase, w) {
    return (
      raisedCosinePulse(phase, w.pCenter, w.pHW,  w.pAmp) +
      raisedCosinePulse(phase, w.qCenter, w.qHW, -w.qAmp) +
      raisedCosinePulse(phase, w.rCenter, w.rHW,  w.rAmp) +
      raisedCosinePulse(phase, w.sCenter, w.sHW, -w.sAmp) +
      raisedCosinePulse(phase, w.tCenter, w.tHW,  w.tAmp)
    );
  }

  function computeCoefficients(waveShape, harmonics) {
    const N = TARGET_RESOLUTION;
    const target = new Float64Array(N);
    for (let i = 0; i < N; i++) target[i] = targetWaveformAt(i / N, waveShape);

    let a0 = 0;
    for (let i = 0; i < N; i++) a0 += target[i];
    a0 /= N;

    const an = new Float64Array(harmonics + 1);
    const bn = new Float64Array(harmonics + 1);
    for (let n = 1; n <= harmonics; n++) {
      let sa = 0, sb = 0;
      for (let i = 0; i < N; i++) {
        const theta = 2 * Math.PI * n * i / N;
        sa += target[i] * Math.cos(theta);
        sb += target[i] * Math.sin(theta);
      }
      an[n] = 2 * sa / N;
      bn[n] = 2 * sb / N;
    }
    return { a0, an, bn, harmonics };
  }

  function getCoefficients(mode, harmonics) {
    const key = mode + '_' + harmonics;
    if (!coeffCache[key]) {
      const m = MORPHOLOGY[mode] || MORPHOLOGY.normal;
      coeffCache[key] = computeCoefficients(deriveWaveShape(m), harmonics);
    }
    return coeffCache[key];
  }

  function synthesize(phase, coeffs) {
    const theta = 2 * Math.PI * phase;
    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    let cosN = cosT, sinN = sinT;
    let v = coeffs.a0;
    const H = coeffs.harmonics;
    for (let n = 1; n <= H; n++) {
      v += coeffs.an[n] * cosN + coeffs.bn[n] * sinN;
      const nextCos = cosN * cosT - sinN * sinT;
      const nextSin = sinN * cosT + cosN * sinT;
      cosN = nextCos; sinN = nextSin;
    }
    return v;
  }

  return { getCoefficients, synthesize };
})();

class RRIntervalGenerator {
  constructor() {
    this.simTimeSec = 0;
    this.lastRRms    = 833;
  }

  next(targetRRms, mode) {
    let rr;
    if (mode === 'afib') {
      rr = targetRRms * (1 + (Math.random() - 0.5) * 0.6);
      rr = Math.max(280, rr);
    } else {
      this.simTimeSec += targetRRms / 1000;
      const rsa    = Math.sin(2 * Math.PI * 0.25 * this.simTimeSec) * targetRRms * 0.03;
      const jitter = (Math.random() - 0.5) * targetRRms * 0.02;
      rr = targetRRms + rsa + jitter;
    }
    this.lastRRms = rr;
    return rr;
  }
}

class NoiseGenerator {
  constructor(sampleRate) {
    this.fs = sampleRate;
    this.t  = 0;
    this.emgBurstActive    = false;
    this.emgBurstRemaining = 0;
    this.motionValue       = 0;
    this.motionDecay       = 0.94;
  }

  step(dt, config) {
    this.t += dt;
    let total = 0;
    const mags = {};

    if (config.baseline.enabled) {
      const amp  = config.baseline.intensity;
      const resp = Math.sin(2 * Math.PI * 0.25 * this.t) * 0.5;
      const body = Math.sin(2 * Math.PI * 0.05 * this.t + 1.3) * 0.5;
      const v = amp * 0.40 * (resp + body);
      total += v;
      mags.baseline = amp;
    }

    if (config.powerline.enabled) {
      const amp = config.powerline.intensity;
      const v = amp * 0.05 * Math.sin(2 * Math.PI * config.powerline.freq * this.t);
      total += v;
      mags.powerline = amp;
    }

    if (config.emg.enabled) {
      if (!this.emgBurstActive && Math.random() < 0.002) {
        this.emgBurstActive = true;
        this.emgBurstRemaining = Math.floor((0.1 + Math.random() * 0.3) * this.fs);
      }
      if (this.emgBurstActive) {
        const amp = config.emg.intensity;
        total += amp * 0.15 * (Math.random() - 0.5) * 2;
        this.emgBurstRemaining--;
        if (this.emgBurstRemaining <= 0) this.emgBurstActive = false;
      }
      mags.emg = config.emg.intensity;
    }

    if (config.motion.enabled) {
      if (Math.random() < 0.0006) {
        this.motionValue = (Math.random() - 0.5) * 2 * config.motion.intensity * 1.2;
        this.motionDecay  = 0.92 + Math.random() * 0.06;
      }
      total += this.motionValue;
      this.motionValue *= this.motionDecay;
      if (Math.abs(this.motionValue) < 0.001) this.motionValue = 0;
      mags.motion = config.motion.intensity;
    }

    return { value: total, mags };
  }
}

const MetricsCalculator = {
  compute(rrMs, mode) {
    const hr = 60000 / rrMs;
    const m  = MORPHOLOGY[mode] || MORPHOLOGY.normal;
    return {
      hr:     Math.round(hr),
      rr:     Math.round(rrMs),
      pr:     mode === 'afib' ? null : Math.round(m.prFrac * rrMs * 0.9),
      qrs:    Math.round(m.qrsW * rrMs * 2.2),
      qt:     Math.round(rrMs * 0.4 * Math.sqrt(rrMs / 1000) * 0.88),
      rhythm: RHYTHMS[mode] || 'Unknown'
    };
  }
};

const canvas = document.getElementById('ecg-canvas');
const ctx    = canvas.getContext('2d');

const MARGIN = { left: 42, right: 8, top: 8, bottom: 20 };

function resize() {
  const rect = canvas.parentElement.getBoundingClientRect();
  canvas.width  = Math.round(rect.width);
  canvas.height = 220;
}

function plotDimensions() {
  return {
    W: canvas.width - MARGIN.left - MARGIN.right,
    H: canvas.height - MARGIN.top - MARGIN.bottom
  };
}

function drawGrid(W, H) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  const sweep = getParams().sweep;
  const mmPx = W / (sweep * MM_PER_SEC);
  ctx.lineWidth = 0.5;
  for (let x = 0; x <= W; x += mmPx) {
    ctx.strokeStyle = Math.round(x / mmPx) % 5 === 0
      ? 'rgba(220,50,50,0.38)' : 'rgba(220,50,50,0.15)';
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  for (let y = 0; y <= H; y += mmPx) {
    ctx.strokeStyle = Math.round(y / mmPx) % 5 === 0
      ? 'rgba(220,50,50,0.38)' : 'rgba(220,50,50,0.15)';
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
}

function getCalibration(H) {
  return { baseline: H * 0.55, yScale: H * 0.36 };
}

function drawAxes(W, H, sweep) {
  const { baseline, yScale } = getCalibration(H);
  ctx.save();
  ctx.font = '10px monospace';
  ctx.fillStyle = 'rgba(20,50,80,0.55)';
  ctx.strokeStyle = 'rgba(20,50,80,0.35)';
  ctx.lineWidth = 1;

  ctx.textAlign = 'center';
  for (let s = 0; s <= sweep; s++) {
    const x = (s / sweep) * W;
    ctx.beginPath(); ctx.moveTo(x, H); ctx.lineTo(x, H + 4); ctx.stroke();
    ctx.fillText(s + 's', Math.min(Math.max(x, 10), W - 8), H + 15);
  }

  ctx.textAlign = 'right';
  [-2, -1, 0, 1, 2].forEach(mv => {
    const y = baseline - mv * yScale;
    if (y < -6 || y > H + 6) return;
    ctx.beginPath(); ctx.moveTo(-4, y); ctx.lineTo(0, y); ctx.stroke();
    ctx.fillText((mv > 0 ? '+' : '') + mv + ' mV', -7, y + 3);
  });
  ctx.restore();
}

function drawTrace(W, H, sweep) {
  if (scrollBuf.length < 2) return;
  const { baseline, yScale } = getCalibration(H);
  const totalPts = Math.round(sweep * SAMPLE_RATE);
  const start    = Math.max(0, scrollBuf.length - totalPts);

  ctx.strokeStyle = '#0e4fa0';
  ctx.lineWidth   = 1.6;
  ctx.lineJoin    = 'round';
  ctx.beginPath();
  for (let i = start; i < scrollBuf.length; i++) {
    const x = ((i - start) / totalPts) * W;
    const y = baseline - scrollBuf[i] * yScale;
    i === start ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();

  const cx = ((scrollBuf.length - start) / totalPts) * W;
  ctx.strokeStyle = 'rgba(0,0,0,0.06)';
  ctx.lineWidth   = 1;
  ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke();
}

function drawCrosshair(W, H) {
  if (!hover.active || scrollBuf.length < 2) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(14,79,160,0.45)';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(hover.px, 0); ctx.lineTo(hover.px, H); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#0e7fc2';
  ctx.beginPath(); ctx.arc(hover.px, hover.py, 4, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(hover.px, hover.py, 4, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
}

function renderFrame() {
  const { sweep } = getParams();
  const { W, H } = plotDimensions();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.translate(MARGIN.left, MARGIN.top);
  drawGrid(W, H);
  drawTrace(W, H, sweep);
  drawCrosshair(W, H);
  ctx.restore();
  drawAxes(W, H, sweep);
}

const hover = { active: false, px: 0, py: 0 };
const tooltipEl = document.getElementById('ecg-tooltip');

function handlePointerMove(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const { W, H } = plotDimensions();
  const localX = clientX - rect.left - MARGIN.left;
  const localY = clientY - rect.top - MARGIN.top;

  if (localX < 0 || localX > W || scrollBuf.length < 2) { hideTooltip(); return; }

  const { sweep } = getParams();
  const totalPts = Math.round(sweep * SAMPLE_RATE);
  const start    = Math.max(0, scrollBuf.length - totalPts);
  const bufIdx   = Math.round((localX / W) * totalPts) + start;

  if (bufIdx < start || bufIdx >= scrollBuf.length) { hideTooltip(); return; }

  const { baseline, yScale } = getCalibration(H);
  const value  = scrollBuf[bufIdx];
  const px = ((bufIdx - start) / totalPts) * W;
  const py = baseline - value * yScale;
  const absSampleIndex = bufferStartSampleIndex + bufIdx;
  const timeSec = absSampleIndex / SAMPLE_RATE;

  hover.active = true; hover.px = px; hover.py = py;

  document.getElementById('tt-time').textContent   = timeSec.toFixed(3) + ' s';
  document.getElementById('tt-amp').textContent     = (value >= 0 ? '+' : '') + value.toFixed(3) + ' mV';
  document.getElementById('tt-sample').textContent  = absSampleIndex;

  tooltipEl.style.left = (MARGIN.left + px) + 'px';
  tooltipEl.style.top  = (MARGIN.top + py - 10) + 'px';
  tooltipEl.classList.add('visible');

  renderFrame();
}

function hideTooltip() {
  if (!hover.active) return;
  hover.active = false;
  tooltipEl.classList.remove('visible');
  renderFrame();
}

canvas.addEventListener('mousemove', e => handlePointerMove(e.clientX, e.clientY));
canvas.addEventListener('mouseleave', hideTooltip);
canvas.addEventListener('touchmove', e => {
  if (e.touches.length) { handlePointerMove(e.touches[0].clientX, e.touches[0].clientY); e.preventDefault(); }
}, { passive: false });
canvas.addEventListener('touchend', hideTooltip);

const EquationPanel = {
  lastUpdateMs: 0,

  update(params, coeffs, rrMs, hrBpm, beatCount, noiseResult, force) {
    const now = performance.now();
    if (!force && now - this.lastUpdateMs < 150) return;
    this.lastUpdateMs = now;

    const shown = Math.min(6, coeffs.harmonics);
    let eqStr = 'ECG(t) = ' + params.amp.toFixed(2) + ' \u00d7 [ a\u2080';
    for (let n = 1; n <= shown; n++) {
      eqStr += ' + a' + n + '\u00b7cos(2\u03c0\u00b7' + n + '\u00b7\u03c6) + b' + n + '\u00b7sin(2\u03c0\u00b7' + n + '\u00b7\u03c6)';
    }
    if (coeffs.harmonics > shown) eqStr += ' + \u2026 (' + (coeffs.harmonics - shown) + ' more harmonics)';
    eqStr += ' ]\n\u03c6 = beat phase, 0\u21921 over one RR cycle';
    document.getElementById('eq-equation').textContent = eqStr;

    const listCount = Math.min(8, coeffs.harmonics);
    let coeffStr = 'a\u2080 = ' + coeffs.a0.toFixed(4);
    for (let n = 1; n <= listCount; n++) {
      coeffStr += '\na' + n + ' = ' + fmtSigned(coeffs.an[n]) + '   b' + n + ' = ' + fmtSigned(coeffs.bn[n]);
    }
    if (coeffs.harmonics > listCount) coeffStr += '\n\u2026 (' + (coeffs.harmonics - listCount) + ' more harmonic pairs not shown)';
    document.getElementById('eq-coeffs').textContent = coeffStr;

    document.getElementById('eq-coeff-note').textContent =
      'Coefficients computed from the target P-QRS-T waveform for "' + params.mode + '" via numerical Fourier integration (' + coeffs.harmonics + ' harmonics).';

    document.getElementById('eq-rr').textContent        = Math.round(rrMs) + ' ms';
    document.getElementById('eq-hr').textContent         = Math.round(hrBpm) + ' bpm';
    document.getElementById('eq-freq').textContent       = (hrBpm / 60).toFixed(2) + ' Hz';
    document.getElementById('eq-fs').textContent         = SAMPLE_RATE + ' Hz';
    document.getElementById('eq-harm').textContent       = coeffs.harmonics;
    document.getElementById('eq-ampscale').textContent   = params.amp.toFixed(1) + '\u00d7';
    document.getElementById('eq-rhythm').textContent     = RHYTHMS[params.mode] || params.mode;
    document.getElementById('eq-beat').textContent       = beatCount;
    document.getElementById('eq-simtime').textContent    = (sampleIdx / SAMPLE_RATE).toFixed(3) + ' s';
    document.getElementById('eq-sampleidx').textContent  = sampleIdx;

    const activeNoises = Object.keys(noiseResult.mags);
    document.getElementById('eq-noise').textContent =
      activeNoises.length ? activeNoises.map(k => noiseLabel(k)).join(', ') : 'None';
    document.getElementById('eq-noisemag').textContent =
      activeNoises.length ? activeNoises.map(k => noiseLabel(k) + ' ' + Math.round(noiseResult.mags[k] * 100) + '%').join(' \u00b7 ') : '\u2014';
  }
};

function noiseLabel(key) {
  return { baseline: 'Baseline', powerline: 'Powerline', emg: 'EMG', motion: 'Motion' }[key] || key;
}

function fmtSigned(v) {
  return (v >= 0 ? '+' : '\u2212') + Math.abs(v).toFixed(3);
}

let running   = false;
let animId    = null;
let beatPhase = 0;
let curPeriodSamples = 0;
let beatCount = 0;
let scrollBuf = [];
let csvBuf    = [];
let sampleIdx = 0;
let bufferStartSampleIndex = 0;

const rrGen    = new RRIntervalGenerator();
const noiseGen = new NoiseGenerator(SAMPLE_RATE);

function getParams() {
  const plFreq = parseInt((document.querySelector('input[name="pl-hz"]:checked') || {}).value || '50');
  return {
    rrTarget: parseInt(document.getElementById('sl-rr').value),
    amp:      parseFloat(document.getElementById('sl-amp').value),
    mode:     document.getElementById('sel-mode').value,
    sweep:    parseInt(document.getElementById('sl-sweep').value),
    harmonics: parseInt(document.getElementById('sl-harm').value),
    noiseConfig: {
      baseline:  { enabled: document.getElementById('chk-baseline').checked, intensity: document.getElementById('sl-baseline').value / 100 },
      powerline: { enabled: document.getElementById('chk-powerline').checked, intensity: document.getElementById('sl-powerline').value / 100, freq: plFreq },
      emg:       { enabled: document.getElementById('chk-emg').checked, intensity: document.getElementById('sl-emg').value / 100 },
      motion:    { enabled: document.getElementById('chk-motion').checked, intensity: document.getElementById('sl-motion').value / 100 }
    }
  };
}

function tick() {
  const params = getParams();
  const coeffs = FourierECGGenerator.getCoefficients(params.mode, params.harmonics);

  let lastNoiseResult = { value: 0, mags: {} };

  for (let s = 0; s < SPF; s++) {
    if (curPeriodSamples === 0) {
      const rrMs = rrGen.next(params.rrTarget, params.mode);
      curPeriodSamples = Math.max(1, Math.round((rrMs / 1000) * SAMPLE_RATE));
      beatCount++;
    }

    const phaseFrac = beatPhase / curPeriodSamples;
    const fourierVal = FourierECGGenerator.synthesize(phaseFrac, coeffs);
    lastNoiseResult = noiseGen.step(1 / SAMPLE_RATE, params.noiseConfig);
    const v = params.amp * fourierVal + lastNoiseResult.value;

    scrollBuf.push(v);
    csvBuf.push({ t: ((sampleIdx / SAMPLE_RATE) * 1000).toFixed(2), v: v.toFixed(5) });
    sampleIdx++;

    const maxBuf = params.sweep * SAMPLE_RATE + 50;
    if (scrollBuf.length > maxBuf) {
      const trimCount = scrollBuf.length - maxBuf;
      scrollBuf.splice(0, trimCount);
      bufferStartSampleIndex += trimCount;
    }

    beatPhase++;
    if (beatPhase >= curPeriodSamples) { beatPhase = 0; curPeriodSamples = 0; }
  }

  renderFrame();
  updateMetrics(rrGen.lastRRms, params.mode);
  EquationPanel.update(params, coeffs, rrGen.lastRRms, 60000 / rrGen.lastRRms, beatCount, lastNoiseResult, false);

  if (running) animId = requestAnimationFrame(tick);
}

function updateMetrics(rrMs, mode) {
  const iv = MetricsCalculator.compute(rrMs, mode);
  document.getElementById('m-hr').innerHTML      = iv.hr + '<span class="metric-unit">bpm</span>';
  document.getElementById('m-rr').innerHTML      = iv.rr + '<span class="metric-unit">ms</span>';
  document.getElementById('m-pr').innerHTML      = (iv.pr !== null ? iv.pr : '\u2014') + '<span class="metric-unit">ms</span>';
  document.getElementById('m-qrs').innerHTML     = iv.qrs + '<span class="metric-unit">ms</span>';
  document.getElementById('m-qt').innerHTML      = iv.qt + '<span class="metric-unit">ms</span>';
  document.getElementById('m-rhythm').textContent = iv.rhythm;

  document.getElementById('out-hr-derived').textContent = iv.hr + ' bpm';
}

function setStatus(on) {
  const b = document.getElementById('status-badge');
  const t = document.getElementById('status-text');
  b.className = 'status-badge' + (on ? ' running' : '');
  t.textContent = on ? 'running' : 'stopped';
}

document.getElementById('btn-start').onclick = () => {
  if (running) return;
  running = true;
  setStatus(true);
  animId = requestAnimationFrame(tick);
};

document.getElementById('btn-stop').onclick = () => {
  if (!running) return;
  running = false;
  setStatus(false);
  cancelAnimationFrame(animId);
};

document.getElementById('btn-reset').onclick = () => {
  running = false;
  setStatus(false);
  cancelAnimationFrame(animId);
  beatPhase = 0; curPeriodSamples = 0; beatCount = 0;
  scrollBuf = []; csvBuf = []; sampleIdx = 0; bufferStartSampleIndex = 0;
  resize();
  renderFrame();
  const params = getParams();
  const coeffs = FourierECGGenerator.getCoefficients(params.mode, params.harmonics);
  updateMetrics(params.rrTarget, params.mode);
  EquationPanel.update(params, coeffs, params.rrTarget, 60000 / params.rrTarget, 0, { value: 0, mags: {} }, true);
};

document.getElementById('btn-csv').onclick = () => {
  if (csvBuf.length === 0) {
    alert('No data yet — start the simulation first.');
    return;
  }
  const rows = ['time_ms,voltage_mV', ...csvBuf.map(r => r.t + ',' + r.v)];
  const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url; a.download = 'ecg_lead_ii.csv'; a.click();
  URL.revokeObjectURL(url);
};

function refreshStaticPanels() {
  const params = getParams();
  const coeffs = FourierECGGenerator.getCoefficients(params.mode, params.harmonics);
  updateMetrics(params.rrTarget, params.mode);
  EquationPanel.update(params, coeffs, params.rrTarget, 60000 / params.rrTarget, beatCount, { value: 0, mags: {} }, true);
  if (!running) renderFrame();
}

document.getElementById('sl-rr').oninput = e => {
  const rr = parseInt(e.target.value);
  document.getElementById('out-rr').textContent = rr + ' ms';
  document.getElementById('out-hr-derived').textContent = Math.round(60000 / rr) + ' bpm';
  if (!running) refreshStaticPanels();
};
document.getElementById('sl-amp').oninput = e => {
  document.getElementById('out-amp').textContent = parseFloat(e.target.value).toFixed(1) + '\u00d7';
  if (!running) refreshStaticPanels();
};
document.getElementById('sl-sweep').oninput = e => {
  document.getElementById('out-sweep').textContent = e.target.value + ' s';
  if (!running) renderFrame();
};
document.getElementById('sl-harm').oninput = e => {
  document.getElementById('out-harm').textContent = e.target.value;
  refreshStaticPanels();
};
document.getElementById('sel-mode').onchange = refreshStaticPanels;

['baseline', 'powerline', 'emg', 'motion'].forEach(key => {
  const chk = document.getElementById('chk-' + key);
  const sl  = document.getElementById('sl-' + key);
  const out = document.getElementById('out-' + key);
  const row = document.getElementById('row-' + key);
  const sync = () => {
    row.classList.toggle('disabled', !chk.checked);
    out.textContent = sl.value + '%';
  };
  chk.onchange = sync;
  sl.oninput = sync;
  sync();
});
document.querySelectorAll('input[name="pl-hz"]').forEach(r => r.onchange = () => {});

window.addEventListener('resize', () => {
  resize();
  renderFrame();
});

resize();
refreshStaticPanels();
renderFrame();
