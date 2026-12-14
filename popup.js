const statusEl = document.getElementById('status');
const detailEl = document.getElementById('detail');
const rescanButton = document.getElementById('rescan');
const pickButton = document.getElementById('pick');
const language = document.getElementById('language');
const preferenceKey = 'popupLanguage';
let connectedTabId = null;
let view = { status: 'checking' };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function browserLanguage() {
  const locale = (chrome.i18n?.getUILanguage?.() || navigator.language || 'en').replaceAll('_', '-');
  if (/^zh\b/i.test(locale)) {
    return /-(Hant|TW|HK|MO)\b/i.test(locale) && !/-Hans\b/i.test(locale) ? 'zh-TW' : 'zh-CN';
  }
  const base = locale.toLowerCase().split('-')[0];
  return Object.hasOwn(POPUP_LOCALES, base) ? base : 'en';
}

function readPreference() {
  try {
    const stored = window.localStorage.getItem(preferenceKey);
    if (Object.hasOwn(POPUP_LOCALES, stored)) return stored;
  } catch { /* Storage may be unavailable in a restricted profile. */ }
  return 'auto';
}

// Keep the scan result separate from translated text. Switching languages
// never sends a new message to the tab or changes which reply is selected.
function render() {
  const locale = language.value === 'auto' ? browserLanguage() : language.value;
  const t = POPUP_LOCALES[locale];
  document.documentElement.lang = locale;
  language.setAttribute('aria-label', t.language);
  language.title = t.language;
  document.getElementById('automatic').textContent = t.auto;
  document.getElementById('hint').textContent = t.hint;
  pickButton.textContent = t.pick;
  rescanButton.textContent = t.rescan;

  const { status, detail, error, response, injected } = view;
  statusEl.textContent = t[status];
  detailEl.textContent = [t[detail], error].filter(Boolean).join('\n');
  if (!response) return;
  statusEl.textContent += ` · v${response.version}${injected ? ' · ' + t.injected : ''}`;
  if (detail) return;
  const { messageCount, diagnostics } = response;
  if (messageCount > 0) {
    detailEl.textContent = diagnostics?.missingAfterPrompt ? t.earlier(messageCount) : t.found(messageCount);
    return;
  }
  detailEl.textContent = t.empty;
  const c = diagnostics?.counts;
  if (c) {
    const values = [c.roles, c.bodies, `${c.visibleActions}/${c.actions}`, `${c.eligible}/${c.paragraphs}`, c.filtered, c.invisible];
    const counts = t.counts.map((label, i) => label + ' ' + values[i]);
    detailEl.textContent += '\n' + counts.slice(0, 3).join(' · ') + '\n' + counts.slice(3).join(' · ');
  }
}

function show(next) {
  view = next;
  render();
}

function showFailure(detail, error) {
  show({ status: 'disconnected', detail, error });
}

language.value = readPreference();
language.addEventListener('change', () => {
  try { window.localStorage.setItem(preferenceKey, language.value); }
  catch { /* The selected language still applies to the open popup. */ }
  render();
});

function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const error = chrome.runtime.lastError;
      if (error) return resolve({ error: error.message });
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) return resolve({});
      resolve({ tab });
    });
  });
}

function sendPing(tabId, type) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) return resolve({ error: error.message });
      if (!response || !response.ok) return resolve({});
      resolve({ response });
    });
  });
}

async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'], world: 'ISOLATED' });
    await wait(200);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

async function checkPage(type = 'GPT_PDF_PING') {
  connectedTabId = null;
  pickButton.disabled = true;
  rescanButton.disabled = true;
  show({ status: 'checking' });
  try {
    const { tab, error } = await getActiveTab();
    if (!tab) return showFailure('noTab', error);
    if (!/^https:\/\/(chatgpt\.com|[^/]+\.chatgpt\.com|chat\.openai\.com)\//i.test(tab.url || '')) {
      return showFailure('wrongTab');
    }
    let ping = await sendPing(tab.id, type);
    let injected = false;
    if (!ping.response) {
      const injection = await injectContentScript(tab.id);
      if (!injection.ok) return showFailure('injectFailed', injection.error);
      injected = true;
      ping = await sendPing(tab.id, type);
    }
    if (!ping.response) return showFailure('noResponse', ping.error);
    const response = ping.response;
    if (response.version !== chrome.runtime.getManifest().version) {
      show({ status: 'outdated', detail: 'refresh' });
      return;
    }
    connectedTabId = tab.id;
    pickButton.disabled = false;
    show({ status: 'connected', response, injected });
  } catch (error) {
    showFailure('failed', error?.message || String(error));
  } finally {
    rescanButton.disabled = false;
  }
}

rescanButton.addEventListener('click', () => checkPage('GPT_PDF_RESCAN'));
pickButton.addEventListener('click', async () => {
  if (connectedTabId === null) return;
  pickButton.disabled = true;
  const result = await sendPing(connectedTabId, 'GPT_PDF_PICK');
  if (result.response?.picking) {
    window.close();
  } else {
    show({ ...view, detail: 'pickFailed' });
    pickButton.disabled = false;
  }
});
void checkPage();
