// ==UserScript==
// @name         Arena.ai 自动「继续工作」
// @name:en      Arena.ai Auto Continue
// @namespace    https://github.com/Limkon/youhou
// @version      1.3.3
// @description  在 arena.ai 上，只要弹出「继续工作 / Continue working / 继续」这类询问按钮，就自动帮你点掉，长任务不再中途停下。
// @author       Limkon
// @match        https://arena.ai/*
// @match        https://*.arena.ai/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @license      MIT
// ==/UserScript==

/* global GM_getValue, GM_setValue, GM_registerMenuCommand */

(function () {
  'use strict';

  /* =========================================================
   * 0. 小工具
   * ========================================================= */
  const IS_TOP = (() => {
    try { return window.top === window.self; } catch (e) { return false; }
  })();
  const log = (...args) => console.log('%c[自动继续]', 'color:#60a5fa;font-weight:600', ...args);
  const now = () => Date.now();
  const randomBetween = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

  /* =========================================================
   * 1. 配置（优先 GM 存储，退化为 localStorage）
   * ========================================================= */
  const CFG_KEY = 'arena_auto_continue_cfg_v1';

  const DEFAULTS = {
    enabled: true,        // 总开关
    delay: 700,           // 随机点击延时的基准值（ms）
    cooldown: 1500,       // 两次自动点击之间的最小间隔（ms）
    onlyInDialog: false,  // 只在弹窗/模态框里点击（更保守）
    uiHidden: false,      // 是否隐藏左下角悬浮按钮
  };

  const store = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') {
          const v = GM_getValue(key, null);
          if (v !== null && v !== undefined) return typeof v === 'string' ? JSON.parse(v) : v;
          return fallback;
        }
      } catch (e) { /* ignore */ }
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') {
          GM_setValue(key, value);
          return;
        }
      } catch (e) { /* ignore */ }
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
    },
  };

  const cfg = Object.assign({}, DEFAULTS, store.get(CFG_KEY, {}) || {});
  const saveCfg = () => store.set(CFG_KEY, cfg);

  /* =========================================================
   * 2. 文案识别
   *    把文字里的空白/标点/emoji 全部去掉再比较，
   *    所以「继续工作 →」「继续工作…」「Continue working」都能命中。
   * ========================================================= */

  // 强匹配：几乎只可能是「继续干活」的按钮
  const STRONG_PHRASES = [
    '继续工作', '继续任务', '继续执行', '继续运行', '继续生成', '继续干活',
    '继续吧', '好的继续', '好的，继续',
    'continue working', 'continue the work', 'keep working', 'keep going',
    'continue the task', 'continue generating', 'resume working', 'carry on',
  ];

  // 弱匹配：常见但通用的词，只在弹窗里（或开启对应设置时）才会点
  const WEAK_PHRASES = [
    '继续', '继续执行任务',
    'continue', 'resume', 'proceed', 'go on',
  ];

  const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

  function normalize(text) {
    if (!text) return '';
    return String(text)
      .replace(ZERO_WIDTH, '')
      // 去掉所有空白、标点、符号（含 emoji、箭头、全角标点）
      .replace(/[\p{P}\p{S}\p{Z}\s]/gu, '')
      .toLowerCase();
  }

  const STRONG = new Set(STRONG_PHRASES.map(normalize));
  const WEAK = new Set(WEAK_PHRASES.map(normalize));

  const CANDIDATE_SEL = [
    'button',
    '[role="button"]',
    'input[type="button"]',
    'input[type="submit"]',
    '[role="link"]',
    'a[href]',
  ].join(',');

  const DIALOG_SEL = [
    '[role="dialog"]',
    '[role="alertdialog"]',
    'dialog[open]',
    '[aria-modal="true"]',
  ].join(',');

  /** 跨 Shadow DOM 的 closest */
  function closestAcross(el, selector) {
    let node = el;
    while (node) {
      if (node.nodeType === 1 && node.matches && node.matches(selector)) return node;
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
    }
    return null;
  }

  /** 是否是自己注入的 UI（绝不能点自己） */
  function isOwnUI(el) {
    let node = el;
    while (node) {
      if (node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-yyh-ui')) return true;
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
    }
    return false;
  }

  /**
   * 读取元素的候选文案。
   * 用 textContent 而不是 innerText：不触发重排，速度更快。
   */
  function readTexts(el) {
    const texts = [];
    if (el.tagName === 'INPUT') {
      texts.push(el.value);
    } else {
      texts.push(el.textContent);
    }
    texts.push(el.getAttribute('aria-label'));
    texts.push(el.getAttribute('title'));
    return texts.filter((t) => t && t.trim());
  }

  /** 返回匹配到的层级：2 = 强匹配，1 = 弱匹配，0 = 不匹配 */
  function matchTier(el) {
    let tier = 0;
    for (const text of readTexts(el)) {
      const norm = normalize(text);
      if (!norm) continue;
      if (STRONG.has(norm)) return 2;
      if (WEAK.has(norm)) tier = 1;
    }
    return tier;
  }

  function isDisabled(el) {
    if (el.disabled === true) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if (el.closest && el.closest('fieldset[disabled]')) return true;
    const cs = getComputedStyle(el);
    if (cs.pointerEvents === 'none') return true;
    return false;
  }

  function isVisible(el) {
    if (!el.isConnected) return false;
    if (isDisabled(el)) return false;

    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (parseFloat(cs.opacity) < 0.05) return false;
    if (closestAcross(el, '[aria-hidden="true"], [inert]')) return false;

    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;

    // 允许略微超出视口（有些弹窗贴边），但完全在屏幕外的不要点
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    if (rect.right < -40 || rect.bottom < -40 || rect.left > vw + 40 || rect.top > vh + 40) return false;

    return true;
  }

  /* =========================================================
   * 3. 收集候选元素（含开放的 Shadow DOM）
   * ========================================================= */
  let shadowRoots = [];
  let tickCount = 0;

  function refreshShadowRoots() {
    const found = [];
    const visit = (root, depth) => {
      if (depth > 4) return;
      let els;
      try { els = root.querySelectorAll('*'); } catch (e) { return; }
      for (const el of els) {
        if (!el.shadowRoot) continue;
        if (isOwnUI(el)) continue;
        found.push(el.shadowRoot);
        visit(el.shadowRoot, depth + 1);
      }
    };
    try { visit(document, 0); } catch (e) { /* ignore */ }
    shadowRoots = found;
  }

  function collectCandidates() {
    const roots = [document, ...shadowRoots];
    const out = [];
    const seen = new Set();
    for (const root of roots) {
      let els;
      try { els = root.querySelectorAll(CANDIDATE_SEL); } catch (e) { continue; }
      for (const el of els) {
        if (seen.has(el)) continue;
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  /* =========================================================
   * 4. 挑选「最该点」的那个按钮
   * ========================================================= */
  function findBestCandidate() {
    const candidates = collectCandidates();
    const matches = [];

    for (const el of candidates) {
      if (isOwnUI(el)) continue;
      const tier = matchTier(el);
      if (!tier) continue;
      matches.push({ el, tier, text: (readTexts(el)[0] || '').trim().slice(0, 40) });
    }
    if (!matches.length) return null;

    // 外层容器和内层文字都命中时，保留最内层的：
    // 点内层元素，事件会冒泡到外层，两边 handler 都能收到。
    const finalists = matches.filter((m) => {
      return !matches.some((other) => other !== m && m.el.contains(other.el));
    });

    let best = null;
    for (const m of finalists) {
      const el = m.el;
      if (!isVisible(el)) continue;

      const inDialog = !!closestAcross(el, DIALOG_SEL);
      if ((cfg.onlyInDialog || m.tier === 1) && !inDialog) continue;

      let score = m.tier === 2 ? 100 : 40;
      if (inDialog) score += 60;
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') score += 10;
      if (el.tagName === 'A') score -= 20;

      if (!best || score > best.score) best = { el, score, text: m.text };
    }
    return best;
  }

  /* =========================================================
   * 5. 点击（尽量模拟真人：pointer → mouse → click）
   * ========================================================= */
  function flash(el) {
    try {
      const prev = el.style.outline;
      const prevOffset = el.style.outlineOffset;
      el.style.outline = '2px solid #22c55e';
      el.style.outlineOffset = '2px';
      setTimeout(() => {
        el.style.outline = prev;
        el.style.outlineOffset = prevOffset;
      }, 600);
    } catch (e) { /* ignore */ }
  }

  function doClick(el) {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0,
      detail: 1,
    };

    const PointerCtor = window.PointerEvent || window.MouseEvent;

    const firePointer = (type, buttons) => {
      try {
        el.dispatchEvent(new PointerCtor(type, Object.assign({}, base, {
          buttons,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        })));
      } catch (e) { /* ignore */ }
    };
    const fireMouse = (type, buttons) => {
      try {
        el.dispatchEvent(new MouseEvent(type, Object.assign({}, base, { buttons })));
      } catch (e) { /* ignore */ }
    };

    firePointer('pointerover', 0);
    fireMouse('mouseover', 0);
    firePointer('pointerdown', 1);
    fireMouse('mousedown', 1);
    firePointer('pointerup', 0);
    fireMouse('mouseup', 0);
    try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }

    // 只调用原生 click()，避免我们自己再派发一次 click 导致 handler 执行两遍
    try { el.click(); } catch (e) { log('click() 失败', e); }

    flash(el);
  }

  /* =========================================================
   * 6. 主循环
   * ========================================================= */
  let lastClickAt = 0;
  let clickCount = 0;
  let pendingTimer = null;
  let pendingEl = null;

  // 每个页面地址记录已处理的提示数量，刷新后不重复发送旧提示。
  const LIMIT_TEXT = 'The agent reached the tool-call limit for this turn. Send a message to continue where it left off.';
  let limitKey = '';
  let handledLimitCount = 0;
  let limitAttempted = false;
  let baselineUntil = 0;
  let buttonLocked = false;
  let buttonAbsentSince = 0;
  let buttonKey = '';
  function syncLimitPage() {
    const key = 'arena_auto_continue_limit:' + location.pathname + location.search;
    if (key === limitKey) return;
    limitKey = key;
    buttonKey = key + ':button-locked';
    limitAttempted = false;
    try { limitAttempted = sessionStorage.getItem(key + ':attempted') === '1'; } catch (e) { limitAttempted = true; }
    buttonLocked = false;
    buttonAbsentSince = 0;
    try { buttonLocked = sessionStorage.getItem(buttonKey) === '1'; } catch (e) { /* ignore */ }
    // 页面进入后先观察历史内容；已存在的提示不自动续发。
    baselineUntil = now() + 5000;
    handledLimitCount = 0;
    try { handledLimitCount = Number(sessionStorage.getItem(key)) || 0; } catch (e) { /* ignore */ }
  }

  function limitNotices() {
    // 文案可能被多个 span / font 标签拆开；仅检查最小的匹配容器，
    // 避免把整个对话区域当作一个提示，也避免嵌套元素重复计数。
    const matches = new Set();
    const checked = new Set();
    const expected = normalize(LIMIT_TEXT);
    for (const root of [document, ...shadowRoots]) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        let el = node.parentElement;
        if (!el || isOwnUI(el) || el.closest('textarea, input, [contenteditable="true"], script, style')) continue;
        for (let depth = 0; el && depth < 12; depth++, el = el.parentElement) {
          if (checked.has(el)) continue;
          checked.add(el);
          const text = el.textContent || '';
          if (text.length > 600) break;
          if (!normalize(text).includes(expected)) continue;
          if (closestAcross(el, '[hidden], [aria-hidden="true"], [inert]')) continue;
          const style = getComputedStyle(el);
          if (style.display !== 'none' && style.visibility !== 'hidden') matches.add(el);
        }
      }
    }
    const all = Array.from(matches);
    return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
  }

  function updateButtonLock() {
    if (!buttonLocked) return;
    // 禁用中的按钮也视为仍然存在，避免请求进行中重新解锁。
    const present = collectCandidates().some((el) => {
      if (isOwnUI(el) || !matchTier(el) || !el.isConnected) return false;
      if (closestAcross(el, '[hidden], [aria-hidden="true"], [inert]')) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
    if (present) { buttonAbsentSince = 0; return; }
    if (!buttonAbsentSince) buttonAbsentSince = now();
    if (now() - buttonAbsentSince < 10000) return;
    buttonLocked = false;
    try { sessionStorage.removeItem(buttonKey); } catch (e) { /* ignore */ }
    log('继续按钮已消失，重新等待下一次提示');
  }

  function findComposer() {
    const editors = [];
    for (const root of [document, ...shadowRoots]) {
      for (const el of root.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-placeholder], [contenteditable="true"][data-lexical-editor]')) {
        if (!isOwnUI(el) && !el.readOnly && isVisible(el)) editors.push(el);
      }
    }
    return editors.length === 1 ? editors[0] : null;
  }

  function editorText(el) {
    return el.tagName === 'TEXTAREA' ? el.value : el.textContent;
  }

  function findSendButton(editor) {
    // 在所属表单内或逐级搜索附近容器，不因附件等其他按钮提前停止。
    const form = editor.closest('form');
    let scope = form || editor.parentElement;
    for (let depth = 0; scope && depth < 6; depth++, scope = form ? null : scope.parentElement) {
      const buttons = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((button) => {
        if (isOwnUI(button)) return false;
        const labels = [button.getAttribute('aria-label'), button.getAttribute('title'), button.textContent].map((s) => (s || '').trim()).filter(Boolean);
        if (labels.some((label) => /stop|cancel|停止|取消/i.test(label))) return false;
        return button.getAttribute('data-perf-target') === 'send' || labels.some((label) => /^(send|send message|发送|发送消息)$/i.test(label)) || button.getAttribute('type') === 'submit';
      });
      if (buttons.length === 1) return buttons[0];
      if (buttons.length > 1) return null;
    }
    return null;
  }

  function setEditorText(editor, text) {
    editor.focus();
    if (editor.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(editor, text);
      editor.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    } else {
      // execCommand 让常见富文本编辑器接收到正常的 input 事件。
      if (!document.execCommand || !document.execCommand('insertText', false, text)) return false;
    }
    return editorText(editor).trim() === text;
  }

  // 每个会话页面只允许一次自动输入尝试。提前落盘，失败也不重试。
  // 存储不可用时不自动续发，防止刷新或多 frame 重复输入。
  function claimLimitAttempt() {
    if (limitAttempted) return false;
    try {
      if (sessionStorage.getItem(limitKey + ':attempted') === '1') return false;
      sessionStorage.setItem(limitKey + ':attempted', '1');
      limitAttempted = true;
      return true;
    } catch (e) { limitAttempted = true; return false; }
  }

  function scheduleLimitContinue(noticeCount) {
    const pageKey = limitKey;
    const editor = findComposer();
    if (!editor || editorText(editor).trim()) return false;
    log('发现工具调用上限提示，准备续发');
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (!cfg.enabled || pageKey !== ('arena_auto_continue_limit:' + location.pathname + location.search) || limitNotices().length !== noticeCount || findComposer() !== editor || editorText(editor).trim()) return;
      if (!claimLimitAttempt()) return;
      if (!setEditorText(editor, '继续')) return;
      // 单独随机等待；期间用户修改、暂停或提示消失，都不会发送。
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (!cfg.enabled || pageKey !== ('arena_auto_continue_limit:' + location.pathname + location.search) || limitNotices().length !== noticeCount || findComposer() !== editor || editorText(editor).trim() !== '继续') return;
        const send = findSendButton(editor);
        if (!send || !isVisible(send)) { log('未找到可用的发送按钮，保留输入框内容'); return; }
        // 点击前记账，避免同步 DOM 更新重入；跨刷新也不重复发送同一提示。
        handledLimitCount = noticeCount;
        try { sessionStorage.setItem(limitKey, String(noticeCount)); } catch (e) { /* ignore */ }
        doClick(send);
        lastClickAt = now();
        clickCount++;
        refreshBadge();
        showToast('已发送：继续');
        log('已发送继续');
      }, randomBetween(600, 1600));
    }, randomBetween(1500, 3500));
    return true;
  }

  function tick() {
    if (!cfg.enabled) return;
    if (pendingTimer) return;                          // 已经有一次点击在排队
    if (!document.body) return;
    syncLimitPage();
    tickCount++;
    // Shadow DOM 不用每次都全量扫，5 次扫一次就够
    if (tickCount % 5 === 1) refreshShadowRoots();
    updateButtonLock();
    const notices = limitNotices();
    if (now() < baselineUntil) {
      handledLimitCount = Math.max(handledLimitCount, notices.length);
      try { sessionStorage.setItem(limitKey, String(handledLimitCount)); } catch (e) { /* ignore */ }
    }
    if (now() - lastClickAt < cfg.cooldown) return;

    const hit = findBestCandidate();
    if (!hit || buttonLocked) {
      if (!limitAttempted && now() >= baselineUntil && notices.length > handledLimitCount) scheduleLimitContinue(notices.length);
      return;
    }

    const pageKey = limitKey;
    log('发现继续按钮：', hit.text || hit.el);
    pendingEl = hit.el;

    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      const el = pendingEl;
      pendingEl = null;

      if (!cfg.enabled || pageKey !== ('arena_auto_continue_limit:' + location.pathname + location.search) || !el || !el.isConnected) return;
      if (buttonLocked || !matchTier(el) || !isVisible(el) || (cfg.onlyInDialog && !closestAcross(el, DIALOG_SEL)) || (matchTier(el) === 1 && !closestAcross(el, DIALOG_SEL))) return;    // 弹窗可能已经自己消失

      buttonLocked = true;
      buttonAbsentSince = 0;
      try { sessionStorage.setItem(buttonKey, '1'); } catch (e) { /* ignore */ }
      doClick(el);
      lastClickAt = now();
      clickCount++;
      refreshBadge();
      showToast(`已点击：${hit.text || '继续'}`);
      log('已点击，累计', clickCount, '次');
    }, Math.max(0, Number(cfg.delay) || 0) + randomBetween(500, 2000));
  }

  let scheduled = false;
  function scheduleTick() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      tick();
    }, 200);
  }

  function start() {
    // 1) DOM 变了就看看（SPA 都是这种套路）
    try {
      const mo = new MutationObserver(scheduleTick);
      mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-hidden', 'aria-disabled', 'aria-modal'],
      });
    } catch (e) { log('MutationObserver 不可用', e); }

    // 2) 兜底轮询（有些弹窗不改 DOM，只改 canvas/portal 状态）
    setInterval(tick, 900);

    // 3) 切回标签页时立刻看一次
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
    window.addEventListener('focus', scheduleTick);

    refreshShadowRoots();
    tick();
    log('已启动');
  }

  /* =========================================================
   * 7. 悬浮按钮 / 设置面板（只在顶层窗口注入）
   * ========================================================= */
  let ui = null;

  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    .wrap { position: fixed; left: 14px; bottom: 14px; z-index: 2147483647; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 7px 12px; border-radius: 999px; border: 1px solid rgba(255,255,255,.14);
      background: rgba(17,24,39,.92); color: #e5e7eb; font-size: 12px; line-height: 1;
      cursor: pointer; user-select: none; backdrop-filter: blur(6px);
      box-shadow: 0 4px 14px rgba(0,0,0,.35); transition: background .15s, transform .15s;
    }
    .pill:hover { transform: translateY(-1px); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: #64748b; flex: none; }
    .on .dot { background: #22c55e; box-shadow: 0 0 6px #22c55e; }
    .off .dot { background: #ef4444; }
    .count { opacity: .65; font-variant-numeric: tabular-nums; }

    .panel {
      position: absolute; left: 0; bottom: 40px; width: 236px; padding: 12px;
      border-radius: 12px; border: 1px solid rgba(255,255,255,.12);
      background: rgba(17,24,39,.97); color: #e5e7eb; font-size: 12px;
      box-shadow: 0 12px 32px rgba(0,0,0,.45); backdrop-filter: blur(8px);
    }
    .panel[hidden] { display: none; }
    .panel h3 { margin: 0 0 10px; font-size: 12px; font-weight: 600; color: #f9fafb; letter-spacing: .3px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; }
    .row label { color: #cbd5e1; cursor: pointer; }
    .row input[type="number"] {
      width: 72px; padding: 4px 6px; border-radius: 6px; font-size: 12px;
      border: 1px solid rgba(255,255,255,.16); background: rgba(255,255,255,.06); color: #f9fafb;
      outline: none;
    }
    .rowinput { display: flex; gap: 6px; }
    .btn {
      flex: 1; padding: 6px 8px; border-radius: 7px; cursor: pointer; font-size: 12px;
      border: 1px solid rgba(255,255,255,.16); background: rgba(255,255,255,.06); color: #e5e7eb;
    }
    .btn:hover { background: rgba(255,255,255,.12); }
    .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    .btn.primary:hover { background: #1d4ed8; }
    .hint { margin: 8px 0 0; color: #94a3b8; line-height: 1.5; font-size: 11px; }

    .toast {
      position: fixed; left: 14px; bottom: 58px; max-width: 260px;
      padding: 6px 10px; border-radius: 8px; font-size: 12px;
      background: rgba(34,197,94,.95); color: #052e16; font-weight: 600;
      opacity: 0; transform: translateY(6px); transition: opacity .2s, transform .2s;
      pointer-events: none;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
  `;

  function buildUI() {
    if (!IS_TOP || ui || !document.body) return;

    const host = document.createElement('div');
    host.setAttribute('data-yyh-ui', '1');
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = UI_CSS;

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = `
      <button class="pill" type="button" part="pill">
        <span class="dot"></span>
        <span class="label">自动继续</span>
        <span class="count">0</span>
      </button>
      <div class="panel" hidden>
        <h3>⚡ Arena 自动继续</h3>
        <div class="row">
          <label for="yyh-delay">点击基准延迟 (ms)</label>
          <input id="yyh-delay" type="number" min="0" max="10000" step="100">
        </div>
        <div class="row">
          <label for="yyh-cooldown">点击冷却 (ms)</label>
          <input id="yyh-cooldown" type="number" min="300" max="20000" step="100">
        </div>
        <div class="row">
          <label for="yyh-dialog">只在弹窗内点击</label>
          <input id="yyh-dialog" type="checkbox">
        </div>
        <div class="rowinput">
          <button class="btn primary" type="button" data-act="toggle">开 / 关</button>
          <button class="btn" type="button" data-act="test">立即试一次</button>
        </div>
        <div class="rowinput" style="margin-top:6px">
          <button class="btn" type="button" data-act="reset">重置计数</button>
          <button class="btn" type="button" data-act="hide">隐藏按钮</button>
        </div>
        <p class="hint">左键点胶囊 = 开关；右键 = 打开此面板。快捷键也在油猴菜单里。</p>
      </div>
      <div class="toast"></div>
    `;

    shadow.append(style, wrap);
    document.body.appendChild(host);
    ui = { host, shadow, wrap, toastTimer: null };
    wireUI();
    refreshBadge();
  }

  function wireUI() {
    if (!ui) return;
    const { shadow, wrap } = ui;
    const pill = wrap.querySelector('.pill');
    const panel = wrap.querySelector('.panel');

    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      setEnabled(!cfg.enabled);
    });
    pill.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      panel.hidden = !panel.hidden;
      if (!panel.hidden) syncPanel();
    });
    shadow.addEventListener('click', (e) => e.stopPropagation());
    shadow.addEventListener('pointerdown', (e) => e.stopPropagation());

    const delayInput = shadow.getElementById('yyh-delay');
    const cooldownInput = shadow.getElementById('yyh-cooldown');
    const dialogInput = shadow.getElementById('yyh-dialog');

    delayInput.addEventListener('change', () => {
      cfg.delay = Math.max(0, Math.min(10000, Number(delayInput.value) || 0));
      saveCfg();
    });
    cooldownInput.addEventListener('change', () => {
      cfg.cooldown = Math.max(300, Math.min(20000, Number(cooldownInput.value) || 1500));
      saveCfg();
    });
    dialogInput.addEventListener('change', () => {
      cfg.onlyInDialog = dialogInput.checked;
      saveCfg();
    });

    shadow.addEventListener('click', (e) => {
      const btn = e.target.closest && e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'toggle') setEnabled(!cfg.enabled);
      if (act === 'test') tick();
      if (act === 'reset') { clickCount = 0; refreshBadge(); }
      if (act === 'hide') { cfg.uiHidden = true; saveCfg(); hostVisible(); }
    });
  }

  function syncPanel() {
    if (!ui) return;
    const { shadow } = ui;
    shadow.getElementById('yyh-delay').value = cfg.delay;
    shadow.getElementById('yyh-cooldown').value = cfg.cooldown;
    shadow.getElementById('yyh-dialog').checked = !!cfg.onlyInDialog;
  }

  function hostVisible() {
    if (!ui) return;
    ui.host.style.display = cfg.uiHidden ? 'none' : '';
    if (!cfg.uiHidden) refreshBadge();
  }

  function refreshBadge() {
    if (!ui) return;
    const pill = ui.wrap.querySelector('.pill');
    const label = ui.wrap.querySelector('.label');
    const count = ui.wrap.querySelector('.count');
    pill.classList.toggle('on', !!cfg.enabled);
    pill.classList.toggle('off', !cfg.enabled);
    pill.title = cfg.enabled ? '正在自动点击「继续」，左键关闭' : '已暂停，左键开启';
    label.textContent = cfg.enabled ? '自动继续' : '已暂停';
    count.textContent = clickCount ? String(clickCount) : '';
  }

  function showToast(message) {
    if (!ui) return;
    const toast = ui.wrap.querySelector('.toast');
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(() => toast.classList.remove('show'), 1600);
  }

  /* =========================================================
   * 8. 对外开关 / 菜单命令
   * ========================================================= */
  function setEnabled(value) {
    cfg.enabled = !!value;
    if (!cfg.enabled && pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
      pendingEl = null;
    }
    saveCfg();
    refreshBadge();
    if (ui) ui.wrap.querySelector('.panel').hidden = true;
    log(cfg.enabled ? '已开启' : '已暂停');
    if (cfg.enabled) tick();
  }

  function getStatus() {
    syncLimitPage();
    const editor = findComposer();
    const send = editor && findSendButton(editor);
    return {
      version: '1.3.3',
      enabled: !!cfg.enabled,
      noticeCount: limitNotices().length,
      handledNoticeCount: handledLimitCount,
      limitAttempted,
      baselineRemainingMs: Math.max(0, baselineUntil - now()),
      editorFound: !!editor,
      editorEmpty: editor ? !editorText(editor).trim() : null,
      sendFound: !!send,
      sendEnabled: send ? isVisible(send) : null,
      pending: !!pendingTimer,
    };
  }

  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('🔎 查看识别状态', () => {
      prompt('复制以下诊断信息（不包含对话或草稿）：', JSON.stringify(getStatus()));
    });
    GM_registerMenuCommand('🔓 允许下一次上限提示续发', () => {
      syncLimitPage();
      if (!confirm('解除本页面的单次续发限制？当前已有的上限提示会跳过，只有新出现的提示才可能触发。')) return;
      // 当前显示的提示算作历史，避免一解锁就重复处理旧提示。
      handledLimitCount = Math.max(handledLimitCount, limitNotices().length);
      try {
        sessionStorage.setItem(limitKey, String(handledLimitCount));
        sessionStorage.removeItem(limitKey + ':attempted');
        limitAttempted = false;
        log('已解除单次续发限制，等待新的上限提示');
      } catch (e) { log('存储不可用，不能解除续发限制'); }
    });
    GM_registerMenuCommand('⚡ 开 / 关 自动继续', () => setEnabled(!cfg.enabled));
    GM_registerMenuCommand('⚙ 设置点击延迟…', () => {
      const v = prompt('点击基准延迟（毫秒，另加随机 500~2000）', String(cfg.delay));
      if (v === null) return;
      cfg.delay = Math.max(0, Math.min(10000, Number(v) || 0));
      saveCfg();
      syncPanel();
      log('延迟已设为', cfg.delay, 'ms');
    });
    GM_registerMenuCommand('👀 显示 / 隐藏悬浮按钮', () => {
      cfg.uiHidden = !cfg.uiHidden;
      saveCfg();
      hostVisible();
    });
    GM_registerMenuCommand('🔄 重置点击计数', () => {
      clickCount = 0;
      refreshBadge();
    });
  }

  /* =========================================================
   * 9. 启动
   * ========================================================= */
  function boot() {
    registerMenus();

    if (IS_TOP) {
      const tryBuild = () => {
        if (document.body) buildUI();
        else setTimeout(tryBuild, 300);
      };
      tryBuild();
      hostVisible();
    }

    start();

    // 给高级用户留个小口子：__arenaAutoContinue.addPhrase('继续干活吧')
    try {
      window.__arenaAutoContinue = {
        cfg,
        enable: () => setEnabled(true),
        disable: () => setEnabled(false),
        clickNow: () => tick(),
        status: getStatus,
        addPhrase: (text) => {
          const n = normalize(text);
          if (n) { STRONG.add(n); log('已加入自定义文案：', text); }
        },
        get count() { return clickCount; },
      };
    } catch (e) { /* ignore */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
