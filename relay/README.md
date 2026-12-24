# Phone access relay

Phone access lets a phone's browser follow and drive the chats running on your computer. The computer opens no port: it keeps one outbound connection to a relay, the phone connects to the same relay, and the relay passes bytes between them.

The relay stores nothing and has no accounts. Everything between the phone and the computer is end-to-end encrypted (`shared/phone.ts`), so the relay sees only ciphertext and which device id is talking. It also serves the phone page.

## What to trust

- The relay serves the phone page's JavaScript. Whoever runs the relay could change that page, and a changed page could act as the paired phone. Use a relay run by someone you trust, or run your own.
- A paired phone can send prompts and answer permission requests, which is the same as sitting at the computer. Pair only your own phones; remove one in Settings > Phone access.

## Run your own

It needs HTTPS (the page's encryption only works on secure pages) and WebSockets.

Anywhere with Docker, from the repo root:

```sh
docker build -f relay/Dockerfile -t tg-relay .
docker run -p 8787:8787 tg-relay
```

Put it behind a proxy that gives HTTPS (Caddy, a load balancer), and don't leave its own port open to the internet: the limit per address trusts the `X-Forwarded-For` that proxy sets.

On Google Cloud Run:

```sh
PROJECT=my-project REGION=us-central1 relay/deploy.sh
```

One address can hold 200 connections. If your proxy hides the visitors' addresses, they all count as one: raise `MAX_PER_IP`, or set it to 0 for no limit.

It must run as a single instance: the pairing of a computer with its phones is held in memory. The script sets that.

Locally, for development: `bun run build:mobile && bun run relay`, then `TG_PHONE_RELAY=http://localhost:8787 bun run dev`.

## Point the app at it

No relay is built into the app. Each person pastes the relay's address once in Settings > Phone access > Relay, then turns Phone access on and scans the QR code.
