# Private Radio Link

A private, self-hosted radio link for your own repeater/base station — think
EchoLink, but one station, one link, a small room, no accounts, and no audio touching your server.

- **Station mode** runs on a desktop browser next to the radio. It keys PTT over a
  USB serial interface (DTR/RTS only), takes audio from the receiver/discriminator,
  and feeds the client's voice into the radio's TX input.
- **Client mode** is a tidy mobile-first screen with a big push-to-talk button,
  volume and mic gain. Open it from a QR code.
- **Theme:** light by default, with explicit **Auto / Dark / Light**
  choices on every screen.
- **Language:** Spanish when the browser prefers Spanish, English otherwise, with an
  **EN / ES** selector next to the theme switch that persists your choice
  (`?lang=es` / `?lang=en` forces one). Every screen, status, error and toast is localized.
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
5. Trim the receiver audio with the **Receiver filter** (high-pass/low-pass) and tune
   the **noise squelch** for unsquelched discriminator audio (see below).
6. Connect the serial PTT interface:
   - pick the port, baud rate (default 9600), and lines:
     **RTS**, **DTR**, or both (both is the default);
   - enable **Active low (invert)** for active-low interfaces;
   - use **Hold to test PTT** to verify the radio keys.
7. Share the QR/link. The client must keep the page open while talking.

The station can stay live while no client is connected. When a client leaves, PTT
is released, audio stops, and the room waits for the next connection. **End session**
closes the room and stops audio. The link changes every time a station session
starts.

The top bar has a three-way **Auto / Dark / Light** theme control. Auto follows the
OS/browser and updates live when the system theme changes. An **EN / ES** language
selector sits immediately to its left.

### Language and layout

The interface is a plain instrument panel: self-hosted Bricolage Grotesque and Inter,
one teal accent, red reserved for transmitting and errors, and status badges that use
text and dot shape as well as colour. There are no gradients, glows or pulsing
animations, and both themes meet WCAG AA contrast.

The station is a 1600 px console that fits **1920 × 1080 without page or panel
scrolling** (verified in Playwright); it is three columns at ≥1281 px (session · radio
audio · PTT interface and client audio), two on smaller laptops and one on phones.
The receiver meter shows the level with the learned floor and squelch threshold
marked on a dBFS scale. The client is full-screen on a phone and a narrow centred
column on desktop.

Controls use a fixed-width value readout above a full-width slider, so changing
`3 ms` to `25 ms` (or `75` to `100`) never resizes the track under your finger. Touch
targets are at least 40 px on phones, and nothing relies on hover.

Spanish is selected automatically when `navigator.languages` starts with `es`;
everything else gets English. The **EN / ES** selector next to the theme switch
switches immediately and saves the choice in `localStorage`. Use `?lang=es` or
`?lang=en` to force a language for a link; the selector clears that override when
clicked. The choice also sets `<html lang>` and the page title/description.

### Receiver band-pass

The radio input runs through a two-pole high-pass and low-pass before the squelch
gate, the encoder and the local monitor:

- **High-pass** — 20 to 500 Hz, default **100 Hz**. Removes rumble, mains hum and
  HVAC/desk noise picked up by the radio's audio lead.
- **Low-pass** — 1 to 12 kHz, default **3.5 kHz**. Removes discriminator hiss and
  high-frequency noise; **12 kHz** is full bandwidth at the 24 kHz voice rate.

Both are live (no restart), persisted per station, and applied *before* the squelch
detector, so the level meter and the learned floor reflect exactly what is sent. A
**300 Hz / 3 kHz** setting is a good speech starting point; open the low-pass up
for wideband or music sources.

### Noise squelch for direct-discriminator audio

Many radios tap audio before squelch, so the station input is constant noise between
signals. The built-in detector:

- measures RMS level and **instant** spectral flatness from the live input (no
  cross-frame averaging — the number on screen is what the squelch is using);
- learns the current noise floor while muted (fast down, very slow up);
- re-anchors the floor to a slow average of the noise level while muted, every
  N seconds (default: **off, drift only**), and only while flatness says the
  input is noise (**Relearn while noise-like**, default **40 %**);
- opens the audio gate on the first of: the level rising above the floor by the
  configured threshold (Auto mode, default **+3 dB**), a fast level attack, or a
  flatness collapse to a signal spectrum — the last one is what catches FM quieting,
  where the carrier *drops* the discriminator noise and the speech can sit below the
  learned floor;
- holds while the input stays tonal and re-anchors **300 ms** after it goes back to
  noise, so the tail after a transmission is short;
