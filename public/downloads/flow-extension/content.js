const GENERATED_IMAGE_SELECTOR = 'img[alt="Generated image"]';

function extensionFromUrl(url) {
  try {
    const path = new URL(url, location.href).pathname.toLowerCase();
    const match = path.match(/\.(png|jpe?g|webp|gif|avif)(?:$|[?#])/);
    return match ? (match[1] === 'jpeg' ? 'jpg' : match[1]) : 'png';
  } catch { return 'png'; }
}

function absoluteUrl(value) {
  try { return new URL(value, location.href).href; } catch { return ''; }
}

function isScrollable(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  const style = getComputedStyle(el);
  return el.scrollHeight - el.clientHeight > 100 && /(auto|scroll|overlay)/.test(style.overflowY);
}

function stableTop(el) {
  const rect = el.getBoundingClientRect();
  let top = rect.top + window.scrollY;
  let parent = el.parentElement;
  while (parent) {
    if (isScrollable(parent)) top += parent.scrollTop;
    parent = parent.parentElement;
  }
  return top;
}

function isLargeImage(img) {
  const rect = img.getBoundingClientRect();
  const width = Math.max(rect.width, img.naturalWidth || 0);
  const height = Math.max(rect.height, img.naturalHeight || 0);
  return width >= 120 && height >= 90;
}

function recordImage(map, identity, img, tileId = '') {
  if (!img || !isLargeImage(img)) return;
  const raw = img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src');
  const url = absoluteUrl(raw);
  if (!url || !/^https?:\/\//i.test(url) || url.startsWith('data:') || url.includes('favicon')) return;
  const rect = img.getBoundingClientRect();
  map.set(identity, {
    id: identity,
    tileId,
    url: url.split('#')[0],
    top: stableTop(img),
    left: rect.left + window.scrollX,
    area: rect.width * rect.height,
    ext: extensionFromUrl(url)
  });
}

function collectGeneratedImages(map) {
  document.querySelectorAll('[data-tile-id]').forEach((tile) => {
    const tileId = tile.getAttribute('data-tile-id');
    const img = tile.querySelector(GENERATED_IMAGE_SELECTOR) || tile.querySelector('img');
    if (img && tileId) recordImage(map, `tile:${tileId}`, img, tileId);
  });
  document.querySelectorAll(GENERATED_IMAGE_SELECTOR).forEach((img) => {
    if (img.closest('[data-tile-id]')) return;
    const raw = img.currentSrc || img.getAttribute('src');
    const url = absoluteUrl(raw);
    if (url) recordImage(map, `url:${url.split('#')[0]}`, img, '');
  });
}

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function scanAtAllScrollPositions(map) {
  const originalWindowY = window.scrollY;
  const scrollables = [...document.querySelectorAll('*')]
    .filter(isScrollable)
    .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))
    .slice(0, 16);

  collectGeneratedImages(map);
  const windowMax = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const windowStep = Math.max(300, Math.floor(window.innerHeight * 0.65));
  for (let y = 0; y <= windowMax; y += windowStep) {
    window.scrollTo(0, Math.min(y, windowMax));
    await wait(400);
    collectGeneratedImages(map);
  }
  window.scrollTo(0, windowMax);
  await wait(1000);
  collectGeneratedImages(map);

  for (const container of scrollables) {
    const originalTop = container.scrollTop;
    const max = Math.max(0, container.scrollHeight - container.clientHeight);
    const step = Math.max(250, Math.floor(container.clientHeight * 0.6));
    for (let y = 0; y <= max; y += step) {
      container.scrollTop = Math.min(y, max);
      await wait(400);
      collectGeneratedImages(map);
    }
    container.scrollTop = max;
    await wait(1000);
    collectGeneratedImages(map);
    container.scrollTop = originalTop;
  }
  window.scrollTo(0, originalWindowY);
}

async function scanImages() {
  const found = new Map();
  await scanAtAllScrollPositions(found);
  const items = [...found.values()];
  items.sort((a, b) => (b.top - a.top) || (b.left - a.left));
  return items;
}

function findTile(tileId) {
  if (!tileId) return null;
  return [...document.querySelectorAll('[data-tile-id]')]
    .find(el => el.getAttribute('data-tile-id') === tileId) || null;
}

function findImageByUrl(url) {
  const target = absoluteUrl(url).split('#')[0];
  if (!target) return null;
  return [...document.querySelectorAll(GENERATED_IMAGE_SELECTOR)]
    .find(img => absoluteUrl(img.currentSrc || img.getAttribute('src') || '').split('#')[0] === target) || null;
}

function findImageNear(top, left) {
  let best = null;
  let bestDistance = Infinity;
  document.querySelectorAll(GENERATED_IMAGE_SELECTOR).forEach(img => {
    if (!isLargeImage(img)) return;
    const rect = img.getBoundingClientRect();
    const dx = (rect.left + window.scrollX) - Number(left || 0);
    const dy = stableTop(img) - Number(top || 0);
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance) {
      best = img;
      bestDistance = distance;
    }
  });
  return bestDistance < 500 ? best : null;
}

function imageInTile(tile) {
  return tile?.querySelector(GENERATED_IMAGE_SELECTOR) || tile?.querySelector('img') || null;
}

function findTargetImage(tileId, url, top, left) {
  const tile = findTile(tileId);
  const tileImage = imageInTile(tile);
  if (tileImage && (!url || absoluteUrl(tileImage.currentSrc || tileImage.src).split('#')[0] === absoluteUrl(url).split('#')[0])) return tileImage;
  return findImageByUrl(url) || findImageNear(top, left);
}

async function revealAndFind(tileId, url, top, left) {
  let image = findTargetImage(tileId, url, top, left);
  if (image) return image;

  // First try the document position recorded during the full scan.
  window.scrollTo(0, Math.max(0, Number(top || 0) - Math.floor(window.innerHeight * 0.35)));
  await wait(500);
  image = findTargetImage(tileId, url, top, left);
  if (image) return image;

  // If Flow virtualizes an internal media grid, walk its largest scroll
  // containers until the requested URL/tile is mounted again.
  const scrollables = [...document.querySelectorAll('*')]
    .filter(isScrollable)
    .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))
    .slice(0, 6);
  for (const container of scrollables) {
    const originalTop = container.scrollTop;
    const max = Math.max(0, container.scrollHeight - container.clientHeight);
    const step = Math.max(250, Math.floor(container.clientHeight * 0.7));
    for (let y = 0; y <= max; y += step) {
      container.scrollTop = Math.min(y, max);
      await wait(300);
      image = findTargetImage(tileId, url, top, left);
      if (image) return image;
    }
    container.scrollTop = originalTop;
  }
  return findTargetImage(tileId, url, top, left);
}

