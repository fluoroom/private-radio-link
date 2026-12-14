import { el } from '../lib/dom';
import { t } from '../lib/i18n';
import { icon, type IconName } from '../lib/icons';
import {
  getThemePreference,
  setThemePreference,
  type ThemePreference,
} from '../lib/theme';

const OPTIONS: Array<{ value: ThemePreference; label: () => string; icon: IconName }> = [
  { value: 'system', label: () => t('Follow device theme'), icon: 'auto' },
  { value: 'dark', label: () => t('Dark theme'), icon: 'moon' },
  { value: 'light', label: () => t('Light theme'), icon: 'sun' },
];

/**
 * Compact three-state theme selector. Every instance on the page stays in sync
 * through the prl-themechange event, including changes from the OS or another tab.
 */
export function themeSwitch(): HTMLElement {
  const group = el('div', {
    class: 'theme-switch segmented',
    attrs: { role: 'group', 'aria-label': t('Color theme') },
  });
  const buttons = new Map<ThemePreference, HTMLButtonElement>();

  for (const option of OPTIONS) {
    const label = option.label();
    const button = el('button', {
      class: 'theme-option',
      type: 'button',
      attrs: {
        title: label,
        'aria-label': label,
        'aria-pressed': 'false',
        'data-theme-preference': option.value,
      },
    }, [icon(option.icon)]);
    button.addEventListener('click', () => setThemePreference(option.value));
    group.append(button);
    buttons.set(option.value, button);
  }

  const sync = () => {
    const current = getThemePreference();
    for (const [value, button] of buttons) {
      const active = value === current;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  };

  sync();
  window.addEventListener('prl-themechange', sync);
  return group;
}
