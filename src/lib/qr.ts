import QRCode from 'qrcode';
import { t } from './i18n';

export async function renderQr(canvas: HTMLCanvasElement, text: string): Promise<void> {
  await QRCode.toCanvas(canvas, text, {
    width: 640,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#0f172a',
      light: '#ffffff',
    },
  });
  // The library writes a fixed 640 px inline size; let the layout scale it.
  canvas.style.width = '';
  canvas.style.height = '';
  canvas.setAttribute('aria-label', t('QR code for the client link {url}', { url: text }));
}
