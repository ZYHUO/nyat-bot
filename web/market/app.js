(function () {
  'use strict';

  const Market = window.Market;
  const el = Market.el;

  const state = {
    q: '',
    kind: 'all',
    plugins: [],
    nextCursor: null,
    loading: false,
    error: '',
    controller: null,
    requestId: 0,
  };

  let currentDetail = null;
  let currentInstall = null;
  let detailRequestId = 0;
  let installRequestId = 0;
  let searchTimer = null;

  const dom = {};

  function init() {
    cacheDom();
    Market.wireDialogs();
    bindEvents();
    restoreFilters();
    syncFilterButtons();
    loadPlugins(false).then(function () {
      const pluginId = new URLSearchParams(window.location.search).get('plugin');
      if (!pluginId) return;
      const listed = state.plugins.find(function (plugin) { return plugin.id === pluginId; });
      openDetail(listed || { id: pluginId, name: 'Mod详情' });
    });
  }

  function cacheDom() {
    dom.searchForm = document.getElementById('catalog-search');
    dom.searchInput = document.getElementById('search-input');
    dom.clearSearch = document.getElementById('clear-search');
    dom.kindFilters = Array.from(document.querySelectorAll('[data-kind]'));
    dom.resultMeta = document.getElementById('result-meta');
    dom.errorPanel = document.getElementById('catalog-error');
    dom.errorMessage = document.getElementById('catalog-error-message');
    dom.errorRetry = document.getElementById('catalog-error-retry');
    dom.grid = document.getElementById('plugin-grid');
    dom.skeletons = document.getElementById('catalog-skeletons');
    dom.empty = document.getElementById('catalog-empty');
    dom.emptyTitle = document.getElementById('catalog-empty-title');
    dom.emptyBody = document.getElementById('catalog-empty-body');
    dom.emptyReset = document.getElementById('catalog-empty-reset');
    dom.loadMoreWrap = document.getElementById('load-more-wrap');
    dom.loadMore = document.getElementById('load-more');

    dom.detailDialog = document.getElementById('detail-dialog');
    dom.detailLoading = document.getElementById('detail-loading');
    dom.detailError = document.getElementById('detail-error');
    dom.detailErrorText = document.getElementById('detail-error-text');
    dom.detailRetry = document.getElementById('detail-retry');
    dom.detailContent = document.getElementById('detail-content');
    dom.detailTitle = document.getElementById('detail-title');
    dom.detailBadges = document.getElementById('detail-badges');
    dom.detailDescription = document.getElementById('detail-description');
    dom.detailAiSummary = document.getElementById('detail-ai-summary');
    dom.detailAiSummaryText = document.getElementById('detail-ai-summary-text');
    dom.detailFacts = document.getElementById('detail-facts');
    dom.detailEnv = document.getElementById('detail-env');
    dom.detailEnvList = document.getElementById('detail-env-list');
    dom.detailSha = document.getElementById('detail-sha');
    dom.detailInstall = document.getElementById('detail-install');

    dom.installDialog = document.getElementById('install-dialog');
    dom.installLoading = document.getElementById('install-loading');
    dom.installError = document.getElementById('install-error');
    dom.installErrorText = document.getElementById('install-error-text');
    dom.installRetry = document.getElementById('install-retry');
    dom.installContent = document.getElementById('install-content');
    dom.installTitle = document.getElementById('install-title');
    dom.installPrompt = document.getElementById('install-prompt');
    dom.qqPrompt = document.getElementById('qq-prompt');
    dom.copyPrompt = document.getElementById('copy-prompt');
    dom.copyQQ = document.getElementById('copy-qq');
    dom.telegramLink = document.getElementById('telegram-link');
    dom.telegramUnavailable = document.getElementById('telegram-unavailable');
  }

  function bindEvents() {
    dom.searchForm.addEventListener('submit', function (event) {
      event.preventDefault();
      clearTimeout(searchTimer);
      applyFilters();
    });

    dom.searchInput.addEventListener('input', function () {
      dom.clearSearch.hidden = !dom.searchInput.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(applyFilters, 260);
    });

    dom.searchInput.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && dom.searchInput.value) {
        event.preventDefault();
        dom.searchInput.value = '';
        dom.clearSearch.hidden = true;
        applyFilters();
      }
    });

    dom.clearSearch.addEventListener('click', function () {
      dom.searchInput.value = '';
      dom.clearSearch.hidden = true;
      dom.searchInput.focus();
      applyFilters();
    });

    dom.kindFilters.forEach(function (button) {
      button.addEventListener('click', function () {
        if (state.kind === button.dataset.kind) return;
        state.kind = button.dataset.kind || 'all';
        syncFilterButtons();
        updateUrl();
        loadPlugins(false);
      });
    });

    dom.errorRetry.addEventListener('click', function () { loadPlugins(false); });
    dom.emptyReset.addEventListener('click', resetFilters);
    dom.loadMore.addEventListener('click', function () { loadPlugins(true); });
    dom.grid.addEventListener('click', onGridClick);
    dom.detailRetry.addEventListener('click', function () {
      if (currentDetail) openDetail(currentDetail);
    });
    dom.detailInstall.addEventListener('click', function () {
      if (!currentDetail) return;
      const plugin = currentDetail;
      Market.closeDialog(dom.detailDialog);
      openInstall(plugin);
    });

    dom.installRetry.addEventListener('click', function () {
      if (currentInstall) openInstall(currentInstall);
    });
    dom.copyPrompt.addEventListener('click', function () {
      copyWithFeedback(dom.copyPrompt, dom.installPrompt.value, '已复制 prompt');
    });
    dom.copyQQ.addEventListener('click', function () {
      copyWithFeedback(dom.copyQQ, dom.qqPrompt.value, '已复制 QQ prompt');
    });

    document.addEventListener('keydown', function (event) {
      const target = event.target;
      const editing = target && (target.matches('input, textarea, select') || target.isContentEditable);
      if (event.key === '/' && !editing && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        dom.searchInput.focus();
      }
    });

    window.addEventListener('pagehide', function () {
      if (state.controller) state.controller.abort();
    });
  }

  function restoreFilters() {
    const params = new URLSearchParams(window.location.search);
    state.q = (params.get('q') || '').trim();
    const kind = params.get('kind');
    state.kind = kind === 'skill' || kind === 'mcp' ? kind : 'all';
    dom.searchInput.value = state.q;
    dom.clearSearch.hidden = !state.q;
  }

  function resetFilters() {
    state.q = '';
    state.kind = 'all';
    dom.searchInput.value = '';
    dom.clearSearch.hidden = true;
    syncFilterButtons();
    updateUrl();
    loadPlugins(false);
  }

  function applyFilters() {
    state.q = dom.searchInput.value.trim();
    updateUrl();
    loadPlugins(false);
  }

  function updateUrl() {
    const url = new URL(window.location.href);
    if (state.q) url.searchParams.set('q', state.q);
    else url.searchParams.delete('q');
    if (state.kind !== 'all') url.searchParams.set('kind', state.kind);
    else url.searchParams.delete('kind');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }

  function syncFilterButtons() {
    dom.kindFilters.forEach(function (button) {
      const active = button.dataset.kind === state.kind;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.classList.toggle('is-active', active);
    });
  }

  async function loadPlugins(append) {
    if (state.controller) state.controller.abort();
    const controller = new AbortController();
    state.controller = controller;
    const requestId = ++state.requestId;
    if (!append) {
      state.plugins = [];
      state.nextCursor = null;
    }
    state.loading = true;
    state.error = '';
    dom.grid.setAttribute('aria-busy', 'true');
    renderState();

    const params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.kind !== 'all') params.set('kind', state.kind);
    if (append && state.nextCursor) params.set('cursor', state.nextCursor);
    params.set('limit', '24');

    try {
      const data = await Market.get('/plugins?' + params.toString(), { signal: controller.signal });
      if (requestId !== state.requestId) return;
      if (!data || !Array.isArray(data.plugins)) {
        throw new Market.MarketError('服务器返回了无效的目录响应。', 0, 'invalid_response');
      }
      const plugins = data.plugins;
      state.plugins = append ? state.plugins.concat(plugins) : plugins;
      state.nextCursor = data && data.nextCursor ? data.nextCursor : null;
      renderCatalog();
    } catch (error) {
      if (requestId !== state.requestId || Market.isAbortError(error)) return;
      if (error.status === 401) { window.location.href = '/market/admin/'; return; }
      state.error = error.message || '无法加载目录。';
      renderState();
    } finally {
      if (requestId === state.requestId) {
        state.loading = false;
        state.controller = null;
        dom.grid.setAttribute('aria-busy', 'false');
        renderState();
      }
    }
  }

  function renderState() {
    const hasPlugins = state.plugins.length > 0;
    dom.skeletons.hidden = !(state.loading && !hasPlugins);
    dom.grid.hidden = !hasPlugins;
    dom.empty.hidden = state.loading || Boolean(state.error) || hasPlugins;
    dom.errorPanel.hidden = !state.error;
    dom.loadMoreWrap.hidden = state.loading || Boolean(state.error) || !state.nextCursor;

    if (state.error) {
      dom.errorMessage.textContent = state.error;
      dom.resultMeta.textContent = hasPlugins ? state.plugins.length + ' 个Mod已加载' : '目录暂不可用';
    } else if (state.loading && !hasPlugins) {
      dom.resultMeta.textContent = '正在加载Mod…';
    } else if (state.loading) {
      dom.resultMeta.textContent = '正在加载更多Mod…';
    } else if (hasPlugins) {
      const suffix = state.nextCursor ? ' 个已加载' : '';
      dom.resultMeta.textContent = state.plugins.length + ' 个Mod' + suffix;
    } else {
      dom.resultMeta.textContent = '0 个Mod';
    }

    if (!hasPlugins && !state.loading && !state.error) {
      const filtered = Boolean(state.q) || state.kind !== 'all';
      dom.emptyTitle.textContent = filtered ? '没有匹配的Mod' : '目录为空';
      dom.emptyBody.textContent = filtered
        ? '请尝试其他搜索词，或清除Mod类型筛选条件。'
        : '已批准的Mod发布后会显示在这里。';
      dom.emptyReset.hidden = !filtered;
    }

    Market.setBusy(dom.loadMore, state.loading, '加载中…');
  }

  function renderCatalog() {
    Market.clear(dom.grid);
    state.plugins.forEach(function (plugin) {
      dom.grid.appendChild(createCard(plugin));
    });
    renderState();
  }

  function createCard(plugin) {
    const card = el('article', 'plugin-card');
    card.dataset.pluginId = plugin.id;

    const top = el('div', 'plugin-card-top');
    const badges = el('div', 'badge-row');
    renderKindBadges(badges, plugin.kinds);
    badges.appendChild(Market.badge(Market.sourceLabel(plugin.source), 'quiet'));
    top.appendChild(badges);
    top.appendChild(el('span', 'version', plugin.version || '—'));
    card.appendChild(top);

    const heading = el('h3', 'plugin-heading');
    const titleButton = el('button', 'plugin-name');
    titleButton.type = 'button';
    titleButton.dataset.action = 'detail';
    titleButton.dataset.id = plugin.id;
    titleButton.textContent = plugin.name || plugin.id || '未命名Mod';
    heading.appendChild(titleButton);
    card.appendChild(heading);

    card.appendChild(el('p', 'plugin-description', plugin.description || '未提供描述。'));

    const metadata = el('div', 'plugin-metadata');
    metadata.appendChild(metaItem(pluralize(Number(plugin.toolCount) || 0, '个工具')));
    metadata.appendChild(metaItem(plugin.author ? '作者：' + plugin.author : (plugin.source === 'builtin' ? 'NyatBot' : '社区')));
    card.appendChild(metadata);

    const env = Array.isArray(plugin.requiredEnv) ? plugin.requiredEnv : [];
    if (env.length) {
      const envRow = el('div', 'plugin-env');
      envRow.title = '所需环境变量：' + env.join(', ');
      envRow.appendChild(el('span', 'plugin-env-label', '环境变量'));
      env.slice(0, 2).forEach(function (name) {
        envRow.appendChild(el('code', 'env-chip', name));
      });
      if (env.length > 2) envRow.appendChild(el('span', 'env-more', '+' + (env.length - 2)));
      card.appendChild(envRow);
    }

    const footer = el('div', 'plugin-card-footer');
    const detailsButton = el('button', 'button button--quiet');
    detailsButton.type = 'button';
    detailsButton.dataset.action = 'detail';
    detailsButton.dataset.id = plugin.id;
    detailsButton.textContent = '详情';
    const installButton = el('button', 'button button--primary button--small');
    installButton.type = 'button';
    installButton.dataset.action = 'install';
    installButton.dataset.id = plugin.id;
    installButton.textContent = '安装';
    footer.appendChild(detailsButton);
    footer.appendChild(installButton);
    card.appendChild(footer);
    return card;
  }

  function metaItem(text) {
    const node = el('span', 'metadata-item', text);
    return node;
  }

  function pluralize(count, singular) {
    return count + ' ' + singular;
  }

  function renderKindBadges(container, kinds) {
    Market.clear(container);
    const list = Array.isArray(kinds) ? kinds : [];
    const recognized = list.filter(function (kind) { return kind === 'skill' || kind === 'mcp'; });
    if (!recognized.length) recognized.push('plugin');
    Array.from(new Set(recognized)).forEach(function (kind) {
      container.appendChild(Market.badge(Market.kindLabel(kind), 'kind'));
    });
  }

  function onGridClick(event) {
    const button = event.target.closest('button[data-action]');
    if (!button || !dom.grid.contains(button)) return;
    const plugin = state.plugins.find(function (item) { return item.id === button.dataset.id; });
    if (!plugin) return;
    if (button.dataset.action === 'install') openInstall(plugin);
    else openDetail(plugin);
  }

  function setDetailState(mode) {
    dom.detailLoading.hidden = mode !== 'loading';
    dom.detailError.hidden = mode !== 'error';
    dom.detailContent.hidden = mode !== 'content';
    dom.detailInstall.disabled = mode !== 'content';
    dom.detailInstall.setAttribute('aria-busy', mode === 'loading' ? 'true' : 'false');
  }

  async function openDetail(plugin) {
    currentDetail = plugin;
    const requestId = ++detailRequestId;
    dom.detailTitle.textContent = plugin.name || 'Mod详情';
    Market.clear(dom.detailBadges);
    dom.detailBadges.appendChild(Market.badge('加载中', 'quiet'));
    setDetailState('loading');
    Market.openDialog(dom.detailDialog);

    try {
      const data = await Market.get('/plugins/' + encodeURIComponent(plugin.id));
      if (requestId !== detailRequestId) return;
      if (!data || !data.plugin || typeof data.plugin !== 'object') {
        throw new Market.MarketError('服务器返回了无效的Mod详情响应。', 0, 'invalid_response');
      }
      const detail = data.plugin;
      currentDetail = detail;
      fillDetail(detail);
      setDetailState('content');
    } catch (error) {
      if (requestId !== detailRequestId || Market.isAbortError(error)) return;
      if (error.status === 401) { window.location.href = '/market/admin/'; return; }
      dom.detailErrorText.textContent = error.message || '无法加载Mod详情。';
      setDetailState('error');
    }
  }

  function fillDetail(plugin) {
    dom.detailTitle.textContent = plugin.name || plugin.id || 'Mod详情';
    Market.clear(dom.detailBadges);
    renderKindBadges(dom.detailBadges, plugin.kinds);
    dom.detailBadges.appendChild(Market.badge(Market.sourceLabel(plugin.source), 'quiet'));
    dom.detailDescription.textContent = plugin.description || '未提供描述。';

    const hasSummary = typeof plugin.aiSummary === 'string' && plugin.aiSummary.trim();
    dom.detailAiSummary.hidden = !hasSummary;
    dom.detailAiSummaryText.textContent = hasSummary ? plugin.aiSummary : '';

    Market.clear(dom.detailFacts);
    addFact('版本', plugin.version || '—');
    addFact('权限', formatList(
      Array.isArray(plugin.permissions) && plugin.permissions.length ? plugin.permissions : plugin.kinds,
      Market.kindLabel,
    ));
    addFact('工具', pluralize(Number(plugin.toolCount) || 0, '个工具'));
    addFact('包大小', Market.formatBytes(plugin.sizeBytes));
    addFact('审核时间', Market.formatDate(plugin.reviewedAt));
    addFact('作者', plugin.author || '未列出');

    const env = Array.isArray(plugin.requiredEnv) ? plugin.requiredEnv : [];
    dom.detailEnv.hidden = !env.length;
    Market.clear(dom.detailEnvList);
    env.forEach(function (name) {
      dom.detailEnvList.appendChild(el('code', 'env-chip', name));
    });
    dom.detailSha.textContent = plugin.packageSha256 || '不可用';
  }

  function addFact(label, value) {
    const wrap = el('div', 'fact');
    wrap.appendChild(el('dt', 'fact-label', label));
    wrap.appendChild(el('dd', 'fact-value', value));
    dom.detailFacts.appendChild(wrap);
  }

  function formatList(values, formatter) {
    const list = Array.isArray(values) ? values : [];
    if (!list.length) return '无';
    return Array.from(new Set(list)).map(formatter).join(', ');
  }

  function setInstallState(mode) {
    dom.installLoading.hidden = mode !== 'loading';
    dom.installError.hidden = mode !== 'error';
    dom.installContent.hidden = mode !== 'content';
    dom.copyPrompt.disabled = mode !== 'content';
    dom.copyQQ.disabled = mode !== 'content';
  }

  async function openInstall(plugin) {
    currentInstall = plugin;
    const requestId = ++installRequestId;
    dom.installTitle.textContent = plugin.name || '安装Mod';
    dom.installPrompt.value = '';
    dom.qqPrompt.value = '';
    dom.telegramLink.hidden = true;
    dom.telegramUnavailable.hidden = true;
    dom.telegramLink.removeAttribute('href');
    setInstallState('loading');
    Market.openDialog(dom.installDialog);

    try {
      const data = await Market.get('/install/' + encodeURIComponent(plugin.id));
      if (requestId !== installRequestId) return;
      if (!data || typeof data.prompt !== 'string' || !data.prompt.trim()) {
        throw new Market.MarketError('服务器返回了无效的安装说明。', 0, 'invalid_response');
      }
      dom.installPrompt.value = data.prompt;
      dom.qqPrompt.value = typeof data.qqPrompt === 'string' ? data.qqPrompt : '';
      const telegramUrl = Market.safeTelegramUrl(data.telegramUrl);
      if (telegramUrl) {
        dom.telegramLink.href = telegramUrl;
        dom.telegramLink.hidden = false;
        dom.telegramUnavailable.hidden = true;
      } else {
        dom.telegramLink.hidden = true;
        dom.telegramUnavailable.hidden = false;
      }
      setInstallState('content');
    } catch (error) {
      if (requestId !== installRequestId || Market.isAbortError(error)) return;
      if (error.status === 401) { window.location.href = '/market/admin/'; return; }
      dom.installErrorText.textContent = error.message || '无法加载安装说明。';
      setInstallState('error');
    }
  }

  async function copyWithFeedback(button, text, successMessage) {
    if (!text) return;
    const idleLabel = button.textContent;
    Market.setBusy(button, true, '复制中…');
    try {
      const copied = await Market.copyText(text);
      if (copied) {
        button.textContent = '已复制';
        Market.showToast(successMessage, 'positive');
        setTimeout(function () { button.textContent = idleLabel; }, 1800);
      } else {
        button.textContent = '请手动选择';
        Market.showToast('复制被阻止，请选择 prompt 并手动复制。', 'danger');
        setTimeout(function () { button.textContent = idleLabel; }, 2200);
      }
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      delete button.dataset.idleLabel;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
