# Coworking & Business Hub — live floor plan

المخطط الهندسي الموحد لمساحة العمل، مع تعديل مباشر بين أي شخصين يفتحون نفس الرابط.

A static page (GitHub Pages) whose plan data is stored in a Google Sheet through a
small Google Apps Script web app, so two people looking at the same link see each
other's changes within a couple of seconds.

## Files

- `index.html` — the floor plan editor (single file, no build step).
- `live-sync.js` — the sync client: pulls changes, pushes edits, locks the page for
  anyone who has not entered the editor code.

## How access works

- **Viewing** is open: anyone with the link sees the current plan.
- **Editing** needs the editor code. Click the small pill in the bottom-left corner,
  type the code once; this browser remembers it. Without the code the page is
  read-only and nothing you do can change the shared plan.

No secret is stored in this repository or in the page. The editor code lives only in
the Apps Script project, and the browser keeps it locally after it is entered.

## How it syncs

- The plan is one JSON document (the list of walls, doors, cameras, cables, labels).
- An edit is saved locally, then sent to the Sheet about 0.7 s after you stop.
- Every open page asks the Sheet for anything newer every 2 seconds.
- Changes are last-write-wins: one editor at a time keeps it simple and predictable.

## Changing the backend

The web app URL is set in the `LIVE_SYNC_CONFIG` block at the end of `index.html`.
The backend source is the Apps Script project "Sahly Coworking Hub - Live Sync Backend".
