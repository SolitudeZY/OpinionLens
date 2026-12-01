/* ==========================================================================
   Renderer · 自定义下拉（把原生 <select> 包成自绘 combobox）
   ---------------------------------------------------------------------------
   为什么：Windows 上原生 <select> 展开的列表由系统绘制，选中高亮永远是系统深蓝，
   CSS 只能改 option 的底色/文字，改不动高亮条。这里保留原生 select 作为**唯一数据源**
   （仍可读 .value / 触发 change，业务代码零改动），只是把它视觉隐藏，外面套一层自绘控件。

   用法：
     FS.select.enhance(root)   // 幂等：只处理 select:not([data-fs-select])
     FS.select.sync(select)    // 代码改了 value/options 后手动同步显示文案
     FS.select.open(select) / FS.select.close()
   app.js 里另有 MutationObserver 自动增强动态插入的 select。
   ========================================================================== */
(function () {
  'use strict';

  var FS = window.FS = window.FS || {};

  var ARROW_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>';

  /** 当前打开的下拉上下文：{ select, trigger, label, items, activeIndex } */
  var openCtx = null;
  var menuEl = null;
  var rafId = 0;

  function dispatchSelect(sel) {
    try { sel.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* noop */ }
    try { sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* noop */ }
  }

  function selectedText(sel) {
    var opt = sel.options[sel.selectedIndex];
    if (opt) return String(opt.textContent || '').trim();
    var aria = sel.getAttribute('aria-label') || '';
    return aria ? String(aria) : '';
  }

  function ctxOf(sel) {
    return sel && sel.__fsSelect ? sel.__fsSelect : null;
  }

  /** 同步显示文案 / 禁用态 / tabindex（值被代码改了、options 变了都靠它） */
  function sync(sel) {
    var ctx = ctxOf(sel);
    if (!ctx) return;
    ctx.label.textContent = selectedText(sel);
    var disabled = !!sel.disabled;
    ctx.trigger.classList.toggle('is-disabled', disabled);
    ctx.trigger.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    ctx.trigger.setAttribute('tabindex', disabled ? '-1' : '0');
    if (openCtx && openCtx.select === sel && disabled) closeMenu();
  }

  function ensureMenu() {
    if (menuEl && menuEl.isConnected) return menuEl;
    menuEl = document.createElement('ul');
    menuEl.className = 'fs-select-menu';
    menuEl.setAttribute('role', 'listbox');
    menuEl.hidden = true;
    document.body.appendChild(menuEl);
    /* 选项点击（事件委托，每次打开重建 li 不用重复绑定） */
    menuEl.addEventListener('click', function (e) {
      var li = e.target && e.target.closest ? e.target.closest('.fs-select-option') : null;
      if (!li || !openCtx) return;
      var idx = parseInt(li.getAttribute('data-index'), 10);
      if (isFinite(idx)) choose(idx);
    });
    /* 鼠标移动时同步键盘高亮，避免「看起来高亮 A、回车选中 B」 */
    menuEl.addEventListener('mousemove', function (e) {
      if (!openCtx) return;
      var li = e.target && e.target.closest ? e.target.closest('.fs-select-option') : null;
      if (!li) return;
      var idx = parseInt(li.getAttribute('data-index'), 10);
      if (!isFinite(idx) || idx === openCtx.activeIndex) return;
      if (openCtx.items[idx] && openCtx.items[idx].disabled) return;
      openCtx.activeIndex = idx;
      paintActive();
    });
    return menuEl;
  }

  function readItems(sel) {
    var items = [];
    for (var i = 0; i < sel.options.length; i += 1) {
      var o = sel.options[i];
      items.push({
        value: String(o.value),
        text: String(o.textContent || '').trim(),
        disabled: !!o.disabled,
        selected: i === sel.selectedIndex
      });
    }
    return items;
  }

  function renderMenu() {
    var ctx = openCtx;
    if (!ctx) return;
    ctx.items = readItems(ctx.select);
    ctx.activeIndex = -1;
    var html = ctx.items.map(function (item, i) {
      var cls = 'fs-select-option';
      if (item.selected) cls += ' is-selected';
      if (item.disabled) cls += ' is-disabled';
      return '<li class="' + cls + '" role="option" data-index="' + i + '"' +
        ' aria-selected="' + (item.selected ? 'true' : 'false') + '"' +
        (item.disabled ? ' aria-disabled="true"' : '') + '>' +
        FS.escape(item.text || item.value) + '</li>';
    }).join('');
    menuEl.innerHTML = html;
    menuEl.hidden = false;
    menuEl.classList.add('is-open');
    /* 高亮当前选中项（没有就落到第一个可用的） */
    var selectedIdx = -1;
    for (var i = 0; i < ctx.items.length; i += 1) {
      if (ctx.items[i].selected && !ctx.items[i].disabled) { selectedIdx = i; break; }
    }
    ctx.activeIndex = selectedIdx >= 0 ? selectedIdx : firstEnabled(ctx.items);
    paintActive();
  }

  function firstEnabled(items) {
    for (var i = 0; i < items.length; i += 1) if (!items[i].disabled) return i;
    return -1;
  }

  function lastEnabled(items) {
    for (var i = items.length - 1; i >= 0; i -= 1) if (!items[i].disabled) return i;
    return -1;
  }

  function paintActive() {
    var ctx = openCtx;
    if (!ctx || !menuEl) return;
    var nodes = menuEl.querySelectorAll('.fs-select-option');
    for (var i = 0; i < nodes.length; i += 1) {
      var on = i === ctx.activeIndex;
      nodes[i].classList.toggle('is-active', on);
      if (on) nodes[i].setAttribute('data-active', '1');
      else nodes[i].removeAttribute('data-active');
    }
    var active = nodes[ctx.activeIndex];
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: 'nearest' }); } catch (e) { /* noop */ }
    }
  }

  function moveActive(delta) {
    var ctx = openCtx;
    if (!ctx || !ctx.items.length) return;
    var n = ctx.items.length;
    var i = ctx.activeIndex;
    for (var step = 0; step < n; step += 1) {
      i = (i + delta + n) % n;
      if (!ctx.items[i].disabled) { ctx.activeIndex = i; paintActive(); return; }
    }
  }

  function jumpTo(index) {
    var ctx = openCtx;
    if (!ctx || index < 0 || index >= ctx.items.length) return;
    if (ctx.items[index].disabled) return;
    ctx.activeIndex = index;
    paintActive();
  }

  /** 定位：宽度对齐触发器；下方不足 200px 时上翻；滚动/resize 跟随 */
  function place() {
    var ctx = openCtx;
    if (!ctx || !menuEl) return;
    var anchor = ctx.trigger;
    if (!anchor.isConnected) { closeMenu(); return; }
    var r = anchor.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    if (r.bottom < 0 || r.top > vh) { closeMenu(); return; }
    var gap = 4;
    var edge = 8;
    var width = Math.max(Math.round(r.width), 120);
    var left = Math.round(r.left);
    if (left + width > vw - edge) left = Math.max(edge, vw - edge - width);
    menuEl.style.width = width + 'px';
    menuEl.style.left = left + 'px';
    var spaceBelow = vh - r.bottom - gap - edge;
    var spaceAbove = r.top - gap - edge;
    var flip = spaceBelow < 200 && spaceAbove > spaceBelow;
    var maxH = Math.min(280, Math.max(96, flip ? spaceAbove : spaceBelow));
    menuEl.style.maxHeight = maxH + 'px';
    menuEl.classList.toggle('is-above', flip);
    menuEl.hidden = false;
    var height = menuEl.offsetHeight || maxH;
    var top = flip ? Math.max(edge, r.top - gap - height) : Math.round(r.bottom + gap);
    menuEl.style.top = Math.round(top) + 'px';
  }

  function onScrollOrResize() {
    if (!openCtx || rafId) return;
    rafId = window.requestAnimationFrame(function () {
      rafId = 0;
      if (openCtx) place();
    });
  }

  function onPointerDown(e) {
    if (!openCtx) return;
    var t = e.target;
    if (menuEl && menuEl.contains(t)) return;
    if (openCtx.trigger.contains(t)) return;
    closeMenu();
  }

  function onDocKeydown(e) {
    if (!openCtx) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();   // 只关下拉，不连带关掉上层弹窗
      closeMenu(true);
      return;
    }
    if (e.key === 'Tab') { closeMenu(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      moveActive(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      jumpTo(e.key === 'Home' ? firstEnabled(openCtx.items) : lastEnabled(openCtx.items));
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      choose(openCtx.activeIndex);
    }
  }

  function choose(index) {
    var ctx = openCtx;
    if (!ctx) return;
    var item = ctx.items[index];
    if (!item || item.disabled) return;
    var sel = ctx.select;
    if (sel.value !== item.value) {
      sel.value = item.value;
      dispatchSelect(sel);
    }
    sync(sel);
    closeMenu(true);
  }

  function openMenu(sel) {
    var ctx = ctxOf(sel);
    if (!ctx || sel.disabled) return;
    if (openCtx && openCtx.select === sel) { closeMenu(true); return; }
    closeMenu();
    ensureMenu();
    openCtx = { select: sel, trigger: ctx.trigger, label: ctx.label, items: [], activeIndex: -1 };
    ctx.trigger.classList.add('is-open');
    ctx.trigger.setAttribute('aria-expanded', 'true');
    renderMenu();
    place();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onDocKeydown, true);
    document.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
  }

  function closeMenu(restoreFocus) {
    var ctx = openCtx;
    openCtx = null;
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onDocKeydown, true);
    document.removeEventListener('scroll', onScrollOrResize, true);
    window.removeEventListener('resize', onScrollOrResize);
    if (menuEl) {
      menuEl.classList.remove('is-open');
      menuEl.hidden = true;
      menuEl.innerHTML = '';
      menuEl.style.left = '';
      menuEl.style.top = '';
      menuEl.style.width = '';
      menuEl.style.maxHeight = '';
    }
    if (ctx) {
      ctx.trigger.classList.remove('is-open');
      ctx.trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && ctx.trigger.isConnected) {
        try { ctx.trigger.focus({ preventScroll: true }); } catch (e) { /* noop */ }
      }
    }
  }

  function isOpen(sel) {
    return !!(openCtx && (!sel || openCtx.select === sel));
  }

  function createWrap(sel) {
    sel.setAttribute('data-fs-select', '1');
    var originalClasses = String(sel.className || '');
    var wrap = document.createElement('span');
    wrap.className = 'fs-select-wrap';
    sel.parentNode.insertBefore(wrap, sel);

    var trigger = document.createElement('span');
    /* 继承原 select 的类名：`.input-sm` / `.custom-kw-mode-select` 这类尺寸档继续生效 */
    trigger.className = 'fs-select ' + originalClasses;
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-haspopup', 'listbox');
    if (sel.id) trigger.setAttribute('data-fs-select-for', sel.id);
    var ariaLabel = sel.getAttribute('aria-label') || sel.getAttribute('title') || '';
    if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
    trigger.innerHTML = '<span class="fs-select-label"></span>' +
      '<span class="fs-select-arrow" aria-hidden="true">' + ARROW_SVG + '</span>';

    wrap.appendChild(sel);
    wrap.appendChild(trigger);
    sel.classList.add('fs-select-native');
    /* 原生 select 只留语义与 .value；tab 顺序交给触发器，避免键盘用户 tab 进一个 0×0 的隐藏控件 */
    if (!sel.hasAttribute('tabindex')) sel.setAttribute('tabindex', '-1');

    var ctx = { wrap: wrap, trigger: trigger, label: trigger.querySelector('.fs-select-label'), observer: null };
    sel.__fsSelect = ctx;

    trigger.addEventListener('click', function (e) {
      e.preventDefault();
      openMenu(sel);
    });
    trigger.addEventListener('keydown', function (e) {
      if (openCtx && openCtx.select === sel) return;   // 打开时由 document 层统一处理
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        openMenu(sel);
      }
    });
    /* 原生 select 自身被改值/派发 change 时也同步文案（业务代码直接 set value 的场景） */
    sel.addEventListener('change', function () { sync(sel); });

    if (typeof MutationObserver === 'function') {
      ctx.observer = new MutationObserver(function () { sync(sel); });
      ctx.observer.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    }
    sync(sel);
    return ctx;
  }

  /** 幂等增强：root 内所有未处理的原生 select */
  function enhance(root) {
    var scope = root || document;
    if (!scope.querySelectorAll) return 0;
    var list = scope.querySelectorAll('select:not([data-fs-select])');
    var done = 0;
    for (var i = 0; i < list.length; i += 1) {
      try {
        createWrap(list[i]);
        done += 1;
      } catch (e) {
        /* 单个控件失败不影响其它 */
        if (window.console && console.warn) console.warn('FS.select.enhance 失败', e);
      }
    }
    return done;
  }

  FS.select = {
    enhance: enhance,
    sync: sync,
    open: function (sel) { openMenu(sel); },
    close: function () { closeMenu(); },
    isOpen: isOpen,
    /** 给外部调试用：当前打开的原生 select */
    current: function () { return openCtx ? openCtx.select : null; }
  };
})();
