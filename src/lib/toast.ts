import { el } from './dom';

let host: HTMLDivElement | null = null;

function ensureHost(): HTMLDivElement {
  if (!host) {
    host = el('div', { class: 'toast-host', attrs: { role: 'status', 'aria-live': 'polite' } });
    document.body.append(host);
  }
  return host;
}

export type ToastTone = 'info' | 'success' | 'error';

export function toast(message: string, tone: ToastTone = 'info', timeout = 4200): void {
  const root = ensureHost();
  const node = el('div', { class: `toast toast-${tone}` }, [message]);
  root.append(node);

  requestAnimationFrame(() => node.classList.add('is-visible'));

  const remove = () => {
    node.classList.remove('is-visible');
    window.setTimeout(() => node.remove(), 220);
  };

  const timer = window.setTimeout(remove, timeout);
  node.addEventListener('click', () => {
    window.clearTimeout(timer);
    remove();
  });
}
