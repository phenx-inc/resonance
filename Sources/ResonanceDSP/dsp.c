#include "resonance_dsp.h"
#include <math.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

enum { QUEUE_SIZE = 8 };
enum { ANALYSIS_IDLE, ANALYSIS_COLLECTING, ANALYSIS_READY };
enum { REFLECTION_COUNT = 4, MAX_REFLECTION_FRAMES = 20480, MAX_DIFFUSION_FRAMES = 4352 };
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "Audio-thread atomics must be lock-free");

typedef struct {
    ResonanceSection filters[RESONANCE_MAX_FILTERS];
    size_t count;
    double gain;
    ResonanceSpace space;
    uint32_t fade_frames;
} Program;

typedef struct {
    double z1, z2;
} Delay;

typedef struct {
    uint32_t position, filled;
} Ring;

typedef struct {
    Ring diffusion[2];
    Ring reflections[REFLECTION_COUNT];
    double damped[REFLECTION_COUNT];
} SpaceState;

typedef struct {
    Program program;
    Delay delays[2][RESONANCE_MAX_FILTERS];
    SpaceState room;
    float diffuser[2][MAX_DIFFUSION_FRAMES];
    float reflections[REFLECTION_COUNT][MAX_REFLECTION_FRAMES];
} Chain;

struct ResonanceDSP {
    Program queue[QUEUE_SIZE];
    atomic_uint write_index, read_index;
    atomic_uint blocks, invalid_blocks, signal_blocks, clipped_frames;
    Chain chains[2];
    uint32_t active, fade_frames, active_fade_frames, fade_position;
    bool fading;
    atomic_uint analysis_state;
    uint32_t analysis_frames;
    float analysis[2 * RESONANCE_ANALYSIS_FRAMES];
};

ResonanceDSP *resonance_create(uint32_t fade_frames) {
    ResonanceDSP *dsp = calloc(1, sizeof(*dsp));
    if (dsp) {
        atomic_init(&dsp->write_index, 0);
        atomic_init(&dsp->read_index, 0);
        atomic_init(&dsp->blocks, 0);
        atomic_init(&dsp->invalid_blocks, 0);
        atomic_init(&dsp->signal_blocks, 0);
        atomic_init(&dsp->clipped_frames, 0);
        atomic_init(&dsp->analysis_state, ANALYSIS_IDLE);
        dsp->chains[0].program.gain = 1;
        dsp->fade_frames = fade_frames ? fade_frames : 1;
        dsp->active_fade_frames = dsp->fade_frames;
    }
    return dsp;
}

void resonance_destroy(ResonanceDSP *dsp) {
    free(dsp);
}

bool resonance_configure_fade(ResonanceDSP *dsp, const ResonanceSection *sections,
                              size_t count, double gain, const ResonanceSpace *space,
                              uint32_t fade_frames, bool immediate) {
    if (count > RESONANCE_MAX_FILTERS || !isfinite(gain) || gain <= 0 || gain > 1) {
        return false;
    }
    for (size_t i = 0; i < count; i++) {
        ResonanceSection s = sections[i];
        if (!isfinite(s.b0) || !isfinite(s.b1) || !isfinite(s.b2) ||
            !isfinite(s.a1) || !isfinite(s.a2) || fabs(s.a2) >= 1 ||
            1 + s.a1 + s.a2 <= 0 || 1 - s.a1 + s.a2 <= 0 ||
            s.channels < 1 || s.channels > 3) {
            return false;
        }
    }
    Program program = { .count = count, .gain = gain, .fade_frames = fade_frames };
    if (space) {
        if (!(space->wet > 0 && space->wet <= .55 && space->damping > 0 && space->damping < 1) ||
            space->diffusion_left == 0 || space->diffusion_left > MAX_DIFFUSION_FRAMES ||
            space->diffusion_right == 0 || space->diffusion_right > MAX_DIFFUSION_FRAMES) return false;
        for (unsigned i = 0; i < REFLECTION_COUNT; i++) {
            ResonanceReflection reflection = space->reflections[i];
            if (reflection.frames == 0 || reflection.frames > MAX_REFLECTION_FRAMES ||
                !(reflection.feedback > 0 && reflection.feedback < 1)) return false;
        }
        program.space = *space;
    }
    if (count) memcpy(program.filters, sections, count * sizeof(*sections));

    /* Immediate mode is only used before the callback starts. */
    if (immediate) {
        dsp->chains[0].program = program;
        return true;
    }
    unsigned write = atomic_load_explicit(&dsp->write_index, memory_order_relaxed);
    unsigned read = atomic_load_explicit(&dsp->read_index, memory_order_acquire);
    if (write - read == QUEUE_SIZE) return false;
    dsp->queue[write % QUEUE_SIZE] = program;
    atomic_store_explicit(&dsp->write_index, write + 1, memory_order_release);
    return true;
}

