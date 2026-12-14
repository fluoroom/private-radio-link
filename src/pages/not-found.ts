import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { brand, siteFooter, topbar } from '../ui/chrome';
import { languageSwitch } from '../ui/language-switch';
import { themeSwitch } from '../ui/theme-switch';

export function mountNotFound(root: HTMLElement): () => void {
  document.title = t('Not found — Private Radio Link');
  document.body.className = 'page-simple';
  root.append(
    el('div', { class: 'shell' }, [
      topbar([brand()], [languageSwitch(), themeSwitch()]),
      el('main', { class: 'container simple-main' }, [
        el('h1', { text: t('Nothing at this address') }),
        el('p', {
          text: t(
            'Client links look like /c/ followed by a long code, and they stop working when the station ends its session. Check the address, or ask the station for a fresh QR code.',
          ),
        }),
        el('a', { class: 'btn btn-primary', href: '/' }, [t('Back to the start page')]),
      ]),
      siteFooter(),
    ]),
  );
  return () => undefined;
}
