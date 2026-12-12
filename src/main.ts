import './styles.css';
import { initI18n } from './lib/i18n';
import { initTheme } from './lib/theme';
import { parseRoute } from './lib/router';
import { toast } from './lib/toast';
import { mountHome } from './pages/home';
import { mountNotFound } from './pages/not-found';
import { mountStation } from './pages/station';
import { mountClient } from './pages/client';

function boot(): void {
  initI18n();
  initTheme();
  const root = document.getElementById('app');
  if (!root) throw new Error('Missing #app root.');

  const route = parseRoute();
  let cleanup: () => void = () => undefined;

  root.replaceChildren();

  switch (route.name) {
    case 'home':
      cleanup = mountHome(root);
      break;
    case 'station':
      cleanup = mountStation(root);
      break;
    case 'client':
      cleanup = mountClient(root, route.room);
      break;
    default:
      cleanup = mountNotFound(root);
  }

  window.addEventListener('pagehide', () => cleanup(), { once: true });
  window.addEventListener('beforeunload', () => cleanup(), { once: true });
}

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message) toast(message, 'error');
});

boot();
