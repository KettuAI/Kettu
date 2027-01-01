# P2P NAT hole-punching lab

Tests Kettu's real WebRTC P2P signaling, UDP multi-STUN RTT prober, NAT classifier, RTT-driven P2P vs relay route selection, background Control Lane upgrade, and single-`RTCPeerConnection` Data Lane reuse across isolated Linux kernel NAT routers.

Runs with **Docker**, **Podman**, or **native Linux `unshare`** (no container engine needed on Linux when `iproute2` and `iptables` are installed). Optional standalone developer check; not required by `pnpm build` or `pnpm test`.

```sh
# Fast check (RFC 3489 self-check + 10 punchable NAT pairs + STUN blackhole + 60-IP flood + slow P2P vs fast relay)
node tools/p2p-nat-lab/run.mjs --suite quick

# Full 17-scenario matrix including Symmetric/UDP-blocked timeouts, Fail-Closed RD, and retryP2p()
node tools/p2p-nat-lab/run.mjs
```

Loopback tests on `127.0.0.1` connect over synchronous `host` candidates in the initial SDP and bypass NAT state tables. This lab boots five isolated Linux network namespaces inside one `--rm --privileged --network=none` container, leaving zero residual networks, containers, or build files on the host:

```text
ns-host (10.10.1.2/24) <--> ns-nat-a (203.0.113.2) <--> ns-wan (Relay + 2x UDP STUN) <--> ns-nat-b (203.0.113.3) <--> ns-client (10.10.2.2/24)
```

Before running WebRTC ICE, the container verifies packet-level RFC 3489 filtering semantics on the Linux `iptables` / `nf_conntrack` / `xt_recent` gateways:

- **Full Cone (`full-cone`)**: Endpoint-Independent Mapping + Endpoint-Independent Filtering.
- **Restricted Cone (`restricted-cone`)**: Endpoint-Independent Mapping + Address-Dependent Filtering (`xt_recent` records outbound destination IPs and admits any source port from contacted IPs while dropping uncontacted IPs).
- **Port-Restricted Cone (`port-restricted-cone`)**: Endpoint-Independent Mapping + Address-and-Port-Dependent Filtering (`nf_conntrack` 5-tuple match).
- **Symmetric NAT (`symmetric`)**: Endpoint-Dependent Mapping (`MASQUERADE --random-fully`) + Address-and-Port-Dependent Filtering.

| Option                               | What it does                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `--suite all\|quick\|matrix\|faults` | `all` (default) runs all 17 scenarios; `quick` skips the 15 s unpunchable timeout checks.   |
| `--filter <text>`                    | Runs only scenarios whose name contains `<text>` (for example `--filter restricted`).       |
| `--engine docker\|podman\|native`    | Runtime engine (auto-detects a running Docker or Podman daemon, or native Linux `unshare`). |
| `--rebuild`                          | Rebuilds the cached `kettu-p2p-nat-lab` Linux image.                                        |
| `--json <file>`                      | Writes the full JSON report (timings, `srflx` mappings, byte counters) to `<file>`.         |
