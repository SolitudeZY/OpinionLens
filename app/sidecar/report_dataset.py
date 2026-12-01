# -*- coding: utf-8 -*-
"""
report_dataset.py — SQLite → `NormalizedDataset`（P1-1 拆分自 report_data.py）

职责（只做「读库 + 归一」，不碰统计/情感/数据包）：
  1. 按**发布时间窗口**（`window_start` 00:00:00 ~ `window_end` 23:59:59，Asia/Shanghai）读取
     7 平台内容/评论，复用 `app/report_pipeline` 的 `NormalizedDataset` 字段约定
     （不复制 POC 代码）；
  2. 关键词召回（`source_keyword` token 交集）+ 文本相关度（title/desc/正文/nickname）过滤，
     `off_brand` 行不进入 dataset；
  3. 去重（内容按平台 ID、评论按评论 ID，保留 `last_modify_ts` 最新的一行）；
  4. 评论只取「窗口内内容的评论」；评论时间异常时回退父内容发布时间并计数；
  5. 产出 `data_quality`（行数/去重/时间解析失败/窗口过滤明细）。

统计与数据包组装见 `report_package.py`，情感批处理见 `report_sentiment.py`。
"""

from __future__ import annotations

import os
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from report_common import (
    COMMENT_SPECS,
    CONTENT_SPECS,
    DEFAULT_PLATFORMS,
    PLATFORM_LABELS,
    TIMEZONE,
    TZ,
    _file_sha256,
    _fmt_dt,
    _is_blank,
    _normalize_platform,
    _read_rows,
    _table_exists,
    _text,
    _to_epoch_ms,
    _to_int,
    _truncate,
    _unique,
    keyword_tokens,
    load_poc_modules,
    open_media_db,
    parse_publish_time,
    parse_window,
)


# ---------------------------------------------------------------------------
# 行 → 字段（各平台列名差异在这里吸收）
# ---------------------------------------------------------------------------
def _haystack(row: Dict[str, Any], content_spec: Dict[str, Any]) -> str:
    parts = []
    for column in ("title", "desc", "content", "content_text"):
        if column in row and not _is_blank(row[column]):
            parts.append(_text(row[column]))
    for column in content_spec.get("author_cols", []):
        if column in row and not _is_blank(row[column]):
            parts.append(_text(row[column]))
    for column in ("nickname", "user_nickname"):
        if column in row and not _is_blank(row[column]):
            parts.append(_text(row[column]))
    return "\n".join(parts).lower()


def _row_time(row: Dict[str, Any], columns: Sequence[str]) -> Optional[datetime]:
    for column in columns:
        if column in row and not _is_blank(row[column]):
            parsed = parse_publish_time(row[column])
            if parsed is not None:
                return parsed
    return None


def _row_title(row: Dict[str, Any], spec: Dict[str, Any]) -> str:
    for column in spec.get("title_cols", []):
        if column in row and not _is_blank(row[column]):
            return _text(row[column])
    return ""


def _row_text(row: Dict[str, Any], spec: Dict[str, Any]) -> str:
    parts: List[str] = []
    for column in spec.get("text_cols", []):
        if column in row and not _is_blank(row[column]):
            value = _text(row[column])
            if value and value not in parts:
                parts.append(value)
    return "\n".join(parts).strip()


def _row_author(row: Dict[str, Any], spec: Dict[str, Any]) -> str:
    for column in spec.get("author_cols", []):
        if column in row and not _is_blank(row[column]):
            return _text(row[column])
    return ""


def _row_url(row: Dict[str, Any], spec: Dict[str, Any]) -> str:
    column = spec.get("url_col")
    if column and column in row and not _is_blank(row[column]):
        url = _text(row[column])
        if url.startswith(("http://", "https://")):
            return url
    return ""


def _row_interactions(row: Dict[str, Any], spec: Dict[str, Any]) -> Dict[str, int]:
    interactions: Dict[str, int] = {}
    for key, column in spec.get("interactions", {}).items():
        if column and column in row:
            value = _to_int(row.get(column))
            if value:
                interactions[key] = value
    return interactions


