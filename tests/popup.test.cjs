const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate: flush } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const root = process.env.EXTENSION_DIR || join(__dirname, '..');
const source = ['popup-locales.js', 'popup.js'].map(file => readFileSync(join(root, file), 'utf8')).join('\n');
const { version } = require(join(root, 'manifest.json'));

function openPopup({ url = 'https://chatgpt.com/c/example', missingScript = false, scriptVersion = version,
  uiLanguage = 'zh-CN', storage = new Map(), response = {} } = {}) {
  const elements = {
    status: {}, detail: {}, html: {}, hint: {}, automatic: {},
    language: { addEventListener(type, listener) { this[type] = listener; }, setAttribute(k, v) { this[k] = v; } },
    popup: { close() { this.closed = true; }, localStorage: {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value)
    } },
    pick: { disabled: true, addEventListener(type, listener) { this[type] = listener; } },
    rescan: { disabled: false, addEventListener(type, listener) { this[type] = listener; } }
  };
  const messages = [];
  const injections = [];
  const chrome = {
    i18n: { getUILanguage: () => uiLanguage },
    runtime: { getManifest() { return { version }; } },
    tabs: {
      query(options, reply) { reply([{ id: 7, url }]); },
      sendMessage(id, { type }, reply) {
        messages.push([id, type]);
        if (missingScript) {
          chrome.runtime.lastError = { message: 'Receiving end does not exist.' };
          reply();
          delete chrome.runtime.lastError;
          return;
        }
        reply({ ok: true, version: scriptVersion, picking: type === 'GPT_PDF_PICK', messageCount: type === 'GPT_PDF_RESCAN' ? 3 : 2, ...response });
      }
    },
    scripting: {
      async executeScript({ target, files, world }) {
        injections.push([target.tabId, ...files, world]);
        missingScript = false;
      }
    }
  };
  runInNewContext(source, {
    document: { documentElement: elements.html, getElementById: id => elements[id] }, window: elements.popup, chrome, setTimeout: queueMicrotask
  }, { filename: 'popup.js' });
  return { ...elements, messages, injections, select(locale) {
    elements.language.value = locale;
    elements.language.change();
  } };
}

test('opening the popup starts one automatic check and displays the reply count', async () => {
  const page = openPopup();
  assert.equal(page.rescan.disabled, true);
  await flush();
  assert.deepEqual(page.messages, [[7, 'GPT_PDF_PING']]);
  assert.deepEqual(page.injections, []);
  assert.equal(page.status.textContent, `扩展已连接 · v${version}`);
  assert.match(page.detail.textContent, /已找到 2 条/);
  assert.equal(page.rescan.disabled, false);
});

test('manual rescan refreshes the result after the initial check', async () => {
  const page = openPopup();
  await flush();
  await page.rescan.click();
  assert.deepEqual(page.messages, [[7, 'GPT_PDF_PING'], [7, 'GPT_PDF_RESCAN']]);
  assert.match(page.detail.textContent, /已找到 3 条/);
  assert.equal(page.rescan.disabled, false);
});

test('an unresponsive tab receives one content script injection and another ping', async () => {
  const page = openPopup({ missingScript: true });
  await flush();
  assert.deepEqual(page.injections, [[7, 'content.js', 'ISOLATED']]);
  assert.deepEqual(page.messages, [[7, 'GPT_PDF_PING'], [7, 'GPT_PDF_PING']]);
  assert.match(page.status.textContent, /已自动注入/);
  assert.equal(page.rescan.disabled, false);
});

test('other sites receive no messages or script injection', async () => {
  const page = openPopup({ url: 'https://example.com/', missingScript: true });
  await flush();
  assert.deepEqual(page.messages, []);
  assert.deepEqual(page.injections, []);
  assert.match(page.detail.textContent, /当前标签页不是 ChatGPT/);
  assert.equal(page.pick.disabled, true);
  assert.equal(page.rescan.disabled, false);
});

