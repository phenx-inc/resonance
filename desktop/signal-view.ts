import { spectrumBands, spectrumFloorDb, spectrumFrequency, type SignalFrame } from "./signal-data.js";

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const boost = "#3ef2c8";
const cut = "#ff7b89";
const violet = "#a78bfa";
const spectrum = "#56b4ff";
const quiet = "#7e93b0";
const font = '11px ui-monospace, "SF Mono", Menlo, monospace';
const inset = { left: 49, right: 51, top: 29, bottom: 27 };
const particleLifetime = 640;
const haloLifetime = 340;
const bassSplashMaxHz = 160;
const particleLimit = 112;
const staleSignalAfter = 320;
const quietDuration = 2_000;
const quietLevel = .36;
const impactMinLevel = .57;
const impactMinRise = 3.5;

interface ResponsePoint {
  frequency: number;
  active: [number, number];
  reference: [number, number];
}

interface CrestSplash {
  level: number;
  strength: number;
  impact: boolean;
}

interface SpectrumSplash extends CrestSplash {
  frequency: number;
  born: number;
  color: string;
}

interface SpectrumParticle {
  splash: SpectrumSplash;
  drift: number;
  lift: number;
  radius: number;
}

interface MorphSpark {
  frequency: number;
  db: number;
  driftX: number;
  driftY: number;
  born: number;
  life: number;
  color: string;
  radius: number;
}

