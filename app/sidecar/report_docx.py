# -*- coding: utf-8 -*-
"""report_docx.py — 报告数据包 → Word 文档结构。

为什么单独拆一层：``docx_writer`` 只回答「怎么画」（XML / 字体 / 表格），不回答
「取哪个数字、放第几节」。HTML 版报告的口径已经由 ``local_report`` / POC 模板定死，
这里照同一套取数路径翻译成 Word 章节，避免同一份报告在 HTML 与 Word 里出现两套数字。

容错约定（本模块的硬要求）：导出 Word 是用户点一下就该拿到文件的操作，不能因为某个
字段为空、类型不对而失败。因此分三层兜底：

1. 取数全部走 ``_as_dict`` / ``_as_list`` / ``_text`` / ``_as_int``，脏数据安静降级；
2. 每一节单独 try/except（``_guard``），某节崩了只丢这一节，其余照常输出；
3. 最外层再兜一层：连组装都失败时，退回「只有标题与窗口信息」的最小文档。

单位与字符：所有中文标点用全角；计数统一千分位；互动量用「1.2 万」紧凑写法（与
``notify_service`` 的通知口径一致）。
"""

from __future__ import annotations

import logging
import math
import re
from dataclasses import dataclass, replace
from functools import wraps
from typing import Any, Callable, Sequence

from docx_writer import DocxBuilder, DocxStyle

log = logging.getLogger(__name__)

DEFAULT_TITLE = "舆情监测报告"

# 表格行数上限：Word 里超过这些行就会跨页，客户更在意「一眼看完」
TREND_TABLE_LIMIT = 14
PLATFORM_TABLE_LIMIT = 7
NEGATIVE_TABLE_LIMIT = 10
POSITIVE_TABLE_LIMIT = 5
WARNING_LIMIT = 5

# 负面/正面事件表格里标题列的可见长度（含省略号）
TITLE_CELL_LIMIT = 40

# 平台码 → 中文名：本模块只依赖标准库 + docx_writer（不 import report_common，避免
# sidecar 模块间的循环依赖），所以按 report_common.PLATFORM_LABELS 复制同一份映射，
# 两处必须保持一致；平台码大小写不敏感，已是中文名时原样返回。
PLATFORM_LABELS = {
    "xhs": "小红书",
    "dy": "抖音",
    "ks": "快手",
    "bili": "B站",
    "wb": "微博",
    "tieba": "贴吧",
    "zhihu": "知乎",
}
LEVEL_BY_CODE = {"low": "低", "medium": "中", "high": "高"}

_SENTIMENT_KEYS: tuple[tuple[str, str], ...] = (
    ("positive", "正面"),
    ("neutral", "中性"),
    ("negative", "负面"),
)

# 表格里出现换行会把行高撑开、把版式顶破，统一压成单空格
_WHITESPACE = re.compile(r"\s+")


# ---------------------------------------------------------------------------
# 取数小工具：这一组函数必须「永远不抛异常」，它们是整份报告的防波堤
# ---------------------------------------------------------------------------
def _as_dict(value: object) -> dict[str, Any]:
    """只认 dict：JSON 里的 null/数组/标量一律当空块。"""
    return value if isinstance(value, dict) else {}


def _as_list(value: object) -> list[Any]:
    """只认 list/tuple：其余当空列表（tuple 兼容内部构造的常量）。"""
    return list(value) if isinstance(value, (list, tuple)) else []


def _dicts(value: object) -> list[dict[str, Any]]:
    """列表里只留 dict 元素，跳过脏行。"""
    return [item for item in _as_list(value) if isinstance(item, dict)]


def _text(value: object) -> str:
    """取文本：None / 容器 / 布尔都当空，避免把 ``{}``、``[]`` 或 ``True`` 写进报告。"""
    if value is None or isinstance(value, (dict, list, tuple, set, frozenset, bool)):
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return str(value) if math.isfinite(value) else ""
    try:
        return str(value).strip()
    except Exception:  # noqa: BLE001 - 取不出文本就当空，报告不能因为一个怪对象打不开
        return ""


def _texts(value: object) -> list[str]:
    """字符串列表里收出有效项（空串、容器元素丢弃）。"""
    return [text for text in (_text(item) for item in _as_list(value)) if text]


def _as_int(value: object, default: int = 0) -> int:
    """尽量转 int：带千分位的字符串、浮点 JSON 数值都兜住，转不了用 default。

    为什么不用 ``int(value)``：数据包是 JSON 落盘的，数字可能是 ``"1,234"``、``12.0``
    或 ``"12.0"``，直接 int 会抛；而这里一次异常就会毁掉整份报告。
    """
    if isinstance(value, bool):  # bool 是 int 子类，但 True 当 1 不是这里要的语义
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) else default
    if isinstance(value, str):
        cleaned = value.strip().replace(",", "").replace("，", "")
        if not cleaned:
            return default
        try:
            return int(float(cleaned))
        except (TypeError, ValueError, OverflowError):
            return default
    return default


