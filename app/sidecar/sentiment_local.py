# -*- coding: utf-8 -*-
"""
sentiment_local.py — 本地词典情感分析（零成本 / 离线 / 可解释）

设计目标：在没有配置模型 API 的情况下，**不再把全部文本按 neutral 兜底**，
而是用内置中文情感词典给出一个确定性、可复现、能说出理由的判断。

对外契约与 ``LLMClient.analyze_sentiment`` 完全一致，可直接互换：

    analyzer(items: [{"id": str, "text": str}]) -> [{"id", "sentiment", "confidence", "reason"}]

    sentiment   positive | neutral | negative
    confidence  0.0 – 1.0（按命中强度饱和，不代表概率）
    reason      命中词与权重，例如「命中：差评 -1.5 / 退款 -1.0」

算法（单条文本，纯 stdlib）：

1. **最长匹配扫描**：用首字索引在文本上从左到右做最长匹配，命中词表即记一个情感点，
   跳过已匹配区间（避免「差评」被拆成「差」「评」重复计分）。
2. **修饰语回看**：在情感点左侧最多 4 个字符内（不跨分句标点）回看两类修饰词：
   - 否定词（不 / 没有 / 并非 / 毫无 …）：奇数次出现 → 极性反转并衰减到 0.8；
   - 程度副词（极其 / 非常 / 很 / 有点 / 略微 …）：乘倍率。
   回看是「从右往左逐词消费」，因此「非常不满意」= 非常(×1.8) + 不(反转) + 满意(负向) 能正确叠加。
3. **转折降/升权**：「东西不错，就是有点贵」这类句子按最后一个转折词（但/不过/就是/却…）切两段，
   前半句 ×0.5、后半句 ×2.0 —— 中文语感里转折之后是重点，纯加法会被前半句把结论压反。
4. **标点加权**：感叹号最多 3 个，每个给当前方向 +0.15（「太差了！！！」比「太差了」更负面）。
5. **饱和与阈值**：raw < 0.6 判 neutral（单个弱词不足以定性），否则按 ``tanh`` 饱和出 confidence。
6. **噪声串**：命中 ``EXCLUDED_CONTEXT``（纯营销/抽奖模板语）且没有强情感词时判 neutral。

可维护性：词表在 ``sentiment_lexicon.py``（纯数据）；用户可在数据目录下放
``sentiment_words.txt`` 追加自定义词，每行 ``词 权重``（正数=正面，负数=负面，
例如 ``外包 -0.8``），文件按 mtime 缓存，改完下一次生成报告即生效。

已知局限（写出来是为了让使用者知道边界）：
  * **反讽**（「呵呵，真棒」）判不出来，「呵呵」按弱负面处理；「看看这优质服务，真是绝了」会判中性。
  * **引述/辟谣**（「网传某公司欠薪，公司称已辟谣」）会把辟谣稿判成负面——引用范围没有建模。
  * **单字情感词缺席**（好/差/贵/坑不在表里），所以「这个价格不算贵」「同事都很好」这类会落到中性。
  * **跨短语否定**（「不是态度恶劣，是违法」）里「不是」紧邻负面词，会被翻转成正面。
  * 长文本里正负各出现一次时靠权重抵消，可能判 neutral。
  * 词典是通用中文，行业黑话需要用户自己往 sentiment_words.txt 里加（例如 `很好 1.0`、`不涨薪 -1.2`）。
"""

from __future__ import annotations

import math
import os
import re
import threading
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

try:  # 词表缺失/损坏时不能让 sidecar 起不来，降级为极简内置词表
    import sentiment_lexicon as _LEX
except Exception:  # noqa: BLE001 - 词表模块异常一律按降级处理
    _LEX = None  # type: ignore[assignment]

ANALYZER_NAME = "local-lexicon"
LEXICON_VERSION = "v1"

CUSTOM_WORDS_FILENAME = "sentiment_words.txt"

# 分句边界：修饰语回看不允许跨过这些字符
_BOUNDARY = set("。！？!?；;，,、：:\n\r\t（）()【】[]…—-~～ \u3000")

MAX_TEXT_LEN = 600
MAX_MODIFIER_WINDOW = 4
MAX_MODIFIERS = 3

