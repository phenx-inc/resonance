#include "resonance_dsp.h"
#include <assert.h>
#include <math.h>
#include <stdlib.h>

static void analysis_window(void) {
    ResonanceDSP *dsp = resonance_create(4);
    assert(dsp);
    assert(resonance_configure(dsp, NULL, 0, .5, NULL, true));
    float input[2 * RESONANCE_ANALYSIS_FRAMES];
    float output[2 * RESONANCE_ANALYSIS_FRAMES];
    float measured[2 * RESONANCE_ANALYSIS_FRAMES];
    for (unsigned i = 0; i < RESONANCE_ANALYSIS_FRAMES; i++) {
        input[i * 2] = (float)i / RESONANCE_ANALYSIS_FRAMES;
        input[i * 2 + 1] = -.7f;
    }
    assert(!resonance_read_analysis(dsp, measured));
    ResonanceStereoBuffer buffer = {input, input + 1, output, output + 1, 2, 2, RESONANCE_ANALYSIS_FRAMES};
    resonance_process(dsp, buffer, true);
    assert(!resonance_read_analysis(dsp, measured));
    resonance_process(dsp, buffer, false);
    assert(resonance_read_analysis(dsp, measured));
    for (unsigned i = 0; i < 2 * RESONANCE_ANALYSIS_FRAMES; i++) assert(measured[i] == output[i]);
    assert(measured[1] == -.35f);
    assert(!resonance_read_analysis(dsp, measured));
    resonance_destroy(dsp);
}

static void space_tail_and_bypass(void) {
    const ResonanceSpace hall = {
        .wet = .3, .damping = .5, .diffusion_left = 370, .diffusion_right = 542,
        .reflections = {{1430, .93}, {1810, .91}, {2078, .90}, {2549, .88}},
    };
    ResonanceDSP *dsp = resonance_create(4);
    assert(dsp && resonance_configure(dsp, NULL, 0, .9, &hall, true));
    ResonanceSpace invalid = hall;
    invalid.reflections[0].feedback = 1;
    assert(!resonance_configure(dsp, NULL, 0, .9, &invalid, false));

    float input[4096] = {1};
    float silence[4096] = {0};
    float left[4096], right[4096];
    ResonanceStereoBuffer buffer = {input, silence, left, right, 1, 1, 4096};
    resonance_process(dsp, buffer, false);
    assert(left[0] == .9f && right[0] == 0);
    assert(left[1429] == 0 && right[1429] == 0);
    assert(fabsf(left[1430]) > .03f && fabsf(right[1430]) > .03f);
    assert(left[1810] != right[1810]);

    buffer.input_left = silence;
    resonance_process(dsp, buffer, false);
    double tail = 0;
    for (unsigned i = 0; i < 4096; i++) tail += fabsf(left[i]) + fabsf(right[i]);
    assert(tail > .1 && resonance_stats(dsp).clipped_frames == 0);

    assert(resonance_configure(dsp, NULL, 0, 1, NULL, false));
    resonance_process(dsp, buffer, false);
    for (unsigned i = 4; i < 4096; i++) assert(left[i] == 0 && right[i] == 0);
    assert(resonance_configure(dsp, NULL, 0, .9, &hall, false));
    resonance_process(dsp, buffer, false);
    for (unsigned i = 0; i < 4096; i++) assert(left[i] == 0 && right[i] == 0);
    resonance_destroy(dsp);
}

