---
name: xtapp-store-publish
description: Take a working XTApp from preview to the store - listing text, cover/icon/screenshots, push to the user's device for a self-test, submit for review, then track versions. Use when the user asks to publish, list, submit, release, update the store page, push to their device, roll back or unlist an XTApp.
---

Publishing continues the preview flow. Every step runs inside the official Studio preview page that `run_xtapp_preview` opened for this `projectDir`, using the author's own login. The plugin holds no credentials. If the page is signed out, ask the user to sign in there; never fill credentials.

## The order

1. **Code and preview.** `run_xtapp_preview` with the absolute `projectDir`; fix until it runs on X4 Pro and X4 Classic.
2. **Listing text.** `xtapp_store_listing action=get` shows the draft, the categories and `missingForSubmit`. Then `action=set` with `title`, `subtitle` (one-line selling point), `description`, `gameplay` (how to play and controls), `category`, `devices`, `releaseNotes`. Write the description as an ad: open with the scene and the fun, 3-5 "short title: one line" highlights, then prerequisites (network, keys, Pro only). Do not mention API or firmware versions, frame rates, or tools used.
3. **Store images.** `xtapp_store_media`:
   - `generate kind=cover`: 1200x675 cover from the current preview frame. Navigate to the best-looking screen first and pass `returnImage: true` to look at it.
   - `generate kind=icon`: 512x512 store icon. `generate kind=device_icons`: the 88x88 / 200x150 on-device icons, written into the Studio project; then `pull_xtapp_studio_source`.
   - `screenshot slot=1..8`: up to 8 screenshots, X4 Pro screens first and X4 Classic right after them, any split (for example 3 Pro + 2 Classic). Each shot is tagged with the preview's device. Switch with `run_xtapp_preview device=...`, navigate, then capture. Fill slots in order with no gaps; a Pro shot cannot follow a Classic one.
   - `upload` takes a local PNG/JPEG/WEBP when the user supplies art.
4. **Device self-test.** `push_xtapp_to_device action=list_devices`, then `action=push`. The device downloads it into Pushed Apps. Ask the user to open it and check. Never operate the device for them.
5. **Submit for review.** Only after the user says to. `submit_xtapp_for_review confirm=true` saves the project to the cloud workspace and submits. The first listing and every new version both go through review; there is no way to skip it. Bump `manifest.version` for a new version.
6. **Track.** `xtapp_store_manage action=status` shows the review state, install code and versions.

## Actions that need the user's go-ahead

`submit_xtapp_for_review`, and `xtapp_store_manage` `withdraw` / `release` / `unlist` / `rollback`, and `xtapp_project_snapshots restore` change what users see or replace the work. Ask first, then pass `confirm: true`. `release` only puts live a version that already passed review with `releaseMode=manual`. `rollback` switches the live app back to an older approved version (`submissionId` from `versions`).

Before risky edits or before submitting, `xtapp_project_snapshots action=create`. To undo, `action=restore` then `pull_xtapp_studio_source overwrite=true`.

Apps with desktop widgets: `capture_xtapp_widget_preview` renders each tile as the device desktop draws it.