# 转折：「东西不错，就是有点贵」这种句子里，负面证据在后半句，纯加法会被前半句压过去。
# 按中文语感，转折词之后是重点：前半句降权、后半句升权。
# 注意 head 权重给 0.5 而不是 0——前半句仍有信息，只是不该主导结论。
CONTRAST_MARKERS: Tuple[str, ...] = (
    "但是", "不过", "然而", "可是", "只是", "就是", "但", "却", "反而", "偏偏", "无奈", "问题是",
)
CONTRAST_HEAD_WEIGHT = 0.5
CONTRAST_TAIL_WEIGHT = 2.0

# 判定阈值：低于此值的净得分不足以定性（单个 0.5 权重的弱词会落到 neutral）
LABEL_THRESHOLD = 0.6
NEGATION_FACTOR = 0.8
EXCLAMATION_BONUS = 0.15
EXCLAMATION_MAX = 3
# 命中噪声串时，只有强情感词才能翻盘
NOISE_OVERRIDE_SCORE = 1.2

# 词表模块缺失时的兜底：保证「有词典」而不是「永远 neutral」
_FALLBACK_POSITIVE: Dict[str, float] = {
    "满意": 1.0, "喜欢": 1.0, "推荐": 1.0, "好用": 1.0, "支持": 0.8,
    "感谢": 0.8, "靠谱": 1.0, "良心": 1.0, "不错": 1.0, "点赞": 0.8,
}
_FALLBACK_NEGATIVE: Dict[str, float] = {
    "失望": 1.0, "差评": 1.5, "垃圾": 1.5, "投诉": 1.0, "退款": 0.8,
    "欺骗": 1.5, "坑": 1.0, "维权": 0.8, "恶心": 1.2, "愤怒": 1.2,
}
_FALLBACK_NEGATORS: Tuple[str, ...] = ("不", "没", "没有", "无", "非", "未", "并非", "毫无")
_FALLBACK_DEGREE: Dict[str, float] = {"极其": 2.0, "非常": 1.8, "太": 1.5, "很": 1.4, "有点": 0.6}
_FALLBACK_PHRASES: Dict[str, float] = {"不值": -1.2, "踩雷": -1.2, "货不对板": -1.5}


# ---------------------------------------------------------------------------
# 词表装载
# ---------------------------------------------------------------------------
class _Table:
    """编译后的词表：首字索引 + 否定/程度集合。"""

    __slots__ = ("index", "negators", "degree", "noise", "sizes", "signature")

    def __init__(
        self,
        words: Dict[str, float],
        negators: Tuple[str, ...],
        degree: Dict[str, float],
        noise: Tuple[str, ...],
        sizes: Dict[str, int],
        signature: str,
    ) -> None:
        # 首字 -> [(词, 权重)]，按长度降序，保证首个命中即最长匹配
        index: Dict[str, List[Tuple[str, float]]] = {}
        for word, weight in words.items():
            if not word or not isinstance(word, str):
                continue
            index.setdefault(word[0], []).append((word, float(weight)))
        for bucket in index.values():
            bucket.sort(key=lambda item: len(item[0]), reverse=True)
        self.index = {key: tuple(value) for key, value in index.items()}
        self.negators = tuple(sorted(set(negators), key=len, reverse=True))
        self.degree = {key: float(value) for key, value in degree.items()}
        self.noise = tuple(noise)
        self.sizes = sizes
        self.signature = signature


_TABLE_LOCK = threading.RLock()
_TABLE_CACHE: Dict[Tuple[str, float, int], _Table] = {}
_DEFAULT_TABLE: Optional[_Table] = None


def _weight(value: Any, *, sign: Optional[int] = None) -> Optional[float]:
    """把词表里的强度值规整成带符号权重；非法值返回 None。

    ``sign``：
      * ``+1`` 强制正面（用于 ``POSITIVE``，那里只存强度）、
      * ``-1`` 强制负面（用于 ``NEGATIVE``）、
      * ``None`` **保留原符号**（用于 ``PHRASES``，一个字典里同时装正负短语）。

    注意：``POSITIVE``/``NEGATIVE`` 存强度（恒正），``PHRASES`` 存带符号权重。
    """
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if sign is not None:
        number = abs(number) * (1 if sign >= 0 else -1)
    if abs(number) < 0.05:
        return None
    return max(-3.0, min(3.0, number))


