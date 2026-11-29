# Kiki Encrypted Relay (`kiki-relay`)

Zero-knowledge WebSocket rendezvous relay for reaching Kiki spaces without a public IP. Inner traffic stays end-to-end TLS 1.3 pinned to the target space's P-256 SPKI fingerprint (`fp`), so relay operators never terminate inner TLS or inspect session credentials.

## Quick Self-Host (Go v2 Single Binary — `< 12 MiB` Idle RSS)

Build the static `CGO_ENABLED=0` Go binary with embedded rate-limited RFC 5389 UDP STUN, per-socket Linux `TCP_CONGESTION=bbr`, bounded adaptive reverse pools, persistent HMAC secrets, and optional 1-leg inter-relay transit:

```bash
cd go-relay
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o kiki-relay ./cmd/kiki-relay
```

Run with persistent state (keeps `g.*` grant tickets valid across restarts):

```bash
export RELAY_HOST_TOKEN="$(openssl rand -hex 24)"
GOMEMLIMIT=28MiB GOGC=50 ./kiki-relay \
  --host 127.0.0.1 \
  --port 9440 \
  --stun-port 3478 \
  --base-path /kiki-relay \
  --public-url wss://relay.example.com/kiki-relay \
  --node-id sg-1 \
  --region SG \
  --state-dir /var/lib/kiki-relay \
  --trust-proxy
```

Optional 1-leg inter-relay transit (`ingress → home`, mutually authenticated, max 1 hop):

```bash
./kiki-relay ... --transit-peer sg-1=wss://sg.example.com/kiki-relay#<sharedPeerSecret>
```

On startup, `kiki-relay` prints a single share link:

```text
kiki-relay://relay.example.com/kiki-relay?name=Edge+Relay&token=replace-with-random-token
```

Paste that link into **Settings → Connection Services → Encrypted relay (kiki-relay)** or open **Encrypted Relay** from Kiki's leftmost AppRail.

## Docker Compose (`scratch` Static Image)

```bash
cd server
RELAY_HOST_TOKEN="$(openssl rand -hex 24)" docker compose up -d
```

## Embedded Node.js Fallback

```bash
export RELAY_HOST_TOKEN="$(openssl rand -hex 24)" RELAY_SECRET="$(openssl rand -hex 32)"
node server/kiki-relay-server.mjs --host 127.0.0.1 --port 9440 --base-path /kiki-relay --public-url wss://relay.example.com/kiki-relay
```

## Protocol Summary (`kiki-relay-v1` + v2 Extensions)

- `GET [<basePath>]/v1/probe` and `GET [<basePath>]/v1/health`: latency & capability probe (`version: 2`, `impl`, `nodeId`, `region`, `carriers`, `stunPort`, `bbr`, `transitPeers`; `Cache-Control: no-store`).
- `WSS [<basePath>]/v1/host` (`Sec-WebSocket-Protocol: kiki-relay-v1`, `perMessageDeflate: false`): P-256 challenge-response host registration issuing a stateless `capKey`.
- `WSS [<basePath>]/v1/pool`: bounded adaptive pre-warmed reverse WebSocket pool (`0ms` handoff, dynamic burst scaling up to 8 warm sockets, 45s idle shrink).
- `WSS [<basePath>]/v1/stream?target=<fp>&rt=<ticket>`: client binary stream verified against pairing (`p.<exp>.<hmac>`) or grant (`g.<grantId>.<hmac>`) tickets.
- `WSS [<basePath>]/v1/transit?target=<fp>&home=<nodeId>&iat=<exp>.<hmac>&rt=<homeTicket>`: optional static 1-leg inter-relay transit (`X-Kiki-Relay-Hop: 1`, mutually authenticated; Home independently verifies `rt`).
- `UDP :<stun-port>` (`3478` default, `0` disables): rate-limited (`<= 20 pkt/s` per IP) RFC 5389 STUN Binding responder (`XOR-MAPPED-ADDRESS`).
