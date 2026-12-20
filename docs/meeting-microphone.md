# Record a call with system audio only

## Acceptance criteria

- Default to mic on for each recording, including an append after Stop. Keep the selected device. Pause and resume preserve both choices. In-person meetings require the mic and never offer mute.
- Show the toggle beside the device picker before and during calls and in both floating bar layouts, even without an agent account. Keep both windows synchronized. When muted, show a crossed-out mic and “Somente áudio do sistema”.
- On macOS and Windows, release only the recorder’s input. Keep system audio and transcription running. Exclude mic samples from muted intervals from live text, saved transcripts and retained audio. Earlier speech may finish transcribing later.
- Defer mic access until activation when starting muted. On denial or input failure during a call, continue with system audio, warn and allow retry. Device changes and audio retention must never reactivate a muted mic.

## Implementation

### 1. Capture and state

1. In `shared/types.ts`, expose optional `micMuted`, `room` and `warn` on `MeetingState`. In `shared/api.ts`, append `micMuted?: boolean` to `meetings:start` and register `meetings:micMuted(muted?: boolean)` with validator `b?`. An explicit value sets the target. Omission toggles the latest pending or confirmed choice. Keep `meetings:mic` for the UID.
2. In `backend/index.ts` and `backend/meetings.ts`, resolve `room ?? prep?.room` before `withMeetingMic`, including empty rosters. Pass the setup choice into prepared notes. Route `meetings:resume` through `appendWithMic` with mute reset. Reject live changes during startup or model installation. Ignore room, stopping and quitting requests. Recheck the session and latest intent after permission prompts.
3. In `resources/meetingd/main.swift` and `resources/meetingd-win/src/main.rs`, parse `--mic-muted` or `--room` separately from the UID. Count stdin `micMuted 1|0` commands per recording. Reply with `{t:"micMuted", muted, seq}` starting at sequence zero. Ignore stale or out-of-range acknowledgements and publish effective state through `meetings:current` and `meeting:state`.
4. Stop Swift’s `MicInput` or drop the Windows mic `Source`. Block late callbacks before transcription and macOS `Tape`, clear mic levels and preserve system capture. While muted, remember UID changes without reopening input. Keep pause independent.

### 2. Controls and verification

1. Keep setup local in `src/meetings/Meetings.tsx` and `src/meetings/launcher.ts`. Disable the setup toggle while busy or already live. In `src/state/actions.ts`, prevent late start replies and snapshots from overwriting newer events.
2. Share `src/meetings/MicToggle.tsx` with `src/quick/Quick.tsx`. Send one argument-free toggle per live click, enabled only while recording or paused. Render confirmed state, accessible labels and warnings. Update `shared/pt.ts`, `src/styles/app.css` and `src/styles/quick.css`.
3. Cover protocol and permissions in `backend/meetings.test.ts`, setup in `src/meetings/launcher.test.ts`, hydration and races in `src/state/actions.test.ts`, and account-free controls and repeated clicks in `src/quick/Quick.test.tsx`. Run `bun run test`, `bun run typecheck` and `git diff --check`. Build with `bun run meetingd` on each OS. On Windows run `cargo test --manifest-path resources/meetingd-win/Cargo.toml`.

## Device checks

Run `bun run dev` on both platforms. Use the MCP tools in `AGENTS.md` for the main window and inspect both floating layouts directly.

| Exercise | Expected result |
| --- | --- |
| Start muted with permission undecided. Change UID, enable, deny and retry. Stop during a prompt. | No early prompt. System audio continues. Retry uses the chosen UID. Late grants cannot affect another session. |
| With and without an account, check both languages, focus and clipping. Alternate rapidly across windows and reopen Quick. | Controls agree, including during preparation and shutdown when disabled. Timer continues. Another app retains mic access. |
| Pause from each state, toggle, change device or default, reconnect and resume. | No samples during pause. Resume honors the latest choice. Reconnection cannot undo mute. |
| With headphones, play distinct system phrases and speak mic phrases before, during and after mute. Inspect live text and `transcript.md`. | All system phrases survive. Only the before and after mic phrases appear. |
| On macOS repeat with retention on, off and changed mid-call. Listen to retained segments. | System sound continues across mute. Muted speech is absent. Windows has no retention path. |
| Stop muted, start fresh, append, use prepared notes and try a room with an empty roster. | New sessions default on. Prepared calls honor explicit mute. Rooms require mic access and hide the toggle. |
