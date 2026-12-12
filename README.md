# Private Radio Link

A private, self-hosted radio link for your own repeater/base station — think
EchoLink, but one station, one link, no accounts, and no audio touching your server.

- **Station mode** runs on a desktop browser next to the radio. It keys PTT over a
  USB serial interface (DTR/RTS only), takes audio from the receiver/discriminator,
  and feeds the client's voice into the radio's TX input.
- **Client mode** is a tidy mobile screen with a big push-to-talk button, volume,
  mic gain, filter presets, and noise reduction. Open it from a QR code.
- **Theme:** follows the OS/browser by default, with explicit **Auto / Dark / Light**
  choices on every screen.
- **Audio is peer-to-peer WebRTC.** The Node process only serves the app and relays
  signaling. There is no audio proxying/recording on your server. An optional TURN
  server can relay media when direct P2P fails, but that is not this app server.

Designed for a home station behind Cloudflare, usable at home and from the street.

---

## Requirements

- Node.js **20+** (tested on 26), npm.
- **Station:** desktop Chrome or Edge (Web Serial + WebRTC). A USB serial PTT
  interface wired to the radio's PTT line, plus a USB sound interface for RX/TX
  audio. No CAT/Hamlib; just DTR/RTS keying.
- **Client:** any current Chrome, Edge, Firefox, or Safari with WebRTC. Microphone
  access requires HTTPS (or localhost).
- A public HTTPS address in front of the Node server. A Cloudflare-proxied hostname
  or Cloudflare Tunnel is the intended setup. WebSocket support is required for
  signaling; Cloudflare handles this automatically.
- Optional: a TURN server for stubborn cellular/NAT combinations.

---

## Quick start

```bash
git clone https://github.com/fluoroom/private-radio-link.git
cd private-radio-link
npm install
npm run build
npm start
```

Open:

- `http://localhost:8787/station` on the station computer
- `http://localhost:8787/` for the mode chooser

For real phone use, put it behind HTTPS. With a Cloudflare Tunnel:

```bash
# point the tunnel's public hostname at http://localhost:8787
cloudflared tunnel --url http://localhost:8787
```

With a Cloudflare-proxied DNS record, forward the public hostname to the origin
(reverse proxy or tunnel); WebSocket upgrade must be allowed for `/ws`. The app
uses relative URLs everywhere, so no hostname configuration is needed inside the
app. **Open the station page via the public HTTPS URL** so the QR/link works from
other devices (or set a custom base URL in the station link panel).

### Docker (port 8091)

The included image runs the web and signaling server only. The radio hardware stays
in the station browser on the host, so no `/dev/snd`, USB passthrough, or privileged
container is required.

```bash
docker compose up -d --build
```

Then open:

- `http://localhost:8091/station` on the station computer
- `http://localhost:8091/` for the mode chooser

Point Cloudflare/your tunnel at host port **8091**. Logs with
`docker compose logs -f`; stop with `docker compose down`.

To build and run without Compose:

```bash
docker build -t private-radio-link:latest .
docker run -d --name private-radio-link --restart unless-stopped \
  -p 8091:8091 private-radio-link:latest
```

Optional TURN environment variables can be added under `environment:` in
`docker-compose.yml`. The container's internal port is also 8091 (`PORT=8091`).

### Development

```bash
npm run dev        # Vite on :5173 + signaling server on :8787 (proxied /ws and /api)
npm run typecheck
npm test           # unit tests (squelch + room registry)
npm run test:e2e   # Playwright browser tests
npm run build
```

`npm run dev` opens the Vite dev server. Use `http://localhost:5173/station`.
Web Serial requires a secure context; localhost is accepted by Chrome.

The browser tests use Playwright Chromium, fake media, a generated test tone,
a mocked Web Serial port, and explicit dark/light theme checks. Install the browser
once with:

```bash
npx playwright install chromium
```

---

## Station mode

1. Open `/station` over HTTPS in desktop Chrome/Edge.
2. Optionally type your callsign/station name (persisted locally).
3. Click **Start station**. Allow microphone access. The app starts a fresh secret
   room and shows a QR code + link.
4. Choose the **radio input** (receiver/discriminator) and **radio output** (radio TX
   USB sound card) devices. The station keeps its microphone stream raw: echo
   cancellation, noise suppression and AGC are disabled by default.
5. Tune the **noise squelch** for unsquelched discriminator audio (see below).
6. Connect the serial PTT interface:
   - pick the port, baud rate (default 9600), and lines:
     **RTS**, **DTR**, or both (both is the default);
   - enable **Invert** for active-low interfaces;
   - use **Hold to test PTT** to verify the radio keys.
7. Share the QR/link. The client must keep the page open while talking.