#ifdef __APPLE__
static void route_native_pcm(void) {
    ResonanceDSP *dsp = resonance_create(4);
    assert(dsp);
    float samples[] = {1, -1, 0.5, -0.5};
    AudioBufferList input = { 1, {{ 2, sizeof(samples), samples }} };
    int16_t pcm[4] = {0};
    AudioBufferList output = { 1, {{ 2, sizeof(pcm), pcm }} };
    ResonancePCMChannel input_left = { 0, 0, 2, 4, 32, true, false };
    ResonancePCMChannel input_right = { 0, 1, 2, 4, 32, true, false };
    ResonancePCMPair stereo_input = { input_left, input_right, 1 };
    ResonancePCMChannel left = { 0, 0, 2, 2, 16, false, false };
    ResonancePCMChannel right = { 0, 1, 2, 2, 16, false, false };
    ResonanceRoute *route = resonance_route_create(dsp, false, stereo_input, (ResonancePCMPair){left, right, 1});
    assert(route);
    resonance_route_process(route, &input, &output);
    assert(pcm[0] == INT16_MAX && pcm[1] == INT16_MIN);
    assert(pcm[2] == 16384 && pcm[3] == -16384);
    resonance_route_destroy(route);

    uint8_t wide_pcm[2][24] = {{0}};
    output.mBuffers[0] = (AudioBuffer){ 8, sizeof(wide_pcm), wide_pcm };
    left = (ResonancePCMChannel){ 0, 2, 8, 3, 24, false, false };
    right = (ResonancePCMChannel){ 0, 3, 8, 3, 24, false, false };
    route = resonance_route_create(dsp, false, stereo_input, (ResonancePCMPair){left, right, 1});
    assert(route);
    resonance_route_process(route, &input, &output);
    assert(wide_pcm[0][6] == 0xff && wide_pcm[0][7] == 0xff && wide_pcm[0][8] == 0x7f);
    assert(wide_pcm[0][9] == 0 && wide_pcm[0][10] == 0 && wide_pcm[0][11] == 0x80);
    assert(wide_pcm[1][8] == 0x40 && wide_pcm[1][11] == 0xc0);
    for (unsigned frame = 0; frame < 2; frame++) {
        for (unsigned byte = 0; byte < 24; byte++) {
            if (byte < 6 || byte >= 12) assert(wide_pcm[frame][byte] == 0);
        }
    }
    output.mBuffers[0].mDataByteSize = sizeof(wide_pcm[0]);
    resonance_route_process(route, &input, &output);
    assert(resonance_stats(dsp).invalid_blocks == 1);
    resonance_route_destroy(route);

    float float_pcm[4] = {0};
    output.mBuffers[0] = (AudioBuffer){ 2, sizeof(float_pcm), float_pcm };
    left = (ResonancePCMChannel){ 0, 0, 2, 4, 32, true, false };
    right = (ResonancePCMChannel){ 0, 1, 2, 4, 32, true, false };
    ResonancePCMPair float_output = { left, right, 1 };
    route = resonance_route_create(dsp, true, stereo_input, float_output);
    assert(route);
    resonance_route_process(route, &input, &output);
    assert(resonance_stats(dsp).invalid_blocks == 0);
    assert(resonance_stats(dsp).signal_blocks == 3);
    for (unsigned sample = 0; sample < 4; sample++) assert(float_pcm[sample] == 0);
    resonance_route_destroy(route);

    // A duplex device can prepend an unrelated physical input before the system tap.
    AudioBufferList *duplex = calloc(1, sizeof(*duplex) + sizeof(AudioBuffer));
    assert(duplex);
    duplex->mNumberBuffers = 2;
    AudioBuffer *buffers = duplex->mBuffers;
    float ignored[] = {.1, .2};
    buffers[0] = (AudioBuffer){ 1, sizeof(ignored), ignored };
    int16_t tap_pcm[] = {32767, -32768, 8192, -16384};
    buffers[1] = (AudioBuffer){ 2, sizeof(tap_pcm), tap_pcm };
    ResonancePCMPair native_tap = {
        { 1, 0, 2, 2, 16, false, false },
        { 1, 1, 2, 2, 16, false, false },
        2
    };
    route = resonance_route_create(dsp, false, native_tap, float_output);
    assert(route);
    resonance_route_process(route, duplex, &output);
    assert(float_pcm[0] == 32767.0f / 32768.0f && float_pcm[1] == -1.0f);
    assert(float_pcm[2] == .25f && float_pcm[3] == -.5f);
    resonance_route_destroy(route);
    free(duplex);
    resonance_destroy(dsp);
}
#endif

static void custom_feathered_fade(void) {
    ResonanceDSP *dsp = resonance_create(4);
    assert(dsp && resonance_configure(dsp, NULL, 0, 1.0, NULL, true));
    float input[12];
    float output[12];
    for (unsigned i = 0; i < 12; i++) input[i] = 1.0f;
    ResonanceStereoBuffer buffer = {input, input, output, output, 1, 1, 12};
    assert(resonance_configure_fade(dsp, NULL, 0, 0.5, NULL, 8, false));
    resonance_process(dsp, buffer, false);
    assert(fabsf(output[0] - 1.0f) < 1e-6f);
    assert(fabsf(output[4] - 0.75f) < 1e-5f); /* raised cosine midpoint */
    assert(fabsf(output[8] - 0.5f) < 1e-6f);
    for (unsigned i = 1; i <= 8; i++) assert(output[i] < output[i - 1]);
    resonance_destroy(dsp);
}

int main(void) {
    analysis_window();
    space_tail_and_bypass();
    custom_feathered_fade();
    ResonanceDSP *dsp = resonance_create(4);
    assert(dsp);
    float input[] = {0.5, -0.5, 0.5, -0.5, 0.5, -0.5, 0.5, -0.5, 0.5, -0.5};
    float output[10] = {0};
    ResonanceStereoBuffer buffer = {input, input + 1, output, output + 1, 2, 2, 5};
    ResonanceSection left_cut = { .b0 = 0.5, .channels = 1 };
    assert(resonance_configure(dsp, &left_cut, 1, 1, NULL, false));
    resonance_process(dsp, buffer, false);
    assert(output[0] == 0.5 && output[8] == 0.25);
    for (unsigned frame = 0; frame < 5; frame++) {
        assert(output[frame * 2 + 1] == -0.5);
        if (frame > 0) assert(output[(frame - 1) * 2] > output[frame * 2]);
    }
    ResonanceSection unstable = { .b0 = 1, .a2 = 1, .channels = 3 };
    assert(!resonance_configure(dsp, &unstable, 1, 1, NULL, false));
    assert(!resonance_configure(dsp, NULL, 0, 1.1, NULL, false));

    float right_input[] = {0, NAN};
    float left_input[] = {0.25, 3};
    float left_output[] = {0, 0};
    float right_output[] = {0, 0};
    resonance_process(dsp, (ResonanceStereoBuffer){
        left_input, right_input, left_output, right_output, 1, 1, 2
    }, false);
    assert(left_output[0] == 0.125 && left_output[1] == 1);
    assert(right_output[0] == 0 && right_output[1] == 0);
    ResonanceDSPStats stats = resonance_stats(dsp);
    assert(stats.blocks == 2 && stats.signal_blocks == 2 && stats.clipped_frames == 1);
    resonance_destroy(dsp);
#ifdef __APPLE__
    route_native_pcm();
#endif
}
