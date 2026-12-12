import { loadSetting, saveSetting } from '../storage';

/**
 * Opus send bitrate for the voice link, in kbps.
 *
 * This is *not* the RTP clock (Opus is always 48 kHz on the wire) — it caps the
 * encoder with `maxaveragebitrate` in the SDP fmtp line. 32 kbps is plenty for a
 * 3.5 kHz voice channel; lower it on metered links, raise it if you widen the
 * receiver low-pass.
 */
export const OPUS_BITRATE_OPTIONS_KBPS = [12, 16, 20, 24, 32, 40, 48, 64] as const;
export const DEFAULT_OPUS_BITRATE_KBPS = 32;

/** Opus discontinuous transmission: stop sending frames during silence. */
export const DEFAULT_OPUS_DTX = true;

const STORAGE_KEY = 'audio.opusBitrateKbps';
const DTX_STORAGE_KEY = 'audio.opusDtx';

/** Current send rate; null until first use. */
let opusBitrateKbps: number | null = null;
let opusDtx: boolean | null = null;

export function isOpusBitrateKbps(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    (OPUS_BITRATE_OPTIONS_KBPS as readonly number[]).includes(value)
  );
}

export function getOpusBitrateKbps(): number {
  if (opusBitrateKbps === null) {
    const saved = loadSetting<unknown>(STORAGE_KEY, DEFAULT_OPUS_BITRATE_KBPS);
    opusBitrateKbps = isOpusBitrateKbps(saved) ? saved : DEFAULT_OPUS_BITRATE_KBPS;
  }
  return opusBitrateKbps;
}

export function setOpusBitrateKbps(value: number): number {
  opusBitrateKbps = isOpusBitrateKbps(value) ? value : DEFAULT_OPUS_BITRATE_KBPS;
  saveSetting(STORAGE_KEY, opusBitrateKbps);
  return opusBitrateKbps;
}

/** Whether this device's outgoing Opus stream uses DTX. Defaults to on. */
export function getOpusDtxEnabled(): boolean {
  if (opusDtx === null) {
    opusDtx = loadSetting<unknown>(DTX_STORAGE_KEY, DEFAULT_OPUS_DTX) !== false;
  }
  return opusDtx;
}

export function setOpusDtxEnabled(enabled: boolean): boolean {
  opusDtx = enabled === true;
  saveSetting(DTX_STORAGE_KEY, opusDtx);
  return opusDtx;
}

/**
 * Set (or add) `maxaveragebitrate` and `usedtx=1` on the Opus fmtp line of a
 * local SDP. Applied to the local offer and answer so each side caps its own
 * uplink and stops sending voice frames during silence (squelch closed, client
 * not on PTT). DTX is negotiated once, so the connection never renegotiates.
 */
export function tuneOpusSdp(
  sdp: string,
  kbps: number = getOpusBitrateKbps(),
  dtx: boolean = getOpusDtxEnabled(),
): string {
  const lines = sdp.split('\r\n');
  const rtpmapIndex = lines.findIndex((line) => /^a=rtpmap:\d+ opus\/48000\/2$/i.test(line));
  if (rtpmapIndex < 0) return sdp;
  const payload = /^a=rtpmap:(\d+) /i.exec(lines[rtpmapIndex] ?? '')?.[1];
  if (!payload) return sdp;

  const param = `maxaveragebitrate=${Math.round(kbps * 1000)};usedtx=${dtx ? 1 : 0}`;
  const fmtpIndex = lines.findIndex((line) => line.startsWith(`a=fmtp:${payload} `));
  if (fmtpIndex >= 0) {
    const cleaned = (lines[fmtpIndex] ?? '')
      .replace(/;?maxaveragebitrate=\d+/gi, '')
      .replace(/;?usedtx=\d+/gi, '')
      .replace(/;\s*$/, '');
    lines[fmtpIndex] = `${cleaned};${param}`;
  } else {
    lines.splice(rtpmapIndex + 1, 0, `a=fmtp:${payload} ${param}`);
  }
  return lines.join('\r\n');
}
