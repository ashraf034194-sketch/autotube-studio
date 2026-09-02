let selectedDirectory = null;

const $ = (id) => document.getElementById(id);

function parseNames(input) {
  const tokens = input.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
  if (!tokens.length) throw new Error('Kam az kam aik image name/number likhein.');
  return tokens;
}

function safeName(value) {
  const name = value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+$/, '_')
    .trim();
  return (name || 'image').slice(0, 180);
}

function setStatus(text, error = false) {
  $('status').textContent = text;
  $('status').style.color = error ? '#fca5a5' : '#bfdbfe';
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id || !tab.url?.startsWith('https://labs.google/fx/tools/flow/')) {
    throw new Error('Pehle Google Flow ka project tab kholen.');
  }
  return tab;
}

async function scanWithRetry(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'SCAN_FLOW_IMAGES' });
  } catch (_firstError) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      await new Promise(resolve => setTimeout(resolve, 250));
      return await chrome.tabs.sendMessage(tabId, { type: 'SCAN_FLOW_IMAGES' });
    } catch (_retryError) {
      throw new Error('Flow tab se connection nahi bana. Extension Reload karein aur Flow page ko Ctrl+R se reload karein.');
    }
  }
}

async function chooseDirectory() {
  if (!('showDirectoryPicker' in window)) {
    throw new Error('Is Chrome version mein exact-folder picker available nahi hai. Chrome update karein.');
  }
  selectedDirectory = await window.showDirectoryPicker({
    id: 'flow-reverse-image-downloader',
    mode: 'readwrite',
    startIn: 'downloads'
  });
  const permission = await selectedDirectory.requestPermission({ mode: 'readwrite' });
  if (permission !== 'granted') {
    selectedDirectory = null;
    throw new Error('Selected folder ke liye write permission nahi mili.');
  }
  $('folderName').textContent = `Selected folder: ${selectedDirectory.name}`;
  $('folderName').style.color = '#bbf7d0';
  setStatus('Exact folder select ho gaya. Ab download start karein.');
}

async function captureImageBlob(tab, image) {
  if (!image.tileId) throw new Error('Image card ki stable identity nahi mili. Flow page ko reload karke dobara try karein.');
  const response = await chrome.runtime.sendMessage({
    type: 'CAPTURE_FLOW_IMAGE',
    tabId: tab.id,
    windowId: tab.windowId,
    tileId: image.tileId,
    url: image.url,
    top: image.top,
    left: image.left
  });
  if (!response?.ok || !response.screenshot || !response.rect) {
    throw new Error(`Flow image capture nahi ho saki: ${response?.error || 'unknown error'}`);
  }

  const screenshot = new Image();
  screenshot.src = response.screenshot;
  await screenshot.decode();
  const scale = response.rect.devicePixelRatio || 1;
  const sx = Math.max(0, Math.round(response.rect.x * scale));
  const sy = Math.max(0, Math.round(response.rect.y * scale));
  const sw = Math.min(Math.round(response.rect.width * scale), screenshot.naturalWidth - sx);
  const sh = Math.min(Math.round(response.rect.height * scale), screenshot.naturalHeight - sy);
  if (sw < 2 || sh < 2) throw new Error('Captured image ka size invalid hai.');

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const context = canvas.getContext('2d', { alpha: false });
  context.drawImage(screenshot, sx, sy, sw, sh, 0, 0, sw, sh);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Image Blob create nahi ho saka.')), 'image/png');
  });
}

async function captureImageWithRetry(tab, image) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await captureImageBlob(tab, image);
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 700));
    }
  }
  throw lastError || new Error('Image capture failed.');
}

async function saveBlob(directory, filename, blob) {
  const fileHandle = await directory.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(blob);
  } finally {
    await writable.close();
  }
}

$('chooseFolder').addEventListener('click', async () => {
  try {
    await chooseDirectory();
  } catch (e) {
    if (e?.name !== 'AbortError') setStatus(e.message || String(e), true);
  }
});

$('download').addEventListener('click', async () => {
  $('download').disabled = true;
  try {
    if (!selectedDirectory) throw new Error('Pehle "Exact folder choose karein" button se destination folder select karein.');
    const names = parseNames($('names').value);
    const tab = await getActiveTab();
    setStatus('Flow ki tamam images scan ho rahi hain...\nPage ko neeche tak scroll kiya ja raha hai.');
    const response = await scanWithRetry(tab.id);
    if (response?.error) throw new Error(response.error);
    const images = response?.images || [];
    if (!images.length) throw new Error('Koi image nahi mili. Flow project ko khol kar images load hone dein.');

    const count = Math.min(names.length, images.length);
    let saved = 0;
    const failed = [];
    for (let i = 0; i < count; i += 1) {
      setStatus(`Image ${i + 1}/${count} save ho rahi hai...\nFolder: ${selectedDirectory.name}`);
      try {
        const blob = await captureImageWithRetry(tab, images[i]);
        await saveBlob(selectedDirectory, `${safeName(names[i])}.png`, blob);
        saved += 1;
      } catch (error) {
        failed.push(`${names[i]} (${error?.message || 'capture failed'})`);
      }
    }
    const extraNames = names.length - count;
    const suffix = extraNames > 0 ? `\n${extraNames} names ke liye image available nahi thi.` : '';
    const failedSuffix = failed.length ? `\nRetry ke baad bhi ${failed.length} image fail hui: ${failed.join(', ')}` : '';
    setStatus(`${saved} images exact selected folder mein save ho gayi hain. Order: neeche se upar.${suffix}${failedSuffix}`);
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    $('download').disabled = false;
  }
});

chrome.storage.local.get(['names'], (v) => {
  if (v.names) $('names').value = v.names;
});
$('names').addEventListener('input', () => chrome.storage.local.set({ names: $('names').value }));
