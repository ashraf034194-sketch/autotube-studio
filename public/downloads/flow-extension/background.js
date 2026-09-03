chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== 'CAPTURE_FLOW_IMAGE') return;
  (async () => {
    try {
      const prepared = await chrome.tabs.sendMessage(message.tabId, {
        type: 'PREPARE_IMAGE_CAPTURE',
        tileId: message.tileId
      });
      if (!prepared?.ok) throw new Error(prepared?.error || 'Image card prepare nahi ho saki.');
      const screenshot = await chrome.tabs.captureVisibleTab(message.windowId, {
        format: 'png'
      });
      sendResponse({
        ok: true,
        screenshot,
        rect: prepared.rect
      });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true;
});

// ── AUTOTUBE TRIGGER INTERFACE (v3.1, additive) ─────────────────────
// New message types for the programmatic batch path (contract in README-EXT.md).
// The CAPTURE_FLOW_IMAGE handler above is untouched; these live in a separate
// listener so all v3.0 behavior stays exactly as it was.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== 'AUTOTUBE_CAPTURE_ME' && message.type !== 'AUTOTUBE_DOWNLOAD_PNG') return;
  (async () => {
    try {
      if (message.type === 'AUTOTUBE_CAPTURE_ME') {
        // Same prepare → captureVisibleTab → {ok, screenshot, rect} flow as
        // CAPTURE_FLOW_IMAGE, but the tab/window ids come from _sender.tab —
        // the triggering content script does not know its own tab id, and
        // chrome.tabs.query from the content script would need extra permissions.
        if (!_sender.tab?.id || !_sender.tab?.windowId) {
          throw new Error('AUTOTUBE_CAPTURE_ME sirf Flow tab ke content script se bheja ja sakta hai (sender.tab missing).');
        }
        const prepared = await chrome.tabs.sendMessage(_sender.tab.id, {
          type: 'PREPARE_IMAGE_CAPTURE',
          tileId: message.tileId,
          url: message.url,
          top: message.top,
          left: message.left
        });
        if (!prepared?.ok) throw new Error(prepared?.error || 'Image card prepare nahi ho saki.');
        const screenshot = await chrome.tabs.captureVisibleTab(_sender.tab.windowId, {
          format: 'png'
        });
        sendResponse({
          ok: true,
          screenshot,
          rect: prepared.rect
        });
        return;
      }

      // message.type === 'AUTOTUBE_DOWNLOAD_PNG' — payload { blobUrl, filename }.
      // blobUrl is normally a base64 PNG data: URL minted by the content script
      // (a blob: URL from the page origin cannot be fetched by this service
      // worker, so blob: is tolerated but not what the trigger sends).
      const blobUrl = String(message.blobUrl || '');
      if (!/^(data:image\/[a-z+.-]+;base64,|blob:)/i.test(blobUrl)) {
        throw new Error('Invalid blobUrl: PNG data URL (ya blob URL) hona chahiye.');
      }
      const filename = String(message.filename || '');
      if (!/^[A-Za-z0-9._/-]+$/.test(filename) || filename.startsWith('/') || filename.includes('..')) {
        throw new Error('Invalid filename: sirf letters, numbers, dash, underscore, dot aur forward slash allowed hain.');
      }
      const downloadId = await new Promise((resolve, reject) => {
        chrome.downloads.download(
          { url: blobUrl, filename, saveAs: false, conflictAction: 'overwrite' },
          (id) => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve(id);
          }
        );
      });
      sendResponse({ ok: true, downloadId });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true;
});
