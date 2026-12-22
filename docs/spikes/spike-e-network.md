# Spike E — local transport mechanisms (partial)

- **Date:** 2026-12-20
- **Decision:** **GO** for the tested local WebSocket/WebRTC echo, verification, and backpressure mechanisms; **NO-GO** for selecting the ADR-0008 architecture or claiming guest/Internet/raw-socket networking from these results.
- **Raw evidence:** [`20261220-spike-e-chromium-local.json`](../../benchmarks/results/20261220-spike-e-chromium-local.json), recorded at clean commit `82cf94d26b36990cbdee9b1673d91f4458229cd6` (`dirty: false`).
- **Implementation:** `relay/src/spike/{workload,transports,browser,entry,run-browser,summarize}.ts`; protocol tests in `relay/test/spike-workload.test.ts`.

## Question and scope

Spike E must compare WebSocket, WebRTC, and Direct Sockets from the same host to the same endpoint; shortlist existing user-space TCP/IP stacks that compile to Wasm; and time real apt installation with cold/warm package caches. This report covers only **local transport mechanisms and a source-reviewed candidate list**. It does not satisfy those end-to-end requirements, so Spike E and ADR-0008 remain open.

## What was built and measured

- A local Node `ws` 8.23.4 echo server and binary browser WebSocket client (`ws://`, no TLS).
- Two local `RTCPeerConnection`s in one Chromium page, using non-trickle host-candidate SDP, no STUN/TURN, and a reliable ordered binary data channel. One peer echoes to the other. This is a different topology from the Node WebSocket endpoint.
- A capability probe for `navigator.directSockets`. It was `undefined` in this ordinary, non-IWA page; no raw-socket operation was attempted and no zero-valued sample was invented.
- Deterministic sequence-numbered payloads with every payload byte checked on echo, duplicate/unexpected sequence rejection, bounded in-flight requests, buffered-amount backpressure, and per-message timeouts.
- Fresh transport setup for every repetition and one complete untimed warm-up per transport. Setup/teardown are excluded from RTT and throughput walls.

Each recorded repetition performed:

1. **RTT:** 32 sequential request→echo pings of 64 bytes.
2. **Throughput:** 64 messages of 16 KiB (1 MiB sent), at most 16 requests in flight. The buffered-amount high-water mark was 128 KiB and drain target 64 KiB; drain waits are included in throughput wall time.

Throughput MiB/s is sent application payload divided by total request→echo wall time. Returned bytes were verified but not counted again. RTT statistics pool all 160 pings per transport; p95 uses the nearest-rank definition. Other columns summarize the five independent repetitions. Each transport sent and verified 5,253,120 application bytes: 5 MiB of throughput payloads plus 10 KiB of RTT payloads.

**Environment:** Headless Chromium 158.0.8127.0, Linux x64, 2 logical CPUs, 3940 MiB reported RAM, secure context and `crossOriginIsolated=true`. All endpoints were local to the host. No Internet path, packet loss, congestion, or physical network was involved.

## Results

All ten recorded repetitions passed full-payload verification. Backpressure actually engaged in every repetition.

| Transport                   | RTT median ms | RTT p95 ms | RTT min–max ms | Throughput wall median ms | Wall min–max ms | MiB/s median | MiB/s min–max | Drain waits median (range) | Drain ms median | Setup ms median |
| --------------------------- | ------------: | ---------: | -------------: | ------------------------: | --------------: | -----------: | ------------: | -------------------------: | --------------: | --------------: |
| WebSocket → local Node echo |         0.345 |      0.645 |    0.140–3.810 |                    47.520 |   45.225–69.265 |       21.044 | 14.437–22.112 |                  1.0 (1–2) |           1.625 |          15.325 |
| WebRTC → local peer echo    |         0.352 |      0.525 |    0.210–0.730 |                    75.080 |   70.885–80.095 |       13.319 | 12.485–14.107 |                  3.0 (2–4) |          10.635 |         133.885 |

Additional ranges: WebSocket drain time was 1.540–4.920 ms and setup was 7.025–26.965 ms; WebRTC drain time was 9.775–15.615 ms and setup was 128.755–135.955 ms. WebRTC setup includes non-trickle ICE gathering. WebSocket's higher median throughput and lower setup time apply only to these different local topologies; this is **not** a controlled same-endpoint transport ranking.

## User-space stack source review