The station can stay live while no client is connected. When a client leaves, PTT
is released, audio stops, and the room waits for the next connection. **End session**
closes the room and stops audio. The link changes every time a station session
starts.

The top bar has a three-way **Auto / Dark / Light** theme control. Auto follows the
OS/browser and updates live when the system theme changes.

### Noise squelch for direct-discriminator audio

Many radios tap audio before squelch, so the station input is constant noise between
signals. The built-in detector:

- measures RMS level and spectral flatness from the live input;
- learns the current noise floor while muted (fast down, very slow up);
- opens the audio gate when the signal rises above the floor by the configured
  threshold (Auto mode, default +6 dB), with hysteresis and a short hold;
- can instead use a fixed absolute dBFS threshold (Manual mode);
- shows live level, learned floor, SNR, threshold, and OPEN/MUTED state;
- has separate attack and release controls (defaults 3 ms and 25 ms) for the
  gate ramp, with no look-ahead delay;
- can be disabled entirely, and the floor can be relearned from the UI.

Auto mode is the right starting point: tune the radio's volume so noise sits around
-55 to -45 dBFS, then adjust the threshold so quiet speech opens the gate but noise
does not. The gate ramps are click-free.

### Serial PTT details

- Web Serial works in Chromium-based desktop browsers only.
- Keying uses the port's control lines, **not** data writes: by default RTS and DTR
  are asserted together. Uncheck either line if your interface uses only one.
- **Invert** makes keyed = line low, for active-low PTT circuits.
- The app opens the port at the chosen baud rate (control lines do not depend on it).
- Opening a serial port can pulse DTR/RTS; the app sets the unkeyed state immediately
  after opening. Verify with the test button before transmitting.
- Unplugging the serial interface releases PTT state in the app and surfaces an
  error; reconnect it from the station console.
- Closing the page, losing the WebSocket, a serial error, or a 3-minute continuous
  transmission releases PTT automatically.
- Do not connect a radio's PTT line directly to a serial adapter without the proper
  interface/opto-isolation. Use a known USB PTT interface.

---

## Client mode

Scan the QR from the station, or open the posted `/c/<room>` link.

1. Tap **Connect** (this is also the gesture browsers require for audio/mic).
2. Allow microphone access.
3. Hold the big button to talk, release to listen. The ring shows received audio
   level; the button pulses while transmitting.
4. Controls: **Volume**, **Mic gain**, **Filter** presets (Off/Voice/Narrow/CW), and
   **NR**. Filter and NR shape the received radio audio; mic gain shapes your
   transmitted voice.
5. The settings gear lets you choose microphone/output devices, switch the theme,
   and see whether the media path is direct or relayed. Safari/iOS uses the system
   output route.

PTT is disabled when the station reports that serial PTT is not ready. The mic track
is muted whenever you are not holding PTT. The screen is kept awake while connected
where the browser supports it.

The link is a secret: anyone who has it can connect while the station is live. The
station deliberately does not expose a public directory or accounts. End the station
session to invalidate the link.

---

## Configuration

Copy `.env.example` to `.env` if you prefer a file, or export variables directly.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `TLS_CERT` | — | Path to certificate; with `TLS_KEY`, serves HTTPS directly |
| `TLS_KEY` | — | Path to private key |
| `ICE_SERVERS` | built-in STUN | JSON array of `RTCIceServer` objects |
| `TURN_URL` | — | e.g. `turn:turn.example.com:3478` (adds `turn:` and `turns:` URLs) |
| `TURN_USERNAME` | — | TURN credential username |
| `TURN_CREDENTIAL` | — | TURN credential |
| `DISABLE_STUN` | — | `1` removes the built-in public STUN servers |

The effective ICE server list is exposed at `/api/rtc` (clients need it to connect).

### TURN (optional)

Direct P2P usually works on home LANs and many mobile networks, but some carrier NATs
require a relay. Configure any TURN service (coturn, Cloudflare Calls, your VPS) and
restart the server:

```bash
TURN_URL=turn:turn.example.com:3478 \
TURN_USERNAME=prl \
TURN_CREDENTIAL=super-secret \
npm start
```

Media then goes through **that** TURN server, not through this Node process. Prefer
ephemeral/restricted TURN credentials: `/api/rtc` exposes them to connected clients
by design. If you do not want any relay possibility, leave TURN unset.

### Direct TLS

If Cloudflare is not terminating TLS for you, provide cert/key:

```bash
TLS_CERT=/etc/letsencrypt/live/radio.example.com/fullchain.pem \
TLS_KEY=/etc/letsencrypt/live/radio.example.com/privkey.pem \
PORT=443 npm start
```

Otherwise run plain HTTP on localhost/private interface and let Cloudflare (or your
reverse proxy) handle HTTPS.

### Cloudflare notes