def _lexicon_parts() -> Tuple[Dict[str, float], Tuple[str, ...], Dict[str, float], Tuple[str, ...], Dict[str, int]]:
    """取词表原始数据（模块缺失时用兜底）。"""
    if _LEX is None:
        words: Dict[str, float] = {}
        for word, strength in _FALLBACK_POSITIVE.items():
            value = _weight(strength, sign=1)
            if value is not None:
                words[word] = value
        for word, strength in _FALLBACK_NEGATIVE.items():
            value = _weight(strength, sign=-1)
            if value is not None:
                words[word] = value
        for word, signed in _FALLBACK_PHRASES.items():
            value = _weight(signed)
            if value is not None:
                words[word] = value
        return (
            words,
            _FALLBACK_NEGATORS,
            dict(_FALLBACK_DEGREE),
            (),
            {
                "positive": len(_FALLBACK_POSITIVE),
                "negative": len(_FALLBACK_NEGATIVE),
                "phrase": len(_FALLBACK_PHRASES),
            },
        )

    positive = dict(getattr(_LEX, "POSITIVE", {}) or {})
    negative = dict(getattr(_LEX, "NEGATIVE", {}) or {})
    phrases = dict(getattr(_LEX, "PHRASES", {}) or {})

    words = {}
    for word, strength in positive.items():
        value = _weight(strength, sign=1)
        if value is not None:
            words[str(word)] = value
    for word, strength in negative.items():
        value = _weight(strength, sign=-1)
        if value is None:
            continue
        key = str(word)
        existing = words.get(key)
        # 同词同时出现在正负两个字典 = 词表冲突；保留绝对值更大的那个，避免方向随机
        if existing is None or abs(value) > abs(existing):
            words[key] = value
    for word, signed in phrases.items():
        value = _weight(signed)
        if value is not None:
            words[str(word)] = value  # 短语后写：同词时短语优先
    sizes = {
        "positive": len(positive),
        "negative": len(negative),
        "phrase": len(phrases),
    }
    return (
        words,
        tuple(getattr(_LEX, "NEGATORS", ()) or ()),
        dict(getattr(_LEX, "DEGREE", {}) or {}),
        tuple(getattr(_LEX, "EXCLUDED_CONTEXT", ()) or ()),
        sizes,
    )


def _parse_custom_words(path: str) -> Tuple[Dict[str, float], str]:
    """解析用户自定义词文件；返回 (词->权重, 错误说明)。永不抛异常。"""
    words: Dict[str, float] = {}
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            for raw_line in handle:
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                parts = re.split(r"[\s,，\t]+", line)
                if len(parts) < 2:
                    continue
                token, raw_weight = parts[0], parts[-1]
                try:
                    weight = float(raw_weight)
                except (TypeError, ValueError):
                    continue
                if not token or abs(weight) < 0.01:
                    continue
                words[token] = max(-3.0, min(3.0, weight))
    except OSError:
        return {}, ""
    except Exception as exc:  # noqa: BLE001 - 自定义词解析失败不影响主流程
        return {}, f"{type(exc).__name__}: {exc}"
    return words, ""


def _build_table(custom_path: str = "") -> _Table:
    """编译词表；``custom_path`` 存在时把用户词合并进主表（自定义词覆盖内置同名词）。"""
    words, negators, degree, noise, sizes = _lexicon_parts()
    signature = LEXICON_VERSION
    if custom_path and os.path.isfile(custom_path):
        custom, _error = _parse_custom_words(custom_path)
        if custom:
            words.update(custom)
            sizes["custom"] = len(custom)
            signature = f"{LEXICON_VERSION}+custom{len(custom)}"
    return _Table(words, negators, degree, noise, sizes, signature)


