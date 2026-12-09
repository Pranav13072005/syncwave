# SyncWave

Synchronized multi-device audio playback in the browser. Devices join a room,
each one downloads and decodes the same track, and a server-authoritative
timeline tells every device exactly when to play, pause or seek.

**Stack:** React · Node.js / Express · Socket.IO · Web Audio API

## Features

- **Rooms:** join with a 5-character code or an invite link (`/room/<CODE>`). No accounts are needed.
- **Synchronized playback:** play, pause and seek are scheduled about 1 s ahead on a shared server timeline.
- **Clock synchronization:** each device takes 9 RTT samples (Cristian's algorithm), keeps the lowest-RTT half, and uses the median offset.
- **Drift correction:** each device checks itself every 2 s. Two consecutive readings over 80 ms trigger a local resync, followed by a 5 s cooldown.
- **Late join and reconnect:** a device recovers at the *current* playback position, never from a stale snapshot.
- **Queue:** the next track is preloaded, and track changes never wait for a slow device.
- **Roles:** a host, co-hosts and participants. Permissions are enforced on the server, and host failover is deterministic.
- **Per-device settings:** output-latency calibration and volume.

## How it works

```mermaid
flowchart LR
    H[Host browser] <-->|Socket.IO| S["Node.js / Express<br/>authoritative server"]
    P1[Participant browser] <-->|Socket.IO| S
    P2[Participant browser] <-->|Socket.IO| S
    S --- ST["Room, queue and playback state<br/>(in memory)"]
    H -->|HTTP POST /api/upload| S
```

- **Transport:** all control messages travel over Socket.IO. Audio files use plain HTTP: the host uploads with `POST /api/upload`, and each device downloads the file from `/uploads/`.
- **Clock sync:** `offset = serverTime + RTT/2 − receiveTime`. Taking the median of the fastest samples filters out congestion and retransmission delays.
- **Scheduling:** every playback command carries a future `anchorServerTime`. Each device converts it to its own clock with its offset and schedules `AudioBufferSourceNode.start(when, offset)` on the `AudioContext` clock. It never plays "now".
- **Canonical position:** `positionSec + (now − anchorServerTime)`, clamped to `[0, duration]`. The server and every client compute it the same way.
- **State and versioning:** the server broadcasts the full room state after each change. Every playback change increments a monotonic `version`, so clients, and the server's own end-of-track timer, ignore anything stale or duplicated.
- **Recovery:** a joining or reconnecting device stays silent until four conditions hold: it has joined the room, it has the latest state, the track is decoded, and its clock is synced. It then schedules from the current position.
- **Track transitions:** each device stops the old track at the transition time even if it hasn't loaded the next one. A device that isn't ready catches up silently and joins at the current position.
- **Uploads:** the host requests a random upload token over the socket. The token is valid for 30 s and works once. The server re-checks the uploader's role when the token is used, then Multer streams the file to disk (`.mp3` / `.wav`, 25 MB limit).

```mermaid
sequenceDiagram
    participant Host
    participant Server
    participant A as Client A
    participant B as Client B
    Host->>Server: playback:play
    Server->>Server: anchorServerTime = now + 1 s, version++
    Server-->>A: room:update
    Server-->>B: room:update
    A->>A: convert to local AudioContext time, start(when)
    B->>B: convert to local AudioContext time, start(when)
```

## Project structure

```
server/
  index.js            Express + Socket.IO entry point
  roomManager.js      In-memory room, queue, role and playback state
  *Handlers.js        Socket event handlers (room, track, playback, queue, role, clock, drift)
  uploadRoute.js      Token-gated upload endpoint (Multer)
  scripts/stress.js   Multi-client stress test
client/src/
  clockSync.js        RTT sampling and offset estimation
  playbackEngine.js   Web Audio scheduling
  driftMonitor.js     Drift measurement and correction policy
  recoveryState.js    Late-join and reconnect recovery
  components/         React UI (Room, controls, queue, diagnostics)
docs/                 Benchmark procedure and metrics
```

## Getting started

Requires Node.js 18 or later.

```bash
# Terminal 1: backend on :3001
cd server && npm install && npm start

# Terminal 2: frontend on :5173 (proxies /socket.io, /api and /uploads to :3001)
cd client && npm install && npm run dev
```

Open `http://localhost:5173`.

**Testing on other devices on the same network:** start the frontend with `npm run dev -- --host` and open the `Network:` URL that Vite prints. Networks with client isolation, such as many guest Wi-Fi networks, block device-to-device traffic.

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `PORT` | server | `3001` | Server port |
| `UPLOAD_MAX_FILE_SIZE_MB` | server | `25` | Maximum upload size |
| `VITE_SERVER_URL` | client | `http://localhost:3001` | Backend targeted by the dev proxy |
| `SYNCWAVE_SERVER_URL` | tests | `http://localhost:3001` | Backend used by the integration tests |

## Testing

```bash
cd server && npm test   # 110 tests (integration tests need the server running on :3001)
cd client && npm test   # 79 tests
```

**Stress test:** `npm run stress -- [clients] [lateJoiners]` in `server/`. It starts its own server instance and connects real Socket.IO clients that behave like the app: they join, confirm the track is ready, and rejoin automatically after a dropped connection. It covers:

- join storms
- a reconnect storm (40% of clients dropped at once)
- 20 back-to-back seeks
- two host failovers (co-host first, then the longest-connected member)
- late joiners during playback
- random churn

It checks invariants: every client sees identical state, there are no ghost members, there is exactly one host, and versions never go backwards. All 48 checks pass with both 60 and 100 clients. All clients ran on one machine, so its timing figures are not real-network measurements.

## Benchmarks

The procedure for measuring real-device drift and recovery time, using the in-app Benchmark panel, is in [`docs/benchmarks.md`](docs/benchmarks.md). No results have been recorded yet. Drift is reported by each client from Web Audio timing. It is not an acoustic measurement.

## Limitations

- **Single process, in-memory state:** a restart loses all rooms. Scaling out would need shared state, for example the Socket.IO Redis adapter with sticky sessions.
- **Local file storage:** uploads go to the server's disk, with no object storage or CDN.
- **Diagnostics traffic grows with N²:** every client's report is re-broadcast to the whole room.
- **Hard re-seek:** drift correction restarts playback at the right position instead of adjusting the playback rate, which can make a small audible jump.
- **Output latency isn't measured automatically:** speaker and especially Bluetooth delay need the manual calibration slider.
- **Background tabs:** mobile browsers may suspend Web Audio when the tab is in the background.
- **No gapless playback:** there is a short scheduling gap between tracks.