async function prepareCapture(tileId, url, top, left) {
  const image = await revealAndFind(tileId, url, top, left);
  if (!image) throw new Error('Image card dobara locate nahi hui; Flow ne card ko virtualize kar diya.');
  image.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  await wait(350);
  await image.decode?.().catch(() => {});
  const rect = image.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) throw new Error('Image screen par visible nahi hui.');
  return {
    x: Math.max(0, rect.left),
    y: Math.max(0, rect.top),
    width: Math.min(rect.width, window.innerWidth),
    height: Math.min(rect.height, window.innerHeight),
    devicePixelRatio: window.devicePixelRatio || 1
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'SCAN_FLOW_IMAGES') {
    scanImages().then(images => sendResponse({ images })).catch(error => {
      sendResponse({ error: error?.message || String(error), images: [] });
    });
    return true;
  }
  if (message.type === 'PREPARE_IMAGE_CAPTURE') {
    prepareCapture(message.tileId, message.url, message.top, message.left)
      .then(rect => sendResponse({ ok: true, rect }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
});

// ── AUTOTUBE TRIGGER INTERFACE (v3.1, additive) ─────────────────────
// The AutoTube app (or any page script) can trigger a batch-range download:
//   window.postMessage({ source: 'autotube', type: 'AUTOTUBE_DOWNLOAD_BATCH',
//                        requestId: 'abc', batchNumber: 2, from: 21, to: 40 }, '*')
// Progress + completion come back on the same window:
//   { source: 'autotube-extension', type: 'AUTOTUBE_BATCH_PROGRESS' | 'AUTOTUBE_BATCH_DONE' | 'AUTOTUBE_BATCH_ERROR',
//     requestId, saved, total, files: [names] }
// Files are saved via chrome.downloads to the DEFAULT Downloads folder under
// flow-batch-{batchNumber}/ as {from}.png … {to}.png (bottom-to-top scan order,
// exactly like the manual tool's name mapping).

let autotubeBatchRunning = false;

function autotubePostMessage(type, payload) {
  window.postMessage(Object.assign({ source: 'autotube-extension', type }, payload || {}), '*');
}

async function autotubeCaptureVisible(tileId, url, top, left) {
  // Same round-trip as the manual popup (prepare → captureVisibleTab → rect),
  // but via AUTOTUBE_CAPTURE_ME so the background can read sender.tab and use
  // OUR OWN tab/window ids (a content script cannot know them by itself).
  return chrome.runtime.sendMessage({
    type: 'AUTOTUBE_CAPTURE_ME',
    tileId,
    url,
    top,
    left
  });
}

async function autotubeCropToPngDataUrl(screenshot, rect) {
  // Identical crop to the popup's captureImageBlob: canvas + drawImage crop + PNG.
  const screenshotImage = new Image();
  screenshotImage.src = screenshot;
  await screenshotImage.decode();
  const scale = rect.devicePixelRatio || 1;
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const sw = Math.min(Math.round(rect.width * scale), screenshotImage.naturalWidth - sx);
  const sh = Math.min(Math.round(rect.height * scale), screenshotImage.naturalHeight - sy);
  if (sw < 2 || sh < 2) throw new Error('Captured image ka size invalid hai.');

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const context = canvas.getContext('2d', { alpha: false });
  context.drawImage(screenshotImage, sx, sy, sw, sh, 0, 0, sw, sh);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(result => (result ? resolve(result) : reject(new Error('Image Blob create nahi ho saka.'))), 'image/png');
  });
  // The PNG bytes travel to the background as a base64 data: URL. A blob: URL
  // minted in this page's origin cannot be fetched by the extension service
  // worker (Chrome blocks cross-origin blob: fetches), while data: URLs are
  // downloaded reliably by chrome.downloads.
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('PNG data URL create nahi ho saka.'));
    reader.readAsDataURL(blob);
  });
}