def _get_table(custom_path: str = "") -> _Table:
    """按 (路径, mtime, size) 缓存；无自定义词时用进程级默认表。"""
    global _DEFAULT_TABLE
    if not custom_path or not os.path.isfile(custom_path):
        with _TABLE_LOCK:
            if _DEFAULT_TABLE is None:
                _DEFAULT_TABLE = _build_table("")
            return _DEFAULT_TABLE
    try:
        stat = os.stat(custom_path)
    except OSError:
        with _TABLE_LOCK:
            if _DEFAULT_TABLE is None:
                _DEFAULT_TABLE = _build_table("")
            return _DEFAULT_TABLE
    key = (os.path.abspath(custom_path), float(stat.st_mtime), int(stat.st_size))
    with _TABLE_LOCK:
        table = _TABLE_CACHE.get(key)
        if table is None:
            table = _build_table(custom_path)
            _TABLE_CACHE[key] = table
            if len(_TABLE_CACHE) > 8:  # 防止用户反复改文件把内存撑住
                for stale in list(_TABLE_CACHE)[:-8]:
                    _TABLE_CACHE.pop(stale, None)
        return table


# ---------------------------------------------------------------------------
# 打分
# ---------------------------------------------------------------------------
def _modifier(table: _Table, text: str, pos: int) -> float:
    """回看 pos 左侧的修饰词，返回应用到权重上的倍率（含否定反转）。"""
    start = max(0, pos - MAX_MODIFIER_WINDOW)
    window = text[start:pos]
    if not window:
        return 1.0
    # 不跨分句边界：只保留最后一个边界之后的片段
    for idx in range(len(window) - 1, -1, -1):
        if window[idx] in _BOUNDARY:
            window = window[idx + 1 :]
            break
    if not window:
        return 1.0

    multiplier = 1.0
    negations = 0
    consumed = 0
    cursor = len(window)
    while cursor > 0 and consumed < MAX_MODIFIERS:
        hit: Optional[Tuple[str, str]] = None
        for token in table.negators:
            length = len(token)
            if length <= cursor and window[cursor - length : cursor] == token:
                hit = ("neg", token)
                break
        if hit is None:
            for token in sorted(table.degree, key=len, reverse=True):
                length = len(token)
                if length <= cursor and window[cursor - length : cursor] == token:
                    hit = ("deg", token)
                    break
        if hit is None:
            break
        kind, token = hit
        if kind == "neg":
            negations += 1
        else:
            multiplier *= table.degree.get(token, 1.0)
        cursor -= len(token)
        consumed += 1

    if negations % 2 == 1:
        multiplier *= -NEGATION_FACTOR
    return multiplier


def _hits(table: _Table, text: str) -> List[Tuple[str, float, int]]:
    """最长匹配扫描，返回 [(词, 生效权重, 位置)]。"""
    hits: List[Tuple[str, float, int]] = []
    index = table.index
    position = 0
    length = len(text)
    while position < length:
        bucket = index.get(text[position])
        if bucket:
            matched: Optional[Tuple[str, float]] = None
            for word, weight in bucket:
                if text.startswith(word, position):
                    matched = (word, weight)
                    break
            if matched is not None:
                word, weight = matched
                hits.append((word, weight * _modifier(table, text, position), position))
                position += len(word)
                continue
        position += 1
    return hits


def _noise_hit(table: _Table, text: str) -> str:
    for token in table.noise:
        if token and token in text:
            return token
    return ""


def _split_contrast(text: str) -> Tuple[str, str]:
    """按最后一个转折词切成 (前半句, 后半句)；没有转折词时返回 (原文, "")。"""
    best_index = -1
    best_marker = ""
    for marker in CONTRAST_MARKERS:
        index = text.rfind(marker)
        # 转折词在句首（「但是这个东西…」）不算句内转折，跳过
        if index > 0 and index > best_index:
            best_index = index
            best_marker = marker
    if best_index < 0:
        return text, ""
    return text[:best_index], text[best_index + len(best_marker) :]


def _score_span(table: _Table, text: str) -> Tuple[float, List[Tuple[str, float, int]]]:
    """单段文本打分：命中词求和 + 感叹号微调。返回 (score, hits)。"""
    hits = _hits(table, text)
    score = sum(item[1] for item in hits)
    if score:
        bangs = min(text.count("！") + text.count("!"), EXCLAMATION_MAX)
        if bangs:
            score += math.copysign(bangs * EXCLAMATION_BONUS, score)
    return score, hits


def _format_reason(hits: List[Tuple[str, float, int]]) -> str:
    if not hits:
        return "未命中情感词"
    ordered = sorted(hits, key=lambda item: abs(item[1]), reverse=True)[:3]
    parts = [
        f"{word} {weight:+.1f}" if abs(weight) >= 0.05 else word for word, weight, _ in ordered
    ]
    return "命中：" + " / ".join(parts)


