# Private Radio Link — Project State

Last updated: 2026-12-14 (AntiSlopUI redesign; DTX, timing, localization kept)
Repo: https://github.com/fluoroom/private-radio-link
Status: **v1.1.0 delivered** plus multi-client, discriminator squelch, localization
and the AntiSlopUI redesign — tests green.

This file is the working memory for the build. README.md is the user-facing manual.
Keep both in sync when behavior changes.

---

## 1. Objective

A private, self-hosted "EchoLink but mine" web app with **one web build, two modes**:

- **Station mode** (`/station`, desktop Chromium): connects a radio through a USB
  serial PTT interface (DTR/RTS only — no CAT/hamlib), takes unsquelched receiver
  audio from a USB sound interface, plays the remote client's audio into the radio's
  TX input, and serves a QR code + client link.
- **Client mode** (`/c/<room>`, phone or desktop): one tidy screen with a big PTT,
  volume and mic gain. No receive filters: the station already band-passes audio.

The Node server **never proxies audio**. It only serves static assets and relays
WebRTC signaling over WebSocket. Audio is peer-to-peer (or through an optional
external TURN server when explicitly configured).

---

## 2. Locked decisions (from the user)

| Topic | Decision |
|---|---|
| Product name | **Private Radio Link** (repo `private-radio-link`) |
| PTT hardware | Serial **DTR/RTS only**; no CAT, no Hamlib, no text commands |
| PTT default line | **RTS + DTR asserted together**, configurable + invertible |
| Station name | Callsign/name is editable; user chose "use my callsign" but did not provide it, so default to `My Station` and persist whatever they type. Do not invent a callsign. |
| TLS / hosting | Home server is behind a **Cloudflare proxy**; must work from home and cellular. Node listens plain HTTP behind the proxy; optional direct TLS via env certs. QR uses the page's public origin. |
| Access model | **Unguessable link only** (128-bit room token). No PIN, no approval click. |
| Room lifetime | **New secret room every station start.** |
| TURN | Optional, env-configured, **off by default**. If used, audio relays through that TURN server, never through this app server. |
| Theme | **Light** by default, with explicit **Auto (follows OS)** and **Dark**. Three-state switch on home/station/client; persisted locally. |
| Language | **Auto-detect Spanish, else English**, with an explicit **EN / ES** selector left of the theme selector on every screen; the choice persists locally and `?lang=es|en` stays an explicit override. All UI copy, statuses, errors and toasts localized. |
| Client filter | **Removed (2026-12-12).** Client keeps Volume + Mic gain only; the station's receiver band-pass is the single voice filter. |
| Timing | Three independent values: **look-ahead while squelch closed** (40 ms), **look-ahead while squelch open** (40 ms) and **PTT/TX pre-roll** (120 ms). Persisted as `station.squelch.lookaheadMs`, `station.squelch.openLookaheadMs` and `station.pttPreRollMs`. |
| Squelch defaults | Default mode **Inverse** (below level): threshold **-12 dBFS**, look-ahead **40 ms** both states, attack **50 ms**, release **10 ms**. Auto: threshold **+3 dB**, relearn off/drift only, noise-like relearn **40 %**, post-PTT floor hold **0.25 s**. Mode options have native tooltips: inverse "great for FM direct discriminator output", manual "great for squelched audio inputs with some constant low noise", auto "general use". |
| DTX | **Opus silence suppression**, per-uplink toggle (**Station DTX** / **My DTX**), default **on**. `usedtx=1` in the local SDP; applies on the next connection. |
| UI style | **Plain instrument-panel UI that passes the AntiSlopUI audit** (user request 2026-12-14, replacing the Material skin): self-hosted Bricolage Grotesque + Inter, one teal accent, no gradients/glows/pills. 14 px station base, 40 px controls, fixed-width range readouts, 1600 px station console that fits 1920×1080 without page/panel scroll. |

---

## 3. Scope

### In scope

- Landing page with the two modes.
- Auto / Dark / Light theme (follows OS by default) across every screen.
- Station: audio input/output device pickers; live input meter; adaptive noise
  squelch for direct-discriminator audio; serial PTT with DTR/RTS, baud rate,
  invert; manual PTT test; QR + copyable client URL; session/guest status; local
  monitor toggle; automatic unkey on disconnect/page close; optional TX timeout.
