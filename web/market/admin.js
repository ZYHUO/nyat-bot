(function () {
  'use strict';

  const Market = window.Market;
  const el = Market.el;

  const state = {
    status: 'all',
    submissions: [],
    nextCursor: null,
    authenticated: false,
    controller: null,
    requestId: 0,
    detailRequestId: 0,
    detailId: '',
    current: null,
    actionBusy: false,
    loading: false,
    loggingOut: false,
  };

  const dom = {};

  function init() {
    cacheDom();
    bindEvents();
    loadQueue();
  }

  function cacheDom() {
    dom.loginView = document.getElementById('admin-login');
    dom.queueView = document.getElementById('admin-queue');
    dom.loginForm = document.getElementById('admin-login-form');
    dom.tokenInput = document.getElementById('admin-token');
    dom.loginButton = document.getElementById('admin-login-button');
    dom.loginError = document.getElementById('admin-login-error');
    dom.loginErrorText = document.getElementById('admin-login-error-text');
    dom.logoutButton = document.getElementById('admin-logout');

    dom.statusFilter = document.getElementById('admin-status-filter');
    dom.refreshButton = document.getElementById('admin-refresh');
    dom.queueCount = document.getElementById('admin-queue-count');
    dom.queueError = document.getElementById('admin-queue-error');
    dom.queueErrorText = document.getElementById('admin-queue-error-text');
    dom.queueRetry = document.getElementById('admin-queue-retry');
    dom.queueLoading = document.getElementById('admin-queue-loading');
    dom.queueList = document.getElementById('admin-queue-list');
    dom.loadMoreWrap = document.getElementById('admin-load-more-wrap');
    dom.loadMoreButton = document.getElementById('admin-load-more');
    dom.queueEmpty = document.getElementById('admin-queue-empty');
    dom.queueEmptyText = document.getElementById('admin-queue-empty-text');

    dom.detailDialog = document.getElementById('admin-detail-dialog');
    dom.detailLoading = document.getElementById('admin-detail-loading');
    dom.detailError = document.getElementById('admin-detail-error');
    dom.detailErrorText = document.getElementById('admin-detail-error-text');
    dom.detailRetry = document.getElementById('admin-detail-retry');
    dom.detailContent = document.getElementById('admin-detail-content');
    dom.detailTitle = document.getElementById('admin-detail-title');
    dom.detailBadges = document.getElementById('admin-detail-badges');
    dom.detailDescription = document.getElementById('admin-detail-description');
    dom.detailFacts = document.getElementById('admin-detail-facts');
    dom.deterministicIssues = document.getElementById('admin-deterministic-issues');
    dom.deterministicEmpty = document.getElementById('admin-deterministic-empty');
    dom.aiReview = document.getElementById('admin-ai-review');
    dom.aiReviewEmpty = document.getElementById('admin-ai-review-empty');
    dom.aiDecision = document.getElementById('admin-ai-decision');
    dom.aiRisk = document.getElementById('admin-ai-risk');
    dom.aiSummary = document.getElementById('admin-ai-summary-text');
    dom.aiReasons = document.getElementById('admin-ai-reasons');
    dom.packageJson = document.getElementById('admin-package-json');
    dom.ownerNote = document.getElementById('admin-existing-owner-note');
    dom.ownerNoteText = document.getElementById('admin-existing-owner-note-text');
    dom.detailActions = document.getElementById('admin-detail-actions');
    dom.noteField = document.getElementById('admin-note-field');
    dom.noteInput = document.getElementById('admin-note');
    dom.ownerActionRow = document.getElementById('admin-owner-actions');
    dom.approveButton = document.getElementById('admin-approve');
    dom.rejectButton = document.getElementById('admin-reject');
    dom.retryAiButton = document.getElementById('admin-retry-ai');
    dom.actionError = document.getElementById('admin-action-error');
    dom.actionErrorText = document.getElementById('admin-action-error-text');
  }

  function bindEvents() {
    dom.loginForm.addEventListener('submit', login);
    dom.logoutButton.addEventListener('click', logout);
    dom.statusFilter.addEventListener('change', function () {
      state.status = dom.statusFilter.value || 'all';
      loadQueue();
    });
    dom.refreshButton.addEventListener('click', function () { loadQueue(false); });
    dom.queueRetry.addEventListener('click', function () { loadQueue(false); });
    dom.loadMoreButton.addEventListener('click', function () { loadQueue(true); });
    dom.queueList.addEventListener('click', function (event) {
      const row = event.target.closest('button[data-submission-id]');
      if (row && dom.queueList.contains(row)) openDetail(row.dataset.submissionId);
    });
    dom.detailRetry.addEventListener('click', function () {
      if (state.detailId) openDetail(state.detailId);
    });
    dom.approveButton.addEventListener('click', function () { runAction('approve'); });
    dom.rejectButton.addEventListener('click', function () { runAction('reject'); });
    dom.retryAiButton.addEventListener('click', retryAI);
    window.addEventListener('pagehide', function () {
      if (state.controller) state.controller.abort();
    });
  }

  async function login(event) {
    event.preventDefault();
    if (state.actionBusy) return;
    const token = dom.tokenInput.value;
    if (!token) {
      showLoginError('请输入管理员令牌。');
      dom.tokenInput.focus();
      return;
    }

    state.actionBusy = true;
    hideLoginError();
    Market.setBusy(dom.loginButton, true, '正在登录…');
    dom.tokenInput.disabled = true;
    try {
      await Market.postJSON('/admin/login', { token: token });
      dom.tokenInput.value = '';
      state.authenticated = true;
      showQueue();
      await loadQueue();
    } catch (error) {
      showLoginError(Market.errorMessage(error));
      dom.tokenInput.focus();
      dom.tokenInput.select();
    } finally {
      state.actionBusy = false;
      Market.setBusy(dom.loginButton, false);
      dom.tokenInput.disabled = false;
    }
  }

  async function logout() {
    state.loggingOut = true;
    state.requestId += 1;
    if (state.controller) state.controller.abort();
    state.controller = null;
    dom.refreshButton.disabled = true;
    dom.statusFilter.disabled = true;
    dom.loadMoreButton.disabled = true;
    Market.setBusy(dom.logoutButton, true, '正在退出登录…');
    try {
      await Market.postJSON('/admin/logout', {});
      state.authenticated = false;
      state.submissions = [];
      state.nextCursor = null;
      Market.clear(dom.queueList);
      showLogin('');
      dom.tokenInput.focus();
      Market.showToast('已退出市场管理。');
    } catch (error) {
      Market.showToast(Market.errorMessage(error), 'danger');
    } finally {
      state.loggingOut = false;
      dom.refreshButton.disabled = false;
      dom.statusFilter.disabled = false;
      dom.loadMoreButton.disabled = false;
      Market.setBusy(dom.logoutButton, false);
    }
  }

  function showLogin(message) {
    state.authenticated = false;
    dom.loginView.hidden = false;
    dom.queueView.hidden = true;
    if (message) showLoginError(message);
    else hideLoginError();
    if (!dom.tokenInput.disabled) dom.tokenInput.focus();
  }

  function showQueue() {
    dom.loginView.hidden = true;
    dom.queueView.hidden = false;
    hideLoginError();
  }

  function showLoginError(message) {
    dom.loginErrorText.textContent = message;
    dom.loginError.hidden = false;
  }

  function hideLoginError() {
    dom.loginError.hidden = true;
    dom.loginErrorText.textContent = '';
  }

  async function loadQueue(append) {
    if (state.loggingOut) return;
    if (state.loading && append) return;
    if (append && state.nextCursor === null) return;
    if (state.controller) state.controller.abort();
    const controller = new AbortController();
    state.controller = controller;
    const requestId = ++state.requestId;
    state.loading = true;
    if (!append) {
      state.submissions = [];
      state.nextCursor = null;
      Market.clear(dom.queueList);
    }
    dom.queueLoading.hidden = append;
    dom.queueError.hidden = true;
    dom.queueList.setAttribute('aria-busy', 'true');
    Market.setBusy(dom.loadMoreButton, true, '加载中…');

    try {
      const params = new URLSearchParams({ status: state.status, limit: '50' });
      if (append && state.nextCursor !== null) params.set('cursor', String(state.nextCursor));
      const data = await Market.get('/admin/submissions?' + params.toString(), {
        signal: controller.signal,
      });
      if (requestId !== state.requestId) return;
      if (!data || !Array.isArray(data.submissions)) {
        throw new Market.MarketError('服务器返回了无效的提交队列。', 0, 'invalid_response');
      }
      state.authenticated = true;
      state.submissions = append ? state.submissions.concat(data.submissions) : data.submissions;
      state.nextCursor = data.nextCursor === null || data.nextCursor === undefined ? null : data.nextCursor;
      showQueue();
      renderQueue(append);
    } catch (error) {
      if (requestId !== state.requestId || Market.isAbortError(error)) return;
      if (error.status === 401) {
        showLogin(state.authenticated ? '你的管理员会话已过期，请重新登录。' : '');
      } else if (!state.authenticated) {
        showLogin(Market.errorMessage(error));
      } else {
        dom.queueErrorText.textContent = Market.errorMessage(error);
        dom.queueError.hidden = false;
      }
    } finally {
      if (requestId === state.requestId) {
        state.loading = false;
        state.controller = null;
        dom.queueLoading.hidden = true;
        dom.queueList.setAttribute('aria-busy', 'false');
        Market.setBusy(dom.loadMoreButton, false);
        renderQueue(false);
      }
    }
  }

  function renderQueue(appendOnly) {
    if (!appendOnly) Market.clear(dom.queueList);
    state.submissions.slice(appendOnly ? -50 : 0).forEach(function (submission) {
      dom.queueList.appendChild(createQueueRow(submission));
    });
    const count = state.submissions.length;
    dom.queueCount.textContent = count + ' 个提交';
    dom.queueEmpty.hidden = count !== 0;
    dom.loadMoreWrap.hidden = state.nextCursor === null;
    dom.queueEmptyText.textContent = state.status === 'all'
      ? '队列中暂无提交。'
      : '没有此状态的提交。';
  }

  function createQueueRow(submission) {
    const row = el('button', 'queue-row');
    row.type = 'button';
    row.dataset.submissionId = submission.id;
    row.setAttribute('aria-label', '审核提交 ' + (submission.name || submission.pluginId || submission.id));

    const identity = el('span', 'queue-identity');
    identity.appendChild(el('span', 'queue-name', submission.name || submission.pluginId || submission.id));
    identity.appendChild(el('span', 'queue-subline', queueSubline(submission)));

    const status = Market.statusMeta(submission.status);
    const statusWrap = el('span', 'queue-cell');
    statusWrap.appendChild(Market.badge(status.label, status.tone));

    const aiWrap = el('span', 'queue-cell queue-ai', submission.aiDecision ? Market.decisionLabel(submission.aiDecision) : '—');
    const created = el('span', 'queue-cell queue-date', Market.formatDate(submission.createdAt));
    const open = el('span', 'queue-open', '审核');
    row.appendChild(identity);
    row.appendChild(statusWrap);
    row.appendChild(aiWrap);
    row.appendChild(created);
    row.appendChild(open);
    return row;
  }

  function queueSubline(submission) {
    const parts = [];
    if (submission.pluginId) parts.push(submission.pluginId);
    if (submission.version) parts.push('v' + submission.version);
    if (!parts.length) parts.push(submission.id);
    return parts.join(' · ');
  }

  function setDetailState(mode) {
    dom.detailLoading.hidden = mode !== 'loading';
    dom.detailError.hidden = mode !== 'error';
    dom.detailContent.hidden = mode !== 'content';
    dom.detailActions.hidden = mode !== 'content';
  }

  async function openDetail(id) {
    state.current = null;
    state.detailId = id;
    const requestId = ++state.detailRequestId;
    dom.detailTitle.textContent = '提交审核';
    Market.clear(dom.detailBadges);
    dom.detailBadges.appendChild(Market.badge('加载中', 'quiet'));
    dom.actionError.hidden = true;
    dom.noteInput.value = '';
    setDetailState('loading');
    Market.openDialog(dom.detailDialog);

    try {
      const data = await Market.get('/admin/submissions/' + encodeURIComponent(id));
      if (requestId !== state.detailRequestId) return;
      if (!data || !data.submission) {
        throw new Market.MarketError('服务器返回了不完整的提交。', 0, 'invalid_response');
      }
      state.current = data.submission;
      fillDetail(data.submission);
      setDetailState('content');
    } catch (error) {
      if (requestId !== state.detailRequestId || Market.isAbortError(error)) return;
      if (error.status === 401) {
        Market.closeDialog(dom.detailDialog);
        showLogin('你的管理员会话已过期，请重新登录。');
        return;
      }
      dom.detailErrorText.textContent = Market.errorMessage(error);
      setDetailState('error');
    }
  }

  function fillDetail(submission) {
    dom.detailTitle.textContent = submission.name || submission.pluginId || '提交审核';
    Market.clear(dom.detailBadges);
    const status = Market.statusMeta(submission.status);
    dom.detailBadges.appendChild(Market.badge(status.label, status.tone));
    if (submission.aiDecision) dom.detailBadges.appendChild(Market.badge('AI: ' + Market.decisionLabel(submission.aiDecision), 'quiet'));
    dom.detailDescription.textContent = submission.description || '未提供描述。';

    Market.clear(dom.detailFacts);
    addFact('提交 ID', submission.id);
    addFact('Mod ID', submission.pluginId);
    addFact('版本', submission.version || '—');
    addFact('提交时间', Market.formatDate(submission.createdAt));
    addFact('提交者', submission.submitter || '匿名');
    addFact('来源', Market.sourceLabel(submission.source));

    const issues = Array.isArray(submission.deterministicIssues) ? submission.deterministicIssues : [];
    Market.clear(dom.deterministicIssues);
    issues.forEach(function (issue) {
      dom.deterministicIssues.appendChild(el('li', '', Market.asText(issue)));
    });
    dom.deterministicEmpty.hidden = issues.length !== 0;

    fillAiReview(submission.aiReview);
    dom.packageJson.textContent = typeof submission.packageJson === 'string'
      ? submission.packageJson
      : '包 JSON 不可用。';

    const ownerNote = typeof submission.ownerNote === 'string' ? submission.ownerNote.trim() : '';
    dom.ownerNote.hidden = !ownerNote;
    dom.ownerNoteText.textContent = ownerNote;

    const pendingOwner = submission.status === 'pending_owner';
    const retryable = submission.status === 'review_failed' || submission.status === 'reviewing';
    dom.noteField.hidden = !pendingOwner;
    dom.ownerActionRow.hidden = !pendingOwner;
    dom.retryAiButton.hidden = !retryable;
    dom.detailActions.hidden = !(pendingOwner || retryable);
    dom.noteInput.value = '';
    dom.actionError.hidden = true;
    dom.actionErrorText.textContent = '';
  }

  function fillAiReview(review) {
    const hasReview = review && typeof review === 'object';
    dom.aiReview.hidden = !hasReview;
    dom.aiReviewEmpty.hidden = Boolean(hasReview);
    if (!hasReview) return;

    dom.aiDecision.textContent = Market.decisionLabel(review.decision);
    dom.aiRisk.textContent = review.risk ? '风险：' + Market.riskLabel(review.risk) : '风险：未评级';
    dom.aiSummary.textContent = review.summary || '未提供 AI 摘要。';
    Market.clear(dom.aiReasons);
    const reasons = Array.isArray(review.reasons) ? review.reasons : [];
    reasons.forEach(function (reason) {
      dom.aiReasons.appendChild(el('li', '', Market.asText(reason)));
    });
    dom.aiReasons.hidden = reasons.length === 0;
  }

  function addFact(label, value) {
    const wrap = el('div', 'fact');
    wrap.appendChild(el('dt', 'fact-label', label));
    wrap.appendChild(el('dd', 'fact-value', Market.asText(value) || '—'));
    dom.detailFacts.appendChild(wrap);
  }

  async function runAction(action) {
    if (state.actionBusy || !state.current) return;
    const note = dom.noteInput.value.trim();
    if (action === 'reject' && !note) {
      showActionError('请填写拒绝备注，让提交者知道需要修改什么。');
      dom.noteInput.focus();
      return;
    }

    state.actionBusy = true;
    setActionsBusy(true);
    hideActionError();
    const endpoint = action === 'approve' ? '/approve' : '/reject';
    const payload = action === 'approve' ? (note ? { note: note } : {}) : { note: note };
    const button = action === 'approve' ? dom.approveButton : dom.rejectButton;
    Market.setBusy(button, true, action === 'approve' ? '正在批准…' : '正在拒绝…');

    try {
      await Market.postJSON('/admin/submissions/' + encodeURIComponent(state.current.id) + endpoint, payload);
      Market.closeDialog(dom.detailDialog);
      Market.showToast(action === 'approve' ? '提交已批准。' : '提交已拒绝。', action === 'approve' ? 'positive' : 'neutral');
      state.current = null;
      await loadQueue();
    } catch (error) {
      if (error.status === 401) {
        Market.closeDialog(dom.detailDialog);
        showLogin('你的管理员会话已过期，请重新登录。');
      } else {
        showActionError(Market.errorMessage(error));
      }
    } finally {
      state.actionBusy = false;
      setActionsBusy(false);
      Market.setBusy(button, false);
    }
  }

  async function retryAI() {
    if (state.actionBusy || !state.current) return;
    state.actionBusy = true;
    setActionsBusy(true);
    hideActionError();
    Market.setBusy(dom.retryAiButton, true, '正在重新开始 AI 审核…');
    try {
      await Market.postJSON('/admin/submissions/' + encodeURIComponent(state.current.id) + '/retry-ai', {});
      Market.closeDialog(dom.detailDialog);
      Market.showToast('AI 审核已重新开始。', 'positive');
      state.current = null;
      await loadQueue();
    } catch (error) {
      if (error.status === 401) {
        Market.closeDialog(dom.detailDialog);
        showLogin('你的管理员会话已过期，请重新登录。');
      } else {
        showActionError(Market.errorMessage(error));
      }
    } finally {
      state.actionBusy = false;
      setActionsBusy(false);
      Market.setBusy(dom.retryAiButton, false);
    }
  }

  function setActionsBusy(busy) {
    dom.approveButton.disabled = busy;
    dom.rejectButton.disabled = busy;
    dom.retryAiButton.disabled = busy;
    dom.noteInput.disabled = busy;
  }

  function showActionError(message) {
    dom.actionErrorText.textContent = message;
    dom.actionError.hidden = false;
  }

  function hideActionError() {
    dom.actionError.hidden = true;
    dom.actionErrorText.textContent = '';
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
