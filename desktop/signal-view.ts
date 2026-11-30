import { spectrumBands, spectrumFloorDb, spectrumFrequency, type SignalFrame } from "./signal-data.js";

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const boost = "#68f3d1";
const cut = "#ff969d";
const violet = "#b5a5ff";
const spectrum = "#76a6df";
const quiet = "#93a4ba";
const font = '11px ui-monospace, "SF Mono", Menlo, monospace';
const inset = { left: 49, right: 51, top: 29, bottom: 27 };

interface ResponsePoint {
  frequency: number;
  active: [number, number];
  reference: [number, number];
}

function surface(canvas: HTMLCanvasElement) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const scale = Math.min(2, window.devicePixelRatio);
  const pixelWidth = Math.round(width * scale), pixelHeight = Math.round(height * scale);
  if (!width || !height) return null;
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

function signedDb(value: number) {
  const rounded = Math.round(value * 10) / 10;
  return (rounded > 0 ? "+" : "") + rounded.toFixed(1);
}

const silent: SignalFrame = {
  spectrum: Array(spectrumBands).fill(0), rms: [0, 0], peak: [0, 0], upperHz: 20_000,
};

export class SpectrumPlot {
  private target: ResponsePoint[] = [];
  private previous: ResponsePoint[] = [];
  private transitionStart = 0;
  private animation = 0;
  private marker: number | null = null;
  private live = false;
  private pending = false;
  private auditioning = false;

  private signal = silent;
  private received = -Infinity;
  private lastPaint = 0;
  private bars = new Float32Array(spectrumBands);
  private peaks = new Float32Array(spectrumBands);
  private rms: [number, number] = [0, 0];
  private peak: [number, number] = [0, 0];