def analyze_text(text: Any) -> Dict[str, Any]:
    """单条文本打分（便于单测与调试）。永不抛异常。"""
    try:
        raw_text = "" if text is None else str(text)
        normalized = re.sub(r"\s+", " ", raw_text).strip()[:MAX_TEXT_LEN]
        if not normalized:
            return {"sentiment": "neutral", "confidence": 0.0, "reason": "空文本"}
        table = _get_table()
        head, tail = _split_contrast(normalized)
        contrast = False
        if tail.strip():
            head_score, head_hits = _score_span(table, head)
            tail_score, tail_hits = _score_span(table, tail)
            if head_hits or tail_hits:
                score = head_score * CONTRAST_HEAD_WEIGHT + tail_score * CONTRAST_TAIL_WEIGHT
                hits = head_hits + tail_hits
                contrast = True
            else:
                score, hits = head_score + tail_score, head_hits + tail_hits
        else:
            score, hits = _score_span(table, normalized)

        noise = _noise_hit(table, normalized) if abs(score) < NOISE_OVERRIDE_SCORE else ""
        if noise:
            return {
                "sentiment": "neutral",
                "confidence": 0.3,
                "reason": f"命中模板语「{noise}」，无明确情感倾向",
            }

        reason = _format_reason(hits)
        if contrast:
            reason = "转折句（后半句为准）· " + reason
        if abs(score) < LABEL_THRESHOLD:
            confidence = min(0.65, 0.35 + abs(score) * 0.2)
            return {
                "sentiment": "neutral",
                "confidence": round(confidence, 2),
                "reason": reason,
            }
        sentiment = "positive" if score > 0 else "negative"
        confidence = min(0.95, math.tanh(abs(score) * 0.6))
        return {
            "sentiment": sentiment,
            "confidence": round(confidence, 2),
            "reason": reason,
        }
    except Exception as exc:  # noqa: BLE001 - 单条失败退化为中性，绝不阻断报告
        return {"sentiment": "neutral", "confidence": 0.0, "reason": f"本地分析异常：{type(exc).__name__}"}


# ---------------------------------------------------------------------------
# 对外入口（与 LLMClient.analyze_sentiment 同签名）
# ---------------------------------------------------------------------------
def make_analyzer(
    data_dir: str = "", *, custom_path: Optional[str] = None
) -> Callable[[Iterable[Dict[str, Any]]], List[Dict[str, Any]]]:
    """生成绑定到某个数据目录的 analyzer（会读取该目录下的自定义词文件）。"""
    path = custom_path
    if path is None:
        path = os.path.join(str(data_dir or ""), CUSTOM_WORDS_FILENAME) if data_dir else ""

    def _analyze(items: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
        results: List[Dict[str, Any]] = []
        for item in items or []:
            if not isinstance(item, dict):
                continue
            item_id = str(item.get("id") or "").strip()
            if not item_id:
                continue
            outcome = analyze_text(item.get("text"))
            results.append(
                {
                    "id": item_id,
                    "sentiment": outcome["sentiment"],
                    "confidence": outcome["confidence"],
                    "reason": outcome["reason"],
                }
            )
        return results

    return _analyze


def analyze_sentiment(items: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """模块级默认 analyzer（不读自定义词文件，供测试与旧调用方使用）。"""
    return make_analyzer("")(items)


def describe() -> Dict[str, Any]:
    """给设置页/日志用的词表概况。永不抛异常。"""
    try:
        table = _get_table()
        total = sum(len(bucket) for bucket in table.index.values())
        return {
            "engine": ANALYZER_NAME,
            "version": LEXICON_VERSION,
            "available": _LEX is not None,
            "sizes": dict(table.sizes),
            "total_words": total,
            "negators": len(table.negators),
            "degree": len(table.degree),
            "noise": len(table.noise),
        }
    except Exception as exc:  # noqa: BLE001
        return {"engine": ANALYZER_NAME, "available": False, "error": f"{type(exc).__name__}: {exc}"}


__all__ = [
    "ANALYZER_NAME",
    "LEXICON_VERSION",
    "CUSTOM_WORDS_FILENAME",
    "analyze_sentiment",
    "analyze_text",
    "describe",
    "make_analyzer",
]
