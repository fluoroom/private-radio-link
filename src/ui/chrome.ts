import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { icon } from '../lib/icons';

export function brand(compact = false): HTMLAnchorElement {
  return el('a', { class: compact ? 'brand brand-compact' : 'brand', href: '/' }, [
    el('span', { class: 'brand-mark' }, [icon('radio')]),
    el('span', { class: 'brand-word' }, [
      el('strong', { text: 'Private Radio Link' }),
      compact ? null : el('span', { text: t('station · client') }),
    ]),
  ]);
}

export function badge(text: string, tone: 'neutral' | 'live' | 'warn' | 'error' = 'neutral'): HTMLSpanElement {
  return el('span', { class: `badge badge-${tone}` }, [
    el('span', { class: 'badge-dot' }),
    el('span', { class: 'badge-text', text }),
  ]);
}

export function setBadge(target: HTMLElement, text: string, tone: 'neutral' | 'live' | 'warn' | 'error'): void {
  target.className = `badge badge-${tone}`;
  const textNode = target.querySelector('.badge-text');
  if (textNode) textNode.textContent = text;
}

export function footerNote(text: string): HTMLElement {
  return el('footer', { class: 'site-footer' }, [text]);
}
