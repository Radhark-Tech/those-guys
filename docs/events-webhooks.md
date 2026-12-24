# Events & Webhooks

Send signed JSON POSTs from the desktop to a service you control. For a status light, subscribe only to **State → state.snapshot**. For a notification when a long turn succeeds, choose **agent.completed** and check `data.duration_ms >= 120000` in the receiver. Use `running_duration_ms` instead to exclude blocked time. That threshold is a consumer choice.

## Try it on this computer

1. Open **Settings → Events & Webhooks**. Add a destination named **Local status** with URL `http://127.0.0.1:8787/events`. Allow local addresses, then explicitly allow local HTTP. Use these exceptions only for this loopback example.
2. Select **All** projects and **state.snapshot**. Keep the 60-second heartbeat. Review the preview. **Snapshots include filtered aggregates for all eligible families even if you selected no individual events.** Leave snapshots unchecked to send only individual events.
3. Create the destination. It starts disabled. Copy the signing key into a secret store now. You see it once on creation and once per rotation. A test on an unsaved or changed URL uses a temporary key. A receiver using the saved key will reject it. Save first to test authentication.
4. From the repository root, run one example in a local terminal. This Bash command reads the key without putting its value in shell history. Substitute `node docs/events-webhooks/receiver.ts` for the Python command to use TypeScript.

```bash
read -rs -p 'Destination key: ' TG_WEBHOOK_KEY
echo
TG_SNAPSHOT_TIMEOUT=130 TG_WEBHOOK_KEY="$TG_WEBHOOK_KEY" python3 -B docs/events-webhooks/receiver.py
unset TG_WEBHOOK_KEY
```

5. Choose a synthetic event in the preview and use **Test** on the saved URL. Expect `test` and HTTP 204. Test sends once, even while disabled, and uses the normal network restrictions. It can appear in history and affect backoff. It does not advance live receiver state. Enable the destination to receive the initial snapshot. Expect `accepted`. Disable it before stopping the example with Ctrl+C.

[Python 3.9+](events-webhooks/receiver.py) and [Node 22.23+ TypeScript](events-webhooks/receiver.ts) each listen only on loopback. They print dispositions and hold IDs and snapshot cursors in memory for one destination. For production, bound storage, validate event-specific data, and persist the deduplication record, snapshot cursor and application change atomically before returning 2xx. Do not expose the demo servers to the internet.

## Choose what leaves the machine

**All** includes global activity. **Global only** includes activity without a project, including Desk and meetings. **Specific projects** excludes global activity. Selections within a dimension are alternatives. Project, provider and workflow filters must all match. A missing provider or workflow cannot satisfy an active filter. Meetings have neither. Antigravity alone cannot match workflow events. For example, a project plus Codex plus a workflow selects only Codex activity for that workflow in that project.

The desktop filters before counting and sends allowlisted metadata. Resource IDs are opaque, including meeting and workflow identifiers. Stable pseudonyms can correlate activity across destinations on the same installation. Times, counts and provider names may still reveal work patterns. No conversation text, answers, plans, tools, meeting titles, transcripts, paths, URLs or credentials appear in event data.

Configuration, event identity, queue and history stay local outside Sync. The full URL and signing key are sealed using the system-backed secret store. Protect local files too. Options, sanitized bodies and history metadata can be readable on disk. A vault, disk or corrupt-state error can suspend delivery. If the vault is slow at startup, events queue and delivery resumes once it answers. If access was declined, restart the app to be asked again. Check destination status before retrying. Rotation replaces the key, so update the verifier promptly. Changing the URL retains the key. For a new owner, create a separate destination.

HTTPS is the default. The direct connection verifies the hostname and certificate against bundled and system roots. It ignores environment proxies and follows no redirects. Each attempt checks DNS addresses and connects to a validated IP. Mixed public/private answers, credentials in URLs, fragments and unsafe address classes such as link-local are blocked. LAN and loopback require permission per destination. Only local addresses can additionally opt into HTTP. Signing does not hide the body or URL.

## Wire format

Every envelope has the following fields. See the exact [signed fixture](events-webhooks/vector.json). Its `body` string holds the JSON sent on the wire.

| Field | Interpretation |
|---|---|
| `version`, `event`, `data` | Integer 1, catalog name and event-specific object. Accept additive optional fields. Reject unsupported versions. Breaking changes require another version. |
| `id`, `timestamp` | Immutable event ID and UTC occurrence time. Both survive retries. |
| `source.application`, `source.instance_id` | `those-guys` and an installation identifier. |
| `seq` | Positive installation-wide creation sequence. Reservations survive restart. Filtering, previews, other destinations, loss and unused reservations can leave gaps. Arrival order can differ. |
| `test` | Boolean. Real events use false. Isolate true before updating production state or invoking actions. |

### Event reference

Generated from [the shared catalog](../shared/events.ts). A dash means the event has no status field.

