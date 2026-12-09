// ==UserScript==
// @name         Arena.ai 自动「继续工作」
// @name:en      Arena.ai Auto Continue
// @namespace    https://github.com/Limkon/youhou
// @version      1.0.0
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

  /* =========================================================
   * 1. 配置（优先 GM 存储，退化为 localStorage）
   * ========================================================= */
  const CFG_KEY = 'arena_auto_continue_cfg_v1';

  const DEFAULTS = {
    enabled: true,        // 总开关
    delay: 700,           // 找到按钮后等多久再点（ms），给弹窗动画留时间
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
      if (cfg.onlyInDialog && !inDialog) continue;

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

  function tick() {
    if (!cfg.enabled) return;
    if (pendingTimer) return;                          // 已经有一次点击在排队
    if (!document.body) return;
    if (now() - lastClickAt < cfg.cooldown) return;    // 冷却中

    tickCount++;
    // Shadow DOM 不用每次都全量扫，5 次扫一次就够
    if (tickCount % 5 === 1) refreshShadowRoots();

    const hit = findBestCandidate();
    if (!hit) return;

    log('发现继续按钮：', hit.text || hit.el);
    pendingEl = hit.el;

    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      const el = pendingEl;
      pendingEl = null;

      if (!cfg.enabled || !el || !el.isConnected) return;
      if (!matchTier(el) || !isVisible(el)) return;    // 弹窗可能已经自己消失

      doClick(el);
      lastClickAt = now();
      clickCount++;
      refreshBadge();
      showToast(`已点击：${hit.text || '继续'}`);
      log('已点击，累计', clickCount, '次');
    }, Math.max(0, Number(cfg.delay) || 0));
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
          <label for="yyh-delay">点击前延迟 (ms)</label>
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
    saveCfg();
    refreshBadge();
    if (ui) ui.wrap.querySelector('.panel').hidden = true;
    log(cfg.enabled ? '已开启' : '已暂停');
    if (cfg.enabled) tick();
  }

  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('⚡ 开 / 关 自动继续', () => setEnabled(!cfg.enabled));
    GM_registerMenuCommand('⚙ 设置点击延迟…', () => {
      const v = prompt('点击前延迟（毫秒，建议 500~1500）', String(cfg.delay));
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
