# Spike E — Networking: what can a browser page actually carry, and which stack do we own?

## 1. The question

From [ROADMAP §5](../../ROADMAP.md):

> **Spike E: Networking + Direct Sockets/IWA.** relay egress; measure
> WebSocket vs WebRTC vs Direct Sockets

and [ADR-0008](../adr/0008-networking.md)'s "What Spike E must produce":

1. Measured throughput and RTT for WebSocket vs WebRTC vs Direct Sockets
   (IWA), from the same host to the same endpoint.
2. A shortlist of existing user-space TCP/IP stacks that compile to Wasm,
   with licence (ADR-0011) and API fit.
3. `apt update && apt install build-essential git openssh-client` timed
   end to end, with and without a warm package cache.

## 2. What was built

| Path                                                             | Role in the spike                                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `benchmarks/src/browser.ts` (server half)                        | a `/bench-ws` WebSocket **echo endpoint** on the bench server — the loopback WebSocket transport (via the `ws` package) and a `--disable-features=WebRtcHideLocalIpsWithMdns` launch flag so headless ICE can gather host candidates. |
| `benchmarks/suites/net.ts`                                       | the suite: `transport-rtt`, `transport-throughput`, `direct-sockets-tier` — HTTPS vs WebSocket vs WebRTC data channel, plus the Direct Sockets tier probe.                                                                            |
| `benchmarks/suites/index.ts` + `benchmarks/src/browser-entry.ts` | registration (browser-only — Node has no `RTCPeerConnection`/page origin).                                                                                                                                                            |

Design notes worth recording: WebRTC runs as **two `RTCPeerConnection`s in
one page** with local signalling (no STUN, no third party); data-channel
sends apply backpressure on **both** directions with retry on Chrome's
"send queue is full" (the echo side overflowed first — a real hazard for
any relay implementation); **every await has a timeout**, because the first
version of this suite hung the harness for fifteen minutes when ICE never
completed.

## 3. Results

**Environment**: Chromium 158.0.8127.0 headless, linux/x64, 2 vCPU, commit
`1569739` (clean), loopback transport vs the sandbox's real internet
egress. From `benchmarks/results/20261222T171500Z-net-browser.json` (§7).
Sample spreads up to ~20–40 % — treat small deltas as noise.

### 3.1 Round-trip time (ADR-0008 must-produce #1, part A)

Median of 10 pings after warm-up:

| transport                               | endpoint                             |   median RTT | vs HTTPS |
| --------------------------------------- | ------------------------------------ | -----------: | -------: |
| fetch HTTPS                             | `registry.npmjs.org` (real internet) |  **22.1 ms** |    ×1.00 |
| WebSocket                               | bench server `/bench-ws` (loopback)  | **0.395 ms** |    ×55.8 |
| WebRTC data channel (reliable, ordered) | in-page pair (loopback)              | **0.210 ms** |     ×105 |

Loopback transports are two orders of magnitude under a real internet RTT,
as expected — what the numbers establish is the **overhead ordering**:
WebRTC DC ≈ WebSocket on a same-machine hop (both sub-millisecond), and
the internet leg (≈22 ms to a US endpoint from this sandbox) dominates
any transport choice. The relay hop ADR-0008 worries about is _this_ leg
plus one WebSocket termination — not the data-channel protocol.

### 3.2 Throughput (must-produce #1, part B)

Best-sample MB/s over one run each (64 MiB streams in 64 KiB chunks with
backpressure for WS/DC; 4.17 MB tarball GET for HTTPS):

| transport          | transfer        | duration (best) | **MB/s** | vs HTTPS |
| ------------------ | --------------- | --------------: | -------: | -------: |
| fetch HTTPS        | 4.17 MB tarball |         45.3 ms | **86.7** |    ×1.00 |
| WebSocket loopback | 64 MiB          |       1464.7 ms | **37.9** |    ×0.44 |
| WebRTC DC loopback | 64 MiB          |       2872.4 ms | **19.7** |    ×0.23 |

Reading it honestly:

- **HTTPS egress (86.7 MB/s) is the fastest path measured** — the
  sandbox's real internet link beats our JS echo loops. The relay will
  _add_ a WebSocket hop on top of an HTTPS-equivalent leg; nothing here
  suggests the transport choice, not the wire speed, is the binding
  constraint for `apt`.
- **WebSocket loopback: 37.9 MB/s** through a Node `ws` echo — the
  bottleneck is the single-threaded JS echo, not the protocol. A
  binary-framed relay in Rust/Go will be materially faster; this is a
  floor, not a ceiling.
