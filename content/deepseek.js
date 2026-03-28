// AI Panel - DeepSeek Content Script

(function() {
  'use strict';

  const AI_TYPE = 'deepseek';

  // Check if extension context is still valid
  function isContextValid() {
    return chrome.runtime && chrome.runtime.id;
  }

  // Safe message sender that checks context first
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

  // Notify background that content script is ready
  safeSendMessage({ type: 'CONTENT_SCRIPT_READY', aiType: AI_TYPE });

  // Listen for messages from background script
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

  // Setup response observer for cross-reference feature
  setupResponseObserver();

  async function injectMessage(text) {
    // DeepSeek uses a textarea with placeholder "给 DeepSeek 发送消息"
    const inputEl = document.querySelector('textarea[placeholder*="DeepSeek"]');

    if (!inputEl) {
      throw new Error('Could not find input field');
    }

    // Focus the input
    inputEl.focus();

    // Clear existing content and set new text
    inputEl.value = '';
    inputEl.value = text;

    // Dispatch input event to trigger state update
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));

    // Small delay to let UI process
    await sleep(100);

    // Send by pressing Enter
    inputEl.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true
    }));

    // Start capturing response after sending
    console.log('[AI Panel] DeepSeek message sent, starting response capture...');
    waitForStreamingComplete();

    return true;
  }

  function setupResponseObserver() {
    // Watch for new responses in the conversation
    const observer = new MutationObserver((mutations) => {
      if (!isContextValid()) {
        observer.disconnect();
        return;
      }
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          for (const node of mutation.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              checkForResponse(node);
            }
          }
        }
      }
    });

    // Start observing once the main content area is available
    const startObserving = () => {
      if (!isContextValid()) return;
      // DeepSeek messages are in a virtual list structure
      const mainContent = document.querySelector('.ds-virtual-list-items') ||
                          document.querySelector('.ds-scroll-area') ||
                          document.body;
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

    // Look for new message containers
    if (node.classList && node.classList.contains('ds-message')) {
      console.log('[AI Panel] DeepSeek detected new response...');
      waitForStreamingComplete();
    }

    // Also check for streaming indicator changes
    if (isDeepSeekStreaming()) {
      console.log('[AI Panel] DeepSeek is streaming...');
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
    const maxWait = 600000;  // 10 minutes
    const checkInterval = 500;
    const stableThreshold = 4;  // 2 seconds of stable content

    const startTime = Date.now();

    try {
      while (Date.now() - startTime < maxWait) {
        if (!isContextValid()) {
          console.log('[AI Panel] Context invalidated, stopping capture');
          return;
        }

        await sleep(checkInterval);

        const isStreaming = isDeepSeekStreaming();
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

  function isDeepSeekStreaming() {
    // DeepSeek shows streaming state by disabling the send button
    // When aria-disabled="true" on the send button, AI is still responding
    const disabledBtn = document.querySelector('[role="button"][aria-disabled="true"]');
    if (disabledBtn) {
      // Check if this is the send button (has the arrow-up SVG)
      if (disabledBtn.outerHTML.includes('M8.3125') || disabledBtn.outerHTML.includes('bcc55ca1')) {
        return true;
      }
    }

    return false;
  }

  function getLatestResponse() {
    // Get all DeepSeek messages
    const messages = document.querySelectorAll('.ds-message');

    if (messages.length === 0) {
      return null;
    }

    // Find the last AI response (not user message)
    // User messages have different styling, AI responses are the assistant ones
    let lastAIResponse = null;

    for (const msg of messages) {
      // Skip user messages - they typically have different class patterns
      // AI responses are in divs without certain user-specific classes
      if (msg.classList.contains('d29f3d7d')) {
        // This is a user message (with file attachment styling)
        continue;
      }

      // This appears to be an AI response
      lastAIResponse = msg;
    }

    if (!lastAIResponse) {
      // Fallback: just use the last message
      lastAIResponse = messages[messages.length - 1];
    }

    // Get text content, excluding any thinking/reasoning blocks if present
    const clone = lastAIResponse.cloneNode(true);

    // Remove thinking blocks if they exist (DeepSeek shows thinking separately)
    const thinkingBlocks = clone.querySelectorAll('[class*="think"], [class*="reasoning"]');
    thinkingBlocks.forEach(block => block.remove());

    return clone.innerText?.trim() || null;
  }

  // Utility functions
  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' &&
           style.visibility !== 'hidden' &&
           style.opacity !== '0' &&
           el.offsetParent !== null;
  }

  // File injection - minimal implementation since user said not important
  async function injectFiles(filesData) {
    console.log('[AI Panel] DeepSeek file injection not fully supported');

    // Try to find file input
    const fileInput = document.querySelector('input[type="file"]');

    if (fileInput && filesData.length > 0) {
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

      const dataTransfer = new DataTransfer();
      files.forEach(file => dataTransfer.items.add(file));
      fileInput.files = dataTransfer.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      console.log('[AI Panel] DeepSeek files injected via input');
      await sleep(500);
      return true;
    }

    throw new Error('File injection not supported on DeepSeek');
  }

  console.log('[AI Panel] DeepSeek content script loaded');
})();
