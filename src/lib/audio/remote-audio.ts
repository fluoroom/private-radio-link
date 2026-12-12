/**
 * Some Chromium builds (headless, and a few Linux/audio-service combinations)
 * deliver a remote WebRTC audio track to `getStats()` but never decode it into
 * Web Audio: `createMediaStreamSource(remote)` stays silent even though RTP is
 * flowing and the data channel works.
 *
 * Attaching the same stream to a *playing* `<audio>` element forces the media
 * pipeline to decode it, after which the Web Audio chain receives real samples.
 * The element is kept at inaudible gain, so it only acts as a decode tap and
 * never doubles the audio the Web Audio chain is already playing.
 *
 * iOS ignores programmatic volume on media elements; there the element is muted
 * instead, because it cannot be made inaudible (iOS still cannot route remote
 * streams into Web Audio, which is a documented limitation).
 */
export class RemoteAudioPrimer {
  private element: HTMLAudioElement | null = null;

  attach(stream: MediaStream): void {
    this.detach();
    if (typeof document === 'undefined') return;

    const element = document.createElement('audio');
    element.autoplay = true;
    element.setAttribute('playsinline', '');
    element.setAttribute('aria-hidden', 'true');
    element.srcObject = stream;
    element.style.display = 'none';
    element.volume = 0.0001;
    if (element.volume > 0.001) element.muted = true;

    document.body.append(element);
    void element.play().catch(() => undefined);
    this.element = element;
  }

  detach(): void {
    const element = this.element;
    if (!element) return;
    this.element = null;
    try {
      element.pause();
    } catch {
      /* ignore */
    }
    element.srcObject = null;
    element.remove();
  }
}