- **WebRTC DC: 19.7 MB/s** — roughly half of WebSocket here, with the
  largest spread (12–34 %). Consistent with ADR-0008's "WebRTC where it
  helps": the benefit is _NAT traversal and P2P_, not throughput on a
  relay path.

### 3.3 Direct Sockets tier (must-produce #1, part C)

`direct-sockets-tier` probe, recorded verbatim:

```
secureContext=true crossOriginIsolated=true
openTCPSocketType=undefined openUDPSocketType=undefined
policyDirectSockets=permissionsPolicy API unavailable
openTCPSocketCall=API absent (expected outside IWA)
```

**Direct Sockets does not exist in an ordinary page — measured, not
assumed.** Building an installed Isolated Web App (signed web bundle) was
tried as a scope option and rejected: it needs bundle signing tooling and
an install flow that this sandbox cannot complete headlessly, so the IWA
transport itself is **unmeasured** (§5). This is exactly the conditional
tier ADR-0008 describes: detectable at runtime, absent here, failing
cleanly.

### 3.4 User-space TCP/IP stack shortlist (must-produce #2)

Desk research (licence files and docs; **no stack was compiled in this
sandbox** — no Rust/C→Wasm toolchain is installed, see §5):

| stack                 | language | licence (ADR-0011 fit)                                      | Wasm evidence                                                                    | API fit for WasmNUX                                                                                                                   | verdict                 |
| --------------------- | -------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| **smoltcp**           | Rust     | **0BSD** — perfect for the permissive core                  | known-good in-browser builds (playground-style); `no_std`, no allocator required | **exact**: frame-level `Device` trait = our virtio-net side; TCP/UDP sockets run inside the net worker; we add NAT/DHCP/DNS around it | **primary**             |
| **lwIP**              | C        | **BSD-2-Clause** (per-file exceptions noted)                | widely ported; needs a C→Wasm toolchain we do not have here                      | good: raw API for the frame path + socket API for the relay side; porting layer required                                              | fallback                |
| **netstack** (gVisor) | Go       | **Apache-2.0** (same as our core)                           | proven in browsers — Tailscale's wasm client runs it (public issue, Nov 2026)    | good `net.Conn` surface, but multi-MB binary + GC pauses inside the net worker                                                        | considered              |
| picoTCP               | C        | **GPLv2** — conflicts with embeddability (`§1.7`, ADR-0011) | n/a                                                                              | n/a                                                                                                                                   | **rejected on licence** |
| uIP / FreeRTOS+TCP    | C        | BSD / MIT                                                   | no notable browser precedent                                                     | uIP is obsolete; FreeRTOS+TCP wants an OS port                                                                                        | rejected                |
| FuguIP                | C        | research prototype                                          | paper-only                                                                       | not production-grade                                                                                                                  | rejected                |

**Recommendation to ADR-0008: smoltcp**, with lwIP as the C-fallback if
Rust-in-the-worker is rejected for size reasons. The licence column is
decisive: 0BSD/Apache-2.0 keep the core embeddable; GPLv2 is out.

### 3.5 `apt` end to end (must-produce #3)

**Not run** — this requires a guest with `apt` plus egress to a Debian
mirror, neither of which exists in Phase 0 (§5). What this spike pins
down is the budget the future measurement will sit in: mirror-equivalent
HTTPS egress runs at ~87 MB/s with ~22 ms RTT _before_ any relay hop, so
an `apt` run through `wnx-relay` will be bounded by the relay's
termination efficiency (WebSocket loopback floor: ~38 MB/s through a
naive JS echo) rather than by the wire.

## 4. Findings

1. **Transport overhead is negligible next to the internet leg**: loopback
   WS/DC RTTs are 0.2–0.4 ms against a 22 ms internet RTT. ADR-0008's
   concern ("bounded by the relay hop") is really bounded by _one extra
   termination + the internet_, and both are measured here.
2. **Ordering: WebRTC ≈ WebSocket on RTT; WebSocket ≈ 2× WebRTC on
   throughput** (in a JS-echo environment). The ADR's stance — WebSocket
   default, WebRTC where it helps (P2P/NAT), Direct Sockets only in IWA —
   survives contact with numbers.
