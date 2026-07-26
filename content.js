// content.js
// Работает в контексте страницы. Извлекает содержимое, очищает его согласно
// настройкам пользователя и конвертирует в Markdown с помощью Turndown.
// Скрипт защищён от повторной инъекции флагом window.__pageToMdLoaded.

if (!window.__pageToMdLoaded) {
  window.__pageToMdLoaded = true;

  const MAX_EMBED_IMAGES = 60; // сколько картинок максимум встраиваем как base64
  const CONCURRENCY = 6; // параллельных запросов на скачивание картинок

  // ---------- вспомогательные функции ----------

  function resolveUrl(raw, base) {
    if (!raw) return null;
    try {
      return new URL(raw, base).href;
    } catch (e) {
      return null;
    }
  }

  function pickImageCandidate(img) {
    if (img.currentSrc) return img.currentSrc;
    const attrs = ['data-src', 'data-lazy-src', 'data-original', 'srcset', 'data-srcset', 'src'];
    for (const attr of attrs) {
      const v = img.getAttribute(attr);
      if (v) {
        if (attr.toLowerCase().includes('srcset')) {
          const first = v.split(',')[0].trim().split(/\s+/)[0];
          if (first) return first;
        } else {
          return v;
        }
      }
    }
    // запасной вариант: <picture><source srcset="...">
    const picture = img.closest && img.closest('picture');
    if (picture) {
      const source = picture.querySelector('source[srcset]');
      if (source) {
        const first = source.getAttribute('srcset').split(',')[0].trim().split(/\s+/)[0];
        if (first) return first;
      }
    }
    return null;
  }

  // Проверка видимости для «живого» DOM (есть computed style)
  function isVisibleLive(el) {
    if (el.hidden) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    let style;
    try {
      style = window.getComputedStyle(el);
    } catch (e) {
      return true; // не смогли проверить — оставляем
    }
    if (!style) return true;
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (parseFloat(style.opacity) === 0) return false;
    return true;
  }

  // Упрощённая проверка видимости для «сырого» HTML без рендера (режим без JS)
  function isVisibleHeuristic(el) {
    if (el.hidden) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const styleAttr = (el.getAttribute && el.getAttribute('style') || '').toLowerCase();
    if (/display\s*:\s*none/.test(styleAttr)) return false;
    if (/visibility\s*:\s*hidden/.test(styleAttr)) return false;
    return true;
  }

  const DROP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'video', 'audio', 'iframe', 'embed', 'object', 'canvas']);

  // Рекурсивно клонирует дерево, отбрасывая скрытые/ненужные узлы.
  function cloneFiltered(node, ctx, stats) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.cloneNode(true);
    }
    if (node.nodeType === Node.COMMENT_NODE) {
      return null;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }
    const tag = node.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) {
      if (['video', 'audio', 'iframe', 'embed', 'object', 'canvas'].includes(tag)) stats.droppedMedia++;
      return null;
    }
    if (ctx.hideInvisible && !ctx.visibilityCheck(node)) {
      return null;
    }
    if (tag === 'svg') {
      if (!ctx.includeMedia) return null;
      // встраиваем инлайн-svg как data URI (без сети)
      try {
        const serialized = new XMLSerializer().serializeToString(node);
        const dataUri = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(serialized)));
        const img = document.createElement('img');
        img.setAttribute('src', dataUri);
        img.setAttribute('alt', node.getAttribute('aria-label') || 'svg');
        return img;
      } catch (e) {
        return null;
      }
    }

    const clone = node.cloneNode(false);
    // сохраняем ссылки/картинки как абсолютные URL сразу на этапе клонирования
    if (tag === 'a') {
      const abs = resolveUrl(node.getAttribute('href'), ctx.baseUrl);
      if (abs) clone.setAttribute('href', abs);
    }
    if (tag === 'img') {
      stats.totalImages++;
      const candidate = pickImageCandidate(node);
      const abs = resolveUrl(candidate, ctx.baseUrl);
      if (abs) clone.setAttribute('src', abs);
      else clone.removeAttribute('src');
      if (!node.getAttribute('alt')) clone.setAttribute('alt', '');
    }

    for (const child of Array.from(node.childNodes)) {
      const c = cloneFiltered(child, ctx, stats);
      if (c) clone.appendChild(c);
    }
    return clone;
  }

  function stripLinks(root) {
    const anchors = Array.from(root.querySelectorAll('a'));
    anchors.forEach((a) => {
      const parent = a.parentNode;
      if (!parent) return;
      while (a.firstChild) parent.insertBefore(a.firstChild, a);
      parent.removeChild(a);
    });
  }

  async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let idx = 0;
    async function worker() {
      while (idx < items.length) {
        const current = idx++;
        results[current] = await fn(items[current], current);
      }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    await Promise.all(workers);
    return results;
  }

  async function embedImages(root, warnings) {
    const imgs = Array.from(root.querySelectorAll('img')).filter((img) => {
      const src = img.getAttribute('src');
      return src && !src.startsWith('data:');
    });
    const toEmbed = imgs.slice(0, MAX_EMBED_IMAGES);
    const rest = imgs.slice(MAX_EMBED_IMAGES);

    if (rest.length > 0) {
      warnings.push(`Встроены только первые ${MAX_EMBED_IMAGES} изображений, ещё ${rest.length} оставлены как внешние ссылки.`);
    }

    let failCount = 0;
    await mapLimit(toEmbed, CONCURRENCY, async (img) => {
      const url = img.getAttribute('src');
      try {
        const resp = await browser.runtime.sendMessage({ type: 'fetchImage', url });
        if (resp && resp.ok) {
          img.setAttribute('src', resp.dataUri);
        } else {
          failCount++;
        }
      } catch (e) {
        failCount++;
      }
    });

    if (failCount > 0) {
      warnings.push(`Не удалось встроить ${failCount} изображени${failCount === 1 ? 'е' : 'й'} (защита CORS, слишком большой размер или сбой сети) — оставлены как внешние ссылки.`);
    }
  }

  function formatDate(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function sanitizeFilename(name) {
    let s = (name || 'page').trim();
    s = s.replace(/[\\/:*?"<>|\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim();
    if (s.length > 120) s = s.slice(0, 120).trim();
    return s || 'page';
  }

  function buildTurndownService() {
    const service = new TurndownService({
      headingStyle: 'atx',
      hr: '---',
      bulletListMarker: '-',
      codeBlockStyle: 'fenced',
      emDelimiter: '*',
    });
    if (window.turndownPluginGfm && window.turndownPluginGfm.gfm) {
      service.use(window.turndownPluginGfm.gfm);
    }
    return service;
  }

  async function getSourceDocument(options, warnings) {
    if (!options.disableJs) {
      return { doc: document, root: document.body, baseUrl: document.baseURI, live: true };
    }
    try {
      const resp = await fetch(location.href, { credentials: 'include', cache: 'no-store' });
      const html = await resp.text();
      const parser = new DOMParser();
      const parsed = parser.parseFromString(html, 'text/html');
      if (!parsed.body || parsed.body.children.length === 0) {
        warnings.push('Исходный HTML почти пуст — вероятно, страница целиком строится через JavaScript (SPA). Показан результат без выполнения скриптов, как и запрошено.');
      }
      return { doc: parsed, root: parsed.body || parsed.documentElement, baseUrl: location.href, live: false };
    } catch (e) {
      warnings.push('Не удалось загрузить исходный HTML без JavaScript, использован текущий отображённый DOM.');
      return { doc: document, root: document.body, baseUrl: document.baseURI, live: true };
    }
  }

  async function extractMarkdown(options) {
    const warnings = [];
    const { root: sourceRoot, baseUrl, live } = await getSourceDocument(options, warnings);

    const ctx = {
      hideInvisible: !!options.hideInvisible,
      visibilityCheck: live ? isVisibleLive : isVisibleHeuristic,
      includeMedia: !!options.includeMedia,
      baseUrl,
    };

    const stats = { totalImages: 0, droppedMedia: 0 };
    const filteredRoot = cloneFiltered(sourceRoot, ctx, stats) || document.createElement('div');

    if (!options.includeMedia) {
      filteredRoot.querySelectorAll('img').forEach((el) => el.remove());
    } else {
      await embedImages(filteredRoot, warnings);
    }

    if (!options.keepLinks) {
      stripLinks(filteredRoot);
    }

    if (stats.droppedMedia > 0) {
      warnings.push(`Пропущено элементов видео/аудио/встроенных фреймов: ${stats.droppedMedia} (в Markdown их корректно представить нельзя).`);
    }

    const turndownService = buildTurndownService();
    let bodyMarkdown = turndownService.turndown(filteredRoot.innerHTML || '');
    bodyMarkdown = bodyMarkdown.replace(/\n{3,}/g, '\n\n').trim();

    const title = document.title || location.hostname;
    let markdown = bodyMarkdown;
    if (options.metadataHeader) {
      const header = [
        `# ${title}`,
        '',
        `**Источник:** ${location.href}`,
        `**Сохранено:** ${formatDate(new Date())}`,
        options.disableJs ? '**Режим:** без выполнения JavaScript (исходный HTML)' : '**Режим:** отображённая страница (DOM после выполнения JS)',
        '',
        '---',
        '',
      ].join('\n');
      markdown = header + bodyMarkdown;
    }

    const bytes = new TextEncoder().encode(markdown).length;
    const tokensApprox = Math.round(markdown.length / 4);

    return {
      markdown,
      bytes,
      tokensApprox,
      warnings,
      filename: sanitizeFilename(title),
      title,
      url: location.href,
    };
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'ping') {
      return Promise.resolve({ pong: true });
    }
    if (msg.type === 'extract') {
      return extractMarkdown(msg.options || {});
    }
    return undefined;
  });
}
