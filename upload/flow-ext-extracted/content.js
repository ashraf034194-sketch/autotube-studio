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
