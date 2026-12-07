# -*- coding: utf-8 -*-
"""
docx_writer.py — 零依赖的 .docx 生成器（纯标准库）

为什么不用 python-docx：运行时里没有这个包（venv 与安装包的便携 Python 都没有），
引入它要改打包链路、加 30MB 依赖；而报告的结构是我们自己产出的、固定的，
用 ``zipfile`` 直接写 OOXML 反而更可控——字体、字号、颜色、行距全部精确到 Word 的底层属性。

产出的最小可打开包结构（Word / WPS / LibreOffice 均可）：

    [Content_Types].xml
    _rels/.rels
    word/document.xml
    word/_rels/document.xml.rels
    word/styles.xml
    word/footer1.xml            (可选：页脚页码)

单位换算（OOXML 的坑，集中记在这里）：

* 字号 ``w:sz``：**半磅**，10.5pt → 21；
* 缩进/间距 ``w:firstLine`` / ``w:spacing``：**twip**，1pt = 20 twip，1cm ≈ 567 twip；
* 行距是 ``w:spacing@w:line`` + ``lineRule="auto"``，240 = 单倍；
* A4 版面 ``w:pgSz``：11906 × 16838 twip。

中文字体的关键：``w:rFonts`` 必须同时给 ``ascii``/``hAnsi`` 与 **``eastAsia``**，
只设 ``ascii`` 时中文会回落到默认宋体——这是「改了字体但看着没变」的最常见原因。
"""

from __future__ import annotations

import zipfile
from dataclasses import dataclass, field
from io import BytesIO
from typing import Iterable, List, Optional, Sequence, Tuple
from xml.sax.saxutils import escape

# --- 单位换算 --------------------------------------------------------------
TWIPS_PER_CM = 567
TWIPS_PER_PT = 20
A4_WIDTH_TWIPS = 11906
A4_HEIGHT_TWIPS = 16838
USABLE_WIDTH_TWIPS = A4_WIDTH_TWIPS - 2 * int(2.2 * TWIPS_PER_CM)  # 默认页边距下的可用宽度

_HEX_ALLOWED = set("0123456789abcdefABCDEF")


def _pt(value: float) -> int:
    """pt → 半磅（w:sz）。"""
    return max(2, int(round(float(value) * 2)))


def _twips_from_pt(value: float) -> int:
    return int(round(float(value) * TWIPS_PER_PT))


def _twips_from_cm(value: float) -> int:
    return int(round(float(value) * TWIPS_PER_CM))


def _color(value: str, fallback: str) -> str:
    """规范化 RRGGBB；非法值安静回落到默认色（报告不该因为一个颜色值打不开）。"""
    text = str(value or "").strip().lstrip("#").upper()
    if len(text) == 6 and all(ch in _HEX_ALLOWED for ch in text):
        return text
    return fallback