interface MorphArrow {
  frequency: number;
  fromDb: number;
  toDb: number;
  delta: number;
  born: number;
  duration: number;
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
  private transitionDuration = 330;
  private transitionDelta = 0;
  private morphSparks: MorphSpark[] = [];
  private morphArrows: MorphArrow[] = [];
  private lastSparkAt = 0;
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
  private attacks = Array.from({ length: spectrumBands }, () => ({ quietSince: Infinity, rise: 0, rested: false }));
  private crests: (CrestSplash | undefined)[] = Array(spectrumBands);
  private halos: SpectrumSplash[] = [];
  private particles: SpectrumParticle[] = [];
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
    const now = performance.now();
    const rangeChanged = frame.upperHz !== this.signal.upperHz;
    if (rangeChanged || now - this.received >= staleSignalAfter) this.resetAttacks();
    if (rangeChanged) {
      this.bars.fill(0);
      this.peaks.fill(0);
      this.halos = [];
      this.particles = [];
    }
    this.signal = frame;
    this.received = now;
    this.schedule();
  }

  updateResponse(points: ResponsePoint[], transitionMs = 330) {
    const changed = points.length !== this.target.length || points.some((p, i) => {
      const q = this.target[i];
      return p.frequency !== q.frequency || p.active.some((v, ch) => v !== q.active[ch]) ||
        p.reference.some((v, ch) => v !== q.reference[ch]);
    });
    if (!changed) return;
    const now = performance.now();
    this.previous = this.visibleResponse(now);
    this.target = points;
    let maxDelta = 0;
    if (this.previous.length === points.length) {
      for (let i = 0; i < points.length; i++) {
        maxDelta = Math.max(
          maxDelta,
          Math.abs(points[i].active[0] - this.previous[i].active[0]),
          Math.abs(points[i].active[1] - this.previous[i].active[1]),
        );
      }
    }
    this.transitionDelta = maxDelta;
    this.transitionStart = now;
    const baseMs = maxDelta >= .15 && transitionMs <= 330 ? 580 : transitionMs;
    this.transitionDuration = Math.max(140, Math.min(8_000, baseMs));
    if (!reducedMotion.matches && this.previous.length === points.length && maxDelta >= .25) {
      this.morphArrows = this.detectMorphArrows(this.previous, points, now, this.transitionDuration + 1_100);
    }
    this.schedule();
  }

  private detectMorphArrows(previous: ResponsePoint[], target: ResponsePoint[], born: number, duration: number): MorphArrow[] {
    const deltas = target.map((point, i) => point.active[0] - previous[i].active[0]);
    const candidates: { index: number; abs: number }[] = [];
    for (let i = 0; i < deltas.length; i++) {
      const abs = Math.abs(deltas[i]);
      if (abs < .25) continue;
      const left = i > 0 ? Math.abs(deltas[i - 1]) : 0;
      const right = i < deltas.length - 1 ? Math.abs(deltas[i + 1]) : 0;
      // Include local extrema as well as shelf endpoints near the low/high edges.
      if (abs >= left && abs >= right) {
        candidates.push({ index: i, abs });
      }
    }
    candidates.sort((a, b) => b.abs - a.abs);
    const chosen: MorphArrow[] = [];
    for (const candidate of candidates) {
      if (chosen.length >= 5) break;
      // Keep arrows well-spaced across the log frequency axis (~0.6 octave apart).
      const hz = target[candidate.index].frequency;
      if (chosen.some(item => Math.abs(Math.log2(item.frequency / hz)) < .65)) continue;
      chosen.push({
        frequency: hz,
        fromDb: previous[candidate.index].active[0],
        toDb: target[candidate.index].active[0],
        delta: deltas[candidate.index],
        born,
        duration,
      });
    }
    return chosen;
  }

  private visibleResponse(time: number): ResponsePoint[] {
    const raw = Math.max(0, Math.min(1, (time - this.transitionStart) / this.transitionDuration));
    const position = .5 - .5 * Math.cos(Math.PI * raw);
    if (reducedMotion.matches || raw >= 1 || this.previous.length !== this.target.length) return this.target;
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

  private resetAttacks() {
    for (const attack of this.attacks) {
      attack.quietSince = Infinity;
      attack.rise = 0;
      attack.rested = false;
    }
  }

  private updateLevels(time: number) {
    const recent = this.live && time - this.received < staleSignalAfter;
    const frame = recent ? this.signal : silent;
    const elapsed = time - this.lastPaint;
    const dt = Math.min(60, elapsed);
    this.lastPaint = time;
    const animate = !reducedMotion.matches;
    if (!recent || !animate || elapsed >= staleSignalAfter) this.resetAttacks();
    const mix = animate ? 1 - Math.exp(-dt / (recent ? 28 : 74)) : 1;
    const approach = (current: number, next: number) => current + (next - current) * mix;
    for (const ch of [0, 1] as const) {
      this.peak[ch] = approach(this.peak[ch], frame.peak[ch]);
      this.rms[ch] = approach(this.rms[ch], frame.rms[ch]);
      const readout = this.peak[ch] > .0001 ? (20 * Math.log10(this.peak[ch])).toFixed(1) : "−∞";
      if (this.readings[ch].textContent !== readout) this.readings[ch].textContent = readout;
      this.meters[ch].value = Math.max(0, 1 - (20 * Math.log10(this.rms[ch])) / spectrumFloorDb);
    }
    for (let i = 0; i < this.bars.length; i++) {
      const previous = this.bars[i];
      const target = frame.spectrum[i];
      const value = this.bars[i] = approach(previous, target);
      this.peaks[i] = animate ? Math.max(value, this.peaks[i] - dt * .00042) : value;
      this.crests[i] = undefined;
      if (!recent || !animate) continue;

      const attack = this.attacks[i];
      const rested = time - attack.quietSince >= quietDuration;
      attack.quietSince = value <= quietLevel ? Math.min(attack.quietSince, time) : Infinity;
      const bass = spectrumFrequency((i + .5) / spectrumBands, frame.upperHz) <= bassSplashMaxHz;
      const minLevel = bass ? .26 : .42;
      const minRise = bass ? 1.6 : 3;
      const rise = 1000 * (value - previous) / Math.max(1, dt);
      if (rise <= .8) {
        const crest = Math.max(previous, value);
        if (attack.rise && crest >= minLevel) {
          const impact = attack.rested && crest >= impactMinLevel && attack.rise >= impactMinRise;
          const strength = impact ? .64 + .36 * Math.min(1, (attack.rise - impactMinRise) / 12) : .13 + .22 * crest;
          this.crests[i] = { level: crest, strength, impact };
        }
        attack.rise = 0;
        attack.rested = false;
      } else {
        attack.rested ||= rested;
        if (rise >= minRise && target >= minLevel) attack.rise = Math.max(attack.rise, rise);
      }
    }
    const audible = recent && Math.max(...frame.peak) > .0001;
    const mode = audible ? "EQ output" : this.auditioning ? "Listening trial" :
      this.live || this.pending ? "Waiting for signal" : "Idle";
    if (this.mode.textContent !== mode) this.mode.textContent = mode;
    this.mode.dataset.live = String(audible);
    return recent;
  }

  private emitSplash(splash: SpectrumSplash) {
    const { strength } = splash;
    const count = Math.min(particleLimit - this.particles.length, Math.ceil(strength * 8));
    if (!count) return;
    if (splash.impact) this.halos.push(splash);
    for (let i = 0; i < count; i++) {
      const direction = (i + Math.random()) / count * 2 - 1;
      this.particles.push({
        splash, drift: direction * (11 + strength * 43),
        lift: (12 + 21 * Math.random()) * (.55 + strength * .85),
        radius: .7 + .6 * strength + .65 * Math.random(),
      });
    }
  }

  private drawHalos(ctx: CanvasRenderingContext2D, time: number, zero: number, halfHeight: number,
    x: (frequency: number) => number) {
    const overlap = Math.sqrt(this.halos.length);
    for (const splash of this.halos) {
      const age = (time - splash.born) / haloLifetime;
      const px = x(splash.frequency);
      const offset = splash.level * halfHeight;
      const expansion = 1 + .35 * age;
      const width = (54 + 63 * splash.strength) * expansion;
      const height = (25 + 19 * splash.strength + .25 * offset) * expansion;
      ctx.globalAlpha = (.15 + .25 * splash.strength) * (1 - age) ** 1.8 / overlap;
      for (const y of [zero - offset * .66, zero + offset * .66]) {
        ctx.save();
        ctx.translate(px, y);
        ctx.scale(width, height);
        const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
        glow.addColorStop(0, splash.color);
        glow.addColorStop(.36, splash.color + "8c");
        glow.addColorStop(.72, splash.color + "28");
        glow.addColorStop(1, splash.color + "00");
        ctx.fillStyle = glow;
        ctx.fillRect(-1, -1, 2, 2);
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
  }

  private drawParticles(ctx: CanvasRenderingContext2D, time: number, zero: number, halfHeight: number,
    x: (frequency: number) => number) {
    for (const particle of this.particles) {
      const { splash } = particle;
      const age = (time - splash.born) / particleLifetime;
      const px = x(splash.frequency) + particle.drift * age;
      const tip = splash.level * halfHeight;
      const lift = Math.min(particle.lift, Math.max(0, halfHeight - tip - 2));
      const offset = tip + 4 * lift * age * (1 - age) - 26 * age ** 2;
      const radius = particle.radius * (1 - .32 * age);
      ctx.globalAlpha = .9 * (1 - age) ** 1.45;
      ctx.fillStyle = splash.color;
      for (const direction of [-1, 1]) {
        const angle = -direction * particle.drift / 55;
        ctx.beginPath();
        ctx.ellipse(px, zero + direction * offset, radius, radius * 1.65, angle, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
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
    const bandFrequency = (index: number) => spectrumFrequency((index + .5) / spectrumBands, this.signal.upperHz);
    const colorFor = (frequency: number) => {
      const index = Math.round((x(frequency) - left) / (right - left) * (curve.length - 1));
      const point = curve[Math.min(curve.length - 1, index)];
      const gain = (point.active[0] + point.active[1]) / 2;
      return gain > .12 ? boost : gain < -.12 ? cut : spectrum;
    };
    const eqY = (db: number) => bottom - (db + range) / (2 * range) * (bottom - top);
    const zero = eqY(0);
    const halfHeight = zero - top;
    const backdrop = ctx.createLinearGradient(0, top, 0, bottom);
    backdrop.addColorStop(0, "#0b1220");
    backdrop.addColorStop(.5, "#0e1726");
    backdrop.addColorStop(1, "#090f1b");
    ctx.fillStyle = backdrop;
    ctx.fillRect(left, top, right - left, bottom - top);
    ctx.strokeStyle = "rgba(148, 174, 212, .07)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      if (i === 2) continue;
      const y = eqY(range * (2 * (1 - i / 4) - 1));
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    }
    for (const hz of [50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000]) {
      if (hz >= upper) continue;
      const gx = x(hz);
      ctx.beginPath(); ctx.moveTo(gx, top); ctx.lineTo(gx, bottom); ctx.stroke();
    }
    ctx.font = font;
    ctx.fillStyle = spectrum;
    ctx.textAlign = "left";
    ctx.fillText("OUTPUT LEVEL · %", left, 15);
    ctx.fillStyle = boost;
    ctx.textAlign = "right";
    ctx.fillText("FILTER GAIN · dB", right, 15);

    for (let i = 0; i <= 4; i++) {
      const fraction = 1 - i / 4;
      const gain = range * (2 * fraction - 1);
      const y = eqY(gain);
      ctx.fillStyle = quiet;
      ctx.textAlign = "right";
      ctx.fillText(String(Math.abs(i - 2) * 50), left - 8, y + 4);
      ctx.textAlign = "left";
      ctx.fillStyle = gain > 0 ? boost : gain < 0 ? cut : quiet;
      ctx.fillText((gain > 0 ? "+" : "") + gain, right + 8, y + 4);
    }
    ctx.fillStyle = quiet;
    ctx.textAlign = "center";
    for (const hz of [20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000]) {
      if (hz > upper) continue;
      ctx.fillText(hz < 1000 ? String(hz) : hz / 1000 + "k", x(hz), bottom + 17);
    }

    ctx.save();
    ctx.beginPath(); ctx.rect(left, top, right - left, bottom - top); ctx.clip();
    this.halos = reducedMotion.matches ? [] : this.halos.filter(halo => time - halo.born < haloLifetime);
    this.particles = reducedMotion.matches ? [] : this.particles.filter(particle => time - particle.splash.born < particleLifetime);
    for (let i = 0; i < this.crests.length; i++) {
      const crest = this.crests[i];
      if (!crest) continue;
      const frequency = bandFrequency(i);
      if (frequency <= upper) this.emitSplash({ ...crest, frequency, color: colorFor(frequency), born: time });
    }
    this.drawHalos(ctx, time, zero, halfHeight, x);

    for (let i = 0; i < this.bars.length; i++) {
      const level = this.bars[i];
      if (level < .006 && this.peaks[i] < .006) continue;
      const frequency = bandFrequency(i);
      if (frequency > upper) continue;
      const color = colorFor(frequency);
      const px = x(spectrumFrequency(i / spectrumBands, this.signal.upperHz));
      const step = x(spectrumFrequency((i + 1) / spectrumBands, this.signal.upperHz)) - px;
      const barX = px + step * .16;
      const barWidth = step * .68;
      if (level >= .006) {
        const extent = level * halfHeight;
        const gradient = ctx.createLinearGradient(0, zero - extent, 0, zero + extent);
        gradient.addColorStop(0, color + "b8");
        gradient.addColorStop(.5, color + "25");
        gradient.addColorStop(1, color + "b8");
        ctx.fillStyle = gradient;
        ctx.beginPath(); ctx.roundRect(barX, zero - extent, barWidth, extent * 2, 2); ctx.fill();
      }
      if (this.peaks[i] > .018) {
        const extent = this.peaks[i] * halfHeight;
        ctx.fillStyle = color + "b3";
        ctx.fillRect(barX, zero - extent, barWidth, 1.25);
        ctx.fillRect(barX, zero + extent - 1.25, barWidth, 1.25);
      }
    }
    this.drawParticles(ctx, time, zero, halfHeight, x);
    ctx.save();
    ctx.strokeStyle = "rgba(148, 174, 212, .38)";
    ctx.shadowBlur = 12;
    ctx.shadowColor = spectrum;
    ctx.beginPath(); ctx.moveTo(left, zero); ctx.lineTo(right, zero); ctx.stroke();
    ctx.restore();

    const trace = (key: "reference" | "active", ch: number) => {
      ctx.beginPath();
      for (const p of curve) ctx.lineTo(x(p.frequency), eqY(p[key][ch]));
    };
    const morphRaw = !reducedMotion.matches && this.previous.length === this.target.length && this.transitionDelta >= .15
      ? Math.max(0, Math.min(1, (time - this.transitionStart) / this.transitionDuration)) : 1;
    const morphing = morphRaw < 1;
    const morphEnvelope = morphing ? Math.sin(Math.PI * morphRaw) : 0;

    if (morphing) {
      // Translucent morph ribbon between current interpolated curve and target curve.
      ctx.save();
      ctx.beginPath();
      for (const p of curve) ctx.lineTo(x(p.frequency), eqY(p.active[0]));
      for (let i = this.target.length - 1; i >= 0; i--) {
        ctx.lineTo(x(this.target[i].frequency), eqY(this.target[i].active[0]));
      }
      ctx.closePath();
      const ribbon = ctx.createLinearGradient(left, 0, right, 0);
      ribbon.addColorStop(0, "rgba(86, 180, 255, " + (.24 * morphEnvelope).toFixed(3) + ")");
      ribbon.addColorStop(.5, "rgba(62, 242, 200, " + (.26 * morphEnvelope).toFixed(3) + ")");
      ribbon.addColorStop(1, "rgba(167, 139, 250, " + (.24 * morphEnvelope).toFixed(3) + ")");
      ctx.fillStyle = ribbon;
      ctx.fill();

      // Ghost target curve so the destination shape is clearly visible during the feathered glide.
      ctx.beginPath();
      for (const p of this.target) ctx.lineTo(x(p.frequency), eqY(p.active[0]));
      ctx.strokeStyle = "rgba(167, 139, 250, " + (.55 * morphEnvelope).toFixed(3) + ")";
      ctx.setLineDash([4, 5]);
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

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
        const fill = ctx.createLinearGradient(0, zero, 0, color === boost ? top : bottom);
        fill.addColorStop(0, color + "0c");
        fill.addColorStop(1, color + (morphing ? "66" : "52"));
        ctx.fillStyle = fill;
        ctx.fill();
        trace("active", 0);
        ctx.lineWidth = 2 + .8 * morphEnvelope;
        ctx.shadowBlur = 12 + 12 * morphEnvelope;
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

    // Luminous prism sweep + micro-sparks riding along the morphing EQ curve.
    this.morphSparks = reducedMotion.matches ? [] : this.morphSparks.filter(spark => time - spark.born < spark.life);
    if (morphing) {
      const sweepIndex = Math.min(curve.length - 1, Math.round(morphRaw * (curve.length - 1)));
      const sweepPoint = curve[sweepIndex];
      const sweepX = x(sweepPoint.frequency);
      const sweepY = eqY(sweepPoint.active[0]);
      const localDelta = this.target[sweepIndex].active[0] - this.previous[sweepIndex].active[0];

      // Soft vertical light beam sweeping left-to-right during the feathered transition.
      const beamWidth = 64;
      const beam = ctx.createLinearGradient(sweepX - beamWidth, 0, sweepX + beamWidth, 0);
      beam.addColorStop(0, "rgba(62, 242, 200, 0)");
      beam.addColorStop(.45, "rgba(62, 242, 200, " + (.14 * morphEnvelope).toFixed(3) + ")");
      beam.addColorStop(.55, "rgba(167, 139, 250, " + (.15 * morphEnvelope).toFixed(3) + ")");
      beam.addColorStop(1, "rgba(167, 139, 250, 0)");
      ctx.fillStyle = beam;
      ctx.fillRect(sweepX - beamWidth, top, beamWidth * 2, bottom - top);

      // Emit subtle rising/drifting sparks where bands are actively moving.
      if (time - this.lastSparkAt >= 32 && this.morphSparks.length < 40 && Math.abs(localDelta) >= .08) {
        this.lastSparkAt = time;
        const sparkColor = localDelta > 0 ? boost : cut;
        for (let k = 0; k < 2; k++) {
          this.morphSparks.push({
            frequency: sweepPoint.frequency,
            db: sweepPoint.active[0],
            driftX: (Math.random() - .5) * 26,
            driftY: (localDelta > 0 ? -1 : 1) * (10 + Math.random() * 18),
            born: time,
            life: 480 + Math.random() * 240,
            color: k === 0 ? sparkColor : violet,
            radius: 1.2 + Math.random() * 1.4,
          });
        }
      }

      // Prism orb riding the morphing curve wavefront.
      ctx.save();
      const orbRadius = 18;
      const orb = ctx.createRadialGradient(sweepX, sweepY, 0, sweepX, sweepY, orbRadius);
      orb.addColorStop(0, "rgba(255, 255, 255, " + (.95 * morphEnvelope).toFixed(3) + ")");
      orb.addColorStop(.28, "rgba(62, 242, 200, " + (.75 * morphEnvelope).toFixed(3) + ")");
      orb.addColorStop(.62, "rgba(167, 139, 250, " + (.32 * morphEnvelope).toFixed(3) + ")");
      orb.addColorStop(1, "rgba(167, 139, 250, 0)");
      ctx.fillStyle = orb;
      ctx.beginPath();
      ctx.arc(sweepX, sweepY, orbRadius, 0, 2 * Math.PI);
      ctx.fill();
      ctx.strokeStyle = "rgba(255, 255, 255, " + (.7 * morphEnvelope).toFixed(3) + ")";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(sweepX, sweepY, 5.5, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.restore();
    }

    if (this.morphSparks.length) {
      ctx.save();
      for (const spark of this.morphSparks) {
        const age = (time - spark.born) / spark.life;
        const sx = x(spark.frequency) + spark.driftX * age;
        const sy = eqY(spark.db) + spark.driftY * age;
        ctx.globalAlpha = (1 - age) ** 1.5;
        ctx.fillStyle = spark.color;
        ctx.shadowBlur = 8;
        ctx.shadowColor = spark.color;
        ctx.beginPath();
        ctx.arc(sx, sy, spark.radius * (1 - .4 * age), 0, 2 * Math.PI);
        ctx.fill();
      }
      ctx.restore();
    }

    // Animated fading directional arrows highlighting each frequency band's boost/cut move.
    this.morphArrows = reducedMotion.matches ? [] : this.morphArrows.filter(arrow => time - arrow.born < arrow.duration);
    if (this.morphArrows.length) {
      ctx.save();
      ctx.font = '600 10.5px ui-monospace, "SF Mono", Menlo, monospace';
      ctx.textAlign = "center";
      for (const arrow of this.morphArrows) {
        const age = Math.max(0, Math.min(1, (time - arrow.born) / arrow.duration));
        const fadeIn = Math.min(1, age / .12);
        const fadeOut = age > .58 ? Math.max(0, 1 - (age - .58) / .42) ** 1.6 : 1;
        const alpha = fadeIn * fadeOut;
        if (alpha <= .01) continue;

        const up = arrow.delta > 0;
        const dir = up ? -1 : 1; // canvas Y decreases upward
        const color = up ? boost : cut;
        const ax = Math.max(left + 26, Math.min(right - 26, x(arrow.frequency)));
        const yFrom = eqY(arrow.fromDb);
        const yTo = eqY(arrow.toDb);
        const travel = Math.min(1, (time - arrow.born) / Math.max(250, this.transitionDuration));
        const eased = .5 - .5 * Math.cos(Math.PI * travel);
        const yTip = yFrom + (yTo - yFrom) * eased;
        const stemLen = Math.max(18, Math.min(46, Math.abs(yTo - yFrom) + 14));
        const glide = ((time - arrow.born) % 900) / 900; // repeating directional chevron pulse

        // Luminous gradient stem trailing behind the arrow tip.
        const stemStart = Math.max(top + 8, Math.min(bottom - 8, yTip - dir * stemLen));
        const stemGrad = ctx.createLinearGradient(0, stemStart, 0, yTip);
        stemGrad.addColorStop(0, color + "00");
        stemGrad.addColorStop(1, color + "d0");
        ctx.globalAlpha = .85 * alpha;
        ctx.strokeStyle = stemGrad;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(ax, stemStart);
        ctx.lineTo(ax, yTip);
        ctx.stroke();

        // Dual staggered directional chevrons gently gliding in the boost/cut direction.
        for (const offset of [0, .5]) {
          const phase = (glide + offset) % 1;
          const cy = yTip - dir * (1 - phase) * 14 + dir * 2;
          const chevAlpha = Math.sin(Math.PI * phase) * alpha;
          ctx.globalAlpha = chevAlpha;
          ctx.strokeStyle = color;
          ctx.shadowBlur = 10;
          ctx.shadowColor = color;
          ctx.lineWidth = 2;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.beginPath();
          ctx.moveTo(ax - 5.5, cy - dir * 5);
          ctx.lineTo(ax, cy);
          ctx.lineTo(ax + 5.5, cy - dir * 5);
          ctx.stroke();
        }

        // Crisp floating dB delta badge beside/beyond the arrow tip.
        const labelY = Math.max(top + 14, Math.min(bottom - 8, yTip + dir * 14));
        ctx.globalAlpha = .92 * alpha;
        ctx.shadowBlur = 6;
        ctx.shadowColor = "rgba(9, 13, 20, .95)";
        ctx.fillStyle = color;
        ctx.fillText(signedDb(arrow.delta) + " dB", ax, labelY);
      }
      ctx.restore();
    }

    this.readout.hidden = this.marker === null;
    if (this.marker !== null) {
      const point = curve[Math.round(this.marker * (curve.length - 1))];
      const px = x(point.frequency);
      const gain = point.active[0];
      ctx.strokeStyle = "rgba(213, 229, 247, .35)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bottom); ctx.stroke();
      const dotColor = gain > .005 ? boost : gain < -.005 ? cut : quiet;
      ctx.save();
      ctx.fillStyle = dotColor;
      ctx.shadowBlur = 10;
      ctx.shadowColor = dotColor;
      ctx.beginPath(); ctx.arc(px, eqY(gain), 4, 0, 2 * Math.PI); ctx.fill();
      ctx.restore();
      const delta = gain - point.reference[0];
      const deltaRight = point.active[1] - point.reference[1];
      const rightGain = Math.abs(gain - point.active[1]) > .025 ? " / R " + signedDb(point.active[1]) : "";
      const rightDelta = Math.abs(delta - deltaRight) > .025 ? " / R " + signedDb(deltaRight) : "";
      this.readout.textContent = Math.round(point.frequency).toLocaleString() + " Hz · EQ " +
        (rightGain ? "L " : "") + signedDb(gain) + rightGain + " dB · vs preset " +
        (rightDelta ? "L " : "") + signedDb(delta) + rightDelta + " dB";
    }
    ctx.restore();
    if (!reducedMotion.matches && (recent || this.particles.length || this.morphSparks.length ||
        this.morphArrows.length || time - this.transitionStart < this.transitionDuration ||
        this.peaks.some(value => value > .006) || this.peak.some(value => value > .0001))) this.schedule();
  };
}