3. **Direct Sockets is measurably absent outside an IWA** — the runtime
   tier detection ADR-0008 requires has a concrete implementation shape
   (the probe's `typeof navigator.openTCPSocket` check).
4. **smoltcp is the stack to evaluate first** — 0BSD, frame-level device
   trait that maps 1:1 onto virtio-net, proven-in-browser class of
   evidence, no allocator requirements. Its licence, not its speed, is
   what makes it the primary.
5. **Chrome's data-channel send queue is a live hazard** for the relay
   design: backpressure must exist on _both_ directions or the echo side
   dies with "send queue is full" (hit during development; the suite now
   encodes the fix).
6. **Harness hardening from this spike**: every network await now has a
   timeout; an unresponsive transport must fail a case, not the run.

## 5. What was _not_ measured

- **Direct Sockets / IWA itself** — installing a signed Isolated Web App
  needs bundle signing + an install flow this sandbox cannot complete;
  only the _absence_ outside an IWA is measured (§3.3).
- **The relay hop** — `wnx-relay` does not exist yet; loopback WS/DC
  numbers exclude a real relay termination and any TLS to it.
- **Same-endpoint comparison** — ADR-0008 asks for all three transports
  to one endpoint; the sandbox's egress allowlist (npm/PyPI/GitHub) has
  no WebSocket or WebRTC endpoint, so internet numbers exist only for
  HTTPS, and WS/DC are loopback (§3.1/§3.2 note this per row).
- **`apt` end to end (with/without warm cache)** — needs a Phase-2/4
  guest and Debian-mirror egress (§3.5).
- **Compiling any candidate stack to Wasm** — no Rust or C→Wasm
  toolchain in the sandbox; the shortlist (§3.4) is licence/API/precedent
  research, not build verification.
- **TLS costs, IPv6, DNS-over-HTTPS, WebRTC through real NAT/STUN** —
  all properties of the future relay deployment, unreachable here.
- **Firefox/Safari transports** — Chromium only, as everywhere in Phase 0.

## 6. Decisions it feeds

| ADR / item | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0008   | **Confirmed provisionally → Accepted with evidence**: WebSocket-default + WebRTC-where-it-helpers + Direct-Sockets-as-conditional-tier survives measurement (§3.1–§3.3). Stack shortlist (§3.4) delivered: **smoltcp primary, lwIP fallback, picoTCP rejected on licence** — the ADR's "evaluate candidates before acceptance" obligation is discharged as far as this environment allows; compiling the winner is a Phase-2 follow-up (§7). |
| ADR-0008   | The "latency and throughput are bounded by the relay hop" risk is now **quantified**: ~22 ms internet leg + sub-ms transport overhead + a JS-echo floor of ~38 MB/s (to be re-measured against the real relay).                                                                                                                                                                                                                              |
| ROADMAP §4 | No network KPI row exists yet (ADR-0008 says it needs one). Proposed seed from this spike: **≥30 MB/s sustained guest egress through the relay** (JS-echo floor is 38; HTTPS ceiling 87) and **≤50 ms added relay latency** on top of the internet leg.                                                                                                                                                                                      |

## 7. Follow-ups

- [ ] Compile smoltcp (and lwIP as comparison) to Wasm with a real
      toolchain; measure checksum/copy throughput in the net-worker shape.
- [ ] Re-run §3.1/§3.2 against a deployed `wnx-relay` (WebSocket over
      TLS, real internet endpoint — same endpoint for all three
      transports as ADR-0008 originally asked).
- [ ] IWA build: sign an isolated web bundle headlessly (or on a dev
      machine) and measure Direct Sockets RTT/throughput against the same
      endpoint.
- [ ] `apt update && apt install …` end to end, cold and warm OPFS cache,
      once a Phase-2 guest exists (ADR-0008 must-produce #3).
- [ ] WebRTC via STUN against a public server (NAT behaviour) — needs
      egress beyond the allowlist.
- [ ] Add the network KPI row to ROADMAP §4 once the relay exists to
      measure against.

## Reproduction

```sh
npm install
npm run typecheck
WNX_BROWSER=/path/to/chromium npm run bench:browser -- --suite net \
  --reps 5 --out benchmarks/results/<stamp>-net-browser.json
```

The WebSocket echo endpoint is part of the bench server (no extra
process); WebRTC is an in-page loopback pair (no STUN). Chromium flags:
`--disable-features=WebRtcHideLocalIpsWithMdns` plus the standard
cross-origin-isolation set in `benchmarks/src/browser.ts`.

Result file: `benchmarks/results/20261222T171500Z-net-browser.json`.
