# Flow Reverse Image Downloader — v3.1.0 (AutoTube trigger interface)

v3.1 adds **one thing on top of v3.0**: a programmatic trigger interface so the
AutoTube app (or any script running on the Flow page) can download a **batch
range** of generated images without opening the popup. The manual popup flow
(type names → pick an exact folder → "Scan aur exact folder mein save karein")
is **completely unchanged** — every v3.0 file only gained code at the end.

## postMessage contract (trigger)

Run this on the Flow tab (AutoTube page, devtools console, or any script that
shares that window — e.g. via Playwright `page.evaluate`):

```js
// Trigger batch 2 = images 21..40 (bottom-to-top order, same as the manual tool):
window.postMessage({
  source: 'autotube',          // must be exactly 'autotube'
  type: 'AUTOTUBE_DOWNLOAD_BATCH', // must be exactly this type
  requestId: 'batch-2-1699',   // any string/number — echoed back on every event
  batchNumber: 2,              // integer >= 1 → folder name flow-batch-2
  from: 21,                    // integer >= 1 (1 = bottom-most image)
  to: 40                       // integer, from <= to, max 300 images per batch
}, '*');
```

### Response events (same `window`, `source: 'autotube-extension'`)

```js
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const d = event.data;
  if (!d || d.source !== 'autotube-extension') return;

  if (d.type === 'AUTOTUBE_BATCH_PROGRESS') {
    // { requestId, saved, total, files }  — saved/total so far (fires after every file,
    // plus once with saved: 0 right after the batch is accepted)
  } else if (d.type === 'AUTOTUBE_BATCH_DONE') {
    // { requestId, saved, total, files }  — batch finished; files = ['21.png', '22.png', …]
  } else if (d.type === 'AUTOTUBE_BATCH_ERROR') {
    // { requestId, saved, total, files, error } — fatal error (invalid payload,
    // 'busy: …' if a batch is already running, capture/download failure, …)
  }
});
```

| Event | Fields |
|---|---|
| `AUTOTUBE_BATCH_PROGRESS` | `requestId`, `saved` (files saved so far), `total` (= to−from+1), `files` (names saved so far) |
| `AUTOTUBE_BATCH_DONE` | `requestId`, `saved`, `total`, `files` (all names, in order) |
| `AUTOTUBE_BATCH_ERROR` | `requestId`, `saved`, `total`, `files` (partial), `error` (message) |

Only one batch runs at a time — a second trigger while busy gets
`AUTOTUBE_BATCH_ERROR` with `error: 'busy: …'`. Each image is captured with up
to 3 attempts (700 ms backoff), exactly like the manual tool.

## Where files land

Programmatic batches are saved by `chrome.downloads` into your **default
Downloads folder** (not the popup's folder picker):

```
Downloads/flow-batch-2/21.png … Downloads/flow-batch-2/40.png
```

`from`/`to` map onto the bottom-to-top scan order, so the file numbers match
the manual tool's name mapping. Existing files with the same name are
overwritten.

**First-run note:** v3.1 adds the `downloads` permission (Chrome shows a
"Read and change your downloads" warning when you load the extension — that is
expected for an unpacked dev extension; the permission is granted at install
time, no prompt per batch).

## Install (same as v3.0)

1. Unzip `flow-extension-v3.1.zip` (or use this folder directly).
2. Open `chrome://extensions` → enable **Developer mode**.
3. Click **Load unpacked** → choose the folder that contains `manifest.json`.
4. Open your Flow project (works on both `labs.google/fx/tools/flow/*` and the
   new `flow.google.com/*`) and let the images load.

## Manual popup flow — unchanged

The popup (names → "Exact folder choose karein" → "Scan aur exact folder mein
save karein", File System Access API, no Downloads API) behaves exactly as in
v3.0. v3.1 only *adds* the programmatic path described above.