async function autotubeSavePng(pngDataUrl, filename) {
  const response = await chrome.runtime.sendMessage({
    type: 'AUTOTUBE_DOWNLOAD_PNG',
    blobUrl: pngDataUrl,
    filename
  });
  if (!response?.ok) throw new Error(response?.error || 'chrome.downloads se file save nahi hui.');
  return response.downloadId;
}

async function autotubeCaptureWithRetry(image) {
  // Mirrors the popup's captureImageWithRetry: 3 attempts, 700ms backoff.
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await autotubeCaptureVisible(image.tileId, image.url, image.top, image.left);
      if (!response?.ok || !response.screenshot || !response.rect) {
        throw new Error(response?.error || 'capture response invalid tha.');
      }
      return await autotubeCropToPngDataUrl(response.screenshot, response.rect);
    } catch (error) {
      lastError = error;
      await wait(700);
    }
  }
  throw lastError || new Error('Image capture failed.');
}

async function autotubeRunBatch(requestId, batchNumber, from, to) {
  autotubeBatchRunning = true;
  const total = to - from + 1;
  const files = [];
  try {
    autotubePostMessage('AUTOTUBE_BATCH_PROGRESS', { requestId, saved: 0, total, files: [] });
    // Exactly the scan the manual popup uses: bottom-to-top order.
    const images = await scanImages();
    if (images.length < to) {
      throw new Error(`Flow tab par scan par sirf ${images.length} images mili; range ${from}-${to} available nahi. Tamam images generate/load hone dein phir dobara trigger karein.`);
    }
    for (let i = from; i <= to; i += 1) {
      const image = images[i - from];
      const pngDataUrl = await autotubeCaptureWithRetry(image);
      await autotubeSavePng(pngDataUrl, `flow-batch-${batchNumber}/${i}.png`);
      files.push(`${i}.png`);
      autotubePostMessage('AUTOTUBE_BATCH_PROGRESS', { requestId, saved: files.length, total, files: [...files] });
    }
    autotubePostMessage('AUTOTUBE_BATCH_DONE', { requestId, saved: files.length, total, files });
  } catch (error) {
    autotubePostMessage('AUTOTUBE_BATCH_ERROR', {
      requestId,
      saved: files.length,
      total,
      files,
      error: error?.message || String(error)
    });
  } finally {
    autotubeBatchRunning = false;
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== 'autotube' || data.type !== 'AUTOTUBE_DOWNLOAD_BATCH') return;

  const requestId = data.requestId === undefined ? '' : String(data.requestId);
  const fail = (message) => autotubePostMessage('AUTOTUBE_BATCH_ERROR', {
    requestId, saved: 0, total: 0, files: [], error: message
  });

  const from = Number(data.from);
  const to = Number(data.to);
  const batchNumber = Number(data.batchNumber);
  if (!Number.isInteger(from) || !Number.isInteger(to) || !Number.isInteger(batchNumber)
    || from < 1 || to < from || (to - from + 1) > 300 || batchNumber < 1) {
    fail('Invalid AUTOTUBE_DOWNLOAD_BATCH payload: from/to integers chahiye with 1 <= from <= to, at most 300 images per batch, aur batchNumber >= 1.');
    return;
  }
  if (autotubeBatchRunning) {
    fail('busy: pehla batch abhi chal raha hai. AUTOTUBE_BATCH_DONE / AUTOTUBE_BATCH_ERROR ka intezar karein.');
    return;
  }
  autotubeRunBatch(requestId, batchNumber, from, to);
});
