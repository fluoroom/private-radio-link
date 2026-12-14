import { expect, test, type Page } from '@playwright/test';

interface SignalLogEntry {
  opened?: boolean;
  closed?: boolean;
  signals?: {
    requestToSend?: boolean;
    dataTerminalReady?: boolean;
  };
}

type SerialWindow = Window & {
  __serialLog: SignalLogEntry[];
  __serialPort?: unknown;
};

/**
 * Injects a fake Web Serial port so the station can be exercised end-to-end.
 * The fake records every setSignals call for assertions.
 */
async function installFakeSerial(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const target = window as unknown as SerialWindow;
    target.__serialLog = [];
    const log = target.__serialLog;

    class FakePort {
      async open(): Promise<void> {
        log.push({ opened: true });
      }

      async close(): Promise<void> {
        log.push({ closed: true });
      }

      async setSignals(signals: {
        requestToSend?: boolean;
        dataTerminalReady?: boolean;
      }): Promise<void> {
        log.push({ signals: { ...signals } });
      }

      getInfo(): { usbVendorId: number; usbProductId: number } {
        return { usbVendorId: 0x1a86, usbProductId: 0x7523 };
      }
    }

    const port = new FakePort();
    target.__serialPort = port;
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: {
        getPorts: async () => [port],
        requestPort: async () => port,
      },
    });
  });
}

function collectErrors(page: Page, label: string): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`${label} pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${label} console: ${message.text()}`);
  });
  return errors;
}

test('Spanish browsers get the Spanish interface and lang attribute', async ({ browser }) => {
  const context = await browser.newContext({
    locale: 'es-AR',
    viewport: { width: 390, height: 844 },
    permissions: ['camera', 'microphone'],
  });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.getByRole('heading', { name: /Tu radio/ })).toBeVisible();
  await expect(page.getByText('Sin cuentas, sin nube')).toBeVisible();
  await expect(page.getByText('Abrir estación')).toBeVisible();

  await page.goto('/station');
  await expect(page.getByRole('heading', { name: 'Sesión' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Audio de radio' })).toBeVisible();
  await expect(page.locator('#filter-summary')).toContainText('3,5 kHz');
  await page.screenshot({ path: 'test-results/station-spanish.png', fullPage: true });

  await page.goto('/client');
  await expect(page.getByRole('heading', { name: 'Escanea el QR de la estación' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Usar cámara' })).toBeVisible();
  await page.screenshot({ path: 'test-results/client-spanish.png', fullPage: true });

  await page.goto('/?lang=en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: /Your radio/ })).toBeVisible();

  await page.setViewportSize({ width: 360, height: 640 });
  for (const path of ['/', '/station', '/client']) {
    await page.goto(path + '?lang=es');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, `${path} overflows in Spanish at 360px`).toBeLessThanOrEqual(1);
  }
  await context.close();
});

test('language selector sits left of the theme selector and persists the choice', async ({ page }) => {
  await page.goto('/');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'en');

  const order = await page.locator('.topbar-end > *').evaluateAll((nodes) =>
    nodes.map((node) =>
      node.classList.contains('language-switch')
        ? 'language'
        : node.classList.contains('theme-switch')
          ? 'theme'
          : 'other',
    ),
  );
  expect(order).toEqual(['language', 'theme']);
  await expect(page.getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: 'Español' }).click();
  await expect(html).toHaveAttribute('lang', 'es');
  await expect(page.getByRole('heading', { name: /Tu radio/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Español' })).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  await expect(html).toHaveAttribute('lang', 'es');
  await expect(page.getByRole('heading', { name: /Tu radio/ })).toBeVisible();

  await page.goto('/?lang=en');
  await expect(html).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: /Your radio/ })).toBeVisible();
  await page.getByRole('button', { name: 'Español' }).click();
  await expect(html).toHaveAttribute('lang', 'es');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: /Tu radio/ })).toBeVisible();

  await page.getByRole('button', { name: 'English' }).click();
  await expect(html).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: /Your radio/ })).toBeVisible();
});

test('no horizontal scroll at phone, tablet and desktop widths', async ({ page }) => {
  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    for (const path of ['/', '/station', '/client']) {
      await page.goto(path);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, `${path} overflows at ${viewport.width}px`).toBeLessThanOrEqual(1);
    }
  }
});