@dataclass
class DocxStyle:
    """Word 输出的排版参数。默认值刻意用「公文感」而不是主题蓝：

    * 标题黑体、正文宋体、通体近黑（1F2329 / 333333），不用默认的蓝色标题；
    * 五号正文（10.5pt）+ 1.4 倍行距 + 首行缩进 2 字符——中文报告的常见排法。
    """

    body_font: str = "宋体"
    body_font_ascii: str = "Times New Roman"
    heading_font: str = "黑体"
    heading_font_ascii: str = "Arial"

    body_size: float = 10.5
    h1_size: float = 15.0
    h2_size: float = 12.0
    table_size: float = 9.0
    title_size: float = 22.0
    subtitle_size: float = 10.5

    heading_color: str = "1F2329"
    body_color: str = "333333"
    muted_color: str = "6B7280"
    table_header_bg: str = "F2F4F5"
    table_border_color: str = "D8DCE0"

    line_spacing: float = 1.4
    table_line_spacing: float = 1.15
    margin_cm: float = 2.2
    first_line_indent: bool = True
    table_borders: bool = True
    footer_page_number: bool = True
    footer_text: str = ""

    # -- 序列化（存 app.db 的 JSON，字段少且稳定） --------------------------
    def to_dict(self) -> dict:
        return {
            "body_font": self.body_font,
            "body_font_ascii": self.body_font_ascii,
            "heading_font": self.heading_font,
            "heading_font_ascii": self.heading_font_ascii,
            "body_size": self.body_size,
            "h1_size": self.h1_size,
            "h2_size": self.h2_size,
            "table_size": self.table_size,
            "title_size": self.title_size,
            "line_spacing": self.line_spacing,
            "margin_cm": self.margin_cm,
            "heading_color": self.heading_color,
            "body_color": self.body_color,
            "first_line_indent": self.first_line_indent,
            "table_borders": self.table_borders,
            "footer_page_number": self.footer_page_number,
            "footer_text": self.footer_text,
        }

    @classmethod
    def from_dict(cls, data: object) -> "DocxStyle":
        """宽松解析：类型不对就丢该字段，绝不让存量脏配置把导出打挂。"""
        style = cls()
        if not isinstance(data, dict):
            return style
        for key, value in data.items():
            if not hasattr(style, key) or key.startswith("_"):
                continue
            current = getattr(style, key)
            try:
                if isinstance(current, bool):
                    setattr(style, key, bool(value))
                elif isinstance(current, float):
                    setattr(style, key, _clamp(float(value), key))
                elif isinstance(current, str):
                    setattr(style, key, str(value)[:60])
            except (TypeError, ValueError):
                continue
        style.heading_color = _color(style.heading_color, "1F2329")
        style.body_color = _color(style.body_color, "333333")
        style.muted_color = _color(style.muted_color, "6B7280")
        style.table_header_bg = _color(style.table_header_bg, "F2F4F5")
        style.table_border_color = _color(style.table_border_color, "D8DCE0")
        return style


_SIZE_RANGES = {
    "body_size": (7.5, 16.0),
    "h1_size": (10.0, 26.0),
    "h2_size": (9.0, 20.0),
    "table_size": (6.5, 12.0),
    "title_size": (14.0, 36.0),
    "line_spacing": (1.0, 3.0),
    "margin_cm": (1.0, 4.0),
}


def _clamp(value: float, key: str) -> float:
    low, high = _SIZE_RANGES.get(key, (0.5, 60.0))
    return round(max(low, min(high, value)), 2)


# --- XML 片段 --------------------------------------------------------------
_NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def _run_props(
    style: DocxStyle,
    *,
    font: str,
    font_ascii: str,
    size_pt: float,
    color: str,
    bold: bool = False,
    italic: bool = False,
) -> str:
    parts = [
        f'<w:rFonts w:ascii="{escape(font_ascii)}" w:hAnsi="{escape(font_ascii)}" '
        f'w:eastAsia="{escape(font)}" w:cs="{escape(font_ascii)}"/>'
    ]
    if bold:
        parts.append("<w:b/><w:bCs/>")
    if italic:
        parts.append("<w:i/>")
    parts.append(f'<w:color w:val="{color}"/>')
    parts.append(f'<w:sz w:val="{_pt(size_pt)}"/><w:szCs w:val="{_pt(size_pt)}"/>')
    return "<w:rPr>" + "".join(parts) + "</w:rPr>"


def _run(
    style: DocxStyle,
    text: str,
    *,
    font: str,
    font_ascii: str,
    size_pt: float,
    color: str,
    bold: bool = False,
    italic: bool = False,
) -> str:
    props = _run_props(
        style, font=font, font_ascii=font_ascii, size_pt=size_pt, color=color, bold=bold, italic=italic
    )
    # 保留换行：段落里的 \n 转成 <w:br/>
    chunks = str(text).split("\n")
    body = "<w:br/>".join(f'<w:t xml:space="preserve">{escape(chunk)}</w:t>' for chunk in chunks)
    return f"<w:r>{props}{body}</w:r>"


