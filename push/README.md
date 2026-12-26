# Push gateway

Tells the iOS app that a chat needs its owner, or that a turn ended. Apple takes notifications only from the holder of the app's signing key, so one small server holds that key. It is separate from the relay: running your own relay doesn't need it.

## What it sees

A computer sends three things: the phone's push token, `needs` or `done`, and an id. The id is the chat's, with its title, encrypted with a key only that phone and computer have, and always the same length. The app opens it on the phone to name the chat; the rest of the words are in the app too. No title, project or message reaches the gateway or Apple in a form they can read.

For a Live Activity it sends that activity's own token, `live`, and one word: `working`, `needs` or `done`; the gateway adds the time. With it goes a note: the agent's step, file, command or question, encrypted with a key the phone made for that activity, and always the same length. The title it shows never leaves the phone.

What they do learn: that a phone was notified, when, and from which address. The gateway stores nothing and never logs a token.

`POST /v1/push` with `{"token", "type", "id"}`, or `{"token", "type": "live", "state"}` with an optional `note` (and `quiet` when only the note is new), and nothing else answers:

| Status | Meaning |
| --- | --- |
| 204 | Apple took it |
| 400, 413 | Not a valid notification |
| 410 | The app is gone from that phone: the computer stops sending |
| 429 | Over 120 a minute from one address, or 30 to one phone |
| 502 | Apple refused it or didn't answer |

The endpoint is public. A push token is what lets someone notify a phone, and only with one of the fixed sentences.

## Deploy

On Google Cloud Run. You need the `gcloud` CLI and an APNs key: in the Apple Developer portal, **Keys**, a new key with Apple Push Notifications service, for sandbox and production. The `.p8` downloads once.

Put it in Secret Manager, then delete the file or keep it somewhere safe. Never commit it:

```sh
gcloud secrets create tg-push-apns-key --project=my-project --replication-policy=automatic --data-file=AuthKey_ABC123DEFG.p8
```

Then, from the repo root:

```sh
PROJECT=my-project APNS_KEY_ID=ABC123DEFG APNS_TEAM_ID=TEAM123456 push/deploy.sh
```

The service runs as its own account, which can read that one secret. To change the key, add a new version of the secret and deploy again with the new `APNS_KEY_ID`.

The limit per address reads `X-Forwarded-For` only on Cloud Run, whose front end adds the caller's address. Behind another proxy that does the same, set `TRUST_PROXY=1`. With no proxy, leave it unset: the header would be the caller's own word.

A build of the app with its own bundle id needs its own gateway: deploy with `APNS_TOPIC=<bundle id>` and set `PUSH_GATEWAY` in `backend/index.ts`. In development, `TG_PUSH_GATEWAY=http://localhost:8080 bun run dev` points the desktop at a local one.