<!-- catalog -->
| Group | Event | Meaning | status |
|---|---|---|---|
| Agents | `agent.started` | Main agent or worker started a turn. | running |
| Agents | `agent.completed` | Turn completed successfully. | success |
| Agents | `agent.failed` | Turn ended with an error. | failed |
| Agents | `agent.interrupted` | Run interrupted before completion. | interrupted |
| Interactions | `permission.requested` | An action needs approval. | — |
| Interactions | `permission.resolved` | Permission allowed, denied or cancelled. | allowed, denied, cancelled |
| Interactions | `question.asked` | A blocking or asynchronous question was asked. | — |
| Interactions | `question.answered` | Agent acknowledged the answer (ACK). | answered |
| Interactions | `question.closed` | Unanswered question dismissed, expired or cancelled. | dismissed, expired, cancelled |
| Interactions | `plan.ready` | Plan ready for review. | — |
| Interactions | `plan.resolved` | Plan approved, changes requested, dismissed or cancelled. | approved, changes_requested, dismissed, cancelled |
| Meetings | `meeting.started` | Recording started. | — |
| Meetings | `meeting.paused` | Recording paused. | — |
| Meetings | `meeting.resumed` | Recording resumed. | — |
| Meetings | `meeting.ended` | Recording stopped or failed. | stopped, failed |
| Meetings | `meeting.transcript_ready` | Final transcript available. | — |
| Meetings | `meeting.summary_ready` | Summary saved and available. | — |
| Workflows | `workflow.started` | Run started per target, excluding loops. | running |
| Workflows | `workflow.completed` | Target completed successfully. | success |
| Workflows | `workflow.failed` | Target failed. | failed |
| Workflows | `workflow.interrupted` | Target interrupted. | interrupted |
| State | `state.snapshot` | Filtered totals for agents, interactions, workflows and meetings, even without individual subscriptions. No names. | — |
<!-- /catalog -->

### Reading data

- **Agents.** `chat_id` persists across turns. Each accepted turn has a fresh `run_id`, `provider` and `role` (`main` or `worker`). Workers can carry `leader_chat_id`. A permission displayed by the leader still belongs to the worker. A follow-up implementation can carry `parent_run_id`. Steering an existing turn keeps its identity. Handoff preparation and opening or closing a chat do not establish a new turn. A confirmed error can precede a final marker. Cancellation, process signals and premature exits are distinct from successful completion.
- **Time.** Each terminal agent event includes elapsed `duration_ms`, `waiting_duration_ms` and their difference `running_duration_ms`. Waiting measures the union of blocking intervals on a monotonic clock. Two waits from seconds 2–8 and 5–10 add eight seconds. Running time includes other delays and does not measure CPU time.
- **Interactions.** Correlate by `chat_id`, `run_id`, `provider` and `request_id`. Role is optional. Permissions and plans always have `blocking=true`. Async questions use false and never extend blocking time. Wait for answer acknowledgment. An unanswered question closes separately. Cancellation differs from a denial. Plan feedback requests changes, and dismissal says nothing about what happens next.
- **Meetings.** `meeting_id` can span several recordings. `recording_id` persists through pause and resume and changes after stop and restart. It is optional on summary events. Ending capture does not guarantee a transcript or summary. Transcript readiness requires saved lines and a clean recorder exit. Summary readiness follows a saved summary.
- **Workflows.** Each started target has a `workflow_id`, `workflow_run_id`, `chat_id` and `provider`. Multiple turns may contribute to a target. Skipped targets produce no start. Agent and interaction events may include workflow IDs. All three families include `project_id` when project-bound. Providers are `claude`, `codex`, `opencode` and `antigravity`.
- **Reasons.** Failed or interrupted agents and workflows and ended recordings allow an optional `reason` from `user_cancelled`, `signal`, `provider_error`, `premature_exit` or `interrupted`. Do not infer a reason when absent.

### Snapshots and liveness

A snapshot replaces the previous projection for this destination and installation. Keep only snapshots with a higher `seq` than the last accepted snapshot. Never discard an individual event just because a newer snapshot arrived first.

| Data field | What it counts |
|---|---|
| `active_runs` | Active turns, including blocked turns and workers. |
| `waiting_for_input` | Distinct runs blocked by at least one question, plan or permission. |
| `waiting_for_approval` | Subset waiting for a plan or permission decision. |
| `pending_async_questions` | Open nonblocking questions, counted individually. |
| `runs_needing_attention` | Distinct runs with any pending interaction. |
| `active_workflows` | Active ordinary workflow targets. Omitted for Antigravity-only scope. |
| `meeting_active`, `meeting_paused` | Recording flags, omitted together if meetings are excluded. Paused recordings remain active. |

If A waits for approval and has an async question, B has another async question and C has none, three runs are active, one is blocked and two need attention. Adding blocked runs and async questions would count A twice. These counts describe runs rather than busy chat windows. A recording does not prove attendance.

Expect fresh state on activation, startup, recovery and grouped changes. The default heartbeat is 60 seconds. Choose 30 seconds, 1, 5 or 15 minutes, or off. Turning it off leaves change updates enabled. The sender reports off, waiting, healthy or late. Late means more than twice the interval plus ten seconds since the last successful snapshot. Silence with heartbeat off proves nothing. Restart rebuilds live state without replaying chat logs or inventing outcomes for lost runs.

