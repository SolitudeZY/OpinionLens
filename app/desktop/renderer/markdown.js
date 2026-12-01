/* ==========================================================================
   Renderer · 极简 Markdown → HTML（GitHub Release 正文用）
   ---------------------------------------------------------------------------
   安全模型：**先整体 escapeHtml，再做行内/块级替换**，因此原始 HTML（<script> 等）
   只会以文本出现，不会被解析。链接只允许 https:// 与站内相对地址（/、./、../、#），
   其余（javascript:、data:、http://、协议相对 //host）一律退化成纯文本；
   生成的 <a> 固定带 target="_blank" rel="noopener noreferrer"。

   支持：标题（#~######）、粗体、斜体、删除线、行内代码、围栏代码块、
        无序/有序列表、引用、分隔线、链接、裸 https URL、段落与软换行。
   用法：FS.md.render(text) -> html
   ========================================================================== */
(function () {
  'use strict';

  var FS = window.FS = window.FS || {};

  function escapeHtml(text) {
    return String(text === null || text === undefined ? '' : text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /** 允许的链接目标：https 或站内相对路径；不安全返回 '' */
  function safeHref(raw) {
    var url = String(raw === null || raw === undefined ? '' : raw).trim().replace(/&amp;/g, '&');
    if (!url) return '';
    if (/^https:\/\/[^\s]+$/i.test(url)) return url;
    if (/^\/(?!\/)/.test(url)) return url;            // /path（排除协议相对 //host）
    if (/^\.{1,2}\//.test(url)) return url;           // ./x  ../x
    if (/^#/.test(url)) return url;                   // #anchor
    return '';
  }

  function anchorHtml(labelHtml, rawUrl) {
    var href = safeHref(rawUrl);
    if (!href) return labelHtml;                       // 不安全链接：只留文字
    return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + labelHtml + '</a>';
  }

  /** 行内格式：先摘出行内代码与链接（占位），再做强调，最后还原占位 */
  function renderInline(text) {
    var store = [];
    function stash(html) {
      store.push(html);
      return '\u0000' + (store.length - 1) + '\u0000';
    }
    var s = String(text === null || text === undefined ? '' : text);

    /* 1) 行内代码 */
    s = s.replace(/`([^`\n]+)`/g, function (m, code) {
      return stash('<code>' + code + '</code>');
    });
    /* 2) 显式链接 [文字](url) */
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, function (m, label, url) {
      return stash(anchorHtml(label, url));
    });
    /* 3) 裸 https URL（只认 https，避免 http 明文站外链） */
    s = s.replace(/(^|[\s(（])(https:\/\/[^\s<)）]+)/g, function (m, pre, url) {
      return pre + stash(anchorHtml(escapeHtml(url), url));
    });
    /* 4) 强调 */
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_\w])_([^_\n]+)_/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    /* 5) 还原占位 */
    s = s.replace(/\u0000(\d+)\u0000/g, function (m, i) {
      return store[Number(i)] || '';
    });
    return s;
  }

  var RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  var RE_HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  var RE_UL = /^\s{0,3}[-*+]\s+(.*)$/;
  var RE_OL = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
  /* 先整体转义，引用符号 `>` 已经变成 `&gt;`，两种写法都要认 */
  var RE_QUOTE = /^\s{0,3}(?:&gt;|>)\s?(.*)$/;
  var RE_FENCE = /^\s{0,3}(```|~~~)\s*([\w+-]*)\s*$/;

  /** 段落收集：单换行按空格（GitHub 软换行），行尾两个空格或反斜杠 → <br> */
  function flushParagraph(buffer, out) {
    if (!buffer.length) return;
    var text = '';
    for (var i = 0; i < buffer.length; i += 1) {
      var line = buffer[i];
      var hard = /(?: {2,}|\\)$/.test(line);
      var body = line.replace(/(?: {2,}|\\)$/, '');
      text += renderInline(body);
      if (i < buffer.length - 1) text += hard ? '<br>' : ' ';
    }
    out.push('<p>' + text + '</p>');
    buffer.length = 0;
  }

  function render(src) {
    var raw = String(src === null || src === undefined ? '' : src).replace(/\r\n?/g, '\n');
    if (!raw.trim()) return '';
    /* 安全第一：先整体转义，后续替换只作用于已转义文本 */
    var text = escapeHtml(raw);
    var lines = text.split('\n');
    var out = [];
    var para = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      /* 围栏代码块 */
      var fence = RE_FENCE.exec(line);
      if (fence) {
        flushParagraph(para, out);
        var mark = fence[1];
        var lang = fence[2] || '';
        var buf = [];
        i += 1;
        while (i < lines.length && lines[i].trim().indexOf(mark) !== 0) {
          buf.push(lines[i]);
          i += 1;
        }
        i += 1;                                        // 跳过结束围栏
        out.push('<pre class="md-pre"><code' + (lang ? ' class="lang-' + escapeHtml(lang) + '"' : '') + '>' +
          buf.join('\n') + '</code></pre>');
        continue;
      }

      if (!line.trim()) { flushParagraph(para, out); i += 1; continue; }

      var heading = RE_HEADING.exec(line);
      if (heading) {
        flushParagraph(para, out);
        var level = Math.min(6, Math.max(2, heading[1].length));
        out.push('<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>');
        i += 1;
        continue;
      }

      if (RE_HR.test(line)) { flushParagraph(para, out); out.push('<hr>'); i += 1; continue; }

      /* 引用（连续行合并） */
      if (RE_QUOTE.test(line)) {
        flushParagraph(para, out);
        var quote = [];
        while (i < lines.length && RE_QUOTE.test(lines[i])) {
          quote.push(RE_QUOTE.exec(lines[i])[1]);
          i += 1;
        }
        out.push('<blockquote><p>' + renderInline(quote.join(' ')) + '</p></blockquote>');
        continue;
      }

      /* 无序列表 */
      if (RE_UL.test(line)) {
        flushParagraph(para, out);
        var ul = [];
        while (i < lines.length) {
          var m = RE_UL.exec(lines[i]);
          if (!m) break;
          ul.push('<li>' + renderInline(m[1]) + '</li>');
          i += 1;
        }
        out.push('<ul>' + ul.join('') + '</ul>');
        continue;
      }

      /* 有序列表 */
      if (RE_OL.test(line)) {
        flushParagraph(para, out);
        var ol = [];
        while (i < lines.length) {
          var om = RE_OL.exec(lines[i]);
          if (!om) break;
          ol.push('<li>' + renderInline(om[2]) + '</li>');
          i += 1;
        }
        out.push('<ol>' + ol.join('') + '</ol>');
        continue;
      }

      para.push(line);
      i += 1;
    }
    flushParagraph(para, out);
    return out.join('\n');
  }

  FS.md = { render: render, escapeHtml: escapeHtml, safeHref: safeHref };
})();
