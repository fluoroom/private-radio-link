import { describe, expect, it } from 'vitest';
import { DEFAULT_OPUS_BITRATE_KBPS, OPUS_BITRATE_OPTIONS_KBPS, tuneOpusSdp } from '../src/lib/audio/bitrate';

const BASE_SDP = [
  'v=0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:63 red/48000/2',
  '',
].join('\r\n');

describe('tuneOpusSdp', () => {
  it('adds maxaveragebitrate to the Opus fmtp line', () => {
    const tuned = tuneOpusSdp(BASE_SDP, 32);
    expect(tuned).toContain('a=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=32000');
    expect(tuned).toContain('a=rtpmap:63 red/48000/2');
  });

  it('replaces an existing value instead of stacking it', () => {
    const withValue = BASE_SDP.replace(
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'a=fmtp:111 maxaveragebitrate=12000;useinbandfec=1',
    );
    const tuned = tuneOpusSdp(withValue, 24);
    expect(tuned).toContain('maxaveragebitrate=24000');
    expect(tuned).not.toContain('maxaveragebitrate=12000');
    expect(tuned.match(/maxaveragebitrate=/g)).toHaveLength(1);
  });

  it('leaves SDP without Opus untouched', () => {
    const noOpus = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=rtpmap:0 PCMU/8000\r\n';
    expect(tuneOpusSdp(noOpus, 32)).toBe(noOpus);
  });

  it('defaults to 32 kbps and offers sane options', () => {
    expect(DEFAULT_OPUS_BITRATE_KBPS).toBe(32);
    expect(OPUS_BITRATE_OPTIONS_KBPS).toContain(DEFAULT_OPUS_BITRATE_KBPS);
    expect(OPUS_BITRATE_OPTIONS_KBPS).toContain(24);
    expect(tuneOpusSdp(BASE_SDP, DEFAULT_OPUS_BITRATE_KBPS)).toContain('maxaveragebitrate=32000');
  });
});