- freezes floor learning while the station is keyed and for a configurable hold after
  unkey (**Hold floor after PTT**: Off / 0.1 / 0.25 / 0.5 / 1 s, default **0.25 s**),
  so the TX transition and receiver desense are never learned as noise;
- keys the radio **immediately on PTT** (holding the button reserves the talker slot
  and forces the key), but **does not unkey on release while client audio is still
  arriving**: the inbound stream holds the key until it has been silent for ~0.5 s,
  so the delayed tail plays in full. A **PTT pre-roll** buffers the client's voice
  before the key gate, so the first syllable is not clipped while the radio comes up
  (default **120 ms**, selectable Off/40/80/120/160/200 in **Client audio**);
- runs the **RX gate** ahead of the audio so the onset of a word is already inside
  an open gate instead of being clipped. There are **two values** in **Detection and
  timing**: **Look-ahead while squelch closed** (default **40 ms**, catches the start
  of a transmission) and **Look-ahead while squelch open** (default **40 ms**, applies
  once audio is passing), each Off/40/80/120. These are pure added receive latency
  while squelch is enabled — set them lower for a snappier link, higher if first
  syllables clip, or 0 for the open state to keep steady-state RX immediate. They are
  bypassed when squelch is off and are independent of the PTT pre-roll: the
  look-aheads delay received audio, the pre-roll delays client voice before keying.
- can use a fixed absolute dBFS threshold (Manual — fixed level, great for
  squelched audio inputs with some constant low noise; level only);
- defaults to **Inverse** (below level), where the gate opens while the input is
  **below** an absolute dBFS threshold (default **-12 dBFS**). Some discriminator
  outputs are loudest with no carrier and go quiet on a received signal, so
  "receiving" is the quiet state. Inverse mode is level-only — no floor learning,
  flatness or hold — which makes it much faster than the adaptive detector, and is
  great for FM direct discriminator output;
- **Auto** (track noise, general use) adapts to the noise floor and opens above it;
- shows live level, learned floor, SNR, threshold, and OPEN/MUTED state;
- has separate attack and release controls (defaults 50 ms and 10 ms) for the
  gate ramp, independent of the closed/open look-aheads and PTT pre-roll;
- can be disabled entirely, and the floor can be relearned from the UI.

Each mode option has a native tooltip describing when to use it. For Auto mode,
tune the radio's volume so noise sits around -55 to -45 dBFS, then adjust the
threshold so quiet speech opens the gate but noise does not. The gate ramps are
click-free.

Inverse is the default. If the discriminator inverts the usual relationship — idle
noise is the loudest the input ever gets, and even a strong signal stays below it —
Inverse opens while the level is below the threshold. Set the threshold between the
two levels; 2 dB of hysteresis keeps the gate from chattering between them. No floor
needs to learn, so opening is immediate.

The relearn controls handle a drifting band or an input whose level changed after the
session started. The re-anchor only uses the *slow* noise average, and only after the
input has looked like noise for a moment, so a signal that starts while the floor is
tracking cannot drag the floor up with it — that failure mode is what keeps a squelch
silent on speech. When flatness gating is enabled, the interval is also gated by it,
so a steady carrier below the open threshold cannot capture the floor. Set
**Relearn floor** to *Off* to fall back to the original slow drift, or raise the
flatness value if the local noise reads as tonal (hum, whine).

### Serial PTT details

- Web Serial works in Chromium-based desktop browsers only.
- Keying uses the port's control lines, **not** data writes: by default RTS and DTR
  are asserted together. Uncheck either line if your interface uses only one.
- **Active low (invert)** makes keyed = line low, for active-low PTT circuits.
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

Open `/client` on the phone: the **camera scanner is the default**, with the manual
link field directly below it. Point the camera at the station's QR — it decodes
locally (jsQR, no network round-trip) and lands on `/c/<room>`. If the camera is not
available or permission is denied, paste the full link instead. Opening the posted
`/c/<room>` link directly skips the entry screen.

1. Tap **Connect** (this is also the gesture browsers require for audio/mic).
2. Allow microphone access.
3. Hold the big button to talk, release to listen. The **Receive** bar above it shows
   the received audio level; the button turns red and shows a timer while
   transmitting.
4. Controls are deliberately just **Volume** (received radio audio) and **Mic gain**
   (your transmitted voice). The station already band-passes the receiver, so the
   client has no voice-filter presets or noise reduction to configure.
5. The settings gear lets you choose microphone/output devices, switch the language
   and theme, and see whether the media path is direct or relayed. Safari/iOS uses
   the system output route.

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
- No accounts, database, analytics, remote fonts, or CDN scripts. Bricolage Grotesque
  and Inter are self-hosted and the QR is generated locally in the browser.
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

