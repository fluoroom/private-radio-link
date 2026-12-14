import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { icon } from '../lib/icons';

export type StatusTone = 'neutral' | 'live' | 'warn' | 'error';

export function brand(compact = false): HTMLAnchorElement {
  return el('a', { class: compact ? 'brand brand-compact' : 'brand', href: '/' }, [
    icon('tower'),
    el('span', { class: 'brand-name', text: 'Private Radio Link' }),
  ]);
}

export function topbar(left: Node[], right: Node[], className = ''): HTMLElement {
  return el('header', { class: className ? `topbar ${className}` : 'topbar' }, [
    el('div', { class: 'container topbar-inner' }, [
      el('div', { class: 'topbar-start' }, left),
      el('div', { class: 'topbar-end' }, right),
    ]),
  ]);
}

export function siteFooter(): HTMLElement {
  return el('footer', { class: 'site-footer' }, [
    el('div', { class: 'container' }, [
      el('span', {
        text: t('Private Radio Link, self-hosted. Audio is peer-to-peer and never passes through this server.'),
      }),
      el('a', { href: 'https://github.com/fluoroom/private-radio-link', target: '_blank', rel: 'noreferrer' }, [
        t('Source on GitHub'),
      ]),
    ]),
  ]);
}

export function badge(text: string, tone: StatusTone = 'neutral', id?: string): HTMLSpanElement {
  return el('span', { id, class: `badge badge-${tone}` }, [
    el('span', { class: 'badge-dot', attrs: { 'aria-hidden': 'true' } }),
    el('span', { class: 'badge-text', text }),
  ]);
}

export function setBadge(target: HTMLElement, text: string, tone: StatusTone): void {
  target.className = `badge badge-${tone}`;
  const textNode = target.querySelector('.badge-text');
  if (textNode) textNode.textContent = text;
}

/** Meter fills scale horizontally so level updates never trigger layout. */
export function setMeter(fill: HTMLElement, percent: number): void {
  const fraction = Math.min(100, Math.max(0, percent)) / 100;
  fill.style.transform = `scaleX(${fraction.toFixed(3)})`;
}
