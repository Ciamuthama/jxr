# SACCO Workflow Guide Recorder — Implementation Plan

## Product goal

An offline Windows desktop application for turning SACCO system workflows into editable, screenshot-led how-to guides. Staff choose the application window, perform a task, review the captured steps, add explanations, manually redact sensitive areas, and export a PDF guide.

The first release is a guide recorder, not a test-management system. It does not integrate with the SACCO system, upload recordings, or retain sessions after the recorder closes.

## Confirmed requirements

- React + Tauri desktop application; x64 Windows target; English-only and offline.
- User selects a window to record.
- Capture a screenshot after mouse actions in the selected application and include its related pop-up windows.
- Record a navigation trail; let the user edit step labels and add explanations and screenshots.
- Allow manual redaction before export.
- Export a PDF containing a contents page, navigation, screenshots, and notes.
- User chooses where to save the PDF.
- No session recovery after closing. Warn before discarding an unexported guide.

## MVP scope

### Included

1. Enumerate visible windows and allow the user to select the SACCO application.
2. Start, pause, resume, and stop a temporary recording session.
3. Listen for mouse clicks and wheel actions, plus Enter as a generic screenshot-only action when the selected app is foreground; do not retain key names or typed text.
4. Capture the visible desktop region around the selected application after a short settling delay, including visible related pop-ups, and mark the action point in the screenshot.
5. Create an editable step for each captured mouse action. Use Windows UI Automation for accessible control names and types, linked labels for edit fields, and a coordinate fallback when semantics are unavailable.
6. Edit the guide title, step title, navigation label, and notes; reorder/delete steps; add a screenshot from a file.
7. Manually black out screenshot areas and flatten the redaction into the image used for export.
8. Create a paginated PDF and write it to disk at the location chosen by the user.
9. Keep session content in memory only and confirm before closing with unsaved work.

### Not in the first MVP

- Resume/reopen sessions after closing.
- Central storage, user accounts, collaboration, permissions, analytics, or workflow test management.
- Complete semantic identification of every control. Legacy application controls may not expose accessible names; users can edit the captured navigation label.
- Capturing typed text, credentials, or identifying key values. Enter may create a generic screenshot-only action.

## Technical approach

- **Frontend:** React + TypeScript for recording controls, temporary session editor, screenshot review/redaction, and PDF layout.
- **Desktop shell:** Tauri v2 with a Rust backend for Windows window enumeration, mouse-action monitoring, UI Automation, display-region screenshots, and OS file operations.
- **Action filtering:** Mouse events require the action position to belong to the selected application process; Enter requires the selected app to be foreground. Do not retain typed input or edit-field contents. Validate process-owned dialogs against the running legacy app.
- **Session data:** In-memory step records and image data; closing the app discards the session after confirmation.
- **Export:** Generate the PDF locally and write it to the path selected by the user.
- **No network services or SACCO source-code integration.**

## Delivery phases

### Phase 1 — Recorder foundation (MVP in progress)

- Scaffold the React/Tauri app.
- Select a visible window, record/pause/stop, and capture screenshots for mouse actions in the selected process.
- Build an editable step list with title, navigation label, notes, and screenshot import.
- Add manual redaction and local PDF export.
- Add unsaved-session confirmation.

### Phase 2 — Validate on the SACCO application

- Exercise member creation and activation with non-production/test data.
- Verify VB6 window enumeration, click coordinates, dialog ownership, screenshot fidelity, and display scaling.
- Read control names, types, automation IDs, classes, frameworks, and safe parent paths through Windows UI Automation; preserve editable labels and coordinate fallbacks.
- Confirm redaction is flattened and no unredacted screenshot is included in the exported archive.

### Phase 3 — Pilot and package

- Run a short staff pilot and refine confusing labels and PDF layout.
- Build and test a signed x64 Windows installer/executable, if company signing is available.
- Document offline installation and the recording/redaction/export workflow.

## MVP acceptance criteria

- The user can choose the SACCO window, record mouse actions, pause/resume, and stop.
- A click or wheel action within the selected process creates a step with a screenshot and editable action label; actions elsewhere do not.
- Accessible controls are identified where exposed; edit-field values, typed characters, and key names are not recorded.
- Related pop-ups are captured when they are identifiable as part of the selected application.
- The user can edit, reorder, delete, and supplement steps; redacted pixels remain black in the exported PDF.
- Export creates a PDF at the chosen location with a contents page, screenshots, navigation labels, and notes.
- Closing with an unexported session prompts for confirmation; closing discards it and there is no resume flow.
- The application works without network access; Enter can create a screenshot-only step without storing key names or typed text.

## Known risks and validation points

- The supplied system is a legacy Visual Basic desktop application, so some controls may not expose accessible names. A human-editable path and coordinate fallback remain necessary.
- Separate-process dialogs may not share the main application PID; validate actual dialog ownership and capture behavior during the Phase 2 pilot.
- Window capture and global click monitoring can vary with display scaling, minimized windows, elevated applications, and Windows security boundaries.
- Screenshots may contain member information. Redaction must be reviewed before export; use only approved test data during development and validation.