  constructor(
    private canvas: HTMLCanvasElement, private readout: HTMLElement, private mode: HTMLElement,
    private meters: [HTMLMeterElement, HTMLMeterElement], private readings: [HTMLElement, HTMLElement],
  ) {
    new ResizeObserver(this.schedule).observe(canvas);
    document.addEventListener("visibilitychange", this.schedule);
    reducedMotion.addEventListener("change", this.schedule);
    canvas.addEventListener("pointermove", event => {
      const width = canvas.clientWidth - inset.left - inset.right;
      this.marker = Math.max(0, Math.min(1, (event.offsetX - inset.left) / width));
      this.schedule();
    });
    canvas.addEventListener("pointerleave", () => { this.marker = null; this.schedule(); });
    canvas.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Escape") return;
      event.preventDefault();
      this.marker = event.key === "Escape" ? null :
        Math.min(1, Math.max(0, (this.marker ?? .5) + (event.key === "ArrowRight" ? .025 : -.025)));
      this.schedule();
    });
    canvas.addEventListener("blur", () => { this.marker = null; this.schedule(); });
  }

  setMode(live: boolean, pending: boolean, auditioning: boolean) {
    if (this.live === live && this.pending === pending && this.auditioning === auditioning) return;
    if (!live) this.received = -Infinity;
    this.live = live;
    this.pending = pending;
    this.auditioning = auditioning;
    this.schedule();
  }

  updateSignal(frame: SignalFrame) {
    if (!this.live) return;
    if (frame.upperHz !== this.signal.upperHz) {
      this.bars.fill(0);
      this.peaks.fill(0);
    }
    this.signal = frame;
    this.received = performance.now();
    this.schedule();
  }

  updateResponse(points: ResponsePoint[]) {
    const changed = points.length !== this.target.length || points.some((p, i) => {
      const q = this.target[i];
      return p.frequency !== q.frequency || p.active.some((v, ch) => v !== q.active[ch]) ||
        p.reference.some((v, ch) => v !== q.reference[ch]);
    });
    if (!changed) return;
    const now = performance.now();
    this.previous = this.visibleResponse(now);
    this.target = points;
    this.transitionStart = now;
    this.schedule();
  }

  private visibleResponse(time: number): ResponsePoint[] {
    const position = 1 - (1 - Math.max(0, Math.min(1, (time - this.transitionStart) / 330))) ** 3;
    if (reducedMotion.matches || position >= 1 || this.previous.length !== this.target.length) return this.target;
    return this.target.map((point, i) => {
      const previous = this.previous[i];
      const mix = (key: "active" | "reference", ch: number) =>
        previous[key][ch] + (point[key][ch] - previous[key][ch]) * position;
      return {
        frequency: point.frequency, active: [mix("active", 0), mix("active", 1)],
        reference: [mix("reference", 0), mix("reference", 1)],
      };
    });
  }

  private schedule = () => {
    if (!this.animation && !document.hidden) this.animation = requestAnimationFrame(this.draw);
  };

  private updateLevels(time: number) {
    const recent = this.live && time - this.received < 320;
    const frame = recent ? this.signal : silent;
    const dt = Math.min(60, time - this.lastPaint);
    this.lastPaint = time;
    const mix = reducedMotion.matches ? 1 : 1 - Math.exp(-dt / (recent ? 28 : 74));
    const approach = (current: number, next: number) => current + (next - current) * mix;
    for (const ch of [0, 1] as const) {
      this.peak[ch] = approach(this.peak[ch], frame.peak[ch]);
      this.rms[ch] = approach(this.rms[ch], frame.rms[ch]);
      const readout = this.peak[ch] > .0001 ? (20 * Math.log10(this.peak[ch])).toFixed(1) : "−∞";
      if (this.readings[ch].textContent !== readout) this.readings[ch].textContent = readout;
      this.meters[ch].value = Math.max(0, 1 - (20 * Math.log10(this.rms[ch])) / spectrumFloorDb);
    }
    for (let i = 0; i < this.bars.length; i++) {
      const value = this.bars[i] = approach(this.bars[i], frame.spectrum[i]);
      this.peaks[i] = reducedMotion.matches ? value : Math.max(value, this.peaks[i] - dt * .00042);
    }
    const audible = recent && Math.max(...frame.peak) > .0001;
    const mode = audible ? "EQ output" : this.auditioning ? "Listening trial" :
      this.live || this.pending ? "Waiting for signal" : "Idle";
    if (this.mode.textContent !== mode) this.mode.textContent = mode;
    this.mode.dataset.live = String(audible);
    return recent;
  }

  private draw = (time: number) => {
    this.animation = 0;
    const recent = this.updateLevels(time);
    const surfaceInfo = surface(this.canvas);
    const curve = this.visibleResponse(time);
    if (!surfaceInfo || !curve.length) return;
    const { ctx, width, height } = surfaceInfo;
    const { left, top } = inset;
    const right = width - inset.right, bottom = height - inset.bottom;
    const upper = curve[curve.length - 1].frequency;
    const maximumGain = Math.max(...this.target.flatMap(p => [...p.active, ...p.reference].map(Math.abs)));
    const range = Math.max(6, Math.ceil((maximumGain - .0001) / 6) * 6);
    const x = (hz: number) => left + Math.log(hz / 20) / Math.log(upper / 20) * (right - left);
    const eqY = (db: number) => bottom - (db + range) / (2 * range) * (bottom - top);
    const signalY = (amplitude: number) => bottom - amplitude * (bottom - top);
    ctx.font = font;
    ctx.fillStyle = spectrum;
    ctx.textAlign = "left";
    ctx.fillText("OUTPUT · dBFS", left, 15);
    ctx.fillStyle = boost;
    ctx.textAlign = "right";
    ctx.fillText("FILTER GAIN · dB", right, 15);

    for (let i = 0; i <= 4; i++) {
      const fraction = 1 - i / 4;
      const y = signalY(fraction);
      const gain = range * (2 * fraction - 1);
      ctx.strokeStyle = gain === 0 ? "#607286" : "#283548";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.fillStyle = quiet;
      ctx.textAlign = "right";
      ctx.fillText(String(Math.round(spectrumFloorDb * (1 - fraction))), left - 8, y + 4);
      ctx.textAlign = "left";
      ctx.fillStyle = gain > 0 ? boost : gain < 0 ? cut : quiet;
      ctx.fillText((gain > 0 ? "+" : "") + gain, right + 8, y + 4);
    }
    ctx.fillStyle = quiet;
    ctx.textAlign = "center";
    for (const hz of [20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000]) {
      if (hz > upper) continue;
      const px = x(hz);
      ctx.strokeStyle = "#273345";
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bottom); ctx.stroke();
      ctx.fillText(hz < 1000 ? String(hz) : hz / 1000 + "k", px, bottom + 17);
    }

    ctx.save();
    ctx.beginPath(); ctx.rect(left, top, right - left, bottom - top); ctx.clip();
    for (let i = 0; i < this.bars.length; i++) {
      if (this.bars[i] < .006 && this.peaks[i] < .006) continue;
      const frequency = spectrumFrequency((i + .5) / spectrumBands, this.signal.upperHz);
      if (frequency > upper) continue;
      const point = curve[Math.min(curve.length - 1,
        Math.round((x(frequency) - left) / (right - left) * (curve.length - 1)))];
      const gain = (point.active[0] + point.active[1]) / 2;
      const color = gain > .12 ? boost : gain < -.12 ? cut : spectrum;
      const px = x(spectrumFrequency(i / spectrumBands, this.signal.upperHz));
      const step = x(spectrumFrequency((i + 1) / spectrumBands, this.signal.upperHz)) - px;
      const barTop = signalY(this.bars[i]);
      const gradient = ctx.createLinearGradient(0, bottom, 0, Math.min(bottom - 1, barTop));
      gradient.addColorStop(0, color + "14");
      gradient.addColorStop(1, color + "9c");
      ctx.fillStyle = gradient;
      ctx.beginPath(); ctx.roundRect(px + step * .15, barTop, step * .7, bottom - barTop, 2); ctx.fill();
      if (this.peaks[i] > .018) {
        ctx.fillStyle = color + "b3";
        ctx.fillRect(px + step * .15, signalY(this.peaks[i]) - 1, step * .7, 1);
      }
    }

    const trace = (key: "reference" | "active", ch: number) => {
      ctx.beginPath();
      for (const p of curve) ctx.lineTo(x(p.frequency), eqY(p[key][ch]));
    };
    const zero = eqY(0);
    if (curve.every(p => Math.abs(p.active[0]) < .005)) {
      trace("active", 0);
      ctx.strokeStyle = quiet;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    } else {
      for (const [from, to, color] of [[top, zero, boost], [zero, bottom, cut]] as const) {
        ctx.save();
        ctx.beginPath(); ctx.rect(left, from, right - left, to - from); ctx.clip();
        trace("active", 0);
        ctx.lineTo(right, zero); ctx.lineTo(left, zero); ctx.closePath();
        ctx.fillStyle = color + "26";
        ctx.fill();
        trace("active", 0);
        ctx.lineWidth = 2;
        ctx.shadowBlur = 7;
        ctx.shadowColor = color;
        ctx.strokeStyle = color;
        ctx.stroke();
        ctx.restore();
      }
    }
    if (curve.some(p => Math.abs(p.active[0] - p.reference[0]) > .025)) {
      trace("reference", 0);
      ctx.strokeStyle = quiet;
      ctx.setLineDash([4, 5]);
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (curve.some(p => Math.abs(p.active[0] - p.active[1]) > .025)) {
      trace("active", 1);
      ctx.strokeStyle = violet;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    this.readout.hidden = this.marker === null;
    if (this.marker !== null) {
      const point = curve[Math.round(this.marker * (curve.length - 1))];
      const px = x(point.frequency);
      const gain = point.active[0];
      ctx.strokeStyle = "rgba(206, 230, 241, .43)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bottom); ctx.stroke();
      ctx.fillStyle = gain > .005 ? boost : gain < -.005 ? cut : quiet;
      ctx.beginPath(); ctx.arc(px, eqY(gain), 3.6, 0, 2 * Math.PI); ctx.fill();
      const delta = gain - point.reference[0];
      const deltaRight = point.active[1] - point.reference[1];
      const rightGain = Math.abs(gain - point.active[1]) > .025 ? " / R " + signedDb(point.active[1]) : "";
      const rightDelta = Math.abs(delta - deltaRight) > .025 ? " / R " + signedDb(deltaRight) : "";
      this.readout.textContent = Math.round(point.frequency).toLocaleString() + " Hz · EQ " +
        (rightGain ? "L " : "") + signedDb(gain) + rightGain + " dB · vs preset " +
        (rightDelta ? "L " : "") + signedDb(delta) + rightDelta + " dB";
    }
    ctx.restore();
    if (recent || (!reducedMotion.matches &&
        (time - this.transitionStart < 330 || this.peaks.some(value => value > .006) ||
         this.peak.some(value => value > .0001)))) this.schedule();
  };
}
