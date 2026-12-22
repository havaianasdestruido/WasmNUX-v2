# Spike E: Network — relay transport and the stack question

**Status: GO for the transport, stack choice recommended pending Phase 1
integration.** The three transports ADR-0008 weighs are measured from the
same host to the same endpoint: **WebSocket through `wnx-relay` moves
8 MiB at 67.9 MB/s with a 387 µs round trip; a WebRTC data channel loops
back at 310 µs but 31.8 MB/s** (SCTP backpressure, high variance); Direct
Sockets is absent outside an Isolated Web App exactly as the ADR predicts
(`tcp=0 udp=0`). The user-space TCP/IP stack shortlist — smoltcp, lwIP,
gVisor netstack — is below with licences and Wasm precedents; **smoltcp
(0BSD/MIT/Apache-2.0, proven in-browser, no-alloc) is the recommended
primary**. The ADR's third deliverable, a timed `apt` end to end, needs a
guest OS and is Phase 1.

- Date: 2026-12-20
- Commit: `3bcea6f` (branch `arena/c873613f-wasmnux-v2`, rebuilt history —
  see §7)
- Host: Node 22.22.3 relay on 127.0.0.1; client in Headless Chrome
  158.0.8127.0 (linux/x64, 2 vCPUs, 3.9 GB), `crossOriginIsolated: true`
- Code: `relay/src/{index,ws}.ts`, `relay/test/ws.test.ts`,
  `benchmarks/suites/network.ts`, `benchmarks/src/browser.ts` (relay
  lifecycle, ICE flags)
- Tests: full suite 518 passed / 32 files (incl. 5 relay tests)
- Benchmarks: `benchmarks/results/20261220T160500Z-935b43d-network.json`
  (every number below comes from that file)

---

## 1. The question

ROADMAP §5 Phase 0, Spike E: _"User-space stack + relay; Direct Sockets in
an Isolated Web App"_, against ADR-0008's "What Spike E must produce":

1. Measured throughput and RTT for WebSocket vs WebRTC vs Direct Sockets
   (IWA), same host to same endpoint. → §3
2. A shortlist of user-space TCP/IP stacks that compile to Wasm, with
   licence (ADR-0011) and API fit. → §4
3. `apt update && apt install …` timed end to end, warm vs cold cache. →
   Phase 1 (no guest OS yet) — §5

## 2. What was built

