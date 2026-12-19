# JXR

JXR is an offline Windows desktop MVP for creating screenshot-led SACCO workflow guides. It is built with React, TypeScript, and Tauri.

## Development

Prerequisites: Node.js/npm, Rust, and the Windows C++ build tools required by Tauri.

```powershell
npm install
npm run tauri dev
```

Create a Windows build with:

```powershell
npm run tauri build
```

## Current MVP

- Select a visible application window and record mouse clicks and wheel scrolling in that process.
- Capture the visible desktop region around the selected application so open pop-up menus are included; add a green click marker and label accessible controls.
- Capture Enter as a generic screenshot-only action when the selected application is foreground; never store the key name or typed characters.
- Encode captured screenshots as JPEG at quality 88 to keep text readable while reducing PDF size.
- Mark the recorded click position with a high-contrast ring in each captured screenshot.
- Review screenshots for member data and other visible windows before sharing; manual redaction is available.
- Include safe control details such as accessible name, type, automation ID, class, framework, and parent path when available.
- Do not record typed keystrokes or field contents. Screenshots can show entered data, so review and redact before sharing.
- Pause, resume, and stop a temporary recording.
- Edit step titles, navigation paths, and notes; reorder or remove steps; add screenshots.
- Manually apply flattened black masks to screenshots.
- Export a PDF guide to a user-selected location.
- Keep the working session in memory only. Closing the app discards it after confirmation.

Control labels depend on what the selected application exposes through Windows UI Automation. Unavailable names fall back to control type or coordinates; edit-field contents are never read. Legacy SACCO screens, process-owned dialogs, and display scaling still need validation against the running application.

See [implementation-plan.md](./implementation-plan.md) for the agreed scope, phases, acceptance criteria, and validation risks.
