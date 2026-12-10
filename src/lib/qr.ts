import QRCode from 'qrcode';

export async function renderQr(canvas: HTMLCanvasElement, text: string): Promise<void> {
  await QRCode.toCanvas(canvas, text, {
    width: 640,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#07110d',
      light: '#eafff4',
    },
  });
  canvas.setAttribute('aria-label', `QR code for the client link ${text}`);
}
