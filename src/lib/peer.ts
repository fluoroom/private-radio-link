import { t } from './i18n';
import { getOpusBitrateKbps, getOpusDtxEnabled, tuneOpusSdp } from './audio/bitrate';

const FALLBACK_ICE: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

let icePromise: Promise<RTCIceServer[]> | null = null;

export function loadIceServers(): Promise<RTCIceServer[]> {
  if (!icePromise) {
    icePromise = (async () => {
      try {
        const response = await fetch('/api/rtc', { cache: 'no-store' });
        if (!response.ok) return FALLBACK_ICE;
        const payload = (await response.json()) as { iceServers?: unknown };
        if (!Array.isArray(payload.iceServers)) return FALLBACK_ICE;
        const servers = (payload.iceServers as unknown[]).filter(
          (server): server is RTCIceServer => {
            if (!server || typeof server !== 'object') return false;
            const urls = (server as { urls?: unknown }).urls;
            return (
              typeof urls === 'string' ||
              (Array.isArray(urls) && urls.every((item) => typeof item === 'string'))
            );
          },
        );
        return servers.length ? servers : FALLBACK_ICE;
      } catch {
        return FALLBACK_ICE;
      }
    })();
  }
  return icePromise;
}

export type PeerSignal =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit | null };

export interface PeerCallbacks {
  onSignal: (signal: PeerSignal) => void;
  onRemoteStream: (stream: MediaStream) => void;
  onDataChannel: (channel: RTCDataChannel) => void;
  onState: (state: RTCPeerConnectionState) => void;
}

/**
 * One WebRTC session. The audio media path is always browser-to-browser; this
 * process only carries the SDP/ICE messages over the signaling socket.
 */
export class PeerLink {
  readonly pc: RTCPeerConnection;
  private callbacks: PeerCallbacks;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private closed = false;
  private controlChannel: RTCDataChannel | null = null;

