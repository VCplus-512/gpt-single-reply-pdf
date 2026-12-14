(() => {
  'use strict';

  const VERSION = '1.2.8';
  const UI_ATTRIBUTE = 'data-gpt-single-reply-pdf-ui';
  const PRINT_STYLE_ID = 'gpt-single-reply-pdf-print-style';
  const GLOBAL_KEY = '__gptSingleReplyPdf';
  const TURN_SELECTOR = [
    '[data-turn="assistant"]', '[data-testid*="conversation-turn"]',
    '[data-message-id]', '[data-testid*="assistant"]', '[data-testid*="message-content"]',
    '[data-testid="response"]', '[data-testid="response-content"]'
  ].join(',');
  const TURN_BOUNDARY = 'article, [data-turn], [data-testid*="conversation-turn"]';
  const MARKDOWN_SELECTOR = '.markdown, .prose, [data-message-content]';
  const ASSISTANT_SELECTOR = '[data-message-author-role="assistant"]';
  const PICKER_ATTRIBUTE = 'data-gpt-pdf-picker';
  const TURN_ACTION_SELECTOR = '[class~="turn-action-controls"]';

  // Avoid resetting a healthy same-version instance if Chrome injects the
  // script again (for example, after the popup performs a recovery check).
  const previousInstance = window[GLOBAL_KEY];
  if (previousInstance?.version === VERSION) {
    try { previousInstance.scan?.(); } catch (_) {}
    return;
  }

  // Clean up a previous version only when upgrading/replacing the script.
  if (previousInstance) {
    try {
      previousInstance.cancelPicker?.();
      previousInstance.observer?.disconnect();
      if (previousInstance.onResize) window.removeEventListener('resize', previousInstance.onResize);
      clearInterval(previousInstance.urlTimer);
      if (previousInstance.messageListener) {
        chrome.runtime.onMessage.removeListener(previousInstance.messageListener);
      }
      document.querySelectorAll(`[${UI_ATTRIBUTE}]`).forEach((node) => node.remove());
    } catch (_) {}
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isRenderable(element) {
    if (!(element instanceof HTMLElement) || !element.isConnected) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.contentVisibility === 'hidden') return false;
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
    if (style.display === 'contents') {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].some(box => box.width > 0 && box.height > 0);
    }
    return Array.from(element.children).some((child) => {
      const childRect = child.getBoundingClientRect();
      const childStyle = getComputedStyle(child);
      return childStyle.display !== 'none' && childStyle.visibility !== 'hidden' && childRect.width > 0 && childRect.height > 0;
    });
  }

  function getRole(element) {
    return (element?.getAttribute?.('data-message-author-role') || '').trim().toLowerCase();
  }

  function getActionLabel(button) {
    return [
      button.getAttribute('aria-label'),
      button.getAttribute('title'),
      button.getAttribute('data-testid')?.replace(/[-_]+/g, ' '),
      button.innerText,
      button.textContent
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  const ASSISTANT_ACTION_PATTERN = /(copy|copied|复制|已复制|good response|bad response|thumbs.?up|thumbs.?down|read aloud|朗读|regenerate|重新生成|share|分享|more actions|更多操作|feedback|like response|dislike response)/i;
  const USER_EDIT_PATTERN = /(?:\bedit\b|编辑消息|修改消息|(?:^|\s)编辑(?:\s|$))/i;
  const USER_COPY_PATTERN = /(copy message|复制消息)/i;
  const CODE_COPY_PATTERN = /(copy code|复制代码)/i;
  // These controls identify the assistant response toolbar. Generic Copy/Share
  // buttons are deliberately insufficient because they also occur on user turns
  // and in the page header.
  const ASSISTANT_SIGNATURE_PATTERN = /(good response|bad response|thumbs.?up|thumbs.?down|read aloud|朗读|regenerate|重新生成|like response|dislike response|有帮助|没有帮助|赞同|不赞同|点赞|点踩|不喜欢|喜欢|赞|踩)/i;

  function isAssistantActionButton(button) {
    const label = getActionLabel(button);
    if (USER_COPY_PATTERN.test(label) || CODE_COPY_PATTERN.test(label) || USER_EDIT_PATTERN.test(label)) return false;
    if (button.closest('pre, code, [data-testid*="code"]')) return false;
    return ASSISTANT_ACTION_PATTERN.test(label) || ASSISTANT_SIGNATURE_PATTERN.test(label);
  }

  function getAssistantSignatureButtons(element) {
    if (!element?.querySelectorAll) return [];
    return Array.from(element.querySelectorAll('button, [role="button"]'))
      .filter((button) => ASSISTANT_SIGNATURE_PATTERN.test(getActionLabel(button)));
  }

  // Class names on a shared layout can contain e.g. [--user-message-width:70%].
  // Only a real message marker should disqualify all its descendants.
  const USER_MESSAGE_SELECTOR = [
    '[data-message-author-role="user"]', '[data-turn="user"]', '[data-testid="user-message" i]',
    '[data-testid^="user-message-" i]', '.user-message', '.user-message-bubble', '.user-message-bubble-color',
    '.user-message-content', '.user-message-container', '.user-message-text'
  ].join(',');
  const BLOCKED_CONTENT = [
    USER_MESSAGE_SELECTOR, 'button', '[contenteditable="true"]', 'textarea', 'input',
    '[data-message-author-role="tool"]', '[data-message-author-role="system"]',
    '[data-testid*="reasoning" i]', '[data-testid*="thinking" i]', '[hidden]', '[role="textbox"]',
    TURN_ACTION_SELECTOR, `[${UI_ATTRIBUTE}]`, `[${PICKER_ATTRIBUTE}]`
  ].join(',');
  const LAYOUT_EXCLUSIONS = '[role="button"], [aria-hidden="true"], nav, aside, form, header';
  const EXCLUDED_CONTENT = `${BLOCKED_CONTENT}, ${LAYOUT_EXCLUSIONS}`;
  const CONTENT_CONTEXT = `${MARKDOWN_SELECTOR}, pre, code, math, table, blockquote`;
  const BODY_HINT = `${ASSISTANT_SELECTOR}, ${CONTENT_CONTEXT}, p, h1, h2, h3, li, img, video, canvas`;
  const IGNORE_IN_BODY = `${EXCLUDED_CONTENT}, script, style, noscript, .sr-only, .visually-hidden`;

  function excludedFromReply(node) {
    if (node.closest(BLOCKED_CONTENT)) return true;
    const layout = node.closest(LAYOUT_EXCLUSIONS);
    if (!layout) return false;
    // A visible assistant turn inside a larger app shell is still a reply.
    // Keep controls, hidden fragments and sidebars *within* a turn excluded.
    const context = layout.matches('nav, aside, form, header') ? '' : `, ${MARKDOWN_SELECTOR}`;
    const turn = node.closest(`${ASSISTANT_SELECTOR}, [data-turn="assistant"], main, [role="main"], #thread${context}`);
    return !turn || turn === layout || !layout.contains(turn);
  }

  function isUserMessageContainer(element) {
    return !!element?.closest(USER_MESSAGE_SELECTOR);
  }

  function containsUserMessage(element) {
    if (!(element instanceof Element)) return false;
    if (element.matches(USER_MESSAGE_SELECTOR)) return true;
    return !!element.querySelector(USER_MESSAGE_SELECTOR);
  }

  // Only an isolated UI label is metadata. Do not remove times inside actual
  // Markdown, tables or code, or a short answer just because it is short.
  const CLOCK_LABEL = /^(?:(?:今天|今日|昨天|昨日|前天|today|yesterday|(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}日?)(?:,?at)?)?(?:上午|下午|早上|晚上)?(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d)?(?:am|pm)?$/i;
  const THOUGHT_LABEL = /^(思考了|正在思考|thoughtfor|thinkingfor|reasonedfor)(?:\d+(?:秒|s|secs?|seconds?|分(?:钟)?|m|mins?|minutes?)?)+$/i;

  function isLabelText(raw, node) {
    if (raw.length > 100 || node.closest('pre, code, math, table, blockquote')) return false;
    const label = raw.replace(/[\s\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');
    return (CLOCK_LABEL.test(label) && (!node.closest(MARKDOWN_SELECTOR) || node.matches('time, [class~="timestamp"]'))) ||
      THOUGHT_LABEL.test(label) ||
      /^(你说|yousaid|chatgpt说|chatgptsays|assistant)[:：]?$/i.test(label) ||
      /^(?:convert(?:chat)?topdf|exporttopdf|导出pdf)$/i.test(label);
  }

  function isTurnLabel(node) {
    if (node.matches('[data-testid*="reasoning" i], [data-testid*="thinking" i], [data-testid*="timestamp" i]')) return true;
    const raw = node.textContent || '';
    return raw.length <= 100 && !node.querySelector(CONTENT_CONTEXT) && isLabelText(raw, node);
  }

  // Ignore the whole subtree of a timestamp, including dates and times split
  // across several spans. Stop at the first real content instead of traversing
  // the entire conversation on each mutation.
  function hasVisibleContent(element) {
    if (!isRenderable(element) || isTurnLabel(element) || element.matches(IGNORE_IN_BODY)) return false;
    const media = 'img, canvas, video, iframe, math, svg, [role="img"]';
    if (element.matches(media)) return true;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) {
          return node.data.trim() && !isLabelText(node.data, node.parentElement)
            ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        if (node.matches(IGNORE_IN_BODY) || isTurnLabel(node)) return NodeFilter.FILTER_REJECT;
        const css = getComputedStyle(node);
        if (css.display === 'none' || css.visibility === 'hidden' || css.contentVisibility === 'hidden') return NodeFilter.FILTER_REJECT;
        if (node.matches(media)) {
          const box = node.getBoundingClientRect();
          return box.width && box.height ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
    });
    return !!walker.nextNode();
  }

  function stripConversationChrome(target) {
    if (target.matches(USER_MESSAGE_SELECTOR)) throw new Error('定位到了用户消息，已取消导出。');
    target.querySelectorAll([USER_MESSAGE_SELECTOR, TURN_ACTION_SELECTOR, '[' + UI_ATTRIBUTE + ']',
      '[' + PICKER_ATTRIBUTE + ']', '.sr-only', '.visually-hidden'].join(',')).forEach(node => node.remove());
    for (const node of [target, ...target.querySelectorAll('*')]) {
      if (node.closest('pre, code, svg, math')) continue;
      if (node !== target && isTurnLabel(node)) {
        node.remove();
      } else if (node.children.length && !node.closest(CONTENT_CONTEXT)) {
        for (const child of [...node.childNodes]) {
          if (child.nodeType === Node.TEXT_NODE && isLabelText(child.data, node)) child.remove();
        }
      }
    }
  }

  function getAssistantActionButtons(element) {
    if (!element?.querySelectorAll) return [];
    return Array.from(element.querySelectorAll('button, [role="button"]')).filter(isAssistantActionButton);
  }

  function hasUserEditAction(element) {
    if (!element?.querySelectorAll) return false;
    return Array.from(element.querySelectorAll('button, [role="button"]')).some((button) => USER_EDIT_PATTERN.test(getActionLabel(button)));
  }

  function isAssistantCandidate(element) {
    const role = getRole(element);
    if (role) return role === 'assistant';
    if (isUserMessageContainer(element) || containsUserMessage(element)) return false;
    if (element.querySelector('[data-message-author-role]')) return !!element.querySelector(ASSISTANT_SELECTOR);
    return !hasUserEditAction(element);
  }

  function innermost(elements) {
    return elements.filter((element) => !elements.some((other) => other !== element && element.contains(other)));
  }

  function findToolbarRoots(main) {
    // Primary strategy: use the exact semantic class observed in the user's
    // current ChatGPT DOM. This avoids relying on localized aria-label counts.
    const knownRoots = Array.from(main.querySelectorAll(TURN_ACTION_SELECTOR))
      .filter((root) => !isUserMessageContainer(root) && !hasUserEditAction(root))
      .filter((root) => root.querySelector('button, [role="button"]'));

    // Compatibility fallback for ChatGPT variants that rename the toolbar
    // class but retain at least one assistant-only feedback/read-aloud control.
    const roots = [...knownRoots];
    for (const button of getAssistantSignatureButtons(main)) {
      if (button.closest(TURN_ACTION_SELECTOR) || isUserMessageContainer(button)) continue;
      let selected = null;
      for (let current = button.parentElement; current && current !== main; current = current.parentElement) {
        if (isUserMessageContainer(current) || hasUserEditAction(current)) break;
        const actionCount = getAssistantActionButtons(current).length;
        const signatureCount = getAssistantSignatureButtons(current).length;
        if (actionCount >= 2 && actionCount <= 12 && signatureCount >= 1) {
          selected = current;
          break;
        }
      }
      if (selected) roots.push(selected);
    }
    // An icon-only action strip may expose Copy as its only labelled
    // native control. Require a whole strip next to rendered prose.
    for (const copy of main.querySelectorAll('button, [role="button"]')) {
      if (copy.closest(`${TURN_ACTION_SELECTOR}, pre, code, ${USER_MESSAGE_SELECTOR}`) ||
          !/copy|复制/i.test(getActionLabel(copy)) || !isAssistantActionButton(copy)) continue;
      let row = copy.parentElement;
      for (let depth = 0; row && row !== main && depth < 4; depth++, row = row.parentElement) {
        if (row.matches(TURN_BOUNDARY) || row.querySelector('p, pre, table, ol, ul, textarea, input') ||
            containsUserMessage(row) || hasUserEditAction(row)) break;
        const count = row.querySelectorAll('button, [role="button"]').length;
        const prior = row.previousElementSibling;
        if (count >= 3 && count <= 12 && prior?.querySelector('p') &&
            prior.querySelector('p ~ p, ol, ul, pre, table, h1, h2, h3')) {
          roots.push(row);
          break;
        }
      }
    }
    return innermost(Array.from(new Set(roots)));
  }

  // The visible duration can be composed of several plain spans, with no
  // button or role. Walk from the first paragraph up to its adjacent label.
  function* proseAfterThinking(main) {
    for (const first of main.querySelectorAll(':is(p, ol, ul, pre, table, h1, h2, h3, blockquote):first-child')) {
      for (let body = first; body && body !== main && !body.matches(TURN_BOUNDARY); body = body.parentElement) {
        const label = body.previousElementSibling;
        if (!label) continue;
        const value = label.textContent || '';
        if (value.length > 80 || !THOUGHT_LABEL.test(value.replace(/\s+/g, ''))) break;
        // A bare duration in a flat feed does not establish a boundary
        // between two consecutive bodies. Let the action rows resolve it.
        let after = body.nextElementSibling;
        if (after?.hasAttribute(UI_ATTRIBUTE)) after = after.nextElementSibling;
        if (after && !after.matches(TURN_BOUNDARY) && !after.matches(TURN_ACTION_SELECTOR) &&
            (after.matches(BODY_HINT) || after.querySelector(BODY_HINT))) break;
        if (!isUserMessageContainer(label) && !body.querySelector(TURN_BOUNDARY) &&
            !body.querySelector(TURN_ACTION_SELECTOR) && !hasUserEditAction(body)) yield body;
        break;
      }
    }
  }

  function renderedBox(node) {
    const box = node.getBoundingClientRect();
    if (box.width && box.height) return box;
    // display:contents and zero-height action hosts have no box of their own.
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect();
  }

  function beginsWithRightBubble(block, chosen, box) {
    const first = block.querySelector('p');
    if (!first || chosen.contains(first) || !(first.compareDocumentPosition(chosen) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    const rect = renderedBox(first);
    return rect.width > 0 && rect.left > box.left + Math.max(72, box.width * 0.2);
  }

  // A visually trailing toolbar may come first in source order (CSS order),
  // live in a different article, or use no native buttons. For unmatched rows
  // use the rendered paragraphs and the same block choices as a manual click.
  function matchRenderedRows(main, entries, add) {
    const attached = new Set(entries.map(entry => entry.toolbar));
    const rows = [...main.querySelectorAll(TURN_ACTION_SELECTOR)].filter(isRenderable);
    if (!rows.some(row => !attached.has(row))) return;
    const ordered = nodes => nodes.map(node => ({ node, box: renderedBox(node) }))
      .filter(({ box }) => box.width > 0 && box.height > 0).sort((a, b) => a.box.bottom - b.box.bottom);
    const blocks = ordered([...main.querySelectorAll('p, pre, table, blockquote, ol, ul')]);
    const barriers = ordered([...main.querySelectorAll(USER_MESSAGE_SELECTOR)]);
    let floor = -Infinity;
    let index = 0;
    let prompt = 0;
    for (const { node: row, box } of ordered(rows)) {
      const limit = box.top + 3;
      while (prompt < barriers.length && barriers[prompt].box.bottom <= limit) {
        floor = Math.max(floor, barriers[prompt++].box.bottom);
      }
      const lower = floor;
      floor = box.bottom;
      while (index < blocks.length && blocks[index].box.bottom <= limit) index++;
      if (attached.has(row) || isUserMessageContainer(row) ||
          (hasUserEditAction(row) && !getAssistantSignatureButtons(row).length) ||
          row.closest('aside, nav, form, header, pre, code')) continue;
      for (let k = index - 1; k >= 0; k--) {
        const { node: leaf, box: textBox } = blocks[k];
        if (textBox.bottom <= lower || box.top - textBox.bottom > 180) break;
        if (isTurnLabel(leaf) || !leaf.textContent.trim() || leaf.closest(TURN_ACTION_SELECTOR)) continue;
        // Never jump over another turn or a right-aligned question bubble.
        if (textBox.top < lower - 3 || textBox.right <= box.left || textBox.left >= box.right ||
            textBox.left > box.left + Math.max(72, box.width * 0.2) || excludedFromReply(leaf) ||
            entries.some(({ message }) => message.contains(leaf))) break;
        let chosen = null;
        for (const block of pickerCandidates(leaf)) {
          const rect = renderedBox(block);
          if (rect.top < lower - 3 || rect.bottom > box.bottom + 32 ||
              (block.querySelector(TURN_ACTION_SELECTOR) && !block.contains(row))) break;
          if (chosen && beginsWithRightBubble(block, chosen, box)) break;
          if (block.contains(row) && chosen && block.querySelectorAll('p').length === chosen.querySelectorAll('p').length) break;
          chosen = block;
        }
        if (chosen) add(chosen, 'paragraphs near rendered toolbar', row);
        break;
      }
    }
  }

  // A timestamp and the buttons can share a footer, several levels below the
  // actual content. Walk out of the footer but never past another turn.
  function findMessageFromToolbar(toolbar, main) {
    const boundary = toolbar.closest(TURN_BOUNDARY) || main;
    let fallback = null;
    for (let branch = toolbar; branch && branch !== boundary; branch = branch.parentElement) {
      // A single reply can be split into prose, a rendered card and more
      // prose. Keep their common wrapper only if it belongs to one turn.
      const parent = branch.parentElement;
      if (parent && parent !== main && parent.matches(`${TURN_BOUNDARY}, .group.flex.flex-col, [data-message-id]`) &&
          !containsUserMessage(parent) && !hasUserEditAction(parent) &&
          parent.querySelectorAll(TURN_ACTION_SELECTOR).length === 1 &&
          parent.querySelectorAll(ASSISTANT_SELECTOR).length <= 1) {
        const chunks = [...parent.children].filter(n => n !== branch &&
          (n.matches(BODY_HINT) || n.querySelector(BODY_HINT)) && hasVisibleContent(n));
        if (chunks.length > 1) return parent;
      }
      for (let node = branch.previousElementSibling; node; node = node.previousElementSibling) {
        if (node.matches(TURN_ACTION_SELECTOR) || node.querySelector(TURN_ACTION_SELECTOR) ||
            containsUserMessage(node) || hasUserEditAction(node)) return fallback;
        if (!hasVisibleContent(node)) continue;
        if (node.matches(BODY_HINT) || node.querySelector(BODY_HINT)) return node;
        fallback ||= node;
      }
      // A wrapper may itself be the message, with a direct text node plus
      // the toolbar. Never turn the entire feed into a single reply.
      if (parent && parent !== main && !containsUserMessage(parent) &&
          [...parent.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.data.trim() && !isLabelText(n.data, parent)) &&
          hasVisibleContent(parent)) return fallback || parent;
    }
    // Some footers use their own unmarked article. Only look at the
    // immediately adjacent body within the same group, never a prior turn.
    if (!fallback && boundary.matches('article:not([data-turn]):not([data-testid*="conversation-turn"])') &&
        boundary.parentElement !== main && !hasVisibleContent(boundary) &&
        !containsUserMessage(boundary) && !hasUserEditAction(boundary)) {
      let prior = boundary.previousElementSibling;
      if (prior?.hasAttribute(UI_ATTRIBUTE)) prior = prior.previousElementSibling;
      const boundaryOrAction = `${TURN_BOUNDARY}, ${TURN_ACTION_SELECTOR}, ${ASSISTANT_SELECTOR}`;
      if (prior && !prior.matches(boundaryOrAction) && !prior.querySelector(boundaryOrAction) &&
          !containsUserMessage(prior) && !hasUserEditAction(prior) &&
          (prior.matches(BODY_HINT) || prior.querySelector(BODY_HINT)) && hasVisibleContent(prior)) return prior;
    }
    return fallback;
  }

  function findToolbarInsertionAnchor(message, toolbar) {
    if (!toolbar || !message.contains(toolbar)) return null;
    let current = toolbar;
    while (current && current.parentElement && message.contains(current)) {
      const parent = current.parentElement;
      const hasContentSibling = Array.from(parent.children).some((sibling) => {
        if (sibling === current || sibling.hasAttribute(UI_ATTRIBUTE)) return false;
        return hasVisibleContent(sibling);
      });
      if (hasContentSibling || parent === message) return current;
      current = parent;
    }
    return null;
  }

  const MAIN_SELECTOR = 'main, [role="main"]';
  const REPLY_MARKERS = `${ASSISTANT_SELECTOR}, [data-turn="assistant"], ${MARKDOWN_SELECTOR}, ${TURN_ACTION_SELECTOR}`;

  function conversationRoot() {
    const panels = [...document.querySelectorAll(MAIN_SELECTOR)];
    if (panels.length === 1) return panels[0];
    const visible = panels.filter(isRenderable);
    return visible.find(panel => panel.querySelector(REPLY_MARKERS)) || visible[0] || document.body;
  }

  function followsUserTurn(node, main) {
    for (let branch = node; branch && branch !== main; branch = branch.parentElement) {
      const before = branch.previousElementSibling;
      if (before) return before.matches(USER_MESSAGE_SELECTOR);
    }
    return false;
  }

  function discoverAssistantMessages(main = conversationRoot()) {
    const entries = [];
    const strategies = new Set();
    // A single conversation can contain several generations of the ChatGPT
    // markup. A match in an older turn must never stop discovery of later ones.
    function add(message, strategy, toolbar = null) {
      if (!message || message === main || message.matches(MAIN_SELECTOR) || excludedFromReply(message)) return;
      if (entries.some(({ message: other }) => other.contains(message) || message.contains(other))) return;
      if (containsUserMessage(message) || !hasVisibleContent(message)) return;
      entries.push({ message, toolbar });
      strategies.add(strategy);
    }

    for (const node of main.querySelectorAll(ASSISTANT_SELECTOR)) {
      add(node, 'data-message-author-role=assistant');
    }
    for (const toolbar of findToolbarRoots(main)) {
      add(findMessageFromToolbar(toolbar, main), 'turn-action-controls', toolbar);
    }
    for (const node of main.querySelectorAll(TURN_SELECTOR)) {
      if (excludedFromReply(node) || !isAssistantCandidate(node)) continue;
      add(node, 'conversation-turn / message-id / assistant testid');
    }
    // Some final replies have rendered prose before the action row appears.
    for (const node of main.querySelectorAll(MARKDOWN_SELECTOR)) {
      const turn = node.closest(TURN_BOUNDARY);
      if (!turn && !node.matches('.prose, [data-message-content]') && !node.closest('.group.flex.flex-col') &&
          !node.querySelector('p, li, blockquote, pre, table, h1, h2, h3') && !followsUserTurn(node, main)) continue;
      if (excludedFromReply(node) || isTurnLabel(node)) continue;
      if (turn && hasUserEditAction(turn) && !turn.querySelector(USER_MESSAGE_SELECTOR)) continue;
      add(node, 'rendered reply body');
    }
    matchRenderedRows(main, entries, add);
    for (const body of proseAfterThinking(main)) add(body, 'prose after thought label');
    if (!entries.length && main !== document.body) return discoverAssistantMessages(document.body);
    const messages = entries.map(({ message }) => message);
    return { main, entries, messages, strategy: [...strategies].join(' + ') || 'no supported assistant reply container found' };
  }

  function collectDiagnostics(discovery) {
    const prompts = discovery.main.querySelectorAll('[data-turn="user"], [data-message-author-role="user"]');
    const latestPrompt = prompts[prompts.length - 1];
    // Only structural counts are shown on failure. Never collect user text,
    // URLs, message IDs, CSS classes or a copy of the conversation.
    let counts;
    if (!discovery.messages.length) {
      const bodies = [...document.querySelectorAll(`${ASSISTANT_SELECTOR}, [data-turn="assistant"], ${MARKDOWN_SELECTOR}`)];
      const rows = [...document.querySelectorAll(TURN_ACTION_SELECTOR)];
      const paragraphs = [...document.querySelectorAll('p')];
      counts = {
        roles: document.querySelectorAll(ASSISTANT_SELECTOR).length,
        bodies: document.querySelectorAll(MARKDOWN_SELECTOR).length,
        actions: rows.length,
        visibleActions: rows.filter(isRenderable).length,
        paragraphs: paragraphs.length,
        eligible: paragraphs.filter(node => !excludedFromReply(node) && hasVisibleContent(node)).length,
        filtered: bodies.filter(excludedFromReply).length,
        invisible: bodies.filter(node => !isRenderable(node)).length
      };
    }
    return {
      counts,
      exportControlCount: document.querySelectorAll(`[${UI_ATTRIBUTE}]`).length,
      missingAfterPrompt: !!latestPrompt && isRenderable(latestPrompt) &&
        !discovery.messages.some(node => latestPrompt.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
      strategy: discovery.strategy
    };
  }

  function getOpaqueBackground(element) {
    let current = element;
    while (current) {
      const value = getComputedStyle(current).backgroundColor;
      if (value && value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)') return value;
      current = current.parentElement;
    }
    return getComputedStyle(document.documentElement).colorScheme === 'dark' ? '#212121' : '#ffffff';
  }

  function copyLiveFormState(target, cloneTarget) {
    const sourceControls = Array.from(target.querySelectorAll('input, textarea, select, option, details'));
    const cloneControls = Array.from(cloneTarget.querySelectorAll('input, textarea, select, option, details'));
    sourceControls.forEach((source, index) => {
      const clone = cloneControls[index];
      if (!clone) return;
      try {
        if (source instanceof HTMLInputElement) {
          clone.value = source.value;
          clone.checked = source.checked;
          clone.indeterminate = source.indeterminate;
        } else if (source instanceof HTMLTextAreaElement) {
          clone.value = source.value;
          clone.textContent = source.value;
        } else if (source instanceof HTMLSelectElement) {
          clone.selectedIndex = source.selectedIndex;
        } else if (source instanceof HTMLOptionElement) {
          clone.selected = source.selected;
        } else if (source instanceof HTMLDetailsElement) {
          clone.open = source.open;
        }
      } catch (_) {}
    });
  }

  function copyCurrentMediaState(target, cloneTarget) {
    const clonedDocument = cloneTarget.ownerDocument;
    const sourceImages = Array.from(target.querySelectorAll('img'));
    const cloneImages = Array.from(cloneTarget.querySelectorAll('img'));
    sourceImages.forEach((source, index) => {
      const clone = cloneImages[index];
      if (!clone) return;
      const resolved = source.currentSrc || source.src;
      if (resolved) clone.setAttribute('src', resolved);
      clone.removeAttribute('srcset');
      clone.removeAttribute('sizes');
      clone.setAttribute('loading', 'eager');
      clone.setAttribute('decoding', 'sync');
    });

    const sourceCanvases = Array.from(target.querySelectorAll('canvas'));
    const cloneCanvases = Array.from(cloneTarget.querySelectorAll('canvas'));
    sourceCanvases.forEach((source, index) => {
      const clone = cloneCanvases[index];
      if (!clone) return;
      try {
        const dataUrl = source.toDataURL('image/png');
        if (!dataUrl || dataUrl === 'data:,') return;
        const image = clonedDocument.createElement('img');
        for (const attribute of Array.from(clone.attributes)) image.setAttribute(attribute.name, attribute.value);
        image.setAttribute('src', dataUrl);
        image.setAttribute('alt', clone.getAttribute('aria-label') || 'Chart or canvas content');
        image.removeAttribute('width');
        image.removeAttribute('height');
        image.style.width = `${source.getBoundingClientRect().width || source.width}px`;
        image.style.height = `${source.getBoundingClientRect().height || source.height}px`;
        clone.replaceWith(image);
      } catch (_) {
        // Cross-origin canvases may be tainted; keep their cloned canvas node.
      }
    });

    const sourceVideos = Array.from(target.querySelectorAll('video'));
    const cloneVideos = Array.from(cloneTarget.querySelectorAll('video'));
    sourceVideos.forEach((source, index) => {
      const clone = cloneVideos[index];
      if (!clone) return;
      try {
        if (source.readyState >= 2 && source.videoWidth > 0 && source.videoHeight > 0) {
          const canvas = document.createElement('canvas');
          canvas.width = source.videoWidth;
          canvas.height = source.videoHeight;
          canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
          const image = clonedDocument.createElement('img');
          image.src = canvas.toDataURL('image/png');
          image.alt = source.getAttribute('aria-label') || 'Video frame';
          image.style.cssText = clone.getAttribute('style') || '';
          image.style.maxWidth = '100%';
          clone.replaceWith(image);
        } else if (source.poster) {
          clone.setAttribute('poster', source.poster);
        }
      } catch (_) {
        if (source.poster) clone.setAttribute('poster', source.poster);
      }
    });
  }

  // Snapshot the reply's rendered typography and content styling. Never copy
  // the app shell, its page-sized spacers, or site-wide @media print rules.
  const CONTENT_STYLES = [
    'color', 'background-color', 'background-image', 'background-position', 'background-size',
    'background-repeat', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
    'font-variant-numeric', 'letter-spacing', 'white-space', 'word-break', 'text-align',
    'text-decoration', 'vertical-align', 'direction', 'list-style-type', 'list-style-position',
    'border-radius', 'border-collapse', 'border-spacing', 'box-shadow', 'box-sizing',
    'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'gap', 'object-fit'
  ];

  function copyReplyStyles(sourceRoot, cloneRoot) {
    const originals = [sourceRoot, ...sourceRoot.querySelectorAll('*')];
    const copies = [cloneRoot, ...cloneRoot.querySelectorAll('*')];
    for (const [i, source] of originals.entries()) {
      const clone = copies[i];
      if (!clone.style) continue;
      const css = getComputedStyle(source);
      const out = clone.style;
      out.cssText = '';
      const copy = (name) => out.setProperty(name, css.getPropertyValue(name));
      const formula = source.closest('.katex, mjx-container, math');
      const graphic = source.closest('svg');
      if (css.display === 'none' || css.contentVisibility === 'hidden' ||
          css.visibility === 'hidden' || css.opacity === '0' || source.matches('.sr-only, .visually-hidden')) {
        out.display = 'none';
        continue;
      }
      for (const name of CONTENT_STYLES) copy(name);
      out.display = i === 0 ? 'block' : css.display;
      if (css.opacity !== '1') copy('opacity');
      if (css.display.includes('grid')) copy('grid-template-columns');
      for (const side of ['top', 'bottom', 'left', 'right']) {
        const border = 'border-' + side;
        if (css.getPropertyValue(border + '-style') !== 'none') copy(border);
        if (!i) continue;
        // Resolve ordinary content spacing, dropping virtual scroll offsets.
        for (const name of ['margin-' + side, 'padding-' + side]) {
          const value = parseFloat(css.getPropertyValue(name));
          out.setProperty(name, Math.abs(value) <= 96 ? css.getPropertyValue(name) : '0');
        }
      }
      if (formula || graphic) {
        // Math layout and SVG drawings use relative offsets for glyphs and paths.
        for (const name of ['width', 'height', 'position', 'top', 'left', 'right', 'bottom',
          'overflow', 'clip', 'clip-path', 'transform', 'transform-origin']) copy(name);
        if (graphic) {
          for (const name of ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
            'stroke-dasharray', 'fill-opacity', 'stroke-opacity', 'text-anchor']) copy(name);
        }
      } else if (source.matches('img, video, canvas, iframe')) {
        copy('width');
        if (source.matches('iframe')) copy('height');
      }
    }
  }

  function copyFonts(printDocument) {
    // Keep available web fonts, including KaTeX. Other stylesheet rules may
    // change visibility or page size, so they do not belong in this document.
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch (_) { continue; }
      for (const rule of rules) {
        if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
        const css = rule.style;
        try {
          const src = css.getPropertyValue('src').replace(/url\(["']?([^"')]+)["']?\)/g,
            (_, path) => 'url("' + new URL(path, sheet.href || document.baseURI).href + '")');
          printDocument.fonts.add(new FontFace(css.fontFamily, src, {
            style: css.fontStyle || 'normal', weight: css.fontWeight || 'normal',
            unicodeRange: css.unicodeRange || 'U+0-10FFFF'
          }));
        } catch (_) { /* Unavailable fonts use the captured fallback stack. */ }
      }
    }
  }

  function makeIsolatedPrintDocument(message, title, printDocument) {
    if (message === document.body || message === conversationRoot() || isUserMessageContainer(message) ||
        containsUserMessage(message) || isTurnLabel(message)) {
      throw new Error('没有找到可独立导出的 GPT 回复正文。');
    }
    // Clean a detached clone in the source window first. Elements imported
    // from a different window fail instanceof checks against this window.
    const target = message.cloneNode(true);
    copyReplyStyles(message, target);
    copyCurrentMediaState(message, target);
    copyLiveFormState(message, target);
    target.querySelectorAll('script, style, link, base, meta, noscript, template').forEach(node => node.remove());
    for (const element of [target, ...target.querySelectorAll('*')]) {
      for (const attr of Array.from(element.attributes)) {
        if (/^on/i.test(attr.name)) element.removeAttribute(attr.name);
      }
    }
    stripConversationChrome(target);
    if (isTurnLabel(target)) throw new Error('只识别到时间或操作提示，请使用插件弹窗中的「手动选取正文」。');
    target.setAttribute('data-gpt-pdf-target', '');

    const html = printDocument.documentElement;
    html.lang = document.documentElement.lang || 'zh-CN';
    printDocument.title = title;
    const base = printDocument.createElement('base');
    base.href = document.baseURI;
    printDocument.head.prepend(base);
    const bg = getOpaqueBackground(message);
    const fg = getComputedStyle(message).color;
    const style = printDocument.createElement('style');
    style.nonce = document.querySelector('style[nonce],script[nonce]')?.nonce || '';
    style.id = PRINT_STYLE_ID;
    style.textContent = `
      @page { size: auto; margin: 12mm; }
      html, body { margin: 0; padding: 0; background: ${bg}; color: ${fg}; }
      body { overflow-wrap: anywhere; padding: 0 3mm; }
      [data-gpt-pdf-target] { display: flow-root !important; margin: 0; padding: 0; }
      *, *::before, *::after { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      img, svg, canvas, video, iframe, math, table { max-width: 100%; }
      img, video { height: auto !important; object-fit: contain; }
      pre, pre code { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }
      @media screen { body { max-width: 186mm; margin: 24px auto; padding: 0 16px; } }
    `;
    printDocument.head.appendChild(style);
    copyFonts(printDocument);
    printDocument.body.replaceChildren(target);
    return target;
  }

  function hasPrintableContent(target) {
    const doc = target.ownerDocument;
    const view = doc.defaultView;
    const hasArea = rect => rect.width > 0 && rect.height > 0 && rect.right > 0 &&
      rect.left < doc.documentElement.clientWidth && rect.bottom > 0;
    const walker = doc.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    while (walker.nextNode()) {
      const text = walker.currentNode;
      if (!text.nodeValue.trim() || text.parentElement.closest('script, style, title, button, [role="button"]')) continue;
      const css = view.getComputedStyle(text.parentElement);
      if (css.visibility !== 'visible' || css.color === 'rgba(0, 0, 0, 0)') continue;
      range.selectNodeContents(text);
      if (Array.from(range.getClientRects()).some(hasArea)) return true;
    }
    return Array.from(target.querySelectorAll('img, svg, math, video, iframe, [role="img"]')).some(node => {
      if (node.closest('button, [role="button"]')) return false;
      if (node.localName === 'img' && !node.naturalWidth) return false;
      return hasArea(node.getBoundingClientRect());
    });
  }

  async function waitForPrintAssets(printDocument, sourceTarget, timeoutMs = 12000) {
    const timeout = (promise) => Promise.race([promise, sleep(timeoutMs)]);
    try { await timeout(printDocument.fonts?.ready || Promise.resolve()); } catch (_) {}
    const images = Array.from(printDocument.images || []);
    const imagePromises = images.map(async (image) => {
      image.loading = 'eager';
      if (image.complete && image.naturalWidth > 0) return;
      try { await image.decode(); } catch (_) {
        await new Promise((resolve) => {
          let settled = false;
          const done = () => { if (settled) return; settled = true; resolve(); };
          image.addEventListener('load', done, { once: true });
          image.addEventListener('error', done, { once: true });
          setTimeout(done, timeoutMs);
        });
      }
    });

    // Also wait for CSS background images used by rendered cards, charts and
    // other frontend components; these are not included in document.images.
    const backgroundUrls = new Set();
    const sourceElements = [sourceTarget, ...sourceTarget.querySelectorAll('*')];
    for (const element of sourceElements) {
      try {
        const value = getComputedStyle(element).backgroundImage || '';
        const regex = /url\((?:"([^"]+)"|'([^']+)'|([^)]*))\)/g;
        let match;
        while ((match = regex.exec(value))) {
          const url = (match[1] || match[2] || match[3] || '').trim();
          if (url) backgroundUrls.add(url);
        }
      } catch (_) {}
    }
    const backgroundPromises = Array.from(backgroundUrls).map((url) => new Promise((resolve) => {
      const image = printDocument.createElement('img');
      let settled = false;
      const done = () => { if (settled) return; settled = true; resolve(); };
      image.onload = done;
      image.onerror = done;
      image.src = url;
      if (image.complete) done();
      setTimeout(done, timeoutMs);
    }));
    await timeout(Promise.all([...imagePromises, ...backgroundPromises]));
  }

  // Explicit text selection has no dependency on reply discovery or clone
  // styles. Only put the displayed selection into the new document as text.
  function printSelectedText(text, title, doc) {
    doc.title = title;
    doc.documentElement.lang = document.documentElement.lang || 'zh-CN';
    const block = doc.createElement('div');
    block.style.cssText = 'font:16px/1.65 system-ui,sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;color:#111;background:white';
    block.textContent = text;
    doc.body.replaceChildren(block);
    return block;
  }

  let exportInProgress = false;
  async function exportMessage(message, button, plainText = '') {
    if (exportInProgress || !message?.isConnected) return;
    exportInProgress = true;
    const oldText = button ? button.textContent : '';
    let printWindow = null;
    if (button) { button.textContent = '正在准备…'; button.disabled = true; }
    try {
      // Open synchronously inside the user's click gesture to avoid popup blockers.
      printWindow = window.open('about:blank', '_blank');
      if (!printWindow) throw new Error('浏览器阻止了打印预览新标签页。请允许 chatgpt.com 打开弹出窗口后重试。');

      const conversationTitle = document.title.replace(/\s*[-|—]\s*ChatGPT\s*$/i, '').trim();
      const printTitle = conversationTitle ? `${conversationTitle} - GPT Reply` : 'GPT Reply';
      const targetDocument = printWindow.document;
      targetDocument.open();
      targetDocument.write('<!doctype html><html><head><meta charset="utf-8"><title>GPT Reply</title></head><body></body></html>');
      targetDocument.close();
      const target = plainText ? printSelectedText(plainText, printTitle, targetDocument)
        : makeIsolatedPrintDocument(message, printTitle, targetDocument);
      if (!plainText) await waitForPrintAssets(targetDocument, message);
      await new Promise((resolve) => printWindow.requestAnimationFrame(() => printWindow.requestAnimationFrame(resolve)));
      printWindow.focus();
      await sleep(250);
      if (!hasPrintableContent(target)) {
        throw new Error('打印预览中没有可见正文或已加载的图片，已停止打印。请回到原对话，待回复显示完整后重试。');
      }
      printWindow.print();
    } catch (error) {
      console.error('[GPT Single Reply to PDF] Export failed:', error);
      if (printWindow && !printWindow.closed) {
        try {
          printWindow.document.body.innerHTML = `<main style="font:16px system-ui;padding:32px;color:#b91c1c"><h2>PDF 导出准备失败</h2><p>${String(error?.message || error).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}</p></main>`;
        } catch (_) {}
      } else {
        window.alert(`导出准备失败：${error?.message || String(error)}`);
      }
    } finally {
      if (button) { button.textContent = oldText; button.disabled = false; }
      exportInProgress = false;
    }
  }

  // A control may be a sibling of its reply. Track the actual node captured
  // by the click handler instead of inferring ownership from the DOM layout.
  const controlOwners = new WeakMap();
  const outsideAnchors = new WeakMap();

  function collectExportControls(messages) {
    const selected = new Set(messages);
    const controls = new Map();
    for (const host of document.querySelectorAll(`[${UI_ATTRIBUTE}]`)) {
      const owner = controlOwners.get(host);
      if (!owner?.isConnected || excludedFromReply(owner) || isTurnLabel(owner) || controls.has(owner)) {
        host.remove();
        continue;
      }
      // Preserve controls through a transient discovery miss. If a different
      // wrapper now identifies the same reply, retire the old click target.
      if (!selected.has(owner) && messages.some((node) => node.contains(owner) || owner.contains(node))) {
        host.remove();
        continue;
      }
      controls.set(owner, host);
    }
    return controls;
  }

  function createExportControl(message) {
    const host = document.createElement('div');
    host.setAttribute(UI_ATTRIBUTE, 'true');
    host.style.cssText = 'display:flex;justify-content:flex-end;align-items:center;align-self:stretch;flex:0 0 auto;width:100%;box-sizing:border-box;margin:8px 0 2px;position:relative;z-index:2;min-height:28px;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all:initial; display:flex; justify-content:flex-end; align-items:center; align-self:stretch; flex:0 0 auto; width:100%; box-sizing:border-box; color:inherit; font-family:inherit; }
        button { appearance:none; border:1px solid rgba(128,128,128,.38); border-radius:8px; background:rgba(128,128,128,.10); color:inherit; font:500 12px/1.25 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; padding:6px 10px; cursor:pointer; white-space:nowrap; }
        button:hover { background:rgba(128,128,128,.22); border-color:rgba(128,128,128,.65); }
        button:disabled { opacity:.6; cursor:wait; }
      </style>
      <button type="button" title="仅导出这一条可见的 GPT 回复">导出 PDF</button>
    `;
    const button = shadow.querySelector('button');
    button.addEventListener('click', () => exportMessage(message, button));
    controlOwners.set(host, message);
    return host;
  }

  function placeExportControl(host, message, toolbar) {
    const outside = outsideAnchors.get(host);
    if (outside?.contains(message) && outside.nextElementSibling === host) return;
    outsideAnchors.delete(host);
    // Keep stable nodes in place, including when several replies share a parent.
    if (toolbar?.parentElement && message.parentElement === toolbar.parentElement) {
      if (host.nextElementSibling !== toolbar) message.parentElement.insertBefore(host, toolbar);
    } else if (toolbar && !message.contains(toolbar)) {
      if (message.nextElementSibling !== host) message.insertAdjacentElement('afterend', host);
    } else if (toolbar && message.contains(toolbar)) {
      const anchor = findToolbarInsertionAnchor(message, toolbar);
      if (anchor?.parentElement) {
        if (host.nextElementSibling !== anchor) anchor.parentElement.insertBefore(host, anchor);
      } else if (!message.contains(host)) message.appendChild(host);
    } else {
      // A final answer sometimes lives inside a clipped or horizontal row.
      // Keep its control outside that box so it remains reachable.
      const css = getComputedStyle(message);
      if (css.overflowY !== 'visible' || (css.display.includes('flex') && css.flexDirection.startsWith('row'))) {
        if (message.nextElementSibling !== host) message.after(host);
      } else if (!message.contains(host)) {
        message.appendChild(host);
      }
    }
  }

  // A visible reply can be inside a fixed-height wrapper, or in a flex row
  // with no room left for its control. Check the actual button, not the host.
  // Don't move past a conversation scrollport or outside a multi-turn group.
  function clippedAncestor(host, message, main) {
    const box = host.shadowRoot.querySelector('button').getBoundingClientRect();
    if (!box.width || !box.height) return null;
    let anchor = null;
    for (let node = host.parentElement; node && node !== main; node = node.parentElement) {
      const css = getComputedStyle(node);
      // overflow-x:hidden makes overflow-y compute to auto, even on a
      // one-line row. Check the horizontal bounds before the scrollport.
      const row = css.display.includes('flex') && css.flexDirection.startsWith('row');
      const clipX = row || css.overflowX === 'hidden' || css.overflowX === 'clip';
      const clipY = css.overflowY === 'hidden' || css.overflowY === 'clip';
      if ((clipX || clipY) && node.contains(message)) {
        const rect = node.getBoundingClientRect();
        const clipped = (clipX && (box.left < rect.left - 1 || box.right > rect.right + 1)) ||
          (clipY && (box.top < rect.top - 1 || box.bottom > rect.bottom + 1));
        if (clipped) {
          if (containsUserMessage(node) || node.querySelectorAll(`[${UI_ATTRIBUTE}]`).length > 1 ||
              node.querySelectorAll(TURN_BOUNDARY).length > 1) break;
          anchor = node;
        }
      }
      if (node.matches(TURN_BOUNDARY) || css.overflowY === 'scroll' ||
          (css.overflowY === 'auto' && node.scrollHeight > node.clientHeight)) break;
    }
    return anchor;
  }

  function scan(withDiagnostics = true) {
    const discovery = discoverAssistantMessages();
    const controls = collectExportControls(discovery.messages);
    const placed = [];
    let added = 0;
    for (const { message, toolbar } of discovery.entries) {
      const existing = controls.get(message);
      const host = existing || createExportControl(message);
      placeExportControl(host, message, toolbar);
      placed.push({ host, message });
      if (!existing) added += 1;
    }
    // Batch layout reads before moving any controls.
    const main = discovery.main;
    const moves = placed.map(({ host, message }) => [host, clippedAncestor(host, message, main)]);
    for (const [host, anchor] of moves) {
      if (!anchor) continue;
      anchor.after(host);
      outsideAnchors.set(host, anchor);
    }
    return {
      messageCount: discovery.messages.length,
      addedCount: added,
      diagnostics: withDiagnostics ? collectDiagnostics(discovery) : undefined
    };
  }

  // The picker works independently of automatic discovery. The user chooses
  // a point in the answer and can review successively larger enclosing blocks.
  function pickerCandidates(start) {
    const main = start.closest(MAIN_SELECTOR) || document.body;
    if (!start.isConnected || excludedFromReply(start)) return [];
    const choices = [];
    for (let node = start; node && node !== main; node = node.parentElement) {
      if (isTurnLabel(node)) return [];
      if (containsUserMessage(node) || hasUserEditAction(node) ||
          node.querySelectorAll(TURN_ACTION_SELECTOR).length > 1 ||
          node.querySelectorAll(ASSISTANT_SELECTOR).length > 1 ||
          node.querySelectorAll(TURN_BOUNDARY).length > 1) break;
      if (node instanceof HTMLElement && !node.matches('a, button, input, textarea, select') &&
          hasVisibleContent(node) && node.getBoundingClientRect().height > 0) {
        choices.push(node);
      }
      if (node.matches(TURN_BOUNDARY) || node.matches(ASSISTANT_SELECTOR)) break;
    }
    return choices;
  }

  function selectedTextIsSafe(range, text) {
    const common = range.commonAncestorContainer;
    const root = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
    if (!root?.isConnected || range.collapsed || !text || isLabelText(text, root)) return false;
    // Keep the native selection independent of the main panel, classes used
    // for layout and aria-hidden on a shared ancestor. Reject known non-replies.
    const forbidden = `${BLOCKED_CONTENT}, nav, [role="navigation"], [role="textbox"], script, style`;
    if (root.closest(forbidden)) return false;
    const intersects = selector => [...root.querySelectorAll(selector)].filter(n => range.intersectsNode(n));
    if (intersects(forbidden).length) return false;
    const turns = intersects(`${TURN_BOUNDARY}, ${ASSISTANT_SELECTOR}`);
    return innermost(turns).length <= 1;
  }

  let cancelPicker = null;
  function startPicker() {
    cancelPicker?.();
    const host = document.createElement('div');
    host.setAttribute(PICKER_ATTRIBUTE, '');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { font: 14px/1.45 system-ui,sans-serif; color-scheme:light; }
        #frame { position:fixed; pointer-events:none; outline:3px solid #3985ff; background:#3985ff12; border-radius:6px; }
        #bar { position:fixed; bottom:16px; left:50%; transform:translateX(-50%); width:max-content;
          box-sizing:border-box; max-width:calc(100vw - 24px); padding:10px 12px; display:flex;
          align-items:center; flex-wrap:wrap; gap:8px; pointer-events:auto; background:#14233d;
          color:white; border:1px solid #496589; border-radius:12px; box-shadow:0 4px 24px #0004; }
        #note { padding:0 6px; max-width:340px; }
        button { font:inherit; cursor:pointer; color:#fff; background:#354866; padding:6px 10px;
          border:none; border-radius:6px; }
        button:hover { background:#476385; }
        #export { background:#2463dd; font-weight:600; }
        button:disabled { opacity:.5; cursor:default; }
      </style>
      <div id="frame" hidden></div>
      <div id="bar" role="toolbar" aria-label="手动选取 GPT 回复">
        <span id="note" role="status">点回复保留排版，或拖选文字导出纯文本。Esc 退出。</span>
        <button id="smaller" disabled>缩小范围</button>
        <button id="larger" disabled>扩大范围</button>
        <button id="export" disabled>导出 PDF</button>
        <button id="move" title="上下移动工具栏">移到上方</button>
        <button id="cancel">取消</button>
      </div>`;
    document.body.appendChild(host);
    const frame = shadow.getElementById('frame');
    const note = shadow.getElementById('note');
    const smaller = shadow.getElementById('smaller');
    const larger = shadow.getElementById('larger');
    const save = shadow.getElementById('export');
    let choices = [];
    let index = -1;
    let selectedText = null;
    const events = new AbortController();
    const { signal } = events;
    const stop = () => {
      events.abort();
      host.remove();
      cancelPicker = null;
    };
    cancelPicker = stop;
    function position() {
      const selected = choices[index];
      if (!selected?.isConnected) {
        frame.hidden = true;
        return;
      }
      const rect = selected.getBoundingClientRect();
      Object.assign(frame.style, {
        left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px'
      });
      frame.hidden = false;
    }
    function show(next) {
      selectedText = null;
      index = next;
      smaller.disabled = index <= 0;
      larger.disabled = index < 0 || index + 1 >= choices.length;
      save.disabled = index < 0;
      note.textContent = index < 0
        ? '未选中正文。可直接用鼠标拖选一条回复中的文字。'
        : '蓝框内为导出范围。可调整范围或点其他段落重选。';
      position();
    }
    function useSelection() {
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return false;
      const text = selection.toString().trim();
      if (!text) return false;
      const range = selection.getRangeAt(0).cloneRange();
      choices = [];
      show(-1);
      if (!selectedTextIsSafe(range, text)) {
        note.textContent = '请只选一条回复的正文，避开提问和操作按钮。';
        return true;
      }
      selectedText = { range, text, original: range.toString() };
      save.disabled = false;
      note.textContent = `已选 ${text.length} 个字符。仅导出选中文字，不含图片和样式。`;
      return true;
    }
    // A drag across blocks need not produce a click on either paragraph.
    window.addEventListener('mouseup', event => {
      if (!event.composedPath().includes(host)) useSelection();
    }, { capture: true, signal });
    window.addEventListener('keyup', event => {
      if (event.key === 'Shift' || event.shiftKey) useSelection();
    }, { capture: true, signal });
    window.addEventListener('click', event => {
      if (!host.isConnected) return stop();
      if (event.composedPath().includes(host) || !(event.target instanceof Element)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (useSelection()) return;
      choices = pickerCandidates(event.target);
      const body = choices.findIndex(n => n.matches(ASSISTANT_SELECTOR) || n.matches(MARKDOWN_SELECTOR));
      show(body >= 0 ? body : choices.length - 1);
    }, { capture: true, signal });
    window.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      stop();
    }, { capture: true, signal });
    window.addEventListener('scroll', position, { capture: true, passive: true, signal });
    window.addEventListener('resize', position, { signal });
    window.addEventListener('pagehide', stop, { signal });
    smaller.onclick = () => show(index - 1);
    larger.onclick = () => show(index + 1);
    const bar = shadow.getElementById('bar');
    bar.addEventListener('mousedown', event => event.preventDefault(), { signal });
    const move = shadow.getElementById('move');
    move.onclick = () => {
      const toTop = !bar.style.top;
      bar.style.top = toTop ? '12px' : '';
      bar.style.bottom = toTop ? 'auto' : '';
      move.textContent = toTop ? '移到下方' : '移到上方';
    };
    shadow.getElementById('cancel').onclick = stop;
    save.onclick = () => {
      if (selectedText) {
        const { range, text, original } = selectedText;
        if (range.toString() !== original || !selectedTextIsSafe(range, text)) {
          show(-1);
          note.textContent = '页面已更新，请重新拖选文字。';
          return;
        }
        stop();
        exportMessage(range.commonAncestorContainer, null, text);
        return;
      }
      const message = choices[index];
      if (!message?.isConnected || !pickerCandidates(message).includes(message)) {
        choices = [];
        show(-1);
        note.textContent = '页面已更新，请重新点击回复正文。';
        return;
      }
      stop();
      exportMessage(message);
    };
    useSelection();
  }

  let scanQueued = false;
  function queueScan() {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => { scanQueued = false; scan(false); }, 350);
  }

  function isExtensionOwnedNode(node) {
    if (!node) return false;
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!(element instanceof Element)) return false;
    return element.matches(`[${UI_ATTRIBUTE}], [${PICKER_ATTRIBUTE}], #${PRINT_STYLE_ID}`) ||
      !!element.closest(`[${UI_ATTRIBUTE}], #${PRINT_STYLE_ID}`);
  }

  function shouldRescanForMutation(record) {
    if (isExtensionOwnedNode(record.target)) return false;
    if (record.type === 'attributes' && ['class', 'style'].includes(record.attributeName)) {
      return record.target.matches(`${MARKDOWN_SELECTOR}, ${TURN_SELECTOR}, ${TURN_ACTION_SELECTOR}, [data-message-author-role], article`) ||
        !!record.target.querySelector(`[${UI_ATTRIBUTE}], ${ASSISTANT_SELECTOR}, ${MARKDOWN_SELECTOR}, ${TURN_ACTION_SELECTOR}`);
    }
    const changedNodes = [...record.addedNodes, ...record.removedNodes];
    if (changedNodes.length && changedNodes.every(isExtensionOwnedNode)) {
      // React can remove just our button when it finishes streaming a reply.
      return Array.from(record.removedNodes).some(node => !node.isConnected && controlOwners.get(node)?.isConnected);
    }
    return true;
  }

  // Ignore our own button/print-root mutations. Otherwise adding the export
  // control triggers another scan, which can move/remove the same control and
  // create an endless observer loop.
  const observer = new MutationObserver((records) => {
    if (records.some(shouldRescanForMutation)) queueScan();
  });
  if (document.documentElement) observer.observe(document.documentElement, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['data-message-author-role', 'data-turn', 'data-testid', 'aria-busy', 'aria-hidden', 'hidden', 'class', 'style']
  });
  window.addEventListener('resize', queueScan);
  const initialScan = scan();

  let lastUrl = location.href;
  const urlTimer = setInterval(() => {
    if (location.href !== lastUrl) {
      cancelPicker?.();
      lastUrl = location.href;
      // A new conversation is a new target: clear controls from the previous
      // route once, then allow the new page to settle before discovering it.
      document.querySelectorAll(`[${UI_ATTRIBUTE}]`).forEach((node) => node.remove());
      setTimeout(scan, 800);
    }
  }, 1000);

  const messageListener = (message, sender, sendResponse) => {
    if (message?.type === 'GPT_PDF_PICK') {
      startPicker();
      sendResponse({ ok: true, version: VERSION, picking: true });
      return false;
    }
    if (!message || !['GPT_PDF_PING', 'GPT_PDF_RESCAN'].includes(message.type)) return false;
    const result = scan();
    sendResponse({
      ok: true,
      version: VERSION,
      messageCount: result.messageCount,
      addedCount: result.addedCount,
      diagnostics: result.diagnostics,
      installed: true
    });
    return false;
  };
  chrome.runtime.onMessage.addListener(messageListener);
  window[GLOBAL_KEY] = { observer, urlTimer, messageListener, version: VERSION, scan, onResize: queueScan, cancelPicker: () => cancelPicker?.() };
  console.info(`[GPT Single Reply to PDF] Loaded v${VERSION}; assistant messages found: ${initialScan.messageCount}; strategy: ${initialScan.diagnostics.strategy}`, initialScan.diagnostics);
})();