- Client: join screen (tap to connect, handles mic permission), big hold-to-talk
  button, live RX level ring, TX timer, volume, mic gain, connection/radio status,
  reconnect handling, settings sheet for mic/output devices and connection path,
  keep-screen-awake, haptics, no hot mic off PTT.
- Localization (en/es) with browser-language detection, a persisted EN/ES selector
  next to the theme switch, `lang` attribute, localized titles/descriptions, and
  full coverage enforced by a unit test.
- Responsive layout verified at 360/375/390/768/1024/1440 with no horizontal scroll;
  sliders keep a fixed readout width so value changes cannot resize the track.
- Signaling server: rooms, host/guest pairing, SDP/ICE relay, cleanup, ping/pong.
- Cloudflare-friendly: relative URLs, WSS, no assumptions about inbound port.
- Docker multi-stage image and Compose file serving on port **8091**.
- Tests: unit tests for squelch math and rooms; Playwright smoke tests with fake
  media devices, a mocked Web Serial port, and theme switching.
- Docs and deployment instructions.

### Out of scope

- Hamlib/CAT/CI-V/frequency control.
- User accounts, database, server-side recordings or history.
- More than one talker at a time (one PTT at a time by design).
- Native apps.
- Audio recording / transcription.
- Server-side audio relay (explicitly forbidden).

---

## 4. Architecture

```
                   HTTPS (static + WS signaling only)
 Phone / laptop  ─────────────────────────────────────►  Cloudflare  ──►  Node :8787
                                                                             (Docker :8091)
 (client)                                                               ├── dist/ SPA
     │                                                                   ├── /ws  signaling
     │                                                                   ├── /api/rtc
     │                                                                   └── /healthz
     │
     └──────────── WebRTC Opus audio (P2P, direct or optional TURN) ─────────────┐
                                                                                 │
 Desktop Chromium (station) ◄───────────────────────────────────────────────────┘
     ├── Web Serial: DTR/RTS keying
     ├── USB audio in: receiver / discriminator output
     └── USB audio out: radio TX input
```

- One Vite SPA, client-side routing:
  - `/` — mode chooser
  - `/station` — station console
  - `/c/:room` — client; `/client` without room shows a paste-link screen
- Node ESM server, `ws` for signaling, custom static handler for `dist/`.
- SPA fallback for `/`, `/station`, `/c/*`; hashed assets cached immutably.

### Repository layout

```
package.json
vite.config.ts
tsconfig.json
index.html
public/favicon.svg
public/manifest.webmanifest
public/theme-init.js       pre-paint theme/language bootstrap
public/fonts/              self-hosted Bricolage Grotesque + Inter (latin, OFL)
Dockerfile
 docker-compose.yml       port 8091
.dockerignore
src/
  main.ts                 boot + router
  styles.css              dark + light themes, all app styles
  lib/
    dom.ts                small DOM helpers
    theme.ts              auto/dark/light preference, OS listener
    router.ts             path parsing
    icons.ts              inline SVG icons
    signaling.ts          typed WebSocket client
    peer.ts               WebRTC peer wrapper (host + guest)
    serial.ts             Web Serial DTR/RTS PTT
    storage.ts            namespaced localStorage helpers
    toast.ts              transient messages
    wake-lock.ts
    format.ts
    audio/
      constants.ts        client defaults (volume, mic gain)
      squelch.ts          pure squelch controller + audio detector
      station-audio.ts    radio in graph, squelch gate, monitor, playback
      client-audio.ts     mic chain, RX volume/limiter chain (no filters)
  pages/
    home.ts
    station.ts
    client.ts
server/
  index.js                HTTP + WS bootstrap
  rooms.js                in-memory room registry (testable)
  static.js               safe static file serving
  config.js               env parsing, ICE config
scripts/
  dev.mjs                 runs vite + node server together
public/theme-init.js
Dockerfile
docker-compose.yml
tests/
  squelch.test.ts
  rooms.test.ts
  e2e/app.spec.ts
playwright.config.ts
README.md
PROJECT_STATE.md
```

Exact filenames may evolve slightly; update this tree when they do.

---

## 5. Signaling protocol

WebSocket endpoint `/ws`, same origin as the page, JSON messages, max payload 64 KiB.
Rooms are identified by a 128-bit base64url token (22 chars), generated in the
station page and re-registered after transient socket loss.

