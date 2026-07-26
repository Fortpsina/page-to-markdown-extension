// background.js
// Персистентная фоновая страница (Manifest V2). Координирует работу:
// - инжектирует content.js в активную вкладку по запросу из popup
// - скачивает изображения в обход CORS (у фоновой страницы с host permissions
//   есть привилегия делать кросс-доменные запросы, недоступная скрипту страницы)
// - формирует и сохраняет итоговый .md файл через downloads API

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // ограничение на одну картинку — 4 МБ

function blobToDataUri(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function fetchImage(url) {
  try {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) return { ok: false, reason: 'http_' + resp.status };
    const blob = await resp.blob();
    if (blob.size > MAX_IMAGE_BYTES) return { ok: false, reason: 'too_large' };
    const dataUri = await blobToDataUri(blob);
    return { ok: true, dataUri };
  } catch (e) {
    return { ok: false, reason: 'error' };
  }
}

async function getActiveTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function ensureContentScript(tabId) {
  try {
    await browser.tabs.sendMessage(tabId, { type: 'ping' });
    return true;
  } catch (e) {
    // не отвечает — значит ещё не внедрён (или страница была перезагружена)
    await browser.tabs.executeScript(tabId, { file: 'lib/turndown.js' });
    await browser.tabs.executeScript(tabId, { file: 'lib/turndown-plugin-gfm.js' });
    await browser.tabs.executeScript(tabId, { file: 'content.js' });
    return true;
  }
}

function sanitizeForDownloadApi(name) {
  // downloads.download требует относительный путь без запрещённых символов
  return name.replace(/[\\/:*?"<>|\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim();
}

async function handleProcess(msg) {
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    return { error: 'Не удалось определить активную вкладку.' };
  }
  if (!/^https?:|^file:/.test(tab.url || '')) {
    return { error: 'Эта страница защищена браузером — расширение не может получить к ней доступ (например, about:, страницы настроек или магазин дополнений).' };
  }

  try {
    await ensureContentScript(tab.id);
  } catch (e) {
    return { error: 'Не удалось подключиться к странице. Обновите страницу и попробуйте снова.' };
  }

  let result;
  try {
    result = await browser.tabs.sendMessage(tab.id, { type: 'extract', options: msg.options });
  } catch (e) {
    return { error: 'Страница не ответила. Обновите вкладку и попробуйте снова.' };
  }

  if (!result || typeof result.markdown !== 'string') {
    return { error: 'Не удалось извлечь содержимое страницы.' };
  }

  if (msg.action === 'download') {
    const blob = new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    let baseName = sanitizeForDownloadApi(msg.filename || result.filename || 'page');
    baseName = baseName.replace(/\.md$/i, '') || 'page';
    const filename = baseName + '.md';

    let downloadId;
    try {
      downloadId = await browser.downloads.download({
        url: objectUrl,
        filename,
        saveAs: false,
      });
    } catch (e) {
      URL.revokeObjectURL(objectUrl);
      return { error: 'Не удалось начать скачивание файла.' };
    }

    const listener = (delta) => {
      if (delta.id === downloadId && delta.state && ['complete', 'interrupted'].includes(delta.state.current)) {
        URL.revokeObjectURL(objectUrl);
        browser.downloads.onChanged.removeListener(listener);
      }
    };
    browser.downloads.onChanged.addListener(listener);
  }

  return result;
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'fetchImage') {
    return fetchImage(msg.url);
  }
  if (msg.type === 'process') {
    return handleProcess(msg);
  }
  return undefined;
});
