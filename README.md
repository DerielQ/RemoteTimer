#<img width="1239" height="1269" alt="Neon Teal Hourglass Signal Icon" src="https://github.com/user-attachments/assets/30903564-8125-4c97-aea3-75bb791410a4" />RemoteTimer

A lightweight, real-time stage timer, rundown controller, cue display, and audience Q&A web app built with vanilla JavaScript, `BroadcastChannel` / `localStorage`, and optional Firebase Realtime Database sync.

## Features

- The app provides six task-focused views (switchable via the top navigation bar or `?view=` URL parameter). Note that these are **UI views rather than locked permission roles**—any user can switch between views in the interface unless you add separate authentication or access rules on top.
  - **Controller**: Full show control with live clock, start/pause/reset, previous/next segment, `-1m` / `+1m` adjustments, blackout, visual flash cue, stage cue messages (with optional focus takeover), and rundown timer management.
  - **Operator**: Streamlined transport controls (`Previous`, `Start/Pause`, `Next`, `-1:00`, `+1:00`, `Flash Cue`) plus a cued-next preview.
  - **Viewer**: High-contrast stage confidence monitor with color-coded thresholds (green, amber warning, red danger, and `+` overtime), blackout mode, horizontal mirror/teleprompter toggle, and fullscreen support.
  - **Agenda**: Live schedule showing completed, active (`LIVE`), and upcoming rundown segments along with active stage notes.
  - **Moderator**: Send and toggle stage messages and review or push incoming audience questions directly to the stage screen.
  - **Questions**: Audience question submission form with optional author name and active room indicator.
- **Rundown & Cue Management**:
  - Add segments at the top, end, or inline after any existing segment.
  - Edit segment titles, durations (in minutes), and tags (`CAM 1`, `PANEL`, `MIC`, `CUE`, etc.).
  - Reorder segments via drag-and-drop or up/down buttons, and view total rundown duration (`MM:SS`, hours, and minutes).
  - Add color-coded stage cue messages (`Amber`, `Red`, `Green`), toggle visibility or focus takeover, and delete cues.
- **Multi-Room Support**:
  - Create new rooms (auto-generating a room code from the event name or using a custom code), optionally clone the current rundown, switch rooms, and delete rooms.
  - Persists room metadata (`stagetimer_pro_v2_rooms_index`) and per-room state (`stagetimer_pro_v2_state_<ROOM>`) locally.
- **Real-Time Sync (Local + Cloud)**:
  - Works out of the box with zero backend using `localStorage` and `BroadcastChannel` (`stagetimer_bc_<ROOM>`) across tabs/windows on the same browser.
  - Optional **Firebase Realtime Database** (`firebasejs/11.6.0`) sync across separate devices and networks, configurable via the Sync modal or the `fbcfg` URL parameter.

## Quick Start & Deployment

Because `app.js` uses ES modules and browser storage/APIs, serve it over HTTP/HTTPS (such as **GitHub Pages**, a static host, or a local dev server) rather than opening `file://` directly.

### Run Locally
```bash
# Using Python
python3 -m http.server 8080

# Or using Node / npx
npx serve .
```
Then open `http://localhost:8080` in your browser.

### Expected Project Structure
Make sure your HTML page includes the expected DOM containers and modals referenced by `app.js`, along with a `./hourglass.png` icon asset in the root folder:
- Main root: `#app`
- Modals: `#rooms-modal` (with `#rooms-list`, `#rooms-count`, `#close-rooms-modal`, `#new-room-name`, `#new-room-code`, `#clone-current-chk`, `#create-room-btn`), `#sync-modal` (with `#modal-room-input`, `#modal-firebase-json`, `#close-sync-modal`, `#cancel-sync-btn`, `#save-sync-btn`, `#clear-firebase-btn`), and `#outputs-modal` (with `#outputs-room-label`, `#outputs-link-list`, `#close-outputs-modal`).

## URL Parameters & Device Links

Click **Device Links** in the header to copy or open direct URLs for each view in the active room, or pass query parameters manually:

| Parameter | Purpose | Example |
| :--- | :--- | :--- |
| `room` | Room code (sanitized to uppercase `A-Z`, `0-9`, `_`, `-`, max 32 chars; defaults to `DEMO-EVENT` or last used room) | `?room=KEYNOTE-2026` |
| `view` | Active view (`controller`, `operator`, `viewer`, `agenda`, `moderator`, `questions`) | `?view=viewer` |
| `fbcfg` | URL-encoded JSON string containing your Firebase config (must include `databaseURL`) | `?fbcfg=%7B%22databaseURL%22%3A...%7D` |

## Firebase Realtime Database Setup (Optional)

1. Create a Firebase project and enable **Realtime Database**.
2. Open the sync settings badge/modal in the app and paste your Firebase configuration JSON (including `databaseURL`), or pass it via `?fbcfg=...`.
3. State and room index data sync under `rooms/<ROOM>/state` and `roomsIndex`. You can also click **Save Cloud** in the Controller's **Rundown Timers** panel to push the current room state immediately.
4. To return to local/tab-only mode, click **Clear Config** in the sync modal.
