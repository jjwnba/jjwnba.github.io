(() => {
  if (window.__jjwPageTranslate) return;
  window.__jjwPageTranslate = true;

  const GITEE_API_URL = 'https://giteeai.zvo.cn/translate.json';
  const MYMEMORY_API_URL = 'https://api.mymemory.translated.net/get';
  const LANG_MAP = { en: 'english', ja: 'japanese' };
  const MYMEMORY_LANG = { en: 'en', ja: 'ja' };
  const LANG_LABELS = { zh: '中文', en: 'English', ja: '日本語' };
  const SKIP_SELECTOR =
    'script,style,noscript,svg,pre,code,textarea,input,select,option,#live2d-widget,#translation-status,#waline-comments,#blog-music,#translate-panel,#translate-switch,.notranslate,[translate="no"]';
  const HAS_CJK = /[\u4e00-\u9fff]/;
  const MAX_BATCH_ITEMS = 60;
  const MAX_BATCH_CHARS = 1400;
  const MIN_REQUEST_GAP_MS = 1300;

  const originals = new WeakMap();
  const translatedNodes = new Set();
  const cache = { en: new Map(), ja: new Map() };

  let currentLang = 'zh';
  let originalTitle = document.title;
  let busy = false;
  let lastRequestAt = 0;
  let observer = null;
  let mutationTimer = null;
  let noticeTimer = null;

  const pref = {
    get() {
      try {
        return sessionStorage.getItem('jjw-language') || 'zh';
      } catch {
        return 'zh';
      }
    },
    set(code) {
      try {
        if (code === 'zh') sessionStorage.removeItem('jjw-language');
        else sessionStorage.setItem('jjw-language', code);
      } catch {
        /* optional */
      }
    },
  };

  function notice(text, autoHideMs = 0) {
    let box = document.getElementById('translation-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'translation-status';
      box.className = 'ignore notranslate';
      box.setAttribute('role', 'status');
      box.setAttribute('translate', 'no');
      document.body.appendChild(box);
    }
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    box.textContent = text;
    box.hidden = !text;
    if (text && autoHideMs > 0) {
      noticeTimer = setTimeout(() => {
        box.hidden = true;
      }, autoHideMs);
    }
  }

  function updateButtons(code) {
    document.querySelectorAll('[data-translate-lang]').forEach((btn) => {
      const active = btn.getAttribute('data-translate-lang') === code;
      btn.classList.toggle('current-theme-btn', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function collectTextNodes(root = document.body) {
    const nodes = [];
    if (!root) return nodes;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || parent.closest(SKIP_SELECTOR)) {
          return NodeFilter.FILTER_REJECT;
        }
        const raw = originals.has(node) ? originals.get(node) : node.nodeValue || '';
        if (!HAS_CJK.test(raw)) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let current;
    while ((current = walker.nextNode())) {
      nodes.push(current);
    }
    return nodes;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function buildBatches(strings) {
    const batches = [];
    let batch = [];
    let chars = 0;
    for (const s of strings) {
      if (batch.length > 0 && (batch.length >= MAX_BATCH_ITEMS || chars + s.length > MAX_BATCH_CHARS)) {
        batches.push(batch);
        batch = [];
        chars = 0;
      }
      batch.push(s);
      chars += s.length;
    }
    if (batch.length > 0) batches.push(batch);
    return batches;
  }

  async function requestMyMemory(texts, code) {
    const target = MYMEMORY_LANG[code];
    const cleanLines = texts.map((s) => s.replace(/\r?\n+/g, ' ').trim());
    // MyMemory GET supports up to ~500 bytes per query; split safely by encoded length
    const chunks = [];
    let cur = [];
    let curLen = 0;
    for (const line of cleanLines) {
      const pieceLen = encodeURIComponent(`${line}\n`).length;
      if (cur.length > 0 && curLen + pieceLen > 450) {
        chunks.push(cur);
        cur = [];
        curLen = 0;
      }
      cur.push(line);
      curLen += pieceLen;
    }
    if (cur.length > 0) chunks.push(cur);

    const out = [];
    for (const chunk of chunks) {
      const q = chunk.join('\n');
      const url = `${MYMEMORY_API_URL}?q=${encodeURIComponent(q)}&langpair=${encodeURIComponent(`zh-CN|${target}`)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
      const data = await res.json();
      if (data?.responseStatus !== 200 || typeof data?.responseData?.translatedText !== 'string') {
        throw new Error(data?.responseDetails || 'MyMemory invalid response');
      }
      const lines = data.responseData.translatedText.split(/\r?\n/).map((s) => s.trim());
      for (let i = 0; i < chunk.length; i++) {
        out.push(lines[i] || chunk[i]);
      }
    }
    return out;
  }

  async function requestGiteeAI(texts, targetLang) {
    const wait = MIN_REQUEST_GAP_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();

    const cleanLines = texts.map((s) => s.replace(/\r?\n+/g, ' ').trim());
    const joined = cleanLines.join('\n');
    const body = new URLSearchParams({
      from: 'chinese_simplified',
      to: targetLang,
      text: JSON.stringify([joined]),
    });
    const res = await fetch(GITEE_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data?.result !== 1 || !Array.isArray(data.text) || typeof data.text[0] !== 'string') {
      throw new Error(String(data?.info || 'Invalid translation response'));
    }
    const outLines = data.text[0].split(/\r?\n/).map((s) => s.trim());
    if (outLines.length !== texts.length) {
      throw new Error(`Line count mismatch: ${outLines.length} vs ${texts.length}`);
    }
    return outLines;
  }

  async function requestBatch(texts, code) {
    const targetLang = LANG_MAP[code];
    try {
      return await requestGiteeAI(texts, targetLang);
    } catch (giteeErr) {
      console.warn('[page-translate] giteeAI fallback to MyMemory:', giteeErr?.message || giteeErr);
      return await requestMyMemory(texts, code);
    }
  }

  function applyCachedTranslations(code, items) {
    const langCache = cache[code];
    stopObserver();
    for (const { node, lead, core, trail } of items) {
      const translated = langCache.get(core);
      if (translated && translated !== core) {
        node.nodeValue = lead + translated + trail;
        translatedNodes.add(node);
      }
    }
    if (langCache.has(originalTitle)) {
      document.title = langCache.get(originalTitle);
    }
    document.documentElement.lang = code;
    startObserver();
  }

  function restoreChinese() {
    stopObserver();
    for (const node of translatedNodes) {
      if (originals.has(node)) {
        node.nodeValue = originals.get(node);
      }
    }
    translatedNodes.clear();
    if (originalTitle) document.title = originalTitle;
    document.documentElement.lang = 'zh-CN';
  }

  async function translateCurrentDOM(code, silent = false) {
    const targetLang = LANG_MAP[code];
    if (!targetLang) return;

    window.__jjwFreezeHeroSubtitle?.();

    const nodes = collectTextNodes(document.body);
    const langCache = cache[code];
    const missing = new Set();

    const items = nodes.map((node) => {
      if (!originals.has(node)) originals.set(node, node.nodeValue || '');
      const raw = originals.get(node);
      const match = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
      const lead = match ? match[1] : '';
      const core = match ? match[2] : raw;
      const trail = match ? match[3] : '';
      if (core && !langCache.has(core)) missing.add(core);
      return { node, lead, core, trail };
    });

    if (HAS_CJK.test(originalTitle) && !langCache.has(originalTitle)) {
      missing.add(originalTitle);
    }

    const toFetch = Array.from(missing);
    if (toFetch.length > 0) {
      if (!silent) notice(`正在翻译为 ${LANG_LABELS[code]}…`);
      const batches = buildBatches(toFetch);
      for (const batch of batches) {
        if (currentLang !== code) return;
        const results = await requestBatch(batch, code);
        batch.forEach((src, idx) => {
          langCache.set(src, results[idx] || src);
        });
        if (currentLang !== code) return;
        applyCachedTranslations(code, items);
      }
    } else {
      applyCachedTranslations(code, items);
    }

    if (!silent) notice(`已切换为 ${LANG_LABELS[code]}`, 2400);
  }

  function startObserver() {
    if (observer || currentLang === 'zh' || !document.body) return;
    observer = new MutationObserver(() => {
      if (currentLang === 'zh' || busy) return;
      clearTimeout(mutationTimer);
      mutationTimer = setTimeout(() => {
        if (currentLang !== 'zh' && !busy) {
          translateCurrentDOM(currentLang, true).catch(() => {});
        }
      }, 280);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function stopObserver() {
    if (mutationTimer) {
      clearTimeout(mutationTimer);
      mutationTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  async function switchLanguage(code) {
    if (!LANG_LABELS[code] || busy) return;
    const panel = document.getElementById('translate-panel');
    if (panel) panel.classList.add('float-panel-closed');

    currentLang = code;
    pref.set(code);
    updateButtons(code);

    if (code === 'zh') {
      restoreChinese();
      notice('已恢复中文原文', 1800);
      return;
    }

    busy = true;
    try {
      await translateCurrentDOM(code, false);
    } catch (err) {
      notice('翻译请求失败，请检查网络后重试。', 4000);
      console.error('[page-translate]', err);
    } finally {
      busy = false;
    }
  }

  document.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-translate-lang]');
    if (!btn) return;
    event.preventDefault();
    switchLanguage(btn.getAttribute('data-translate-lang'));
  });

  const bindSwup = () => {
    if (!window.swup?.hooks || window.__jjwTranslateSwupBound) return;
    window.__jjwTranslateSwupBound = true;
    window.swup.hooks.on('page:view', () => {
      originalTitle = document.title;
      updateButtons(currentLang);
      if (currentLang !== 'zh') {
        translateCurrentDOM(currentLang, true).catch(() => {});
      }
    });
  };

  if (window.swup) bindSwup();
  else document.addEventListener('swup:enable', bindSwup);

  function boot() {
    originalTitle = document.title;
    const saved = pref.get();
    currentLang = LANG_LABELS[saved] ? saved : 'zh';
    updateButtons(currentLang);
    if (currentLang !== 'zh') {
      translateCurrentDOM(currentLang, true).catch(() => {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