test('station fits 1920x1080 without page or panel scrolling', async ({ browser }) => {
  for (const locale of ['en-US', 'es-AR']) {
    const context = await browser.newContext({
      locale,
      viewport: { width: 1920, height: 1080 },
      permissions: ['microphone'],
    });
    const page = await context.newPage();
    await installFakeSerial(page);
    const errors = collectErrors(page, `station-1920-${locale}`);

    for (const path of ['/', '/client']) {
      await page.goto(path);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollHeight - window.innerHeight,
      );
      expect(overflow, `${path} scrolls at 1920x1080 (${locale})`).toBeLessThanOrEqual(1);
    }

    await page.goto('/station');
    await page.locator('#station-name').fill('Test Station');
    await page.locator('#btn-start').click();
    await expect(page.locator('#session-live')).toBeVisible({ timeout: 20_000 });
    await page.locator('#btn-serial').click();
    await expect(page.locator('#serial-badge')).toHaveClass(/badge-live/, { timeout: 10_000 });

    const layout = await page.evaluate(() => ({
      pageOverflow: document.documentElement.scrollHeight - window.innerHeight,
      panels: [...document.querySelectorAll<HTMLElement>('.panel')]
        .filter((panel) => panel.scrollHeight > panel.clientHeight + 1)
        .map((panel) => panel.className),
    }));
    expect(layout.pageOverflow, `station page scrolls at 1920x1080 (${locale})`).toBeLessThanOrEqual(1);
    expect(layout.panels, `station panels overflow at 1920x1080 (${locale})`).toEqual([]);
    await page.screenshot({ path: `test-results/station-1920-${locale}.png`, fullPage: false });
    expect(errors).toEqual([]);
    await context.close();
  }
});

test('cancelling the serial picker is silent and a busy port is reported once', async ({ page }) => {
  await page.addInitScript(() => {
    const target = window as unknown as { __serialMode: 'cancel' | 'busy' };
    target.__serialMode = 'cancel';
    const port = {
      open: async () => {
        throw new DOMException('Failed to open serial port.', 'NetworkError');
      },
      close: async () => undefined,
      setSignals: async () => undefined,
      getInfo: () => ({}),
    };
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: {
        getPorts: async () => [],
        requestPort: async () => {
          if (target.__serialMode === 'cancel') {
            throw new DOMException('No port selected by the user.', 'NotFoundError');
          }
          return port;
        },
      },
    });
  });
  await page.goto('/station');

  await page.locator('#btn-serial').click();
  await expect(page.locator('#btn-serial')).toBeEnabled();
  await page.waitForTimeout(300);
  await expect(page.locator('.toast')).toHaveCount(0);
  await expect(page.locator('#serial-badge')).toContainText('Off');

  await page.evaluate(() => {
    (window as unknown as { __serialMode: string }).__serialMode = 'busy';
  });
  await page.locator('#btn-serial').click();
  await expect(page.locator('#serial-badge')).toContainText('Error');
  await expect(page.locator('#serial-info')).toContainText('busy or was unplugged');
  await page.waitForTimeout(300);
  await expect(page.locator('.toast')).toHaveCount(1);
  await expect(page.locator('.toast')).toContainText('busy or was unplugged');
});

test('RX closed/open look-ahead and PTT pre-roll are independent and persist', async ({ page }) => {
  await page.goto('/station');
  await expect(page.locator('#ptt-preroll')).toHaveValue('120');
  await page.locator('#btn-timing').click();
  await expect(page.locator('#timing-dialog')).toBeVisible();
  await expect(page.locator('#relearn-seconds')).toHaveValue('0');
  await expect(page.locator('#flatness-relearn')).toHaveValue('40');
  await expect(page.locator('#flatness-out')).toHaveText('40%');
  await expect(page.locator('#ptt-hold')).toHaveValue('0.25');
  await expect(page.locator('#lookahead')).toHaveValue('40');
  await expect(page.locator('#open-lookahead')).toHaveValue('40');
  await expect(page.locator('#gate-attack')).toHaveValue('50');
  await expect(page.locator('#gate-release')).toHaveValue('10');

  await page.locator('#lookahead').selectOption('80');
  await page.locator('#open-lookahead').selectOption('120');
  await page.locator('#ptt-preroll').selectOption('200');
  await page.reload();

  await expect(page.locator('#ptt-preroll')).toHaveValue('200');
  await page.locator('#btn-timing').click();
  await expect(page.locator('#lookahead')).toHaveValue('80');
  await expect(page.locator('#open-lookahead')).toHaveValue('120');
});

test('DTX can be disabled and persists', async ({ page }) => {
  await page.goto('/station');
  await expect(page.locator('#dtx-toggle')).toBeChecked();
  await page.locator('label.dtx-switch').click();
  await expect(page.locator('#dtx-toggle')).not.toBeChecked();
  await page.reload();
  await expect(page.locator('#dtx-toggle')).not.toBeChecked();
});