test('manual selection starts only in the connected tab and dismisses the popup', async () => {
  const page = openPopup();
  await flush();
  assert.equal(page.pick.disabled, false);
  await page.pick.click();
  assert.deepEqual(page.messages.at(-1), [7, 'GPT_PDF_PICK']);
  assert.equal(page.popup.closed, true);
});

test('a mismatched content script prompts for refresh and disables picking', async () => {
  const page = openPopup({ scriptVersion: '1.2.3' });
  await flush();
  assert.match(page.detail.textContent, /刷新/);
  assert.equal(page.pick.disabled, true);
  page.select('en');
  assert.match(page.status.textContent, /older version/);
  assert.match(page.detail.textContent, /Reload the ChatGPT page/);
  assert.equal(page.pick.disabled, true);
});

test('browser language handles regions, scripts, fallback and invalid stored values', async () => {
  for (const [input, expected] of Object.entries({
    'zh-CN': 'zh-CN', 'zh-Hans-SG': 'zh-CN', 'zh-Hant': 'zh-TW', 'zh-HK': 'zh-TW',
    'zh-TW': 'zh-TW', 'zh_MO': 'zh-TW', 'ja-JP': 'ja', 'ko-KR': 'ko', 'en-US': 'en', 'fr': 'en'
  })) {
    const page = openPopup({ uiLanguage: input, storage: new Map([['popupLanguage', 'bad-value']]) });
    await flush();
    assert.equal(page.language.value, 'auto');
    assert.equal(page.html.lang, expected);
  }
});

test('switching language keeps scan state and persists across popups, including auto', async () => {
  const storage = new Map();
  const page = openPopup({ storage, uiLanguage: 'ja' });
  page.select('en');
  assert.match(page.status.textContent, /Checking/);
  await flush();
  assert.match(page.detail.textContent, /2 GPT replies/);
  page.select('ko');
  assert.match(page.detail.textContent, /답변 2개/);
  assert.deepEqual(page.messages, [[7, 'GPT_PDF_PING']]);
  const reopened = openPopup({ storage, uiLanguage: 'zh-HK' });
  await flush();
  assert.equal(reopened.html.lang, 'ko');
  reopened.select('auto');
  assert.equal(reopened.html.lang, 'zh-TW');
  const auto = openPopup({ storage, uiLanguage: 'ja' });
  await flush();
  assert.equal(auto.html.lang, 'ja');
  assert.equal(auto.language.value, 'auto');
});

test('all five locales cover empty diagnostics and offline states without extra injections', async () => {
  const counts = { roles: 0, bodies: 0, visibleActions: 5, actions: 6, eligible: 409, paragraphs: 422, filtered: 1, invisible: 2 };
  const empty = openPopup({ response: { messageCount: 0, diagnostics: { counts } } });
  const offline = openPopup({ url: 'https://example.com' });
  await flush();
  const translations = new Set();
  for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
    empty.select(locale);
    offline.select(locale);
    for (const el of [empty.status, empty.hint, empty.rescan, empty.pick, offline.status, offline.detail, empty.automatic]) {
      assert.ok(el.textContent && !el.textContent.includes('undefined'));
    }
    assert.ok(empty.language['aria-label']);
    assert.match(empty.detail.textContent, /5\/6[\s\S]*409\/422/);
    assert.equal(offline.pick.disabled, true);
    assert.equal(empty.pick.disabled, false);
    translations.add(empty.detail.textContent);
  }
  assert.equal(translations.size, 5);
  assert.equal(empty.messages.length, 1);
  assert.equal(offline.injections.length, 0);
});

test('singular counts, missing latest reply and unavailable storage keep working', async () => {
  const page = openPopup({ storage: null, uiLanguage: 'en', response: { messageCount: 1 } });
  await flush();
  assert.match(page.detail.textContent, /1 GPT reply is/);
  page.select('ja');
  assert.match(page.detail.textContent, /回答が 1 件/);
  const earlier = openPopup({ response: { messageCount: 1, diagnostics: { missingAfterPrompt: true } } });
  await flush();
  earlier.select('en');
  assert.match(earlier.detail.textContent, /1 earlier reply\. No reply detected/);
});