  constructor(iceServers: RTCIceServer[], callbacks: PeerCallbacks) {
    this.callbacks = callbacks;
    this.pc = new RTCPeerConnection({
      iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    this.pc.addEventListener('icecandidate', (event) => {
      if (this.closed) return;
      this.callbacks.onSignal({
        kind: 'candidate',
        candidate: event.candidate ? event.candidate.toJSON() : null,
      });
    });

    this.pc.addEventListener('track', (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      this.callbacks.onRemoteStream(stream);
    });

    this.pc.addEventListener('datachannel', (event) => {
      this.attachDataChannel(event.channel);
      this.callbacks.onDataChannel(event.channel);
    });

    this.pc.addEventListener('connectionstatechange', () => {
      this.callbacks.onState(this.pc.connectionState);
    });
  }

  get connectionState(): RTCPeerConnectionState {
    return this.pc.connectionState;
  }

  /** Station side: publish the radio audio track and open the control channel. */
  async startAsHost(track: MediaStreamTrack): Promise<void> {
    const channel = this.pc.createDataChannel('control', { ordered: true });
    this.attachDataChannel(channel);
    this.callbacks.onDataChannel(channel);

    this.pc.addTrack(track, new MediaStream([track]));

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription({
      type: offer.type,
      sdp: tuneOpusSdp(offer.sdp ?? '', getOpusBitrateKbps(), getOpusDtxEnabled()),
    });
    if (!this.pc.localDescription?.sdp) throw new Error(t('Could not create the WebRTC offer.'));
    this.callbacks.onSignal({ kind: 'offer', sdp: this.pc.localDescription.sdp });
  }

  /** Client side: consume the offer and attach the processed mic track. */
  async acceptOffer(sdp: string, micTrack: MediaStreamTrack): Promise<void> {
    await this.pc.setRemoteDescription({ type: 'offer', sdp });

    const transceiver =
      this.pc.getTransceivers().find((item) => item.receiver.track.kind === 'audio') ??
      this.pc.getTransceivers()[0];

    if (transceiver) {
      transceiver.direction = 'sendrecv';
      await transceiver.sender.replaceTrack(micTrack);
      transceiver.sender.setStreams(new MediaStream([micTrack]));
    } else {
      // Host always offers an audio m-line, but keep a safe fallback.
      this.pc.addTrack(micTrack, new MediaStream([micTrack]));
    }

    await this.flushCandidates();

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription({
      type: answer.type,
      sdp: tuneOpusSdp(answer.sdp ?? '', getOpusBitrateKbps(), getOpusDtxEnabled()),
    });
    if (!this.pc.localDescription?.sdp) throw new Error(t('Could not create the WebRTC answer.'));
    this.callbacks.onSignal({ kind: 'answer', sdp: this.pc.localDescription.sdp });
  }

  async acceptAnswer(sdp: string): Promise<void> {
    if (this.pc.signalingState !== 'have-local-offer') return;
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    await this.flushCandidates();
  }

  async addRemoteCandidate(candidate: RTCIceCandidateInit | null): Promise<void> {
    if (!candidate || this.closed) return;
    if (!this.pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // Stale candidates after a reconnect are harmless.
    }
  }

  sendData(data: unknown): boolean {
    const channel = this.dataChannel;
    if (!channel || channel.readyState !== 'open') return false;
    try {
      channel.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  get dataChannel(): RTCDataChannel | null {
    return this.controlChannel;
  }

  attachDataChannel(channel: RTCDataChannel): void {
    this.controlChannel = channel;
  }

  /** Average inbound jitter-buffer delay for the audio stream, in ms. */
  async inboundJitterMs(): Promise<number | null> {
    try {
      const stats = await this.pc.getStats();
      let delay = 0;
      let count = 0;
      stats.forEach((report) => {
        const record = report as unknown as Record<string, unknown>;
        if (record.type !== 'inbound-rtp' || record.kind !== 'audio') return;
        if (typeof record.jitterBufferDelay === 'number') delay += record.jitterBufferDelay;
        if (typeof record.jitterBufferEmittedCount === 'number') {
          count += record.jitterBufferEmittedCount;
        }
      });
      return count > 0 ? (delay / count) * 1000 : null;
    } catch {
      return null;
    }
  }

  async connectionPath(): Promise<'direct' | 'relay' | 'unknown'> {
    if (this.pc.connectionState !== 'connected') return 'unknown';
    try {
      const stats = await this.pc.getStats();
      let pairId: string | undefined;

      stats.forEach((report) => {
        const record = report as unknown as Record<string, unknown>;
        if (record.type === 'transport' && typeof record.selectedCandidatePairId === 'string') {
          pairId = record.selectedCandidatePairId;
        }
      });

      let pair: Record<string, unknown> | undefined = pairId
        ? (stats.get(pairId) as unknown as Record<string, unknown> | undefined)
        : undefined;

      if (!pair) {
        stats.forEach((report) => {
          const record = report as unknown as Record<string, unknown>;
          if (
            record.type === 'candidate-pair' &&
            record.state === 'succeeded' &&
            (record.selected === true || record.nominated === true)
          ) {
            pair = record;
          }
        });
      }

      if (!pair) return 'unknown';
      const local = typeof pair.localCandidateId === 'string'
        ? (stats.get(pair.localCandidateId) as unknown as Record<string, unknown> | undefined)
        : undefined;
      const remote = typeof pair.remoteCandidateId === 'string'
        ? (stats.get(pair.remoteCandidateId) as unknown as Record<string, unknown> | undefined)
        : undefined;
      if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'relay';
      return 'direct';
    } catch {
      return 'unknown';
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controlChannel?.close();
    this.controlChannel = null;
    try {
      this.pc.close();
    } catch {
      /* ignore */
    }
  }

  private async flushCandidates(): Promise<void> {
    const queued = this.pendingCandidates.splice(0);
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        /* ignore stale candidate */
      }
    }
  }
}
