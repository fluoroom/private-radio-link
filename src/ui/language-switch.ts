import { el } from '../lib/dom';
import { getLocale, setLocale, t, type Locale } from '../lib/i18n';

const OPTIONS: Array<{ value: Locale; label: string; short: string }> = [
  { value: 'en', label: 'English', short: 'EN' },
  { value: 'es', label: 'Español', short: 'ES' },
];

/**
 * Compact two-state language selector. Picking a language stores it and
 * reloads the page so every translated string is rebuilt in that locale.
 */
export function languageSwitch(): HTMLElement {
  const group = el('div', {
    class: 'language-switch segmented',
    attrs: { role: 'group', 'aria-label': t('Language') },
  });
  const buttons = new Map<Locale, HTMLButtonElement>();

  for (const option of OPTIONS) {
    const button = el('button', {
      class: 'language-option',
      type: 'button',
      attrs: {
        title: option.label,
        'aria-label': option.label,
        'aria-pressed': 'false',
        lang: option.value,
        'data-lang-preference': option.value,
      },
    }, [option.short]);
    button.addEventListener('click', () => setLocale(option.value));
    group.append(button);
    buttons.set(option.value, button);
  }

  const sync = () => {
    const current = getLocale();
    for (const [value, button] of buttons) {
      const active = value === current;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  };

  sync();
  return group;
}
