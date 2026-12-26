(function () {
  'use strict';

  const Market = window.Market;
  const STORAGE_KEY = 'nyatbot.market.submission';
  const TERMINAL_STATUSES = new Set(['approved', 'rejected', 'review_failed']);

  const state = {
    file: null,
    fileVersion: 0,
    submitting: false,
    submissionId: '',
    submission: null,
    pollGeneration: 0,
    pollTimer: null,
    polling: false,
  };

  const dom = {};

  function init() {
    cacheDom();
    bindEvents();
    restoreSubmission();
  }

  function cacheDom() {
    dom.form = document.getElementById('submission-form');
    dom.fileInput = document.getElementById('plugin-file');
    dom.chooseFile = document.getElementById('choose-file');
    dom.dropzone = document.getElementById('dropzone');
    dom.selectedFile = document.getElementById('selected-file');
    dom.fileName = document.getElementById('selected-file-name');
    dom.fileMeta = document.getElementById('selected-file-meta');
    dom.removeFile = document.getElementById('remove-file');
    dom.submitter = document.getElementById('submitter');
    dom.submitButton = document.getElementById('submit-submission');
    dom.formError = document.getElementById('submission-form-error');
    dom.formErrorText = document.getElementById('submission-form-error-text');

    dom.statusPanel = document.getElementById('submission-status');
    dom.statusBadge = document.getElementById('submission-status-badge');
    dom.statusTitle = document.getElementById('submission-status-title');
    dom.statusText = document.getElementById('submission-status-text');
    dom.statusId = document.getElementById('submission-id');
    dom.statusPlugin = document.getElementById('submission-plugin');
    dom.statusUpdated = document.getElementById('submission-status-updated');
    dom.aiDecision = document.getElementById('submission-ai-decision');
    dom.aiSummary = document.getElementById('submission-ai-summary');
    dom.aiSummaryText = document.getElementById('submission-ai-summary-text');
    dom.ownerNote = document.getElementById('submission-owner-note');
    dom.ownerNoteText = document.getElementById('submission-owner-note-text');
    dom.steps = {
      received: document.querySelector('[data-step="received"]'),
      review: document.querySelector('[data-step="review"]'),
      owner: document.querySelector('[data-step="owner"]'),
    };
    dom.pollWarning = document.getElementById('submission-poll-warning');
    dom.pollWarningText = document.getElementById('submission-poll-warning-text');
    dom.pollRetry = document.getElementById('submission-poll-retry');
    dom.anotherButton = document.getElementById('submit-another');
  }

  function bindEvents() {
    dom.chooseFile.addEventListener('click', function () { dom.fileInput.click(); });
    dom.fileInput.addEventListener('change', function () {
      const file = dom.fileInput.files && dom.fileInput.files[0];
      if (file) acceptFile(file);
    });
    dom.removeFile.addEventListener('click', clearFile);
    dom.form.addEventListener('submit', submit);
    dom.pollRetry.addEventListener('click', retryPoll);
    dom.anotherButton.addEventListener('click', resetSubmission);

    ['dragenter', 'dragover'].forEach(function (name) {
      dom.dropzone.addEventListener(name, function (event) {
        event.preventDefault();
        dom.dropzone.classList.add('is-dragging');
      });
    });
    dom.dropzone.addEventListener('dragleave', function (event) {
      if (!dom.dropzone.contains(event.relatedTarget)) dom.dropzone.classList.remove('is-dragging');
    });
    dom.dropzone.addEventListener('drop', function (event) {
      event.preventDefault();
      dom.dropzone.classList.remove('is-dragging');
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) acceptFile(file);
    });
    window.addEventListener('dragover', function (event) {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault();
    });
    window.addEventListener('drop', function (event) {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault();
    });
    window.addEventListener('pagehide', stopPolling);
    window.addEventListener('pageshow', function () {
      if (!state.submissionId || state.pollTimer || state.polling) return;
      if (state.submission && TERMINAL_STATUSES.has(state.submission.status)) return;
      poll(state.pollGeneration);
    });
  }

  async function acceptFile(file) {
    const version = ++state.fileVersion;
    state.file = null;
    dom.selectedFile.hidden = true;
    dom.dropzone.classList.remove('has-file');
    dom.submitButton.disabled = true;
    setFormError('');
    if (!/\.json$/i.test(file.name)) {
      setFormError('请选择Mod JSON 文件，不接受其他文件类型。');
      return;
    }
    if (file.size === 0) {
      setFormError('该文件为空，请选择有内容的Mod JSON 文件。');
      return;
    }

    dom.chooseFile.textContent = '正在检查文件…';
    dom.chooseFile.disabled = true;
    try {
      const text = await file.text();
      if (version !== state.fileVersion) return;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        setFormError('该文件不是有效的 JSON，请修正语法后重试。');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setFormError('Mod文件必须包含一个 JSON 对象。');
        return;
      }
      state.file = file;
      dom.fileName.textContent = file.name;
      dom.fileMeta.textContent = Market.formatBytes(file.size) + ' · JSON';
      dom.selectedFile.hidden = false;
      dom.dropzone.classList.add('has-file');
      dom.submitButton.disabled = false;
    } catch (error) {
      if (version !== state.fileVersion) return;
      setFormError('无法读取该文件，请重新选择。');
    } finally {
      if (version === state.fileVersion) {
        dom.chooseFile.textContent = state.file ? '选择其他文件' : '选择 JSON 文件';
        dom.chooseFile.disabled = false;
      }
    }
  }

  function clearFile() {
    state.fileVersion += 1;
    state.file = null;
    dom.fileInput.value = '';
    dom.selectedFile.hidden = true;
    dom.dropzone.classList.remove('has-file');
    dom.submitButton.disabled = true;
    dom.chooseFile.textContent = '选择 JSON 文件';
    dom.chooseFile.disabled = false;
    setFormError('');
  }

  function setFormError(message) {
    dom.formErrorText.textContent = message || '';
    dom.formError.hidden = !message;
  }

  async function submit(event) {
    event.preventDefault();
    if (state.submitting) return;
    if (!state.file) {
      setFormError('提交前请选择Mod JSON 文件。');
      return;
    }

    state.submitting = true;
    setFormError('');
    Market.setBusy(dom.submitButton, true, '正在提交…');
    dom.chooseFile.disabled = true;
    dom.removeFile.disabled = true;

    const formData = new FormData();
    formData.append('file', state.file);
    const submitter = dom.submitter.value.trim();
    if (submitter) formData.append('submitter', submitter);

    try {
      const data = await Market.postForm('/admin/import', formData);
      if (!data || typeof data.submissionId !== 'string' || !data.submissionId) {
        throw new Market.MarketError('服务器未返回提交 ID。', 0, 'invalid_response');
      }
      clearFile();
      dom.submitter.value = '';
      startPolling(data.submissionId);
      Market.showToast('已收到提交，审核已开始。', 'positive');
    } catch (error) {
      if (error && error.status === 401) { window.location.href = '/market/admin/'; return; }
      const receipt = error && error.payload;
      if (error && error.status === 503 && receipt && typeof receipt.submissionId === 'string' && receipt.submissionId) {
        clearFile();
        dom.submitter.value = '';
        startPolling(receipt.submissionId);
        setFormError(Market.errorMessage(error));
        Market.showToast('提交已保存，审核稍后会自动重试。', 'neutral');
        return;
      }
      setFormError(Market.errorMessage(error));
    } finally {
      state.submitting = false;
      Market.setBusy(dom.submitButton, false);
      dom.chooseFile.disabled = false;
      dom.removeFile.disabled = false;
      dom.submitButton.disabled = !state.file;
    }
  }

  function restoreSubmission() {
    let id = '';
    try { id = window.sessionStorage.getItem(STORAGE_KEY) || ''; } catch (error) { id = ''; }
    if (id) startPolling(id);
  }

  function startPolling(id) {
    stopPolling();
    state.submissionId = id;
    state.submission = null;
    try { window.sessionStorage.setItem(STORAGE_KEY, id); } catch (error) { /* Storage is optional. */ }
    dom.statusPanel.hidden = false;
    dom.statusPanel.dataset.state = 'reviewing';
    dom.statusBadge.className = 'badge';
    dom.statusBadge.textContent = '正在检查状态';
    dom.statusTitle.textContent = '已收到提交';
    dom.statusText.textContent = '正在获取最新审核状态…';
    dom.statusId.textContent = id;
    dom.statusPlugin.textContent = '';
    dom.statusUpdated.textContent = '正在检查状态…';
    dom.aiDecision.hidden = true;
    dom.aiSummary.hidden = true;
    dom.ownerNote.hidden = true;
    dom.pollWarning.hidden = true;
    dom.pollRetry.hidden = true;
    dom.anotherButton.hidden = true;
    setTimeline('reviewing', '');
    poll(state.pollGeneration);
  }

  async function poll(generation) {
    if (generation !== state.pollGeneration || !state.submissionId || state.polling) return;
    state.polling = true;
    dom.pollWarning.hidden = true;
    dom.statusUpdated.textContent = '正在检查状态…';

    try {
      const data = await Market.get('/submissions/' + encodeURIComponent(state.submissionId));
      if (generation !== state.pollGeneration) return;
      if (!data || !data.submission) {
        throw new Market.MarketError('服务器返回了不完整的提交状态。', 0, 'invalid_response');
      }
      state.submission = data.submission;
      renderSubmission(state.submission);
    } catch (error) {
      if (generation !== state.pollGeneration || Market.isAbortError(error)) return;
      if (error.status === 401) { window.location.href = '/market/admin/'; return; }
      dom.pollWarningText.textContent = Market.errorMessage(error) + ' 正在自动重试…';
      dom.pollWarning.hidden = false;
      dom.pollRetry.hidden = false;
      dom.statusUpdated.textContent = '状态更新已中断';
      if (error.status === 404) {
        state.polling = false;
        dom.pollWarningText.textContent = '找不到此提交，请检查 ID 或重新提交文件。';
        dom.anotherButton.hidden = false;
        return;
      }
    } finally {
      if (generation === state.pollGeneration) state.polling = false;
    }

    if (generation !== state.pollGeneration || !state.submissionId) return;
    if (state.submission && TERMINAL_STATUSES.has(state.submission.status)) return;
    state.pollTimer = setTimeout(function () { poll(generation); }, 2600);
  }

  function retryPoll() {
    if (!state.submissionId) return;
    clearTimeout(state.pollTimer);
    poll(state.pollGeneration);
  }

  function renderSubmission(submission) {
    const status = submission.status || 'reviewing';
    const meta = Market.statusMeta(status);
    dom.statusPanel.dataset.state = status;
    dom.statusBadge.className = 'badge badge--' + meta.tone;
    dom.statusBadge.textContent = meta.label;
    dom.statusTitle.textContent = statusTitle(status);
    dom.statusText.textContent = statusExplanation(status);
    dom.statusId.textContent = submission.id || state.submissionId;
    dom.statusPlugin.textContent = submission.pluginId
      ? submission.pluginId + (submission.version ? ' · v' + submission.version : '')
      : '';
    dom.statusUpdated.textContent = '状态刚刚更新';

    const hasDecision = typeof submission.aiDecision === 'string' && submission.aiDecision;
    dom.aiDecision.hidden = !hasDecision;
    dom.aiDecision.textContent = hasDecision ? 'AI 决定：' + Market.decisionLabel(submission.aiDecision) : '';

    const hasSummary = typeof submission.aiSummary === 'string' && submission.aiSummary.trim();
    dom.aiSummary.hidden = !hasSummary;
    dom.aiSummaryText.textContent = hasSummary ? submission.aiSummary : '';

    const hasOwnerNote = typeof submission.ownerNote === 'string' && submission.ownerNote.trim();
    dom.ownerNote.hidden = !hasOwnerNote;
    dom.ownerNoteText.textContent = hasOwnerNote ? submission.ownerNote : '';

    setTimeline(status, submission.aiDecision);
    const terminal = TERMINAL_STATUSES.has(status);
    dom.anotherButton.hidden = !terminal;
    if (terminal) {
      clearTimeout(state.pollTimer);
      dom.pollWarning.hidden = true;
      dom.pollRetry.hidden = true;
    }
  }

  function statusTitle(status) {
    const titles = {
      reviewing: '自动审核进行中',
      pending_owner: '自动检查已通过',
      approved: 'Mod已批准',
      rejected: '提交已拒绝',
      review_failed: '审核未能完成',
    };
    return titles[status] || '提交状态已更新';
  }

  function statusExplanation(status) {
    const explanations = {
      reviewing: '文件正在进行确定性校验和 AI 审核。你可以保持此页面打开，状态会自动更新。',
      pending_owner: '自动检查已完成，现在由市场所有者做出最终批准决定。',
      approved: '所有者批准已完成，此Mod已可进入公开目录。',
      rejected: '此提交未获批准。如有审核反馈，将显示在下方。',
      review_failed: '自动审核未能完成，因此Mod未发布。你可以提交修正后的文件。',
    };
    return explanations[status] || '提交状态已更改。';
  }

  function setTimeline(status, aiDecision) {
    const classes = {
      received: 'review-step is-done',
      review: 'review-step',
      owner: 'review-step',
    };

    if (status === 'reviewing') {
      classes.review = 'review-step is-active';
      classes.owner = 'review-step is-blocked';
    } else if (status === 'pending_owner') {
      classes.review = 'review-step is-done';
      classes.owner = 'review-step is-active';
    } else if (status === 'approved') {
      classes.review = 'review-step is-done';
      classes.owner = 'review-step is-done';
    } else if (status === 'review_failed') {
      classes.review = 'review-step is-failed';
      classes.owner = 'review-step is-blocked';
    } else if (status === 'rejected') {
      if (aiDecision === 'reject') {
        classes.review = 'review-step is-failed';
        classes.owner = 'review-step is-blocked';
      } else {
        classes.review = 'review-step is-done';
        classes.owner = 'review-step is-failed';
      }
    }

    Object.keys(dom.steps).forEach(function (key) {
      if (dom.steps[key]) dom.steps[key].className = classes[key];
    });
  }

  function resetSubmission() {
    stopPolling();
    state.submissionId = '';
    state.submission = null;
    try { window.sessionStorage.removeItem(STORAGE_KEY); } catch (error) { /* Storage is optional. */ }
    dom.statusPanel.hidden = true;
    clearFile();
    dom.chooseFile.focus();
  }

  function stopPolling() {
    state.pollGeneration += 1;
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
    state.polling = false;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