| Direction | Message | Meaning |
|---|---|---|
| host→srv | `{t:"host", room, name}` | register/re-register a room as station |
| srv→host | `{t:"hosted", room}` | room accepted |
| guest→srv | `{t:"join", room}` | join the room, gets a guest id |
| srv→guest | `{t:"joined"}` | join accepted |
| srv→host | `{t:"peer-joined"}` | a client arrived; create the peer connection |
| srv→guest | `{t:"host-left"}` | station socket vanished |
| srv→host | `{t:"peer-left"}` | client socket vanished |
| both→srv→other | `{t:"signal", data}` | opaque SDP / ICE / restart payload |
| srv→client | `{t:"error", code, message}` | room-not-found, room-busy, protocol error |

- Server forwards signaling only inside the room, only between its host and guest.
- Only one guest; `room-busy` otherwise.
- Host disconnect deletes the room and notifies the guest.
- Guest disconnect frees the room for a new guest.
- WS ping every 30 s (Cloudflare idle timeout safety); dead sockets terminated.
- Per-socket message rate limit; room token validation; same-origin upgrade check.

Peer lifecycle:

1. Host starts audio → generates room → registers WS → displays QR.
2. Guest opens `/c/<room>` → taps Connect → joins WS.
3. Host creates offer (radio audio track + reliable ordered `control` data channel).
4. Guest applies offer, attaches mic track to the offered audio transceiver, answers.
5. Trickle ICE both ways. Host `ontrack` gets client mic; guest `ontrack` gets radio.
6. Data channel opens; both exchange status/Ptt. On any close, host unkeys serial.
7. Transient failure: host may re-offer after reset; guest may request restart. Both
   reconnect signaling and rejoin/re-host the same room within the page lifetime.

---

## 6. Data channel

Reliable, ordered channel named `control`, JSON:

- client→host: `{t:"ptt", on:boolean}`, `{t:"hello", name?}`
- host→client: `{t:"status", name, serialReady, keyed, squelchOpen, txTimeoutMs}`,
  `{t:"ptt-ack", on, ok, error?, timedOut?}`

Host is authoritative: it only keys serial if the port is open; it ignores PTT on
when not ready and replies `ok:false`. Station unkeys on data-channel close, peer
close, serial error, page hide, or 180 s TX watchdog. Client disables its mic track
when not transmitting and mutes TX audio at the host as defence in depth.

---

## 7. Audio design

### Station input (radio → client)

```
getUserMedia(radio in; EC/NS/AGC OFF)
  → MediaStreamSource
  → highpass 80 Hz (DC/rumble)
  → squelch gate GainNode (0/1, click-free ramps)
  → limiter (DynamicsCompressor)
  → MediaStreamAudioDestination → WebRTC audio track
        ↘ analyser for squelch/meter
        ↘ optional local monitor gain → speakers (off by default)
```

- Asking for `echoCancellation:false, noiseSuppression:false, autoGainControl:false`
  is important for discriminator audio.
- Device change rebuilds the graph and `sender.replaceTrack()` — no renegotiation.
- Separate audio context for client→radio playback, routed with `setSinkId` to the
  selected output device when supported.

### Noise squelch / detector (the direct-discriminator problem)

- Poll an `AnalyserNode` (2048 FFT) ~25×/s.
- Time-domain RMS in dBFS plus spectral flatness over the voice band.
- **Auto mode:** adaptively track the noise floor when the gate is closed (fast down,
  very slow up), open when `level > floor + threshold` (default +3 dB), close with
  hysteresis (~2 dB) and ~250 ms hold. This adapts to discriminator noise level.
  Defaults: relearn off/drift only, noise-like relearn 40 %, post-PTT hold 0.25 s.
- **Manual mode:** absolute dBFS threshold with the same hysteresis/hold. Tooltip:
  "great for squelched audio inputs with some constant low noise".
- **Inverse mode (default):** absolute dBFS threshold where the gate opens while the
  input is **below** it. For discriminators that are loudest with no carrier and go
  quiet on a signal; default threshold **-12 dBFS**. Tooltip: "great for FM direct
  discriminator output". Level only — no floor learning, flatness or hold — with 2 dB
  closing hysteresis, so it reacts on the next 20 ms tick. Floor/relearn controls are
  hidden in this mode.
- Gate ramps: user-adjustable attack (1–50 ms, default 50 ms) and release
  (10–300 ms, default 10 ms), click-free but deliberately quick. They shape the
  gate after the detector decision; the optional look-ahead delay line is separate
  (default 40 ms closed and open).
