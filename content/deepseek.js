// AI Panel - DeepSeek Content Script

(function() {
  'use strict';

  const AI_TYPE = 'deepseek';
  const SELECTORS = {
    input: [
      'textarea[placeholder*="给 DeepSeek"]',
      'textarea[placeholder*="DeepSeek"]',
      'textarea[placeholder*="发送"]',
      'main textarea',
      'textarea',
      'main div[contenteditable="true"]'
    ],
    sendButton: [
      '.ds-basic-button--primary',
      '[role="button"].ds-basic-button--primary',
      '[role="button"].ds-icon-button--l[aria-disabled]',
      '[role="button"].ds-icon-button[aria-disabled]',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]'
    ],
    sendButtonIcon: [
      'form button svg',
      'form div[role="button"] svg'
    ],
    responseRoot: [
      '.ds-message'
    ],
    responseContent: [
      '.ds-message .ds-markdown',
      '.ds-message .ds-markdown-paragraph',
      '.ds-markdown',
      '.markdown-body',
      '.markdown'
    ],
    streamingState: [
      'button[aria-label*="停止"]',
      'button[aria-label*="Stop"]',
      '[class*="typing"]',
      '[class*="streaming"]',
      '[aria-busy="true"]'
    ],
    uploadButton: [
      'button[aria-label*="上传"]',
      'button[aria-label*="Upload"]',
      'button[aria-label*="附件"]'
    ],
    fileInput: [
      'input[type="file"]',
      'form input[type="file"]',
      'main input[type="file"]'
    ],
    dropZone: [
      'textarea[placeholder*="DeepSeek"]',
      'main textarea',
      'div[contenteditable="true"]'
    ]
  };

  function isContextValid() {
    return chrome.runtime && chrome.runtime.id;
  }

  function safeSendMessage(message, callback) {
    if (!isContextValid()) {
      console.log('[AI Panel] Extension context invalidated, skipping message');
      return;
    }
    try {
      chrome.runtime.sendMessage(message, callback);
    } catch (e) {
      console.log('[AI Panel] Failed to send message:', e.message);
    }
  }

  safeSendMessage({ type: 'CONTENT_SCRIPT_READY', aiType: AI_TYPE });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'INJECT_MESSAGE') {
      injectMessage(message.message)
        .then(() => sendResponse({ success: true }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (message.type === 'INJECT_FILES') {
      injectFiles(message.files)
        .then(() => sendResponse({ success: true }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (message.type === 'GET_LATEST_RESPONSE') {
      const response = getLatestResponse();
      sendResponse({ content: response });
      return true;
    }
  });

  setupResponseObserver();

  async function injectMessage(text) {
    const inputEl = findFirstVisible(SELECTORS.input);

    if (!inputEl) {
      throw new Error('Could not find input field');
    }

    inputEl.focus();

    if (inputEl.tagName === 'TEXTAREA') {
      setTextareaValue(inputEl, text);
    } else {
      inputEl.textContent = text;
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    await sleep(120);

    const userMessageCountBefore = getUserMessages().length;
    const submitted = await submitMessage(inputEl, text, userMessageCountBefore);
    if (!submitted) {
      throw new Error('Could not submit message');
    }

    console.log('[AI Panel] DeepSeek message sent, starting response capture...');
    waitForStreamingComplete();
    return true;
  }

  function findSendButton() {
    const inputEl = findFirstVisible(SELECTORS.input);
    const inputRect = inputEl?.getBoundingClientRect?.();
    const scoredCandidates = [];

    for (const selector of SELECTORS.sendButton) {
      const candidates = document.querySelectorAll(selector);
      for (const candidate of candidates) {
        const button = candidate.closest('button, [role="button"]') || candidate;
        if (!isVisible(button) || !isNearComposer(button, inputRect)) continue;
        if (isElementEnabled(button)) {
          scoredCandidates.push(scoreSendButton(button, inputRect));
        }
      }
    }

    const best = pickBestButton(scoredCandidates);
    if (best) return best;

    for (const selector of SELECTORS.sendButtonIcon) {
      const icon = document.querySelector(selector);
      if (!icon) continue;
      const button = icon.closest('button, [role="button"]');
      if (button && isVisible(button) && isElementEnabled(button) && isNearComposer(button, inputRect)) {
        return button;
      }
    }

    const buttons = document.querySelectorAll('button, [role="button"]');
    let rightMost = null;
    for (const btn of buttons) {
      if (!isVisible(btn) || !isElementEnabled(btn) || !isNearComposer(btn, inputRect)) continue;
      if (!rightMost || btn.getBoundingClientRect().x > rightMost.getBoundingClientRect().x) {
        rightMost = btn;
      }
    }
    if (rightMost) {
      return rightMost;
    }

    return null;
  }

  async function waitForButtonEnabled(button, maxWait = 2000) {
    const start = Date.now();
    while (!isElementEnabled(button) && Date.now() - start < maxWait) {
      await sleep(50);
    }
  }

  async function waitForSendButton(maxWait = 2200) {
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      const send = findSendButton();
      if (send) return send;
      await sleep(80);
    }
    return null;
  }

  async function submitMessage(inputEl, originalText, userMessageCountBefore) {
    // Strategy 1: scored send button selection.
    let sendButton = await waitForSendButton();
    if (sendButton) {
      await waitForButtonEnabled(sendButton);
      sendButton.click();
      if (await waitForSubmitEffect(inputEl, originalText, userMessageCountBefore)) {
        return true;
      }
    }

    // Strategy 2: explicit "发送" button near composer.
    const explicitSend = findExplicitSendButton(inputEl);
    if (explicitSend) {
      explicitSend.click();
      if (await waitForSubmitEffect(inputEl, originalText, userMessageCountBefore)) {
        return true;
      }
    }

    // Strategy 3: keyboard submit fallbacks.
    inputEl.focus();
    inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    inputEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    if (await waitForSubmitEffect(inputEl, originalText, userMessageCountBefore)) {
      return true;
    }

    inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true }));
    inputEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true }));
    return await waitForSubmitEffect(inputEl, originalText, userMessageCountBefore);
  }

  function findExplicitSendButton(inputEl) {
    const inputRect = inputEl?.getBoundingClientRect?.();
    const candidates = Array.from(document.querySelectorAll('button, [role="button"]'));
    for (const btn of candidates) {
      if (!isVisible(btn) || !isElementEnabled(btn) || !isNearComposer(btn, inputRect)) continue;
      const text = (btn.textContent || '').trim();
      if (text === '发送' || text.toLowerCase() === 'send') {
        return btn;
      }
    }
    return null;
  }

  async function waitForSubmitEffect(inputEl, originalText, userMessageCountBefore, maxWait = 1200) {
    const start = Date.now();
    const preview = (originalText || '').trim().slice(0, 24);
    while (Date.now() - start < maxWait) {
      await sleep(80);

      // Most reliable signal: composer becomes empty after submit.
      if (inputEl?.tagName === 'TEXTAREA') {
        const value = (inputEl.value || '').trim();
        if (!value) return true;
      }

      // Fallback signal: a new user message appears in timeline.
      const userMessages = getUserMessages();
      if (userMessages.length > userMessageCountBefore) {
        const last = userMessages[userMessages.length - 1] || '';
        if (!preview || last.includes(preview)) {
          return true;
        }
      }
    }
    return false;
  }

  function setupResponseObserver() {
    const observer = new MutationObserver((mutations) => {
      if (!isContextValid()) {
        observer.disconnect();
        return;
      }
      for (const mutation of mutations) {
        if (mutation.type !== 'childList') continue;
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            checkForResponse(node);
          }
        }
      }
    });

    const startObserving = () => {
      if (!isContextValid()) return;
      const mainContent = document.querySelector('main') || document.body;
      observer.observe(mainContent, {
        childList: true,
        subtree: true
      });
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserving);
    } else {
      startObserving();
    }
  }

  let lastCapturedContent = '';
  let isCapturing = false;

  function checkForResponse(node) {
    if (isCapturing) return;

    for (const selector of SELECTORS.responseRoot) {
      if (node.matches?.(selector) || node.querySelector?.(selector)) {
        console.log('[AI Panel] DeepSeek detected new response...');
        waitForStreamingComplete();
        break;
      }
    }
  }

  async function waitForStreamingComplete() {
    if (isCapturing) {
      console.log('[AI Panel] DeepSeek already capturing, skipping...');
      return;
    }
    isCapturing = true;

    let previousContent = '';
    let stableCount = 0;
    const maxWait = 600000;
    const checkInterval = 500;
    const stableThreshold = 4;
    const startTime = Date.now();

    try {
      while (Date.now() - startTime < maxWait) {
        if (!isContextValid()) {
          console.log('[AI Panel] Context invalidated, stopping capture');
          return;
        }

        await sleep(checkInterval);

        const isStreaming = hasAnyMatch(SELECTORS.streamingState);

        const currentContent = getLatestResponse() || '';

        if (!isStreaming && currentContent === previousContent && currentContent.length > 0) {
          stableCount++;
          if (stableCount >= stableThreshold) {
            if (currentContent !== lastCapturedContent) {
              lastCapturedContent = currentContent;
              safeSendMessage({
                type: 'RESPONSE_CAPTURED',
                aiType: AI_TYPE,
                content: currentContent
              });
              console.log('[AI Panel] DeepSeek response captured, length:', currentContent.length);
            }
            return;
          }
        } else {
          stableCount = 0;
        }

        previousContent = currentContent;
      }
    } finally {
      isCapturing = false;
    }
  }

  function getLatestResponse() {
    // DeepSeek chat page currently uses .ds-message for both user and assistant.
    // Assistant messages contain .ds-markdown while user messages are plain text.
    const markdownInMessages = document.querySelectorAll('.ds-message .ds-markdown');
    if (markdownInMessages.length > 0) {
      const lastMarkdown = markdownInMessages[markdownInMessages.length - 1];
      const content = lastMarkdown.innerText?.trim();
      if (content) return content;
    }

    for (const rootSelector of SELECTORS.responseRoot) {
      const roots = Array.from(document.querySelectorAll(rootSelector))
        .filter(root => root.querySelector('.ds-markdown'));
      if (!roots.length) continue;
      const lastRoot = roots[roots.length - 1];
      const rootText = extractContentFromRoot(lastRoot);
      if (rootText) {
        return rootText;
      }
    }

    for (const selector of SELECTORS.responseContent) {
      const nodes = document.querySelectorAll(selector);
      if (!nodes.length) continue;
      const content = nodes[nodes.length - 1].innerText?.trim();
      if (content) {
        return content;
      }
    }

    return null;
  }

  async function injectFiles(filesData) {
    console.log('[AI Panel] DeepSeek injecting files:', filesData.length);

    const files = filesData.map(fileData => {
      const byteCharacters = atob(fileData.base64);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const blob = new Blob([byteArray], { type: fileData.type });
      return new File([blob], fileData.name, { type: fileData.type });
    });

    let fileInput = findFirstVisible(SELECTORS.fileInput);
    if (!fileInput) {
      const uploadButton = findFirstVisible(SELECTORS.uploadButton);
      if (uploadButton && isVisible(uploadButton)) {
        uploadButton.click();
        await sleep(300);
        fileInput = findFirstVisible(SELECTORS.fileInput);
      }
    }

    if (fileInput) {
      const dataTransfer = new DataTransfer();
      files.forEach(file => dataTransfer.items.add(file));
      fileInput.files = dataTransfer.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      console.log('[AI Panel] DeepSeek files injected via input');
      await sleep(600);
      return true;
    }

    const dropZone = findFirstVisible(SELECTORS.dropZone);

    if (dropZone) {
      const dataTransfer = new DataTransfer();
      files.forEach(file => dataTransfer.items.add(file));

      const events = ['dragenter', 'dragover', 'drop'];
      for (const eventType of events) {
        const event = new DragEvent(eventType, {
          bubbles: true,
          cancelable: true,
          dataTransfer
        });
        dropZone.dispatchEvent(event);
        await sleep(50);
      }

      console.log('[AI Panel] DeepSeek files injected via drop');
      await sleep(600);
      return true;
    }

    throw new Error('Could not find file input or drop zone');
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.opacity !== '0';
  }

  function isElementEnabled(el) {
    if (!el) return false;
    if (el.matches('button') && el.disabled) return false;
    const ariaDisabled = el.getAttribute('aria-disabled');
    if (ariaDisabled === 'true') return false;
    return true;
  }

  function isNearComposer(el, inputRect) {
    if (!inputRect) return true;
    const r = el.getBoundingClientRect();
    const nearY = Math.abs(r.y - inputRect.y) < 160;
    const withinXRange = r.x > inputRect.x - 180 && r.x < inputRect.x + inputRect.width + 220;
    return nearY && withinXRange;
  }

  function isLikelyPrimarySend(el, inputRect) {
    const text = (el.textContent || '').trim();
    if (text === '发送' || text.toLowerCase() === 'send') return true;
    const classes = (el.className || '').toString();
    if (classes.includes('ds-basic-button--primary')) return true;
    if (classes.includes('ds-icon-button--l') && inputRect) {
      const r = el.getBoundingClientRect();
      return r.x > inputRect.x + inputRect.width - 120;
    }
    return false;
  }

  function scoreSendButton(el, inputRect) {
    const classes = (el.className || '').toString();
    const text = (el.textContent || '').trim().toLowerCase();
    const rect = el.getBoundingClientRect();
    let score = rect.x / 10; // Prefer right-most button in composer.

    if (text === '发送' || text === 'send') score += 200;
    if (classes.includes('ds-basic-button--primary')) score += 180;
    if (classes.includes('ds-icon-button--l')) score += 80;
    if (classes.includes('ds-icon-button--m')) score -= 120;
    if (isLikelyPrimarySend(el, inputRect)) score += 60;
    if (classes.includes('ds-icon-button--disabled')) score -= 500;
    if (el.getAttribute('aria-disabled') === 'true') score -= 300;

    return { el, score };
  }

  function pickBestButton(scored) {
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score);
    return scored[0].el;
  }

  function hasAnyMatch(selectors) {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el && isVisible(el)) return true;
    }
    return false;
  }

  function findFirstVisible(selectors) {
    for (const selector of selectors) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function extractContentFromRoot(root) {
    if (!root) return null;
    for (const selector of ['.ds-markdown', '.markdown', '[class*="markdown"]', '[class*="content"]']) {
      const blocks = root.querySelectorAll(selector);
      if (!blocks.length) continue;
      const text = blocks[blocks.length - 1].innerText?.trim();
      if (text) return text;
    }
    const fallbackText = root.innerText?.trim();
    return fallbackText || null;
  }

  function getUserMessages() {
    return Array.from(document.querySelectorAll('.ds-message'))
      .filter(el => !el.querySelector('.ds-markdown'))
      .map(el => (el.innerText || '').trim())
      .filter(Boolean);
  }

  function setTextareaValue(textarea, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(textarea, value);
    } else {
      textarea.value = value;
    }
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
  }

  console.log('[AI Panel] DeepSeek content script loaded');
})();