- Enable the orange-cloud proxy for the hostname; WebSockets are supported.
- Origin can be HTTP (Cloudflare terminates client TLS). Firewall the origin port so
  only Cloudflare/tunnel reaches it.
- The app sends WebSocket pings every 30 s to stay comfortably under idle timeouts.
- WebRTC media does **not** go through Cloudflare's HTTP proxy; it is direct P2P or
  TURN. Cloudflare's proxy only carries the page and signaling.
- Reverse proxies should preserve the original `Host` header, or set
  `X-Forwarded-Host`. The signaling server accepts both for its same-origin
  WebSocket check.
- If the station page is opened via `http://localhost`, its default link is localhost.
  Open it through the public hostname or use the station's link-base override.
- Docker Compose publishes **8091**; point the Cloudflare origin/tunnel there instead
  of the development port 8787.

---

## Security and privacy

- Links use 128-bit random room tokens. The station creates a new room each session.
- No accounts, database, analytics, third-party fonts, or CDN scripts. The QR is
  generated locally in the browser.
- Your server relays signaling only. It does not terminate, record, or inspect audio.
- WebRTC is direct by default and ICE candidate exchange can reveal peer IP
  addresses. TURN relays media through the TURN provider when direct fails, but this
  app still exchanges normal candidates (it does not force relay-only mode).
- The station page itself has no password. If you expose it publicly, anyone can open
  station mode and create their own rooms, but cannot join or hijack yours. Restrict
  `/station` at your reverse proxy if that matters to you.
- Keep the client link private. Anyone with the link can join while the station is
  live; there is deliberately no approval prompt or PIN.

---

## Troubleshooting

**No microphone on the phone.** The page must be HTTPS. A plain `http://192.168.x.x`
will not get mic permission on mobile browsers; use the Cloudflare HTTPS URL.

**Web Serial option missing / no port picker.** Use desktop Chrome/Edge, open the page
over HTTPS or localhost, and check `chrome://flags` for Web Serial if disabled by
policy. Firefox/Safari do not implement Web Serial.

**Station connects, client says "Radio PTT not ready".** The serial port is not
connected/open on the station. Connect it and wait for the serial badge to go ready.

**PTT keys the radio but no audio is transmitted.** Check the radio output device is
the TX USB sound card (not the default speakers), the radio's TX input level, and
that **Monitor** is not required. The station applies the client audio only while PTT
is active.

**No receive audio on the client.** Check the station input device, squelch is open
(or disabled), station input meter moves, and the client isn't muted/volume zero.

**Squelch never opens / chops speech.** Lower the Auto threshold (or switch to Manual
and lower the absolute threshold), check input level, and press **Relearn noise
floor** while the radio is quiet.

**Client cannot connect from cellular, works on Wi-Fi.** The WebRTC direct path is
failing; configure TURN. The UI's connection path in client settings can confirm
whether media is direct or relayed.

**QR points to localhost.** Open `/station` through the public HTTPS hostname or set
the base URL override in the link panel.

**Audio is choppy.** Prefer 5 GHz Wi-Fi for the station computer, close heavy uploads,
and check the client's network. Opus adapts, but packet loss is packet loss.

**Serial port busy.** Close other programs using the port (flashers, rig software).
The app can only hold one open port.

**Serial interface unplugged mid-QSO.** The app releases PTT state immediately and
shows an error. Reconnect the USB interface and press **Connect serial PTT** again.
The radio interface's own fail-safe still matters; use one that drops PTT when the
serial lines disappear (or an active-low arrangement that de-keys on loss).

---

## How it works (short)

```
client browser ──WSS signaling──► Cloudflare ──► Node (this repo)
      │                                             │
      └────────── WebRTC Opus, P2P/TURN ────────────┘
                       ▲
              station browser (Chrome)
              ├─ Web Serial DTR/RTS ──► radio PTT
              ├─ USB audio in ◄── receiver/discriminator
              └─ USB audio out ──► radio TX
```

The Node server serves the SPA and relays offer/answer/ICE messages between exactly
one station and one client per room. No audio code runs on the server.

---

## Known limitations

- One client per station at a time (the room has a single guest slot).
- The station page itself is not password protected; the secret link is the access
  model. Use Cloudflare Access or a reverse-proxy rule if you want to lock the
  station route too.
- iOS Safari cannot choose an output device from the client; it follows the system
  route.
- Direct peer-to-peer can fail on hard carrier NATs. Configure TURN for those cases.
- No CAT/Hamlib, frequency control, recording, history, or multiple simultaneous
  clients.

## Project documents

- [`PROJECT_STATE.md`](./PROJECT_STATE.md) — architecture, decisions, checklist,
  implementation notes.
- `README.md` — this manual.

## License

No license has been chosen yet. Treat it as private/unlicensed for now.