def _para_props(
    style: DocxStyle,
    *,
    align: str = "",
    space_before_pt: float = 0.0,
    space_after_pt: float = 0.0,
    line: Optional[float] = None,
    indent_first_line: bool = False,
    indent_left_twips: int = 0,
    keep_next: bool = False,
    shading: str = "",
) -> str:
    parts: List[str] = []
    if keep_next:
        parts.append("<w:keepNext/>")
    if shading:
        parts.append(f'<w:shd w:val="clear" w:color="auto" w:fill="{shading}"/>')
    line_multiple = line if line else style.line_spacing
    parts.append(
        f'<w:spacing w:line="{int(240 * line_multiple)}" w:lineRule="auto" '
        f'w:before="{_twips_from_pt(space_before_pt)}" w:after="{_twips_from_pt(space_after_pt)}"/>'
    )
    if indent_first_line and style.first_line_indent:
        # firstLineChars 按「字符」缩进，中文排版比固定 twip 更稳
        parts.append('<w:ind w:firstLineChars="200" w:firstLine="420"/>')
    elif indent_left_twips:
        parts.append(f'<w:ind w:left="{int(indent_left_twips)}" w:hanging="{int(indent_left_twips)}"/>')
    if align:
        parts.append(f'<w:jc w:val="{align}"/>')
    return "<w:pPr>" + "".join(parts) + "</w:pPr>"


