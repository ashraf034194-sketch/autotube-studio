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
