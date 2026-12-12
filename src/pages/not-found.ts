import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { brand } from '../ui/chrome';

export function mountNotFound(root: HTMLElement): () => void {
  document.title = t('Not found — Private Radio Link');
  document.body.className = 'page-home';
  root.append(
    el('div', { class: 'site-shell simple-shell' }, [
      el('header', { class: 'topbar' }, [brand()]),
      el('main', { class: 'simple-main' }, [
        el('p', { class: 'eyebrow', text: '404' }),
        el('h1', { text: t('That link is not a thing.') }),
        el('p', { class: 'lede', text: t('Check the address, or head back and choose a mode.') }),
        el('a', { class: 'btn btn-primary', href: '/' }, [t('Back to start')]),
      ]),
    ]),
  );
  return () => undefined;
}
