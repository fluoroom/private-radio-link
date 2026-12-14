import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { icon } from '../lib/icons';
import { brand, siteFooter, topbar } from '../ui/chrome';
import { languageSwitch } from '../ui/language-switch';
import { themeSwitch } from '../ui/theme-switch';

function pathNode(title: string, detail: string, hub = false): HTMLElement {
  return el('div', { class: hub ? 'sp-node sp-node-hub' : 'sp-node' }, [
    el('strong', { text: title }),
    el('span', { text: detail }),
  ]);
}

function pathLink(text: string): HTMLElement {
  return el('div', { class: 'sp-link' }, [el('span', { text })]);
}

function signalPath(): HTMLElement {
  return el('figure', { class: 'signal-path', attrs: { 'aria-labelledby': 'signal-path-title' } }, [
    el('figcaption', { id: 'signal-path-title', text: t('Where the audio goes') }),
    pathNode(t('Phone'), t('Client page: microphone, speaker, talk button')),
    pathLink(t('WebRTC audio in both directions, browser to browser')),
    pathNode(t('Station computer'), t('Chrome or Edge with the station page open'), true),
    pathLink(t('USB sound card for audio, serial RTS/DTR for PTT')),
    pathNode(t('Radio'), t('Receiver audio out, transmitter audio in, PTT line')),
    el('p', { class: 'sp-server' }, [
      el('strong', { text: t('This server') }),
      ' ',
      t('delivers the page and relays the connection handshake. It never receives audio.'),
    ]),
  ]);
}

function needsList(items: string[]): HTMLUListElement {
  return el('ul', { class: 'needs-list' }, items.map((item) => el('li', { text: item })));
}

export function mountHome(root: HTMLElement): () => void {
  document.title = t('Private Radio Link');
  document.body.className = 'page-home';

  const node = el('div', { class: 'shell' }, [
    topbar([brand()], [languageSwitch(), themeSwitch()]),
    el('main', {}, [
      el('section', { class: 'container home-intro' }, [
        el('div', { class: 'home-copy' }, [
          el('h1', { text: t('Your radio, from your phone.') }),
          el('p', {
            class: 'lede',
            text: t(
              'The station page runs in Chrome next to the radio and keys its PTT through a USB serial interface. The client page is a talk button you open on your phone from the station’s QR code.',
            ),
          }),
          el('p', {
            text: t(
              'Phones join with a new secret link every session and take turns on the air. No accounts, no cloud, and nothing is recorded.',
            ),
          }),
          el('div', { class: 'home-actions' }, [
            el('a', { class: 'btn btn-primary btn-lg', href: '/station' }, [t('Open station'), icon('arrow')]),
            el('a', { href: '/client' }, [t('I have a client link')]),
          ]),
        ]),
        signalPath(),
      ]),
      el('section', { class: 'home-needs', attrs: { 'aria-labelledby': 'needs-title' } }, [
        el('div', { class: 'container' }, [
          el('h2', { id: 'needs-title', text: t('What each side needs') }),
          el('div', { class: 'needs-grid' }, [
            el('div', {}, [
              el('h3', { text: t('Station') }),
              needsList([
                t('Desktop Chrome or Edge. Web Serial is not available in Firefox or Safari.'),
                t('A USB serial PTT interface wired to the radio’s PTT line, keyed with RTS, DTR or both.'),
                t('A USB sound interface: receiver or discriminator audio in, transmitter audio out.'),
                t('The page opened through your public HTTPS address, so the QR code works away from home.'),
              ]),
            ]),
            el('div', {}, [
              el('h3', { text: t('Client') }),
              needsList([
                t('A current Chrome, Edge, Firefox or Safari, on a phone or a computer.'),
                t('HTTPS. Phones refuse camera and microphone access on plain HTTP.'),
                t('The link or QR code from a running station. It stops working when the session ends.'),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
    siteFooter(),
  ]);

  root.append(node);
  return () => undefined;
}