class DocxBuilder:
    """按报告结构拼 XML；所有方法返回 self 便于链式调用。"""

    def __init__(self, style: Optional[DocxStyle] = None) -> None:
        self.style = style or DocxStyle()
        self._body: List[str] = []
        self._footer_text = str(self.style.footer_text or "")
        self._use_footer = bool(self.style.footer_page_number) or bool(self._footer_text)

    # -- 内容块 ----------------------------------------------------------
    def title(self, text: str) -> "DocxBuilder":
        style = self.style
        props = _para_props(style, align="center", space_before_pt=0, space_after_pt=10, line=1.2)
        run = _run(
            style, text,
            font=style.heading_font, font_ascii=style.heading_font_ascii,
            size_pt=style.title_size, color=style.heading_color, bold=True,
        )
        self._body.append(f"<w:p>{props}{run}</w:p>")
        return self

    def subtitle(self, text: str) -> "DocxBuilder":
        style = self.style
        props = _para_props(style, align="center", space_before_pt=0, space_after_pt=14, line=1.3)
        run = _run(
            style, text,
            font=style.body_font, font_ascii=style.body_font_ascii,
            size_pt=style.subtitle_size, color=style.muted_color,
        )
        self._body.append(f"<w:p>{props}{run}</w:p>")
        return self

    def heading(self, text: str, level: int = 1) -> "DocxBuilder":
        """一/二级标题。颜色取 style.heading_color（默认近黑，不是主题蓝）。"""
        style = self.style
        size = style.h1_size if level <= 1 else style.h2_size
        before = 16 if level <= 1 else 10
        after = 7 if level <= 1 else 5
        props = _para_props(
            style, space_before_pt=before, space_after_pt=after, line=1.25, keep_next=True
        )
        run = _run(
            style, text,
            font=style.heading_font, font_ascii=style.heading_font_ascii,
            size_pt=size, color=style.heading_color, bold=True,
        )
        self._body.append(f"<w:p>{props}{run}</w:p>")
        return self

    def paragraph(
        self,
        text: str,
        *,
        indent: bool = True,
        bold: bool = False,
        color: Optional[str] = None,
        size: Optional[float] = None,
        align: str = "",
        space_after_pt: float = 4.0,
    ) -> "DocxBuilder":
        style = self.style
        if not str(text or "").strip():
            return self
        props = _para_props(
            style, align=align, space_after_pt=space_after_pt, indent_first_line=indent
        )
        run = _run(
            style, str(text),
            font=style.body_font, font_ascii=style.body_font_ascii,
            size_pt=size or style.body_size,
            color=color or style.body_color, bold=bold,
        )
        self._body.append(f"<w:p>{props}{run}</w:p>")
        return self

    def bullet(self, text: str, *, level: int = 0) -> "DocxBuilder":
        """项目符号用手工前缀 + 悬挂缩进，省掉 numbering.xml 这一整个部件。"""
        style = self.style
        marker = "·" if level == 0 else "–"
        indent = 300 * (level + 1)
        props = _para_props(
            style, space_after_pt=2.0, indent_left_twips=indent
        )
        run = _run(
            style, f"{marker} {text}",
            font=style.body_font, font_ascii=style.body_font_ascii,
            size_pt=style.body_size, color=style.body_color,
        )
        self._body.append(f"<w:p>{props}{run}</w:p>")
        return self

    def note(self, text: str) -> "DocxBuilder":
        """小字注释（口径说明、免责声明）。"""
        style = self.style
        props = _para_props(style, space_after_pt=3.0)
        run = _run(
            style, text,
            font=style.body_font, font_ascii=style.body_font_ascii,
            size_pt=max(7.5, style.body_size - 1.5), color=style.muted_color,
        )
        self._body.append(f"<w:p>{props}{run}</w:p>")
        return self

    def table(
        self,
        header: Sequence[str],
        rows: Iterable[Sequence[str]],
        *,
        widths_cm: Optional[Sequence[float]] = None,
        align: Optional[Sequence[str]] = None,
    ) -> "DocxBuilder":
        """带表头的表格；表头浅灰底、四周边框、行高紧凑。

        列宽给的是「厘米」，内部换算成 twip 写进 ``w:tblGrid`` 与每个 ``tcW``——
        只写 tblGrid 不给 tcW 时 Word 会按内容自适应，中文长句会把表格撑变形。
        """
        style = self.style
        header = [str(h) for h in (header or [])]
        row_list = [[str(c) for c in row] for row in (rows or [])]
        cols = max(len(header), max((len(r) for r in row_list), default=0))
        if cols <= 0:
            return self
        widths = list(widths_cm or [])
        if len(widths) != cols:
            widths = [USABLE_WIDTH_TWIPS / TWIPS_PER_CM / cols] * cols
        col_twips = [max(400, _twips_from_cm(w)) for w in widths]
        aligns = list(align or [])
        if len(aligns) != cols:
            aligns = ["left"] * cols

        border = (
            f'<w:tblBorders>'
            f'<w:top w:val="single" w:sz="4" w:space="0" w:color="{style.table_border_color}"/>'
            f'<w:left w:val="single" w:sz="4" w:space="0" w:color="{style.table_border_color}"/>'
            f'<w:bottom w:val="single" w:sz="4" w:space="0" w:color="{style.table_border_color}"/>'
            f'<w:right w:val="single" w:sz="4" w:space="0" w:color="{style.table_border_color}"/>'
            f'<w:insideH w:val="single" w:sz="4" w:space="0" w:color="{style.table_border_color}"/>'
            f'<w:insideV w:val="single" w:sz="4" w:space="0" w:color="{style.table_border_color}"/>'
            f'</w:tblBorders>'
            if style.table_borders
            else '<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/>'
            '<w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>'
        )
        grid = "".join(f'<w:gridCol w:w="{w}"/>' for w in col_twips)

        def cell(text: str, index: int, *, is_header: bool = False) -> str:
            width = col_twips[index]
            shading = (
                f'<w:shd w:val="clear" w:color="auto" w:fill="{style.table_header_bg}"/>'
                if is_header
                else ""
            )
            cell_props = (
                f'<w:tcPr><w:tcW w:w="{width}" w:type="dxa"/>{shading}'
                '<w:vAlign w:val="center"/></w:tcPr>'
            )
            para_props = _para_props(
                style,
                align=aligns[index] if not is_header else "left",
                space_after_pt=0,
                line=style.table_line_spacing,
            )
            run = _run(
                style, text or "",
                font=style.body_font, font_ascii=style.body_font_ascii,
                size_pt=style.table_size,
                color=style.heading_color if is_header else style.body_color,
                bold=is_header,
            )
            return f"<w:tc>{cell_props}<w:p>{para_props}{run}</w:p></w:tc>"

        xml = [
            "<w:tbl>",
            "<w:tblPr>",
            '<w:tblW w:w="5000" w:type="pct"/>',
            '<w:tblLayout w:type="fixed"/>',
            '<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="80" w:type="dxa"/>'
            '<w:bottom w:w="40" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar>',
            border,
            "</w:tblPr>",
            f"<w:tblGrid>{grid}</w:tblGrid>",
        ]
        if header:
            xml.append(
                '<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>'
                + "".join(cell(name, i, is_header=True) for i, name in enumerate(header))
                + "</w:tr>"
            )
        for row in row_list:
            cells = list(row) + [""] * (cols - len(row))
            xml.append(
                "<w:tr><w:trPr><w:cantSplit/></w:trPr>"
                + "".join(cell(value, i) for i, value in enumerate(cells[:cols]))
                + "</w:tr>"
            )
        xml.append("</w:tbl>")
        self._body.append("".join(xml))
        # 表格后面补一个空段落：Word 里两个表格紧挨会被自动合并
        self._body.append(
            f'<w:p>{_para_props(style, space_after_pt=0, line=1.0)}</w:p>'
        )
        return self

    def kv_table(self, items: Sequence[Tuple[str, str]], *, columns: int = 2) -> "DocxBuilder":
        """指标块：把若干「标签, 值」排成 columns 列的无边框表格（KPI 一行的效果）。"""
        style = self.style
        pairs = [(str(k), str(v)) for k, v in (items or [])]
        if not pairs:
            return self
        columns = max(1, min(int(columns or 1), len(pairs)))
        per_col = _twips_from_cm(USABLE_WIDTH_TWIPS / TWIPS_PER_CM / columns)
        rows_xml: List[str] = []
        for start in range(0, len(pairs), columns):
            chunk = pairs[start : start + columns]
            cells: List[str] = []
            for label, value in chunk:
                cell_props = f'<w:tcPr><w:tcW w:w="{per_col}" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>'
                label_run = _run(
                    style, label,
                    font=style.body_font, font_ascii=style.body_font_ascii,
                    size_pt=max(8.0, style.table_size - 0.5), color=style.muted_color,
                )
                value_run = _run(
                    style, value,
                    font=style.heading_font, font_ascii=style.heading_font_ascii,
                    size_pt=style.h2_size, color=style.heading_color, bold=True,
                )
                label_p = f"<w:p>{_para_props(style, space_after_pt=0, line=1.1)}{label_run}</w:p>"
                value_p = f"<w:p>{_para_props(style, space_after_pt=0, line=1.15)}{value_run}</w:p>"
                cells.append(f"<w:tc>{cell_props}{label_p}{value_p}</w:tc>")
            for _ in range(columns - len(chunk)):
                cells.append(f'<w:tc><w:tcPr><w:tcW w:w="{per_col}" w:type="dxa"/></w:tcPr><w:p/></w:tc>')
            rows_xml.append("<w:tr>" + "".join(cells) + "</w:tr>")
        grid = "".join(f'<w:gridCol w:w="{per_col}"/>' for _ in range(columns))
        self._body.append(
            "<w:tbl><w:tblPr>"
            '<w:tblW w:w="5000" w:type="pct"/><w:tblLayout w:type="fixed"/>'
            '<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/>'
            '<w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>'
            f"</w:tblPr><w:tblGrid>{grid}</w:tblGrid>" + "".join(rows_xml) + "</w:tbl>"
        )
        self._body.append(f'<w:p>{_para_props(style, space_after_pt=0, line=1.0)}</w:p>')
        return self

    def page_break(self) -> "DocxBuilder":
        self._body.append('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
        return self

    def spacer(self, pt: float = 6) -> "DocxBuilder":
        self._body.append(f'<w:p>{_para_props(self.style, space_after_pt=pt, line=1.0)}</w:p>')
        return self

    # -- 打包 ------------------------------------------------------------
    def _sect_pr(self) -> str:
        style = self.style
        margin = _twips_from_cm(style.margin_cm)
        footer_ref = '<w:footerReference w:type="default" r:id="rIdFooter"/>' if self._use_footer else ""
        return (
            "<w:sectPr>"
            f"{footer_ref}"
            f'<w:pgSz w:w="{A4_WIDTH_TWIPS}" w:h="{A4_HEIGHT_TWIPS}"/>'
            f'<w:pgMar w:top="{margin}" w:right="{margin}" w:bottom="{margin}" w:left="{margin}" '
            'w:header="720" w:footer="720" w:gutter="0"/>'
            '<w:cols w:space="425"/>'
            '<w:docGrid w:type="lines" w:linePitch="312"/>'
            "</w:sectPr>"
        )

    def _document_xml(self) -> str:
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:document xmlns:w="{_NS_W}" xmlns:r="{_NS_R}">'
            "<w:body>" + "".join(self._body) + self._sect_pr() + "</w:body></w:document>"
        )

    def _styles_xml(self) -> str:
        style = self.style
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:styles xmlns:w="{_NS_W}">'
            "<w:docDefaults><w:rPrDefault><w:rPr>"
            f'<w:rFonts w:ascii="{escape(style.body_font_ascii)}" w:hAnsi="{escape(style.body_font_ascii)}" '
            f'w:eastAsia="{escape(style.body_font)}" w:cs="{escape(style.body_font_ascii)}"/>'
            f'<w:sz w:val="{_pt(style.body_size)}"/><w:szCs w:val="{_pt(style.body_size)}"/>'
            f'<w:color w:val="{style.body_color}"/>'
            '<w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>'
            "</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>"
            f'<w:spacing w:line="{int(240 * style.line_spacing)}" w:lineRule="auto"/>'
            "</w:pPr></w:pPrDefault></w:docDefaults>"
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
            '<w:name w:val="Normal"/><w:qFormat/></w:style>'
            "</w:styles>"
        )

    def _footer_xml(self) -> str:
        style = self.style
        align = "center"
        parts: List[str] = []
        if self._footer_text:
            parts.append(
                _run(
                    style, self._footer_text + "    ",
                    font=style.body_font, font_ascii=style.body_font_ascii,
                    size_pt=max(7.5, style.body_size - 2.0), color=style.muted_color,
                )
            )
        if style.footer_page_number:
            parts.append(
                '<w:r><w:rPr>'
                f'<w:rFonts w:ascii="{escape(style.body_font_ascii)}" w:hAnsi="{escape(style.body_font_ascii)}" '
                f'w:eastAsia="{escape(style.body_font)}"/>'
                f'<w:color w:val="{style.muted_color}"/>'
                f'<w:sz w:val="{_pt(max(7.5, style.body_size - 2.0))}"/>'
                "</w:rPr>"
                '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:r>'
            )
        props = _para_props(style, align=align, space_after_pt=0, line=1.0)
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<w:ftr xmlns:w="{_NS_W}" xmlns:r="{_NS_R}">'
            f"<w:p>{props}" + "".join(parts) + "</w:p></w:ftr>"
        )

    def _document_rels(self) -> str:
        footer_rel = (
            f'<Relationship Id="rIdFooter" Type="{_NS_R}/footer" Target="footer1.xml"/>'
            if self._use_footer
            else ""
        )
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rIdStyles" Type="{_NS_R}/styles" Target="styles.xml"/>'
            f"{footer_rel}"
            "</Relationships>"
        )

    def to_bytes(self) -> bytes:
        content_types = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            + (
                '<Override PartName="/word/footer1.xml" '
                'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
                if self._use_footer
                else ""
            )
            + "</Types>"
        )
        package_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{_NS_R}/officeDocument" Target="word/document.xml"/>'
            "</Relationships>"
        )
        buffer = BytesIO()
        with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", content_types)
            archive.writestr("_rels/.rels", package_rels)
            archive.writestr("word/document.xml", self._document_xml())
            archive.writestr("word/_rels/document.xml.rels", self._document_rels())
            archive.writestr("word/styles.xml", self._styles_xml())
            if self._use_footer:
                archive.writestr("word/footer1.xml", self._footer_xml())
        return buffer.getvalue()

    def save(self, path: str) -> int:
        data = self.to_bytes()
        with open(path, "wb") as handle:
            handle.write(data)
        return len(data)


__all__ = ["DocxBuilder", "DocxStyle"]