def _as_float(value: object) -> float | None:
    """尽量转 float；转不了或非有限值返回 None（调用方据此显示「—」而不是假的 0）。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        return number if math.isfinite(number) else None
    if isinstance(value, str):
        cleaned = value.strip().replace(",", "").replace("，", "")
        if not cleaned:
            return None
        try:
            number = float(cleaned)
        except (TypeError, ValueError, OverflowError):
            return None
        return number if math.isfinite(number) else None
    return None


def _one_line(value: object) -> str:
    """单行化：标题/表格单元格里的换行、制表符压成空格。"""
    return _WHITESPACE.sub(" ", _text(value)).strip()


def _truncate(value: object, limit: int = TITLE_CELL_LIMIT) -> str:
    """截断到 limit 字以内并保留省略号（长度按「含省略号」算，表格才不会被撑宽）。"""
    text = _one_line(value)
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)] + "…"


def _fmt_int(value: object) -> str:
    """计数千分位：31200 → 31,200。"""
    return f"{_as_int(value):,}"


def _fmt_ratio(value: object) -> str:
    """0.1234 → 12.3%；非数值返回「—」，不要把缺数据写成 0%。

    口径照 ``local_report._format_ratio``：>1 视为已经是百分数，兼容旧数据包。
    """
    number = _as_float(value)
    if number is None or number < 0:
        return "—"
    if number <= 1.0:
        number *= 100
    return f"{number:.1f}%"


def _fmt_compact(value: object) -> str:
    """互动量紧凑写法：12345 → 1.2 万（与 notify_service._fmt_compact 一致）。"""
    number = _as_float(value)
    if number is None:
        return "—"
    if number >= 10000:
        return f"{number / 10000:.1f} 万"
    return f"{int(round(number)):,}"


def _fmt_average(value: float) -> str:
    """日均值去掉无意义的小数尾巴：12.0 → 12，12.86 → 12.86。"""
    if abs(value - round(value)) < 0.005:
        return f"{int(round(value)):,}"
    return f"{value:,.2f}"


def _platform_label(value: object) -> str:
    """平台码转中文名；已经是中文名或未知码原样返回（旧包可能直接存中文）。"""
    text = _one_line(value)
    if not text:
        return ""
    return PLATFORM_LABELS.get(text.lower(), text)


# ---------------------------------------------------------------------------
# 取数视图：章节函数只读这里，不再碰原始数据包
# ---------------------------------------------------------------------------
@dataclass(frozen=True, slots=True)
class _View:
    """摊平后的报告数据：每项都已确保是「章节能直接用」的类型。"""

    title: str
    subtitle: str
    instruction: str
    version: int
    counts: dict[str, Any]
    totals: dict[str, Any]
    sentiment: dict[str, Any]
    risk: dict[str, Any]
    ranking: tuple[dict[str, Any], ...]
    trend: dict[str, Any]
    days: tuple[dict[str, Any], ...]
    negative_events: tuple[dict[str, Any], ...]
    positive_events: tuple[dict[str, Any], ...]
    data_quality: dict[str, Any]
    warnings: tuple[str, ...]
    narrative: dict[str, Any]

    def narr(self, *keys: str) -> str:
        """取叙述文本：``narr("trend", "insight")``；缺任何一层都返回空串。"""
        node: object = self.narrative
        for key in keys:
            node = _as_dict(node).get(key)
        return _text(node)

    def narr_dicts(self, *keys: str) -> list[dict[str, Any]]:
        """取叙述里的对象列表（measures / follow_ups）。"""
        node: object = self.narrative
        for key in keys:
            node = _as_dict(node).get(key)
        return _dicts(node)

    def narr_texts(self, *keys: str) -> list[str]:
        """取叙述里的字符串列表（suggestions）。"""
        node: object = self.narrative
        for key in keys:
            node = _as_dict(node).get(key)
        return _texts(node)


def _subtitle_text(
    window: dict[str, Any],
    *,
    platforms: Sequence[str],
    keyword_count: int,
    counts: dict[str, Any],
    totals: dict[str, Any],
) -> str:
    """副标题：统计窗口 + 平台数 + 关键词数。缺窗口时只留后两项。"""
    start = _one_line(window.get("start"))
    end = _one_line(window.get("end"))
    segments: list[str] = []
    if start or end:
        segments.append(f"统计窗口 {start or '—'} ~ {end or '—'}")
    platform_count = (
        _as_int(counts.get("platforms"))
        or _as_int(totals.get("platforms"))
        or len(platforms)
    )
    if platform_count:
        segments.append(f"{platform_count} 个平台")
    if keyword_count:
        segments.append(f"{keyword_count} 个关键词")
    return " · ".join(segments)


def _build_view(
    package: object, *, title: str, version: int, instruction: str
) -> _View:
    """把数据包摊平成章节可用的视图；每一步都是容错取数，缺字段就是空值。"""
    root = _as_dict(package)
    report = _as_dict(root.get("report"))
    stats = _as_dict(root.get("stats"))
    counts = _as_dict(root.get("counts"))
    window = _as_dict(report.get("window"))
    totals = _as_dict(stats.get("totals"))
    trend = _as_dict(stats.get("trend"))

    keywords = tuple(_texts(report.get("keywords")))
    platforms = tuple(
        label
        for label in (_platform_label(item) for item in _texts(report.get("platforms")))
        if label
    )
    return _View(
        # 标题三层优先：显式传入（已定稿）> 数据包标题 > 固定兜底
        title=_one_line(title) or _one_line(report.get("title")) or DEFAULT_TITLE,
        subtitle=_subtitle_text(
            window,
            platforms=platforms,
            keyword_count=len(keywords),
            counts=counts,
            totals=totals,
        ),
        instruction=_text(instruction),
        version=_as_int(version, 1) or 1,
        counts=counts,
        totals=totals,
        sentiment=_as_dict(stats.get("sentiment")),
        risk=_as_dict(stats.get("risk")),
        ranking=tuple(_dicts(stats.get("platform_ranking"))),
        trend=trend,
        days=tuple(_dicts(trend.get("days"))),
        negative_events=tuple(_dicts(stats.get("negative_events"))),
        positive_events=tuple(_dicts(stats.get("positive_events"))),
        data_quality=_as_dict(stats.get("data_quality")),
        warnings=tuple(_texts(stats.get("warnings"))),
        narrative=_as_dict(root.get("narrative")),
    )


# ---------------------------------------------------------------------------
# 写入器薄包装：顺手统计章节/段落/表格数（导出接口要回报这些数字）
# ---------------------------------------------------------------------------
class _Doc:
    """``DocxBuilder`` 的计数包装：章节代码不该自己数段落，也不该重复判空。"""

    def __init__(self, style: DocxStyle) -> None:
        self.builder = DocxBuilder(style)
        self.paragraphs = 0
        self.tables = 0
        self.sections = 0

    def title(self, text: str) -> None:
        self.builder.title(_one_line(text) or DEFAULT_TITLE)
        self.paragraphs += 1

    def subtitle(self, text: str) -> None:
        clean = _one_line(text)
        if not clean:
            return
        self.builder.subtitle(clean)
        self.paragraphs += 1

    def chapter(self, text: str) -> None:
        """一级章节标题（八章固定顺序）。"""
        self.builder.heading(_one_line(text), level=1)
        self.sections += 1
        self.paragraphs += 1

    def sub(self, text: str) -> None:
        """二级标题（本次修订说明）。"""
        self.builder.heading(_one_line(text), level=2)
        self.paragraphs += 1

    def para(self, text: str, *, indent: bool = True, bold: bool = False) -> None:
        clean = _text(text)
        if not clean:
            return
        self.builder.paragraph(clean, indent=indent, bold=bold)
        self.paragraphs += 1

    def bullet(self, text: str) -> None:
        clean = _one_line(text)
        if not clean:
            return
        self.builder.bullet(clean)
        self.paragraphs += 1

    def note(self, text: str) -> None:
        clean = _one_line(text)
        if not clean:
            return
        self.builder.note(clean)
        self.paragraphs += 1

    def table(
        self,
        header: Sequence[str],
        rows: Sequence[Sequence[str]],
        *,
        widths_cm: Sequence[float] | None = None,
        align: Sequence[str] | None = None,
    ) -> None:
        body = [list(row) for row in rows if row]
        if not body:
            return
        self.builder.table(header, body, widths_cm=widths_cm, align=align)
        self.tables += 1

    def kv(self, items: Sequence[tuple[str, str]], *, columns: int = 3) -> None:
        if not items:
            return
        self.builder.kv_table(list(items), columns=columns)
        self.tables += 1


def _resolve_style(style: object, footer_text: str) -> DocxStyle:
    """容错解析排版参数：None / 脏 dict / 意外类型都回落默认样式。

    为什么先 replace 复制：``report_manager.docx_style()`` 返回的是按用户设置拼出来的
    对象，就地改 ``footer_text`` 会把「导出这一刻」的参数写进共享状态。
    """
    try:
        if isinstance(style, DocxStyle):
            base = replace(style)
        elif isinstance(style, dict):
            base = DocxStyle.from_dict(style)
        else:
            base = DocxStyle()
    except Exception:  # noqa: BLE001 - 排版参数解析失败不该挡住导出
        log.exception("Word 排版参数解析失败，使用默认样式")
        base = DocxStyle()
    text = _one_line(footer_text)
    if text:
        try:
            base = replace(base, footer_text=text)
        except Exception:  # noqa: BLE001 - 页脚只是锦上添花
            log.exception("页脚文字设置失败（忽略）")
    return base


# ---------------------------------------------------------------------------
# 章节渲染
# ---------------------------------------------------------------------------
_SectionFn = Callable[[_Doc, _View], None]


def _guard(fn: _SectionFn) -> _SectionFn:
    """单节异常隔离：某块数据畸形只丢这一节，不连累整份报告。"""

    @wraps(fn)
    def wrapper(doc: _Doc, view: _View) -> None:
        try:
            fn(doc, view)
        except Exception:  # noqa: BLE001 - 容错是本模块的硬要求
            log.exception("Word 报告「%s」渲染失败，已跳过该节", fn.__name__)

    return wrapper


def _metric_counts(view: _View) -> tuple[int, int, int]:
    """(总声量, 内容, 评论)：totals 优先，旧数据包只有 counts 时用它兜底。"""
    content = _as_int(view.totals.get("content")) or _as_int(view.counts.get("content"))
    comments = _as_int(view.totals.get("comments")) or _as_int(view.counts.get("comments"))
    items = (
        _as_int(view.totals.get("items"))
        or _as_int(view.counts.get("total"))
        or content + comments
    )
    return items, content, comments


def _engagement_total(view: _View) -> float | None:
    """内容互动量：优先 totals.content_engagement，缺了就按 content_interactions 求和。"""
    value = _as_float(view.totals.get("content_engagement"))
    if value is not None:
        return value
    interactions = _as_dict(view.totals.get("content_interactions"))
    if not interactions:
        return None
    return sum(_as_float(item) or 0.0 for item in interactions.values())


def _overall_negative_ratio(view: _View) -> object:
    """全量负面占比：sentiment.overall.negative.ratio，缺了退回 risk.negative_ratio。"""
    overall = _as_dict(view.sentiment.get("overall"))
    negative = _as_dict(overall.get("negative"))
    ratio = negative.get("ratio")
    return ratio if _as_float(ratio) is not None else view.risk.get("negative_ratio")


def _risk_level(view: _View) -> str:
    """风险等级文本：stats.risk.level > narrative.risk.level > level_code 映射。"""
    level = _one_line(view.risk.get("level")) or view.narr("risk", "level")
    if level:
        return level
    return LEVEL_BY_CODE.get(_one_line(view.risk.get("level_code")).lower(), "")


def _event_number(event: dict[str, Any], index: int) -> str:
    """事件序号：优先 event_id（与 measures 的编号能对上），否则 rank / 顺序号。"""
    event_id = _one_line(event.get("event_id"))
    if event_id:
        return event_id
    rank = _as_int(event.get("rank"))
    return str(rank) if rank else str(index)


# -- 章节一：总体概览 --------------------------------------------------------
def _overview_headline(view: _View) -> str:
    """无 AI 叙述时的判断句：只看「近 180 天是否有新增负面」这一条口径。"""
    fresh = [
        event
        for event in view.negative_events
        if _one_line(event.get("handling_code")) != "archived"
    ]
    if fresh:
        return f"存在 {len(fresh)} 起近期新增负面，需重点关注"
    if view.negative_events:
        return "负面以历史存量为主，整体风险可控"
    level = _risk_level(view)
    return f"本期未识别到负面内容帖，风险等级「{level}」" if level else "本期未识别到负面内容帖，整体舆情平稳"


def _overview_summary(view: _View) -> str:
    """用 stats 自己的数字拼概况句，口径与 narrator._build_overview 对齐。"""
    items, content, comments = _metric_counts(view)
    platform_count = _as_int(view.totals.get("platforms")) or len(view.ranking)
    parts = [
        f"本期共采集到 {_fmt_int(items)} 条提及（内容 {_fmt_int(content)} 条、"
        f"评论 {_fmt_int(comments)} 条），覆盖 {platform_count} 个平台。"
    ]
    overall = _as_dict(view.sentiment.get("overall"))
    buckets = {label: _as_dict(overall.get(key)) for key, label in _SENTIMENT_KEYS}
    if any(_as_int(bucket.get("count")) for bucket in buckets.values()):
        parts.append(
            "情感结构为"
            + "、".join(
                f"{label} {_fmt_int(buckets[label].get('count'))} 条"
                f"（{_fmt_ratio(buckets[label].get('ratio'))}）"
                for label in ("正面", "中性", "负面")
            )
            + "。"
        )
    level = _risk_level(view)
    if level:
        parts.append(f"风险等级「{level}」。")
    if view.ranking:
        top = view.ranking[0]
        parts.append(
            f"声量最高为 {_platform_label(top.get('platform')) or '—'}"
            f"（{_fmt_int(top.get('mentions'))} 条，占 {_fmt_ratio(top.get('share'))}）。"
        )
    return "".join(parts)


def _overview_metrics(view: _View) -> list[tuple[str, str]]:
    """指标块：总声量 / 内容 / 评论 / 互动量 / 负面占比 / 风险等级。"""
    items, content, comments = _metric_counts(view)
    engagement = _engagement_total(view)
    return [
        ("总声量", _fmt_int(items)),
        ("内容", _fmt_int(content)),
        ("评论", _fmt_int(comments)),
        ("互动量", _fmt_compact(engagement) if engagement is not None else "—"),
        ("负面占比", _fmt_ratio(_overall_negative_ratio(view))),
        ("风险等级", _risk_level(view) or "—"),
    ]


@_guard
def _render_overview(doc: _Doc, view: _View) -> None:
    """一、总体概览：判断句 + 概况段 + KPI 指标块。"""
    doc.chapter("一、总体概览")
    doc.para(view.narr("overview", "headline") or _overview_headline(view), bold=True, indent=False)
    doc.para(view.narr("overview", "one_line_summary") or _overview_summary(view))
    doc.kv(_overview_metrics(view), columns=3)


# -- 章节二：声量趋势 --------------------------------------------------------
def _trend_peak(view: _View) -> dict[str, Any]:
    """峰值日：优先 stats.trend.peak，缺了就从按日数据里取最大值。"""
    peak = _as_dict(view.trend.get("peak"))
    if peak:
        return peak
    if not view.days:
        return {}
    return max(
        view.days,
        key=lambda day: (_as_int(day.get("total")), _one_line(day.get("date"))),
    )


def _trend_totals(view: _View) -> tuple[int, int, int]:
    """趋势窗口合计 (条数, 内容, 评论)：window_totals 优先，缺了就按日累加。"""
    totals = _as_dict(view.trend.get("window_totals"))
    day_items = sum(_as_int(day.get("total")) for day in view.days)
    day_content = sum(_as_int(day.get("content")) for day in view.days)
    day_comments = sum(_as_int(day.get("comments")) for day in view.days)
    return (
        _as_int(totals.get("items")) or day_items,
        _as_int(totals.get("content")) or day_content,
        _as_int(totals.get("comments")) or day_comments,
    )


def _trend_insight(view: _View) -> str:
    """无 AI 叙述时的趋势说明：窗口、总量、日均、峰值。"""
    if not view.days:
        return "本期没有按日趋势数据，无法还原发布节奏。"
    items, content, comments = _trend_totals(view)
    window = _as_dict(view.trend.get("window"))
    start = _one_line(window.get("start")) or _one_line(view.days[0].get("date"))
    end = _one_line(window.get("end")) or _one_line(view.days[-1].get("date"))
    average = _as_float(_as_dict(view.trend.get("window_totals")).get("daily_average"))
    average = average if average is not None else (items / len(view.days))
    text = (
        f"{start} 至 {end} 共记录发布声量 {_fmt_int(items)} 条"
        f"（内容 {_fmt_int(content)} 条、评论 {_fmt_int(comments)} 条），"
        f"日均 {_fmt_average(average)} 条。"
    )
    peak = _trend_peak(view)
    if peak:
        label = _one_line(peak.get("label")) or _one_line(peak.get("date"))
        text += f"峰值出现在 {label or '—'}（{_fmt_int(peak.get('total'))} 条）。"
    return text


@_guard
def _render_trend(doc: _Doc, view: _View) -> None:
    """二、声量趋势：说明段 + 按日表格（>14 天只留最近 14 天）。"""
    doc.chapter("二、声量趋势")
    insight = view.narr("trend", "insight")
    days = list(view.days)
    if not days:
        # 没有按日数据时只写一句：有 AI 说明就用它，否则给固定注释，不要两句同义话
        if insight:
            doc.para(insight)
        else:
            doc.note("本期没有按日趋势数据，趋势表未生成。")
        trend_note = _text(view.trend.get("note"))
        if trend_note and trend_note != insight:
            doc.note(trend_note)
        return
    doc.para(insight or _trend_insight(view))

    items, content, comments = _trend_totals(view)
    average = _as_float(_as_dict(view.trend.get("window_totals")).get("daily_average"))
    average = average if average is not None else (items / len(days))
    doc.para(
        f"近 {len(days)} 天日均发布 {_fmt_average(average)} 条"
        f"（内容 {_fmt_int(content)} 条、评论 {_fmt_int(comments)} 条）。"
    )

    shown = days[-TREND_TABLE_LIMIT:]
    rows = [
        [
            _one_line(day.get("date")) or _one_line(day.get("label")) or "—",
            _fmt_int(day.get("content")),
            _fmt_int(day.get("comments")),
            _fmt_int(day.get("total")),
        ]
        for day in shown
    ]
    doc.table(
        ["日期", "内容", "评论", "合计"],
        rows,
        widths_cm=[4.6, 4.0, 4.0, 3.8],
        align=["left", "right", "right", "right"],
    )
    if len(days) > TREND_TABLE_LIMIT:
        doc.note(f"按日趋势仅展示最近 {TREND_TABLE_LIMIT} 天，另有 {len(days) - TREND_TABLE_LIMIT} 天未列出。")

    trend_note = _text(view.trend.get("note"))
    if trend_note:
        doc.note(trend_note)


# -- 章节三：情感分布 --------------------------------------------------------
def _sentiment_insight(view: _View) -> str:
    """无 AI 叙述时的情感说明。"""
    overall = _as_dict(view.sentiment.get("overall"))
    buckets = {label: _as_dict(overall.get(key)) for key, label in _SENTIMENT_KEYS}
    total = sum(_as_int(bucket.get("count")) for bucket in buckets.values())
    if not total:
        return "本期没有可用于情感统计的样本。"
    text = (
        "全量 "
        + _fmt_int(total)
        + " 条样本中，"
        + "、".join(
            f"{label} {_fmt_int(buckets[label].get('count'))} 条"
            f"（{_fmt_ratio(buckets[label].get('ratio'))}）"
            for label in ("正面", "中性", "负面")
        )
        + "。"
    )
    level = _risk_level(view)
    if level:
        text += f"风险等级按全量负面占比判定为「{level}」。"
    return text


def _sentiment_untagged(view: _View) -> bool:
    """本期情感是否「没真正打标」：没配分析器，或整批全部 neutral 兜底。

    兜底的口径来自 ``report_sentiment.analyze_dataset_sentiment`` 写进
    ``data_quality.sentiment`` 的 ``analyzer_configured`` / ``fallback_neutral_items``。
    """
    quality = _as_dict(view.data_quality.get("sentiment"))
    if quality.get("analyzer_configured") is False:
        return True
    fallback = _as_int(quality.get("fallback_neutral_items"), -1)
    total = _as_int(quality.get("items")) or _metric_counts(view)[0]
    return fallback > 0 and total > 0 and fallback >= total


@_guard
def _render_sentiment(doc: _Doc, view: _View) -> None:
    """三、情感分布：三行表 + 未打标提示。"""
    doc.chapter("三、情感分布")
    overall = _as_dict(view.sentiment.get("overall"))
    insight = view.narr("sentiment", "insight")
    # 只要任意一类有计数就出表；全空时只留一句话，避免一张 0/0/0 的假表加两句同义注释
    has_counts = any(
        _as_int(_as_dict(overall.get(key)).get("count")) for key, _ in _SENTIMENT_KEYS
    )
    if not has_counts:
        if insight:
            doc.para(insight)
        else:
            doc.note("本期没有情感统计结果，占比无法计算。")
        return
    doc.para(insight or _sentiment_insight(view))
    rows = [
        [
            label,
            _fmt_int(_as_dict(overall.get(key)).get("count")),
            _fmt_ratio(_as_dict(overall.get(key)).get("ratio")),
        ]
        for key, label in _SENTIMENT_KEYS
    ]
    doc.table(
        ["情感", "条数", "占比"],
        rows,
        widths_cm=[5.6, 5.4, 5.4],
        align=["left", "right", "right"],
    )
    if _sentiment_untagged(view):
        doc.note("本期情感未完成打标，占比仅作参考。")


# -- 章节四：平台分布 --------------------------------------------------------
def _platform_insight(view: _View) -> str:
    """无 AI 叙述时的平台说明：谁最高、覆盖几个平台。"""
    if not view.ranking:
        return "本期没有平台声量数据。"
    top = view.ranking[0]
    return (
        f"声量最高为 {_platform_label(top.get('platform')) or '—'}"
        f"（{_fmt_int(top.get('mentions'))} 条，占 {_fmt_ratio(top.get('share'))}）；"
        f"本期共 {len(view.ranking)} 个平台有数据。"
    )


@_guard
def _render_platform(doc: _Doc, view: _View) -> None:
    """四、平台分布：排名表（≤7 行）。"""
    doc.chapter("四、平台分布")
    ranking = list(view.ranking)
    insight = view.narr("platform", "insight")
    if not ranking:
        if insight:
            doc.para(insight)
        else:
            doc.note("本期没有平台声量数据。")
        return
    doc.para(insight or _platform_insight(view))
    rows = []
    for index, row in enumerate(ranking[:PLATFORM_TABLE_LIMIT], start=1):
        rows.append(
            [
                str(_as_int(row.get("rank")) or index),
                _platform_label(row.get("platform")) or "—",
                _fmt_int(row.get("content")),
                _fmt_int(row.get("comments")),
                _fmt_ratio(row.get("share")),
                _fmt_ratio(row.get("negative_ratio")),
            ]
        )
    doc.table(
        ["排名", "平台", "内容", "评论", "占比", "负面占比"],
        rows,
        widths_cm=[1.3, 3.5, 2.6, 2.6, 3.2, 3.2],
        align=["center", "left", "right", "right", "right", "right"],
    )
    if len(ranking) > PLATFORM_TABLE_LIMIT:
        doc.note(f"另有 {len(ranking) - PLATFORM_TABLE_LIMIT} 个平台未列出。")


# -- 章节五：重点负面事件 ----------------------------------------------------
def _negative_intro(view: _View) -> str:
    """无 AI 叙述时的负面引入句。

    「N 起」取自 ``stats.risk.negative_events``（全量负面内容帖），
    与表格的 Top N 口径不同，所以这里显式区分「识别到」与「表内列示」。
    """
    events = view.negative_events
    total = _as_int(view.risk.get("negative_events")) or len(events)
    if not total and not events:
        return "本期未识别到负面内容帖。"
    shown = min(len(events), NEGATIVE_TABLE_LIMIT)
    return (
        f"本期识别负面内容 {_fmt_int(total)} 起，表中按热度列示 {shown} 起；"
        "「互动量」为点赞、评论、转发等平台互动字段的加权折算值。"
    )


@_guard
def _render_negative(doc: _Doc, view: _View) -> None:
    """五、重点负面事件：表格（≤10 行）+ 处置建议 bullet + 口径 note。"""
    doc.chapter("五、重点负面事件")
    intro = view.narr("negative", "intro")
    events = list(view.negative_events)
    if not events:
        # 无事件时仍保留叙述 note：评论驱动的风险要靠它解释（例如「风险来自评论区」）
        if intro:
            doc.para(intro)
        else:
            doc.note("本期未识别到负面内容帖。")
        doc.note(view.narr("negative", "note"))
        return
    doc.para(intro or _negative_intro(view))
    rows = [
        [
            _event_number(event, index),
            _platform_label(event.get("platform")) or "—",
            _truncate(_one_line(event.get("title")) or _one_line(event.get("summary"))) or "—",
            _fmt_compact(event.get("engagement")),
            _one_line(event.get("handling_status")) or "—",
        ]
        for index, event in enumerate(events[:NEGATIVE_TABLE_LIMIT], start=1)
    ]
    doc.table(
        ["序号", "平台", "标题", "互动", "状态"],
        rows,
        widths_cm=[1.5, 2.4, 7.2, 2.3, 3.0],
        align=["center", "left", "left", "right", "left"],
    )
    if len(events) > NEGATIVE_TABLE_LIMIT:
        doc.note(f"另有 {len(events) - NEGATIVE_TABLE_LIMIT} 条负面事件未列出。")

    for measure in view.narr_dicts("negative", "measures"):
        event_id = _one_line(measure.get("event_id")) or "事件"
        text = _text(measure.get("measure"))
        if not text:
            continue
        status = _one_line(measure.get("status"))
        doc.bullet(f"{event_id}：{text}（{status}）" if status else f"{event_id}：{text}")

    doc.note(view.narr("negative", "note"))


# -- 章节六：正面亮点 --------------------------------------------------------
def _positive_intro(view: _View) -> str:
    """无 AI 叙述时的正面引入句。"""
    content = _as_dict(view.sentiment.get("content"))
    positive_count = _as_int(_as_dict(content.get("positive")).get("count"))
    events = view.positive_events
    if not events and not positive_count:
        return "本期未识别到正面内容。"
    if not events:
        return f"本期正面内容 {_fmt_int(positive_count)} 起，未生成重点事件清单。"
    return (
        f"本期识别正面内容 {_fmt_int(positive_count or len(events))} 起，"
        f"按热度取前 {min(len(events), POSITIVE_TABLE_LIMIT)} 起展示。"
    )


@_guard
def _render_positive(doc: _Doc, view: _View) -> None:
    """六、正面亮点：表格（≤5 行）+ 可放大内容 follow-up bullet。"""
    doc.chapter("六、正面亮点")
    intro = view.narr("positive", "intro")
    events = list(view.positive_events)
    if not events:
        if intro:
            doc.para(intro)
        else:
            doc.note("本期未识别到正面重点内容。")
        return
    doc.para(intro or _positive_intro(view))
    rows = [
        [
            _event_number(event, index),
            _platform_label(event.get("platform")) or "—",
            _truncate(_one_line(event.get("title")) or _one_line(event.get("summary"))) or "—",
            _fmt_compact(event.get("engagement")),
        ]
        for index, event in enumerate(events[:POSITIVE_TABLE_LIMIT], start=1)
    ]
    doc.table(
        ["序号", "平台", "标题", "互动"],
        rows,
        widths_cm=[1.5, 2.6, 9.3, 3.0],
        align=["center", "left", "left", "right"],
    )
    if len(events) > POSITIVE_TABLE_LIMIT:
        doc.note(f"另有 {len(events) - POSITIVE_TABLE_LIMIT} 条正面内容未列出。")

    for item in view.narr_dicts("positive", "follow_ups")[:POSITIVE_TABLE_LIMIT]:
        follow_up = _text(item.get("follow_up"))
        if not follow_up:
            continue
        event_id = _one_line(item.get("event_id")) or "正面内容"
        suffix = "（建议优先放大）" if item.get("worth_amplifying") is True else ""
        doc.bullet(f"{event_id}：{follow_up}{suffix}")


# -- 章节七：风险评级与建议 --------------------------------------------------
def _risk_assessment(view: _View) -> str:
    """无 AI 叙述时的风险评估句。"""
    level = _risk_level(view) or "—"
    basis = _text(view.risk.get("basis"))
    if basis:
        return f"本期风险等级「{level}」：{basis}"
    return (
        f"本期风险等级「{level}」，全量负面占比 {_fmt_ratio(_overall_negative_ratio(view))}，"
        f"负面内容 {_fmt_int(view.risk.get('negative_events'))} 起、"
        f"负面评论 {_fmt_int(view.risk.get('negative_comments'))} 条。"
    )


def _default_suggestions(view: _View) -> list[str]:
    """无 AI 叙述时按数据生成的通用建议（平台 / 负面 / 风险三条）。"""
    suggestions: list[str] = []
    if view.ranking:
        top = view.ranking[0]
        suggestions.append(
            f"平台监测：{_platform_label(top.get('platform')) or '—'} 以 "
            f"{_fmt_int(top.get('mentions'))} 条居首（占全量 {_fmt_ratio(top.get('share'))}），"
            "建议维持该平台的采集与评论抓取频次，避免主阵地漏采。"
        )
    if view.negative_events:
        suggestions.append(
            f"负面跟进：对表中 {min(len(view.negative_events), NEGATIVE_TABLE_LIMIT)} 起负面内容"
            "逐条核实事实、48 小时内确定回应口径，并把「当前状态」接入工单系统跟踪。"
        )
    else:
        suggestions.append(
            "负面台账：本期未识别负面内容帖，建议按周复核关键词与排除词，防止关键词过窄造成漏采。"
        )
    level = _risk_level(view)
    if level in ("中", "高"):
        suggestions.append(
            f"风险处置：本期风险等级「{level}」，建议优先排查评论区负面诉求，"
            "并准备统一回应口径，避免单条负面在评论区二次扩散。"
        )
    if not suggestions:
        suggestions.append("建议补齐采集窗口与关键词配置后重新生成报告，再做趋势与情感判断。")
    return suggestions


@_guard
def _render_risk(doc: _Doc, view: _View) -> None:
    """七、风险评级与建议：等级段 + 评估段 + 编号建议。"""
    doc.chapter("七、风险评级与建议")
    level = _risk_level(view) or "—"
    doc.para(f"本期风险等级：{level}", bold=True, indent=False)
    doc.para(view.narr("risk", "assessment") or _risk_assessment(view))

    suggestions = view.narr_texts("suggestions") or _default_suggestions(view)
    for index, suggestion in enumerate(suggestions, start=1):
        doc.bullet(f"{index}. {suggestion}")
    doc.note(view.narr("suggestions_note"))


# -- 章节八：数据说明 --------------------------------------------------------
def _default_disclaimer() -> str:
    """无 AI 叙述时的免责/口径说明。"""
    return (
        "本报告由「舆见 OpinionLens」基于本期采集样本自动生成，章节顺序与统计口径和"
        "HTML 版报告一致；样本仅代表已采集到的公开内容，不代表平台全量讨论。"
    )


@_guard
def _render_data_notes(doc: _Doc, view: _View) -> None:
    """八、数据说明：免责声明 + 数据提示（最多 5 条）+ 固定口径说明。"""
    doc.chapter("八、数据说明")
    doc.para(view.narr("disclaimer") or _default_disclaimer())
    warnings = list(view.warnings)
    for warning in warnings[:WARNING_LIMIT]:
        doc.note(f"· {warning}")
    if len(warnings) > WARNING_LIMIT:
        doc.note(f"另有 {len(warnings) - WARNING_LIMIT} 条数据提示未列出。")
    doc.note("口径说明：声量 = 内容数 + 评论数；评论按每条内容上限采集，不代表平台全量。")
    if view.version > 1:
        doc.note(f"报告版本：v{view.version}")


@_guard
def _render_revision(doc: _Doc, view: _View) -> None:
    """修订说明：仅 v2+（带 instruction）时出现在文末。"""
    instruction = _text(view.instruction)
    if not instruction:
        return
    doc.sub("本次修订说明")
    doc.para(instruction)


@_guard
def _render_header(doc: _Doc, view: _View) -> None:
    """标题 + 副标题（窗口 / 平台 / 关键词）。"""
    doc.title(view.title)
    doc.subtitle(view.subtitle)


_SECTIONS: tuple[_SectionFn, ...] = (
    _render_overview,
    _render_trend,
    _render_sentiment,
    _render_platform,
    _render_negative,
    _render_positive,
    _render_risk,
    _render_data_notes,
)


def _render_all(doc: _Doc, view: _View) -> None:
    """章节顺序固定：先标题，再八章，最后修订说明。"""
    _render_header(doc, view)
    for section in _SECTIONS:
        section(doc, view)
    _render_revision(doc, view)


# ---------------------------------------------------------------------------
# 对外接口
# ---------------------------------------------------------------------------
def _fallback_result(view: _View, style: object, footer_text: str) -> dict[str, Any]:
    """组装失败时的最小文档：只有标题与窗口信息，但一定是能打开的文件。"""
    try:
        doc = _Doc(_resolve_style(style, footer_text))
        doc.title(view.title)
        doc.subtitle(view.subtitle)
        return {
            "docx": doc.builder.to_bytes(),
            "sections": 0,
            "paragraphs": doc.paragraphs,
            "tables": 0,
        }
    except Exception:  # noqa: BLE001 - 最后一道兜底
        log.exception("Word 最小文档生成失败，退回空白文档")
        return {"docx": _constant_docx_bytes(), "sections": 0, "paragraphs": 0, "tables": 0}


def _constant_docx_bytes() -> bytes:
    """只会用常量拼一份空白文档：理论上不可能失败，作为字节层面的最后保证。"""
    try:
        return DocxBuilder(DocxStyle()).title(DEFAULT_TITLE).to_bytes()
    except Exception:  # noqa: BLE001 - 连这个都失败就只能交回空字节
        log.exception("空白 Word 生成失败")
        return b""


def render_docx(
    package: dict,
    *,
    title: str = "",
    version: int = 1,
    instruction: str = "",
    style: DocxStyle | None = None,
    footer_text: str = "",
) -> dict:
    """把报告数据包渲染成 Word。

    返回 ``{"docx": bytes, "sections": int, "paragraphs": int, "tables": int}``。
    段落数只统计正文块（标题、章节、段落、条目、注释），不含表格单元格与表格后的
    空行——那些是排版产物，不是内容。

    永不抛异常：任何字段缺失/类型不对都只影响它所在的那一块，最坏情况也应产出一份
    只有标题与窗口信息、能被 Word 打开的文档。
    """
    view = _build_view(package, title=title, version=version, instruction=instruction)
    try:
        doc = _Doc(_resolve_style(style, footer_text))
        _render_all(doc, view)
        data = doc.builder.to_bytes()
    except Exception:  # noqa: BLE001 - 打包层异常：退回最小文档，不让导出失败
        log.exception("Word 报告组装失败，退回最小文档")
        return _fallback_result(view, style, footer_text)
    return {
        "docx": data,
        "sections": doc.sections,
        "paragraphs": doc.paragraphs,
        "tables": doc.tables,
    }


__all__ = ["DEFAULT_TITLE", "render_docx"]