test('landing page presents both modes', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Your radio/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Station' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Client' })).toBeVisible();
  await page.screenshot({ path: 'test-results/home.png', fullPage: true });

  await page.goto('/client');
  await expect(page.getByText('Scan the station QR')).toBeVisible();
  await expect(page.locator('#scan-card')).toBeVisible();
  await expect(page.locator('#link-input')).toBeVisible();
  await page.screenshot({ path: 'test-results/client-entry.png', fullPage: true });
});

test('station and client connect, key serial PTT, and release safely', async ({ context, page }) => {
  test.setTimeout(90_000);
  const stationErrors = collectErrors(page, 'station');
  const clientErrors: string[] = [];

  await installFakeSerial(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/station');
  await expect(page.locator('#btn-start')).toBeEnabled();
  await page.locator('#station-name').fill('Test Station');

  await page.screenshot({ path: 'test-results/station-idle.png', fullPage: true });

  await page.locator('#btn-start').click();
  await expect(page.locator('#session-live')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#client-url')).toContainText('/c/');
  await expect(page.locator('#qr-canvas')).toBeVisible();
  const clientUrl = (await page.locator('#client-url').textContent())?.trim();
  expect(clientUrl).toMatch(/\/c\/[A-Za-z0-9_-]{16,64}$/);

  await page.locator('#btn-serial').click();
  await expect(page.locator('#serial-badge')).toContainText(/ready/i, { timeout: 10_000 });
  await expect(page.locator('#btn-test-ptt')).toBeEnabled();

  // Local PTT test should key both lines, then release them.
  const testButton = page.locator('#btn-test-ptt');
  const testBox = await testButton.boundingBox();
  expect(testBox).not.toBeNull();
  await page.mouse.move(testBox!.x + testBox!.width / 2, testBox!.y + testBox!.height / 2);
  await page.mouse.down();
  await expect(page.locator('#ptt-title')).toHaveText('Transmitting');
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (window as unknown as SerialWindow).__serialLog.some(
            (entry) =>
              entry.signals?.requestToSend === true &&
              entry.signals?.dataTerminalReady === true,
          ),
        ),
      { timeout: 5000 },
    )
    .toBe(true);
  await page.mouse.up();
  await expect(page.locator('#ptt-title')).toHaveText('Standby');
  await page.screenshot({ path: 'test-results/station-live.png', fullPage: true });

  // The receiver band-pass is live and reflected in the summary (defaults are
  // 100 Hz – 3.5 kHz).
  await page.locator('#input-lowpass').evaluate((element) => {
    (element as HTMLInputElement).value = '3000';
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(page.locator('#input-lowpass-out')).toHaveText('3 kHz');
  await expect(page.locator('#filter-summary')).toContainText('100 Hz – 3 kHz');

  // Inverse is the default mode; its threshold control is "Receive below
  // level" and the noise-floor controls are hidden.
  await expect(page.locator('#squelch-mode')).toHaveValue('inverse');
  await expect(page.locator('#squelch-mode')).toHaveAttribute(
    'title',
    'great for FM direct discriminator output',
  );
  await expect(page.locator('#squelch-mode option[value="inverse"]')).toHaveAttribute(
    'title',
    'great for FM direct discriminator output',
  );
  await expect(page.locator('#squelch-mode option[value="manual"]')).toHaveAttribute(
    'title',
    'great for squelched audio inputs with some constant low noise',
  );
  await expect(page.locator('#squelch-mode option[value="auto"]')).toHaveAttribute(
    'title',
    'general use',
  );
  await expect(page.locator('#threshold-label')).toHaveText('Receive below level');
  await expect(page.locator('#threshold-out')).toHaveText('-12 dBFS');
  await expect(page.locator('#squelch-relearn-grid')).toBeHidden();
  await expect(page.locator('#floor-marker')).toBeHidden();
  await expect(page.locator('#squelch-hint')).toContainText('BELOW the threshold');
  await page.locator('#squelch-mode').selectOption('manual');
  await expect(page.locator('#threshold-label')).toHaveText('Open above level');
  await expect(page.locator('#squelch-mode')).toHaveAttribute(
    'title',
    'great for squelched audio inputs with some constant low noise',
  );
  await page.locator('#squelch-mode').selectOption('auto');
  await expect(page.locator('#threshold-label')).toHaveText('Open above noise');
  await expect(page.locator('#threshold-out')).toHaveText('+3 dB');
  await expect(page.locator('#squelch-mode')).toHaveAttribute('title', 'general use');

  // The fake microphone is a steady tone, which the discriminator squelch
  // correctly treats as noise. Disable it so the audio path can be asserted.
  await page.locator('#squelch-enabled').uncheck({ force: true });
  await expect(page.locator('#squelch-pill')).toContainText('Off');

  const client = await context.newPage();
  await installFakeSerial(client);
  const errors = collectErrors(client, 'client');
  clientErrors.push(...errors);
  await client.setViewportSize({ width: 390, height: 844 });
  await client.goto(clientUrl!);
  await expect(client.locator('#connect-btn')).toBeVisible();
  await client.screenshot({ path: 'test-results/client-join.png', fullPage: true });

  await client.locator('#connect-btn').click();
  await expect(client.locator('#ptt-button')).toBeEnabled({ timeout: 25_000 });
  await expect(client.locator('#client-station-name')).toHaveText('Test Station');
  await expect(client.locator('#radio-label')).toContainText(/radio ptt ready/i);
  await expect(page.locator('#session-state')).toHaveText(/client connected/i);
  await expect
    .poll(
      () =>
        client.evaluate(() => {
          const wrap = document.querySelector('#ptt-wrap');
          const value = getComputedStyle(wrap as Element).getPropertyValue('--level');
          return Number.parseFloat(value);
        }),
      { timeout: 8000 },
    )
    .toBeGreaterThan(0);
  await client.screenshot({ path: 'test-results/client-connected.png', fullPage: true });

  // Hold PTT with the mouse and verify both DTR and RTS go active.
  const box = await client.locator('#ptt-button').boundingBox();
  expect(box).not.toBeNull();
  await client.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await client.mouse.down();
  await expect(client.locator('#ptt-label')).toHaveText('ON AIR');
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (window as unknown as SerialWindow).__serialLog.some(
            (entry) =>
              entry.signals?.requestToSend === true &&
              entry.signals?.dataTerminalReady === true,
          ),
        ),
      { timeout: 8000 },
    )
    .toBe(true);
  await expect(page.locator('#ptt-title')).toHaveText('Transmitting');
  await expect
    .poll(async () => (await page.locator('#tx-db').textContent())?.trim(), { timeout: 8000 })
    .not.toBe('—');
  await client.screenshot({ path: 'test-results/client-transmitting.png', fullPage: true });

  await client.mouse.up();
  await expect(client.locator('#ptt-label')).toHaveText('Hold to talk');
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const entries = (window as unknown as SerialWindow).__serialLog.filter(
            (entry) => entry.signals,
          );
          const last = entries.at(-1);
          return last?.signals?.requestToSend === false && last?.signals?.dataTerminalReady === false;
        }),
      { timeout: 8000 },
    )
    .toBe(true);
  await expect(page.locator('#ptt-title')).toHaveText('Standby');

  // Receive voice filters and NR are gone; the client only has the two
  // level controls, and changing a value must not resize the slider track.
  await expect(client.locator('.filter-chip')).toHaveCount(0);
  await expect(client.locator('#nr-toggle')).toHaveCount(0);
  await expect(client.locator('.controls-card .range-field')).toHaveCount(2);
  const trackWidth = await client
    .locator('#volume-slider')
    .evaluate((element) => element.getBoundingClientRect().width);
  await client.locator('#volume-slider').evaluate((element) => {
    (element as HTMLInputElement).value = '100';
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(client.locator('#volume-out')).toHaveText('100');
  const resizedWidth = await client
    .locator('#volume-slider')
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(Math.abs(resizedWidth - trackWidth)).toBeLessThan(0.5);

  // Settings sheet shows the live link path.
  await client.locator('#settings-btn').click();
  await expect(client.locator('#settings-dialog')).toBeVisible();
  await expect(client.locator('#path-value')).toContainText(/direct|relayed|checking/i);
  await client.locator('[data-close="true"]').click();

  // The whole control surface must remain usable on a small phone.
  await client.setViewportSize({ width: 360, height: 640 });
  await expect(client.locator('#ptt-button')).toBeInViewport({ ratio: 0.9 });
  await expect(client.locator('.controls-card')).toBeInViewport({ ratio: 0.5 });
  await client.screenshot({ path: 'test-results/client-small.png', fullPage: true });
  await client.setViewportSize({ width: 390, height: 844 });

  // Ending the station releases the link.
  await page.locator('#btn-end').click();
  await expect(page.locator('#session-idle')).toBeVisible();
  await expect(client.locator('#ptt-button')).toBeDisabled();
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (window as unknown as SerialWindow).__serialLog.some((entry) => entry.closed === true),
        ),
      { timeout: 5000 },
    )
    .toBe(true);

  expect(stationErrors).toEqual([]);
  expect(clientErrors).toEqual([]);
});


