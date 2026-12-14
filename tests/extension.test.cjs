// Run with Node 22+, Playwright and Chrome installed. Uses an empty
// browser profile and handles every HTTP request locally.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const root = resolve(process.env.EXTENSION_DIR || join(__dirname, '..'));
const { version } = require(join(root, 'manifest.json'));
const ui = '[data-gpt-single-reply-pdf-ui]';
const toolbar = '<div class="turn-action-controls"><button>Copy</button><button>Good response</button></div>';
const fixture = `<!doctype html><meta charset="utf-8">
  <style>body {font:16px/1.5 system-ui} pre {height:70px; overflow:auto}</style>
  <main style="min-height:24000px;break-before:page"><section>
    <div data-message-author-role="user">PRIVATE_PROMPT</div><div>思考了 19s</div>
    <div id="first"><p class="markdown">OLD_REPLY</p></div>${toolbar}
    <div id="second"><h2>第二条回复 BETA</h2><pre><code>${Array.from({length:90}, (_, i) =>
      'CODE_LINE_' + String(i + 1).padStart(3, '0')).join('\n')}</code></pre></div>${toolbar}
  </section></main>`;

test('Chrome extension on a simulated conversation', async (t) => {
  const context = await chromium.launchPersistentContext('', {
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging']
  });
  t.after(() => context.close());
  context.setDefaultTimeout(6000);
  const cdp = await context.browser().newBrowserCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: root });
  const url = 'https://chatgpt.com/c/local-extension-test';
  await context.route(/^https?:/, route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture }) : route.abort());
  const page = context.pages()[0] || await context.newPage();
  await page.goto(url);
  const controls = page.locator(ui);
  await controls.first().waitFor();
  assert.equal(await controls.count(), 2);
  await controls.evaluateAll(nodes => nodes.forEach((node, i) => node.dataset.original = String(i)));

  // Load the actual popup document with the conversation tab still active.
  const popup = await context.newPage();
  await page.bringToFront();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const tabId = await popup.evaluate(async () =>
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
  const scan = (type = 'GPT_PDF_RESCAN') => popup.evaluate(
    ([tabId, type]) => chrome.tabs.sendMessage(tabId, { type }), [tabId, type]);

  await t.test('popup supports five languages, remembers the choice and fits its normal width', async () => {
    await popup.setViewportSize({ width: 332, height: 580 });
    const menu = popup.locator('#language');
    await popup.locator('#rescan:enabled').waitFor();
    assert.equal(await menu.inputValue(), 'auto');
    const original = await popup.locator('html').getAttribute('lang');
    const labels = {
      'zh-CN': '手动选取正文', 'zh-TW': '手動選取內文', en: 'Select a reply manually',
      ja: '本文を手動で選択', ko: '본문 직접 선택'
    };
    for (const [locale, title] of Object.entries(labels)) {
      await menu.selectOption(locale);
      assert.equal(await popup.locator('html').getAttribute('lang'), locale);
      assert.equal(await popup.locator('#pick').innerText(), title);
      assert.match(await popup.locator('#detail').innerText(), /2/);
      for (const colorScheme of ['light', 'dark']) {
        await popup.emulateMedia({ colorScheme });
        assert.ok(await popup.evaluate(() => document.documentElement.scrollWidth === 332 &&
          document.body.offsetHeight < 580 && document.querySelector('footer span').getBoundingClientRect().height < 24));
        if (process.env.POPUP_OUT) await popup.locator('body').screenshot({
          path: join(process.env.POPUP_OUT, locale + '-' + colorScheme + '.png')
        });
      }
    }
    await page.bringToFront();
    await popup.reload();
    await popup.locator('#rescan:enabled').waitFor();
    assert.equal(await menu.inputValue(), 'ko');
    assert.equal(await popup.locator('#pick').innerText(), labels.ko);
    await menu.selectOption('auto');
    assert.equal(await popup.locator('html').getAttribute('lang'), original);
    await menu.selectOption('zh-CN');
    assert.equal(await controls.count(), 2);
  });

  await t.test('popup auto-connects and manual rescan works', async () => {
    await popup.locator('#rescan:enabled').waitFor();
    assert.equal(await popup.locator('#status').innerText(), `扩展已连接 · v${version}`);
    assert.match(await popup.locator('#detail').innerText(), /已找到 2 条/);
    await popup.locator('#rescan').click();
    await popup.locator('#rescan:enabled').waitFor();
    assert.match(await popup.locator('#detail').innerText(), /已找到 2 条/);
  });

  await t.test('pings, repeated scans and reinjection reuse both sibling controls', async () => {
    for (let i = 0; i < 5; i++) {
      const result = await scan(i % 2 ? 'GPT_PDF_PING' : 'GPT_PDF_RESCAN');
      assert.match(result.diagnostics.strategy, /turn-action-controls/);
      assert.equal(result.addedCount, 0);
      assert.equal(result.diagnostics.exportControlCount, 2);
    }
    await popup.evaluate(tabId => chrome.scripting.executeScript({
      target: { tabId }, files: ['content.js'], world: 'ISOLATED'
    }), tabId);
    assert.deepEqual(await controls.evaluateAll(nodes => nodes.map(node => node.dataset.original)), ['0','1']);
  });

  await t.test('temporary toolbar removal keeps the original button', async () => {
    const row = page.locator('.turn-action-controls').first();
    await row.evaluate(node => node.remove());
    assert.equal((await scan()).messageCount, 1);
    await page.locator('#second').evaluate((node, html) => node.insertAdjacentHTML('beforebegin', html), toolbar);
    assert.equal((await scan()).addedCount, 0);
    assert.equal(await controls.count(), 2);
    assert.equal(await controls.first().getAttribute('data-original'), '0');
  });

  await t.test('automatic rescan retires the stale sibling when React replaces a reply', async () => {
    await page.locator('#first').evaluate(node => {
      node.outerHTML = '<div id="first"><p class="markdown">第一条新回复 ALPHA</p></div>';
    });
    await page.locator('[data-original="0"]').waitFor({ state: 'detached' });
    assert.equal(await controls.count(), 2);
    assert.equal(await controls.last().getAttribute('data-original'), '1');
  });

  await t.test('both controls print only their own reply after replacement', async () => {
    // Record the print call in the content script's own world. Let Chrome
    // render the resulting print document to PDF without a system dialog.
    await popup.evaluate(tabId => chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED', func: () => {
        const open = window.open.bind(window);
        window.open = (...args) => {
          const target = open(...args);
          target.print = () => target.document.documentElement.setAttribute('data-print-called', '');
          return target;
        };
      }
    }), tabId);
    for (const [i, marker] of ['ALPHA', 'BETA'].entries()) {
      const [preview] = await Promise.all([page.waitForEvent('popup'), controls.nth(i).locator('button').click()]);
      await preview.locator('[data-print-called]').waitFor();
      const body = await preview.locator('body').innerText();
      assert.ok(body.includes(marker));
      assert.doesNotMatch(body, /PRIVATE_PROMPT|OLD_REPLY|思考了|Copy|Good response/);
      assert.ok(!body.includes(i ? 'ALPHA' : 'BETA'));
      assert.equal(await preview.locator(ui).count(), 0);
      if (i) assert.match(body, /CODE_LINE_090/);
      const path = process.env.PDF_OUT && join(process.env.PDF_OUT, marker + '.pdf');
      const pdf = await preview.pdf({ path, format: 'A4', printBackground: true });
      assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
      await preview.close();
    }
  });

  await t.test('switching between toolbar and explicit role targets leaves one control per reply', async () => {
    const inner = page.locator('#first .markdown');
    await inner.evaluate(node => node.setAttribute('data-message-author-role', 'assistant'));
    await scan();
    assert.equal(await inner.locator(ui).count(), 1);
    assert.equal((await scan()).addedCount, 0);
    assert.equal(await controls.count(), 2);
    await inner.evaluate(node => node.removeAttribute('data-message-author-role'));
    await scan();
    assert.equal(await page.locator(`#first + ${ui}`).count(), 1);
    assert.equal(await controls.count(), 2);
  });

  await t.test('orphaned copies and conversation changes leave no stale controls', async () => {
    await controls.first().evaluate(node => node.after(node.cloneNode(true)));
    assert.equal((await scan()).diagnostics.exportControlCount, 2);
    await controls.evaluateAll(nodes => {
      for (const node of nodes) node.dataset.oldRoute = '1';
      history.pushState({}, '', '/c/another-local-test');
    });
    await page.locator('[data-old-route]').first().waitFor({ state: 'detached' });
    await controls.nth(1).waitFor();
    assert.equal(await controls.count(), 2);
    assert.equal((await scan()).addedCount, 0);
  });

  await t.test('mixed layouts, a dark theme and site print rules cannot hide a short reply', async () => {
    // In 1.2.2 the first role marker masked all later toolbar-only turns.
    // Its print copy inherited both the virtual spacer and the print rules.
    await page.addStyleTag({ content: `
      html { background: #121212; color-scheme: dark; }
      body { color: #eeeeee; background: black; }
      main { padding-block-end: 13600px; }
      @media print { main article, .markdown { visibility: hidden !important; } }
    ` });
    await page.locator('main').evaluate(node => {
      node.innerHTML = `
        <article><div data-message-author-role="assistant"><p class="markdown">EARLY_REPLY</p></div></article>
        <article data-turn="user"><div class="markdown">USER_ONLY</div></article>
        <article id="last"><div data-message-author-role="user">PRIVATE_PROMPT</div>
          <div class="markdown"><div>思考了 19s</div><p>最后一条回复 SHORT_TARGET</p></div>
          <div class="turn-action-controls"><button aria-label="复制"></button></div>
        </article>`;
    });
    const last = page.locator(`#last ${ui} button`);
    await last.waitFor();
    assert.equal(await controls.count(), 2);
    assert.equal(await page.locator(`[data-turn="user"] ${ui}`).count(), 0);
    const [preview] = await Promise.all([page.waitForEvent('popup'), last.click()]);
    await preview.locator('[data-print-called]').waitFor();
    await preview.emulateMedia({ media: 'print' });
    assert.equal((await preview.locator('body').innerText()).trim(), '最后一条回复 SHORT_TARGET');
    assert.equal(await preview.locator('main, article, .turn-action-controls').count(), 0);
    assert.ok(await preview.locator('body').evaluate(body => body.scrollHeight < 1000));
    const path = process.env.PDF_OUT && join(process.env.PDF_OUT, 'SHORT.pdf');
    const pdf = await preview.pdf({ path, format: 'A4', printBackground: true });
    assert.equal(pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length, 1);
    await preview.close();
  });

  await t.test('late content, temporarily missing actions and removed controls recover without a manual scan', async () => {
    await page.locator('main').evaluate(node => {
      node.innerHTML = '<article><div class="markdown">FIRST</div></article>' +
        '<article id="last"><div class="markdown" hidden>FINAL</div></article>';
    });
    const last = page.locator(`#last ${ui} button`);
    await page.locator('article:first-child').locator(ui).waitFor();
    assert.equal(await last.count(), 0);
    await page.locator('#last .markdown').evaluate(node => { node.hidden = false; });
    await last.waitFor();
    await page.locator(`#last ${ui}`).evaluate(host => host.remove());
    await last.waitFor();
    assert.equal(await controls.count(), 2);
  });

  await t.test('a reply with no printable content stops before invoking print', async () => {
    await page.locator('main').evaluate(node => {
      node.innerHTML = '<article><div data-message-author-role="assistant"><span style="opacity:0">INVISIBLE</span></div></article>';
    });
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    await preview.getByText('PDF 导出准备失败').waitFor();
    assert.match(await preview.locator('body').innerText(), /已停止打印/);
    assert.equal(await preview.locator('[data-print-called]').count(), 0);
    await preview.close();
  });

  await t.test('a clipped, late-styled final reply keeps its control and rich content', async () => {
    await page.locator('main').evaluate(node => {
      node.innerHTML = `
        <div data-turn="user"><div class="markdown">SECRET_USER</div></div>
        <div class="group flex flex-col">
          <div id="late" class="markdown" style="display:none;overflow:hidden;height:26px">
            <h3>图表与公式 RICH</h3>
            <p><a href="https://example.com/">示例</a> <math><msup><mi>x</mi><mn>2</mn></msup></math></p>
            <table><tbody><tr><td>示例数据</td><td>42</td></tr></tbody></table>
            <svg width="88" height="22"><rect width="88" height="22" fill="#149ab1"/></svg>
            <canvas width="88" height="22"></canvas>
            <p>END_OF_REPLY</p>
          </div>
        </div>`;
      const pen = node.querySelector('canvas').getContext('2d');
      pen.fillStyle = '#fe8a35';
      pen.fillRect(0, 0, 88, 22);
    });
    assert.equal((await scan()).messageCount, 0);
    await page.locator('#late').evaluate(node => { node.style.display = 'block'; });
    const control = page.locator(`#late + ${ui} button`);
    await control.waitFor();
    assert.equal(await controls.count(), 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), control.click()]);
    await preview.locator('[data-print-called]').waitFor();
    assert.equal(await preview.locator('img[src^="data:image/png"]').count(), 1);
    assert.equal(await preview.locator('math, svg, table, a').count(), 4);
    assert.match(await preview.locator('body').innerText(), /END_OF_REPLY/);
    assert.doesNotMatch(await preview.locator('body').innerText(), /SECRET_USER/);
    const path = process.env.PDF_OUT && join(process.env.PDF_OUT, 'RICH.pdf');
    await preview.pdf({ path, format: 'A4', printBackground: true });
    await preview.close();
  });

  await t.test('the last toolbar maps to the actual reply, not a nearby time label', async () => {
    await page.locator('main').evaluate(node => {
      node.innerHTML = `
        <section class="group flex flex-col">
          <div data-message-author-role="user">PRIVATE_PROMPT</div>
          <div id="answer"><h3>本地测试结果</h3><p>第一行 BODY_START</p>
            <p>会议时间是今天 11:26。</p><p>最后一段 BODY_END</p></div>
          <div class="footer">
            <div class="muted"><span>今天</span> <span>11:26</span></div>
            <div class="turn-action-controls">
              <button aria-label="复制"></button><button aria-label="朗读"></button>
              <button>Convert to PDF</button>
            </div>
          </div>
        </section>`;
    });
    assert.equal((await scan()).messageCount, 1);
    assert.equal(await controls.count(), 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      const text = await preview.locator('body').innerText();
      assert.match(text, /BODY_START[\s\S]*会议时间是今天 11:26。[\s\S]*BODY_END/);
      assert.doesNotMatch(text, /PRIVATE_PROMPT|Convert to PDF|^今天 11:26$/m);
      const path = process.env.PDF_OUT && join(process.env.PDF_OUT, 'TIMESTAMP.pdf');
      const pdf = await preview.pdf({ path, format: 'A4', printBackground: true });
      assert.equal(pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length, 1);
    } finally { await preview.close(); }
  });

  await t.test('metadata alone, including labels from another extension, is never a reply', async () => {
    for (const stamp of ['今天 11:26', '昨天 9：03', 'Today at 11:26 PM', '2026/12/14 08:30', '11:26']) {
      await page.locator('main').evaluate((node, html) => { node.innerHTML = html; },
        `<article data-testid="conversation-turn-5"><div>ChatGPT 说：</div><div>${stamp}</div>${toolbar}</article>`);
      assert.equal((await scan()).messageCount, 0, stamp);
      assert.equal(await controls.count(), 0);
    }
  });

  await t.test('a time in real prose or code survives removal of the turn footer', async () => {
    await page.locator('main').evaluate(node => {
      node.innerHTML = `<article data-message-author-role="assistant">
        <div class="markdown"><p>11:26</p><pre><code>今天 11:26</code></pre></div>
        <div><time datetime="2026-12-14T12:37:00">今天 12:37</time></div>
      </article>`;
    });
    assert.equal((await scan()).messageCount, 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      const text = await preview.locator('body').innerText();
      assert.match(text, /11:26[\s\S]*今天 11:26/);
      assert.doesNotMatch(text, /12:37/);
    } finally { await preview.close(); }
  });

  await t.test('one reply containing multiple prose blocks and a card gets a single export', async () => {
    await page.locator('main').evaluate((node, row) => {
      node.innerHTML = `<article data-turn="user">USER_ONLY</article>
        <article class="group flex flex-col">
          <div class="markdown"><p>FIRST_BLOCK</p></div>
          <div><strong>RESULT_CARD</strong></div>
          <div class="markdown"><p>FINAL_BLOCK</p></div>
          <div>今天 11:26${row}</div>
        </article>`;
    }, toolbar);
    assert.equal((await scan()).messageCount, 1);
    assert.equal(await controls.count(), 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      const text = await preview.locator('body').innerText();
      assert.match(text, /FIRST_BLOCK[\s\S]*RESULT_CARD[\s\S]*FINAL_BLOCK/);
      assert.doesNotMatch(text, /11:26|USER_ONLY|Good response/);
    } finally { await preview.close(); }
  });

  await t.test('short answers with a bare timestamp in a nested toolbar stay discoverable', async () => {
    await page.locator('main').evaluate((node, row) => {
      node.innerHTML = `<section><div id="one-word">好</div><div>今天 11:26${row}</div></section>`;
    }, toolbar);
    assert.equal((await scan()).messageCount, 1);
    assert.equal(await page.locator(`#one-word + ${ui}`).count(), 1);
  });

  const earlier = '<article data-turn="assistant"><div class="markdown">EARLIER</div></article>' +
    '<article data-turn="user">QUESTION</article>';
  const icons = '<div><button data-testid="copy-turn-action-button"></button>' +
    '<button data-testid="good-response-turn-action-button"></button>' +
    '<button data-testid="bad-response-turn-action-button"></button></div>';

  async function checkLatest(html, lateStyle) {
    await page.locator('main').evaluate((main, markup) => { main.innerHTML = markup; },
      earlier + '<section id="latest">' + html + '</section>');
    const last = page.locator(`#latest ${ui} button`);
    assert.equal((await scan()).messageCount, 2);
    assert.equal(await last.count(), 1);
    assert.equal(await controls.count(), 2);
    if (lateStyle) {
      await page.locator('#latest > .wrapper').evaluate((el, css) => { el.style.cssText = css; }, lateStyle);
      await page.locator(`#latest > .wrapper + ${ui}`).waitFor();
    }
    // Playwright's click/scrollIntoView can programmatically scroll even a
    // CSS overflow:hidden ancestor, masking the inaccessible initial state.
    await page.evaluate(() => window.scrollTo(0, 0));
    const clickable = await last.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button.getRootNode().host;
    });
    assert.ok(clickable, 'last reply button must be reachable, not just counted');
    const repeat = await scan();
    assert.equal(repeat.messageCount, 2);
    assert.equal(repeat.addedCount, 0);
    const [preview] = await Promise.all([page.waitForEvent('popup'), last.click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      assert.equal((await preview.locator('body').innerText()).trim(), 'FINAL');
    } finally { await preview.close(); }
  }

  await t.test('latest reply with icon-only feedback controls has its own export', async () => {
    await checkLatest('<div><p>FINAL</p></div>' + icons);
  });

  await t.test('a separate action-only article can identify the preceding reply in its group', async () => {
    await checkLatest('<div><p>FINAL</p></div><article>' + toolbar + '</article>');
  });

  await t.test('a clipped parent cannot hide the final assistant button', async () => {
    await checkLatest('<div style="height:24px;overflow:hidden"><div data-message-author-role="assistant">FINAL</div></div>' + toolbar);
  });

  await t.test('a horizontal row cannot push the last control off screen', async () => {
    await checkLatest('<div style="display:flex;overflow:hidden"><div style="width:100%;flex:none" class="markdown">FINAL</div>' + toolbar + '</div>');
  });

  await t.test('the final control stays reachable after a late layout change on an unmarked wrapper', async () => {
    const html = '<div class="wrapper"><div style="width:100%;flex:none" class="markdown">FINAL</div>' + toolbar + '</div>';
    await checkLatest(html, 'display:flex;overflow-x:hidden');
    await checkLatest(html, 'display:flex');
  });

  await t.test('the popup distinguishes older matches from a missed final answer', async () => {
    await page.locator('main').evaluate((main, markup) => { main.innerHTML = markup; },
      earlier + '<section><p>UNMARKED_REPLY</p></section>');
    await popup.locator('#rescan').click();
    await popup.locator('#rescan:enabled').waitFor();
    assert.match(await popup.locator('#detail').innerText(), /最后一次提问之后/);
    await page.locator('section p').evaluate(p => p.className = 'markdown');
    await popup.locator('#rescan').click();
    await popup.locator('#rescan:enabled').waitFor();
    assert.match(await popup.locator('#detail').innerText(), /已找到 2 条/);
    assert.doesNotMatch(await popup.locator('#detail').innerText(), /最后一次提问之后/);
  });

  await t.test('short final Markdown after a user turn survives nested clipping before actions load', async () => {
    await checkLatest('<div style="overflow:clip;height:24px"><div><div class="markdown">FINAL</div></div></div>');
  });

  await t.test('an isolated feedback row cannot select a preceding turn or time label', async () => {
    await page.locator('main').evaluate((node, html) => { node.innerHTML = html; },
      earlier + '<section><div>今天 11:26</div><article>' + icons + '</article></section>');
    assert.equal((await scan()).messageCount, 1);
    assert.equal(await page.locator(`section ${ui}`).count(), 0);
  });

  await t.test('six visible rows and 422 paragraphs, zero role or Markdown markers: pair by rendered position', async () => {
    await page.locator('main').evaluate(main => {
      window.scrollTo(0, 0);
      main.innerHTML = Array.from({ length: 6 }, (_, turn) => {
        const contents = Array.from({ length: turn === 5 ? 2 : 84 }, (_, i) =>
          '<p>REPLY_' + turn + '_LINE_' + i + '</p>').join('');
        return `<div class="prompt" style="width:65%;margin-left:auto">PRIVATE_${turn}</div>
          <article id="pair-${turn}" style="display:flex;flex-direction:column">
            <div style="order:4"><div class="turn-action-controls"><button aria-label="复制"></button>
              <button aria-label="朗读"></button><button>Convert to PDF</button></div></div>
            <div><span>思考了 39s</span></div>
            <div class="answer">${contents}${turn === 5 ? '<div><strong>RICH_END</strong></div>' : ''}</div>
          </article>`;
      }).join('');
    });
    const signature = await page.locator('main').evaluate(main => [
      '[data-message-author-role="assistant"]', '.markdown,.prose,[data-message-content]',
      '.turn-action-controls', 'p'
    ].map(s => main.querySelectorAll(s).length));
    assert.deepEqual(signature, [0, 0, 6, 422]);
    const first = await scan();
    assert.equal(first.messageCount, 6, JSON.stringify(first.diagnostics));
    for (let i = 0; i < 6; i++) assert.equal(await page.locator(`#pair-${i} ${ui}`).count(), 1);
    assert.equal((await scan()).addedCount, 0);
    assert.equal(await controls.count(), 6);
    for (const i of [0, 5]) {
      const last = page.locator(`#pair-${i} ${ui} button`);
      const [preview] = await Promise.all([page.waitForEvent('popup'), last.click()]);
      try {
        await preview.locator('[data-print-called]').waitFor();
        const body = await preview.locator('body').innerText();
        assert.match(body, new RegExp('REPLY_' + i + '_LINE_0'));
        assert.ok(body.includes(i ? 'RICH_END' : 'REPLY_0_LINE_83'));
        assert.equal((body.match(/REPLY_/g) || []).length, i ? 2 : 84);
        assert.doesNotMatch(body, /PRIVATE_|思考了|Convert to PDF/);
        if (i) {
          const path = process.env.PDF_OUT && join(process.env.PDF_OUT, 'PAIRED.pdf');
          const pdf = await preview.pdf({ path, format: 'A4', printBackground: true });
          assert.equal(pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length, 1);
        }
      } finally { await preview.close(); }
    }
  });

  await t.test('a visible toolbar can have custom controls instead of button tags', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<section><div><p>START_ONLY</p><p>END_ONLY</p></div>
        <div class="turn-action-controls"><span>复制</span><span>朗读</span></div></section>`;
    });
    assert.equal((await scan()).messageCount, 1);
    assert.equal(await controls.count(), 1);
  });

  await t.test('a boxless action row uses the position of its visible controls', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<section>
        <div><p>FULL_START</p><p>FULL_END</p></div>
        <div class="turn-action-controls" style="display:contents"><span>复制</span><span>朗读</span></div>
      </section>`;
    });
    assert.equal((await scan()).messageCount, 1);
    assert.equal((await scan()).addedCount, 0);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      const text = await preview.locator('body').innerText();
      assert.match(text, /FULL_START[\s\S]*FULL_END/);
      assert.doesNotMatch(text, /复制|朗读/);
    } finally { await preview.close(); }
  });

  await t.test('visible action strips without content do not count as filtered reply bodies', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = '<section><div>今天 11:26</div><div class="turn-action-controls"><span>朗读</span></div></section>';
    });
    const { diagnostics, messageCount } = await scan();
    assert.equal(messageCount, 0);
    assert.equal(diagnostics.counts.visibleActions, 1);
    assert.equal(diagnostics.counts.filtered, 0);
    assert.equal(diagnostics.counts.eligible, 0);
  });

  await t.test('a mixed unmarked group must not expand from the answer into a right-aligned prompt', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<section>
        <div style="width:65%;margin-left:auto"><p>PRIVATE_BUBBLE</p></div>
        <div><p>START_BODY</p><p>END_BODY</p></div>
        <div class="turn-action-controls"><span>复制</span><span>朗读</span></div>
      </section>`;
    });
    assert.equal((await scan()).messageCount, 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      const text = await preview.locator('body').innerText();
      assert.match(text, /START_BODY[\s\S]*END_BODY/);
      assert.doesNotMatch(text, /PRIVATE_BUBBLE/);
    } finally { await preview.close(); }
  });

  await t.test('an action-only footer can sit outside the response article', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<article><div><p>FOOTER_START</p><p>FOOTER_END</p></div></article>
        <article><time>今天 11:26</time><div class="turn-action-controls"><button>朗读</button></div></article>`;
    });
    assert.equal((await scan()).messageCount, 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      const body = await preview.locator('body').innerText();
      assert.match(body, /FOOTER_START[\s\S]*FOOTER_END/);
      assert.doesNotMatch(body, /今天|11:26|朗读/);
    } finally { await preview.close(); }
  });

  await t.test('an unmarked reply after a nested thought label can appear before its action row', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<section><div><p>PREVIOUS</p></div><div class="turn-action-controls"><button>朗读</button></div></section>
        <div style="margin-left:auto;width:65%"><p>QUESTION</p></div>
        <section id="no-actions"><div><span>思考了</span> <span>39s</span></div>
          <div><p>TEXT_START</p><div><p>WRITING_CARD</p></div><p>TEXT_END</p></div></section>`;
    });
    assert.equal((await scan()).messageCount, 2);
    assert.equal(await page.locator(`#no-actions ${ui}`).count(), 1);
  });

  await t.test('unpaired rows cannot grab a prompt, a previous reply or sidebar paragraphs', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<aside><p>HISTORY</p></aside>
        <div><p>FIRST_REAL</p></div><div class="turn-action-controls"><span>朗读</span></div>
        <section data-turn="user"><p>PRIVATE_QUESTION</p></section>
        <div class="turn-action-controls"><span>朗读</span></div>
        <div style="margin-left:auto;width:60%"><p>RIGHT_BUBBLE</p></div>
        <div class="turn-action-controls"><button aria-label="编辑消息">编辑</button></div>
        <div class="turn-action-controls"><span>朗读</span></div>`;
    });
    assert.equal((await scan()).messageCount, 1);
    assert.equal(await controls.count(), 1);
    const [preview] = await Promise.all([page.waitForEvent('popup'), controls.first().locator('button').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      assert.equal((await preview.locator('body').innerText()).trim(), 'FIRST_REAL');
    } finally { await preview.close(); }
  });

  const picker = page.locator('[data-gpt-pdf-picker]');
  const twoTurns = `<article data-turn="assistant"><div data-message-author-role="assistant">
    <div class="markdown"><p>FIRST_START</p><ol><li>FIRST_LIST</li></ol><p>FIRST_END</p></div></div>
    ${toolbar}</article>
    <article data-turn="user"><div class="user-message-bubble-color"><p>PRIVATE_QUESTION</p></div></article>
    <article data-turn="assistant"><button>思考了 39s</button>
      <div data-message-author-role="assistant"><div class="markdown">
        <p id="final-start">FINAL_START</p><p><strong>FINAL_END</strong></p></div></div>
    ${toolbar}</article>`;

  for (const [title, attrs] of [
    ['a shared layout class mentions user-message', 'class="thread [--user-message-max-width:70%]"'],
    ['an outer layout has aria-hidden while the text is rendered', 'aria-hidden="true"'],
    ['an outer group is clickable', 'role="button"']
  ]) {
    await t.test('both replies stay available when ' + title, async () => {
      await page.locator('main').evaluate((main, html) => { main.innerHTML = html; },
        `<section ${attrs}>${twoTurns}</section>`);
      assert.equal((await scan()).messageCount, 2);
      assert.equal(await controls.count(), 2);
      await scan('GPT_PDF_PICK');
      try {
        await page.locator('#final-start').click();
        assert.ok(await picker.locator('#export').isEnabled());
      } finally { await page.keyboard.press('Escape'); }
      const [preview] = await Promise.all([page.waitForEvent('popup'), controls.last().locator('button').click()]);
      try {
        await preview.locator('[data-print-called]').waitFor();
        const body = await preview.locator('body').innerText();
        assert.match(body, /FINAL_START[\s\S]*FINAL_END/);
        assert.doesNotMatch(body, /FIRST_|PRIVATE_QUESTION|思考了/);
      } finally { await preview.close(); }
    });
  }

  await t.test('a previous main panel cannot capture the scan or the manual picker', async () => {
    await page.locator('main').evaluate((main, html) => {
      main.innerHTML = html;
      main.insertAdjacentHTML('beforebegin', '<div id="decoy" role="main" hidden><p class="markdown">OLD</p></div>');
    }, twoTurns);
    try {
      assert.equal((await scan()).messageCount, 2);
      await scan('GPT_PDF_PICK');
      await page.locator('#final-start').click();
      assert.ok(await picker.locator('#export').isEnabled());
    } finally {
      await page.keyboard.press('Escape');
      await page.locator('#decoy').evaluate(el => el.remove());
    }
  });

  await t.test('rich prose followed by unlabeled icon actions and a later thought label identify separate replies', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<section><div><p>FIRST_START</p><ol><li>FIRST_LIST</li></ol><p>FIRST_END</p></div>
        <div><button aria-label="复制"></button><button></button><button></button><button>Convert to PDF</button></div></section>
        <div class="user-message-bubble-color"><p>PRIVATE_QUESTION</p><p>MORE_QUESTION</p></div>
        <section><button>思考了 39s</button><div><p>FINAL_START</p><p><strong>FINAL_END</strong></p></div></section>`;
    });
    assert.equal((await scan()).messageCount, 2);
    assert.equal((await scan()).addedCount, 0);
    assert.equal(await page.locator(`.user-message-bubble-color ${ui}`).count(), 0);
    for (const [i, marker] of ['FIRST', 'FINAL'].entries()) {
      const [preview] = await Promise.all([page.waitForEvent('popup'), controls.nth(i).locator('button').click()]);
      try {
        await preview.locator('[data-print-called]').waitFor();
        const text = await preview.locator('body').innerText();
        assert.ok(text.includes(marker + '_START') && text.includes(marker + '_END'));
        assert.doesNotMatch(text, /QUESTION|Convert to PDF|思考了/);
        assert.ok(!text.includes(i ? 'FIRST_' : 'FINAL_'));
      } finally { await preview.close(); }
    }
  });

  await t.test('user bubbles, sidebar, editor and hidden reasoning never become replies', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<div class="user-message-bubble-color"><div class="markdown"><p>PROMPT</p></div></div>
        <div data-testid="user-message"><div class="markdown"><p>USER</p></div></div>
        <aside><p class="prose">HISTORY</p></aside>
        <div contenteditable="true"><div class="prose">DRAFT</div></div>
        <div data-testid="reasoning"><div class="markdown"><p>THOUGHTS</p></div></div>
        <div hidden><div class="prose">HIDDEN</div></div>`;
    });
    assert.equal((await scan()).messageCount, 0);
    await popup.locator('#rescan').click();
    await popup.locator('#rescan:enabled').waitFor();
    const detail = await popup.locator('#detail').innerText();
    assert.match(detail, /正文标记/);
    assert.doesNotMatch(detail, /PROMPT|HISTORY|DRAFT|THOUGHTS|HIDDEN/);
  });

  await t.test('nested display:contents wrappers can render short direct text outside a placeholder main', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = '';
      main.insertAdjacentHTML('beforebegin', `<section id="live" aria-hidden="true">
        <div style="display:contents"><div class="markdown" style="display:contents"><p>LIVE_BODY</p></div></div>
        <article data-turn="assistant"><div data-message-author-role="assistant" style="display:contents">DIRECT_TEXT</div></article>
        </section>`);
    });
    try {
      assert.equal((await scan()).messageCount, 2);
      assert.equal(await page.locator(`#live ${ui}`).count(), 2);
      const [preview] = await Promise.all([page.waitForEvent('popup'), controls.last().locator('button').click()]);
      try {
        await preview.locator('[data-print-called]').waitFor();
        assert.equal((await preview.locator('body').innerText()).trim(), 'DIRECT_TEXT');
      } finally { await preview.close(); }
    } finally { await page.locator('#live').evaluate(el => el.remove()); }
  });

  await t.test('native drag selection prints just the selected text even when block picking fails', async () => {
    await page.locator('main').evaluate(main => {
      window.scrollTo(0, 0);
      main.innerHTML = `<section role="button"><div id="raw" style="display:inline-block;white-space:pre;user-select:text">独立选区 TEXT_START &lt;b&gt;sample&lt;/b&gt; TEXT_END</div>
        <div>EXTRA_CONTENT</div></section>`;
    });
    assert.equal((await scan()).messageCount, 0);
    await scan('GPT_PDF_PICK');
    const target = page.locator('#raw');
    const box = await target.boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + 1, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 1, y, { steps: 15 });
    await page.mouse.up();
    assert.match(await picker.locator('#note').innerText(), /仅导出选中文字/);
    assert.ok(await picker.locator('#export').isEnabled());
    const [preview] = await Promise.all([page.waitForEvent('popup'), picker.locator('#export').click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      assert.equal(await preview.locator('body').innerText(), '独立选区 TEXT_START <b>sample</b> TEXT_END');
      assert.equal(await preview.locator('b, button').count(), 0);
      const path = process.env.PDF_OUT && join(process.env.PDF_OUT, 'SELECTED.pdf');
      const pdf = await preview.pdf({ path, format: 'A4', printBackground: true });
      assert.equal(pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length, 1);
    } finally {
      await preview.close();
      await page.evaluate(() => window.getSelection().removeAllRanges());
    }
  });

  await t.test('a selection made before opening the picker is checked for prompts, mixed turns and stale text', async () => {
    await page.locator('main').evaluate(main => {
      main.innerHTML = `<div data-turn="user"><p id="question">USER_TEXT</p></div>
        <article><p id="a">FIRST_REPLY</p></article><article><p id="b">SECOND_REPLY</p></article>`;
    });
    for (const [from, to, valid] of [['question', 'question', false], ['question', 'b', false], ['a', 'b', false], ['a', 'a', true]]) {
      await page.evaluate(([first, last]) => {
        const start = document.getElementById(first).firstChild;
        const end = document.getElementById(last).firstChild;
        window.getSelection().setBaseAndExtent(start, 0, end, end.length);
      }, [from, to]);
      await scan('GPT_PDF_PICK');
      assert.equal(await picker.locator('#export').isEnabled(), valid);
      if (valid) {
        await page.locator('#a').evaluate(p => { p.textContent = 'REPLACED'; });
        await picker.locator('#export').click();
        assert.match(await picker.locator('#note').innerText(), /页面已更新/);
      }
      await page.keyboard.press('Escape');
    }
    await page.evaluate(() => window.getSelection().removeAllRanges());
  });

  await t.test('manual selection works with zero automatic matches, including range changes and export', async () => {
    await page.locator('main').evaluate(node => {
      node.innerHTML = `<section>
        <div data-turn="user" id="prompt">USER_ONLY</div>
        <div id="custom"><h3>MANUAL_START</h3><p id="pick-me">手动选取这一条</p>
          <div id="stamp">今天 11:26</div><p>MANUAL_END</p></div>
      </section>`;
    });
    assert.equal((await scan()).messageCount, 0);
    await page.bringToFront();
    await popup.reload();
    await popup.locator('#pick:enabled').waitFor();
    assert.match(await popup.locator('#detail').innerText(), /手动选取/);
    await Promise.all([popup.waitForEvent('close'), popup.locator('#pick').click()]);
    await picker.waitFor();
    const save = picker.getByRole('button', { name: '导出 PDF' });
    await page.locator('#prompt').click();
    assert.ok(await save.isDisabled());
    await page.locator('#stamp').click();
    assert.ok(await save.isDisabled());
    await page.locator('#pick-me').click();
    const frame = picker.locator('#frame');
    assert.deepEqual(await frame.boundingBox(), await page.locator('#custom').boundingBox());
    await picker.getByText('缩小范围').click();
    assert.deepEqual(await frame.boundingBox(), await page.locator('#pick-me').boundingBox());
    await picker.getByText('扩大范围').click();
    assert.deepEqual(await frame.boundingBox(), await page.locator('#custom').boundingBox());
    await picker.getByText('移到上方').click();
    assert.ok((await picker.locator('#bar').boundingBox()).y < 40);
    await picker.getByText('移到下方').click();
    const [preview] = await Promise.all([page.waitForEvent('popup'), save.click()]);
    try {
      await preview.locator('[data-print-called]').waitFor();
      assert.equal(await picker.count(), 0);
      const text = await preview.locator('body').innerText();
      assert.match(text, /MANUAL_START[\s\S]*手动选取这一条[\s\S]*MANUAL_END/);
      assert.doesNotMatch(text, /USER_ONLY|11:26|缩小范围/);
      const path = process.env.PDF_OUT && join(process.env.PDF_OUT, 'MANUAL.pdf');
      await preview.pdf({ path, format: 'A4', printBackground: true });
    } finally { await preview.close(); }
  });

  await t.test('manual picker handles replaced nodes and cleans up on cancel or Escape', async () => {
    const helper = await context.newPage();
    await page.bringToFront();
    await helper.goto(`chrome-extension://${id}/popup.html`);
    const openPicker = () => helper.evaluate(tabId => chrome.tabs.sendMessage(tabId, { type: 'GPT_PDF_PICK' }), tabId);
    await openPicker();
    await page.locator('#pick-me').click();
    await page.locator('#custom').evaluate(node => node.replaceWith(node.cloneNode(true)));
    await picker.locator('#export').click();
    assert.match(await picker.locator('#note').innerText(), /页面已更新/);
    await picker.locator('#cancel').click();
    assert.equal(await picker.count(), 0);
    await openPicker();
    await openPicker();
    assert.equal(await picker.count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await picker.count(), 0);
    await helper.close();
  });
});