- **`wnx-relay` Phase-0 implementation** (`relay/src/`): a zero-dependency
  RFC 6455 WebSocket server (handshake, masked frames, fragmentation,
  ping/pong, close — hand-rolled per ADR-0008's self-hosting requirement)
  with two protocol modes the benchmark needs: **echo** (the RTT shape a
  tunneled connection pays) and **SINK/FLUSH** (count bytes for one-way
  throughput). `startRelay()` binds an ephemeral port; the browser runner
  starts one per run and hands the page `?relay=ws://127.0.0.1:<port>`.
  The relay is _transport only_ in Phase 0 — the end-to-end encryption
  that makes it untrusted-safe (ADR-0008) is a follow-up (§7).
- **Suite `network`** (`benchmarks/suites/network.ts`, spike `E`,
  browser-only): `transport-rtt` (100 sequential ping/pongs),
  `transport-throughput` (8 MiB in 64 KiB chunks, one-way), and
  `direct-sockets` (availability probe — the IWA-only API that `wnx
doctor` will report on). WebRTC runs as a loopback pair of
  `RTCPeerConnection`s inside the page: same host, same network stack,
  no relay involved in the data path (its signalling would be the relay's
  job, ADR-0008).
- **Browser-runner fixes the measurements forced**: ICE candidates
  queued toward the _peer_ (not the local pc) and flushed after the
  remote description; data channels created on the offerer with the
  answerer echoing (datachannels do not loop back); `--disable-features=
WebRtcHideLocalIpsWithMdns` + `--allow-loopback-in-peer-connection`
  for this sandbox's link-local-only network; per-step timeouts so a
  failed ICE fails the run in seconds, not forever; relay closed on every
  exit path (an unclosed server handle kept a failed run alive for
  minutes); page port defaults to ephemeral (a fixed 8420 collided with
  leftovers).

## 3. Results

Reproduction (the runner starts the relay itself):

```sh
LD_LIBRARY_PATH=/tmp/al2023/lib WNX_BROWSER=/tmp/chromium \
  npm run bench:browser -- --suite network --out benchmarks/results/<ts>-<commit>-network.json
```

Best of ≥5 samples (each ≥20 ms, up to 25), 6.8 s total measurement.

### 3.1 Round-trip latency (100 rounds)

| transport                       | µs/RTT (best) |     vs WS |
| ------------------------------- | ------------: | --------: |
| WebSocket → relay → echo → back |       **387** |     x1.00 |
| WebRTC data channel (loopback)  |       **310** | **x0.80** |

### 3.2 One-way throughput (8 MiB, 64 KiB chunks)

| transport              | MB/s (best) |                                                 vs WS |
| ---------------------- | ----------: | ----------------------------------------------------: |
| WebSocket → relay sink |    **67.9** |                                                 x1.00 |
| WebRTC data channel    |    **31.8** | x0.47 (median spread 622% — SCTP backpressure stalls) |

### 3.3 Direct Sockets (the IWA tier)

| probe                | result                     |
| -------------------- | -------------------------- |
| `TCPSocket` present  | **0**                      |
| `UDPSocket` present  | **0**                      |
| construction attempt | not reached (`error=none`) |

Exactly ADR-0008's model: outside an installed, signed Isolated Web App
the raw-socket tier does not exist, and the runtime must say so
diagnosably rather than misbehave.

## 4. Findings

### 4.1 The default transport (WebSocket via relay) is the right default — with a caveat

WebSocket wins throughput (67.9 vs 31.8 MB/s) because the relay path is a
plain byte pump with no per-message transport state; WebRTC wins latency
(310 vs 387 µs) because it skips the relay hop entirely — which is only
possible for peers the network can connect directly (here: the same
machine). For the product's actual shape — guest ↔ relay ↔ internet —
WebRTC still transits a relay (DERP-style) or needs NAT traversal, so its
latency advantage narrows to whatever the relay hop costs, which this
measurement puts at ~77 µs locally (387 − 310, order-of-magnitude only).
**Conclusion: WebSocket remains the default; WebRTC is an optimisation
for peer-to-peer and large transfers where its congestion control can
outrun a relay's pipe — to be re-measured through a real relay on a real
network, not loopback.**

### 4.2 WebRTC's variance is a real cost

The 622% median spread on the SCTP path (vs 53% for WS) comes from
buffered-amount backpressure: the sender stalls at 8 MiB of queued bytes
and waits for `bufferedamountlow`. Throughput numbers for WebRTC are
therefore highly chunk-size- and buffer-tuning-dependent; any Phase-4 use
must tune `bufferedAmountLowThreshold`, not assume the headline number.

### 4.3 Direct Sockets is absent where it should be — the tier split works

`tcp=0 udp=0` in a normal page is the correct negative result: ADR-0008
requires raw sockets only in the IWA build and a clean, diagnosable
failure everywhere else. The probe records exactly the fields `wnx
doctor` will print. Measuring the _positive_ case (IWA + installed app)
is a Phase-4 exercise: it needs a signed, installed app, which headless
automation cannot produce.

### 4.4 The stack shortlist (ADR-0008 deliverable 2 — desk research)

| stack                                                        | language | licence (ADR-0011)                   | Wasm precedent                                                                                                              | API fit for the net worker                                                                                 | verdict                                                     |
| ------------------------------------------------------------ | -------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **smoltcp** (v0.14, Aug 2026, active)                        | Rust     | **0BSD / MIT / Apache-2.0** (choice) | in-browser demos published (Rust playgrounds); `no_std`, no heap                                                            | `Device` trait = our WS/WebRTC bridge; poll-driven loop maps 1:1 onto a worker; IPv4+IPv6+TCP+UDP          | **recommended primary**                                     |
| **lwIP**                                                     | C        | BSD (permissive)                     | **WebVM compiles lwIP to Wasm** (Cheerp) and drives it from a MessageChannel — the closest existing precedent to our design | raw `netif` API; mature TCP (window scaling, fast retransmit); needs a C→Wasm toolchain in CI              | strong fallback; toolchain is the cost                      |
| **gVisor netstack** (or the `noisysockets/netstack` extract) | Go       | Apache-2.0                           | `GOOS=js GOARCH=wasm` — the official Tailscale client ships netstack this way; **~16 MB wasm** (wasm-opt shaves ~1 MB)      | socket-like API, 34 socket options, best app compatibility (their iperf3 numbers: 17 Gbps native-adjacent) | only if app compat demands it; lazy-load mandatory at 16 MB |
| picoTCP                                                      | C        | **GPL-3.0**                          | —                                                                                                                           | —                                                                                                          | **rejected**: licence incompatible with ADR-0011            |
| uIP / contiki stacks                                         | C        | BSD                                  | —                                                                                                                           | no IPv6, no window scaling, unmaintained                                                                   | **rejected**: cannot carry Debian traffic                   |

Recommendation to ADR-0008: **adopt smoltcp as the primary** (licence,
size, poll model, Rust matches the repo's language), keep **lwIP as the
compatibility fallback** if real workloads expose TCP edge cases (it has
20 more years of internet tail-chasing behind it), and treat **netstack
as the app-compatibility escape hatch** with a lazy-load budget. This is
a Phase-0 recommendation; Phase 4 validates it against `apt` (deliverable
3).

### 4.5 The TypeScript relay question (ROADMAP §2 says Rust)

The Phase-0 relay is TypeScript with hand-rolled framing, sharing a
process model with `host/`. It moves 67.9 MB/s and 387 µs on a 2-vCPU
box — far above any plausible KPI. The Rust-vs-TypeScript choice is
therefore _not_ performance-constrained at Phase-0 scale; if the hosted
relay grows to many tenants, re-measure then. Spike E does not flip
ROADMAP §2 either way; it removes performance as a reason to flip it.

## 5. What was _not_ measured

- **`apt update && apt install build-essential git openssh-client`** —
  ADR-0008 deliverable 3; requires the Phase-1 guest (kernel + virtio-net
  - this stack). The package-cache idea (ADR-0005 chunk store) is
    likewise unmeasured.
- **Direct Sockets positive case** (IWA) — needs an installed, signed
  app; §3.3 is the negative case only.
- **WebRTC through relay signalling / across NAT** — loopback only; real
  WAN paths need a deployed relay and STUN/TURN.
- **End-to-end encryption overhead** (ADR-0008's untrusted-relay
  requirement) — the Phase-0 relay is plaintext transport; AES-GCM (or
  the Noise framing) cost is unmeasured.
- **IPv6 end-to-end, DNS-over-HTTPS** — stack capabilities per §4.4 are
  from documentation, not from traffic.
- **Sustained/long transfers, congestion behaviour** — 8 MiB on
  loopback says nothing about BBR-vs-relay behaviour on a lossy link.

## 6. Decisions it feeds

- **ADR-0008 (networking)** — **transport confirmed: WebSocket default,
  WebRTC where it helps, Direct Sockets IWA-only** (§3, §4.1–4.3). Stack
  recommendation: **smoltcp primary, lwIP fallback, netstack
  escape hatch** (§4.4) — ADR-0008's "evaluate candidates before this
  ADR is accepted" condition is now satisfied; the ADR can move to
  Accepted with §4.4 recorded. Relay language (Rust vs TS) explicitly
  _not_ decided on performance grounds (§4.5).
- **Proposed KPI row** (for the ROADMAP KPI table): _Network — relay
  egress throughput ≥ 50 MB/s; relay round-trip overhead ≤ 2 ms_ — both
  met by wide margins on this host (67.9 MB/s, 0.387 ms), to be gated in
  CI against real-hardware noise.

## 7. Follow-ups and reproduction

- [ ] Phase 1: virtio-net + smoltcp worker; `apt` timed warm/cold
      (ADR-0008 deliverable 3) — the number that actually gates the ADR.
- [ ] End-to-end encryption layer over the relay; measure its cost (§5).
- [ ] IWA build with Direct Sockets; re-run the `direct-sockets` probe in
      the installed app for the positive case.
- [ ] WebRTC through a deployed relay with signalling, on a WAN — replace
      the loopback numbers in §3.1–3.2.
- [ ] History note: this branch's history was rebuilt after an external
      re-clone wiped `.git` mid-session; the six commits on top of
      `935b43d` reproduce the verified content (518 tests green) with
      per-spike organisation.

```sh
npm test                                    # 518 tests, incl. 5 relay tests
npx vitest run relay/test/ws.test.ts        # handshake, echo, sink, fragmentation
LD_LIBRARY_PATH=/tmp/al2023/lib WNX_BROWSER=/tmp/chromium \
  npm run bench:browser -- --suite network  # the numbers above
```