# ---------------------------------------------------------------------------
# 关键词召回 / 相关度 / 去重
# ---------------------------------------------------------------------------
def _keyword_selected(row: Dict[str, Any], requested_tokens: Sequence[str], *,
                      loose: bool = False) -> bool:
    """内容是否被选中关键词召回（source_keyword token 与请求 token 交集）。

    支持“报告关键词是采集关键词的子集”：请求 ``示例`` 可命中采集关键词
    ``示例科技``；同时保留精确匹配。实际文本相关性仍由 ``_keyword_relevant``/匹配器判断。

    ``loose=True`` 时放宽召回：请求词拆出的相邻双字片段命中 source_keyword 即算召回
    （用于 auto 放宽 / 显式 loose，覆盖「用户自己改写关键词」与采集词不完全一致的情况）。
    """
    if not requested_tokens:
        return True
    haystack = str(row.get("source_keyword") or "").strip()
    if not haystack:
        return True  # 无 source_keyword 时交由文本相关性判断
    if loose:
        return bool(_match_loose(requested_tokens, haystack))
    row_tokens = {token.lower() for token in keyword_tokens(haystack)}
    if not row_tokens:
        return True
    requests = [token.lower() for token in requested_tokens if str(token).strip()]
    for request in requests:
        for row_token in row_tokens:
            if request in row_token or row_token in request:
                return True
    return False


def _source_keyword_matched(row: Dict[str, Any], requested_tokens: Sequence[str]) -> bool:
    """本行是否由**采集关键词**召回（source_keyword 与请求 token 互为子串）。

    与 ``_keyword_selected`` 的区别：这里要求 source_keyword 非空且真的命中，
    用来判断「这条内容本来就是按用户要的词采回来的」，从而不必再做正文子串过滤。
    """
    if not requested_tokens:
        return False
    row_tokens = {token.lower() for token in keyword_tokens(row.get("source_keyword"))}
    if not row_tokens:
        return False
    requests = [token.lower() for token in requested_tokens if str(token).strip()]
    return any(request in row_token or row_token in request for request in requests for row_token in row_tokens)


def _text_hit(token: str, haystack: str) -> bool:
    """文本是否命中关键词，容忍中文词序颠倒（``德科外企`` ↔ ``外企德科``）。

    1. 先做常规子串匹配；
    2. 2 字词不做乱序匹配（噪声太大）；
    3. 3 字及以上：所有字符都出现 **且** 至少一个相邻双字片段出现 —— 既容忍语序/分隔差异，
       又避免「同字散落」造成的误召回（例如「德」「科」分散在两句话里）。
    """
    value = str(token or "").lower()
    if not value:
        return False
    haystay = str(haystack or "").lower()
    if value in haystay:
        return True
    if len(value) < 3 or not all(ch in haystay for ch in value):
        return False
    return any(value[index : index + 2] in haystay for index in range(len(value) - 1))


def _keyword_relevant(row: Dict[str, Any], spec: Dict[str, Any], requested_tokens: Sequence[str],
                      row_tokens: Sequence[str]) -> bool:
    """文本相关度：请求关键词 token（无请求时用本行 source_keyword token）命中 title/desc/正文/nickname。

    采用 ``_text_hit``，因此「关键词 德科外企」能命中正文写「外企德科」的内容。
    这是 **strict** 口径（等价于 ``_match_strict``），放宽口径见 ``_match_loose``。
    """
    haystack = _haystack(row, spec)
    if not haystack:
        return False
    tokens = requested_tokens or row_tokens
    return bool(_match_strict(tokens, haystack))


# ---------------------------------------------------------------------------
# 关键词匹配策略（strict / loose / auto）
# ---------------------------------------------------------------------------
#: 关键词语义：``auto``（默认，strict 0 条时自动放宽到片段匹配）/ ``strict`` / ``loose``
KEYWORD_MODES: Tuple[str, ...] = ("auto", "strict", "loose")
#: 长关键词（≥3 字）才拆相邻双字片段；2 字词仍按子串匹配（拆了就是单字，噪声太大）
LONG_KEYWORD_MIN = 3
#: 放宽结果里最多展示多少个命中片段
KEYWORD_FRAGMENT_LIMIT = 8

#: 匹配器：``(tokens, haystack) -> 命中的词/片段列表``（空列表 = 不相关）
KeywordMatcher = Callable[[Sequence[str], str], List[str]]


def normalize_keyword_mode(value: Any) -> str:
    """关键词匹配口径归一化：非法/空值一律回落到 ``auto``。"""
    text = str(value or "").strip().lower()
    return text if text in KEYWORD_MODES else "auto"