bool resonance_configure(ResonanceDSP *dsp, const ResonanceSection *sections,
                         size_t count, double gain, const ResonanceSpace *space, bool immediate) {
    return resonance_configure_fade(dsp, sections, count, gain, space, 0, immediate);
}

static void begin_transition(ResonanceDSP *dsp) {
    unsigned read = atomic_load_explicit(&dsp->read_index, memory_order_relaxed);
    unsigned write = atomic_load_explicit(&dsp->write_index, memory_order_acquire);
    if (read == write) return;

    Chain *next = &dsp->chains[1 - dsp->active];
    next->program = dsp->queue[(write - 1) % QUEUE_SIZE];
    memset(next->delays, 0, sizeof(next->delays));
    memset(&next->room, 0, sizeof(next->room));
    dsp->active_fade_frames = next->program.fade_frames ? next->program.fade_frames : dsp->fade_frames;
    dsp->fade_position = 0;
    dsp->fading = true;
    atomic_store_explicit(&dsp->read_index, write, memory_order_release);
}

static inline double flush_denormal(double value) {
    return fabs(value) < 1e-30 ? 0 : value;
}

static double filter(Chain *chain, double sample, unsigned channel) {
    sample *= chain->program.gain;
    for (size_t i = 0; i < chain->program.count; i++) {
        ResonanceSection s = chain->program.filters[i];
        if (!(s.channels & (1u << channel))) continue;
        Delay *delay = &chain->delays[channel][i];
        double output = s.b0 * sample + delay->z1;
        delay->z1 = flush_denormal(s.b1 * sample - s.a1 * output + delay->z2);
        delay->z2 = flush_denormal(s.b2 * sample - s.a2 * output);
        sample = output;
    }
    return sample;
}

static double ring_read(const Ring *ring, const float *samples, uint32_t frames) {
    return ring->filled == frames ? samples[ring->position] : 0;
}

static void ring_write(Ring *ring, float *samples, uint32_t frames, double value) {
    samples[ring->position] = (float)flush_denormal(value);
    if (++ring->position == frames) ring->position = 0;
    if (ring->filled < frames) ring->filled++;
}

static double diffuse(Ring *ring, float *samples, uint32_t frames, double input) {
    const double gain = .55;
    double output = ring_read(ring, samples, frames) - gain * input;
    ring_write(ring, samples, frames, input + gain * output);
    return output;
}

static void process_space(Chain *chain, double *left, double *right) {
    const ResonanceSpace *space = &chain->program.space;
    if (space->wet == 0) return;

    SpaceState *room = &chain->room;
    double delayed[REFLECTION_COUNT];
    for (unsigned i = 0; i < REFLECTION_COUNT; i++) {
        delayed[i] = ring_read(&room->reflections[i], chain->reflections[i], space->reflections[i].frames);
        room->damped[i] = flush_denormal(delayed[i] + space->damping * (room->damped[i] - delayed[i]));
    }

    /* Four delay lines with an orthogonal Hadamard feedback matrix and stereo input/output. */
    const double *d = room->damped;
    double sum = d[0] + d[1], diff = d[0] - d[1];
    double other_sum = d[2] + d[3], other_diff = d[2] - d[3];
    double l = diffuse(&room->diffusion[0], chain->diffuser[0], space->diffusion_left, *left);
    double r = diffuse(&room->diffusion[1], chain->diffuser[1], space->diffusion_right, *right);
    double feedback[] = { sum + other_sum, diff + other_diff, sum - other_sum, diff - other_diff };
    double input[] = { l + r, l - r, r - l, -l - r };
    for (unsigned i = 0; i < REFLECTION_COUNT; i++) {
        ResonanceReflection reflection = space->reflections[i];
        double value = .5 * (input[i] + feedback[i] * reflection.feedback);
        ring_write(&room->reflections[i], chain->reflections[i], reflection.frames, value);
    }
    *left += .5 * space->wet * (delayed[0] + delayed[1] - delayed[2] - delayed[3]);
    *right += .5 * space->wet * (delayed[0] - delayed[1] + delayed[2] - delayed[3]);
}

