export const auditionRate = 48_000;
export const auditionSeconds = 20;
export const maxFileSeconds = 300;
export const maxFileBytes = 128 * 1024 * 1024;

export type Stereo = readonly [left: Float32Array, right: Float32Array];

function measure(channels: Stereo) {
  let energy = 0, peak = 0;
  // The two K-weighting sections specified in ITU-R BS.1770 for 48 kHz.
  for (const channel of channels) {
    let shelf1 = 0, shelf2 = 0, highpass1 = 0, highpass2 = 0;
    for (const sample of channel) {
      peak = Math.max(peak, Math.abs(sample));
      const shelf = 1.53512485958697 * sample + shelf1;
      shelf1 = -2.69169618940638 * sample + 1.69065929318241 * shelf + shelf2;
      shelf2 = 1.19839281085285 * sample - .73248077421585 * shelf;
      const filtered = shelf + highpass1;
      highpass1 = -2 * shelf + 1.99004745483398 * filtered + highpass2;
      highpass2 = shelf - .99007225036621 * filtered;
      energy += filtered * filtered;
    }
  }
  return { rms: Math.sqrt(energy / (2 * channels[0].length)), peak };
}

export const auditionPeakLimit = 10 ** (-1 / 20);

export function matchLevels(a: Stereo, b: Stereo): [number, number] {
  const length = a[0].length;
  if (!length || [a[1], ...b].some(channel => channel.length !== length)) {
    throw new Error("The two clips must have the same stereo frame count.");
  }
  const left = measure(a), right = measure(b);
  if (![left.peak, right.peak, left.rms, right.rms].every(Number.isFinite) ||
      Math.min(left.rms, right.rms) < 10 ** (-70 / 20)) {
    throw new Error("Choose a segment with more audible signal.");
  }

  const target = Math.min(left.rms, right.rms);
  const gainA = target / left.rms, gainB = target / right.rms;
  const ceiling = Math.min(1, auditionPeakLimit / Math.max(left.peak * gainA, right.peak * gainB));
  return [gainA * ceiling, gainB * ceiling];
}