- UI meter shows level, learned floor, SNR, threshold marker; OPEN/MUTED pill;
  "Relearn noise floor" button. A disable toggle passes audio untouched.
- Pure controller is unit-tested; no dependency on Web Audio in tests.

### Client RX chain

```
remote track → source → analyser → volume → limiter → output
                          ↘ RX level ring
```

- No receive filters or NR: the station's receiver band-pass (and squelch) already
  decides what is sent, so a second client-side filter only added latency and a
  control to explain. `client.filter`/`client.nr` keys are ignored if still stored.
- Output device via `AudioContext.setSinkId` when supported; otherwise system route.
- AudioContext created/resumed inside the Connect tap (mobile autoplay rules).

### Client TX chain

```
getUserMedia(mic; AGC off, NS+EC on)
  → highpass 100 Hz → compressor/limiter → mic gain → MediaStreamDestination → PC
```

- Track starts `enabled:false`; enabled only between PTT down and PTT up. Released on
  page hide, disconnect, pointer cancel, keyboard blur.
- Mic gain 0–200 %, fixed mic high-pass, limiter to avoid clipping.

---

## 8. Serial PTT

- Web Serial in Chromium desktop; secure context required (Cloudflare HTTPS is fine).
- User gesture → `navigator.serial.requestPort()`; remember VID/PID + settings;
  `getPorts()` lets a later Connect press reuse the previously granted port.
- Open at configurable baud (default 9600; irrelevant to control lines but required).
- After open, immediately set unkeyed state; then key/unkey with
  `port.setSignals({ requestToSend, dataTerminalReady })`.
- Default: both RTS + DTR asserted; each line can be unchecked. `invert` flips the
  asserted level for active-low interfaces.
- No writes, no text commands, no CAT.
- Cleanup: unkey then close on disconnect/end session/page hide; errors unkey and
  surface in the UI. Keying is centralized by the station (remote PTT OR test PTT)
  so the two inputs cannot fight.

---

## 9. UX notes

- Design language (AntiSlopUI, 2026-12-14): Bricolage Grotesque headings, Inter
  body, weights 400/500/600, type scale 12/14/16/20/25/31/39 px, radii 2/6/8/12 px.
  One accent (teal `#0f766e` light / `#2dd4bf` dark); red only for transmit and
  errors. Light tokens are the default, dark overrides under
  `:root[data-theme='dark']`. All text pairs ≥ 4.5:1 and control boundaries ≥ 3:1
  in both themes. No gradients, glows, glass, pills, uppercase eyebrows or pulsing.
- Status badges carry text plus a shape-coded dot (hollow idle, solid live/warn,
  diamond error), so colour is never the only signal.
- Station is a 1600 px console: three columns at ≥1281 px (Session · Radio audio ·
  PTT interface + Client audio), two at 901–1280 px, one below. The receiver meter
  is the dominant element: level, floor and threshold markers on a dBFS scale, and
  numeric floor/threshold/SNR/flatness. At 1920×1080 neither the page nor any panel
  scrolls. Detection and timing live in a dialog.
- Home is a 72 rem page: headline, a signal-path diagram (phone → station computer
  → radio, server off the audio path) and a full-bleed "What each side needs" band.
- Client is full-screen on phones and a 36 rem column on desktop. The PTT is a
  full-width slab (solid red while transmitting, no transition so the state is never
  stale) with the RX meter above it; Volume and Mic gain sit in a card pinned below.
- Station uses a 14 px base, client and home 16 px; controls ≥ 40 px. Native sliders
  and checkboxes are tinted with `accent-color`; meters animate with
  `transform: scaleX()` only. No `innerHTML` (icons are parsed with `DOMParser`).
- Range controls are a header row (label + fixed-width readout) over a full-width
  track, so the thumb never moves under the finger during a value change.
- Client control screen only appears after a successful tap-to-connect, which also
  satisfies audio/mic gesture requirements.
- Every disabled PTT explains why ("Radio PTT not ready", "Reconnecting…").
- Persist: volume, mic gain, device IDs, serial settings, squelch mode and
  thresholds, station name, optional public base URL. Old filter/NR keys are left
  inert in storage rather than migrated.
- Respect `prefers-reduced-motion`; visible focus states; keyboard hold on Space/Enter.
- Toasts for copy success, serial errors, PTT rejection, host ended.