static float output_sample(double sample) {
    if (!isfinite(sample)) return 0;
    return (float)fmax(-1, fmin(1, sample));
}

void resonance_process(ResonanceDSP *dsp, ResonanceStereoBuffer b, bool probe) {
    if (!dsp->fading && !probe) begin_transition(dsp);
    bool has_signal = false;
    unsigned clipped = 0;
    bool collect = !probe && atomic_load_explicit(&dsp->analysis_state, memory_order_acquire) == ANALYSIS_COLLECTING;
    for (uint32_t frame = 0; frame < b.frames; frame++) {
        size_t in = (size_t)frame * b.input_stride;
        size_t out = (size_t)frame * b.output_stride;
        double left = b.input_left[in], right = b.input_right[in];
        if (!isfinite(left)) left = 0;
        if (!isfinite(right)) right = 0;
        has_signal |= fabs(left) > 1e-5 || fabs(right) > 1e-5;
        if (probe) continue;

        Chain *active = &dsp->chains[dsp->active];
        double value_left = filter(active, left, 0);
        double value_right = filter(active, right, 1);
        process_space(active, &value_left, &value_right);
        if (dsp->fading) {
            Chain *next = &dsp->chains[1 - dsp->active];
            double progress = (double)dsp->fade_position / dsp->active_fade_frames;
            double weight = 0.5 - 0.5 * cos(3.14159265358979323846 * progress);
            double next_left = filter(next, left, 0);
            double next_right = filter(next, right, 1);
            process_space(next, &next_left, &next_right);
            value_left += (next_left - value_left) * weight;
            value_right += (next_right - value_right) * weight;
            if (++dsp->fade_position >= dsp->active_fade_frames) {
                dsp->active = 1 - dsp->active;
                dsp->fading = false;
            }
        }
        clipped += fabs(value_left) > 1 || fabs(value_right) > 1;
        b.output_left[out] = output_sample(value_left);
        b.output_right[out] = output_sample(value_right);
        if (collect) {
            uint32_t sample = 2 * dsp->analysis_frames;
            dsp->analysis[sample] = b.output_left[out];
            dsp->analysis[sample + 1] = b.output_right[out];
            if (++dsp->analysis_frames == RESONANCE_ANALYSIS_FRAMES) {
                dsp->analysis_frames = 0;
                atomic_store_explicit(&dsp->analysis_state, ANALYSIS_READY, memory_order_release);
                collect = false;
            }
        }
    }
    atomic_fetch_add_explicit(&dsp->blocks, 1, memory_order_relaxed);
    if (has_signal) atomic_fetch_add_explicit(&dsp->signal_blocks, 1, memory_order_relaxed);
    if (clipped) atomic_fetch_add_explicit(&dsp->clipped_frames, clipped, memory_order_relaxed);
}

bool resonance_read_analysis(ResonanceDSP *dsp, float samples[2 * RESONANCE_ANALYSIS_FRAMES]) {
    unsigned state = atomic_load_explicit(&dsp->analysis_state, memory_order_acquire);
    if (state == ANALYSIS_IDLE) {
        atomic_store_explicit(&dsp->analysis_state, ANALYSIS_COLLECTING, memory_order_release);
        return false;
    }
    if (state != ANALYSIS_READY) return false;
    // Only the control thread reads this once the callback has published a complete window.
    memcpy(samples, dsp->analysis, sizeof(dsp->analysis));
    atomic_store_explicit(&dsp->analysis_state, ANALYSIS_COLLECTING, memory_order_release);
    return true;
}

ResonanceDSPStats resonance_stats(const ResonanceDSP *dsp) {
    return (ResonanceDSPStats) {
        atomic_load_explicit(&dsp->blocks, memory_order_relaxed),
        atomic_load_explicit(&dsp->invalid_blocks, memory_order_relaxed),
        atomic_load_explicit(&dsp->signal_blocks, memory_order_relaxed),
        atomic_load_explicit(&dsp->clipped_frames, memory_order_relaxed)
    };
}

#ifdef __APPLE__
enum { ROUTE_BLOCK_FRAMES = 512 };

struct ResonanceRoute {
    ResonanceDSP *dsp;
    bool probe;
    ResonancePCMPair capture, playback;
    float input[ROUTE_BLOCK_FRAMES * 2];
    float output[ROUTE_BLOCK_FRAMES * 2];
};

