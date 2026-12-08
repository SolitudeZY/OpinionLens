/* ==========================================================================
   页面：设置（模型 API / 通知推送 / 账号池 / 关于）
   - 接口：/api/llm/providers*、/api/notify/*、/api/accounts/pool/settings、
           /api/settings（兜底）；后端未接线时按 404 优雅降级，不白屏。
   - 密钥只写不读：所有密钥输入框 type=password，保存后清空并显示「已配置 ****xxxx」。
   ========================================================================== */
(function () {
  'use strict';

  var FS = window.FS;
  var esc = FS.escape;

  /* ------------------------------------------------------------ 常量 */
  var TABS = [
    { id: 'model', label: '模型 API', icon: 'server', sub: '报告叙述直连模型' },
    { id: 'notify', label: '通知推送', icon: 'bell', sub: 'SMTP / 微信 / Server酱 / Bark' },
    { id: 'schedule', label: '定时采集', icon: 'clock', sub: '到点自动跑并出报告' },
    { id: 'pool', label: '账号池', icon: 'users', sub: '选号策略 / 限额' },
    { id: 'data', label: '数据与启动', icon: 'folder', sub: '数据目录 / 开机常驻' },
    { id: 'update', label: '软件更新', icon: 'download', sub: '检查更新 / 安装新版本' },
    { id: 'about', label: '关于', icon: 'info', sub: '版本信息与开源说明' }
  ];

  /** 契约 §2.1：9 类可订阅事件 */
  var EVENT_TYPES = [
    { type: 'run.finished', label: '采集任务完成' },
    { type: 'run.partial', label: '采集部分完成' },
    { type: 'run.failed', label: '采集任务失败' },
    { type: 'report.finished', label: '报告生成完成' },
    { type: 'report.degraded', label: '报告降级为本地模板' },
    { type: 'report.failed', label: '报告生成失败' },
    { type: 'account.login_invalid', label: '账号登录失效' },
    { type: 'account.risk_blocked', label: '账号触发风控' },
    { type: 'login.need_manual', label: '扫码登录需人工接管' }
  ];

  var CHANNEL_TYPES = [
    { id: 'smtp', label: 'SMTP 邮件', icon: 'send', desc: '通过邮箱 SMTP 服务器发送（推荐）' },
    { id: 'wecom_bot', label: '企业微信群机器人', icon: 'bell', desc: '群机器人 Webhook' },
    { id: 'serverchan', label: 'Server酱', icon: 'send', desc: '推送到微信（SENDKEY）' },
    { id: 'bark', label: 'Bark（iOS）', icon: 'bell', desc: 'iPhone 推送' },
    { id: 'webhook', label: '通用 Webhook', icon: 'globe', desc: 'POST JSON 到自定义 https 地址' }
  ];

  var KIND_LABELS = {
    openai_compatible: 'OpenAI 兼容',
    deepseek: 'DeepSeek',
    anthropic: 'Anthropic'
  };
  var KIND_DEFAULTS = {
    openai_compatible: { base: '', model: '' },
    deepseek: { base: 'https://api.deepseek.com', model: 'deepseek-chat' },
    anthropic: { base: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' }
  };
  var STRATEGIES = [
    { value: 'lru', label: 'LRU · 优先最近最少使用' },
    { value: 'best_health', label: '健康度优先' },
    { value: 'round_robin', label: '轮询（Round Robin）' }
  ];
  var OUTBOX_STATUS = {
    pending: { label: '待发送', tone: 'warn' },
    sending: { label: '发送中', tone: 'accent' },
    sent: { label: '已发送', tone: 'pos' },
    failed: { label: '失败', tone: 'neg' },
    filtered: { label: '已过滤', tone: 'muted' },
    skipped: { label: '已跳过', tone: 'muted' }
  };
  var SEVERITY_LABELS = { info: 'info', warn: 'warn', error: 'error' };

  /* ------------------------------------------------------------ 状态 */
  var state = {
    tab: initialTab(),
    llm: { providers: [], loaded: false, loading: false, error: '', unimplemented: false, testing: {}, testResults: {}, reportConfig: null, sentiment: null },
    notify: {
      config: null, rules: [], outbox: [], logs: [], loaded: false, loading: false,
      error: '', unimplemented: false, outboxError: '', saving: false,
      testing: {}, testResults: {}
    },
    pool: {
      accounts: [], total: 0, loaded: false, loading: false, error: '', unimplemented: false,
      settings: { default_strategy: 'lru', platform_min_interval_s: 30, limits: { daily_runs: 20, daily_saved_items: 2000 } }
    },
    schedule: { jobs: [], executing: '', loaded: false, loading: false, error: '', unimplemented: false },
    autolaunch: { loaded: false, openAtLogin: false, packaged: false, saving: false, error: '' },
    update: {
      checking: false, result: null, error: '', downloading: false, progress: null,
      downloadedPath: '', downloadedSize: 0, checkedAt: '', dismissed: false,
      /** 自动检查：null = 未知（未读到状态），true/false = 开关状态；latest = 自动检查发现的更新 */
      auto: null, latest: null, skipped: '', installing: false, stateLoaded: false, dryRun: false
    },
    datadir: { migrating: false, progress: null, error: '', picking: false },
    lastLoadedAt: null
  };
  var viewEl = null;
  var openModals = [];
  /** 主进程进度推送的取消订阅函数（页面销毁时统一调用） */
  var unsubUpdateProgress = null;
  var unsubDataDirProgress = null;

  function initialTab() {
    var q = queryParam('settingsTab') || queryParam('tab');
    var v = String(q || '').toLowerCase();
    for (var i = 0; i < TABS.length; i += 1) if (TABS[i].id === v) return v;
    return 'model';
  }
  function queryParam(name) {
    try { return new URLSearchParams(window.location.search || '').get(name) || ''; } catch (e) { return ''; }
  }

  /* ------------------------------------------------------------ 工具 */
  function isUnimplemented(err) {
    return !!(err && (err.status === 404 || err.code === 'NOT_IMPLEMENTED' || err.code === 'NOT_FOUND'));
  }
  /** apiErrNote / numOr / strOr / bannerHtml / skeleton* / fieldHtml / selectFieldHtml / chip
   *  已收敛到 ui-kit.js（FS.ui.*），本文件不再保留副本。 */
  function pickList(data, keys) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    for (var i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]];
    }
    return [];
  }
  function fmtNum(v) { return String(FS.ui.numOr(v, 0)); }

  /* ------------------------------------------------------------ 通用 HTML 片段 */
  function emptyHtml(icon, title, text, actionHtml) {
    return '<div class="empty"><div class="empty-ic">' + FS.icon(icon || 'info') + '</div><b>' + esc(title) + '</b>' +
      (text ? '<p>' + esc(text) + '</p>' : '') + (actionHtml || '') + '</div>';
  }
  function inlineResultHtml(res) {
    if (!res) return '';
    if (res.busy) return '<span class="inline-result is-warn">' + FS.icon('clock') + esc(res.message || '稍后重试') + '</span>';
    if (res.ok) {
      var text = '连接成功';
      if (res.latency_ms !== null && res.latency_ms !== undefined) text += ' · ' + Math.round(FS.ui.numOr(res.latency_ms, 0)) + 'ms';
      if (res.reply) text += ' · 回复：' + res.reply;
      return '<span class="inline-result is-ok">' + FS.icon('check') + esc(text) + '</span>';
    }
    return '<span class="inline-result is-fail">' + FS.icon('x') + esc(res.error || res.message || '连接失败') + '</span>';
  }
  function switchHtml(attrs, checked, text, small) {
    return '<label class="switch"><input type="checkbox" ' + attrs + (checked ? ' checked' : '') + '>' +
      '<span class="switch-track"></span>' +
      (text ? '<span class="switch-text">' + esc(text) + (small ? '<small>' + esc(small) + '</small>' : '') + '</span>' : '') +
    '</label>';
  }
  function secretFieldHtml(opts) {
    var value = opts.value || '';
    return '<div class="field">' +
      '<label class="field-label" for="' + esc(opts.id) + '">' + esc(opts.label) +
        '<span class="optional">' + esc(opts.optional || '只写入，不读取') + '</span></label>' +
      '<div class="input-group">' +
        '<input class="input input-mono" id="' + esc(opts.id) + '" type="password" autocomplete="new-password" value="' + esc(value) + '"' +
          (opts.placeholder ? ' placeholder="' + esc(opts.placeholder) + '"' : '') + '>' +
        '<button type="button" class="input-btn" data-reveal="' + esc(opts.id) + '" aria-label="显示 / 隐藏密钥">' + FS.icon('eye') + '</button>' +
      '</div>' +
      (opts.hint ? '<div class="field-hint">' + (opts.hintIsHtml ? opts.hint : esc(opts.hint)) + '</div>' : '') +
    '</div>';
  }

  /* ------------------------------------------------------------ 外壳 */
  /** 顶部 tab 条（复用报告中心/采集任务那套 .section-tabs / .section-tab 视觉） */
  function tabsHtml() {
    var tabs = TABS.map(function (t) {
      var on = state.tab === t.id;
      return '<button type="button" role="tab" class="section-tab settings-tab' + (on ? ' is-on' : '') + '"' +
        ' id="settings-tab-' + t.id + '"' +
        ' aria-selected="' + (on ? 'true' : 'false') + '"' +
        ' aria-controls="settings-main"' +
        ' tabindex="' + (on ? '0' : '-1') + '"' +
        ' title="' + esc(t.label + ' · ' + t.sub) + '"' +
        ' data-settings-tab="' + t.id + '">' +
        FS.icon(t.icon) + '<span>' + esc(t.label) + '</span>' +
      '</button>';
    }).join('');
    return '<div class="section-tabs settings-tabs" role="tablist" aria-label="设置分类">' + tabs + '</div>';
  }
  function panelHtml(tab) {
    if (tab === 'model') return modelPanelHtml();
    if (tab === 'notify') return notifyPanelHtml();
    if (tab === 'schedule') return schedulePanelHtml();
    if (tab === 'pool') return poolPanelHtml();
    if (tab === 'data') return dataPanelHtml();
    if (tab === 'update') return updatePanelHtml();
    return aboutPanelHtml();
  }
  function render() {
    if (!viewEl) return;
    var keep = captureKeepScroll(viewEl);
    viewEl.innerHTML =
      '<div class="settings-page">' +
        tabsHtml() +
        '<div class="settings-main" id="settings-main">' + panelHtml(state.tab) + '</div>' +
      '</div>';
    restoreKeepScroll(viewEl, keep);
    applyPanelEnter(viewEl.querySelector('#settings-main'));
    ensureLoaded(state.tab, false);
  }
  /**
   * 局部滚动位置保持：面板整块重建时，带 data-keep-scroll="key" 的元素 scrollTop 会被清零
   * （更新说明滚到一半又被弹回顶部就是这么来的）。重建前后按 key 存取即可。
   */
  function captureKeepScroll(root) {
    var map = {};
    if (!root || !root.querySelectorAll) return map;
    var list = root.querySelectorAll('[data-keep-scroll]');
    for (var i = 0; i < list.length; i += 1) {
      var key = list[i].getAttribute('data-keep-scroll');
      if (key) map[key] = list[i].scrollTop;
    }
    return map;
  }
  function restoreKeepScroll(root, map) {
    if (!root || !map) return;
    Object.keys(map).forEach(function (key) {
      if (!map[key]) return;
      var el = root.querySelector('[data-keep-scroll="' + key + '"]');
      if (el) el.scrollTop = map[key];
    });
  }
  /** tab 切换 / 首次渲染的入场动画钩子：类名在面板根节点上，动画由 styles.css 的 .panel-enter 提供 */
  var panelEnterPending = true;
  function applyPanelEnter(box) {
    if (!box || !panelEnterPending) return;
    panelEnterPending = false;
    var panel = box.firstElementChild;
    if (panel && panel.classList) panel.classList.add('panel-enter');
  }
  function renderPanel() {
    var box = viewEl && viewEl.querySelector('#settings-main');
    if (!box) { if (viewEl) render(); return; }
    var keep = captureKeepScroll(box);
    box.innerHTML = panelHtml(state.tab);
    restoreKeepScroll(box, keep);
    applyPanelEnter(box);
  }
  function renderPanelIfActive(tab) {
    if (state.tab === tab && FS.currentView === FS.views.settings) renderPanel();
  }
  function switchTab(tab) {
    if (!tab || tab === state.tab) return;
    state.tab = tab;
    panelEnterPending = true;
    render();
  }

  /* ------------------------------------------------------------ 数据加载 */
  function ensureLoaded(tab, force) {
    if (tab === 'model') loadModel(force);
    else if (tab === 'notify') loadNotify(force);
    else if (tab === 'schedule') loadSchedules(force);
    else if (tab === 'pool') loadPool(force);
    else if (tab === 'update') loadUpdateState(force);
    else if (tab === 'data') loadAutoLaunch(force);
    else if (tab === 'about') loadAutoLaunch(false);
  }

  /* ---------- 模型 API ---------- */
  function normalizeProvider(p) {
    return {
      provider_id: FS.ui.strOr(p && (p.provider_id || p.id), ''),
      name: FS.ui.strOr(p && p.name, ''),
      kind: FS.ui.strOr(p && p.kind, 'openai_compatible'),
      base_url: FS.ui.strOr(p && p.base_url, ''),
      model: FS.ui.strOr(p && p.model, ''),
      enabled: !!(p && (p.enabled === undefined ? true : p.enabled)),
      is_default: !!(p && (p.is_default === true || p.is_default === 1)),
      secret_configured: !!(p && (p.secret_configured === true || p.secret_configured === 1)),
      api_key_masked: FS.ui.strOr(p && p.api_key_masked, ''),
      last_test_ok: p && (p.last_test_ok === true || p.last_test_ok === 1) ? true : (p && (p.last_test_ok === false || p.last_test_ok === 0) ? false : null),
      last_test_at: p && p.last_test_at ? p.last_test_at : null,
      last_test_msg: FS.ui.strOr(p && p.last_test_msg, '')
    };
  }
  function loadModel(force) {
    var st = state.llm;
    if (st.loading) return;
    if (st.loaded && !force) return;
    st.loading = true;
    st.error = '';
    renderPanelIfActive('model');
    // 报告配置里有情感分析引擎与本地词表概况，无论 provider 列表成功与否都要拿到
    if (FS.api && FS.api.reportConfig) {
      FS.api.reportConfig().then(function (cfg) {
        st.reportConfig = cfg || null;
        st.sentiment = (cfg && cfg.sentiment) || null;
        renderPanelIfActive('model');
      }).catch(function () {});
    }
    if (!FS.api || !FS.api.llm) {
      st.loading = false;
      st.unimplemented = true;
      st.loaded = true;
      renderPanelIfActive('model');
      return;
    }
    FS.api.llm.listProviders().then(function (data) {
      st.providers = pickList(data, ['providers', 'items']).map(normalizeProvider);
      st.loaded = true;
      st.unimplemented = false;
      state.lastLoadedAt = Date.now();
    }).catch(function (err) {
      if (isUnimplemented(err)) st.unimplemented = true;
      else st.error = FS.errText(err, '加载模型 API 配置失败');
      // 后端未就绪时用报告连接配置兜底展示
      FS.api.reportConfig().then(function (cfg) { st.reportConfig = cfg || null; }).catch(function () {});
    }).finally(function () {
      st.loading = false;
      renderPanelIfActive('model');
    });
  }
  function providerKindLabel(kind) { return KIND_LABELS[kind] || kind || '未知'; }
  function providerCardHtml(p) {
    var id = p.provider_id;
    var testing = !!state.llm.testing[id];
    var result = state.llm.testResults[id];
    var testChip;
    if (testing) testChip = '<span class="chip chip-warn"><span class="spinner"></span>测试中</span>';
    else if (p.last_test_ok === true) testChip = FS.ui.chip('连接正常', 'pos', 'check');
    else if (p.last_test_ok === false) testChip = FS.ui.chip('连接失败', 'neg', 'alert');
    else testChip = FS.ui.chip('未测试', 'muted');
    var keyHtml = p.secret_configured
      ? '<span class="key-mask">已配置 ' + esc(p.api_key_masked || '****') + '</span>'
      : '<span class="key-mask is-empty">未配置密钥</span>';
    var lastTest = p.last_test_at ? FS.fmtDateTime(p.last_test_at) : '—';
    return '<article class="provider-card' + (p.is_default ? ' is-default' : '') + '" data-provider-id="' + esc(id) + '">' +
      '<div class="provider-head">' +
        '<div class="provider-name">' +
          '<b>' + esc(p.name || '未命名 provider') + '</b>' +
          '<span class="tag tag-muted">' + esc(providerKindLabel(p.kind)) + '</span>' +
          (p.is_default ? '<span class="chip chip-accent">' + FS.icon('star') + '默认</span>' : '') +
        '</div>' +
        '<div class="provider-state">' + testChip + '</div>' +
      '</div>' +
      '<div class="provider-meta">' +
        '<div class="kv-row"><span class="kv-label">Base URL</span><code class="kv-value">' + esc(p.base_url || '（使用服务默认值）') + '</code></div>' +
        '<div class="kv-row"><span class="kv-label">模型</span><code class="kv-value">' + esc(p.model || '—') + '</code></div>' +
        '<div class="kv-row"><span class="kv-label">API Key</span><span class="kv-value">' + keyHtml + '</span></div>' +
        '<div class="kv-row"><span class="kv-label">最近测试</span><span class="kv-value">' + esc(lastTest) +
          (p.last_test_msg ? ' · <span class="kv-note">' + esc(p.last_test_msg) + '</span>' : '') + '</span></div>' +
      '</div>' +
      (result || testing ? '<div class="provider-result">' + (testing ? '<span class="inline-result is-warn"><span class="spinner"></span>正在测试连接（最长约 60 秒）…</span>' : inlineResultHtml(result)) + '</div>' : '') +
      '<div class="provider-actions">' +
        '<button class="btn btn-sm btn-ghost" data-settings-act="test-provider" data-id="' + esc(id) + '"' + (testing ? ' disabled' : '') + '>' + FS.icon('activity') + (testing ? '测试中…' : '测试连接') + '</button>' +
        (p.is_default ? '' : '<button class="btn btn-sm btn-ghost" data-settings-act="default-provider" data-id="' + esc(id) + '">' + FS.icon('star') + '设为默认</button>') +
        '<button class="btn btn-sm btn-ghost" data-settings-act="edit-provider" data-id="' + esc(id) + '">' + FS.icon('edit') + '编辑</button>' +
        '<button class="btn btn-sm btn-danger-ghost" data-settings-act="delete-provider" data-id="' + esc(id) + '">' + FS.icon('trash') + '删除</button>' +
      '</div>' +
    '</article>';
  }
  /**
   * 情感分析引擎卡片：auto / local / llm。
   * local = 本地词典（零成本、离线、能说出命中了哪些词），是「没配模型也给得出结论」的兜底。
   */
  function sentimentCardHtml(st) {
    var info = st.sentiment;
    if (!info) {
      return '<section class="card"><div class="card-head"><div class="card-title">' + FS.icon('radar') +
        '情感分析</div></div><div class="card-body tight">' + FS.ui.skeletonLines(2) + '</div></section>';
    }
    var options = Array.isArray(info.engine_options) && info.engine_options.length
      ? info.engine_options
      : [{ value: 'auto', label: '自动' }, { value: 'local', label: '本地词典' }, { value: 'llm', label: '模型分析' }];
    var current = String(info.engine || 'auto');
    var chips = options.map(function (o) {
      var on = String(o.value) === current;
      return '<button type="button" class="adv-preset' + (on ? ' is-on' : '') + '" ' +
        'data-settings-act="set-sentiment-engine" data-engine="' + esc(o.value) + '" ' +
        'aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(o.label) + '</button>';
    }).join('');
    var local = info.local || {};
    var sizes = local.sizes || {};
    var effective = info.effective === 'llm' ? '模型分析' : '本地词典';
    var lines = [];
    lines.push('<p>当前生效：<b>' + esc(effective) + '</b>' +
      (info.llm_configured ? '' : '（还没配置模型 API，所以走本地词典）') + '</p>');
    if (info.effective !== 'llm') {
      lines.push('<p>本地词典：正面 ' + esc(String(sizes.positive || 0)) + ' 词 · 负面 ' +
        esc(String(sizes.negative || 0)) + ' 词 · 短语 ' + esc(String(sizes.phrase || 0)) + ' 条 · 否定词 ' +
        esc(String(local.negators || 0)) + ' 个 · 程度副词 ' + esc(String(local.degree || 0)) +
        ' 个。不联网、不消耗 token，报告里会注明命中了哪些词。</p>');
      if (info.custom_words_path) {
        lines.push('<p>行业词可自己补：在 <code>' + esc(info.custom_words_path) +
          '</code> 里每行写 <code>词 权重</code>（正数=正面、负数=负面，如 <code>外包 -0.8</code>），下次生成报告即生效。</p>');
      }
    } else {
      lines.push('<p>模型分析更准，但每批 50 条要调用一次模型；本地词典零成本，冲突时以模型结果为准（同一段文本命中缓存后不重复调用）。</p>');
    }
    return '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('radar') + '情感分析' +
        '<span class="sub">决定报告里的「情感分布 / 风险等级」怎么算</span></div>' +
        '<div class="card-tools">' +
          '<button class="btn btn-sm btn-ghost" data-settings-act="clear-sentiment-cache">' + FS.icon('refresh') + '清空打标缓存</button>' +
        '</div>' +
      '</div>' +
      '<div class="card-body">' +
        '<div class="adv-presets" role="group" aria-label="情感分析引擎">' + chips + '</div>' +
        '<div class="settings-hint-body" style="margin-top:10px">' + lines.join('') + '</div>' +
      '</div></section>';
  }

  function modelPanelHtml() {    var st = state.llm;
    var body = '';
    if (st.unimplemented) {
      var rc = st.reportConfig;
      var extra = rc && rc.configured
        ? '当前报告服务读取到的状态：已配置（' + esc(rc.provider_name || rc.model || '未知模型') + '）。'
        : '当前报告将使用本地模板生成（degraded）。';
      body += FS.ui.bannerHtml('warn', 'warn', '模型 API 配置接口暂未实现',
        '后端 <code>/api/llm/providers</code> 返回 404，页面已降级展示；后端接线后点「刷新」重试。' + extra,
        '<button class="btn btn-sm btn-ghost" data-settings-act="refresh-model">' + FS.icon('refresh') + '刷新</button>');
    } else if (st.loaded && !st.providers.length) {
      body += FS.ui.bannerHtml('warn', 'warn', '未配置模型 API',
        '报告将使用本地模板生成（degraded 降级），采集与导出不受影响。配置一个 provider 后，报告叙述将直连你配置的模型。');
    }
    if (st.error) body += FS.ui.bannerHtml('neg', 'alert', '模型 API 配置加载失败', esc(st.error));
    var listHtml;
    if (st.loading && !st.providers.length) {
      listHtml = '<div class="provider-list">' + FS.ui.skeletonLines(3) + '</div>';
    } else if (st.providers.length) {
      listHtml = '<div class="provider-list">' + st.providers.map(providerCardHtml).join('') + '</div>';
    } else {
      listHtml = emptyHtml('server', st.unimplemented ? '暂无法读取模型 API 配置' : '还没有模型 API',
        '报告叙述、情感打标会调用默认 provider；未配置时自动使用本地模板（不影响采集）。');
    }
    body += '<section class="card">' +
      '<div class="card-head">' +
        '<div class="card-title">' + FS.icon('server') + '模型 API provider' +
          '<span class="sub">' + (st.loaded ? st.providers.length + ' 个' : '加载中…') + '</span></div>' +
        '<div class="card-tools">' +
          '<button class="btn btn-sm btn-ghost" data-settings-act="refresh-model">' + FS.icon('refresh') + '刷新</button>' +
          '<button class="btn btn-sm btn-primary" data-settings-act="add-provider">' + FS.icon('plus') + '新增模型 API</button>' +
        '</div>' +
      '</div>' +
      '<div class="card-body' + (st.providers.length ? '' : ' tight') + '">' + listHtml + '</div>' +
    '</section>';
    body += sentimentCardHtml(st);
    body += '<section class="card settings-hint-card"><div class="card-head"><div class="card-title">' + FS.icon('shield') + '密钥与降级策略</div></div>' +
      '<div class="card-body settings-hint-body">' +
        '<p>API Key 只写入不读取：界面仅显示脱敏后的 <code>****后四位</code>，密钥由本地服务用 Windows DPAPI 加密保存，不写日志、不随导出/备份带走。</p>' +
        '<p>支持 OpenAI 兼容（含 Ollama / vLLM / 中转站）、DeepSeek、Anthropic 三类协议；未配置或调用失败时，报告自动降级为本地模板（<span class="mono">degraded</span>）。</p>' +
      '</div></section>';
    return '<div class="settings-stack">' + body + '</div>';
  }

  /* ---------- 通知推送 ---------- */
  function defaultQuiet() {
    return { enabled: true, start: '22:00', end: '08:00', severity: 'warn' };
  }
  function normalizeNotifyConfig(data) {
    var d = data && typeof data === 'object' ? data : {};
    var qh = Array.isArray(d.quiet_hours) ? d.quiet_hours : [];
    return {
      enabled: !!d.enabled,
      privacy_mode: (d.privacy_mode === 'standard' || d.privacy_mode === 'detailed') ? d.privacy_mode : 'minimal',
      quiet_hours: qh,
      muted_until: d.muted_until || null,
      channels: pickList(d, ['channels']),
      rules: pickList(d, ['rules']),
      worker: d.worker || {},
      channel_types: Array.isArray(d.channel_types) ? d.channel_types : [],
      event_types: Array.isArray(d.event_types) ? d.event_types : [],
      brand: FS.ui.strOr(d.brand, '')
    };
  }
  function quietOfConfig(cfg) {
    var qh = cfg && Array.isArray(cfg.quiet_hours) ? cfg.quiet_hours : [];
    if (!qh.length) return defaultQuiet();
    var q = qh[0] || {};
    return {
      enabled: true,
      start: FS.ui.strOr(q.start, '22:00'),
      end: FS.ui.strOr(q.end, '08:00'),
      severity: FS.ui.strOr(q.severity, 'warn')
    };
  }
  function loadNotify(force) {
    var st = state.notify;
    if (st.loading) return;
    if (st.loaded && !force) return;
    st.loading = true;
    st.error = '';
    renderPanelIfActive('notify');
    if (!FS.api || !FS.api.notify) {
      st.loading = false;
      st.unimplemented = true;
      st.loaded = true;
      st.config = normalizeNotifyConfig(null);
      renderPanelIfActive('notify');
      return;
    }
    FS.api.notify.config().then(function (data) {
      st.config = normalizeNotifyConfig(data);
      st.rules = st.config.rules;
      st.loaded = true;
      st.unimplemented = false;
      state.lastLoadedAt = Date.now();
      return loadOutboxLogs();
    }).catch(function (err) {
      if (isUnimplemented(err)) {
        st.unimplemented = true;
        st.config = normalizeNotifyConfig(null);
        st.rules = [];
      } else {
        st.error = FS.errText(err, '通知配置加载失败');
      }
    }).finally(function () {
      st.loading = false;
      renderPanelIfActive('notify');
    });
  }
  function loadOutboxLogs() {
    var st = state.notify;
    var outboxP = FS.api.notify.outbox({ limit: 20 }).then(function (data) {
      st.outbox = pickList(data, ['items', 'outbox']);
    }).catch(function (err) {
      if (isUnimplemented(err)) st.outbox = [];
      else st.outboxError = FS.errText(err, '发送记录加载失败');
    });
    var logsP = FS.api.notify.logs(20).then(function (data) {
      st.logs = pickList(data, ['items', 'logs']);
    }).catch(function () { st.logs = []; });
    return Promise.all([outboxP, logsP]);
  }
  function ruleOf(eventType) {
    var list = state.notify.rules || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].event_type === eventType) return list[i];
    }
    return { event_type: eventType, enabled: true, min_severity: 'info' };
  }
  function channelTypeMeta(type) {
    for (var i = 0; i < CHANNEL_TYPES.length; i += 1) if (CHANNEL_TYPES[i].id === type) return CHANNEL_TYPES[i];
    return { id: type, label: type || '未知通道', icon: 'bell', desc: '' };
  }
  function channelTypeLabel(type) {
    var st = state.notify;
    var list = st.config && st.config.channel_types ? st.config.channel_types : [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (!item) continue;
      if (typeof item === 'string' && item === type) return channelTypeMeta(type).label;
      if (typeof item === 'object' && item.type === type) return FS.ui.strOr(item.label || item.name, channelTypeMeta(type).label);
    }
    return channelTypeMeta(type).label;
  }
  function channelCardHtml(c) {
    var id = FS.ui.strOr(c.channel_id, '');
    var t = channelTypeMeta(c.type);
    var testing = !!state.notify.testing[id];
    var result = state.notify.testResults[id];
    var statusChip;
    if (testing) statusChip = '<span class="chip chip-warn"><span class="spinner"></span>发送中</span>';
    else if (c.health && c.health.circuit_open) statusChip = FS.ui.chip('熔断', 'neg', 'alert');
    else if (c.last_status === 'ok') statusChip = FS.ui.chip('正常', 'pos', 'check');
    else if (c.last_status === 'failed') statusChip = FS.ui.chip('异常', 'neg', 'alert');
    else statusChip = FS.ui.chip('未发送', 'muted');
    var meta = [];
    if (c.key_masked) meta.push('密钥 ' + c.key_masked);
    else if (c.secret_configured === false) meta.push('未配置密钥');
    if (c.last_attempt_at) meta.push('上次尝试 ' + FS.fmtDateTime(c.last_attempt_at));
    else meta.push('尚未发送');
    if (c.last_error) meta.push('错误：' + c.last_error);
    return '<article class="notify-channel" data-channel-id="' + esc(id) + '">' +
      '<div class="nc-head">' +
        '<span class="nc-ic">' + FS.icon(t.icon) + '</span>' +
        '<div class="nc-main"><b>' + esc(c.name || t.label) + '</b>' +
          '<span class="nc-sub">' + esc(channelTypeLabel(c.type)) + '</span></div>' +
        '<div class="nc-side">' + statusChip +
          '<label class="switch" title="启用 / 停用该通道"><input type="checkbox" data-channel-enabled="' + esc(id) + '"' + (c.enabled !== false ? ' checked' : '') + '>' +
            '<span class="switch-track"></span></label>' +
        '</div>' +
      '</div>' +
      '<div class="nc-meta">' + esc(meta.join(' · ')) + '</div>' +
      (result || testing ? '<div class="nc-result">' + (testing ? '<span class="inline-result is-warn"><span class="spinner"></span>正在发送测试消息…</span>' : inlineResultHtml(result)) + '</div>' : '') +
      '<div class="nc-actions">' +
        '<button class="btn btn-sm btn-ghost" data-settings-act="test-channel" data-id="' + esc(id) + '"' + (testing ? ' disabled' : '') + '>' + FS.icon('send') + '测试发送</button>' +
        '<button class="btn btn-sm btn-ghost" data-settings-act="edit-channel" data-id="' + esc(id) + '">' + FS.icon('edit') + '编辑</button>' +
        '<button class="btn btn-sm btn-danger-ghost" data-settings-act="delete-channel" data-id="' + esc(id) + '">' + FS.icon('trash') + '删除</button>' +
      '</div>' +
    '</article>';
  }
  function workerHtml(cfg) {
    var w = cfg.worker || {};
    function stat(label, value, tone) {
      return '<div class="notify-stat"><span>' + esc(label) + '</span><b class="' + (tone ? 'is-' + tone : '') + '">' + esc(String(value === undefined || value === null ? 0 : value)) + '</b></div>';
    }
    return '<div class="notify-stats">' +
      stat('待发送', FS.ui.numOr(w.pending, 0), 'warn') +
      stat('发送中', FS.ui.numOr(w.sending, 0), 'accent') +
      stat('失败', FS.ui.numOr(w.failed, 0), 'neg') +
      stat('已发送', FS.ui.numOr(w.sent, 0), 'pos') +
      '<div class="notify-stat"><span>最近成功</span><b>' + esc(w.last_sent_at ? FS.fmtDateTime(w.last_sent_at) : '—') + '</b></div>' +
    '</div>';
  }
  function outboxRowHtml(item) {
    var st = OUTBOX_STATUS[item.status] || { label: item.status || '—', tone: 'muted' };
    var retryable = item.status === 'failed' || item.status === 'filtered';
    var time = item.created_at || item.sent_at;
    return '<div class="outbox-row">' +
      '<span class="outbox-time">' + esc(time ? FS.fmtDateTime(time) : '—') + '</span>' +
      '<span class="outbox-main"><b>' + esc(item.event_label || item.event_type || item.title || '通知事件') + '</b>' +
        '<small>' + esc(item.title || item.body || '') + '</small></span>' +
      '<span class="outbox-sev">' + FS.ui.chip(FS.ui.strOr(item.severity, 'info'), item.severity === 'error' ? 'neg' : item.severity === 'warn' ? 'warn' : 'muted') + '</span>' +
      '<span class="outbox-status">' + FS.ui.chip(st.label, st.tone) + '</span>' +
      '<span class="outbox-attempts">' + fmtNum(item.attempts) + ' 次' + (item.last_error ? ' · ' + esc(item.last_error) : '') + '</span>' +
      (retryable ? '<span class="outbox-act"><button class="btn btn-sm btn-ghost" data-settings-act="retry-outbox" data-id="' + esc(FS.ui.strOr(item.outbox_id, '')) + '">' + FS.icon('refresh') + '重试</button></span>' : '<span class="outbox-act"></span>') +
    '</div>';
  }
  function logRowHtml(item) {
    return '<div class="outbox-row">' +
      '<span class="outbox-time">' + esc(item.created_at ? FS.fmtDateTime(item.created_at) : '—') + '</span>' +
      '<span class="outbox-main"><b>' + esc(item.channel_name || item.channel_type || item.channel_id || '通道') + '</b>' +
        '<small>' + esc(item.error || (item.ok ? '发送成功' : '发送失败')) + '</small></span>' +
      '<span class="outbox-sev">' + FS.ui.chip(item.ok ? 'ok' : 'fail', item.ok ? 'pos' : 'neg') + '</span>' +
      '<span class="outbox-status">' + (item.http_status ? '<span class="mono">HTTP ' + esc(String(item.http_status)) + '</span>' : '—') + '</span>' +
      '<span class="outbox-attempts">' + (item.latency_ms !== null && item.latency_ms !== undefined ? Math.round(FS.ui.numOr(item.latency_ms, 0)) + 'ms' : '—') + '</span>' +
      '<span class="outbox-act"></span>' +
    '</div>';
  }
  function notifyPanelHtml() {
    var st = state.notify;
    var cfg = st.config || normalizeNotifyConfig(null);
    var q = quietOfConfig(cfg);
    var body = '';
    if (st.unimplemented) {
      body += FS.ui.bannerHtml('warn', 'warn', '通知推送接口暂未实现',
        '后端 <code>/api/notify/config</code> 返回 404，页面以默认值降级展示；后端接线后点「刷新」重试。',
        '<button class="btn btn-sm btn-ghost" data-settings-act="refresh-notify">' + FS.icon('refresh') + '刷新</button>');
    }
    if (st.error) body += FS.ui.bannerHtml('neg', 'alert', '通知配置加载失败', esc(st.error));

    body += '<section class="card notify-status-card">' +
      '<div class="card-body notify-status-body">' + workerHtml(cfg) + '</div>' +
      '<div class="card-foot"><span class="field-hint">通知仅在应用运行时发送（后台 worker），不会常驻系统服务。</span>' +
        '<span class="card-tools">' +
          '<button class="btn btn-sm btn-ghost" data-settings-act="refresh-notify">' + FS.icon('refresh') + '刷新</button>' +
          '<button class="btn btn-sm btn-primary" data-settings-act="test-all"' + (st.testing.all ? ' disabled' : '') + '>' +
            (st.testing.all ? '<span class="spinner"></span>发送中…' : FS.icon('send') + '全部通道测试发送') + '</button>' +
        '</span></div>' +
    '</section>';

    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('bell') + '推送设置</div>' +
        (st.saving ? '<span class="chip chip-warn"><span class="spinner"></span>保存中…</span>' : '') + '</div>' +
      '<div class="card-body"><div class="form">' +
        '<div class="notify-switch-row">' +
          switchHtml('data-notify-enabled', cfg.enabled, '启用通知推送', '事件触发后写入 outbox，由后台 worker 发送') +
          '<div class="notify-privacy">' +
            '<label class="field-label" for="notify-privacy">隐私模式</label>' +
            '<select class="select input-sm" id="notify-privacy" data-notify-privacy>' +
              '<option value="minimal"' + (cfg.privacy_mode === 'minimal' ? ' selected' : '') + '>minimal · 最小化（默认）</option>' +
              '<option value="standard"' + (cfg.privacy_mode === 'standard' ? ' selected' : '') + '>standard · 标准</option>' +
            '</select>' +
          '</div>' +
        '</div>' +
        '<div class="quiet-block">' +
          '<div class="quiet-head">' +
            switchHtml('data-quiet-enabled', q.enabled, '静默时段', '默认 22:00–08:00；error 级事件默认可穿透') +
          '</div>' +
          '<div class="quiet-row">' +
            '<input class="input input-sm" type="time" id="quiet-start" data-quiet-start value="' + esc(q.start) + '" aria-label="静默开始时间" title="24 小时制，格式 HH:MM（点击右侧时钟选择）">' +
            '<span class="quiet-sep">至</span>' +
            '<input class="input input-sm" type="time" id="quiet-end" data-quiet-end value="' + esc(q.end) + '" aria-label="静默结束时间" title="24 小时制，格式 HH:MM；跨零点（如 22:00 至 08:00）按跨天区间处理">' +
            '<select class="select input-sm quiet-sev" id="quiet-severity" data-quiet-severity aria-label="静默抑制级别">' +
              '<option value="info"' + (q.severity === 'info' ? ' selected' : '') + '>仅抑制 info</option>' +
              '<option value="warn"' + (q.severity === 'warn' ? ' selected' : '') + '>抑制 info + warn（error 穿透）</option>' +
              '<option value="error"' + (q.severity === 'error' ? ' selected' : '') + '>全部抑制</option>' +
            '</select>' +
            '<button class="btn btn-sm btn-ghost" data-settings-act="save-quiet">' + FS.icon('check') + '保存静默时段</button>' +
          '</div>' +
        '</div>' +
      '</div></div>' +
    '</section>';

    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('send') + '通知通道' +
        '<span class="sub">' + (cfg.channels || []).length + ' 个</span></div>' +
        '<div class="card-tools"><button class="btn btn-sm btn-primary" data-settings-act="add-channel">' + FS.icon('plus') + '新增通道</button></div>' +
      '</div>' +
      '<div class="card-body' + ((cfg.channels || []).length ? '' : ' tight') + '">' +
        ((cfg.channels || []).length
          ? '<div class="notify-channels">' + cfg.channels.map(channelCardHtml).join('') + '</div>'
          : emptyHtml('bell', '还没有通知通道', '新增一个 SMTP 邮件 / 企业微信机器人 / Server酱 / Bark / 通用 Webhook 通道后即可推送任务与报告事件。')) +
      '</div>' +
    '</section>';

    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('warn') + '事件订阅<span class="sub">关闭后该事件不再推送</span></div></div>' +
      '<div class="card-body"><div class="rule-grid">' +
        EVENT_TYPES.map(function (ev) {
          var rule = ruleOf(ev.type);
          return '<div class="rule-item"><span class="rule-main" title="' + esc(ev.type) + '"><b>' + esc(rule.event_label || ev.label) + '</b></span>' +
            '<label class="switch" title="订阅 / 退订"><input type="checkbox" data-rule-toggle="' + esc(ev.type) + '"' + (rule.enabled !== false ? ' checked' : '') + '>' +
              '<span class="switch-track"></span></label></div>';
        }).join('') +
      '</div></div>' +
    '</section>';

    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('history') + '发送记录<span class="sub">最近 20 条</span></div>' +
        '<div class="card-tools"><button class="btn btn-sm btn-ghost" data-settings-act="refresh-outbox">' + FS.icon('refresh') + '刷新</button></div></div>' +
      '<div class="card-body tight">' +
        (st.outboxError ? '<div class="outbox-error">' + esc(st.outboxError) + '</div>' : '') +
        ((st.outbox || []).length
          ? '<div class="outbox-list">' + st.outbox.map(outboxRowHtml).join('') + '</div>'
          : ((st.logs || []).length
            ? '<div class="outbox-list">' + st.logs.slice(0, 20).map(logRowHtml).join('') + '</div>'
            : emptyHtml('history', '暂无发送记录', '任务完成 / 失败、报告生成、账号登录失效等事件会在这里留下发送记录；失败的消息可手动重试。'))) +
      '</div>' +
    '</section>';
    return '<div class="settings-stack">' + body + '</div>';
  }

  /* ---------- 账号池 ---------- */
  function normalizePoolAccount(a) {
    return {
      account_id: FS.ui.strOr(a && (a.account_id || a.id), ''),
      platform: FS.ui.strOr(a && a.platform, ''),
      alias: FS.ui.strOr(a && a.alias, ''),
      status: FS.ui.strOr(a && a.status, 'need_login'),
      login_state: FS.ui.strOr(a && a.login_state, 'unknown'),
      profile_layout: FS.ui.strOr(a && a.profile_layout, 'v2'),
      health_score: FS.ui.numOr(a && a.health_score, 100),
      is_default: !!(a && (a.is_default === true || a.is_default === 1)),
      last_used_at: a && a.last_used_at || null,
      last_checked_at: a && a.last_checked_at || null,
      cooldown_until: a && a.cooldown_until || null,
      risk_level: FS.ui.strOr(a && a.risk_level, 'normal'),
      quota: (a && a.quota) || {}
    };
  }
  function loadPool(force) {
    var st = state.pool;
    if (st.loading) return;
    if (st.loaded && !force) return;
    st.loading = true;
    st.error = '';
    renderPanelIfActive('pool');
    if (!FS.api || !FS.api.pool) {
      st.loading = false;
      st.unimplemented = true;
      st.loaded = true;
      renderPanelIfActive('pool');
      return;
    }
    FS.api.pool.list().then(function (data) {
      st.accounts = pickList(data, ['accounts', 'items']).map(normalizePoolAccount);
      st.total = FS.ui.numOr(data && data.total, st.accounts.length);
      if (data && data.default_strategy) st.settings.default_strategy = data.default_strategy;
      if (data && data.platform_min_interval_s !== undefined && data.platform_min_interval_s !== null) {
        st.settings.platform_min_interval_s = FS.ui.numOr(data.platform_min_interval_s, st.settings.platform_min_interval_s);
      }
      if (data && data.limits && typeof data.limits === 'object') {
        st.settings.limits.daily_runs = FS.ui.numOr(data.limits.daily_runs, st.settings.limits.daily_runs);
        st.settings.limits.daily_saved_items = FS.ui.numOr(data.limits.daily_saved_items, st.settings.limits.daily_saved_items);
      }
      st.loaded = true;
      st.unimplemented = false;
      state.lastLoadedAt = Date.now();
      // 列表未带设置字段时再单独读一次（失败静默，用默认值）
      if (!data || data.default_strategy === undefined) {
        FS.api.pool.getSettings().then(function (s) {
          applyPoolSettings(s);
          renderPanelIfActive('pool');
        }).catch(function () {});
      }
    }).catch(function (err) {
      if (isUnimplemented(err)) st.unimplemented = true;
      else st.error = FS.errText(err, '账号池加载失败');
    }).finally(function () {
      st.loading = false;
      renderPanelIfActive('pool');
    });
  }
  function applyPoolSettings(s) {
    var st = state.pool;
    if (!s || typeof s !== 'object') return;
    var inner = s.settings && typeof s.settings === 'object' ? s.settings : s;
    if (inner.default_strategy) st.settings.default_strategy = inner.default_strategy;
    if (inner.platform_min_interval_s !== undefined && inner.platform_min_interval_s !== null) st.settings.platform_min_interval_s = FS.ui.numOr(inner.platform_min_interval_s, st.settings.platform_min_interval_s);
    if (inner.limits && typeof inner.limits === 'object') {
      st.settings.limits.daily_runs = FS.ui.numOr(inner.limits.daily_runs, st.settings.limits.daily_runs);
      st.settings.limits.daily_saved_items = FS.ui.numOr(inner.limits.daily_saved_items, st.settings.limits.daily_saved_items);
    }
  }
  function poolAccountStatusText(a) {
    var status = String(a.status || '');
    var login = String(a.login_state || '');
    if (status === 'archived') return '已归档';
    if (status === 'disabled') return '已禁用';
    if (status === 'risk') return '风控关注';
    if (status === 'cooldown') return '冷却中';
    if (status === 'running') return '使用中';
    if (status === 'need_login') return '未登录';
    if (status === 'active' || status === '') return login === 'ok' ? '已登录' : (login === 'unknown' ? '未检测' : '未登录');
    return status;
  }
  function poolPanelHtml() {
    var st = state.pool;
    var s = st.settings;
    var body = '';
    if (st.unimplemented) {
      body += FS.ui.bannerHtml('warn', 'warn', '账号池接口暂未实现',
        '后端 <code>/api/accounts/pool</code> 返回 404，页面以默认值降级展示；后端接线后点「刷新」重试。',
        '<button class="btn btn-sm btn-ghost" data-settings-act="refresh-pool">' + FS.icon('refresh') + '刷新</button>');
    }
    if (st.error) body += FS.ui.bannerHtml('neg', 'alert', '账号池加载失败', esc(st.error));
    var active = st.accounts.filter(function (a) {
      return a.status !== 'archived' && a.status !== 'disabled' && a.login_state === 'ok';
    }).length;
    var needLogin = st.accounts.filter(function (a) { return a.status === 'need_login'; }).length;
    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('users') + '账号池概况</div>' +
        '<span class="card-tools"><button class="btn btn-sm btn-ghost" data-settings-act="refresh-pool">' + FS.icon('refresh') + '刷新</button></span></div>' +
      '<div class="card-body"><div class="pool-summary">' +
        '<div class="notify-stat"><span>账号总数</span><b>' + st.accounts.length + '</b></div>' +
        '<div class="notify-stat"><span>可用账号</span><b class="is-pos">' + active + '</b></div>' +
        '<div class="notify-stat"><span>需登录</span><b class="is-warn">' + needLogin + '</b></div>' +
        '<div class="notify-stat"><span>默认策略</span><b>' + esc((STRATEGIES.filter(function (x) { return x.value === s.default_strategy; })[0] || {}).label || s.default_strategy) + '</b></div>' +
      '</div></div>' +
    '</section>';

    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('radar') + '选号策略与限额<span class="sub">任务自动选号时生效</span></div></div>' +
      '<div class="card-body"><div class="form">' +
        '<div class="form-cols">' +
          FS.ui.selectFieldHtml({ id: 'pool-strategy', label: '默认选号策略', value: s.default_strategy, options: STRATEGIES, hint: 'LRU：优先使用最久未用的可用账号；健康度优先：优先健康分高的账号；轮询：依次轮换。' }) +
          FS.ui.fieldHtml({ id: 'pool-interval', label: '平台最小间隔（秒）', value: s.platform_min_interval_s, type: 'number', attrs: ' min="0" step="1"', hint: '同一平台两次任务之间的最小间隔，降低风控概率。' }) +
          FS.ui.fieldHtml({ id: 'pool-runs', label: '单账号日 runs 上限', value: s.limits.daily_runs, type: 'number', attrs: ' min="1" step="1"', hint: '每个账号每天最多被调度多少次采集任务。' }) +
          FS.ui.fieldHtml({ id: 'pool-items', label: '单账号日条数上限', value: s.limits.daily_saved_items, type: 'number', attrs: ' min="0" step="100"', hint: '每个账号每天累计保存的内容条数上限（0 = 不限制）。' }) +
        '</div>' +
        '<div class="settings-actions">' +
          '<span class="field-hint">限额与冷却由本地服务统一记录；策略变更即时生效，无需重启应用。</span>' +
          '<button class="btn btn-primary" data-settings-act="save-pool"' + (st.saving ? ' disabled' : '') + '>' + FS.icon('check') + (st.saving ? '保存中…' : '保存账号池设置') + '</button>' +
        '</div>' +
      '</div></div>' +
    '</section>';

    body += '<section class="card settings-hint-card"><div class="card-head"><div class="card-title">' + FS.icon('shield') + '多账号使用提示</div></div>' +
      '<div class="card-body settings-hint-body">' +
        '<p>每个账号使用独立 Chromium profile（Cookie 隔离），同一时间一个账号只允许一个采集进程；建议每平台 1–3 个账号，避免高频切换。</p>' +
        '<p>同机多账号仍可能被平台关联（IP / 设备指纹），请使用合规账号并控制采集频率；账号的登录失效 / 风控事件会按「事件订阅」推送通知。</p>' +
      '</div></section>';
    return '<div class="settings-stack">' + body + '</div>';
  }

  /* ---------- 关于 ---------- */
  function aboutRowHtml(label, value, mono) {
    return '<div class="about-row"><span class="about-label">' + esc(label) + '</span>' +
      '<span class="about-value' + (mono ? ' mono' : '') + '">' + (value === undefined || value === null || value === '' ? '—' : esc(value)) + '</span></div>';
  }
  /* ------------------------------------------------------------ 定时采集 */
  var WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var SCHEDULE_VOLUMES = [
    { label: '快速 15 条', max_notes: 15, max_comments: 20 },
    { label: '标准 60 条', max_notes: 60, max_comments: 20 },
    { label: '深度 200 条', max_notes: 200, max_comments: 30 }
  ];

  function weekdaysText(days) {
    var list = Array.isArray(days) ? days.slice().sort() : [];
    if (list.length === 7) return '每天';
    if (list.join(',') === '0,1,2,3,4') return '工作日';
    if (list.join(',') === '5,6') return '周末';
    if (!list.length) return '未设置';
    return list.map(function (d) { return WEEKDAY_LABELS[d] || ('周' + d); }).join('、');
  }

  function scheduleSummaryText(job) {
    var parts = [];
    parts.push('每' + weekdaysText(job.weekdays) + ' ' + job.time);
    parts.push((job.keywords || []).join(' / ') || '未设置关键词');
    parts.push((job.platforms || []).length + ' 个平台');
    parts.push('每关键词 ' + job.max_notes + ' 条' + (job.comments ? '（评论 ≤ ' + job.max_comments + '）' : '（不抓评论）'));
    if (job.make_report) parts.push('跑完生成报告（近 ' + job.report_days + ' 天窗口）');
    return parts.join(' · ');
  }

  function scheduleCardHtml(job) {
    var running = job.running;
    var statusChip = '';
    if (running) statusChip = '<span class="chip chip-accent"><span class="spinner"></span>执行中</span>';
    else if (job.last_status === 'done') statusChip = '<span class="chip chip-pos">' + FS.icon('check') + '上次成功</span>';
    else if (job.last_status === 'failed') statusChip = '<span class="chip chip-neg">' + FS.icon('alert') + '上次失败</span>';
    else if (job.last_status === 'missed') statusChip = '<span class="chip chip-warn">已跳过（错过太久）</span>';
    else if (job.last_status === 'running') statusChip = '<span class="chip chip-muted">排队中</span>';
    var nextText = job.enabled && job.next_run_at ? '下次 ' + FS.fmtDateTime(job.next_run_at * 1000) : '已暂停';
    return '<article class="card schedule-card" data-job="' + esc(job.job_id) + '">' +
      '<div class="card-head">' +
        '<div class="card-title">' + FS.icon('clock') + esc(job.name || ('定时采集 ' + job.time)) +
          (job.enabled ? '' : '<span class="chip chip-muted">已暂停</span>') + statusChip +
        '</div>' +
        '<div class="card-tools">' +
          '<button class="btn btn-sm btn-ghost" data-schedule-act="run" data-job="' + esc(job.job_id) + '"' + (running ? ' disabled' : '') + '>' + FS.icon('play') + '立即执行</button>' +
          '<button class="btn btn-sm btn-ghost" data-schedule-act="edit" data-job="' + esc(job.job_id) + '">' + FS.icon('edit') + '编辑</button>' +
          '<button class="btn btn-sm btn-danger-ghost" data-schedule-act="delete" data-job="' + esc(job.job_id) + '">' + FS.icon('trash') + '删除</button>' +
        '</div>' +
      '</div>' +
      '<div class="card-body">' +
        '<div class="schedule-line">' + esc(scheduleSummaryText(job)) + '</div>' +
        '<div class="schedule-meta">' +
          '<span>' + esc(nextText) + '</span>' +
          (job.last_run_at ? '<span>上次 ' + esc(FS.fmtDateTime(job.last_run_at * 1000)) + '</span>' : '') +
          (job.enabled
            ? '<button class="link-quiet" data-schedule-act="toggle" data-job="' + esc(job.job_id) + '">暂停</button>'
            : '<button class="link-quiet" data-schedule-act="toggle" data-job="' + esc(job.job_id) + '">启用</button>') +
        '</div>' +
        (job.last_error ? '<div class="field-hint is-neg">' + esc(job.last_error) + '</div>' : '') +
      '</div>' +
    '</article>';
  }

  function schedulePanelHtml() {
    var st = state.schedule;
    var body = '';
    if (st.unimplemented) {
      body += FS.ui.bannerHtml('warn', 'warn', '定时采集接口不可用',
        '本地服务未提供 <code>/api/schedules</code>，请确认版本一致后重试。');
    }
    if (st.error) body += FS.ui.bannerHtml('neg', 'alert', '读取定时任务失败', esc(st.error));
    body += FS.ui.bannerHtml('info', 'info', '定时任务需要应用在后台常驻',
      '到点触发靠本地服务在跑：把应用设成「开机自启到托盘」（见「关于」页）后，关掉窗口也能按时采集；' +
      '应用完全退出时定时任务不会执行，错过超过 6 小时的任务会被跳过并顺延到下一次。');
    if (st.loading && !st.jobs.length) {
      body += '<div class="card"><div class="card-body tight">' + FS.ui.skeletonLines(3) + '</div></div>';
    } else if (!st.jobs.length) {
      body += emptyHtml('clock', '还没有定时任务',
        '建一个「每天 09:00 采集关键词、跑完出报告」的任务，之后不用再手动点。',
        '<button class="btn btn-sm btn-primary" data-schedule-act="add">' + FS.icon('plus') + '新建定时任务</button>');
    } else {
      body += st.jobs.map(scheduleCardHtml).join('');
      body += '<div class="settings-actions actions-left"><button class="btn btn-primary" data-schedule-act="add">' +
        FS.icon('plus') + '新建定时任务</button>' +
        '<button class="btn btn-ghost" data-schedule-act="refresh">' + FS.icon('refresh') + '刷新</button></div>';
    }
    return '<div class="settings-stack">' + body + '</div>';
  }

  function loadSchedules(force) {
    var st = state.schedule;
    if (st.loading) return;
    if (st.loaded && !force) return;
    if (!FS.api || !FS.api.listSchedules) {
      st.unimplemented = true;
      st.loaded = true;
      renderPanelIfActive('schedule');
      return;
    }
    st.loading = true;
    st.error = '';
    renderPanelIfActive('schedule');
    FS.api.listSchedules().then(function (data) {
      st.jobs = pickList(data, ['jobs']).map(function (job) {
        return {
          job_id: String(job.job_id || ''),
          name: job.name || '',
          enabled: !!job.enabled,
          time: job.time || '09:00',
          weekdays: Array.isArray(job.weekdays) ? job.weekdays : [0, 1, 2, 3, 4, 5, 6],
          keywords: Array.isArray(job.keywords) ? job.keywords : [],
          platforms: Array.isArray(job.platforms) ? job.platforms : [],
          max_notes: Number(job.max_notes || 60),
          comments: !!job.comments,
          max_comments: Number(job.max_comments || 20),
          make_report: !!job.make_report,
          report_days: Number(job.report_days || 1),
          next_run_at: Number(job.next_run_at || 0),
          last_run_at: Number(job.last_run_at || 0),
          last_run_id: job.last_run_id || '',
          last_status: job.last_status || '',
          last_error: job.last_error || '',
          running: !!job.running
        };
      });
      st.executing = (data && data.executing) || '';
      st.loaded = true;
      st.unimplemented = false;
    }).catch(function (err) {
      if (isUnimplemented(err)) st.unimplemented = true;
      else st.error = FS.errText(err, '读取定时任务失败');
    }).finally(function () {
      st.loading = false;
      renderPanelIfActive('schedule');
    });
  }

  function jobById(id) {
    for (var i = 0; i < state.schedule.jobs.length; i += 1) {
      if (state.schedule.jobs[i].job_id === id) return state.schedule.jobs[i];
    }
    return null;
  }

  function scheduleAction(act, jobId) {
    if (act === 'add') { openScheduleModal(null); return; }
    if (act === 'refresh') { state.schedule.loaded = false; loadSchedules(true); return; }
    var job = jobById(jobId);
    if (!job) return;
    if (act === 'edit') { openScheduleModal(job); return; }
    if (act === 'run') {
      FS.api.runScheduleNow(job.job_id).then(function () {
        FS.toast({ tone: 'success', title: '已开始执行', text: '采集会在后台跑，完成后可在「采集任务」页看进度。' });
        state.schedule.loaded = false;
        loadSchedules(true);
      }).catch(function (err) {
        FS.toast({ tone: 'error', title: '没能开始执行', text: FS.ui.apiErrNote(err) });
      });
      return;
    }
    if (act === 'toggle') {
      FS.api.updateSchedule(job.job_id, { enabled: !job.enabled }).then(function () {
        FS.toast({ tone: 'success', title: job.enabled ? '已暂停' : '已启用' });
        state.schedule.loaded = false;
        loadSchedules(true);
      }).catch(function (err) {
        FS.toast({ tone: 'error', title: '操作失败', text: FS.ui.apiErrNote(err) });
      });
      return;
    }
    if (act === 'delete') {
      FS.confirm({
        title: '删除定时任务',
        text: '「' + (job.name || job.time) + '」之后不会再自动执行；已采集的数据与已生成的报告都保留。',
        confirmText: '删除',
        danger: true,
        onConfirm: function () {
          FS.api.deleteSchedule(job.job_id).then(function () {
            FS.toast({ tone: 'success', title: '定时任务已删除' });
            state.schedule.loaded = false;
            loadSchedules(true);
          }).catch(function (err) {
            FS.toast({ tone: 'error', title: '删除失败', text: FS.ui.apiErrNote(err) });
          });
        }
      });
    }
  }

  function openScheduleModal(job) {
    var editing = !!job;
    var draft = job || {
      name: '', enabled: true, time: '09:00', weekdays: [0, 1, 2, 3, 4],
      keywords: [], platforms: ['xhs', 'dy'], max_notes: 60, comments: true,
      max_comments: 20, make_report: true, report_days: 1
    };
    var platforms = (FS.PLATFORMS || []).map(function (p) { return { id: p.id, label: p.label }; });
    var platformChips = platforms.map(function (p) {
      var on = (draft.platforms || []).indexOf(p.id) >= 0;
      return '<button type="button" class="vol-chip' + (on ? ' is-on' : '') + '" data-sched-platform="' + esc(p.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
        '<span class="vol-chip-name">' + esc(p.label) + '</span></button>';
    }).join('');
    var weekdayChips = WEEKDAY_LABELS.map(function (label, index) {
      var on = (draft.weekdays || []).indexOf(index) >= 0;
      return '<button type="button" class="sched-day' + (on ? ' is-on' : '') + '" data-sched-day="' + index + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    }).join('');
    var volumeOptions = SCHEDULE_VOLUMES.map(function (v) {
      var selected = Number(draft.max_notes) === v.max_notes;
      return '<option value="' + v.max_notes + '"' + (selected ? ' selected' : '') + '>' + esc(v.label) + '</option>';
    }).join('') + '<option value="-1"' + (SCHEDULE_VOLUMES.every(function (v) { return Number(draft.max_notes) !== v.max_notes; }) ? ' selected' : '') + '>自定义</option>';

    var modal = FS.modal({
      title: editing ? '编辑定时任务' : '新建定时任务',
      subtitle: '到点自动采集一次；可选跑完立刻生成报告（报告完成会按「通知推送」里的规则发送）',
      size: 'lg',
      body: '<div class="form">' +
        '<div class="field"><label class="field-label" for="sched-name">任务名称<span class="optional">可选</span></label>' +
          '<input class="input" id="sched-name" type="text" maxlength="40" value="' + esc(draft.name || '') + '" placeholder="例如：每天上午品牌巡检"></div>' +
        '<div class="sched-row">' +
          '<div class="field"><label class="field-label" for="sched-time">时间</label>' +
            '<input class="input" id="sched-time" type="time" value="' + esc(draft.time || '09:00') + '"></div>' +
          '<div class="field"><label class="field-label">重复</label><div class="sched-days" id="sched-days">' + weekdayChips +
            '<button type="button" class="link-quiet" data-sched-quick="weekday">工作日</button>' +
            '<button type="button" class="link-quiet" data-sched-quick="all">每天</button></div></div>' +
        '</div>' +
        '<div class="field"><label class="field-label" for="sched-keywords">关键词<span class="optional">逗号分隔</span></label>' +
          '<input class="input" id="sched-keywords" type="text" value="' + esc((draft.keywords || []).join(',')) + '" placeholder="德科外企,劳务派遣"></div>' +
        '<div class="field"><label class="field-label">采集平台</label><div class="vol-presets" id="sched-platforms">' + platformChips + '</div></div>' +
        '<div class="sched-row">' +
          '<div class="field"><label class="field-label" for="sched-volume">每关键词条数</label>' +
            '<select class="select" id="sched-volume">' + volumeOptions + '</select></div>' +
          '<div class="field" id="sched-custom-notes-wrap" hidden><label class="field-label" for="sched-custom-notes">自定义条数</label>' +
            '<input class="input" id="sched-custom-notes" type="number" min="1" max="1000" value="' + esc(String(draft.max_notes || 60)) + '"></div>' +
          '<div class="field"><label class="field-label" for="sched-comments">每条评论上限</label>' +
            '<input class="input" id="sched-comments" type="number" min="0" max="1000" value="' + esc(String(draft.max_comments || 20)) + '"></div>' +
        '</div>' +
        '<div class="field"><label class="docx-field docx-check"><input type="checkbox" id="sched-report"' + (draft.make_report ? ' checked' : '') + '><span>跑完自动生成报告</span></label>' +
          '<div class="sched-row" id="sched-report-wrap"' + (draft.make_report ? '' : ' hidden') + '>' +
            '<div class="field"><label class="field-label" for="sched-days">报告时间窗口</label>' +
              '<select class="select" id="sched-days"><option value="1"' + (Number(draft.report_days) === 1 ? ' selected' : '') + '>最近 1 天</option>' +
              '<option value="3"' + (Number(draft.report_days) === 3 ? ' selected' : '') + '>最近 3 天</option>' +
              '<option value="7"' + (Number(draft.report_days) === 7 ? ' selected' : '') + '>最近 7 天</option></select></div>' +
          '</div>' +
          '<div class="field-hint">跑完出报告是「采集完成」之后自动触发的；如果模型 API 没配置，报告会用本地模板生成。</div>' +
        '</div>' +
        '<div class="field-hint is-neg" data-sched-error hidden></div>' +
      '</div>',
      footer: '<span class="foot-left">触发时间按本机时区计算</span>' +
        '<button class="btn btn-ghost" data-sched-cancel>取消</button>' +
        '<button class="btn btn-primary" data-sched-save>' + FS.icon('check') + (editing ? '保存' : '创建') + '</button>',
      onMount: function (el, handle) {
        var errEl = el.querySelector('[data-sched-error]');
        var selectedPlatforms = (draft.platforms || []).slice();
        var selectedDays = (draft.weekdays || []).slice();

        el.querySelector('[data-sched-cancel]').addEventListener('click', handle.close);
        el.querySelector('#sched-report').addEventListener('change', function () {
          el.querySelector('#sched-report-wrap').hidden = !this.checked;
        });
        el.querySelector('#sched-volume').addEventListener('change', function () {
          var custom = String(this.value) === '-1';
          el.querySelector('#sched-custom-notes-wrap').hidden = !custom;
          if (!custom) {
            var hit = SCHEDULE_VOLUMES.filter(function (v) { return String(v.max_notes) === String(this.value); }, this)[0];
            if (hit) el.querySelector('#sched-comments').value = String(hit.max_comments);
          }
        });
        el.querySelector('#sched-platforms').addEventListener('click', function (event) {
          var btn = event.target.closest('[data-sched-platform]');
          if (!btn) return;
          var id = btn.getAttribute('data-sched-platform');
          var index = selectedPlatforms.indexOf(id);
          if (index >= 0) selectedPlatforms.splice(index, 1);
          else selectedPlatforms.push(id);
          btn.classList.toggle('is-on', index < 0);
          btn.setAttribute('aria-pressed', index < 0 ? 'true' : 'false');
        });
        el.querySelector('#sched-days').addEventListener('click', function (event) {
          var quick = event.target.closest('[data-sched-quick]');
          if (quick) {
            selectedDays = quick.getAttribute('data-sched-quick') === 'all' ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4];
            syncDays();
            return;
          }
          var btn = event.target.closest('[data-sched-day]');
          if (!btn) return;
          var day = Number(btn.getAttribute('data-sched-day'));
          var at = selectedDays.indexOf(day);
          if (at >= 0) selectedDays.splice(at, 1);
          else selectedDays.push(day);
          syncDays();
        });
        function syncDays() {
          el.querySelectorAll('[data-sched-day]').forEach(function (node) {
            var day = Number(node.getAttribute('data-sched-day'));
            var on = selectedDays.indexOf(day) >= 0;
            node.classList.toggle('is-on', on);
            node.setAttribute('aria-pressed', on ? 'true' : 'false');
          });
        }

        el.querySelector('[data-sched-save]').addEventListener('click', function () {
          var btn = el.querySelector('[data-sched-save]');
          var keywords = String(el.querySelector('#sched-keywords').value || '')
            .split(/[,，\s]+/).map(function (k) { return k.trim(); }).filter(Boolean);
          var volumeValue = Number(el.querySelector('#sched-volume').value);
          var maxNotes = volumeValue === -1 ? Number(el.querySelector('#sched-custom-notes').value) : volumeValue;
          if (!keywords.length) { errEl.hidden = false; errEl.textContent = '请填写至少一个关键词'; return; }
          if (!selectedPlatforms.length) { errEl.hidden = false; errEl.textContent = '请至少选一个平台'; return; }
          if (!selectedDays.length) { errEl.hidden = false; errEl.textContent = '请至少选一天'; return; }
          if (!isFinite(maxNotes) || maxNotes < 1) { errEl.hidden = false; errEl.textContent = '条数需 ≥ 1'; return; }
          var payload = {
            name: String(el.querySelector('#sched-name').value || '').trim(),
            time: String(el.querySelector('#sched-time').value || '09:00'),
            weekdays: selectedDays.slice().sort(),
            keywords: keywords,
            platforms: selectedPlatforms.slice(),
            max_notes: Math.round(maxNotes),
            comments: Number(el.querySelector('#sched-comments').value) > 0,
            max_comments: Math.max(0, Math.round(Number(el.querySelector('#sched-comments').value) || 0)),
            make_report: el.querySelector('#sched-report').checked,
            report_days: Number(el.querySelector('#sched-days').value) || 1,
            enabled: true
          };
          if (editing) payload.enabled = !!job.enabled;
          btn.disabled = true;
          errEl.hidden = true;
          var request = editing ? FS.api.updateSchedule(job.job_id, payload) : FS.api.createSchedule(payload);
          request.then(function () {
            FS.toast({ tone: 'success', title: editing ? '定时任务已保存' : '定时任务已创建' });
            handle.close();
            state.schedule.loaded = false;
            loadSchedules(true);
          }).catch(function (err) {
            errEl.hidden = false;
            errEl.textContent = FS.ui.apiErrNote(err);
          }).finally(function () {
            btn.disabled = false;
          });
        });
      }
    });
    return modal;
  }

  /* ------------------------------------------------------------ 开机自启 */
  function loadAutoLaunch(force) {
    var st = state.autolaunch;
    if (st.loaded && !force) return;
    if (!window.fsapi || !window.fsapi.getAutoLaunch) { st.loaded = true; return; }
    window.fsapi.getAutoLaunch().then(function (res) {
      var data = res || {};
      st.openAtLogin = !!data.openAtLogin;
      st.packaged = !!data.packaged;
      st.loaded = true;
      renderPanelIfActive('data');
    }).catch(function () { st.loaded = true; });
  }

  function setAutoLaunch(enabled) {
    var st = state.autolaunch;
    if (!window.fsapi || !window.fsapi.setAutoLaunch || st.saving) return;
    st.saving = true;
    window.fsapi.setAutoLaunch({ enabled: !!enabled }).then(function (res) {
      var data = res || {};
      st.openAtLogin = !!data.openAtLogin;
      st.packaged = !!data.packaged;
      if (data.error) {
        FS.toast({ tone: 'error', title: '设置开机自启失败', text: data.error });
      } else {
        FS.toast({
          tone: 'success',
          title: st.openAtLogin ? '已开启开机自启（静默到托盘）' : '已关闭开机自启',
          text: st.openAtLogin ? '下次登录 Windows 时会自动在后台运行，不会弹窗口。' : ''
        });
      }
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '设置开机自启失败', text: FS.errText(err, '') });
    }).finally(function () {
      st.saving = false;
      renderPanelIfActive('data');
    });
  }

  function autoLaunchCardHtml() {
    var st = state.autolaunch;
    var checked = st.openAtLogin ? ' checked' : '';
    return '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('play') + '启动与常驻' +
        (st.openAtLogin ? '<span class="chip chip-pos">已开启</span>' : '') + '</div></div>' +
      '<div class="card-body settings-hint-body">' +
        '<label class="docx-field docx-check"><input type="checkbox" id="auto-launch-toggle"' + checked + (st.saving ? ' disabled' : '') + '>' +
          '<span><b>开机自动启动（只跑后台服务，不弹窗口）</b></span></label>' +
        '<p>开启后，登录 Windows 时应用会以托盘模式静默启动：右下角出现图标，本地服务在后台跑着，' +
          '「定时采集」才能真正按点执行。点托盘图标可随时打开主界面。</p>' +
        '<p>想立刻进后台：关掉主窗口不会停服务（托盘模式下）；要彻底退出请右键托盘图标 →「退出」。</p>' +
        (st.packaged ? '' : '<p class="is-warn">当前是开发模式运行，开机自启项会指向 electron.exe，仅在安装版里生效。</p>') +
      '</div></section>';
  }

  function aboutPanelHtml() {
    var info = FS.info || {};
    var sys = FS.system || {};
    var modeText = FS.mode === 'real' ? (FS.connectionLost ? '本地服务：重连中' : '本地服务：在线')
      : FS.mode === 'preview' ? '静态预览（Mock 数据）'
        : FS.mode === 'offline' ? '本地服务：未就绪' : '本地服务：连接中';
    var sidecar = info.sidecar || {};
    var body = '';
    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('info') + '版本与运行状态</div>' +
        '<span class="chip ' + (FS.mode === 'real' && !FS.connectionLost ? 'chip-pos' : 'chip-warn') + '">' + esc(modeText) + '</span></div>' +
      '<div class="card-body"><div class="about-grid">' +
        aboutRowHtml('应用版本', 'v' + FS.versionLabel(), true) +
        aboutRowHtml('产品名称', '舆见 OpinionLens') +
        aboutRowHtml('本地服务版本', sys.version || '—', true) +
        aboutRowHtml('服务地址', info.baseUrl || '—', true) +
        (info.installDir ? aboutRowHtml('安装位置', info.installDir, true) : '') +
        aboutRowHtml('Electron', info.electronVersion || '—', true) +
        aboutRowHtml('Python', info.python || sys.python || '—', true) +
        (sidecar.error ? aboutRowHtml('服务启动错误', sidecar.error) : '') +
      '</div></div>' +
    '</section>';
    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('shield') + '开源协议与免责声明</div>' +
        '<span class="chip chip-muted">MIT</span></div>' +
      '<div class="card-body settings-hint-body">' +
        '<p><b>舆见 OpinionLens</b> 以 <b>MIT</b> 协议开源：可自由使用、修改与再分发，请保留版权与许可声明；软件按「现状」提供，不附带任何明示或默示担保。</p>' +
        '<p>采集能力基于 <b>MediaCrawler</b>（其许可为非商业使用许可）。使用者需自行遵守 MediaCrawler 的许可条款、目标平台的服务条款与 robots 协议，仅将本工具用于合法合规的公开信息研究；因违规使用产生的责任由使用者自行承担。</p>' +
        '<p>本应用所有数据与密钥均存储在本机（<code>%APPDATA%\\OpinionLens</code> 或仓库内 <code>app/data/</code>），不上传云端；通知推送仅在用户显式配置通道后外发最小化事件内容。</p>' +
        '<p><b>非商业声明</b>：本项目不做付费版本、不接商业采集订单、不投放广告；赞赏与任何功能、授权、技术支持均不挂钩。</p>' +
      '</div>' +
    '</section>';
    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('lock') + '密钥与隐私</div></div>' +
      '<div class="card-body settings-hint-body">' +
        '<p>模型 API Key、SMTP 授权码、Webhook 地址等敏感信息由 Windows DPAPI 加密存储；接口只返回脱敏值（如 <code>****a1b2</code>），不写入日志、不进入导出文件。</p>' +
        '<p>通知外发默认使用最小化隐私模板（事件类型 / 平台 / 状态 / 条数 / 时间），不包含关键词原文、昵称与评论正文。</p>' +
      '</div>' +
    '</section>';
    body += supportCardHtml();
    return '<div class="settings-stack">' + body + '</div>';
  }

  /* ---------- 数据与启动：数据目录 / 迁移 / 开机常驻 / 诊断 ---------- */
  function dataPanelHtml() {
    var info = FS.info || {};
    var body = '';
    body += dataStoreCardHtml();
    body += autoLaunchCardHtml();
    body += '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('terminal') + '目录与诊断</div></div>' +
      '<div class="card-body">' +
        '<div class="settings-actions actions-left">' +
          '<button class="btn btn-ghost" data-settings-act="open-data-dir">' + FS.icon('folder') + '打开数据目录</button>' +
          (info.installDir ? '<button class="btn btn-ghost" data-settings-act="open-install-dir">' + FS.icon('folder') + '打开安装目录</button>' : '') +
          '<button class="btn btn-ghost" data-settings-act="open-logs-dir">' + FS.icon('terminal') + '打开日志目录</button>' +
          '<button class="btn btn-quiet" data-settings-act="copy-diag">' + FS.icon('info') + '复制诊断信息</button>' +
        '</div>' +
        '<div class="settings-hint-body" style="margin-top:12px">' +
          '<p>采集数据、登录态、导出文件、报告与日志都在数据目录下；迁移后旧目录会保留，可手动删除。</p>' +
        '</div>' +
      '</div></section>';
    return '<div class="settings-stack">' + body + '</div>';
  }

  /* ---------- 软件更新：只放与更新有关的卡片 ---------- */
  function updatePanelHtml() {
    return '<div class="settings-stack">' + updateCardHtml() + '</div>';
  }

  /* ---------- 关于：支持这个项目（只放文案与链接，不内嵌收款码） ---------- */
  /**
   * 收款码只在 README / Release 说明里展示：软件界面内出现二维码容易被误认为「收费软件」，
   * 也会让审核方误判为商业用途。这里只给入口链接，语义由 README 的「支持这个项目」一节承担。
   */
  function supportCardHtml() {
    var info = FS.info || {};
    var repo = String(info.updateRepo || 'SolitudeZY/OpinionLens');
    return '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('heart') + '支持这个项目</div>' +
        '<span class="chip chip-muted">自愿赞赏</span></div>' +
      '<div class="card-body settings-hint-body">' +
        '<p>如果它帮你省了时间，可以在仓库页面请作者喝杯咖啡 —— <b>完全自愿，不影响任何功能，也不提供额外权益</b>。</p>' +
        '<p>赞赏仅用于补贴开发与测试时间，与功能解锁、授权、技术支持、需求排期均无关；金额与用途不在应用内展示。</p>' +
        '<div class="settings-actions actions-left">' +
          '<button class="btn btn-ghost" data-settings-act="open-support">' + FS.icon('external') + '了解如何支持</button>' +
          '<button class="btn btn-quiet" data-settings-act="open-repository">' + FS.icon('globe') + '打开仓库</button>' +
        '</div>' +
        '<div class="field-hint">目标地址：' + esc('https://github.com/' + repo) + '#支持这个项目</div>' +
      '</div>' +
    '</section>';
  }

  function openSupportPage() {
    var info = FS.info || {};
    var repo = String(info.updateRepo || 'SolitudeZY/OpinionLens');
    openExternalSafe('https://github.com/' + repo + '#支持这个项目', '打开支持说明失败');
  }

  function openRepositoryPage() {
    var info = FS.info || {};
    var repo = String(info.updateRepo || 'SolitudeZY/OpinionLens');
    openExternalSafe('https://github.com/' + repo, '打开仓库失败');
  }

  function openExternalSafe(url, errTitle) {
    if (!hasApi('openExternal')) { previewApiToast('当前环境不支持打开链接'); return; }
    Promise.resolve().then(function () {
      return window.fsapi.openExternal(url);
    }).then(function (res) {
      if (res && typeof res === 'object' && res.ok === false) throw new Error(res.error || '系统拒绝打开该链接');
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: errTitle, text: FS.errText(err, '系统拒绝打开该链接') });
    });
  }

  /* ---------- 关于：数据存储 / 软件更新（卡片渲染，只读 state） ---------- */
  /** preload 是否暴露了某个 fsapi 方法：静态预览 / 浏览器直开时全部为 false */
  function hasApi(name) {
    /* ?preview=1 在 Electron 下也能强制预览：此时按「无桌面 API」处理，走 previewApiToast 口径 */
    if (FS.previewMode) return false;
    return !!(window.fsapi && typeof window.fsapi[name] === 'function');
  }
  function fmtMB(bytes) {
    var n = FS.ui.numOr(bytes, 0);
    return n > 0 ? (n / 1048576).toFixed(1) + ' MB' : '0.0 MB';
  }
  function progressBarHtml(percent, text, attrs) {
    var pct = (percent === null || percent === undefined) ? null : Math.max(0, Math.min(100, FS.ui.numOr(percent, 0)));
    return '<div class="progress-wrap" style="display:flex;flex-direction:column;gap:6px;margin-top:12px"' + (attrs ? ' ' + attrs : '') + '>' +
      '<div class="progress"><div class="progress-bar' + (pct === null ? ' is-striped' : '') + '" style="width:' + (pct === null ? 100 : pct) + '%"></div></div>' +
      '<div class="field-hint">' + esc(FS.ui.strOr(text, '')) + (pct === null ? '' : ' · ' + pct + '%') + '</div>' +
    '</div>';
  }
  /** 下载进度文案（标记与定点更新共用，避免两处格式不一致） */
  function downloadProgressText() {
    var p = state.update.progress;
    if (!p) return '准备下载…';
    return '已下载 ' + fmtMB(p.received) + (p.total ? ' / ' + fmtMB(p.total) : '');
  }
  /** 定点更新进度条：只改宽度与文字，不重建面板（说明区 scrollTop / 焦点都不会丢） */
  function paintUpdateProgress() {
    var box = viewEl && viewEl.querySelector('[data-update-progress]');
    if (!box) return false;
    var p = state.update.progress || {};
    var pct = (p.percent === null || p.percent === undefined) ? null : Math.max(0, Math.min(100, FS.ui.numOr(p.percent, 0)));
    var bar = box.querySelector('.progress-bar');
    var hint = box.querySelector('.field-hint');
    if (bar && pct !== null) {
      bar.classList.remove('is-striped');
      bar.style.width = pct + '%';
    }
    if (hint) hint.textContent = downloadProgressText() + (pct === null ? '' : ' · ' + pct + '%');
    return true;
  }
  function updateSourceLabel(source) {
    if (source === 'api') return 'GitHub API';
    if (source === 'redirect') return '跳转兜底';
    return '—';
  }
  function updateResultText(u) {
    if (u.checking) return '检查中…';
    if (u.installing) return '正在安装…';
    var r = effectiveUpdate();
    if (u.error && !r) return '检查失败';
    if (!r) return u.skipped ? '已跳过 v' + u.skipped : '未检查';
    if (r.hasUpdate === true) return '发现新版本 v' + FS.ui.strOr(r.latest, '—');
    return '已是最新（v' + FS.ui.strOr(r.latest, '—') + '）';
  }
  function updateStateChip(u) {
    if (u.installing) return '<span class="chip chip-warn"><span class="spinner"></span>安装中</span>';
    if (u.downloading) return '<span class="chip chip-warn"><span class="spinner"></span>下载中</span>';
    if (u.checking) return '<span class="chip chip-warn"><span class="spinner"></span>检查中</span>';
    var r = effectiveUpdate();
    if (u.error && !r) return FS.ui.chip('检查失败', 'neg', 'alert');
    if (!r) return u.skipped ? FS.ui.chip('已跳过更新', 'muted') : FS.ui.chip('未检查', 'muted');
    if (r.hasUpdate === true) return FS.ui.chip('有新版本', 'accent', 'download');
    return FS.ui.chip('已是最新', 'pos', 'check');
  }
  function dataStoreCardHtml() {
    var d = state.datadir;
    var info = FS.info || {};
    var dataDir = FS.dataDir() || '';
    var defaultDir = FS.ui.strOr(info.dataDirDefault, '');
    var custom = info.dataDirCustom === true;
    var configPath = FS.ui.strOr(info.userConfigPath, '');
    var canChoose = hasApi('chooseDataDir') && hasApi('migrateDataDir');
    var canReset = hasApi('resetDataDir');
    var busy = d.migrating || d.picking;
    var body = '<div class="about-grid">' +
      aboutRowHtml('当前数据目录', dataDir || '—', true) +
      aboutRowHtml('目录类型', custom ? '自定义（已迁移）' : '默认目录') +
      aboutRowHtml('默认目录', defaultDir || '—', true) +
      aboutRowHtml('配置文件', configPath || '—', true) +
    '</div>' +
    '<p class="field-hint" style="margin-top:10px">登录态、SQLite 数据库、导出的 Excel 与报告都在数据目录内；自定义目录记录在配置文件里，修改后需要重启应用。</p>';
    if (!canChoose && !canReset) {
      body += '<p class="field-hint">桌面端可用（静态预览 / 浏览器直开时不支持更改数据目录）。</p>';
    }
    if (d.error) {
      body += '<div style="margin-top:10px">' + FS.ui.bannerHtml('neg', 'alert', '数据目录操作失败', esc(d.error)) + '</div>';
    }
    if (d.migrating) {
      body += progressBarHtml(d.progress ? d.progress.percent : null, d.progress ? d.progress.label : '准备迁移…');
    }
    body += '<div class="settings-actions actions-left">' +
      '<button class="btn btn-ghost" data-settings-act="open-data-dir"' + (d.migrating ? ' disabled' : '') + '>' + FS.icon('folder') + '打开目录</button>' +
      '<button class="btn btn-ghost" data-settings-act="choose-data-dir"' + (busy || !canChoose ? ' disabled' : '') + '>' +
        (d.picking ? '<span class="spinner"></span>选择中…' : FS.icon('folder') + '更改数据目录…') + '</button>' +
      (custom
        ? '<button class="btn btn-quiet" data-settings-act="reset-data-dir"' + (busy || !canReset ? ' disabled' : '') + '>' + FS.icon('history') + '恢复默认目录</button>'
        : '') +
    '</div>';
    return '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('folder') + '数据存储' +
        '<span class="sub">数据目录 / 迁移</span></div>' +
        '<div class="card-tools">' +
          (d.migrating ? '<span class="chip chip-warn"><span class="spinner"></span>迁移中</span>' : '') +
          (custom ? FS.ui.chip('自定义目录', 'accent', 'folder') : FS.ui.chip('默认目录', 'muted', 'folder')) +
        '</div>' +
      '</div>' +
      '<div class="card-body">' + body + '</div>' +
    '</section>';
  }
  /** 读取自动检查状态（开关 / 上次检查 / 跳过版本 / 最近一次自动检查结果） */
  function loadUpdateState(force) {
    var st = state.update;
    if (!force && st.stateLoaded) return;
    if (!hasApi('getUpdateState')) { st.stateLoaded = true; return; }
    window.fsapi.getUpdateState().then(function (res) {
      var out = res || {};
      st.stateLoaded = true;
      st.auto = out.autoCheckEnabled !== false;
      st.skipped = FS.ui.strOr(out.skippedVersion, '');
      st.dryRun = !!out.dryRun;
      var lastAt = FS.ui.numOr(out.lastCheckAt, 0);
      if (lastAt > 0 && !st.checkedAt) st.checkedAt = new Date(lastAt).toISOString();
      if (out.latest && out.latest.hasUpdate === true) st.latest = out.latest;
      if (state.tab === 'about' && FS.currentView === FS.views.settings) renderPanel();
    }).catch(function (err) {
      st.stateLoaded = true;
      FS.lastError = FS.errText(err, '读取更新状态失败');
    });
  }
  /** 自动检查发现可操作更新时主进程推过来：只更新卡片，不弹窗打扰 */
  function onUpdateAvailableEvent(payload) {
    if (!payload) return;
    var st = state.update;
    st.latest = {
      current: FS.ui.strOr(payload.current, FS.versionLabel()),
      latest: FS.ui.strOr(payload.latest, ''),
      tag: FS.ui.strOr(payload.tag, ''),
      hasUpdate: true,
      actionable: true,
      notes: FS.ui.strOr(payload.notes, ''),
      releaseUrl: FS.ui.strOr(payload.releaseUrl, ''),
      download: payload.download || null,
      source: FS.ui.strOr(payload.source, ''),
      auto: true
    };
    st.checkedAt = new Date().toISOString();
    if (state.tab === 'about' && FS.currentView === FS.views.settings) renderPanel();
  }
  /** 卡片要展示的「当前更新」：手动检查优先，其次自动检查的结果 */
  function effectiveUpdate() {
    var st = state.update;
    if (st.result) return st.result;
    if (st.latest && st.latest.hasUpdate === true) return st.latest;
    return null;
  }

  function updateCardHtml() {
    var u = state.update;
    var info = FS.info || {};
    var busy = u.checking || u.downloading || u.installing || state.datadir.migrating;
    var apiReady = hasApi('checkUpdate');
    var body = '<div class="about-grid">' +
      aboutRowHtml('当前版本', 'v' + FS.versionLabel(), true) +
      aboutRowHtml('上次检查', u.checkedAt ? FS.fmtDateTime(u.checkedAt) : '—', true) +
      aboutRowHtml('检查结果', updateResultText(u)) +
      aboutRowHtml('发布来源', 'GitHub Release' + (info.updateRepo ? ' · ' + info.updateRepo : '')) +
    '</div>';
    /* 自动检查开关（启动时每天最多一次；只提示不打扰） */
    if (hasApi('setAutoUpdate')) {
      body += '<div class="update-auto-row">' +
        switchHtml('data-auto-update', u.auto !== false, '启动时自动检查更新', '每天最多一次，只在这里提示，不弹窗') +
        (u.skipped ? '<span class="field-hint">已跳过 v' + esc(u.skipped) + '</span>' : '') +
      '</div>';
    }
    if (!apiReady) {
      body += '<p class="field-hint" style="margin-top:10px">桌面端可用（静态预览 / 浏览器直开时不支持检查更新与下载安装包）。</p>';
    }
    if (u.error && apiReady) {
      body += '<div style="margin-top:12px">' + FS.ui.bannerHtml('neg', 'alert', u.result ? '更新操作失败' : '检查更新失败', esc(u.error),
        '<button class="btn btn-sm btn-ghost" data-settings-act="check-update"' + (busy ? ' disabled' : '') + '>' + FS.icon('refresh') + '重试</button>') + '</div>';
    }
    var r = effectiveUpdate();
    if (r && r.hasUpdate === false) {
      body += '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px">' +
        FS.ui.chip('已是最新版本 v' + FS.ui.strOr(r.latest, FS.versionLabel()), 'pos', 'check') +
        '<span class="field-hint">最新 tag v' + esc(FS.ui.strOr(r.latest, '—')) + ' · 检查来源：' + esc(updateSourceLabel(r.source)) + '</span>' +
      '</div>';
    }
    if (r && r.hasUpdate === true) {
      body += '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px">' +
        FS.ui.chip('发现新版本 v' + FS.ui.strOr(r.latest, '—'), 'accent', 'download') +
        (r.auto ? '<span class="chip chip-muted">自动检查</span>' : '') +
        '<span class="field-hint">当前 v' + esc(FS.ui.strOr(r.current, FS.versionLabel())) + ' → 最新 v' + esc(FS.ui.strOr(r.latest, '—')) +
          (r.publishedAt ? ' · 发布于 ' + esc(FS.fmtDateTime(r.publishedAt)) : '') +
          ' · 来源：' + esc(updateSourceLabel(r.source)) + '</span>' +
      '</div>';
      if (r.notes) {
        var notesText = String(r.notes).slice(0, 12000);
        var notesHtml = (FS.md && typeof FS.md.render === 'function') ? FS.md.render(notesText) : esc(notesText);
        body += '<div class="update-notes md-body" data-keep-scroll="update-notes">' + notesHtml + '</div>';
      }
      var dl = r.download || null;
      var btns = '';
      if (dl && dl.url) {
        btns += '<button class="btn btn-primary" data-settings-act="install-update"' + (busy ? ' disabled' : '') + '>' +
          FS.icon('download') + (u.installing ? '正在安装…' : (u.downloading ? '下载中…' : '立即更新并重启')) + '</button>';
      } else if (r.releaseUrl) {
        btns += '<button class="btn btn-primary" data-settings-act="open-release"' + (busy ? ' disabled' : '') + '>' + FS.icon('external') + '打开发布页</button>';
      }
      if (r.releaseUrl && dl && dl.url) {
        btns += '<button class="btn btn-ghost" data-settings-act="open-release"' + (busy ? ' disabled' : '') + '>' + FS.icon('external') + '打开发布页</button>';
      }
      if (hasApi('skipUpdate')) {
        btns += '<button class="btn btn-quiet" data-settings-act="skip-update"' + (busy ? ' disabled' : '') + '>跳过此版本</button>';
      }
      body += '<div class="settings-actions actions-left">' + btns + '</div>';
      if (dl && dl.size) {
        body += '<p class="field-hint" style="margin-top:8px">安装包：' + esc(FS.ui.strOr(dl.name, 'OpinionLens-Setup.exe')) + ' · ' + fmtMB(dl.size) +
          ' · 一键更新会静默安装并自动重启（旧版本数据保留）</p>';
      }
    }
    if (u.downloading) {
      var p = u.progress;
      body += progressBarHtml(p ? p.percent : null, downloadProgressText(), 'data-update-progress="update"');
    }
    if (u.installing) {
      body += '<div style="margin-top:12px;display:flex;align-items:center;gap:8px">' +
        '<span class="chip chip-warn"><span class="spinner"></span>正在安装</span>' +
        '<span class="field-hint">应用将自动退出并重启，请勿手动关闭窗口。</span>' +
      '</div>';
    }
    if (u.downloadedPath && !u.installing) {
      body += '<div class="settings-actions actions-left">' +
        FS.ui.chip('已下载（' + fmtMB(u.downloadedSize) + '）', 'pos', 'check') +
        '<button class="btn btn-ghost" data-settings-act="install-update"' + (busy ? ' disabled' : '') + '>' + FS.icon('play') + '立即安装' + (u.dryRun ? '（dry-run）' : '') + '</button>' +
        '<button class="btn btn-quiet" data-settings-act="run-installer"' + (busy ? ' disabled' : '') + '>' + FS.icon('external') + '打开安装向导</button>' +
      '</div>';
    }
    if (r && r.warning) {
      body += '<p class="field-hint" style="margin-top:10px">' + esc(r.warning) + '</p>';
    }
    return '<section class="card">' +
      '<div class="card-head"><div class="card-title">' + FS.icon('download') + '软件更新' +
        '<span class="sub">GitHub Release · 一键更新</span></div>' +
        '<div class="card-tools">' + updateStateChip(u) +
          '<button class="btn btn-sm btn-ghost" data-settings-act="check-update"' + (busy || !apiReady ? ' disabled' : '') + '>' +
            FS.icon('refresh') + (u.checking ? '检查中…' : '检查更新') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="card-body">' + body + '</div>' +
    '</section>';
  }

  /* ------------------------------------------------------------ 交互：模型 API */
  function providerById(id) {
    return state.llm.providers.filter(function (p) { return p.provider_id === id; })[0] || null;
  }
  function openProviderModal(provider) {
    var editing = !!provider;
    var p = provider || { name: '', kind: 'deepseek', base_url: '', model: '', secret_configured: false, api_key_masked: '' };
    var kind = p.kind || 'deepseek';
    var modelControl =
      '<div class="input-with-action">' +
        '<input class="input input-mono" id="pf-model" type="text" autocomplete="off" spellcheck="false"' +
          ' value="' + esc(p.model) + '" placeholder="deepseek-chat">' +
        '<button type="button" class="btn btn-sm btn-ghost" data-pick-model aria-expanded="false"' +
          ' aria-haspopup="listbox" title="从服务端获取可用模型列表">' + FS.icon('refresh') + '获取模型</button>' +
      '</div>' +
      '<div class="field-hint" id="pf-model-msg"></div>';
    var body =
      '<div class="form">' +
        '<div class="form-cols">' +
          FS.ui.fieldHtml({ id: 'pf-name', label: '名称', value: p.name, placeholder: '例如：DeepSeek 官方 / 本地 Ollama' }) +
          FS.ui.selectFieldHtml({
            id: 'pf-kind', label: '类型', value: kind,
            options: [
              { value: 'openai_compatible', label: 'OpenAI 兼容（含 Ollama / vLLM / 中转）' },
              { value: 'deepseek', label: 'DeepSeek（协议同 OpenAI）' },
              { value: 'anthropic', label: 'Anthropic（/v1/messages）' }
            ],
            hint: ''
          }) +
        '</div>' +
        '<div class="form-cols">' +
          FS.ui.fieldHtml({ id: 'pf-base', label: 'Base URL', value: p.base_url, mono: true, placeholder: 'https://api.deepseek.com', hint: 'OpenAI 兼容填到 /v1 之前的根地址；DeepSeek 可留空使用官方默认。' }) +
          FS.ui.fieldHtml({
            id: 'pf-model',
            label: '模型名称',
            control: modelControl,
            hint: '点「获取模型」拉取服务端列表后点选，或手动填写（如 deepseek-chat / qwen-max / gpt-4o-mini）。'
          }) +
        '</div>' +
        secretFieldHtml({
          id: 'pf-key',
          label: 'API Key',
          optional: editing ? '留空 = 保留原密钥' : '只写入，不读取',
          placeholder: editing && p.secret_configured ? '已配置 ' + (p.api_key_masked || '****') + '，留空保留' : '粘贴模型服务 API Key',
          hint: editing && p.secret_configured
            ? '当前密钥：' + esc(p.api_key_masked || '已配置') + '（只写不读；输入新值将覆盖）'
            : '密钥由本地服务用 Windows DPAPI 加密保存，不会明文落库或写入日志。',
          hintIsHtml: true
        }) +
      '</div>' +
      '<div class="probe-result" id="pf-probe-result" hidden></div>';
    openModalWith({
      title: editing ? '编辑模型 API' : '新增模型 API',
      subtitle: editing ? '修改 provider 配置；API Key 留空表示保留原值' : '配置一个可用于报告叙述的兼容 OpenAI / DeepSeek / Anthropic 协议的模型',
      size: 'lg',
      body: body,
      footer: '<button class="btn btn-ghost" data-modal-test>' + FS.icon('check') + '测试连接</button>' +
        '<button class="btn btn-ghost" data-modal-cancel>取消</button>' +
        '<button class="btn btn-primary" data-modal-save>' + FS.icon('check') + (editing ? '保存修改' : '创建 provider') + '</button>',
      onClose: function () { closeModelPicker(false); },
      onMount: function (el, handle) {
        bindRevealButtons(el);
        bindKindHints(el, editing);
        el.querySelector('[data-modal-cancel]').addEventListener('click', handle.close);
        el.querySelector('[data-modal-save]').addEventListener('click', function () { saveProviderModal(el, handle, provider); });
        var pickBtn = el.querySelector('[data-pick-model]');
        if (pickBtn) pickBtn.addEventListener('click', function () { toggleModelPicker(el, provider, pickBtn); });
        var testBtn = el.querySelector('[data-modal-test]');
        if (testBtn) testBtn.addEventListener('click', function () { probeProviderForm(el, provider, testBtn); });
      }
    });
  }
  function bindKindHints(el, editing) {
    var kindEl = el.querySelector('#pf-kind');
    if (!kindEl) return;
    kindEl.addEventListener('change', function () {
      var kind = kindEl.value;
      var baseEl = el.querySelector('#pf-base');
      var modelEl = el.querySelector('#pf-model');
      var d = KIND_DEFAULTS[kind] || { base: '', model: '' };
      if (!editing) {
        baseEl.value = d.base;
        modelEl.value = d.model;
      } else if (!baseEl.value) {
        baseEl.value = d.base;
      }
      var hint = el.querySelector('#pf-base + .field-hint, #pf-base ~ .field-hint');
      if (hint && kind === 'deepseek') hint.textContent = 'DeepSeek 可留空 Base URL / 模型名，服务端默认 https://api.deepseek.com · deepseek-chat。';
    });
  }

  /* ---------- 模型 API：表单取值 / 错误文案 ---------- */
  function llmApiReady(name) {
    return !!(FS.api && FS.api.llm && typeof FS.api.llm[name] === 'function');
  }
  function readProviderForm(el) {
    return {
      kind: String(valOf(el, '#pf-kind') || 'openai_compatible'),
      base_url: String(valOf(el, '#pf-base') || '').trim(),
      model: String(valOf(el, '#pf-model') || '').trim(),
      key: String(valOf(el, '#pf-key') || '').trim()
    };
  }
  /** probe / models 请求体：填了 Key 就带 Key；编辑态留空则回落到 provider_id，复用已保存的密钥 */
  function llmRequestBody(el, provider, withModel) {
    var f = readProviderForm(el);
    var body = { kind: f.kind, base_url: f.base_url };
    if (withModel && f.model) body.model = f.model;
    if (f.key) body.api_key = f.key;
    else if (provider && provider.provider_id) body.provider_id = provider.provider_id;
    return body;
  }
  /** 统一两种错误形态：抛出的 ApiError（err）与 200 响应体里的 {ok:false,error:{code,message,status}}（res） */
  function llmErrorInfo(err, res) {
    var bodyErr = res && res.error;
    if (bodyErr && typeof bodyErr === 'object') {
      return { code: String(bodyErr.code || ''), message: String(bodyErr.message || ''), status: FS.ui.numOr(bodyErr.status, 0), err: null };
    }
    if (typeof bodyErr === 'string' && bodyErr) return { code: '', message: bodyErr, status: 0, err: null };
    if (err) return { code: String(err.code || ''), message: String(err.message || err), status: FS.ui.numOr(err.status, 0), err: err };
    return { code: '', message: '', status: 0, err: null };
  }
  function llmErrorText(info, scope) {
    var code = (info && info.code) || '';
    if (code === 'INVALID_KEY') return 'API Key 无效或已过期';
    if (code === 'MISSING_KEY') return '请先填写 API Key';
    if (code === 'MISSING_BASE_URL') return '请先填写 Base URL';
    if (code === 'NO_MODELS_ENDPOINT') return '该服务不提供模型列表，请手动填写模型名';
    if (code === 'NETWORK') return '连不上模型服务，请检查 Base URL、网络或代理设置';
    if (info && info.err) return FS.ui.apiErrNote(info.err, scope === 'models' ? '获取模型列表失败' : '连接测试失败');
    /* 后端文案偶尔以「：」结尾但没有细节（如上游 502 空响应体），去掉悬空冒号 */
    var message = String((info && info.message) || '').replace(/[：:]\s*$/, '');
    return message || (scope === 'models' ? '获取模型列表失败' : '连接测试失败');
  }
  function setFieldMsg(el, sel, text, tone) {
    var node = el.querySelector(sel);
    if (!node) return;
    node.textContent = text || '';
    node.className = 'field-hint' + (text ? ' is-' + (tone || 'neg') : '');
  }
  function setBtnBusy(btn, busy, busyText) {
    if (!btn) return;
    if (busy) {
      if (btn.__idleHtml === undefined) btn.__idleHtml = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span>' + esc(busyText || '处理中…');
      return;
    }
    btn.disabled = false;
    if (btn.__idleHtml !== undefined) {
      btn.innerHTML = btn.__idleHtml;
      delete btn.__idleHtml;
    }
  }

  /* ---------- 模型列表浮层：获取 / 搜索 / 键盘 / 点选 ----------
     浮层挂在 body 上（position: fixed），宽度与位置按字段 rect 计算，见 placeModelPicker()；
     列表 max-height 280px 内部滚动，模型再多也不撑破弹窗、不遮挡 footer。 */
  var MODEL_PICKER_MAX = 400;   // 单次渲染上限：上百个模型也只建 400 个节点，其余靠搜索
  var modelPickerCtx = null;

  function normalizeModels(list) {
    return (Array.isArray(list) ? list : []).map(function (m) {
      if (typeof m === 'string') return { id: m, label: m };
      return { id: String((m && m.id) || ''), label: String((m && (m.label || m.id)) || '') };
    }).filter(function (m) { return !!m.id; });
  }
  function toggleModelPicker(el, provider, btn) {
    if (modelPickerCtx && modelPickerCtx.el === el) { closeModelPicker(false); return; }
    closeModelPicker(false);
    setFieldMsg(el, '#pf-model-msg', '');
    if (!llmApiReady('models')) {
      setFieldMsg(el, '#pf-model-msg', '本地服务未连接，取不到模型列表；可手动填写模型名。', 'warn');
      FS.toast({ tone: 'warn', title: '无法获取模型列表', text: '本地服务未连接（或该接口尚未接线），可手动填写模型名后保存。' });
      return;
    }
    setBtnBusy(btn, true, '获取中…');
    FS.api.llm.models(llmRequestBody(el, provider, false)).then(function (res) {
      var out = res || {};
      if (!document.documentElement.contains(el)) return;
      if (out.ok === false || (out.error && typeof out.error === 'object')) {
        setFieldMsg(el, '#pf-model-msg', llmErrorText(llmErrorInfo(null, out), 'models'));
        return;
      }
      var models = normalizeModels(out.models);
      if (!models.length) {
        setFieldMsg(el, '#pf-model-msg', '服务端没有返回可用模型，可手动填写模型名。', 'warn');
        return;
      }
      buildModelPicker(el, models, out);
    }).catch(function (err) {
      if (!document.documentElement.contains(el)) return;
      setFieldMsg(el, '#pf-model-msg', llmErrorText(llmErrorInfo(err, null), 'models'));
    }).finally(function () {
      setBtnBusy(btn, false);
    });
  }
  function buildModelPicker(el, models, meta) {
    var anchor = el.querySelector('.input-with-action');
    if (!anchor) return;
    var root = document.createElement('div');
    root.className = 'model-picker';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '选择模型');
    var total = FS.ui.numOr(meta && meta.count, models.length);
    var truncated = !!(meta && meta.truncated) || total > 500;
    root.innerHTML =
      '<div class="model-picker-head">' +
        '<input class="model-picker-search" type="text" autocomplete="off" spellcheck="false"' +
          ' placeholder="搜索模型（id 或名称）" aria-label="搜索模型">' +
        '<span class="model-picker-count">' + esc(truncated ? '共 ' + total + '+ 个模型' : '共 ' + total + ' 个模型') + '</span>' +
      '</div>' +
      '<div class="model-picker-list" role="listbox" aria-label="模型列表"></div>';
    document.body.appendChild(root);

    var ctx = {
      el: el,
      anchor: anchor,
      input: el.querySelector('#pf-model'),
      root: root,
      listEl: root.querySelector('.model-picker-list'),
      searchEl: root.querySelector('.model-picker-search'),
      models: models,
      filtered: [],
      shown: [],
      activeIndex: -1
    };
    modelPickerCtx = ctx;

    ctx.onPointerDown = function (e) {
      if (modelPickerCtx !== ctx) return;
      if (ctx.root.contains(e.target) || anchor.contains(e.target)) return;
      closeModelPicker(false);
    };
    ctx.onKeyDown = function (e) {
      if (modelPickerCtx !== ctx) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();   // 只收起列表，不连带关掉上层弹窗
        closeModelPicker(true);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        moveModelActive(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (e.key === 'Enter') {
        var picked = ctx.shown[ctx.activeIndex];
        if (!picked) return;
        e.preventDefault();
        e.stopPropagation();
        pickModelOption(picked.id);
      }
    };
    var raf = 0;
    ctx.onScroll = function () {
      if (modelPickerCtx !== ctx || raf) return;
      raf = window.requestAnimationFrame(function () { raf = 0; placeModelPicker(); });
    };
    document.addEventListener('pointerdown', ctx.onPointerDown, true);
    document.addEventListener('keydown', ctx.onKeyDown, true);
    document.addEventListener('scroll', ctx.onScroll, true);
    window.addEventListener('resize', ctx.onScroll);

    ctx.listEl.addEventListener('click', function (e) {
      var item = e.target && e.target.closest ? e.target.closest('.model-option') : null;
      if (!item) return;
      pickModelOption(item.getAttribute('data-model-id'));
    });
    ctx.listEl.addEventListener('mousemove', function (e) {
      var item = e.target && e.target.closest ? e.target.closest('.model-option') : null;
      if (!item) return;
      var idx = FS.ui.numOr(item.getAttribute('data-index'), -1);
      if (idx !== ctx.activeIndex) { ctx.activeIndex = idx; paintModelActive(); }
    });
    ctx.searchEl.addEventListener('input', function () {
      renderModelPickerList();
      placeModelPicker();
    });

    renderModelPickerList();
    root.classList.add('is-open');
    placeModelPicker();
    /* 弹窗入场过渡（约 190ms）里量到的 rect 会差几像素：过渡结束后校正一次定位与宽度 */
    ctx.reflowTimer = window.setTimeout(function () {
      if (modelPickerCtx === ctx) placeModelPicker();
    }, 240);
    var btn = el.querySelector('[data-pick-model]');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    /* 打开即聚焦搜索框：↑↓ / Enter / Esc 由 onKeyDown 统一接管，输入框只负责收字符 */
    try { ctx.searchEl.focus({ preventScroll: true }); } catch (err) { /* noop */ }
  }
  function renderModelPickerList() {
    var ctx = modelPickerCtx;
    if (!ctx) return;
    var q = String(ctx.searchEl.value || '').trim().toLowerCase();
    ctx.filtered = q
      ? ctx.models.filter(function (m) {
          return m.id.toLowerCase().indexOf(q) >= 0 || String(m.label || '').toLowerCase().indexOf(q) >= 0;
        })
      : ctx.models.slice();
    ctx.shown = ctx.filtered.slice(0, MODEL_PICKER_MAX);
    ctx.activeIndex = ctx.shown.length ? 0 : -1;
    if (!ctx.shown.length) {
      ctx.listEl.innerHTML = '<div class="model-picker-empty">没有匹配的模型</div>';
      return;
    }
    var html = ctx.shown.map(function (m, i) {
      var hasLabel = !!m.label && m.label !== m.id;
      return '<button type="button" class="btn btn-sm btn-ghost model-option' + (i === 0 ? ' is-active' : '') + '"' +
        ' role="option" aria-selected="' + (i === 0 ? 'true' : 'false') + '"' +
        ' data-index="' + i + '" data-model-id="' + esc(m.id) + '"' +
        ' title="' + esc(hasLabel ? m.id + ' · ' + m.label : m.id) + '">' +
        '<span class="model-option-id">' + esc(m.id) + '</span>' +
        (hasLabel ? '<span class="model-option-label">' + esc(m.label) + '</span>' : '') +
      '</button>';
    }).join('');
    if (ctx.filtered.length > ctx.shown.length) {
      html += '<div class="model-picker-more">仅显示前 ' + ctx.shown.length + ' 个，继续输入关键字缩小范围</div>';
    }
    ctx.listEl.innerHTML = html;
    ctx.listEl.scrollTop = 0;
  }
  function paintModelActive() {
    var ctx = modelPickerCtx;
    if (!ctx) return;
    var nodes = ctx.listEl.querySelectorAll('.model-option');
    for (var i = 0; i < nodes.length; i += 1) {
      var on = i === ctx.activeIndex;
      nodes[i].classList.toggle('is-active', on);
      nodes[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    var active = nodes[ctx.activeIndex];
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: 'nearest' }); } catch (e) { /* noop */ }
    }
  }
  function moveModelActive(delta) {
    var ctx = modelPickerCtx;
    if (!ctx || !ctx.shown.length) return;
    var n = ctx.shown.length;
    var next = ctx.activeIndex + delta;
    if (next < 0) next = n - 1;
    if (next >= n) next = 0;
    ctx.activeIndex = next;
    paintModelActive();
  }
  /** 定位：宽度对齐字段；下方空间不足时翻到上方（同 datepicker 的视口内翻转）。
   *  下方可用空间还要避开弹窗 footer：列表只会往上长，不会盖住「取消 / 保存」。 */
  function placeModelPicker() {
    var ctx = modelPickerCtx;
    if (!ctx) return;
    var anchor = ctx.anchor;
    if (!anchor || !document.documentElement.contains(anchor)) { closeModelPicker(false); return; }
    var r = anchor.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    if (r.bottom < 0 || r.top > vh) { closeModelPicker(false); return; }
    var gap = 6;
    var edge = 8;
    /* 宽度跟随字段：窄弹窗（<720px）下列表与字段等宽；仅在视口更窄时让步 */
    var width = Math.round(r.width);
    if (width > vw - edge * 2) width = Math.max(140, vw - edge * 2);
    if (width < 140) width = Math.min(140, vw - edge * 2);
    var left = Math.round(r.left);
    if (left + width > vw - edge) left = Math.max(edge, vw - edge - width);
    var spaceBelow = vh - r.bottom - gap - edge;
    var foot = ctx.el && ctx.el.querySelector ? ctx.el.querySelector('.modal-foot') : null;
    if (foot) {
      var footTop = foot.getBoundingClientRect().top;
      if (footTop > r.bottom) spaceBelow = Math.min(spaceBelow, footTop - r.bottom - gap - 2);
    }
    var spaceAbove = r.top - gap - edge;
    /* 下方不足 200px（约 5 行）且上方更宽裕时翻上去，避免只剩三四行可看 */
    var flipped = spaceBelow < 200 && spaceAbove > spaceBelow;
    var room = Math.max(120, flipped ? spaceAbove : spaceBelow);
    ctx.root.style.width = width + 'px';
    ctx.root.style.left = left + 'px';
    /* 先量搜索头真实高度，再给列表分配剩余空间：head + list + 2(border) 恰好不超出可用空间 */
    var head = ctx.root.querySelector('.model-picker-head');
    var headH = head ? head.offsetHeight : 42;
    ctx.listEl.style.maxHeight = Math.max(72, Math.min(280, room - headH - 2)) + 'px';
    var height = ctx.root.offsetHeight || (room + 2);
    var top = flipped ? Math.max(edge, r.top - gap - height) : r.bottom + gap;
    ctx.root.style.top = Math.round(top) + 'px';
  }
  function closeModelPicker(restoreFocus) {
    var ctx = modelPickerCtx;
    if (!ctx) return;
    modelPickerCtx = null;
    if (ctx.reflowTimer) window.clearTimeout(ctx.reflowTimer);
    document.removeEventListener('pointerdown', ctx.onPointerDown, true);
    document.removeEventListener('keydown', ctx.onKeyDown, true);
    document.removeEventListener('scroll', ctx.onScroll, true);
    window.removeEventListener('resize', ctx.onScroll);
    if (ctx.root && ctx.root.parentNode) ctx.root.parentNode.removeChild(ctx.root);
    var btn = ctx.el && ctx.el.querySelector('[data-pick-model]');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && ctx.input && document.documentElement.contains(ctx.input)) {
      try { ctx.input.focus({ preventScroll: true }); } catch (e) { /* noop */ }
    }
  }
  function pickModelOption(id) {
    var ctx = modelPickerCtx;
    if (!ctx || !id) return;
    var input = ctx.input;
    if (input) {
      input.value = id;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    setFieldMsg(ctx.el, '#pf-model-msg', '');
    closeModelPicker(false);
    if (input) {
      try { input.focus({ preventScroll: true }); } catch (e) { /* noop */ }
    }
  }

  /* ---------- 弹窗内「测试连接」：未保存也能测 ---------- */
  function probeProviderForm(el, provider, btn) {
    var box = el.querySelector('#pf-probe-result');
    if (!box) return;
    box.hidden = false;
    if (!llmApiReady('probe')) {
      box.innerHTML = '<span class="inline-result is-fail">' + FS.icon('x') +
        '本地服务未连接，无法测试连接；可先保存，稍后在 provider 列表里点「测试连接」</span>';
      return;
    }
    box.innerHTML = '<span class="inline-result is-warn"><span class="spinner"></span>正在测试连接（最长约 60 秒）…</span>';
    setBtnBusy(btn, true, '测试中…');
    FS.api.llm.probe(llmRequestBody(el, provider, true)).then(function (res) {
      var out = res || {};
      if (!document.documentElement.contains(el)) return;
      if (out.ok === false || (out.error && typeof out.error === 'object')) {
        box.innerHTML = '<span class="inline-result is-fail">' + FS.icon('x') + esc(llmErrorText(llmErrorInfo(null, out), 'probe')) + '</span>';
        return;
      }
      var bits = ['连接正常'];
      if (out.latency_ms !== null && out.latency_ms !== undefined) bits.push(Math.round(FS.ui.numOr(out.latency_ms, 0)) + 'ms');
      if (out.reply) bits.push(String(out.reply).slice(0, 80));
      if (out.model_used) bits.push('模型 ' + out.model_used);
      box.innerHTML = '<span class="inline-result is-ok">' + FS.icon('check') + esc(bits.join(' · ')) + '</span>';
    }).catch(function (err) {
      if (!document.documentElement.contains(el)) return;
      box.innerHTML = '<span class="inline-result is-fail">' + FS.icon('x') + esc(llmErrorText(llmErrorInfo(err, null), 'probe')) + '</span>';
    }).finally(function () {
      setBtnBusy(btn, false);
    });
  }
  function saveProviderModal(el, handle, provider) {
    var editing = !!provider;
    var name = String((el.querySelector('#pf-name') || {}).value || '').trim();
    var kind = String((el.querySelector('#pf-kind') || {}).value || 'openai_compatible');
    var base = String((el.querySelector('#pf-base') || {}).value || '').trim();
    var model = String((el.querySelector('#pf-model') || {}).value || '').trim();
    var key = String((el.querySelector('#pf-key') || {}).value || '').trim();
    if (!name) { FS.toast({ tone: 'warn', title: '请填写 provider 名称' }); return; }
    if (kind !== 'deepseek' && !base) { FS.toast({ tone: 'warn', title: '请填写 Base URL', text: 'OpenAI 兼容 / Anthropic 类型必须填写接口地址。' }); return; }
    if (kind !== 'deepseek' && !model) { FS.toast({ tone: 'warn', title: '请填写模型名称' }); return; }
    var payload = { name: name, kind: kind, base_url: base, model: model };
    if (key) payload.api_key = key;
    var btn = el.querySelector('[data-modal-save]');
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>保存中…'; }
    var req = editing ? FS.api.llm.update(provider.provider_id, payload) : FS.api.llm.create(payload);
    req.then(function () {
      FS.toast({ tone: 'success', title: editing ? '模型 API 已更新' : '模型 API 已创建', text: key ? '密钥已加密保存（界面仅显示脱敏值）。' : '' });
      handle.close();
      state.llm.loaded = false;
      loadModel(true);
    }).catch(function (err) {
      if (btn) { btn.disabled = false; btn.innerHTML = FS.icon('check') + '保存'; }
      FS.toast({ tone: 'error', title: editing ? '保存模型 API 失败' : '创建模型 API 失败', text: FS.ui.apiErrNote(err) });
    });
  }
  function testProvider(id) {
    if (!id || state.llm.testing[id]) return;
    state.llm.testing[id] = true;
    delete state.llm.testResults[id];
    renderPanelIfActive('model');
    FS.api.llm.test(id).then(function (res) {
      state.llm.testResults[id] = {
        ok: !!(res && res.ok),
        latency_ms: res && res.latency_ms,
        reply: res && res.reply,
        error: res && res.error
      };
      if (res && res.ok) FS.toast({ tone: 'success', title: '模型连接正常', text: (res.latency_ms !== null && res.latency_ms !== undefined ? Math.round(FS.ui.numOr(res.latency_ms, 0)) + 'ms' : '') + (res.reply ? ' · ' + res.reply : '') });
      else FS.toast({ tone: 'warn', title: '模型连接失败', text: (res && res.error) || '请检查 Base URL / 模型名 / API Key' });
    }).catch(function (err) {
      state.llm.testResults[id] = { ok: false, error: FS.ui.apiErrNote(err, '测试连接失败') };
      FS.toast({ tone: 'error', title: '测试连接失败', text: FS.ui.apiErrNote(err) });
    }).finally(function () {
      delete state.llm.testing[id];
      state.llm.loaded = false;
      loadModel(true);
    });
  }
  function setSentimentEngine(engine) {
    var value = String(engine || '').trim();
    if (!value) return;
    if (state.llm.sentiment && String(state.llm.sentiment.engine || '') === value) return;
    FS.api.setSentimentEngine(value).then(function (info) {
      state.llm.sentiment = info || null;
      renderPanelIfActive('model');
      FS.toast({ tone: 'success', title: '情感分析已切换', text: value === 'local' ? '之后生成的报告用本地词典，不消耗 token。' : '' });
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '切换情感分析失败', text: FS.ui.apiErrNote(err) });
    });
  }
  function clearSentimentCache() {
    FS.confirm({
      title: '清空情感打标缓存',
      text: '缓存按文本哈希命中，不随分析引擎变化失效。清空后，下一份报告会把窗口内的文本重新打标（本地词典很快；用模型会按 50 条/批重新请求并产生费用）。',
      confirmText: '清空',
      danger: true,
      onConfirm: function () {
        FS.api.clearSentimentCache().then(function (res) {
          var n = (res && res.cleared) || 0;
          if (res && res.sentiment) state.llm.sentiment = res.sentiment;
          renderPanelIfActive('model');
          FS.toast({ tone: 'success', title: '已清空 ' + n + ' 条打标缓存', text: '下一份报告将重新分析情感。' });
        }).catch(function (err) {
          FS.toast({ tone: 'error', title: '清空缓存失败', text: FS.ui.apiErrNote(err) });
        });
      }
    });
  }
  function setDefaultProvider(id) {
    if (!id) return;
    FS.api.llm.setDefault(id).then(function () {
      FS.toast({ tone: 'success', title: '已设为默认模型 API' });
      state.llm.loaded = false;
      loadModel(true);
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '设为默认失败', text: FS.ui.apiErrNote(err) });
    });
  }
  function deleteProvider(id) {
    var p = providerById(id);
    if (!p) return;
    FS.confirm({
      title: '删除模型 API',
      text: '将删除「' + (p.name || id) + '」及其加密保存的 API Key。已生成的报告不受影响；若它是默认 provider，报告会自动降级为本地模板。',
      confirmText: '删除',
      danger: true,
      onConfirm: function () {
        FS.api.llm.remove(id).then(function () {
          FS.toast({ tone: 'success', title: '模型 API 已删除' });
          state.llm.loaded = false;
          loadModel(true);
        }).catch(function (err) {
          FS.toast({ tone: 'error', title: '删除模型 API 失败', text: FS.ui.apiErrNote(err) });
        });
      }
    });
  }

  /* ------------------------------------------------------------ 交互：通知 */
  function saveNotifySettings(patch, doneTitle) {
    var cfg = state.notify.config || normalizeNotifyConfig(null);
    var body = {
      enabled: patch.enabled !== undefined ? patch.enabled : !!cfg.enabled,
      privacy_mode: patch.privacy_mode !== undefined ? patch.privacy_mode : (cfg.privacy_mode || 'minimal'),
      quiet_hours: patch.quiet_hours !== undefined ? patch.quiet_hours : (cfg.quiet_hours || []),
      muted_until: patch.muted_until !== undefined ? patch.muted_until : (cfg.muted_until || null)
    };
    state.notify.saving = true;
    renderPanelIfActive('notify');
    FS.api.notify.updateSettings(body).then(function (res) {
      if (res && (res.channels || res.worker || res.quiet_hours)) {
        state.notify.config = normalizeNotifyConfig(res);
        state.notify.rules = state.notify.config.rules;
        state.notify.loaded = true;
        state.notify.unimplemented = false;
      }
      FS.toast({ tone: 'success', title: doneTitle || '通知设置已保存' });
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '保存通知设置失败', text: FS.ui.apiErrNote(err) });
    }).finally(function () {
      state.notify.saving = false;
      state.notify.loaded = false;
      loadNotify(true);
    });
  }
  function saveQuietHours() {
    var main = viewEl && viewEl.querySelector('#settings-main');
    if (!main) return;
    var enabledEl = main.querySelector('[data-quiet-enabled]');
    var startEl = main.querySelector('[data-quiet-start]');
    var endEl = main.querySelector('[data-quiet-end]');
    var sevEl = main.querySelector('[data-quiet-severity]');
    var enabled = !!(enabledEl && enabledEl.checked);
    var start = startEl ? startEl.value : '22:00';
    var end = endEl ? endEl.value : '08:00';
    var severity = sevEl ? sevEl.value : 'warn';
    if (enabled && (!start || !end)) { FS.toast({ tone: 'warn', title: '请填写静默时段起止时间' }); return; }
    var quietHours = enabled ? [{ start: start, end: end, severity: severity }] : [];
    saveNotifySettings({ quiet_hours: quietHours }, enabled ? '静默时段已保存（' + start + '–' + end + '）' : '已关闭静默时段');
  }
  function toggleRule(eventType, enabled) {
    var rule = ruleOf(eventType);
    var merged = {
      event_type: eventType,
      enabled: !!enabled,
      min_severity: rule.min_severity || 'info'
    };
    FS.api.notify.updateRules({ rules: [merged] }).then(function () {
      // 就地更新本地规则，避免整页重绘导致开关抖动
      var found = false;
      state.notify.rules = (state.notify.rules || []).map(function (r) {
        if (r && r.event_type === eventType) { found = true; return mergeObj(r, merged); }
        return r;
      });
      if (!found) state.notify.rules.push(merged);
      FS.toast({ tone: enabled ? 'success' : 'info', title: (enabled ? '已订阅：' : '已退订：') + (EVENT_LABELS[eventType] || eventType), duration: 2000 });
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '更新事件订阅失败', text: FS.ui.apiErrNote(err) });
      renderPanelIfActive('notify');
    });
  }
  var EVENT_LABELS = (function () {
    var m = {};
    EVENT_TYPES.forEach(function (e) { m[e.type] = e.label; });
    return m;
  })();
  function mergeObj(base, patch) {
    var out = {};
    Object.keys(base || {}).forEach(function (k) { out[k] = base[k]; });
    Object.keys(patch || {}).forEach(function (k) { out[k] = patch[k]; });
    return out;
  }
  function toggleChannelEnabled(id, enabled) {
    FS.api.notify.updateChannel(id, { enabled: !!enabled }).then(function () {
      FS.toast({ tone: 'info', title: enabled ? '通道已启用' : '通道已停用', duration: 1800 });
      state.notify.loaded = false;
      loadNotify(true);
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '更新通道状态失败', text: FS.ui.apiErrNote(err) });
      renderPanelIfActive('notify');
    });
  }
  function testChannel(id) {
    if (!id || state.notify.testing[id]) return;
    state.notify.testing[id] = true;
    delete state.notify.testResults[id];
    renderPanelIfActive('notify');
    FS.api.notify.testChannel(id).then(function (res) {
      state.notify.testResults[id] = {
        ok: !!(res && res.ok),
        latency_ms: res && res.latency_ms,
        http_status: res && res.http_status,
        error: res && res.error
      };
      if (res && res.ok) FS.toast({ tone: 'success', title: '测试消息已发送', text: res.latency_ms ? Math.round(FS.ui.numOr(res.latency_ms, 0)) + 'ms' : '' });
      else FS.toast({ tone: 'warn', title: '测试发送失败', text: (res && res.error) || '请检查通道配置' });
    }).catch(function (err) {
      state.notify.testResults[id] = { ok: false, error: FS.ui.apiErrNote(err) };
      FS.toast({ tone: 'error', title: '测试发送失败', text: FS.ui.apiErrNote(err) });
    }).finally(function () {
      delete state.notify.testing[id];
      state.notify.loaded = false;
      loadNotify(true);
    });
  }
  function testAllChannels() {
    if (state.notify.testing.all) return;
    state.notify.testing.all = true;
    renderPanelIfActive('notify');
    FS.api.notify.testAll().then(function (res) {
      var failed = res && Array.isArray(res.results) ? res.results.filter(function (r) { return !r.ok; }).length : 0;
      if (res && res.ok) FS.toast({ tone: 'success', title: '测试消息已发送到全部启用通道' });
      else FS.toast({ tone: 'warn', title: '部分通道测试失败', text: (res && res.error) || (failed ? failed + ' 个通道失败，请查看发送记录' : '请检查通道配置') });
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '测试发送失败', text: FS.ui.apiErrNote(err) });
    }).finally(function () {
      state.notify.testing.all = false;
      state.notify.loaded = false;
      loadNotify(true);
    });
  }
  function retryOutbox(id) {
    if (!id) return;
    FS.api.notify.retry(id).then(function () {
      FS.toast({ tone: 'success', title: '已重新加入发送队列' });
      state.notify.loaded = false;
      loadNotify(true);
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '重试失败', text: FS.ui.apiErrNote(err) });
    });
  }
  function deleteChannel(id) {
    var c = (state.notify.config && state.notify.config.channels || []).filter(function (x) { return x.channel_id === id; })[0];
    FS.confirm({
      title: '删除通知通道',
      text: '将删除「' + ((c && c.name) || id) + '」及其加密保存的密钥；队列中未发送的消息会标记跳过。',
      confirmText: '删除',
      danger: true,
      onConfirm: function () {
        FS.api.notify.removeChannel(id).then(function () {
          FS.toast({ tone: 'success', title: '通道已删除' });
          state.notify.loaded = false;
          loadNotify(true);
        }).catch(function (err) {
          FS.toast({ tone: 'error', title: '删除通道失败', text: FS.ui.apiErrNote(err) });
        });
      }
    });
  }

  /* 通道表单 */
  function channelFieldsHtml(type, channel) {
    var cfg = (channel && channel.config) || {};
    var f = [];
    if (type === 'smtp') {
      f.push('<div class="form-cols">' +
        FS.ui.fieldHtml({ id: 'ch-host', label: 'SMTP 服务器', value: cfg.host || '', placeholder: 'smtp.qq.com', hint: '例如 smtp.qq.com / smtp.163.com / smtp.exmail.qq.com' }) +
        FS.ui.fieldHtml({ id: 'ch-port', label: '端口', value: cfg.port || 465, type: 'number', attrs: ' min="1" max="65535"' }) +
        '</div>');
      f.push('<div class="form-cols">' +
        FS.ui.selectFieldHtml({
          id: 'ch-security', label: '加密方式', value: cfg.security || 'ssl',
          options: [{ value: 'ssl', label: 'SSL（465）' }, { value: 'starttls', label: 'STARTTLS（587）' }, { value: 'none', label: '无加密（内网）' }]
        }) +
        FS.ui.fieldHtml({ id: 'ch-username', label: '用户名', value: cfg.username || '', placeholder: '填完整邮箱，与发件人相同', hint: '163/QQ 等须填完整邮箱且与发件人一致；留空则按发件人地址登录。' }) +
        '</div>');
      f.push('<div class="form-cols">' +
        FS.ui.fieldHtml({ id: 'ch-from', label: '发件人', value: cfg.from || '', placeholder: 'monitor@example.com' }) +
        FS.ui.fieldHtml({ id: 'ch-to', label: '收件人', value: Array.isArray(cfg.to) ? cfg.to.join(', ') : FS.ui.strOr(cfg.to, ''), placeholder: 'a@example.com, b@example.com', hint: '多个收件人用逗号分隔。' }) +
        '</div>');
      f.push(secretFieldHtml({
        id: 'ch-secret', label: '授权码 / 密码',
        optional: channel ? '留空 = 保留原授权码' : '只写入，不读取',
        placeholder: channel && channel.secret_configured ? '已配置 ' + (channel.key_masked || '****') + '，留空保留' : '邮箱的 SMTP 授权码（不是登录密码）',
        hint: 'QQ/163 邮箱需在邮箱设置中开启 SMTP 并生成授权码；授权码由本地服务用 DPAPI 加密保存。'
      }));
    } else if (type === 'bark') {
      f.push('<div class="form-cols">' +
        FS.ui.fieldHtml({ id: 'ch-server', label: '服务器地址', value: cfg.server_url || '', placeholder: 'https://api.day.app', hint: '使用官方服务可留空；自建 Bark 服务填完整 https 地址。' }) +
        FS.ui.selectFieldHtml({
          id: 'ch-level', label: '通知级别', value: cfg.level || 'active',
          options: [{ value: 'active', label: 'active（默认）' }, { value: 'timeSensitive', label: 'timeSensitive（时效）' }, { value: 'critical', label: 'critical（强提醒）' }, { value: 'passive', label: 'passive（静默）' }]
        }) +
        FS.ui.fieldHtml({ id: 'ch-group', label: '分组', value: cfg.group || '', placeholder: '可选，例如 舆情监测' }) +
        FS.ui.fieldHtml({ id: 'ch-sound', label: '提示音', value: cfg.sound || '', placeholder: '可选，例如 minuet' }) +
        '</div>');
      f.push(secretFieldHtml({
        id: 'ch-secret', label: 'Device Key',
        optional: channel ? '留空 = 保留原 device key' : '只写入，不读取',
        placeholder: channel && channel.secret_configured ? '已配置 ' + (channel.key_masked || '****') + '，留空保留' : 'Bark App 中的设备 key',
        hint: '从 Bark App 首页复制设备 key；仅发送到 api.day.app 或你填写的自建 https 地址。'
      }));
    } else if (type === 'wecom_bot') {
      f.push(secretFieldHtml({
        id: 'ch-secret', label: 'Webhook URL',
        optional: channel ? '留空 = 保留原 Webhook' : '只写入，不读取',
        placeholder: channel && channel.secret_configured ? '已配置 ' + (channel.key_masked || '****') + '，留空保留' : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
        hint: '企业微信群 → 群机器人 → 添加机器人，复制 Webhook 地址；URL 含密钥，按密钥加密存储，界面只显示脱敏。'
      }));
    } else if (type === 'serverchan') {
      f.push(secretFieldHtml({
        id: 'ch-secret', label: 'SENDKEY',
        optional: channel ? '留空 = 保留原 SENDKEY' : '只写入，不读取',
        placeholder: channel && channel.secret_configured ? '已配置 ' + (channel.key_masked || '****') + '，留空保留' : 'SCT... / 或完整 SendKey',
        hint: 'Server酱³ / Turbo 的 SendKey，消息会推送到绑定微信。'
      }));
    } else {
      f.push(secretFieldHtml({
        id: 'ch-secret', label: 'Webhook URL',
        optional: channel ? '留空 = 保留原地址' : '只写入，不读取',
        placeholder: channel && channel.secret_configured ? '已配置 ' + (channel.key_masked || '****') + '，留空保留' : 'https://example.com/hooks/opinionlens',
        hint: '仅允许 https；URL 本身按密钥加密存储，不会回显。POST 内容为 JSON：{event, title, body}。'
      }));
    }
    return '<div class="ch-fields">' + f.join('') + '</div>';
  }
  function openChannelModal(channel) {
    var editing = !!channel;
    var type = channel ? channel.type : 'smtp';
    var body =
      '<div class="form">' +
        '<div class="form-cols">' +
          FS.ui.fieldHtml({ id: 'ch-name', label: '通道名称', value: channel ? channel.name : '', placeholder: '例如：运维群机器人 / 我的邮箱' }) +
          (editing
            ? '<div class="field"><label class="field-label">通道类型</label><div class="readonly-box">' + FS.icon(channelTypeMeta(type).icon) + '<span>' + esc(channelTypeLabel(type)) + '</span></div>' +
              '<div class="field-hint">类型创建后不可修改；如需更换请删除后重新添加。</div></div>'
            : FS.ui.selectFieldHtml({
                id: 'ch-type', label: '通道类型', value: type,
                options: CHANNEL_TYPES.map(function (t) { return { value: t.id, label: t.label + ' · ' + t.desc }; }),
                hint: '选择类型后填写对应配置。'
              })) +
        '</div>' +
        '<div id="ch-fields-wrap">' + channelFieldsHtml(type, channel) + '</div>' +
      '</div>';
    openModalWith({
      title: editing ? '编辑通知通道' : '新增通知通道',
      subtitle: editing ? '修改通道配置；密钥留空表示保留原值' : '通知仅在应用运行时发送；密钥由本地服务加密保存',
      size: 'lg',
      body: body,
      footer: '<button class="btn btn-ghost" data-modal-cancel>取消</button>' +
        '<button class="btn btn-primary" data-modal-save>' + FS.icon('check') + (editing ? '保存修改' : '创建通道') + '</button>',
      onMount: function (el, handle) {
        bindRevealButtons(el);
        var typeEl = el.querySelector('#ch-type');
        if (typeEl) {
          typeEl.addEventListener('change', function () {
            var wrap = el.querySelector('#ch-fields-wrap');
            if (wrap) { wrap.innerHTML = channelFieldsHtml(typeEl.value, null); bindRevealButtons(wrap); }
          });
        }
        el.querySelector('[data-modal-cancel]').addEventListener('click', handle.close);
        el.querySelector('[data-modal-save]').addEventListener('click', function () {
          saveChannelModal(el, handle, channel);
        });
      }
    });
  }
  function saveChannelModal(el, handle, channel) {
    var editing = !!channel;
    var typeEl = el.querySelector('#ch-type');
    var type = editing ? channel.type : (typeEl ? typeEl.value : 'smtp');
    var name = String((el.querySelector('#ch-name') || {}).value || '').trim();
    if (!name) { FS.toast({ tone: 'warn', title: '请填写通道名称' }); return; }
    var config = {};
    var secret = '';
    var secretEl = el.querySelector('#ch-secret');
    secret = secretEl ? String(secretEl.value || '').trim() : '';
    if (type === 'smtp') {
      var host = String(valOf(el, '#ch-host')).trim();
      var from = String(valOf(el, '#ch-from')).trim();
      var toRaw = String(valOf(el, '#ch-to')).trim();
      var username = String(valOf(el, '#ch-username')).trim();
      var security = String(valOf(el, '#ch-security') || 'ssl');
      config = {
        host: host,
        port: FS.ui.numOr(valOf(el, '#ch-port'), security === 'ssl' ? 465 : 587),
        security: security,
        username: username,
        from: from,
        to: toRaw.split(/[,，;；\s]+/).filter(Boolean)
      };
      if (!host || !from || !config.to.length) { FS.toast({ tone: 'warn', title: '请填写 SMTP 服务器、发件人与收件人' }); return; }
      if (!editing && !secret) { FS.toast({ tone: 'warn', title: '请填写 SMTP 授权码 / 密码' }); return; }
    } else if (type === 'bark') {
      config = {
        server_url: String(valOf(el, '#ch-server')).trim(),
        group: String(valOf(el, '#ch-group')).trim(),
        level: String(valOf(el, '#ch-level') || 'active'),
        sound: String(valOf(el, '#ch-sound')).trim()
      };
      if (!editing && !secret) { FS.toast({ tone: 'warn', title: '请填写 Bark Device Key' }); return; }
    } else {
      if (!editing && !secret) { FS.toast({ tone: 'warn', title: '请填写密钥 / Webhook 地址' }); return; }
      if (secret && type !== 'serverchan' && !/^https:\/\//i.test(secret) && type !== 'wecom_bot') {
        FS.toast({ tone: 'warn', title: 'Webhook 仅支持 https 地址' });
        return;
      }
    }
    var payload = { type: type, name: name, enabled: channel ? channel.enabled !== false : true, config: config };
    if (secret) payload.secret = secret;
    else if (editing) payload.clear_secret = false;
    var btn = el.querySelector('[data-modal-save]');
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>保存中…'; }
    var req = editing ? FS.api.notify.updateChannel(channel.channel_id, payload) : FS.api.notify.createChannel(payload);
    req.then(function () {
      FS.toast({ tone: 'success', title: editing ? '通道已更新' : '通道已创建', text: secret ? '密钥已加密保存（界面只显示脱敏值）。' : '' });
      handle.close();
      state.notify.loaded = false;
      loadNotify(true);
    }).catch(function (err) {
      if (btn) { btn.disabled = false; btn.innerHTML = FS.icon('check') + '保存'; }
      FS.toast({ tone: 'error', title: editing ? '保存通道失败' : '创建通道失败', text: FS.ui.apiErrNote(err) });
    });
  }
  function valOf(el, sel) {
    var node = el.querySelector(sel);
    return node ? node.value : '';
  }

  /* ------------------------------------------------------------ 交互：账号池 */
  function savePoolSettings() {
    var main = viewEl && viewEl.querySelector('#settings-main');
    if (!main) return;
    var body = {
      default_strategy: String(valOf(main, '#pool-strategy') || 'lru'),
      platform_min_interval_s: Math.max(0, Math.round(FS.ui.numOr(valOf(main, '#pool-interval'), 30))),
      limits: {
        daily_runs: Math.max(1, Math.round(FS.ui.numOr(valOf(main, '#pool-runs'), 20))),
        daily_saved_items: Math.max(0, Math.round(FS.ui.numOr(valOf(main, '#pool-items'), 2000)))
      }
    };
    state.pool.saving = true;
    renderPanelIfActive('pool');
    FS.api.pool.saveSettings(body).then(function () {
      state.pool.settings = body;
      FS.toast({ tone: 'success', title: '账号池设置已保存' });
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '保存账号池设置失败', text: FS.ui.apiErrNote(err) });
    }).finally(function () {
      state.pool.saving = false;
      state.pool.loaded = false;
      loadPool(true);
    });
  }
  /* ------------------------------------------------------------ 关于页动作 */
  function openDataDir() {
    var dir = FS.dataDir();
    if (!dir) { FS.toast({ tone: 'warn', title: '数据目录未知' }); return; }
    FS.openFolder(dir);
  }
  function openLogsDir() {
    var sys = FS.system || {};
    var dir = sys.logs_dir || (FS.dataDir() ? FS.dataDir() + '\\logs' : '');
    if (!dir) { FS.toast({ tone: 'warn', title: '日志目录未知' }); return; }
    FS.openFolder(dir);
  }
  function copyDiag() {
    var st = state;
    var lines = [
      '【舆见 OpinionLens】诊断信息',
      '应用版本：v' + FS.versionLabel(),
      '运行模式：' + FS.mode + (FS.connectionLost ? '（连接中断）' : ''),
      '服务地址：' + ((FS.info && FS.info.baseUrl) || '—'),
      '数据目录：' + (FS.dataDir() || '—'),
      '模型 provider：' + st.llm.providers.length + ' 个' + (st.llm.unimplemented ? '（接口未实现）' : ''),
      '通知通道：' + ((st.notify.config && st.notify.config.channels && st.notify.config.channels.length) || 0) + ' 个' + (st.notify.unimplemented ? '（接口未实现）' : ''),
      '账号池账号：' + st.pool.accounts.length + ' 个' + (st.pool.unimplemented ? '（接口未实现）' : ''),
      '最近错误：' + (FS.lastError || '无')
    ];
    FS.copyText(lines.join('\n'));
  }
  function previewApiToast(title) {
    FS.toast({
      tone: 'warn',
      title: title || '桌面端可用',
      text: FS.previewMode
        ? '静态预览 / 浏览器直开时无法调用桌面端能力，请在安装版应用中操作。'
        : '请重启应用后重试。'
    });
  }

  /* ---------- 关于：软件更新动作 ---------- */
  function startUpdateProgress() {
    if (unsubUpdateProgress || !hasApi('onUpdateProgress')) return;
    try {
      var off = window.fsapi.onUpdateProgress(function (p) {
        if (!p) return;
        var percent = (p.percent === null || p.percent === undefined) ? null : FS.ui.numOr(p.percent, 0);
        state.update.progress = { received: FS.ui.numOr(p.received, 0), total: FS.ui.numOr(p.total, 0), percent: percent };
        /* 首选定点更新进度条：不重建面板，更新说明的 scrollTop / 焦点都不会被重置 */
        if (paintUpdateProgress()) return;
        /* 兜底：进度条不在 DOM 里时才整块重渲染，并按「500ms 或 1%」节流 */
        var st = state.update;
        var now = Date.now();
        var pct = percent === null ? -1 : percent;
        var lastPct = (st.progressRenderedPct === undefined) ? -1 : st.progressRenderedPct;
        if (now - (st.progressRenderedAt || 0) < 500 && Math.abs(pct - lastPct) < 1 && pct !== 100) return;
        st.progressRenderedAt = now;
        st.progressRenderedPct = pct;
        renderPanelIfActive('update');
      });
      unsubUpdateProgress = typeof off === 'function' ? off : null;
    } catch (e) {
      unsubUpdateProgress = null;
    }
  }
  function stopUpdateProgress() {
    if (!unsubUpdateProgress) return;
    try { unsubUpdateProgress(); } catch (e) { /* 订阅已失效 */ }
    unsubUpdateProgress = null;
  }
  function checkForUpdate() {
    var st = state.update;
    if (st.checking) return;
    if (!hasApi('checkUpdate')) { previewApiToast('当前环境不支持检查更新'); return; }
    st.checking = true;
    st.error = '';
    st.dismissed = false;
    renderPanelIfActive('update');
    window.fsapi.checkUpdate().then(function (res) {
      var out = res || {};
      if (out.ok === false) {
        st.result = null;
        st.error = FS.ui.strOr(out.error, '检查更新失败');
        return;
      }
      st.result = out;
      st.checkedAt = new Date().toISOString();
      st.downloadedPath = '';
      st.downloadedSize = 0;
      st.progress = null;
      if (out.hasUpdate === true) {
        FS.toast({ tone: 'info', title: '发现新版本 v' + FS.ui.strOr(out.latest, ''), text: '可在「软件更新」卡片中下载安装包。', duration: 5200 });
      } else {
        FS.toast({ tone: 'success', title: '已是最新版本 v' + FS.ui.strOr(out.latest, FS.versionLabel()) });
      }
    }).catch(function (err) {
      st.result = null;
      st.error = FS.errText(err, '检查更新失败');
    }).finally(function () {
      st.checking = false;
      renderPanelIfActive('update');
    });
  }
  function downloadUpdatePackage(onDone) {
    var st = state.update;
    var r = effectiveUpdate();
    var dl = r && r.download ? r.download : null;
    if (!dl || !dl.url) {
      FS.toast({ tone: 'warn', title: '没有可下载的安装包', text: '请到发布页手动下载。' });
      return;
    }
    if (st.downloading) return;
    if (!hasApi('downloadUpdate')) { previewApiToast('当前环境不支持下载安装包'); return; }
    st.downloading = true;
    st.error = '';
    st.downloadedPath = '';
    st.downloadedSize = 0;
    st.progress = { received: 0, total: FS.ui.numOr(dl.size, 0), percent: 0 };
    startUpdateProgress();
    renderPanelIfActive('update');
    window.fsapi.downloadUpdate({ url: dl.url, name: FS.ui.strOr(dl.name, '') }).then(function (res) {
      var out = res || {};
      if (out.ok === false) {
        st.error = FS.ui.strOr(out.error, '下载安装包失败');
        FS.toast({ tone: 'error', title: '下载安装包失败', text: st.error });
        return;
      }
      st.downloadedPath = FS.ui.strOr(out.path, '');
      st.downloadedSize = FS.ui.numOr(out.size, FS.ui.numOr(dl.size, 0));
      if (st.downloadedPath && typeof onDone === 'function') {
        stopUpdateProgress();
        onDone(st.downloadedPath);
        return;
      }
      FS.toast({ tone: 'success', title: '安装包已下载', text: fmtMB(st.downloadedSize) + '，可点「立即安装」继续。' });
    }).catch(function (err) {
      st.error = FS.errText(err, '下载安装包失败');
      FS.toast({ tone: 'error', title: '下载安装包失败', text: st.error });
    }).finally(function () {
      st.downloading = false;
      st.progress = null;
      stopUpdateProgress();
      renderPanelIfActive('update');
    });
  }
  /** 一键更新：未下载先下载 → app:runUpdateInstaller {silent:true} → 应用自动退出并重启 */
  function installUpdate() {
    var st = state.update;
    if (st.installing || st.downloading) return;
    var r = effectiveUpdate();
    if (!r || r.hasUpdate !== true) { FS.toast({ tone: 'warn', title: '当前没有可安装的新版本', text: '先点「检查更新」看看。' }); return; }
    if (!hasApi('runUpdateInstaller')) { previewApiToast('当前环境不支持一键更新'); return; }
    var runSilent = function (filePath) {
      st.installing = true;
      st.error = '';
      renderPanelIfActive('update');
      window.fsapi.runUpdateInstaller(filePath, { silent: true }).then(function (res) {
        var out = res || {};
        if (out.ok === false) {
          st.installing = false;
          st.error = FS.ui.strOr(out.error, '启动静默安装失败');
          FS.toast({
            tone: 'error',
            title: '一键更新失败',
            text: st.error + '。可点「打开发布页」手动下载安装。',
            duration: 8000
          });
          renderPanelIfActive('update');
          return;
        }
        FS.toast({
          tone: 'success',
          title: out.dryRun ? '（dry-run）已跳过真实安装' : '正在安装，应用将自动重启…',
          text: out.dryRun ? 'dry-run 模式只验证参数与流程，没有运行安装包。' : '安装完成后会自动打开新版本，请勿手动关闭本窗口。',
          duration: 8000
        });
        if (out.dryRun) st.installing = false;
        renderPanelIfActive('update');
      }).catch(function (err) {
        st.installing = false;
        st.error = FS.errText(err, '启动静默安装失败');
        FS.toast({ tone: 'error', title: '一键更新失败', text: st.error });
        renderPanelIfActive('update');
      });
    };
    if (st.downloadedPath) { runSilent(st.downloadedPath); return; }
    var dl = r.download;
    if (!dl || !dl.url) {
      FS.toast({ tone: 'warn', title: '没有可下载的安装包', text: '请点「打开发布页」手动下载。' });
      return;
    }
    downloadUpdatePackage(runSilent);
  }
  /** 跳过此版本：写进 update-state.json，之后的自动检查不再提示它（手动检查仍会显示） */
  function skipUpdateVersion() {
    var st = state.update;
    var r = effectiveUpdate();
    var version = FS.ui.strOr((r && (r.latest || r.tag)) || '', '');
    if (!hasApi('skipUpdate')) { previewApiToast('当前环境不支持跳过版本'); return; }
    window.fsapi.skipUpdate({ version: version }).then(function (res) {
      var out = res || {};
      if (out.ok === false) {
        FS.toast({ tone: 'error', title: '跳过版本失败', text: FS.ui.strOr(out.error, '请稍后重试') });
        return;
      }
      st.skipped = FS.ui.strOr(out.skippedVersion, version);
      st.latest = null;
      st.result = null;
      st.error = '';
      FS.toast({ tone: 'info', title: '已跳过 v' + st.skipped, text: '之后的自动检查不再提示该版本；想更新时点「检查更新」即可。' });
      renderPanelIfActive('update');
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '跳过版本失败', text: FS.errText(err, '请稍后重试') });
    });
  }
  /** 自动检查开关 */
  function setAutoUpdate(enabled) {
    var st = state.update;
    var next = !!enabled;
    var prev = st.auto;
    st.auto = next;
    renderPanelIfActive('update');
    if (!hasApi('setAutoUpdate')) return;
    window.fsapi.setAutoUpdate({ enabled: next }).then(function (res) {
      var out = res || {};
      if (out.ok === false) throw new Error(FS.ui.strOr(out.error, '保存失败'));
      st.auto = out.autoCheckEnabled !== false;
      FS.toast({ tone: 'info', title: st.auto ? '已开启自动检查更新' : '已关闭自动检查更新', duration: 2400 });
      renderPanelIfActive('update');
    }).catch(function (err) {
      st.auto = prev;
      FS.toast({ tone: 'error', title: '保存自动检查设置失败', text: FS.errText(err, '请稍后重试') });
      renderPanelIfActive('update');
    });
  }
  function runInstaller() {
    var filePath = state.update.downloadedPath;
    if (!filePath) { FS.toast({ tone: 'warn', title: '安装包尚未下载' }); return; }
    if (!hasApi('runUpdateInstaller')) { previewApiToast('当前环境不支持运行安装包'); return; }
    FS.confirm({
      title: '运行更新安装包',
      text: '将启动下载好的安装包完成升级，安装过程中应用可能需要关闭。是否继续？',
      confirmText: '运行安装包',
      onConfirm: function () {
        window.fsapi.runUpdateInstaller(filePath).then(function (res) {
          var out = res || {};
          if (out.ok === false) {
            FS.toast({ tone: 'error', title: '无法运行安装包', text: FS.ui.strOr(out.error, '系统拒绝运行该文件') });
            return;
          }
          FS.toast({ tone: 'success', title: '已启动安装包', text: '按安装向导完成后重新打开应用。' });
        }).catch(function (err) {
          FS.toast({ tone: 'error', title: '无法运行安装包', text: FS.errText(err, '系统拒绝运行该文件') });
        });
      }
    });
  }
  function openInstallDir() {
    var info = FS.info || {};
    var dir = String(info.installDir || '');
    if (!dir) { FS.toast({ tone: 'warn', title: '安装位置未知', text: '开发模式下没有安装目录。' }); return; }
    if (!hasApi('openPath')) { previewApiToast('当前环境不支持打开目录'); return; }
    Promise.resolve().then(function () { return window.fsapi.openPath(dir); }).catch(function (err) {
      FS.toast({ tone: 'error', title: '打开安装目录失败', text: FS.ui.apiErrNote(err) });
    });
  }

  function openReleasePage() {
    var r = effectiveUpdate();
    var url = String((r && r.releaseUrl) || '').trim();
    if (!url) { FS.toast({ tone: 'warn', title: '发布页地址为空', text: '请到 GitHub 仓库手动查看版本。' }); return; }
    if (!hasApi('openExternal')) { previewApiToast('当前环境不支持打开链接'); return; }
    Promise.resolve().then(function () {
      return window.fsapi.openExternal(url);
    }).then(function (res) {
      if (res && typeof res === 'object' && res.ok === false) throw new Error(res.error || '系统拒绝打开该链接');
    }).catch(function (err) {
      FS.toast({ tone: 'error', title: '打开发布页失败', text: FS.errText(err, '系统拒绝打开该链接') });
    });
  }

  /* ---------- 关于：数据目录动作 ---------- */
  function startDataDirProgress() {
    if (unsubDataDirProgress || !hasApi('onDataDirProgress')) return;
    try {
      var off = window.fsapi.onDataDirProgress(function (p) {
        if (!p) return;
        var percent = (p.percent === null || p.percent === undefined) ? null : FS.ui.numOr(p.percent, 0);
        state.datadir.progress = { step: FS.ui.strOr(p.step, ''), label: FS.ui.strOr(p.label, ''), percent: percent };
        renderPanelIfActive('update');
      });
      unsubDataDirProgress = typeof off === 'function' ? off : null;
    } catch (e) {
      unsubDataDirProgress = null;
    }
  }
  function stopDataDirProgress() {
    if (!unsubDataDirProgress) return;
    try { unsubDataDirProgress(); } catch (e) { /* 订阅已失效 */ }
    unsubDataDirProgress = null;
  }
  function dataDirErrorText(res) {
    var code = FS.ui.strOr(res && res.code, '');
    if (code === 'DATA_TARGET_OCCUPIED') return '目标目录已有 OpinionLens 数据（app.db），请选择空目录';
    if (code === 'DATA_TARGET_NOT_WRITABLE') return '目标目录不可写，请换一个有写入权限的目录';
    if (code === 'DATA_MIGRATE_FAILED') return FS.ui.strOr(res && res.error, '迁移失败，旧目录未受影响，请稍后重试');
    return FS.ui.strOr(res && res.error, '迁移数据目录失败');
  }
  function chooseDataDir() {
    var st = state.datadir;
    if (st.migrating || st.picking) return;
    if (!hasApi('chooseDataDir') || !hasApi('migrateDataDir')) { previewApiToast('当前环境不支持更改数据目录'); return; }
    st.picking = true;
    st.error = '';
    renderPanelIfActive('update');
    window.fsapi.chooseDataDir().then(function (res) {
      var out = res || {};
      if (!out.ok) {
        if (!out.canceled) st.error = FS.ui.strOr(out.error, '选择目录失败');
        return;
      }
      var target = String(out.path || '').trim();
      if (!target) return;
      st.picking = false;
      renderPanelIfActive('update');
      FS.confirm({
        title: '更改数据目录',
        text: '将停止本地服务，把现有数据复制到 ' + target + '；旧目录保留不删除，迁移完成后应用会自动重启。是否继续？',
        confirmText: '开始迁移',
        onConfirm: function () { migrateDataDir(target); }
      });
    }).catch(function (err) {
      st.error = FS.errText(err, '选择目录失败');
      FS.toast({ tone: 'error', title: '选择目录失败', text: st.error });
    }).finally(function () {
      st.picking = false;
      renderPanelIfActive('update');
    });
  }
  function migrateDataDir(target) {
    var st = state.datadir;
    if (st.migrating) return;
    if (!hasApi('migrateDataDir')) { previewApiToast('当前环境不支持迁移数据目录'); return; }
    st.migrating = true;
    st.error = '';
    st.progress = { step: 'starting', label: '准备迁移…', percent: null };
    startDataDirProgress();
    renderPanelIfActive('update');
    window.fsapi.migrateDataDir(target).then(function (res) {
      var out = res || {};
      if (out.ok === false) {
        st.error = dataDirErrorText(out);
        FS.toast({ tone: 'error', title: '迁移数据目录失败', text: st.error });
        return;
      }
      st.progress = { step: 'restarting', label: '重启应用…', percent: 100 };
      FS.toast({ tone: 'success', title: '已迁移到 ' + FS.ui.strOr(out.target, target), text: '正在重启…', duration: 6000 });
    }).catch(function (err) {
      st.error = FS.errText(err, '迁移数据目录失败');
      FS.toast({ tone: 'error', title: '迁移数据目录失败', text: st.error });
    }).finally(function () {
      st.migrating = false;
      stopDataDirProgress();
      if (st.error) st.progress = null;
      renderPanelIfActive('update');
    });
  }
  function resetDataDir() {
    var st = state.datadir;
    if (st.migrating) return;
    if (!hasApi('resetDataDir')) { previewApiToast('当前环境不支持恢复默认目录'); return; }
    var info = FS.info || {};
    var defaultDir = FS.ui.strOr(info.dataDirDefault, '%APPDATA%\\OpinionLens');
    FS.confirm({
      title: '恢复默认数据目录',
      text: '将数据目录恢复为默认的 ' + defaultDir + ' 并重启应用。当前自定义目录中的文件不会被删除（需要时可先手动复制到默认目录）。是否继续？',
      confirmText: '恢复并重启',
      danger: true,
      onConfirm: function () {
        st.migrating = true;
        st.error = '';
        st.progress = { step: 'restarting', label: '写入配置并重启…', percent: null };
        renderPanelIfActive('update');
        window.fsapi.resetDataDir().then(function (res) {
          var out = res || {};
          if (out.ok === false) {
            st.error = FS.ui.strOr(out.error, '恢复默认目录失败');
            FS.toast({ tone: 'error', title: '恢复默认目录失败', text: st.error });
            return;
          }
          FS.toast({ tone: 'success', title: '已恢复默认数据目录', text: '正在重启…', duration: 6000 });
        }).catch(function (err) {
          st.error = FS.errText(err, '恢复默认目录失败');
          FS.toast({ tone: 'error', title: '恢复默认目录失败', text: st.error });
        }).finally(function () {
          st.migrating = false;
          st.progress = null;
          renderPanelIfActive('update');
        });
      }
    });
  }

  /* ------------------------------------------------------------ 事件绑定 */
  function openModalWith(opts) {
    var h = FS.modal(opts);
    var handle = {
      el: h.el,
      layer: h.layer,
      close: function () {
        var i = openModals.indexOf(handle);
        if (i >= 0) openModals.splice(i, 1);
        h.close();
      }
    };
    openModals.push(handle);
    return handle;
  }
  function bindRevealButtons(root) {
    (root || viewEl || document).querySelectorAll('[data-reveal]').forEach(function (btn) {
      if (btn.__revealBound) return;
      btn.__revealBound = true;
      btn.addEventListener('click', function () {
        var input = document.getElementById(btn.getAttribute('data-reveal'));
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
      });
    });
  }
  function onViewClick(e) {
    var target = e.target;
    if (!target || !target.closest) return;
    var tabBtn = target.closest('[data-settings-tab]');
    if (tabBtn) { switchTab(tabBtn.getAttribute('data-settings-tab')); return; }
    var schedBtn = target.closest('[data-schedule-act]');
    if (schedBtn) {
      scheduleAction(schedBtn.getAttribute('data-schedule-act'), schedBtn.getAttribute('data-job') || '');
      return;
    }
    var btn = target.closest('[data-settings-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-settings-act');
    var id = btn.getAttribute('data-id') || '';
    switch (act) {
      case 'add-provider': openProviderModal(null); break;
      case 'edit-provider': openProviderModal(providerById(id)); break;
      case 'delete-provider': deleteProvider(id); break;
      case 'test-provider': testProvider(id); break;
      case 'default-provider': setDefaultProvider(id); break;
      case 'set-sentiment-engine': setSentimentEngine(btn.getAttribute('data-engine') || ''); break;
      case 'clear-sentiment-cache': clearSentimentCache(); break;
      case 'refresh-model': state.llm.loaded = false; loadModel(true); break;
      case 'add-channel': openChannelModal(null); break;
      case 'edit-channel': openChannelModal(channelById(id)); break;
      case 'delete-channel': deleteChannel(id); break;
      case 'test-channel': testChannel(id); break;
      case 'test-all': testAllChannels(); break;
      case 'retry-outbox': retryOutbox(id); break;
      case 'refresh-notify': state.notify.loaded = false; loadNotify(true); break;
      case 'refresh-outbox': loadOutboxLogs().then(function () { renderPanelIfActive('notify'); }); break;
      case 'save-quiet': saveQuietHours(); break;
      case 'refresh-pool': state.pool.loaded = false; loadPool(true); break;
      case 'save-pool': savePoolSettings(); break;
      case 'open-data-dir': openDataDir(); break;
      case 'open-install-dir': openInstallDir(); break;
      case 'open-logs-dir': openLogsDir(); break;
      case 'copy-diag': copyDiag(); break;
      case 'check-update': checkForUpdate(); break;
      case 'download-update': downloadUpdatePackage(); break;
      case 'install-update': installUpdate(); break;
      case 'skip-update': skipUpdateVersion(); break;
      case 'run-installer': runInstaller(); break;
      case 'open-release': openReleasePage(); break;
      case 'open-support': openSupportPage(); break;
      case 'open-repository': openRepositoryPage(); break;
      case 'choose-data-dir': chooseDataDir(); break;
      case 'reset-data-dir': resetDataDir(); break;
      default: break;
    }
  }
  function channelById(id) {
    var list = (state.notify.config && state.notify.config.channels) || [];
    return list.filter(function (c) { return c.channel_id === id; })[0] || null;
  }
  function onViewChange(e) {
    var t = e.target;
    if (!t || !t.hasAttribute) return;
    if (t.id === 'auto-launch-toggle') {
      setAutoLaunch(!!t.checked);
      return;
    }
    if (t.hasAttribute('data-auto-update')) {
      setAutoUpdate(!!t.checked);
      return;
    }
    if (t.hasAttribute('data-notify-enabled')) {
      saveNotifySettings({ enabled: !!t.checked }, t.checked ? '通知推送已启用' : '通知推送已关闭');
      return;
    }
    if (t.hasAttribute('data-notify-privacy')) {
      saveNotifySettings({ privacy_mode: t.value }, '隐私模式已更新（' + t.value + '）');
      return;
    }
    if (t.hasAttribute('data-rule-toggle')) {
      toggleRule(t.getAttribute('data-rule-toggle'), t.checked);
      return;
    }
    if (t.hasAttribute('data-channel-enabled')) {
      toggleChannelEnabled(t.getAttribute('data-channel-enabled'), t.checked);
      return;
    }
  }
  function onViewKeydown(e) {
    var target = e.target;
    if (!target || !target.closest) return;
    var tabBtn = target.closest('[data-settings-tab]');
    if (!tabBtn) return;
    /* 顶部 tab：左右方向键切换（上下键保留为别名，兼容旧习惯） */
    var el = tabBtn.closest('.settings-tabs');
    if (!el) return;
    var items = Array.prototype.slice.call(el.querySelectorAll('[data-settings-tab]'));
    var idx = items.indexOf(tabBtn);
    var next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % items.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    if (next < 0) return;
    e.preventDefault();
    var targetId = items[next].getAttribute('data-settings-tab');
    switchTab(targetId);
    var fresh = viewEl && viewEl.querySelector('[data-settings-tab="' + targetId + '"]');
    if (fresh) fresh.focus({ preventScroll: true });
  }
  function bindPageEvents(el) {
    if (el.__fsSettingsHandlers) {
      var h = el.__fsSettingsHandlers;
      el.removeEventListener('click', h.click);
      el.removeEventListener('change', h.change);
      el.removeEventListener('keydown', h.keydown);
    }
    el.addEventListener('click', onViewClick);
    el.addEventListener('change', onViewChange);
    el.addEventListener('keydown', onViewKeydown);
    el.__fsSettingsHandlers = { click: onViewClick, change: onViewChange, keydown: onViewKeydown };
  }
  function unbindPageEvents(el) {
    if (!el || !el.__fsSettingsHandlers) return;
    var h = el.__fsSettingsHandlers;
    el.removeEventListener('click', h.click);
    el.removeEventListener('change', h.change);
    el.removeEventListener('keydown', h.keydown);
    delete el.__fsSettingsHandlers;
  }
  function closeModals() {
    openModals.slice().forEach(function (m) {
      try { m.close(); } catch (e) { /* noop */ }
    });
    openModals = [];
  }

  /* ------------------------------------------------------------ 跨页入口：顶栏版本号 → 软件更新 */
  var pendingPanelTab = '';

  /** 顶栏「版本」点击：切到设置页并打开指定小节（data / update / model …） */
  FS.openSettingsPanel = function (tab) {
    var target = String(tab || '').trim() || 'model';
    if (FS.currentView === FS.views.settings) {
      switchTab(target);
      return true;
    }
    pendingPanelTab = target;
    if (typeof FS.go === 'function') {
      FS.go('settings');
      return true;
    }
    pendingPanelTab = '';
    return false;
  };
  function takePendingPanelTab() {
    if (!pendingPanelTab) return '';
    var tab = pendingPanelTab;
    pendingPanelTab = '';
    return tab;
  }

  /* ------------------------------------------------------------ 跨页入口：报告中心 → 模型 API 配置 */
  var providerSetupAt = 0;   // >0 = 已请求：设置页下次渲染后自动打开「新增 provider」弹窗

  /** 报告中心「前往配置」入口：切到设置页的 model tab 并直接打开新增 provider 弹窗（不覆盖现有配置） */
  FS.openModelProviderSetup = function () {
    closeModelPicker(false);
    if (FS.currentView === FS.views.settings) {
      if (state.tab !== 'model') switchTab('model');
      openProviderModal(null);
      return true;
    }
    providerSetupAt = Date.now();
    if (typeof FS.go === 'function') { FS.go('settings'); return true; }
    providerSetupAt = 0;
    return false;
  };
  function takeProviderSetupRequest() {
    if (!providerSetupAt) return false;
    /* 路由没把设置页切过来（离线引导页 / 切页失败）时自动作废，避免以后手动进设置页突然弹窗 */
    var fresh = (Date.now() - providerSetupAt) < 8000;
    providerSetupAt = 0;
    return fresh;
  }

  /* 启动后自动检查发现更新：主进程推一次事件，这里只记状态并刷新卡片，不弹窗打扰。
     订阅随页面模块常驻（设置页是单例视图，切页不会销毁模块），故不做取消订阅。 */
  function initUpdateEvents() {
    if (!hasApi('onUpdateAvailable')) return;
    try {
      window.fsapi.onUpdateAvailable(onUpdateAvailableEvent);
    } catch (e) {
      /* 订阅失败不影响页面其它功能 */
    }
  }
  initUpdateEvents();

  /* ------------------------------------------------------------ 页面注册 */
  FS.views.settings = {
    render: function (el) {
      viewEl = el;
      bindPageEvents(el);
      var pendingTab = takePendingPanelTab();
      if (pendingTab && pendingTab !== state.tab) {
        state.tab = pendingTab;
        panelEnterPending = true;
      }
      var setup = takeProviderSetupRequest();
      if (setup && state.tab !== 'model') {
        state.tab = 'model';
        panelEnterPending = true;
      }
      render();
      bindRevealButtons(el);
      if (setup) openProviderModal(null);
    },
    refresh: function () {
      var tab = state.tab;
      if (tab === 'model') { state.llm.loaded = false; loadModel(true); }
      else if (tab === 'notify') { state.notify.loaded = false; loadNotify(true); }
      else if (tab === 'pool') { state.pool.loaded = false; loadPool(true); }
      FS.toast({ tone: 'info', title: '正在刷新设置…', duration: 1600 });
    },
    destroy: function () {
      stopUpdateProgress();
      stopDataDirProgress();
      unbindPageEvents(viewEl);
      closeModals();
    }
  };
})();