---

## 10. Security & privacy

- Link secrecy = 128-bit room token; no login. Anyone with the link can join if the
  station is live. User explicitly chose this; README states it clearly.
- No server-side audio, recording, or persistence of sessions.
- Same-origin WS upgrade check, room token validation, payload cap, rate limit.
- WebRTC exposes candidate IP addresses to the peer (normal P2P); optional TURN
  relays media when direct fails but is not configured relay-only. Documented honestly.
- CSP, `nosniff`, referrer policy, permissions policy; no third-party scripts,
  remote fonts, or CDNs. Bricolage Grotesque and Inter are self-hosted; QR is
  generated locally.
- TURN credentials via env are exposed to clients through `/api/rtc` (they must be,
  to connect); use restricted/ephemeral TURN credentials. Documented.

---

## 11. Configuration / deployment

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` (`8091` in Docker) | HTTP listen port |
| `HOST` | `0.0.0.0` | bind address |
| `TLS_CERT` / `TLS_KEY` | unset | optional direct HTTPS (otherwise plain HTTP behind Cloudflare/proxy) |
| `ICE_SERVERS` | built-in STUN | JSON array of RTCIceServer objects |
| `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` | unset | convenience TURN config, appended to the ICE list |
| `DISABLE_STUN` | unset | set to `1` to send no default STUN servers |

Cloudflare: proxied DNS record → origin port, WebSockets enabled automatically;
`/ws`, `/api/rtc`, `/healthz` all same origin. Origin traffic can be HTTP; Cloudflare
terminates TLS. Never expose the origin port publicly without a firewall.

---

## 12. Verification plan

1. `npm run typecheck`, unit tests, production build.
2. Start server; curl `/healthz`, `/api/rtc`, SPA routes, asset caching, 404 for
   missing assets.
3. Docker build + run, health check on port 8091, HTTP smoke.
4. Playwright with Chromium fake media and theme switching:
   - Landing renders both modes.
   - Mocked Web Serial: connect, key with DTR/RTS, invert, cleanup.
   - Station start → QR/link appears, WS hosted.
   - Client join → WebRTC connects, audio tracks present, status arrives.
   - PTT down/up → serial `setSignals` calls; release/cleanup unkeys.
   - Mobile viewport screenshots reviewed.
5. Visual screenshot review with `read_image` in both themes.
6. Check console errors, network failures, CSP violations.
7. Confirm no accidental audio proxying in code (server has no media handling).
8. Commit, push to `origin/main` (gh authenticated as fluoroom).

---

## 13. Implementation checklist

- [x] Decisions captured and documented
- [x] PROJECT_STATE.md + README.md
- [x] Scaffold package, Vite, TS, server, dev script
- [x] Server: static files, SPA fallback, headers, health, RTC config
- [x] Server: room registry + WS signaling + tests
- [x] Shared: router, DOM helpers, icons, storage, toast, signaling WS client
- [x] Station: serial PTT + mocked-port test path
- [x] Station: audio graph, device switching, playback sink, monitor
- [x] Station: squelch detector/controller + UI meter + unit tests
- [x] Station: WebRTC host, data channel, QR/link, session lifecycle
- [x] Station: full styles + responsive layout
- [x] Client: audio graphs, volume/mic gain (filters/NR removed 2026-12-12)
- [x] Client: WebRTC guest, PTT safety, reconnect, settings, status UI
- [x] Client: mobile-first styles + polish
- [x] Landing page + manifest/favicon
- [x] Unit tests green, typecheck green, build green
- [x] Playwright installed; e2e smoke green; screenshots reviewed
- [x] README finalized with real commands and test instructions
- [x] Auto/Dark/Light theme system, OS listener, pre-paint bootstrap
- [x] Light palette and theme controls on every screen
- [x] Dockerfile + docker-compose on port 8091
- [x] Docker image built, run, health-checked, and browser-smoke-tested
- [x] Commit + push v1.1.0 (`1ae679e`)
- [x] Final report for the user (callsign still needed, Cloudflare/TURN/Docker notes)

---

## 14. Build result / verification log

Run on 2026-12-12 (America/Buenos_Aires):

- `npm run typecheck` — clean.
- `npm test` — **55 unit tests passing** (squelch math/adaptation/hold/manual/
  inverse, gate attack/release envelope, closed/open look-ahead selection, PTT pre-roll
  snapping/clamping, Opus DTX SDP, spectral
  flatness, Opus bitrate, room validation/lifecycle/signaling/cleanup, Spanish
  translation coverage and placeholder integrity).
- `npm run build` — Vite production build, ~302 kB JS / ~29.4 kB CSS before gzip.
- `npm run test:e2e` — **11 Playwright tests passing**:
  1. Spanish browser gets `lang="es"` and Spanish home/station/client copy;
  2. no horizontal scroll on home/station/client at 360/390/768/1440;
  3. station at 1920×1080 has no page or panel scroll after audio/serial start;
  4. RX closed/open look-ahead and PTT pre-roll are independent and persist;
  5. DTX defaults to on, can be disabled, and persists across reload;
  6. landing + client link-entry screens render;
  7. station starts audio and QR, fake serial connects, client joins over WebRTC,
     PTT keys both RTS+DTR, audio levels move in both directions, release unkeys,
     inverse squelch swaps the threshold/floor UI, sliders keep their width while
     the value changes, end session closes serial and disables client PTT;
  8. client PTT stays disabled/“PTT offline” until station serial is connected;
  9. expired room link produces a friendly offline error;
  10. Auto/Dark/Light theme switch, persistence, and live OS changes;
  11. two clients share the room, hear each other, and key one at a time.
- Docker image (`node:22-alpine`, multi-stage) built, run as non-root on **8091**,
  health status reached `healthy`, `/healthz`, `/api/rtc`, SPA, hashed assets,
  `theme-init.js`, and browser theme switching all verified with zero console errors.
- A missing/unreadable static file no longer crashes the server (found while testing
  Docker file ownership; static streaming errors are handled).
- Dev mode verified: Vite `:5173`, signaling `:8787`, `/api`, `/healthz`,
  and `/ws` proxying all work.
- Server smoke tested for `/healthz`, `/api/rtc`, SPA fallback, missing asset 404,
  CSP/security headers, and API no-store.
- Remote-audio decode: Chromium (headless, and some Linux/audio-service builds)
  delivers RTP for a remote track but never decodes it into Web Audio, so
  `createMediaStreamSource(remote)` stays silent while PTT/data still works. The app
  now attaches every remote stream to a hidden, inaudible (`volume = 0.0001`) `<audio>`
  element (`src/lib/audio/remote-audio.ts`), which forces decoding. Verified by
  running the e2e audio assertions with the old test-only priming removed.
- Squelch attack: flatness is read with **no analyser smoothing** and the controller
  ticks every **20 ms**. The gate opens on a level threshold, a fast level attack
  (instant level, +1 dB margin) or a flatness collapse to a tonal spectrum (2-frame
  debounce), which is what catches FM quieting where speech sits below the learned
  floor. A configurable look-ahead delay (`lookaheadMs`, default **40 ms**, Off/40/
  80/120) sits between the detector tap and the gate, so
  the first syllable is inside an already-open gate; it is bypassed when squelch is
  off. The gate holds while the input stays tonal and re-anchors after **300 ms** of
  noise, halving the previous noise tail.
- Squelch relearn: the floor is re-anchored to a **slow** noise average while muted,
  every `relearnSeconds` (default **0 / drift only**; 0.25 s is offered) and only
  while flatness says the input is noise (`flatnessRelearn`, default **0.4**). The slow average plus a
  200 ms noise-stability window stop the floor from chasing a signal onset; when the
  gate is open on sustained noise, the floor and the slow tracker are both re-anchored
  so it closes and stays closed. Defaults are tuned: auto threshold **+3 dB**.
  Unit-tested, including the onset, tonal-onset and noise-tail cases.
- Inverse squelch: a third mode opens while the level is **below** an absolute
  threshold. Direct-discriminator outputs can be loudest with no carrier, so the
  usual polarity is wrong for them; level sampling is also faster than flatness and
  the floor state machine. Default mode and threshold **-12 dBFS**, range -60..0,
  2 dB hysteresis, no hold and no floor learning. UI: "Inverse — receive below level";
  the threshold slider becomes "Receive below level", and the
  relearn/PTT-hold/floor controls are hidden. Unit-tested for open/close polarity,
  hysteresis, instant reaction and clean mode switching.
- PTT floor hold: `SquelchController.setKeyed()` pauses floor tracking while the
  station is keyed and for `pttHoldSeconds` after unkey (options 0/0.1/0.25/0.5/1 s,
  default 0.25 s), wired from `syncKeying()` so TX desense/leakage is never learned.
  Selectable in the squelch panel ("Hold floor after PTT"), persisted with the rest
  of `station.squelch`. Unit-tested.
- Receiver band-pass: the station input now runs
  `source → high-pass (20–500 Hz, default 100 Hz) → low-pass (1–12 kHz, default
  3.5 kHz) → squelch gate → limiter` (the 12 kHz ceiling is the 24 kHz graph Nyquist). Both cutoffs are live, persisted
  (`station.inputFilters`) and the squelch detector taps the low-pass output, so
  metering and thresholds follow what is encoded. Covered by an e2e assertion on the
  controls and summary text.
- Sample rate: every `AudioContext` is created through
  `createVoiceAudioContext()` at **24 kHz** (`VOICE_SAMPLE_RATE`), with a fallback to
  the device default if the browser refuses. The WebRTC track is 24 kHz, but Opus
  keeps its 48 kHz RTP clock — the graph rate is not the wire rate. The squelch FFT
  size scales (2048 at ≥32 kHz, 1024 at 24 kHz) to keep the ~43 ms analysis window.
  Verified in Chromium: all three contexts report 24000.
- Client entry: `/client` now defaults to a **camera QR scanner** (jsQR on
  downscaled frames, so it also works on Linux/Windows Chrome where the Barcode
  Detection API is missing), with the manual link field directly below. The page
  auto-starts the camera, falls back to a "Use camera" retry plus an explanatory
  message, and stops the stream on unmount/navigation. Server
  `Permissions-Policy` now allows `camera=(self)`. Covered by the entry e2e
  assertions.
- Opus bitrate / DTX: `OPUS_BITRATE_OPTIONS_KBPS` (12–64) and
  `DEFAULT_OPUS_BITRATE_KBPS = 32` in `src/lib/audio/bitrate.ts`, persisted in
  `audio.opusBitrateKbps`. `tuneOpusSdp()` adds/replaces `maxaveragebitrate` **and**
  `usedtx=<0|1>` on the Opus fmtp line of the local offer and answer. DTX is
  configurable per uplink (`audio.opusDtx`, default **on**): **Station DTX** in the
  station's Client audio panel, **My DTX** in client settings. It is negotiated at
  connection time, so changing it applies on the next connect; RTP/ICE never
  renegotiate. Chromium loopback measurement over 6 s of digital silence:
  **10,500 bytes / 303 packets without DTX vs 504 bytes / 31 packets with DTX**.
  Comfort-noise/keepalive packets remain, so silence is cheap but not zero. Covered
  by unit SDP tests and a persistence e2e.
- Multi-client rooms: the registry holds a guest map with per-guest ids; the host
  addresses signaling with `to`, guests are tagged with `from`. The station keeps one
  `PeerLink` and one `ClientMix` per client, mixes the radio plus every *other*
  client's microphone track into each peer's outbound track, and only one client may
  hold PTT at a time (others get `ptt-ack ok:false`). Covered by a two-client e2e test
  (join, both hear each other, sequential PTT).
- Keying: PTT press forces the key immediately (`want = remotePtt || streamKeyed ||
  testPtt`), so the talker slot and the radio are reserved without waiting for audio.
  Release defers the unkey while `streamKeyed` is true: `StationPlayback` exposes a
  pre-roll tap (`inputLevelDb()`, configurable PTT pre-roll, default 120 ms, before
  the key gate) and `vadTick` (40 ms) keeps the key up until the inbound stream has
  been silent for 12 ticks (~0.5 s), so the delayed tail is transmitted in full.
  Fixes both the early unkey and the clipped tail on high-jitter links. The pre-roll
  is independent of the closed/open look-aheads; all three persist separately
  (`station.pttPreRollMs`, `station.squelch.lookaheadMs`,
  `station.squelch.openLookaheadMs`) and are covered by e2e. The Detection and timing
  controls open in a dialog so the station still fits 1080p without scroll.
- AntiSlopUI redesign (2026-12-14, latest; replaces the 2026-12-12 Material skin):
  see §9 for the design language. Verified with 11 Playwright tests, the skill's
  `scripts/audit.py` (0 violations), 80 renders (5 pages × en/es × light/dark ×
  375/768/1024/1440: no overflow, clipping or console errors; two families, three
  weights, scale sizes only), 28 contrast pairs per theme from computed tokens, and
  a labels/landmarks check (one visible `main` and `h1` per page, no unlabelled
  controls, dialogs close on Escape).
- Viewport fit: the station is a 1600 px console; at 1920×1080 the page and every
  panel have zero overflow (Playwright asserts `scrollHeight` and panel scroll), and
  home and the client entry page fit without scrolling too.
- Range controls keep the fixed-width readout over a full-width track, fixing the
  resize/feedback loop reported earlier.
- Localization: `src/lib/i18n.ts` + `src/lib/i18n-es.ts`. Language is detected from
  `?lang=es|en`, then the persisted `prl:lang` choice, then `navigator.languages`
  (Spanish if any starts with `es`, otherwise English). A compact EN/ES selector
  sits left of the theme selector everywhere the theme control appears; picking a
  language stores it and reloads, clearing any `?lang=` override. `<html lang>`,
  titles and descriptions are updated. All pages, status messages, errors, toasts and aria labels go through
  `t()`, and `tests/i18n.test.ts` fails if a `t()` literal has no Spanish entry or
  if placeholders differ.
- Bug and localization pass (2026-12-14): serial open/keying failures were toasted
  twice and a cancelled port picker showed an English error; `SerialPtt` now reports
  each failure once through its status callback (localized busy / already-open /
  blocked messages) and throws `SerialReportedError`, and a cancel is silent. The
  serial Error badge was overwritten by "Off" immediately; it now sticks until the
  next attempt. PTT refusals sent to clients are English source strings
  (`untranslated()`) so each client translates them in its own language. Remaining
  hard-coded English (serial and squelch badges, latency readout, baud, audio-device
  and serial errors, default station name) goes through `t()`; dead `relativeTime`
  removed. Spanish layouts overflowed 1080p (home by 78 px, live station by 54 px);
  the home grid/spacing and the station columns were rebalanced (Monitor moved to
  Radio audio) and the 1920×1080 e2e test now runs in English and Spanish. The i18n
  test also checks `plural()` and `untranslated()` literals.
- Client filters removed: no Off/Voice/Narrow/CW presets and no NR expander in the
  UI or audio graph. The client keeps Volume and Mic gain only; old
  `client.filter`/`client.nr` storage keys are inert.
- Muting: while keyed, the station mutes the radio RX stream to clients
  (`StationInput.setStreamMuted`, monitor unaffected); a client always mutes its own
  receive chain while holding PTT (`ClientAudio.setTransmitting`).
- Serial-unplug handling: Web Serial `disconnect` event releases PTT state and
  surfaces the error.
- No browser console errors or CSP violations in the e2e runs.
- Published to `https://github.com/fluoroom/private-radio-link` on `main`
  (v1.0.0 at `3f84ab9`, v1.1.0 at `1ae679e`). v1.1.0 adds Auto/Dark/Light
  theming and Docker packaging on port 8091.