def keyword_fragments(tokens: Sequence[str]) -> List[str]:
    """把关键词拆成用于放宽匹配的片段：≥3 字拆相邻双字，≤2 字保留原词（去重保序）。

    例：``德科外企`` → ``["德科", "科外", "外企"]``；``示例`` → ``["示例"]``。
    不做过早的停用词过滤，保持结果可解释（用户能在提示里看到实际用到的片段）。
    """
    fragments: List[str] = []
    for token in tokens:
        value = str(token or "").strip()
        if not value:
            continue
        pieces = (
            [value[index : index + 2] for index in range(len(value) - 1)]
            if len(value) >= LONG_KEYWORD_MIN
            else [value]
        )
        for piece in pieces:
            if piece and piece not in fragments:
                fragments.append(piece)
    return fragments


def has_long_keyword(tokens: Sequence[str]) -> bool:
    """是否存在可以拆片段的「长关键词」（≥3 字）——只有这种情况下 auto 才会放宽。"""
    return any(len(str(token or "").strip()) >= LONG_KEYWORD_MIN for token in tokens)


def _match_strict(tokens: Sequence[str], haystack: str) -> List[str]:
    """strict 口径：整串命中（``_text_hit`` 含语序容忍）即算，返回命中的关键词。"""
    haystack_text = str(haystack or "")
    if not haystack_text:
        return []
    return [str(token) for token in tokens if _text_hit(str(token), haystack_text)]


def _match_loose(tokens: Sequence[str], haystack: str) -> List[str]:
    """loose 口径：任一相邻双字片段（≤2 字词用子串）命中即算，返回命中的片段。"""
    haystack_text = str(haystack or "").lower()
    if not haystack_text:
        return []
    return [frag for frag in keyword_fragments(tokens) if frag.lower() in haystack_text]


def _content_row_gate(
    row: Dict[str, Any],
    spec: Dict[str, Any],
    requested_tokens: Sequence[str],
    matcher: KeywordMatcher,
    *,
    loose: bool,
    window_start_dt: datetime,
    window_end_dt: datetime,
) -> Tuple[str, Optional[datetime], List[str]]:
    """内容行的内层判定：发布时间窗 → source_keyword 召回 → 文本相关（matcher 口径）。

    返回 ``(status, published_at, hits)``，status ∈
    ``ok / missing_time / outside_window / keyword_filtered / off_brand``；
    ``hits`` 是本次命中用的词/片段（strict=词，loose=片段），供 quality.keyword_match 汇总。
    ``loose=True`` 时召回与文本相关都用片段口径（用户自己改写关键词、与采集词不完全一致时也能命中）。
    """
    published_at = _row_time(row, spec["time_cols"])
    if published_at is None:
        return "missing_time", None, []
    if not (window_start_dt <= published_at <= window_end_dt):
        return "outside_window", None, []
    if not _keyword_selected(row, requested_tokens, loose=loose):
        return "keyword_filtered", None, []
    # 文本相关性只看标题/正文/昵称：不要把「source_keyword 命中」当相关，
    # 否则会引入采集时按关键词搜到、但正文完全无关的帖子（fixture 的 x4 就是这种）。
    haystack = _haystack(row, spec)
    tokens = requested_tokens or keyword_tokens(row.get("source_keyword"))
    hits = matcher(tokens, haystack) if haystack else []
    if not hits:
        return "off_brand", None, []
    return "ok", published_at, hits


def _comment_row_gate(
    row: Dict[str, Any],
    spec: Dict[str, Any],
    parent_ids: set,
    parent_times: Dict[str, datetime],
) -> Tuple[str, Optional[datetime]]:
    """评论行的内层判定：父内容在窗口内内容集合中；时间缺失回退父内容发布时间。

    返回 ``(status, published_at)``，status ∈ ``ok / time_fallback / missing_comment_time / unlinked``。
    """
    comment_id = _text(row.get(spec["id_col"]))
    parent_id = _text(row.get(spec["parent_col"]))
    if not comment_id or not parent_id or parent_id not in parent_ids:
        return "unlinked", None
    published_at = _row_time(row, spec["time_cols"])
    if published_at is None:
        fallback = parent_times.get(parent_id)
        if fallback is None:
            return "missing_comment_time", None
        return "time_fallback", fallback
    return "ok", published_at


def _dedupe_latest(rows: List[Dict[str, Any]], key_columns: Sequence[str]) -> Tuple[List[Dict[str, Any]], int]:
    """按 key 去重，保留 last_modify_ts（回退 add_ts）最新的一行。"""
    best: Dict[Tuple[str, ...], Dict[str, Any]] = {}
    removed = 0
    for row in rows:
        key = tuple(_text(row.get(column)) for column in key_columns)
        if any(not part for part in key):
            continue
        if key in best:
            current_ms = _to_epoch_ms(best[key].get("last_modify_ts")) or _to_epoch_ms(best[key].get("add_ts")) or 0
            new_ms = _to_epoch_ms(row.get("last_modify_ts")) or _to_epoch_ms(row.get("add_ts")) or 0
            if new_ms >= current_ms:
                best[key] = row
            removed += 1
        else:
            best[key] = row
    return list(best.values()), removed


