/**
 * Voice processing rate for the whole app.
 *
 * 24 kHz gives a 12 kHz Nyquist limit, which is three times the ~3.5 kHz audio
 * band the station band-pass actually sends. Everything runs here: capture,
 * filters, squelch analysis, WebRTC track and playback.
 *
 * This is *not* the rate on the wire. Opus always uses a 48 kHz RTP clock
 * (`a=rtpmap:111 opus/48000/2`); the browser resamples this graph to 48 kHz for
 * the encoder. Lowering this rate cuts graph/FFT work and the track rate, not
 * the RTP clock or the codec's bandwidth.
 */
export const VOICE_SAMPLE_RATE = 24_000;

/** AudioContext at the voice rate, with a fallback for browsers that refuse it. */
export function createVoiceAudioContext(): AudioContext {
  try {
    return new AudioContext({ latencyHint: 'interactive', sampleRate: VOICE_SAMPLE_RATE });
  } catch {
    return new AudioContext({ latencyHint: 'interactive' });
  }
}