static bool valid_channel(ResonancePCMChannel channel) {
    if (channel.channel_index >= channel.channels_in_buffer) return false;
    if (channel.floating_point) {
        return (channel.bytes_per_sample == 4 && channel.bits_per_sample == 32) ||
               (channel.bytes_per_sample == 8 && channel.bits_per_sample == 64);
    }
    return channel.bytes_per_sample <= 4 && channel.bits_per_sample <= channel.bytes_per_sample * 8 &&
           (channel.bits_per_sample == 16 || channel.bits_per_sample == 24 || channel.bits_per_sample == 32);
}

static bool valid_pair(ResonancePCMPair pair) {
    return valid_channel(pair.left) && valid_channel(pair.right) &&
        pair.left.buffer_index < pair.buffer_count && pair.right.buffer_index < pair.buffer_count &&
        (pair.left.buffer_index != pair.right.buffer_index || pair.left.channel_index != pair.right.channel_index);
}

ResonanceRoute *resonance_route_create(ResonanceDSP *dsp, bool probe,
                                      ResonancePCMPair capture, ResonancePCMPair playback) {
    if (!dsp || !valid_pair(capture) || !valid_pair(playback)) return NULL;
    ResonanceRoute *route = malloc(sizeof(*route));
    if (route) {
        route->dsp = dsp;
        route->probe = probe;
        route->capture = capture;
        route->playback = playback;
    }
    return route;
}

void resonance_route_destroy(ResonanceRoute *route) {
    free(route);
}

typedef struct {
    uint8_t *samples;
    size_t stride;
    uint32_t frames;
} PCMView;

static PCMView pcm_view(const AudioBufferList *output, ResonancePCMChannel channel) {
    if (!output || channel.buffer_index >= output->mNumberBuffers) return (PCMView){0};
    AudioBuffer buffer = output->mBuffers[channel.buffer_index];
    size_t stride = (size_t)channel.bytes_per_sample * channel.channels_in_buffer;
    if (!stride || !buffer.mData || buffer.mNumberChannels != channel.channels_in_buffer ||
        channel.channel_index >= buffer.mNumberChannels || buffer.mDataByteSize % stride != 0) {
        return (PCMView){0};
    }
    return (PCMView){
        (uint8_t *)buffer.mData + (size_t)channel.channel_index * channel.bytes_per_sample,
        stride,
        (uint32_t)(buffer.mDataByteSize / stride)
    };
}

static void read_pcm(PCMView input, ResonancePCMChannel format, float *target,
                     uint32_t offset, uint32_t frames) {
    const uint8_t *source = input.samples + (size_t)offset * input.stride;
    if (format.floating_point) {
        for (uint32_t i = 0; i < frames; i++, source += input.stride) {
            if (format.bytes_per_sample == sizeof(float)) {
                memcpy(&target[i * 2], source, sizeof(float));
            } else {
                double sample;
                memcpy(&sample, source, sizeof(double));
                target[i * 2] = (float)sample;
            }
        }
        return;
    }

    uint32_t sign = UINT32_C(1) << (format.bits_per_sample - 1);
    double scale = 1.0 / sign;
    unsigned padding = format.high_aligned ? format.bytes_per_sample * 8 - format.bits_per_sample : 0;
    for (uint32_t i = 0; i < frames; i++, source += input.stride) {
        uint32_t packed = 0;
        for (uint32_t byte = 0; byte < format.bytes_per_sample; byte++) {
            packed |= (uint32_t)source[byte] << (byte * 8);
        }
        uint32_t raw = packed >> padding;
        int64_t sample = (int64_t)(raw & (sign - 1)) - (int64_t)(raw & sign);
        target[i * 2] = (float)(sample * scale);
    }
}

static void write_pcm(PCMView output, ResonancePCMChannel format, const float *source,
                      uint32_t offset, uint32_t frames) {
    uint8_t *target = output.samples + (size_t)offset * output.stride;
    if (format.floating_point) {
        for (uint32_t i = 0; i < frames; i++, target += output.stride) {
            if (format.bytes_per_sample == sizeof(float)) {
                memcpy(target, &source[i * 2], sizeof(float));
            } else {
                double sample = source[i * 2];
                memcpy(target, &sample, sizeof(double));
            }
        }
        return;
    }

    int64_t full_scale = INT64_C(1) << (format.bits_per_sample - 1);
    unsigned padding = format.high_aligned ? format.bytes_per_sample * 8 - format.bits_per_sample : 0;
    for (uint32_t i = 0; i < frames; i++, target += output.stride) {
        int64_t sample = llround((double)source[i * 2] * (double)full_scale);
        if (sample >= full_scale) sample = full_scale - 1;
        if (sample < -full_scale) sample = -full_scale;
        uint32_t packed = (uint32_t)sample << padding;
        for (uint32_t byte = 0; byte < format.bytes_per_sample; byte++) {
            target[byte] = (uint8_t)(packed >> (byte * 8));
        }
    }
}