# ---------------------------------------------------------------------------
# 读取窗口数据 → POC NormalizedDataset
# ---------------------------------------------------------------------------
def _collect_dataset(
    db_path: str,
    *,
    window_start: str,
    window_end: str,
    keywords: Sequence[str] = (),
    platforms: Sequence[str] = DEFAULT_PLATFORMS,
    matcher: KeywordMatcher = _match_strict,
    loose: bool = False,
) -> Tuple[Any, Dict[str, Any], List[str]]:
    """按给定**匹配口径**跑一遍「读窗口 + 关键词筛选 + 去重 + 评论关联」。

    返回 `(dataset, quality, hit_fragments)`；`hit_fragments` 是本遍里实际命中过的
    词/片段（loose 用，strict 为空），供 ``quality.keyword_match`` 汇总。
    时间窗与关键词判定抽在 :func:`_content_row_gate` / :func:`_comment_row_gate` 里，
    两种口径共用同一套流程，只有 matcher 不同。
    """
    poc = load_poc_modules()
    NormalizedDataset = poc["NormalizedDataset"]
    window_start_dt, window_end_dt = parse_window(window_start, window_end)

    requested_tokens = _unique(
        token for keyword in keywords for token in keyword_tokens(keyword)
    )
    platform_codes = [code for code in (_normalize_platform(p) for p in platforms or DEFAULT_PLATFORMS) if code]
    platform_codes = _unique(platform_codes)

    dataset = NormalizedDataset()
    contents: List[Dict[str, Any]] = []
    comments: List[Dict[str, Any]] = []
    warnings: List[str] = []
    table_row_counts: Dict[str, int] = {}
    missing_time = 0
    missing_comment_time = 0
    off_brand_filtered = 0
    outside_window = 0
    keyword_filtered = 0
    duplicate_contents = 0
    duplicate_comments = 0
    comments_unlinked = 0
    missing_url = 0
    content_id_set: Dict[str, set] = {}
    content_time_by_platform: Dict[str, Dict[str, datetime]] = {}
    hit_fragments: List[str] = []

    conn = open_media_db(db_path)
    try:
        # ---------------- 内容 ----------------
        for code in platform_codes:
            spec = CONTENT_SPECS[code]
            table = spec["table"]
            if not _table_exists(conn, table):
                warnings.append(f"内容表缺失：{table}（平台 {code} 跳过）")
                continue
            rows = _read_rows(conn, table)
            table_row_counts[table] = len(rows)
            deduped, removed = _dedupe_latest(rows, [spec["id_col"]])
            duplicate_contents += removed
            kept_ids: set = set()
            time_map: Dict[str, datetime] = {}
            for row in deduped:
                content_id = _text(row.get(spec["id_col"]))
                if not content_id:
                    continue
                status, published_at, hits = _content_row_gate(
                    row, spec, requested_tokens, matcher,
                    loose=loose, window_start_dt=window_start_dt, window_end_dt=window_end_dt,
                )
                if status == "missing_time":
                    missing_time += 1
                    continue
                if status == "outside_window":
                    outside_window += 1
                    continue
                if status == "keyword_filtered":
                    keyword_filtered += 1
                    continue
                if status == "off_brand":
                    off_brand_filtered += 1
                    continue
                for fragment in hits:
                    if fragment and fragment not in hit_fragments:
                        hit_fragments.append(fragment)
                title = _row_title(row, spec)
                text = _row_text(row, spec)
                url = _row_url(row, spec)
                if not url:
                    missing_url += 1
                item = {
                    "kind": "content",
                    "platform": PLATFORM_LABELS[code],
                    "content_id": content_id,
                    "raw_id": content_id,
                    "url": url,
                    "published_at": _fmt_dt(published_at),
                    "published_date": published_at.strftime("%Y-%m-%d"),
                    "title": title,
                    "text": text,
                    "summary": _truncate(text or title, 120),
                    "author": _row_author(row, spec),
                    "sentiment": "neutral",
                    "sentiment_raw": "",
                    "interactions": _row_interactions(row, spec),
                    "id_precision_fixed": False,
                    "sheet": table,
                    "row_index": 0,
                    "_platform_code": code,
                    "_source_keyword": _text(row.get("source_keyword")),
                }
                contents.append(item)
                kept_ids.add(content_id)
                time_map[content_id] = published_at
            content_id_set[code] = kept_ids
            content_time_by_platform[code] = time_map

        # ---------------- 评论（父内容在窗口内即可） ----------------
        for code in platform_codes:
            spec = COMMENT_SPECS[code]
            table = spec["table"]
            if not _table_exists(conn, table):
                warnings.append(f"评论表缺失：{table}（平台 {code} 跳过）")
                continue
            parent_ids = content_id_set.get(code, set())
            if not parent_ids:
                continue
            rows = _read_rows(conn, table)
            table_row_counts[table] = len(rows)
            deduped, removed = _dedupe_latest(rows, [spec["id_col"]])
            duplicate_comments += removed
            parent_times = content_time_by_platform.get(code, {})
            for row in deduped:
                comment_id = _text(row.get(spec["id_col"]))
                status, published_at = _comment_row_gate(row, spec, parent_ids, parent_times)
                if status == "unlinked":
                    comments_unlinked += 1
                    continue
                if status == "missing_comment_time":
                    missing_comment_time += 1
                    continue
                if status == "time_fallback":
                    # 评论时间异常：回退父内容发布时间（保证统计可用），并计数
                    missing_comment_time += 1
                parent_id = _text(row.get(spec["parent_col"]))
                text = _text(row.get(spec["text_col"]))
                like_col = spec.get("like_col")
                likes = _to_int(row.get(like_col)) if like_col else 0
                comments.append(
                    {
                        "kind": "comment",
                        "platform": PLATFORM_LABELS[code],
                        "comment_id": comment_id,
                        "parent_raw_id": parent_id,
                        "content_id": parent_id,
                        "published_at": _fmt_dt(published_at),
                        "published_date": published_at.strftime("%Y-%m-%d"),
                        "text": text,
                        "summary": _truncate(text, 80),
                        "likes": likes,
                        "sentiment": "neutral",
                        "sentiment_raw": "",
                        "id_precision_risk": False,
                        "sheet": table,
                        "row_index": 0,
                        "_platform_code": code,
                        "_source_keyword": "",
                    }
                )
    finally:
        conn.close()

    # 稳定排序（便于测试/复现）：按发布时间倒序、平台、ID
    contents.sort(key=lambda item: (item["published_at"], item["platform"], item["content_id"]), reverse=True)
    comments.sort(key=lambda item: (item["published_at"], item["platform"], item["comment_id"]), reverse=True)
    dataset.contents = contents
    dataset.comments = comments
    dataset.warnings = warnings
    dataset.source = {
        "excel_path": os.path.abspath(db_path),
        "excel_sha256": _file_sha256(db_path),
        "excel_size_bytes": os.path.getsize(db_path) if os.path.isfile(db_path) else 0,
        "sheets": sorted(table_row_counts),
        "read_at": datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "db_path": os.path.abspath(db_path),
        "window": {"start": window_start, "end": window_end, "timezone": TIMEZONE},
    }
    matched = len(contents)
    content_tables = {spec["table"] for spec in CONTENT_SPECS.values()}
    comment_tables = {spec["table"] for spec in COMMENT_SPECS.values()}
    dataset.data_quality = {
        "sheet_row_counts": table_row_counts,
        "content_rows": sum(count for table, count in table_row_counts.items() if table in content_tables),
        "comment_rows": sum(count for table, count in table_row_counts.items() if table in comment_tables),
        "content_items": len(contents),
        "comment_items": len(comments),
        "duplicate_contents_removed": duplicate_contents,
        "duplicate_comments_removed": duplicate_comments,
        "content_id_precision_fixed": 0,
        "comment_ids_numeric_risk": 0,
        "time_parse_failures": missing_time + missing_comment_time,
        "time_parse_failure_examples": [],
        "comments_unlinked": comments_unlinked,
        "missing_url": missing_url,
        "relevance": {
            "brand_matched_content": matched,
            "unmatched_content": 0,
            "brand_match_rate": 1.0 if matched else 0.0,
            "note": "报告窗口内仅保留关键词相关（source_keyword + 文本命中）内容",
        },
        "window_filter": {
            "mode": "publish_time",
            "start": window_start,
            "end": window_end,
            "timezone": TIMEZONE,
            "missing_time": missing_time,
            "invalid_or_missing_time": missing_time,
            "outside_window": outside_window,
            "keyword_filtered": keyword_filtered,
            "off_brand_filtered": off_brand_filtered,
            "missing_comment_time_fallback": missing_comment_time,
            "comments_unlinked": comments_unlinked,
        },
    }
    return dataset, dataset.data_quality, hit_fragments


