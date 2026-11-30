export const analysisFrames = 2048;
export const spectrumBands = 56;
export const spectrumFloorDb = -72;

export interface SignalFrame {
  spectrum: number[];
  rms: [number, number];
  peak: [number, number];
  upperHz: number;
}

export function spectrumFrequency(fraction: number, upperHz: number) {
  return 20 * (upperHz / 20) ** fraction;
}

// The callback supplies PCM snapshots. Analysis runs on the control side and the UI receives summaries.
export function createSignalAnalyzer() {
  const size = analysisFrames;
  const window = Float64Array.from({ length: size }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / size));
  const cosine = Float64Array.from({ length: size / 2 }, (_, i) => Math.cos(-2 * Math.PI * i / size));
  const sine = Float64Array.from({ length: size / 2 }, (_, i) => Math.sin(-2 * Math.PI * i / size));
  const reverse = Uint16Array.from({ length: size }, (_, i) => {
    let j = 0;
    for (let bit = size >> 1; bit > 0; bit >>= 1, i >>= 1) j |= (i & 1) * bit;
    return j;
  });
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  const power = new Float64Array(size / 2);

  return (samples: Float32Array, rate: number): SignalFrame => {
    const rms: [number, number] = [0, 0];
    const peak: [number, number] = [0, 0];
    power.fill(0);

    for (const channel of [0, 1] as const) {
      imaginary.fill(0);
      for (let i = 0; i < size; i++) {
        const sample = samples[i * 2 + channel];
        peak[channel] = Math.max(peak[channel], Math.abs(sample));
        rms[channel] += sample * sample;
        real[reverse[i]] = sample * window[i];
      }

      for (let span = 2; span <= size; span *= 2) {
        const half = span / 2;
        const stride = size / span;
        for (let start = 0; start < size; start += span) {
          for (let j = 0; j < half; j++) {
            const i = start + j, k = i + half, angle = j * stride;
            const re = real[k] * cosine[angle] - imaginary[k] * sine[angle];
            const im = real[k] * sine[angle] + imaginary[k] * cosine[angle];
            real[k] = real[i] - re;
            imaginary[k] = imaginary[i] - im;
            real[i] += re;
            imaginary[i] += im;
          }
        }
      }
      for (let i = 0; i < power.length; i++) {
        power[i] += (real[i] * real[i] + imaginary[i] * imaginary[i]) * (4 / size) ** 2 / 2;
      }
      rms[channel] = Math.sqrt(rms[channel] / size);
    }

    const upper = Math.min(20_000, rate / 2);
    const spectrum = Array.from({ length: spectrumBands }, (_, i) => {
      const lowerHz = spectrumFrequency(i / spectrumBands, upper);
      const upperHz = spectrumFrequency((i + 1) / spectrumBands, upper);
      const start = Math.max(1, Math.floor(lowerHz * size / rate));
      const end = Math.min(power.length - 1, Math.ceil(upperHz * size / rate));
      let maximum = 0;
      for (let bin = start; bin <= end; bin++) maximum = Math.max(maximum, power[bin]);
      return Math.min(1, Math.max(0, (10 * Math.log10(maximum) - spectrumFloorDb) / -spectrumFloorDb));
    });
    return { spectrum, rms, peak, upperHz: upper };
  };
}
