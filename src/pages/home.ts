import { el } from '../lib/dom';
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
      el('div', { class: 'mode-meta' }, options.meta.map((item) => el('span', { class: 'chip', text: item }))),
      el('span', { class: 'mode-cta' }, [options.cta, icon('arrow')]),
    ],
  );
}

export function mountHome(root: HTMLElement): () => void {
  document.title = 'Private Radio Link';
  document.body.className = 'page-home';

  const node = el('div', { class: 'site-shell home-shell' }, [
    el('header', { class: 'topbar' }, [
      brand(),
      el('div', { class: 'topbar-right' }, [
        themeSwitch(),
        el('span', { class: 'secure-pill' }, [el('span', { class: 'dot dot-green' }), 'peer-to-peer audio']),
      ]),
    ]),
    el('main', { class: 'home-main' }, [
      el('section', { class: 'hero' }, [
        el('div', { class: 'hero-copy' }, [
          el('p', { class: 'eyebrow' }, ['YOUR RADIO, NO MIDDLEMAN']),
          el('h1', {}, ['Your radio,', el('br'), el('span', { class: 'accent', text: 'in your pocket.' })]),
          el('p', { class: 'lede' }, [
            'A private push-to-talk bridge between the radio on your desk and the phone in your hand. ',
            'Audio travels directly between the two browsers — never through this server.',
          ]),
          el('div', { class: 'hero-points' }, [
            el('div', { class: 'hero-point' }, [icon('wave'), el('div', {}, [
              el('strong', { text: 'Unsquelched-friendly' }),
              el('span', { text: 'Adaptive noise detector for direct-discriminator audio.' }),
            ])]),
            el('div', { class: 'hero-point' }, [icon('signal'), el('div', {}, [
              el('strong', { text: 'One-time links' }),
              el('span', { text: 'A fresh 128-bit room secret every time the station starts.' }),
            ])]),
            el('div', { class: 'hero-point' }, [icon('headphones'), el('div', {}, [
              el('strong', { text: 'No accounts, no cloud' }),
              el('span', { text: 'Static files and signaling only. No audio is recorded or proxied.' }),
            ])]),
          ]),
          el('div', { class: 'hero-actions' }, [
            el('a', { class: 'btn btn-primary btn-lg', href: '/station' }, ['Open station', icon('arrow')]),
            el('a', { class: 'btn btn-ghost btn-lg', href: '/client' }, ['Open client', icon('phone')]),
          ]),
        ]),
        el('div', { class: 'mode-grid' }, [
          modeCard({
            href: '/station',
            eyebrow: 'DESKTOP CHROME',
            title: 'Station',
            description: 'Your radio, USB sound card and serial PTT interface. Share a QR and stay on the air.',
            iconName: 'radio',
            meta: ['Web Serial DTR/RTS', 'Noise squelch', 'QR link'],
            accent: 'teal',
            cta: 'Set up the station',
          }),
          modeCard({
            href: '/client',
            eyebrow: 'PHONE OR DESKTOP',
            title: 'Client',
            description: 'A clean push-to-talk screen with volume, mic gain and filters. Scan and talk.',
            iconName: 'phone',
            meta: ['Big PTT', 'Voice / CW filters', 'No install'],
            accent: 'amber',
            cta: 'Connect to a station',
          }),
        ]),
      ]),
    ]),
    el('section', { class: 'how-strip' }, [
      el('div', { class: 'how-step' }, [el('span', { class: 'step-num', text: '01' }), el('div', {}, [
        el('strong', { text: 'Station starts' }),
        el('p', { text: 'Choose the radio in/out devices, tune the noise squelch, connect serial PTT.' }),
      ])]),
      el('div', { class: 'how-step' }, [el('span', { class: 'step-num', text: '02' }), el('div', {}, [
        el('strong', { text: 'Share the QR' }),
        el('p', { text: 'The link contains a fresh secret room. Scan it from anywhere with HTTPS.' }),
      ])]),
      el('div', { class: 'how-step' }, [el('span', { class: 'step-num', text: '03' }), el('div', {}, [
        el('strong', { text: 'Hold to talk' }),
        el('p', { text: 'Opus audio goes browser-to-browser; the station keys your radio over serial.' }),
      ])]),
    ]),
    el('footer', { class: 'site-footer' }, [
      el('span', { text: 'Private Radio Link' }),
      el('span', { class: 'footer-sep', text: '·' }),
      el('span', { text: 'No audio is proxied by this server.' }),
      el('span', { class: 'footer-sep', text: '·' }),
      el('a', { href: 'https://github.com/fluoroom/private-radio-link', target: '_blank', rel: 'noreferrer' }, ['GitHub']),
    ]),
  ]);

  root.append(node);
  return () => undefined;
}
