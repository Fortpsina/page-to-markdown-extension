// popup.js — UI-логика всплывающего окна.

const els = {
  media: document.getElementById('opt-media'),
  links: document.getElementById('opt-links'),
  metadata: document.getElementById('opt-metadata'),
  invisible: document.getElementById('opt-invisible'),
  nojs: document.getElementById('opt-nojs'),
  filename: document.getElementById('filename'),
  sizeValue: document.getElementById('sizeValue'),
  tokensValue: document.getElementById('tokensValue'),
  scaleStatus: document.getElementById('scaleStatus'),
  warnings: document.getElementById('warnings'),
  error: document.getElementById('error'),
  downloadBtn: document.getElementById('downloadBtn'),
};

let requestNonce = 0;
let lastGoodFilename = 'page';

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

function formatTokens(n) {
  return new Intl.NumberFormat('ru-RU').format(n);
}

function collectOptions() {
  return {
    includeMedia: els.media.checked,
    keepLinks: els.links.checked,
    metadataHeader: els.metadata.checked,
    hideInvisible: els.invisible.checked,
    disableJs: els.nojs.checked,
  };
}

function setBusy(isBusy) {
  els.scaleStatus.textContent = isBusy ? 'считаем…' : '';
  els.scaleStatus.classList.toggle('visible', isBusy);
  els.downloadBtn.disabled = isBusy;
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
  els.sizeValue.textContent = '—';
  els.tokensValue.textContent = '≈ — токенов для нейросети';
  els.warnings.hidden = true;
  els.warnings.innerHTML = '';
  els.downloadBtn.disabled = true;
}

function clearError() {
  els.error.hidden = true;
  els.error.textContent = '';
}

function showWarnings(list) {
  els.warnings.innerHTML = '';
  if (!list || list.length === 0) {
    els.warnings.hidden = true;
    return;
  }
  list.forEach((w) => {
    const li = document.createElement('li');
    li.textContent = w;
    els.warnings.appendChild(li);
  });
  els.warnings.hidden = false;
}

async function recompute() {
  const nonce = ++requestNonce;
  setBusy(true);
  let result;
  try {
    result = await browser.runtime.sendMessage({
      type: 'process',
      action: 'estimate',
      options: collectOptions(),
    });
  } catch (e) {
    result = { error: 'Не удалось связаться с фоновым процессом расширения.' };
  }
  if (nonce !== requestNonce) return; // пришёл устаревший ответ — игнорируем
  setBusy(false);

  if (!result || result.error) {
    showError((result && result.error) || 'Не удалось посчитать вес файла.');
    return;
  }

  clearError();
  els.downloadBtn.disabled = false;
  els.sizeValue.textContent = formatBytes(result.bytes);
  els.tokensValue.textContent = `≈ ${formatTokens(result.tokensApprox)} токенов для нейросети`;
  showWarnings(result.warnings);

  if (result.filename) {
    lastGoodFilename = result.filename;
    if (!els.filename.dataset.userEdited) {
      els.filename.value = result.filename;
    }
  }
}

const debouncedRecompute = (() => {
  let t = null;
  return () => {
    clearTimeout(t);
    t = setTimeout(recompute, 250);
  };
})();

[els.media, els.links, els.metadata, els.invisible, els.nojs].forEach((el) => {
  el.addEventListener('change', debouncedRecompute);
});

els.filename.addEventListener('input', () => {
  els.filename.dataset.userEdited = '1';
});

els.downloadBtn.addEventListener('click', async () => {
  els.downloadBtn.disabled = true;
  const originalLabel = els.downloadBtn.textContent;
  els.downloadBtn.textContent = 'Сохраняем…';
  let result;
  try {
    result = await browser.runtime.sendMessage({
      type: 'process',
      action: 'download',
      options: collectOptions(),
      filename: (els.filename.value || lastGoodFilename).trim(),
    });
  } catch (e) {
    result = { error: 'Не удалось связаться с фоновым процессом расширения.' };
  }
  els.downloadBtn.textContent = originalLabel;
  els.downloadBtn.disabled = false;

  if (!result || result.error) {
    showError((result && result.error) || 'Не удалось сохранить файл.');
    return;
  }
  clearError();
  showWarnings(result.warnings);
  els.downloadBtn.textContent = 'Сохранено ✓';
  setTimeout(() => { els.downloadBtn.textContent = originalLabel; }, 1400);
});

recompute();
