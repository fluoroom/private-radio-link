import jsQR from 'jsqr';
import { t } from './i18n';

export interface QrScannerHandle {
  stop(): void;
}

const SCAN_INTERVAL_MS = 120;
/** Downscale frames before decoding: 640 px is plenty for a phone-screen QR. */
const MAX_FRAME_WIDTH = 640;

export function cameraErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return t('Camera permission was denied. Allow it in the browser, or paste the link below.');
      case 'NotFoundError':
      case 'OverconstrainedError':
        return t('No camera found. Paste the link below instead.');
      case 'NotReadableError':
        return t('The camera is busy in another app. Close it, or paste the link below.');
      default:
        return t('Camera error: {detail}', { detail: error.message || error.name });
    }
  }
  return error instanceof Error ? error.message : t('Could not start the camera.');
}

/**
 * Camera QR reader for the client entry page. jsQR is used instead of the
 * Barcode Detection API because the latter is unavailable on Linux/Windows
 * Chrome, and the station link must be scannable from any phone.
 */
export async function startQrScanner(
  video: HTMLVideoElement,
  onResult: (text: string) => void,
): Promise<QrScannerHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(t('Camera access needs HTTPS (or localhost). Paste the link below.'));
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
  });

  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error(t('Could not prepare the camera frame buffer.'));
  }

  video.muted = true;
  video.setAttribute('playsinline', '');
  video.srcObject = stream;

  let stopped = false;
  let timer: number | null = null;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    stream.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
  };

  const tick = (): void => {
    if (stopped) return;
    if (video.readyState >= 2 && video.videoWidth > 0) {
      const scale = Math.min(1, MAX_FRAME_WIDTH / video.videoWidth);
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.width = width;
      canvas.height = height;
      context.drawImage(video, 0, 0, width, height);
      const frame = context.getImageData(0, 0, width, height);
      const result = jsQR(frame.data, width, height, { inversionAttempts: 'dontInvert' });
      if (result?.data) {
        stop();
        onResult(result.data);
        return;
      }
    }
    timer = window.setTimeout(tick, SCAN_INTERVAL_MS);
  };

  try {
    await video.play();
  } catch {
    /* muted camera playback is normally allowed; the frames still arrive */
  }
  tick();

  return { stop };
}