**Squelch never opens / chops speech.** If you are in Auto, lower the threshold (or
switch to Manual and lower the absolute threshold), check input level, and press
**Relearn noise floor** while the radio is quiet. If your discriminator is *louder*
with no signal and goes quiet on a signal, use **Inverse** and set the threshold
between the two levels. If the band noise drifts during a session, lower
**Relearn floor → Every N seconds** for a drifting band (0.25 s tracks fast QSB;
default is off, drift only); if a weak carrier below the threshold keeps getting
absorbed, lower **Relearn while noise-like** (40 % default) or switch it off.

**Squelch reacts in ~1 s steps.** The squelch loop runs on the page timer, and Chrome
throttles timers in hidden tabs (down to once per second, then once per minute). Keep
the station page visible — its own window or a second monitor — while a session is
live.

**PTT keys the radio but both directions are silent.** Confirm the link is `connected`
(client settings show direct/relayed) and that RTP is moving in
`chrome://webrtc-internals`. If RTP flows but no audio is heard, the browser is not
decoding the remote track into Web Audio; reload the page so the remote-audio tap is
set up, and make sure the tab is not muted. The app attaches each remote stream to a
hidden, inaudible `<audio>` element for exactly this reason.

**Client cannot connect from cellular, works on Wi-Fi.** The WebRTC direct path is
failing; configure TURN. The UI's connection path in client settings can confirm
whether media is direct or relayed.

**QR points to localhost.** Open `/station` through the public HTTPS hostname or set
the base URL override in the link panel.

**Audio is choppy.** Prefer 5 GHz Wi-Fi for the station computer, close heavy uploads,
and check the client's network. Opus adapts, but packet loss is packet loss.

**Serial port busy.** The station reports "The serial port is busy or was unplugged".
Close other programs using the port (flashers, rig software). The app can only hold
one open port. Cancelling the port picker is not an error and shows nothing.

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
one station and any number of clients per room. No audio code runs on the server:
the station browser is the audio hub, mixing the radio and the clients for each peer.

### Room audio

The station browser is the mixer for everyone in the room:

- The radio RX (post-squelch) is mixed with the other clients' microphones and sent
  to each client, so every phone hears both the receiver and whoever is talking.
- While anyone is keyed, the station **mutes the radio RX stream to all clients** —
  receiver audio is never streamed during a transmission. The local monitor is
  unaffected.
- A client's microphone is silent unless it holds PTT, so the mix is quiet by default.
- A client **mutes its own receive chain while holding PTT** (always on, not a
  setting), so the phone speaker cannot feed back into its microphone or into the radio.
- One talker at a time: a second PTT while someone is transmitting is answered with
  "Another client is transmitting." and does not key the radio.

### Audio format

The browser-side graph (station capture, band-pass, squelch, client gain/volume) runs at
**24 kHz mono** — a 12 kHz Nyquist limit, which is 3× the ~3.5 kHz band the receiver
filter actually passes. The WebRTC track is 24 kHz and the browser resamples it for
the codec, but **Opus always uses a 48 kHz RTP clock** (`a=rtpmap:111
opus/48000/2`); lowering the graph rate does not change the wire format or the
codec's bandwidth, it only cuts graph/FFT work. Useful audio bandwidth is set by the
station's low-pass (default 3.5 kHz), not by the sample rate.

Opus is capped with `maxaveragebitrate` in the SDP fmtp line, on the local offer
(station uplink) and answer (client uplink). The cap is selectable — **Voice
bitrate** in the station's Client audio panel and in the client settings — with
options 12/16/20/24/32/40/48/64 kbps and a default of **32 kbps**. A change applies
to the next connection.

**Silence suppression (Opus DTX)** is on by default and is written as `usedtx=1` on
the same fmtp line. When the squelch is closed (station uplink) or PTT is released
(client uplink), the stream stops sending voice frames; RTP/ICE stay connected, so
there is no renegotiation. Each device has its own toggle — **Station DTX** in the
station's Client audio panel and **My DTX** in the client settings — stored locally
and applied on the next connection. In a Chromium loopback test, 6 s of digital
silence used **10,500 bytes / 303 packets without DTX** and **504 bytes / 31 packets
with DTX**. DTX still sends occasional comfort-noise/keepalive packets, so it is not
literally zero. If a receiver's comfort noise is objectionable, turn DTX off for
that uplink.

---

## Known limitations

- One talker at a time: while a client holds PTT, other clients get a "busy" reply
  instead of keying over it.
- The station browser is the mixer; with more clients it does more Web Audio work.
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