test('client PTT stays disabled until the station serial PTT is ready', async ({ context, page }) => {
  await installFakeSerial(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/station');
  await page.locator('#station-name').fill('Serial Off Station');
  await page.locator('#btn-start').click();
  await expect(page.locator('#client-url')).toContainText('/c/');
  const clientUrl = (await page.locator('#client-url').textContent())?.trim();

  const client = await context.newPage();
  await installFakeSerial(client);
  await client.setViewportSize({ width: 390, height: 844 });
  await client.goto(clientUrl!);
  await client.locator('#connect-btn').click();
  await expect(client.locator('#radio-label')).toContainText(/radio ptt offline/i, {
    timeout: 20_000,
  });
  await expect(client.locator('#ptt-button')).toBeDisabled();
  await expect(client.locator('#ptt-label')).toHaveText('PTT offline');
  await client.screenshot({ path: 'test-results/client-serial-offline.png', fullPage: true });

  await client.close();
  await page.locator('#btn-end').click();
  await expect(page.locator('#session-idle')).toBeVisible();
});

test('an expired room link reports a friendly offline error', async ({ page }) => {
  await page.goto(`/c/${'z'.repeat(22)}`);
  await expect(page.locator('#connect-btn')).toBeVisible();
  await page.locator('#connect-btn').click();
  await expect(page.locator('#join-error')).toContainText(/offline or has expired/i, {
    timeout: 20_000,
  });
  await expect(page.locator('#connect-btn')).toHaveText('Try again');
  await expect(page.locator('#connection-text')).toHaveText('Offline');
});


test('theme follows the OS or can be forced dark or light', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'light');

  await page.getByRole('button', { name: 'Dark theme' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');

  await page.getByRole('button', { name: 'Light theme' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.screenshot({ path: 'test-results/home-light.png', fullPage: true });

  await page.getByRole('button', { name: 'Follow device theme' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');

  await page.goto('/client');
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.screenshot({ path: 'test-results/client-entry-light.png', fullPage: true });
});

test('two clients share the room, hear each other and key one at a time', async ({ context, page }) => {
  test.setTimeout(120_000);
  await installFakeSerial(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/station');
  await page.locator('#btn-start').click();
  await expect(page.locator('#session-live')).toBeVisible({ timeout: 20_000 });
  await page.locator('#btn-serial').click();
  await expect(page.locator('#serial-badge')).toContainText(/ready/i, { timeout: 10_000 });
  await page.locator('#squelch-enabled').uncheck({ force: true });
  const url = (await page.locator('#client-url').textContent())?.trim();

  const clientA = await context.newPage();
  await installFakeSerial(clientA);
  await clientA.goto(url!);
  await clientA.locator('#connect-btn').click();
  await expect(clientA.locator('#ptt-button')).toBeEnabled({ timeout: 25_000 });

  const clientB = await context.newPage();
  await installFakeSerial(clientB);
  await clientB.goto(url!);
  await clientB.locator('#connect-btn').click();
  await expect(clientB.locator('#ptt-button')).toBeEnabled({ timeout: 25_000 });

  await expect(page.locator('#session-state')).toContainText('2 clients connected', { timeout: 10_000 });

  // A talks: the station keys, the radio TX gets A's audio and B hears it.
  const boxA = await clientA.locator('#ptt-button').boundingBox();
  await clientA.mouse.move(boxA!.x + boxA!.width / 2, boxA!.y + boxA!.height / 2);
  await clientA.mouse.down();
  await expect(clientA.locator('#ptt-label')).toHaveText('ON AIR');
  await expect
    .poll(
      () =>
        clientB.evaluate(() => {
          const wrap = document.querySelector('#ptt-wrap');
          return Number.parseFloat(getComputedStyle(wrap as Element).getPropertyValue('--level'));
        }),
      { timeout: 8000 },
    )
    .toBeGreaterThan(0);
  await expect
    .poll(async () => (await page.locator('#tx-db').textContent())?.trim(), { timeout: 8000 })
    .not.toBe('—');
  await clientA.mouse.up();
  await expect(clientA.locator('#ptt-label')).toHaveText('Hold to talk');

  // B can take over once A is off the air.
  const boxB = await clientB.locator('#ptt-button').boundingBox();
  await clientB.mouse.move(boxB!.x + boxB!.width / 2, boxB!.y + boxB!.height / 2);
  await clientB.mouse.down();
  await expect(clientB.locator('#ptt-label')).toHaveText('ON AIR');
  await clientB.mouse.up();

  await clientA.close();
  await clientB.close();
  await page.locator('#btn-end').click();
});
