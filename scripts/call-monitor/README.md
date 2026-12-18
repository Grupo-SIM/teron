# Call monitor

Runs for hours with 1-2 real browser sessions (fake camera/mic) and logs problems to `monitor-out/<timestamp>/events.jsonl`.

What it records:

- **HTTP**: status and latency of the front, `config.json`, accounts, LiveKit and love endpoints (every 30s).
- **Browser**: WebSocket closes/errors, failed requests, 5xx/429 responses, page errors/crashes, LiveKit/WebRTC console errors.
- **WebRTC** (every 5s): connection/ICE state, RTT, packet loss, jitter, in/out kbps, relay use, stalled audio.
- **Server** (optional `--ssh`, read-only): load, disk %, LiveKit state and `DUPLICATE_IDENTITY`/`NEGOTIATE_FAILED`/data-channel errors, transactor `session hang`.

## Usage

```sh
cd scripts/call-monitor
bun install
export TERON_ACCOUNTS='a@x.com:senha1,b@x.com:senha2'   # 1 or 2 accounts; keep out of shell history/git
bun monitor.ts --call-url 'https://teron.app/...' --hours 6 --ssh simint --share
```

Options: `--url`, `--call-url` (meeting/invite link both accounts open), `--hours`, `--probe-interval`, `--stats-interval`, `--ssh <host>`, `--share` (account 1 tries screen share), `--headed`, `--chromium <path>`.
Without `--call-url` it only logs in and monitors HTTP/WebSocket/server (no call).

Ctrl+C prints a summary and exits non-zero if any problem was recorded.

## Limits

- Joining the call and starting the share are best effort (button names `join|entrar`, `share|compartilhar`); adjust to your UI via `--headed` the first time.
- Screen share runs on a fake source; it exercises the connection, not real capture.