### Known limitations

- One talker at a time (other clients get a busy reply while PTT is held).
- iOS Safari cannot select output devices; it uses the system route.
- Direct P2P can fail on hard carrier NATs; optional TURN is required there.
- The station page has no password; link secrecy is the access model.
- No recording, history, multiple rooms per station, or CAT control.

## 15. Assumptions / open items

- User did not supply a callsign; UI exposes an editable station name (persisted
  locally, default `My Station`). They can set it on first run or on the wake-up pass.
- Domain is unknown; QR/link use `location.origin` with an optional override, so the
  station page should be opened via the public HTTPS URL.
- Cloudflare is configured by the user outside this repo. README explains WebSocket
  and origin requirements, not their DNS/tunnel specifics.
- Cellular↔home P2P may require TURN; it is optional and off by default, with docs.
- Browser support target: current Chrome/Edge desktop for station (Web Serial),
  current Chrome/Safari/Firefox for client (WebRTC + Web Audio). iOS Safari cannot
  select output devices; it uses the system route.
- `qrcode` and `jsqr` are the runtime browser dependencies; `ws` is the only server
  runtime dependency. Dev: vite, typescript, vitest, Playwright, types.
- Deliverable paths: `/station` (station), `/c/<room>` and `/client` (client),
  `/` (mode chooser), `/healthz`, `/api/rtc`, `/ws` (signaling).
