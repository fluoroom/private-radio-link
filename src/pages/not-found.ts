import { el } from '../lib/dom';
import { brand } from '../ui/chrome';

export function mountNotFound(root: HTMLElement): () => void {
  document.title = 'Not found — Private Radio Link';
  document.body.className = 'page-home';
  root.append(
    el('div', { class: 'site-shell simple-shell' }, [
      el('header', { class: 'topbar' }, [brand()]),
      el('main', { class: 'simple-main' }, [
        el('p', { class: 'eyebrow', text: '404' }),
        el('h1', { text: 'That link is not a thing.' }),
        el('p', { class: 'lede', text: 'Check the address, or head back and choose a mode.' }),
        el('a', { class: 'btn btn-primary', href: '/' }, ['Back to start']),
      ]),
    ]),
  );
  return () => undefined;
}
