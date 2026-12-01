import type { SpaceProgram } from "./eq.js";

class DelayLine {
  private readonly samples: Float32Array;
  private position = 0;

  constructor(frames: number) { this.samples = new Float32Array(frames); }

  read() { return this.samples[this.position]; }

  write(value: number) {
    this.samples[this.position] = value;
    if (++this.position === this.samples.length) this.position = 0;
  }

  diffuse(input: number) {
    const gain = .55;
    const output = this.read() - gain * input;
    this.write(input + gain * output);
    return output;
  }
}

// Match the stereo room in ResonanceDSP for offline blind listening.
export function applySpace(space: SpaceProgram, left: Float32Array, right: Float32Array) {
  const reflections = space.reflections.map(reflection => new DelayLine(reflection.frames));
  const leftDiffuser = new DelayLine(space.diffusionLeft);
  const rightDiffuser = new DelayLine(space.diffusionRight);
  const delayed = new Float64Array(4);
  const damped = new Float64Array(4);
  const feedback = space.reflections.map(reflection => reflection.feedback);
  const wet = .5 * space.wet;

  for (let frame = 0; frame < left.length; frame++) {
    for (let line = 0; line < reflections.length; line++) {
      delayed[line] = reflections[line].read();
      damped[line] = delayed[line] + space.damping * (damped[line] - delayed[line]);
    }
    const l = leftDiffuser.diffuse(left[frame]);
    const r = rightDiffuser.diffuse(right[frame]);
    const sum = damped[0] + damped[1], diff = damped[0] - damped[1];
    const otherSum = damped[2] + damped[3], otherDiff = damped[2] - damped[3];
    reflections[0].write(.5 * (l + r + (sum + otherSum) * feedback[0]));
    reflections[1].write(.5 * (l - r + (diff + otherDiff) * feedback[1]));
    reflections[2].write(.5 * (r - l + (sum - otherSum) * feedback[2]));
    reflections[3].write(.5 * (-l - r + (diff - otherDiff) * feedback[3]));
    left[frame] += wet * (delayed[0] + delayed[1] - delayed[2] - delayed[3]);
    right[frame] += wet * (delayed[0] - delayed[1] + delayed[2] - delayed[3]);
  }
}