No Rust, Go, Clang, or Emscripten compiler is installed in the inspected environment. Consequently **no candidate below was compiled or run in Wasm**. This is a source/license/API shortlist for future probes, not the ADR-required list of stacks demonstrated to compile to Wasm.

| Candidate and pinned source                                                                                                                              | License observed                                                                                               | API/implementation fit                                                                                                                                                                                     | Wasm evidence                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [smoltcp 0.14.0](https://github.com/smoltcp-rs/smoltcp/tree/9061cfcd2806fba9c4e8352140ebc61fbe14ae24), commit `9061cfcd2806fba9c4e8352140ebc61fbe14ae24` | [0BSD](https://github.com/smoltcp-rs/smoltcp/blob/9061cfcd2806fba9c4e8352140ebc61fbe14ae24/LICENSE-0BSD.txt)   | Standalone event-driven Rust stack; no heap required; interface/socket/poll model needs packet-device, clock, and virtio-net integration. Rust 1.91 or newer is required by the pinned manifest.           | **Not built.** Rust/toolchain and target availability, binary size, and runtime behavior unmeasured. |
| [lwIP](https://github.com/lwip-tcpip/lwip/tree/af676ca4fc19cdd4f2950a0ec3c8c2828ee7ef75), commit `af676ca4fc19cdd4f2950a0ec3c8c2828ee7ef75`              | [3-clause BSD terms](https://github.com/lwip-tcpip/lwip/blob/af676ca4fc19cdd4f2950a0ec3c8c2828ee7ef75/COPYING) | Mature C stack with raw/callback and optional socket APIs. A port must supply netif/pbuf, timers, sys_arch, memory limits, and a C→Wasm sysroot; hostile-packet memory safety needs review.                | **Not built.** No C/Wasm toolchain or port was available or tested.                                  |
| [gVisor netstack](https://github.com/google/gvisor/tree/4641f6246962bdddf78375f3608a838fe4b95b36), commit `4641f6246962bdddf78375f3608a838fe4b95b36`     | [Apache-2.0](https://github.com/google/gvisor/blob/4641f6246962bdddf78375f3608a838fe4b95b36/LICENSE)           | Go user-space IPv4/IPv6 stack with NIC, route, and endpoint APIs. The upstream standard-Go branch is best-effort; scheduler, dependencies, memory footprint, and packet-device adaptation need evaluation. | **Not built.** Go/Wasm compilation and runtime behavior unmeasured.                                  |

## Decisions and follow-ups

**Retain the verified echo workload and explicit capability reporting for later transport tests.** Do not accept ADR-0008 yet. Local WebSocket/WebRTC connectivity does not implement guest TCP/IP, and Direct Sockets availability in an ordinary page says nothing about a signed installed IWA.

- [ ] Re-run WebSocket, WebRTC, and Direct Sockets against the same instrumented endpoint, including Internet RTT/loss and production-like TLS/signalling/TURN paths.
- [ ] Provision a signed IWA and measure Direct Sockets TCP/UDP separately; retain a clean unsupported error everywhere else.
- [ ] Compile and execute each stack candidate in Wasm, record toolchain/artifact hashes and binary size, then test its packet API with loss, reordering, congestion, and malformed-input campaigns.
- [ ] Integrate the selected stack with virtio-net and prove guest DHCP, DNS, IPv4/IPv6, listen/connect, and error behavior.
- [ ] Specify and test application end-to-end encryption and hostile-relay behavior; local `ws://` and WebRTC transport security do not prove the ADR's untrusted-relay requirement.
- [ ] Time genuine `apt update && apt install build-essential git openssh-client` with cold and warm OPFS package caches once a real guest/image exists.

## Reproduction

```sh
npm ci
npm run lint
npm test
LD_LIBRARY_PATH=/tmp/al2023/lib:/tmp \
  npm run bench:network -- --browser /tmp/chromium --out /tmp/wnx-network-clean.json
npm run bench:network:summary -- /tmp/wnx-network-clean.json
```

The recorded runtime was the manually extracted `@sparticuz/chromium@158.0.1` runtime at `/tmp/chromium`; those paths are not project requirements. The runner itself supplies only `--no-sandbox` and `--disable-dev-shm-usage` to Chromium. Write output to `/tmp` before copying it into `benchmarks/results/` so result creation does not dirty a subsequent run's provenance. Small diagnostic runs and fake loopback unit tests are not network evidence.
