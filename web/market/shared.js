(function () {
  'use strict';

  const API_BASE = '/market/api';

  class MarketError extends Error {
    constructor(message, status, code, payload) {
      super(message);
      this.name = 'MarketError';
      this.status = status;
      this.code = code;
      this.payload = payload || null;
    }
  }

  async function request(path, options) {
    const settings = options || {};
    const controller = new AbortController();
    const externalSignal = settings.signal;
    let timedOut = false;
    let abortListener = null;

    const timeout = setTimeout(function () {
      timedOut = true;
      controller.abort();
    }, settings.timeoutMs || 20000);

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        abortListener = function () { controller.abort(); };
        externalSignal.addEventListener('abort', abortListener, { once: true });
      }
    }

    const headers = new Headers(settings.headers || {});
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');

    let body = settings.body;
    if (settings.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(settings.json);
    }

    let response;
    try {
      response = await fetch(API_BASE + path, {
        method: settings.method || 'GET',
        headers: headers,
        body: body,
        credentials: 'same-origin',
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new MarketError('请求超时，请重试。', 0, 'timeout');
      }
      if (externalSignal && externalSignal.aborted) throw error;
      throw new MarketError('无法连接市场，请检查网络后重试。', 0, 'network');
    } finally {
      clearTimeout(timeout);
      if (externalSignal && abortListener) externalSignal.removeEventListener('abort', abortListener);
    }

    let payload = null;
    try {
      const text = await response.text();
      if (text) payload = JSON.parse(text);
    } catch (error) {
      if (!response.ok) {
        const fallback = response.status === 401
          ? '你的管理员会话无效，请重新登录。'
          : response.status === 403
            ? '你没有执行此操作的权限。'
            : response.status === 429
              ? '请求过于频繁，请稍后重试。'
              : '市场请求失败，请重试。';
        throw new MarketError(fallback, response.status, 'invalid_response');
      }
      throw new MarketError('服务器返回了无法读取的响应。', response.status, 'invalid_response');
    }

    if (!response.ok || (payload && payload.ok === false)) {
      const serverMessage = payload && (payload.error || payload.message);
      const fallback = response.status === 401
        ? '你的管理员会话无效，请重新登录。'
        : response.status === 403
          ? '你没有执行此操作的权限。'
          : response.status === 429
            ? '请求过于频繁，请稍后重试。'
            : '市场请求失败，请重试。';
      const code = asText(payload && (payload.code || payload.error));
      throw new MarketError(asText(serverMessage) || fallback, response.status, code, payload);
    }

    return payload;
  }

  function get(path, options) {
    return request(path, Object.assign({}, options, { method: 'GET' }));
  }

  function postJSON(path, json, options) {
    return request(path, Object.assign({}, options, { method: 'POST', json: json }));
  }

  function postForm(path, formData, options) {
    return request(path, Object.assign({}, options, { method: 'POST', body: formData }));
  }

  function errorMessage(error) {
    const code = error && error.code;
    const messages = {
      plugin_marketplace_review_unavailable: '导入已保存，但自动审核暂时无法开始。系统会稍后重试，请保留此页面查看状态。',
      plugin_marketplace_rate_limited: '提交过于频繁，请稍后再试。',
      plugin_marketplace_rate_limit_unavailable: '提交服务暂时不可用，请稍后重试。',
      invalid_plugin_encoding: 'Mod文件不是有效的 UTF-8 文本，请重新保存为 UTF-8 后上传。',
      invalid_plugin_json: 'Mod文件不是有效的 JSON，请修正语法后重试。',
      invalid_plugin_package: 'Mod包格式或安全校验未通过，请根据提示修正后重试。',
      plugin_package_too_large: 'Mod包超过 2 MiB，请缩小后重试。',
      unauthorized: '你的管理员会话无效，请重新登录。',
      csrf_blocked: '请求来源校验失败，请从市场页面重新操作。',
    };
    return messages[code] || (error && error.message) || '市场请求失败，请重试。';
  }

  function asText(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try { return JSON.stringify(value); } catch (error) { return ''; }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = asText(text);
    return node;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return '大小未知';
    if (value < 1024) return value + ' B';
    const units = ['KB', 'MB', 'GB'];
    let amount = value / 1024;
    let unitIndex = 0;
    while (amount >= 1024 && unitIndex < units.length - 1) {
      amount /= 1024;
      unitIndex += 1;
    }
    return (amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)) + ' ' + units[unitIndex];
  }

  function formatDate(value) {
    if (value === null || value === undefined || value === '') return '不可用';
    let numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) return '不可用';
      return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric', month: 'short', day: 'numeric',
      }).format(parsed);
    }
    if (numeric > 0 && numeric < 100000000000) numeric *= 1000;
    const date = new Date(numeric);
    if (Number.isNaN(date.getTime())) return '不可用';
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: 'short', day: 'numeric',
    }).format(date);
  }

  function titleCase(value) {
    const text = asText(value).replace(/[_-]+/g, ' ').trim();
    if (!text) return '';
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function kindLabel(value) {
    if (value === 'mcp') return 'MCP';
    if (value === 'skill') return 'Skill';
    return titleCase(value) || 'Mod';
  }

  function sourceLabel(value) {
    if (value === 'builtin') return '内置';
    if (value === 'community') return '私有导入';
    return titleCase(value) || '未知';
  }

  function statusMeta(value) {
    const statuses = {
      reviewing: { label: '审核中', tone: 'neutral' },
      pending_owner: { label: '等待所有者处理', tone: 'neutral' },
      approved: { label: '已批准', tone: 'positive' },
      rejected: { label: '已拒绝', tone: 'danger' },
      review_failed: { label: '审核失败', tone: 'danger' },
    };
    return statuses[value] || { label: titleCase(value) || '未知', tone: 'neutral' };
  }

  function decisionLabel(value) {
    const decisions = {
      approve: '批准',
      reject: '拒绝',
      needs_changes: '需要修改',
    };
    return decisions[value] || titleCase(value) || '不可用';
  }

  function riskLabel(value) {
    const labels = { low: '低', medium: '中', high: '高' };
    return labels[value] || '未评级';
  }

  function badge(text, tone) {
    const node = el('span', 'badge' + (tone ? ' badge--' + tone : ''));
    node.textContent = asText(text);
    return node;
  }

  function setBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
      button.textContent = busyLabel || '处理中…';
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    } else {
      button.textContent = button.dataset.idleLabel || button.textContent;
      button.disabled = false;
      button.removeAttribute('aria-busy');
      delete button.dataset.idleLabel;
    }
  }

  async function copyText(text) {
    const value = asText(text);
    if (!value) return false;

    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch (error) {
        // Fall through to the selection-based copy path.
      }
    }

    const previousFocus = document.activeElement;
    const textarea = el('textarea', 'copy-fallback');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (error) { copied = false; }
    textarea.remove();
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    return copied;
  }

  function toastRegion() {
    let region = document.getElementById('toast-region');
    if (!region) {
      region = el('div', 'toast-region');
      region.id = 'toast-region';
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'false');
      document.body.appendChild(region);
    }
    return region;
  }

  function showToast(message, tone) {
    const region = toastRegion();
    while (region.children.length >= 3) region.firstElementChild.remove();
    const node = el('div', 'toast' + (tone ? ' toast--' + tone : ''), message);
    region.appendChild(node);
    requestAnimationFrame(function () { node.classList.add('is-visible'); });
    setTimeout(function () {
      node.classList.remove('is-visible');
      setTimeout(function () { node.remove(); }, 180);
    }, 4200);
  }

  function openDialog(dialog) {
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
  }

  function closeDialog(dialog) {
    if (dialog && dialog.open && typeof dialog.close === 'function') dialog.close();
  }

  function wireDialogs() {
    document.addEventListener('click', function (event) {
      const closer = event.target.closest('[data-close-dialog]');
      if (closer) {
        const dialog = closer.closest('dialog');
        if (dialog) closeDialog(dialog);
        return;
      }
      const dialog = event.target.closest('dialog');
      if (!dialog || event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const outside = event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom;
      if (outside) closeDialog(dialog);
    });
  }

  function safeTelegramUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:') return null;
      if (url.hostname !== 't.me' && url.hostname !== 'telegram.me') return null;
      return url.href;
    } catch (error) {
      return null;
    }
  }

  function isAbortError(error) {
    return error && error.name === 'AbortError';
  }

  window.Market = {
    API_BASE: API_BASE,
    MarketError: MarketError,
    errorMessage: errorMessage,
    get: get,
    postJSON: postJSON,
    postForm: postForm,
    el: el,
    clear: clear,
    asText: asText,
    formatBytes: formatBytes,
    formatDate: formatDate,
    titleCase: titleCase,
    kindLabel: kindLabel,
    sourceLabel: sourceLabel,
    statusMeta: statusMeta,
    decisionLabel: decisionLabel,
    riskLabel: riskLabel,
    badge: badge,
    setBusy: setBusy,
    copyText: copyText,
    showToast: showToast,
    openDialog: openDialog,
    closeDialog: closeDialog,
    wireDialogs: wireDialogs,
    safeTelegramUrl: safeTelegramUrl,
    isAbortError: isAbortError,
  };
})();
