import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { icon } from '../lib/icons';
import { brand } from '../ui/chrome';
import { themeSwitch } from '../ui/theme-switch';

function modeCard(options: {
  href: string;
  eyebrow: string;
  title: string;
  description: string;
  iconName: 'radio' | 'phone';
  meta: string[];
  accent: 'teal' | 'amber';
  cta: string;
}): HTMLAnchorElement {
  return el(
    'a',
    { class: `mode-card mode-card-${options.accent}`, href: options.href },
    [
      el('div', { class: 'mode-card-top' }, [
        el('span', { class: 'mode-icon' }, [icon(options.iconName)]),
        el('span', { class: 'mode-eyebrow', text: options.eyebrow }),
      ]),
      el('h2', { text: options.title }),
      el('p', { class: 'mode-desc', text: options.description }),
      el(
        'div',
        { class: 'mode-meta' },
        options.meta.map((item) => el('span', { class: 'chip', text: item })),
      ),
      el('span', { class: 'mode-cta' }, [options.cta, icon('arrow')]),
    ],
  );
}

export function mountHome(root: HTMLElement): () => void {
  document.title = t('Private Radio Link');
  document.body.className = 'page-home';

  const node = el('div', { class: 'site-shell home-shell' }, [
    el('header', { class: 'topbar' }, [
      brand(),
      el('div', { class: 'topbar-right' }, [
        themeSwitch(),
        el('span', { class: 'secure-pill' }, [
          el('span', { class: 'dot dot-green' }),
          t('peer-to-peer audio'),
        ]),
      ]),
    ]),
    el('main', { class: 'home-main' }, [
      el('section', { class: 'hero' }, [
        el('div', { class: 'hero-copy' }, [
          el('p', { class: 'eyebrow' }, [t('YOUR RADIO, NO MIDDLEMAN')]),
          el('h1', {}, [
            t('Your radio,'),
            el('br'),
            el('span', { class: 'accent', text: t('in your pocket.') }),
          ]),
          el('p', { class: 'lede' }, [
            t(
              'A private push-to-talk bridge between the radio on your desk and the phone in your hand. Audio travels directly between the two browsers — never through this server.',
            ),
          ]),
          el('div', { class: 'hero-points' }, [
            el('div', { class: 'hero-point' }, [
              icon('wave'),
              el('div', {}, [
                el('strong', { text: t('Unsquelched-friendly') }),
                el('span', { text: t('Adaptive noise detector for direct-discriminator audio.') }),
              ]),
            ]),
            el('div', { class: 'hero-point' }, [
              icon('signal'),
              el('div', {}, [
                el('strong', { text: t('One-time links') }),
                el('span', { text: t('A fresh 128-bit room secret every time the station starts.') }),
              ]),
            ]),
            el('div', { class: 'hero-point' }, [
              icon('headphones'),
              el('div', {}, [
                el('strong', { text: t('No accounts, no cloud') }),
                el('span', { text: t('Static files and signaling only. No audio is recorded or proxied.') }),
              ]),
            ]),
          ]),
          el('div', { class: 'hero-actions' }, [
            el('a', { class: 'btn btn-primary btn-lg', href: '/station' }, [
              t('Open station'),
              icon('arrow'),
            ]),
            el('a', { class: 'btn btn-ghost btn-lg', href: '/client' }, [
              t('Open client'),
              icon('phone'),
            ]),
          ]),
        ]),
        el('div', { class: 'mode-grid' }, [
          modeCard({
            href: '/station',
            eyebrow: t('DESKTOP CHROME'),
            title: t('Station'),
            description: t(
              'Your radio, USB sound card and serial PTT interface. Share a QR and stay on the air.',
            ),
            iconName: 'radio',
            meta: [t('Web Serial DTR/RTS'), t('Noise squelch'), t('QR link')],
            accent: 'teal',
            cta: t('Set up the station'),
          }),
          modeCard({
            href: '/client',
            eyebrow: t('PHONE OR DESKTOP'),
            title: t('Client'),
            description: t(
              'A clean push-to-talk screen with volume and mic gain. Scan the QR and talk.',
            ),
            iconName: 'phone',
            meta: [t('Big PTT'), t('Volume + mic gain'), t('No install')],
            accent: 'amber',
            cta: t('Connect to a station'),
          }),
        ]),
      ]),
    ]),
    el('section', { class: 'how-strip' }, [
      el('div', { class: 'how-step' }, [
        el('span', { class: 'step-num', text: '01' }),
        el('div', {}, [
          el('strong', { text: t('Station starts') }),
          el('p', {
            text: t(
              'Choose the radio in/out devices, tune the noise squelch, connect serial PTT.',
            ),
          }),
        ]),
      ]),
      el('div', { class: 'how-step' }, [
        el('span', { class: 'step-num', text: '02' }),
        el('div', {}, [
          el('strong', { text: t('Share the QR') }),
          el('p', {
            text: t(
              'The link contains a fresh secret room. Scan it from anywhere with HTTPS.',
            ),
          }),
        ]),
      ]),
      el('div', { class: 'how-step' }, [
        el('span', { class: 'step-num', text: '03' }),
        el('div', {}, [
          el('strong', { text: t('Hold to talk') }),
          el('p', {
            text: t(
              'Opus audio goes browser-to-browser; the station keys your radio over serial.',
            ),
          }),
        ]),
      ]),
    ]),
    el('footer', { class: 'site-footer' }, [
      el('span', { text: 'Private Radio Link' }),
      el('span', { class: 'footer-sep', text: '·' }),
      el('span', { text: t('No audio is proxied by this server.') }),
      el('span', { class: 'footer-sep', text: '·' }),
      el('a', {
        href: 'https://github.com/fluoroom/private-radio-link',
        target: '_blank',
        rel: 'noreferrer',
      }, ['GitHub']),
    ]),
  ]);

  root.append(node);
  return () => undefined;
}