Both examples accept `TG_SNAPSHOT_TIMEOUT` in whole seconds. Try twice the heartbeat interval plus ten seconds (130 for a 60-second heartbeat). Omit it or set it to `0` when heartbeat is off. Monitoring starts independently for each installation on its first accepted live snapshot. After the timeout the receiver prints `unknown <instance_id>` once. Only a newer authenticated live snapshot resets the arrival clock and prints `recovered <instance_id>` after an outage. Tests, duplicate deliveries, older snapshots and individual events leave that clock untouched.

## Verify each POST

Read the original body bytes before parsing JSON. Require exactly one of each header, with case-insensitive names.

| Header | Value |
|---|---|
| `X-Those-Guys-Event` | Must match the authenticated event name. |
| `X-Those-Guys-Event-Id` | Must match the authenticated envelope ID. |
| `X-Those-Guys-Timestamp` | Unix seconds at this attempt. The examples allow 300 seconds in either direction. Synchronize clocks. |
| `X-Those-Guys-Delivery-Id` | Unique attempt ID, including retries and manual replays. |
| `X-Those-Guys-Signature` | `sha256=` followed by the lowercase hex HMAC-SHA256 digest. |

Use the displayed 43-character base64url key literally as ASCII bytes. Do not decode it. Concatenate the ASCII header values and literal periods with the untouched body.

```text
ASCII(timestamp + "." + event_id + "." + delivery_id + ".") || raw_body_bytes
```

Compare the expected signature in constant time. Then parse the authenticated JSON and check the matching headers, version, source and test flag. The signature window applies to the attempt, even for an old event. Reject stale signatures. Deduplicate by destination, installation and event ID. A retry gets a new delivery ID and recalculated timestamp and signature. Acknowledge already processed events and obsolete snapshots with 2xx. Keep IDs through the replay window and any subsequent queue lifetime.

## Delivery and recovery

- Each destination has one in-flight request and the app permits four globally. Individual events queue FIFO. A coalesced snapshot can alternate with pending events after the destination's backoff. The sender regenerates current state for each snapshot attempt.
- A 2xx response acknowledges delivery. Response bodies are ignored. Timeout is 10 seconds. Network failures, timeouts, TLS verification errors, blocked addresses, 408, 429 and 5xx retry up to eight attempts total. Consecutive failure number `n` starts at one. Delay is randomized between 50% and 100% of `min(5 seconds × 2^(n−1), 5 minutes)`. A later valid `Retry-After` in seconds or HTTP date takes precedence for the destination, up to one hour. Redirects and other HTTP errors end that attempt series.
- Delivery is bounded at-least-once for persisted events. A crash before persistence can lose an event. A lost acknowledgment can cause a duplicate. Disk-backed queues resume after restart. Pending events expire after 24 hours. At 1,000 items or 5 MiB of bodies per destination, new items that do not fit are dropped. Check the loss count, last reason and time for overflow, expiration, cancellation, disk or subscriber loss. Check history separately for terminal failures.
- History retains up to 100 attempts for up to seven days, at most 10 of them snapshots, including sanitized body bytes, SHA-256 digest, response code or failure category, latency and attempt metadata. The digest helps compare bodies and is separate from the keyed signature. Replay queues the retained body at the tail with the original event ID. It requires an enabled destination, a current routing revision and no matching pending event. Tests and snapshots are ineligible.
- Disabling cancels pending work and preserves history. Changing URL, scope, event selection or network permissions cancels pending work and advances the revision. Old history cannot be replayed into that revision. Review the new scope before saving. Already transmitted bytes cannot be recalled. Deleting the destination removes its local credentials, queue and history.

## Integration boundaries

The local event bus keeps independent subscribers separate from Phone, window messages and notification preferences. No hosted service, inbound command, CLI event stream or automatic trigger is required. For a SaaS-specific body or an existing SSH bridge, use your own adapter to verify, deduplicate and translate events. Machine idle time, network presence and calendar data stay outside this feed.

App startup is observable but shutdown is best effort. Use heartbeat for liveness. Worker roles avoid duplicate worker events. Team membership alone cannot establish a team outcome. Resumable loops lack a definitive terminal transition, though their agent turns can appear. Chat administration, Ship tasks and helper calls have different lifecycles. MCP arguments may be sensitive. PRs, usage, storage and artifact discovery rely on polling or observation and cannot reliably describe every change.

## Offline checks

From the repository root with Node 22.23+, Python 3.9+ and existing project dependencies installed, run the following commands. They start no listener and make no requests.

```sh
node docs/events-webhooks/reference.mjs
python3 -B docs/events-webhooks/receiver.py --check
node docs/events-webhooks/receiver.ts --check
```

The generator validates catalog examples and compares the table and signed vector against the product. After an intentional contract change, run `node docs/events-webhooks/reference.mjs --write` and inspect both diffs. The public fixture uses a synthetic key and a fixed clock at Unix second 1800000000. It sets `test=false` to exercise live deduplication offline. Never use that key for a destination. Both consumers check altered bytes, missing and repeated headers, clock skew, duplicates, isolated tests out-of-order snapshots, silence, recovery and disabled monitoring.
