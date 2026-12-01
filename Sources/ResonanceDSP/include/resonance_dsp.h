#ifndef RESONANCE_DSP_H
#define RESONANCE_DSP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { RESONANCE_MAX_FILTERS = 24 };
enum { RESONANCE_ANALYSIS_FRAMES = 2048 };

typedef struct ResonanceDSP ResonanceDSP;

typedef struct {
    double b0, b1, b2, a1, a2;
    uint32_t channels; /* bit 0: left, bit 1: right */
} ResonanceSection;

typedef struct {
    uint32_t frames;
    double feedback;
} ResonanceReflection;

typedef struct {
    double wet, damping;
    uint32_t diffusion_left, diffusion_right;
    ResonanceReflection reflections[4];
} ResonanceSpace;

typedef struct {
    const float *input_left;
    const float *input_right;
    float *output_left;
    float *output_right;
    uint32_t input_stride;
    uint32_t output_stride;
    uint32_t frames;
} ResonanceStereoBuffer;

typedef struct {
    uint32_t blocks;
    uint32_t invalid_blocks;
    uint32_t signal_blocks;
    uint32_t clipped_frames;
} ResonanceDSPStats;

ResonanceDSP *resonance_create(uint32_t fade_frames);
void resonance_destroy(ResonanceDSP *dsp);
bool resonance_configure(ResonanceDSP *dsp, const ResonanceSection *sections,
                         size_t count, double gain, const ResonanceSpace *space, bool immediate);
bool resonance_configure_fade(ResonanceDSP *dsp, const ResonanceSection *sections,
                              size_t count, double gain, const ResonanceSpace *space,
                              uint32_t fade_frames, bool immediate);
void resonance_process(ResonanceDSP *dsp, ResonanceStereoBuffer buffer, bool probe);
ResonanceDSPStats resonance_stats(const ResonanceDSP *dsp);
bool resonance_read_analysis(ResonanceDSP *dsp, float samples[2 * RESONANCE_ANALYSIS_FRAMES]);

#ifdef __APPLE__
#include <CoreAudio/AudioHardware.h>

typedef struct ResonanceRoute ResonanceRoute;

typedef struct {
    uint32_t buffer_index;
    uint32_t channel_index;
    uint32_t channels_in_buffer;
    uint32_t bytes_per_sample;
    uint32_t bits_per_sample;
    bool floating_point;
    bool high_aligned;
} ResonancePCMChannel;

typedef struct {
    ResonancePCMChannel left;
    ResonancePCMChannel right;
    uint32_t buffer_count;
} ResonancePCMPair;

ResonanceRoute *resonance_route_create(ResonanceDSP *dsp, bool probe,
                                      ResonancePCMPair capture, ResonancePCMPair playback);
void resonance_route_destroy(ResonanceRoute *route);
void resonance_route_process(ResonanceRoute *route, const AudioBufferList *input,
                             AudioBufferList *output);
OSStatus resonance_attach(AudioObjectID device, ResonanceRoute *route,
                          AudioDeviceIOProcID *proc);
OSStatus resonance_disable_device_inputs(AudioObjectID device, AudioDeviceIOProcID proc,
                                         uint32_t physical_streams);
#endif
#endif