def load_report_dataset(
    db_path: str,
    *,
    window_start: str,
    window_end: str,
    keywords: Sequence[str] = (),
    platforms: Sequence[str] = DEFAULT_PLATFORMS,
    keyword_mode: str = "auto",
) -> Tuple[Any, Dict[str, Any]]:
    """
    读取发布时间窗口内的数据并构造 POC `NormalizedDataset`。

    返回 `(dataset, quality)`；dataset 的 contents/comments 已经是“窗口 + 关键词相关 + 去重”后的数据，
    sentiment 暂时全部为 neutral（由后续情感分析写回）。

    ``keyword_mode``（关键词匹配口径）：
      * ``strict``：现行为，整串匹配 + 中文语序容忍（:func:`_text_hit`）；
      * ``loose``：长关键词（≥3 字）拆成相邻双字片段，任一片段命中 title/desc/正文/nickname 即算相关；
        ≤2 字关键词仍按子串匹配；不再先跑 strict；
      * ``auto``（默认）：先 strict；**若窗口内 strict 命中 0 条且存在 ≥3 字关键词**，自动用 loose 再跑一遍；
        两次都 0 时保持 strict 结果（``relaxed=False``），由上层 ``no_data_message`` 解释。

    无论哪种口径，``quality["keyword_match"]`` 都会记录实际口径与命中数：
    ``{mode_requested, mode_used, relaxed, fragments, strict_hits, loose_hits}``。
    注意：显式 ``loose`` 为了省一次全表扫描不测量 strict 命中数，``strict_hits`` 记 0。
    """
    mode_requested = normalize_keyword_mode(keyword_mode)
    requested_tokens = _unique(
        token for keyword in keywords for token in keyword_tokens(keyword)
    )

    if mode_requested == "loose":
        dataset, quality, fragments = _collect_dataset(
            db_path,
            window_start=window_start,
            window_end=window_end,
            keywords=keywords,
            platforms=platforms,
            matcher=_match_loose,
            loose=True,
        )
        mode_used = "loose"
        relaxed = True
        strict_hits = 0
        loose_hits = len(dataset.contents)
        if loose_hits == 0:
            # 放宽后仍然 0 条：口径回落到 strict（结果没有因放宽而变化）
            mode_used, relaxed, fragments = "strict", False, []
    else:
        dataset, quality, _ = _collect_dataset(
            db_path,
            window_start=window_start,
            window_end=window_end,
            keywords=keywords,
            platforms=platforms,
            matcher=_match_strict,
        )
        strict_hits = len(dataset.contents)
        loose_hits = strict_hits
        mode_used, relaxed, fragments = "strict", False, []
        if (
            mode_requested == "auto"
            and strict_hits == 0
            and has_long_keyword(requested_tokens)
        ):
            loose_dataset, loose_quality, loose_fragments = _collect_dataset(
                db_path,
                window_start=window_start,
                window_end=window_end,
                keywords=keywords,
                platforms=platforms,
                matcher=_match_loose,
                loose=True,
            )
            loose_hits = len(loose_dataset.contents)
            if loose_hits > 0:
                dataset, quality = loose_dataset, loose_quality
                fragments = loose_fragments[:KEYWORD_FRAGMENT_LIMIT]
                mode_used, relaxed = "loose", True

    quality["keyword_match"] = {
        "mode_requested": mode_requested,
        "mode_used": mode_used,
        "relaxed": relaxed,
        "fragments": list(fragments),
        "strict_hits": int(strict_hits),
        "loose_hits": int(loose_hits),
    }
    dataset.data_quality = quality
    return dataset, quality


__all__ = [
    "KEYWORD_FRAGMENT_LIMIT",
    "KEYWORD_MODES",
    "LONG_KEYWORD_MIN",
    "_comment_row_gate",
    "_content_row_gate",
    "_dedupe_latest",
    "_haystack",
    "_keyword_relevant",
    "_keyword_selected",
    "_match_loose",
    "_match_strict",
    "_row_author",
    "_row_interactions",
    "_row_text",
    "_row_time",
    "_row_title",
    "_row_url",
    "has_long_keyword",
    "keyword_fragments",
    "load_report_dataset",
    "normalize_keyword_mode",
]