void resonance_route_process(ResonanceRoute *route, const AudioBufferList *input, AudioBufferList *output) {
    // Core Audio already clears output buffers on callback entry. Keep unused channels silent.
    if (!input || input->mNumberBuffers != route->capture.buffer_count) {
        atomic_fetch_add_explicit(&route->dsp->invalid_blocks, 1, memory_order_relaxed);
        return;
    }
    PCMView input_left = pcm_view(input, route->capture.left);
    PCMView input_right = pcm_view(input, route->capture.right);
    PCMView output_left = pcm_view(output, route->playback.left);
    PCMView output_right = pcm_view(output, route->playback.right);
    uint32_t frames = input_left.frames;
    if (!frames || frames != input_right.frames || frames != output_left.frames || frames != output_right.frames) {
        atomic_fetch_add_explicit(&route->dsp->invalid_blocks, 1, memory_order_relaxed);
        return;
    }
    atomic_store_explicit(&route->dsp->invalid_blocks, 0, memory_order_relaxed);
    for (uint32_t offset = 0; offset < frames;) {
        uint32_t count = frames - offset;
        if (count > ROUTE_BLOCK_FRAMES) count = ROUTE_BLOCK_FRAMES;
        read_pcm(input_left, route->capture.left, route->input, offset, count);
        read_pcm(input_right, route->capture.right, route->input + 1, offset, count);
        resonance_process(route->dsp, (ResonanceStereoBuffer){
            route->input, route->input + 1, route->output, route->output + 1, 2, 2, count
        }, route->probe);
        if (!route->probe) {
            write_pcm(output_left, route->playback.left, route->output, offset, count);
            write_pcm(output_right, route->playback.right, route->output + 1, offset, count);
        }
        offset += count;
    }
}

static OSStatus audio_callback(AudioObjectID device, const AudioTimeStamp *now,
                               const AudioBufferList *input, const AudioTimeStamp *input_time,
                               AudioBufferList *output, const AudioTimeStamp *output_time,
                               void *context) {
    resonance_route_process(context, input, output);
    return noErr;
}

OSStatus resonance_attach(AudioObjectID device, ResonanceRoute *route,
                          AudioDeviceIOProcID *proc) {
    return AudioDeviceCreateIOProcID(device, audio_callback, route, proc);
}

OSStatus resonance_disable_device_inputs(AudioObjectID device, AudioDeviceIOProcID proc,
                                         uint32_t physical_streams) {
    if (physical_streams == 0) return noErr;
    AudioObjectPropertyAddress address = {
        kAudioDevicePropertyIOProcStreamUsage, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain
    };
    uint32_t size = 0;
    OSStatus status = AudioObjectGetPropertyDataSize(device, &address, 0, NULL, &size);
    if (status != noErr) return status;
    if (size < sizeof(AudioHardwareIOProcStreamUsage)) return kAudioHardwareBadPropertySizeError;

    AudioHardwareIOProcStreamUsage *usage = calloc(1, size);
    if (!usage) return kAudioHardwareUnspecifiedError;
    usage->mIOProc = (void *)proc;
    status = AudioObjectGetPropertyData(device, &address, 0, NULL, &size, usage);
    if (status == noErr) {
        size_t offset = offsetof(AudioHardwareIOProcStreamUsage, mStreamIsOn);
        if (size < offset || usage->mNumberStreams > (size - offset) / sizeof(uint32_t) ||
            usage->mNumberStreams <= physical_streams) {
            status = kAudioHardwareBadPropertySizeError;
        } else {
            for (uint32_t i = 0; i < usage->mNumberStreams; i++) {
                usage->mStreamIsOn[i] = i >= physical_streams;
            }
            status = AudioObjectSetPropertyData(device, &address, 0, NULL, size, usage);
        }
    }
    free(usage);
    return status;
}
#endif
