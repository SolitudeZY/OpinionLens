# -*- coding: utf-8 -*-
"""报告中心编排：本地报告任务 + 用户模型 API 直连（开源版舆见 OpinionLens）。

流程（后台线程，不阻塞 UI）::

    POST /api/reports
      → 建本地报告任务（status=queued，落 <data-dir>/reports/<id>/meta.json）
      → worker: queued → building → narrative/local-template → completed/degraded

    已配置模型 API（设置 → 模型 API）：
      1) report_data.build_report_package(...)   本地数据包 + 情感打标（模型结构化输出）
      2) LocalLLMClient.generate_narrative(...)  chat() 直连用户模型，产出 narrative JSON
      3) local_report.render_local_report(...)   本地 report_pipeline 渲染 HTML（数字由代码算）
      4) 本地版本管理 + narrative_v{n}.json

    未配置 / 调用失败 / 输出不合格：
      → local_report 本地模板渲染（status=degraded，source=local-template），不阻塞报告中心。

依赖（可选，未就绪时 API 返回 503 REPORT_DATA_UNAVAILABLE，不阻塞 sidecar 启动）：
``app/sidecar/report_data.py`` 的 ``build_report_package``。

事件：报告终态通过进程内事件总线发布（``report.finished`` / ``report.degraded`` /
``report.failed`` / 取消 / 重启中断），通知服务订阅后推送（见 IMPLEMENTATION_CONTRACT §2.1）。
"""
from __future__ import annotations

import hashlib
import importlib
import inspect
import json
import logging
import os
import queue
import re
import secrets
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlsplit

from typing_utils import as_dict

from engine_runner import PLATFORM_LABELS, ServiceError, SidecarConfig
from events import bus
from llm_client import (
    CODE_NOT_CONFIGURED,
    LLMError,
    LocalLLMClient,
    SCHEMA_VERSION,
    mask_base_url,
    normalize_report_title,
)
from local_report import LOCAL_NARRATIVE_GENERATED_BY, render_local_report
import sentiment_local
log = logging.getLogger("sidecar.reports")

# 情感分析引擎：auto（有模型用模型，没有就本地词典）/ local（永远本地词典，零成本）/ llm（强制模型）
SENTIMENT_ENGINE_SETTING = "report.sentiment_engine"
SENTIMENT_ENGINE_DEFAULT = "auto"
SENTIMENT_ENGINES: Tuple[str, ...] = ("auto", "local", "llm")
SENTIMENT_ENGINE_LABELS: Dict[str, str] = {
    "auto": "自动（有模型用模型，没有就用本地词典）",
    "local": "本地词典（免费 · 离线 · 可解释）",
    "llm": "模型分析（更准，消耗 token）",
}

# 报告分享（只读链接）与 Word 导出的设置键
SHARE_BASE_URL_SETTING = "report.share_base_url"
SHARE_TTL_SETTING = "report.share_ttl_days"
DOCX_STYLE_SETTING = "report.docx_style"
SHARE_TTL_DEFAULT_DAYS = 7
SHARE_TTL_RANGE = (1, 90)
_SHARE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def DocxStyle_defaults() -> Dict[str, Any]:
    """Word 排版的默认值（设置页「恢复默认」用同一份）。"""
    from docx_writer import DocxStyle

    return DocxStyle().to_dict()


ALL_PLATFORMS: List[str] = ["xhs", "dy", "ks", "bili", "wb", "tieba", "zhihu"]
CONTENT_TABLES: List[str] = [
    "xhs_note",
    "douyin_aweme",
    "kuaishou_video",
    "bilibili_video",
    "weibo_note",
    "tieba_note",
    "zhihu_content",
]
DEFAULT_WINDOW_DAYS = 7
# 时间窗口**不设上限**（2026-12-01）：只校验 start<=end 与日期合法。
# 理由：①数据层本来就按窗口过滤，读表成本与窗口长度无关（`report_dataset` 一次 SELECT 全表）；
#      ②趋势图另有限制（`report_package` 里按天聚合最多 90 天，超出部分折叠成 note），
#      不会因为窗口变长而画出十年折线；③历史库跨度不可预知，任何硬上限（曾经是 366 天）
#      都会误伤「看全量/两三年对比」的需求，而且报错文案还得向用户解释一个拍脑袋的数字。
# 想收紧时请先加调用方限制（例如前端提示），不要在这层静默截断用户选择的窗口。
MAX_VERSIONS = 10
REPORT_ID_PREFIX = "rp_"
LOCAL_FALLBACK_SOURCE = "local-template"
LOCAL_AI_SOURCE = "local-ai"
_KEYWORD_SPLIT_RE = re.compile(r"[,，、;；\s|]+")


def _default_title(task: Dict[str, Any]) -> str:
    """历史报告标题兜底：从关键词推导，避免 UI 显示 “—”。

    标题优先级（全链路，见 `_resolve_report_title` / `_apply_ai_title`）：
      用户显式指定标题（task.title_requested）
        > AI 生成的标题（narrative.title，校验通过时）
          > 关键词拼接：「<关键词>舆情监测报告」
            > 「舆情监测报告」
    本函数只负责第三/第四层；已入库的报告标题原样保留，不改写。
    """
    keywords = [str(item).strip() for item in (task.get("keywords") or []) if str(item).strip()]
    if keywords:
        return f"{keywords[0]}舆情监测报告"
    return "舆情监测报告"


def _resolve_report_title(task: Dict[str, Any], package_title: str = "") -> str:
    """按优先级裁决「数据包阶段」的标题：用户显式标题 > 关键词拼接 > 通用兜底。

    AI 标题要等 narrative 回来才知道，由 `_apply_ai_title` 在渲染前覆盖。
    """
    requested = str(task.get("title_requested") or "").strip()
    if requested:
        return requested
    return str(package_title or "").strip() or _default_title(task)


def _apply_report_title(package: Dict[str, Any], title: str) -> None:
    """把最终标题同步进数据包的 report / stats.report（HTML 封面、页眉、<title> 都读这里）。"""
    text = str(title or "").strip()
    if not text:
        return
    report = package.get("report")
    if isinstance(report, dict):
        report["title"] = text
    stats = package.get("stats")
    if isinstance(stats, dict):
        stats_report = stats.get("report")
        if isinstance(stats_report, dict):
            stats_report["title"] = text


def _error_text(error: Any) -> str:
    if isinstance(error, dict):
        code = str(error.get("code") or "").strip()
        message = str(error.get("message") or "").strip()
        return f"{code}: {message}" if code and message else (message or code)
    return str(error or "").strip()

#: 报告任务状态
STATUS_QUEUED = "queued"
STATUS_RUNNING = "running"
STATUS_COMPLETED = "completed"
STATUS_DEGRADED = "degraded"
STATUS_FAILED = "failed"
STATUS_CANCELLED = "cancelled"
TERMINAL_STATUSES = (STATUS_COMPLETED, STATUS_DEGRADED, STATUS_FAILED, STATUS_CANCELLED)


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _clamp_float(value: Any, default: float, low: float, high: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    if parsed != parsed or parsed <= 0:  # NaN / 负数
        return default
    return max(low, min(parsed, high))


def _load_report_data_module(module_name: Optional[str] = None) -> Tuple[Optional[Callable], str]:
    """加载 ``build_report_package``（默认 report_data；selftest 可注入替身模块）。"""
    name = (
        module_name
        or os.environ.get("SIDECAR_REPORT_DATA_MODULE")
        or "report_data"
    ).strip()
    if not name:
        name = "report_data"
    from runner.service import _ensure_module_search_path  # 延迟导入：替身只在测试时注入

    _ensure_module_search_path(name)
    try:
        module = importlib.import_module(name)
    except Exception as exc:  # noqa: BLE001
        return None, f"无法导入 {name}：{type(exc).__name__}: {exc}"
    build_fn = getattr(module, "build_report_package", None)
    if not callable(build_fn):
        return None, f"{name}.build_report_package 不存在或不可调用"
    return build_fn, ""


def _parse_date_value(value: Any, default: date) -> date:
    if value is None or (isinstance(value, str) and not value.strip()):
        return default
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1e12:  # 毫秒
            ts /= 1000.0
        try:
            return datetime.fromtimestamp(ts).date()
        except (OverflowError, OSError, ValueError) as exc:
            raise ServiceError("INVALID_PARAMS", f"时间戳无法解析：{value!r}", 400) from exc
    if isinstance(value, bool):  # bool 是 int 子类，显式拒绝
        raise ServiceError("INVALID_PARAMS", f"日期格式不合法：{value!r}", 400)
    text = str(value).strip()
    if not text:
        return default
    if text.isdigit():
        return _parse_date_value(int(text), default)
    if len(text) == 8 and text.isdigit():
        try:
            return date(int(text[:4]), int(text[4:6]), int(text[6:8]))
        except ValueError as exc:
            raise ServiceError("INVALID_PARAMS", f"日期格式不合法：{value!r}", 400) from exc
    candidates = (text, text.replace("/", "-"))
    for candidate in candidates:
        try:
            return datetime.fromisoformat(candidate).date()
        except ValueError:
            continue
        try:
            return date.fromisoformat(candidate)
        except ValueError:
            continue
    raise ServiceError("INVALID_PARAMS", f"日期格式不合法（支持 YYYY-MM-DD / ISO8601 / 时间戳）：{value!r}", 400)


# ---------------------------------------------------------------------------
# 事件发布（契约 §2.1：报告终态 → 通知服务）
# ---------------------------------------------------------------------------
def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _clip(text: Any, limit: int) -> str:
    value = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(value) <= limit:
        return value
    return value[: limit - 1].rstrip() + "…"


def _build_report_digest(
    package: Dict[str, Any],
    title: str,
    *,
    sentiment_engine: str = "",
    window_start: str = "",
    window_end: str = "",
) -> Dict[str, Any]:
    """从数据包里抽一份「能塞进一条推送」的报告摘要。

    通知的价值在于**报告说了什么**，不是「生成完成」这件事。所以这里只挑决策相关字段：
    窗口、声量、负面占比、风险等级、最热的那条负面内容。全部字段对缺失容错——
    数据包换版本时宁可少一条信息，也不能让通知渲染失败。
    """
    stats = as_dict(package.get("stats"))
    totals = as_dict(stats.get("totals"))
    risk = as_dict(stats.get("risk"))
    sentiment = as_dict(stats.get("sentiment"))
    overall = as_dict(sentiment.get("overall"))
    data_quality = as_dict(stats.get("data_quality"))
    sentiment_info = as_dict(data_quality.get("sentiment"))

    total_items = _to_int(totals.get("items")) or _to_int(as_dict(package.get("counts")).get("total"))
    analyzed_items = _to_int(sentiment_info.get("analyzed_items"))
    fallback_items = _to_int(sentiment_info.get("fallback_neutral_items"))
    # 一条都没打上标 = 情感分析等于没做，报告里的占比不能当结论用
    sentiment_usable = bool(sentiment_info.get("analyzer_configured")) and (analyzed_items > fallback_items)

    top_negative: Dict[str, Any] = {}
    events = stats.get("negative_events")
    if isinstance(events, list) and events:
        first = as_dict(events[0])
        if first:
            text = first.get("title") or first.get("content") or first.get("desc") or ""
            top_negative = {
                "title": _clip(text, 42),
                "platform": str(first.get("platform") or ""),
                "engagement": _to_int(first.get("engagement")),
            }

    return {
        "title": _clip(title, 48),
        "window_start": str(window_start or ""),
        "window_end": str(window_end or ""),
        "total_items": total_items,
        "contents": _to_int(totals.get("content")),
        "comments": _to_int(totals.get("comments")),
        "platforms": _to_int(totals.get("platforms")),
        "negative_ratio": round(_to_float(as_dict(overall.get("negative")).get("ratio")), 4),
        "positive_ratio": round(_to_float(as_dict(overall.get("positive")).get("ratio")), 4),
        "risk_level": str(risk.get("level") or ""),
        "risk_code": str(risk.get("level_code") or ""),
        "negative_events": _to_int(risk.get("negative_events")),
        "negative_comments": _to_int(risk.get("negative_comments")),
        "sentiment_usable": sentiment_usable,
        "sentiment_engine": str(sentiment_engine or ""),
        "top_negative": top_negative,
    }


def _report_event_data(task: Dict[str, Any], *, message: str = "", error: str = "") -> Dict[str, Any]:
    counts = as_dict(task.get("counts"))
    try:
        total_items = int(counts.get("total") or 0)
    except (TypeError, ValueError):
        total_items = 0
    return {
        "run_id": "",
        "name": "",
        "keywords_count": len(task.get("keywords") or []),
        "platforms_total": len(task.get("platforms") or []),
        "platforms_ok": 0,
        "platforms_failed": 0,
        "platforms_skipped": 0,
        "saved_items": total_items,
        "duration_s": 0,
        "error": str(error or ""),
        "platform": "",
        "account_id": "",
        "account_alias": "",
        "report_id": str(task.get("report_id") or ""),
        "version": int(task.get("current_version") or task.get("version") or 0),
        "title": str(task.get("title") or ""),
        "message": str(message or ""),
        "digest": as_dict(task.get("digest")),
    }


def _publish_report_event(
    event_type: str,
    severity: str,
    dedupe_key: str,
    task: Dict[str, Any],
    *,
    message: str = "",
    error: str = "",
    version: Optional[int] = None,
) -> None:
    """发布报告事件；事件总线异常绝不能影响报告主流程。"""
    try:
        data = _report_event_data(task, message=message, error=error)
        if version is not None:
            data["version"] = int(version)
        bus.publish(
            {
                "type": str(event_type),
                "severity": str(severity),
                "dedupe_key": str(dedupe_key),
                "ts": int(time.time()),
                "data": data,
            }
        )
    except Exception:  # noqa: BLE001 - 通知通道失败不影响报告
        log.warning("报告事件发布失败：type=%s report=%s", event_type, task.get("report_id"))



# ---------------------------------------------------------------------------
# 报告任务
# ---------------------------------------------------------------------------
@dataclass
class _ReportJob:
    kind: str  # "create" | "revise"
    report_id: str
    instruction: str = ""
    base_version: int = 0


class ReportManager:
    """报告中心编排：任务队列 + 后台 worker + meta.json 持久化。"""

    def __init__(
        self,
        cfg: SidecarConfig,
        report_data_loader: Optional[Callable[[], Tuple[Optional[Callable], str]]] = None,
        llm: Any = None,
        state: Any = None,
    ) -> None:
        self.cfg = cfg
        self.llm = llm  # 模型 API 服务（LLMService；未配置时报告走本地模板降级）
        self.state = state  # StateStore（读写 app.db 设置项；None 时用进程内默认值）
        self.reports_dir = Path(cfg.data_dir) / "reports"
        self.reports_dir.mkdir(parents=True, exist_ok=True)
        # 报告中心的模型客户端：与旧远端客户端同 duck 接口，内部直连用户配置的 provider
        self.ai = LocalLLMClient(cfg, llm=llm)
        self._loader = report_data_loader or _load_report_data_module
        self._build_fn, self._build_error = self._loader()
        self._accepts_keyword_mode: Optional[bool] = None
        self._accepts_param_cache: Dict[str, bool] = {}
        self._lock = threading.RLock()
        self._tasks: Dict[str, Dict[str, Any]] = {}
        self._queue: "queue.Queue[_ReportJob]" = queue.Queue()
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.poll_timeout = _clamp_float(
            os.environ.get("SIDECAR_REPORT_TIMEOUT"), 600.0, 5.0, 3600.0
        )
        self.poll_interval = _clamp_float(
            os.environ.get("SIDECAR_REPORT_POLL_INTERVAL"), 1.5, 0.1, 10.0
        )
        self._load_existing()
        self._start_worker()

    # -- 生命周期 ---------------------------------------------------------
    def _start_worker(self) -> None:
        self._thread = threading.Thread(
            target=self._worker_loop, name="report-worker", daemon=True
        )
        self._thread.start()

    @property
    def configured(self) -> bool:
        """是否已配置默认模型 API（main.py 启动日志用）。"""
        try:
            return bool(self.llm and self.llm.get_default())
        except Exception:  # noqa: BLE001 - 配置读取失败按未配置处理
            return False

    # -- 情感分析引擎 -----------------------------------------------------
    def sentiment_engine(self) -> str:
        """读取情感分析引擎设置：auto / local / llm。读不到一律 auto。"""
        default = SENTIMENT_ENGINE_DEFAULT
        if self.state is None:
            return default
        try:
            raw = self.state.get_setting(SENTIMENT_ENGINE_SETTING, default)
        except Exception:  # noqa: BLE001 - 设置表读失败不影响出报告
            return default
        value = str(raw or "").strip().lower()
        return value if value in SENTIMENT_ENGINES else default

    def set_sentiment_engine(self, value: Any) -> Dict[str, Any]:
        """保存情感分析引擎设置；非法值抛 400。返回最新的情感配置块。"""
        engine = str(value or "").strip().lower()
        if engine not in SENTIMENT_ENGINES:
            raise ServiceError(
                "INVALID_PARAMS",
                f"sentiment_engine 必须是 {'/'.join(SENTIMENT_ENGINES)} 之一",
                400,
            )
        if self.state is not None:
            try:
                self.state.set_setting(SENTIMENT_ENGINE_SETTING, engine)
            except Exception as exc:  # noqa: BLE001
                raise ServiceError(
                    "SETTINGS_WRITE_FAILED", f"情感引擎设置保存失败：{type(exc).__name__}", 500
                ) from exc
        log.info("[reports] 情感分析引擎已设为 %s", engine)
        return self.sentiment_info()

    # -- 报告分享（只读链接） ---------------------------------------------
    def _get_setting(self, key: str, default: Any) -> Any:
        if self.state is None:
            return default
        try:
            value = self.state.get_setting(key, default)
        except Exception:  # noqa: BLE001 - 设置读失败一律按默认值
            return default
        return default if value is None or value == "" else value

    def _put_setting(self, key: str, value: Any) -> None:
        if self.state is None:
            return
        try:
            self.state.set_setting(key, value)
        except Exception as exc:  # noqa: BLE001
            raise ServiceError(
                "SETTINGS_WRITE_FAILED", f"设置保存失败：{type(exc).__name__}", 500
            ) from exc

    def share_ttl_days(self) -> int:
        raw = self._get_setting(SHARE_TTL_SETTING, SHARE_TTL_DEFAULT_DAYS)
        try:
            days = int(float(raw))
        except (TypeError, ValueError):
            days = SHARE_TTL_DEFAULT_DAYS
        low, high = SHARE_TTL_RANGE
        return max(low, min(high, days))

    def share_info(self, base_url: str = "") -> Dict[str, Any]:
        """分享配置快照：对外地址（可空）、有效期、当前可用基址。

        没配对外地址时，链接只能在本机打开——这是实话，UI 要照实提示，
        而不是生成一个发出去就打不开的链接。
        """
        configured = str(self._get_setting(SHARE_BASE_URL_SETTING, "") or "").strip()
        effective = configured or str(base_url or "").strip()
        return {
            "base_url": configured,
            "effective_base_url": effective.rstrip("/"),
            "custom_base_url": bool(configured),
            "ttl_days": self.share_ttl_days(),
            "local_only": not bool(configured),
        }

    def set_share_settings(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        payload = payload if isinstance(payload, dict) else {}
        if "base_url" in payload:
            raw = str(payload.get("base_url") or "").strip()
            if raw:
                parsed = urlsplit(raw)
                if parsed.scheme not in ("http", "https") or not parsed.netloc:
                    raise ServiceError(
                        "INVALID_PARAMS", "对外地址必须是 http(s):// 开头的完整地址", 400
                    )
                raw = raw.rstrip("/")
            self._put_setting(SHARE_BASE_URL_SETTING, raw)
        if "ttl_days" in payload:
            try:
                days = int(float(payload.get("ttl_days")))
            except (TypeError, ValueError):
                raise ServiceError("INVALID_PARAMS", "ttl_days 必须是整数", 400) from None
            low, high = SHARE_TTL_RANGE
            if days < low or days > high:
                raise ServiceError(
                    "INVALID_PARAMS", f"有效期需在 {low}–{high} 天之间", 400
                )
            self._put_setting(SHARE_TTL_SETTING, days)
        return self.share_info()

    def create_share(
        self,
        report_id: str,
        *,
        version: int = 0,
        base_url: str = "",
        ttl_days: Optional[int] = None,
        label: str = "",
    ) -> Dict[str, Any]:
        """为某个报告版本生成只读分享链接（token 落在 app.db，可撤销、可过期）。"""
        task = self._require_task(report_id)
        versions = list(task.get("versions") or [])
        if not versions:
            raise ServiceError("REPORT_HTML_NOT_READY", "报告还没有可分享的 HTML", 409)
        available = [int(item.get("version") or 0) for item in versions]
        target = int(version or 0) or int(task.get("current_version") or available[-1])
        if target not in available:
            raise ServiceError("REPORT_VERSION_NOT_FOUND", f"报告版本 v{target} 不存在", 404)

        days = self.share_ttl_days() if ttl_days is None else max(
            SHARE_TTL_RANGE[0], min(SHARE_TTL_RANGE[1], int(ttl_days))
        )
        token = secrets.token_urlsafe(18)
        now = int(time.time())
        expires_at = now + days * 86400
        if self.state is not None:
            try:
                self.state.execute(
                    "INSERT INTO report_shares(token, report_id, version, label, created_at, expires_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (token, str(report_id), target, str(label or "")[:60], now, expires_at),
                )
            except Exception as exc:  # noqa: BLE001
                raise ServiceError(
                    "SHARE_CREATE_FAILED", f"分享链接保存失败：{type(exc).__name__}", 500
                ) from exc
        info = self.share_info(base_url)
        return {
            "token": token,
            "report_id": str(report_id),
            "version": target,
            "url": f"{info['effective_base_url']}/s/{token}",
            "expires_at": expires_at,
            "expires_in_days": days,
            "local_only": info["local_only"],
            "created_at": now,
        }

    def list_shares(self, report_id: str) -> Dict[str, Any]:
        if self.state is None:
            return {"report_id": str(report_id), "shares": []}
        rows = self.state.query(
            "SELECT token, report_id, version, label, created_at, expires_at "
            "FROM report_shares WHERE report_id = ? ORDER BY created_at DESC",
            (str(report_id),),
        )
        now = int(time.time())
        return {
            "report_id": str(report_id),
            "shares": [
                {
                    "token": row["token"],
                    "version": int(row["version"] or 0),
                    "label": row["label"] or "",
                    "created_at": int(row["created_at"] or 0),
                    "expires_at": int(row["expires_at"] or 0),
                    "expired": int(row["expires_at"] or 0) <= now,
                }
                for row in rows
            ],
        }

    def revoke_share(self, token: str) -> Dict[str, Any]:
        if self.state is None:
            return {"revoked": 0}
        removed = self.state.execute(
            "DELETE FROM report_shares WHERE token = ?", (str(token or "").strip(),)
        )
        return {"revoked": int(removed or 0)}

    def resolve_share(self, token: str) -> Dict[str, Any]:
        """公开访问用：token → 报告 HTML。过期/不存在统一 404（不区分，避免探测）。"""
        token = str(token or "").strip()
        if not token or not _SHARE_TOKEN_RE.match(token):
            raise ServiceError("SHARE_NOT_FOUND", "链接不存在或已失效", 404)
        if self.state is None:
            raise ServiceError("SHARE_NOT_FOUND", "链接不存在或已失效", 404)
        rows = self.state.query(
            "SELECT report_id, version, expires_at FROM report_shares WHERE token = ?", (token,)
        )
        if not rows:
            raise ServiceError("SHARE_NOT_FOUND", "链接不存在或已失效", 404)
        row = rows[0]
        if int(row["expires_at"] or 0) <= int(time.time()):
            raise ServiceError("SHARE_EXPIRED", "链接已过期", 410)
        payload = self.get_html(str(row["report_id"]), int(row["version"] or 0) or None)
        return {
            "report_id": str(row["report_id"]),
            "version": int(payload.get("version") or 0),
            "html": str(payload.get("html") or ""),
            "expires_at": int(row["expires_at"] or 0),
        }

    # -- Word 导出 --------------------------------------------------------
    def docx_style(self) -> Any:
        from docx_writer import DocxStyle

        raw = self._get_setting(DOCX_STYLE_SETTING, None)
        if isinstance(raw, str):
            try:
                raw = json.loads(raw)
            except (TypeError, ValueError):
                raw = None
        return DocxStyle.from_dict(raw)

    def docx_style_info(self) -> Dict[str, Any]:
        style = self.docx_style()
        return {"style": style.to_dict(), "defaults": DocxStyle_defaults()}

    def set_docx_style(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        from docx_writer import DocxStyle

        current = self.docx_style().to_dict()
        merged = dict(current)
        for key, value in (payload or {}).items():
            if key in merged:
                merged[key] = value
        style = DocxStyle.from_dict(merged)
        self._put_setting(DOCX_STYLE_SETTING, json.dumps(style.to_dict(), ensure_ascii=False))
        return {"style": style.to_dict(), "defaults": DocxStyle_defaults()}

    def clear_sentiment_cache(self) -> Dict[str, Any]:
        """清空情感打标缓存：切换引擎 / 更新本地词表后，让下一份报告重新打标。

        缓存是按 (平台, 类型, 条目, 文本哈希) 命中的，不随引擎变化失效；
        所以「换了引擎却没变化」必须靠这里显式清一次。
        """
        try:
            from report_sentiment import clear_sentiment_cache as _clear
        except Exception as exc:  # noqa: BLE001 - 报告数据组件缺失时给出明确错误
            raise ServiceError(
                "REPORT_DATA_UNAVAILABLE", f"情感缓存组件不可用：{type(exc).__name__}", 503
            ) from exc
        app_db = Path(str(self.cfg.data_dir)) / "app.db"
        removed = 0
        try:
            removed = int(_clear(str(app_db)) or 0)
        except Exception as exc:  # noqa: BLE001
            log.warning("[reports] 清空情感缓存失败：%s", exc)
        log.info("[reports] 情感缓存已清空 %s 行", removed)
        return {"cleared": removed, "app_db": str(app_db), "sentiment": self.sentiment_info()}

    def sentiment_info(self) -> Dict[str, Any]:
        """情感分析配置快照（设置页展示用）。"""
        engine = self.sentiment_engine()
        llm_ready = self.configured
        effective = "llm" if (engine == "llm" or (engine == "auto" and llm_ready)) and llm_ready else "local"
        return {
            "engine": engine,
            "engine_options": [
                {"value": code, "label": SENTIMENT_ENGINE_LABELS.get(code, code)} for code in SENTIMENT_ENGINES
            ],
            "effective": effective,
            "llm_configured": llm_ready,
            "local": sentiment_local.describe(),
            "custom_words_path": str(Path(str(self.cfg.data_dir)) / sentiment_local.CUSTOM_WORDS_FILENAME),
        }

    def _select_sentiment_analyzer(self) -> Tuple[Optional[Callable], str, str]:
        """按设置返回 (analyzer, 实际使用的引擎, 写进报告数据的模型标识)。

        * ``local``：永远用本地词典（零成本、离线、能说出命中词）；
        * ``llm``：要求已配置模型，否则回退本地词典（不让报告因为没配 key 就退化成「全中性」）；
        * ``auto``：配了模型就用模型，没配就用本地词典。
        """
        engine = self.sentiment_engine()
        llm_ready = self.configured
        provider = {}
        if llm_ready:
            try:
                provider = self._default_provider() or {}
            except Exception:  # noqa: BLE001
                provider = {}
        if engine == "local" or (engine == "auto" and not llm_ready) or (engine == "llm" and not llm_ready):
            if engine == "llm" and not llm_ready:
                log.warning("[reports] 情感引擎设为 llm 但未配置模型，本次回退本地词典")
            analyzer = sentiment_local.make_analyzer(str(self.cfg.data_dir))
            return analyzer, "local", f"{sentiment_local.ANALYZER_NAME}@{sentiment_local.LEXICON_VERSION}"
        model = str(provider.get("model") or provider.get("name") or "llm")
        return self.ai.analyze_sentiment, "llm", model

    def shutdown(self) -> None:
        self._stop_event.set()
        try:
            self._queue.put_nowait(_ReportJob(kind="__stop__", report_id=""))
        except Exception:  # noqa: BLE001
            pass
        if self._thread is not None:
            self._thread.join(timeout=5.0)
        with self._lock:
            for task in self._tasks.values():
                self._save_task(task)
        try:
            self.ai.close()
        except Exception:  # noqa: BLE001
            pass

    # -- 路径 / 持久化 ----------------------------------------------------
    def _report_dir(self, report_id: str) -> Path:
        return self.reports_dir / report_id

    def _meta_path(self, report_id: str) -> Path:
        return self._report_dir(report_id) / "meta.json"

    def _save_task(self, task: Dict[str, Any]) -> None:
        try:
            directory = self._report_dir(task["report_id"])
            directory.mkdir(parents=True, exist_ok=True)
            path = directory / "meta.json"
            tmp = directory / "meta.json.tmp"
            tmp.write_text(json.dumps(task, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, path)
        except OSError:
            log.exception("报告 meta.json 写入失败：%s", task.get("report_id"))

    def _load_existing(self) -> None:
        if not self.reports_dir.is_dir():
            return
        loaded = 0
        for directory in sorted(self.reports_dir.iterdir()):
            if not directory.is_dir():
                continue
            meta_path = directory / "meta.json"
            if not meta_path.is_file():
                continue
            try:
                task = json.loads(meta_path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                log.warning("报告 meta.json 损坏，忽略：%s", meta_path)
                continue
            if not isinstance(task, dict) or not task.get("report_id"):
                continue
            report_id = str(task["report_id"])
            if report_id != directory.name:
                continue
            status = str(task.get("status") or "")
            if status in (STATUS_QUEUED, STATUS_RUNNING):
                # sidecar 重启：上次生成线程已丢失，标记失败（html 版本保留，可重新生成）
                task["status"] = STATUS_FAILED
                task["stage"] = "interrupted"
                task["progress"] = 100
                task["error"] = {
                    "code": "REPORT_INTERRUPTED",
                    "message": "sidecar 重启，报告生成中断；已有版本仍可查看，可重新生成",
                }
                task["updated_at"] = now_iso()
                self._save_task(task)
            self._tasks[report_id] = task
            if status in (STATUS_QUEUED, STATUS_RUNNING):
                # 重启中断：通知服务提示用户（去重键与 failed 区分，避免误报生成失败）
                _publish_report_event(
                    "report.failed",
                    "warn",
                    f"report:{report_id}:interrupted",
                    task,
                    message="sidecar 重启，报告生成中断；已有版本仍可查看，可重新生成",
                    error="REPORT_INTERRUPTED",
                )
            loaded += 1
        if loaded:
            log.info("已加载 %d 个历史报告任务", loaded)

    # -- 对外：配置 / 列表 / 详情 / html / open ---------------------------
    def _default_provider(self) -> Optional[Dict[str, Any]]:
        """当前默认模型 provider（含解密密钥，仅供内部判断配置状态）。"""
        if self.llm is None:
            return None
        try:
            return self.llm.get_default()
        except Exception:  # noqa: BLE001 - 配置读取失败按未配置处理
            log.warning("读取默认模型 API 配置失败（按未配置处理）", exc_info=True)
            return None

    def config_info(self) -> Dict[str, Any]:
        provider = self._default_provider() or {}
        with self._lock:
            return {
                "configured": bool(provider),
                "provider_id": str(provider.get("provider_id") or ""),
                "provider_name": str(provider.get("name") or ""),
                "kind": str(provider.get("kind") or ""),
                "model": str(provider.get("model") or ""),
                "base_url": mask_base_url(str(provider.get("base_url") or "")),
                "token_configured": bool(provider.get("secret_enc")),
                "degraded_fallback": True,
                "schema_version": SCHEMA_VERSION,
                "report_data_ready": self._build_fn is not None,
                "report_data_error": self._build_error,
                "sentiment": self.sentiment_info(),
                "reports_dir": str(self.reports_dir),
                "timeout_seconds": self.poll_timeout,
                "max_versions": MAX_VERSIONS,
                "platforms": [
                    {"platform": code, "label": PLATFORM_LABELS.get(code, code)}
                    for code in ALL_PLATFORMS
                ],
            }

    def available_keywords(self) -> Dict[str, Any]:
        """报告关键词候选项：只返回采集数据库里真实出现过的 source_keyword。

        UI 用它做多选，避免报告关键词与采集关键词口径不一致导致 0 条数据。
        """
        raw = self._default_keywords()
        tokens: List[str] = []
        for item in raw:
            for part in _KEYWORD_SPLIT_RE.split(str(item or "")):
                token = part.strip()
                if token and token not in tokens:
                    tokens.append(token)
        return {"keywords": tokens[:20]}

    def test_connection(self) -> Dict[str, Any]:
        """设置页「测试连接」：对默认 provider 发 ≤16 token ping（不抛异常）。"""
        return self.ai.test_connection()

    def cancel_report(self, report_id: str) -> Dict[str, Any]:
        """取消生成：本地立即置 cancelled（worker 在各阶段检查状态，不再覆盖 cancelled）。"""
        report_id = str(report_id)
        with self._lock:
            task = self._tasks.get(report_id)
            if task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            if str(task.get("status") or "") in TERMINAL_STATUSES:
                return self._public(task)
            task["status"] = STATUS_CANCELLED
            task["stage"] = "cancelled"
            task["progress"] = 100
            task["error"] = None
            task["updated_at"] = now_iso()
            self._save_task(task)
            snapshot = dict(task)
        _publish_report_event(
            "report.cancelled",
            "info",
            f"report:{report_id}:cancelled",
            snapshot,
            message="报告生成已取消",
        )
        log.info("报告 %s 已取消", report_id)
        return self.get_report(report_id)

    def _is_report_cancelled(self, report_id: str) -> bool:
        with self._lock:
            task = self._tasks.get(str(report_id))
            return bool(task and str(task.get("status")) == STATUS_CANCELLED)

    def connection_info(self) -> Dict[str, Any]:
        """连接状态（本地配置视角，200 结构；实际连通性由 /capabilities 测试或生成时验证）。

        报告直连用户模型后不再每次轮询都发网络探测（避免无谓的 token 消耗）：
        ``configured=True`` 表示已配置默认 provider，``connected`` 与之同义；
        真实调用失败会在生成时自动降级本地模板并写入 ``ai_fallback_reason``。
        """
        provider = self._default_provider()
        if not provider:
            error = {
                "code": CODE_NOT_CONFIGURED,
                "message": "未配置模型 API（设置 → 模型 API），报告将使用本地模板生成",
            }
            return {
                "ok": False,
                "configured": False,
                "connected": False,
                "base_url": "",
                "provider_name": "",
                "model": None,
                "latency_ms": 0,
                "narrative_available": True,
                "narrative_endpoint": "local-llm",
                "error": _error_text(error),
                "error_detail": error,
                "local_fallback": True,
            }
        return {
            "ok": True,
            "configured": True,
            "connected": True,
            "base_url": mask_base_url(str(provider.get("base_url") or "")),
            "provider_name": str(provider.get("name") or ""),
            "model": str(provider.get("model") or ""),
            "latency_ms": 0,
            "narrative_available": True,
            "narrative_endpoint": "local-llm",
            "error": "",
            "error_detail": None,
            "local_fallback": True,
        }

    def list_reports(self) -> Dict[str, Any]:
        with self._lock:
            tasks = [self._public(task) for task in self._tasks.values()]
        tasks.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
        return {"reports": tasks}

    def get_report(self, report_id: str) -> Dict[str, Any]:
        with self._lock:
            task = self._tasks.get(str(report_id))
            if task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            return self._public(task)

    def get_html(self, report_id: str, version: Optional[int] = None) -> Dict[str, Any]:
        with self._lock:
            task = self._tasks.get(str(report_id))
            if task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            versions = list(task.get("versions") or [])
        if not versions:
            raise ServiceError("REPORT_HTML_NOT_READY", "报告尚未生成 HTML", 404)
        target = int(version) if version is not None else int(
            task.get("current_version") or versions[-1].get("version") or 0
        )
        entry = next((item for item in versions if int(item.get("version") or 0) == target), None)
        if entry is None:
            raise ServiceError("REPORT_HTML_NOT_READY", f"报告版本 v{target} 不存在", 404)
        path = self._report_dir(str(report_id)) / str(entry.get("file_name") or f"v{target}.html")
        if not path.is_file():
            raise ServiceError("REPORT_HTML_NOT_READY", f"报告 HTML 文件不存在：{path.name}", 404)
        try:
            html = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise ServiceError("REPORT_HTML_NOT_READY", f"报告 HTML 读取失败：{exc}", 500) from exc
        encoded = html.encode("utf-8")
        return {
            "report_id": str(report_id),
            "version": target,
            "html": html,
            "html_sha256": entry.get("html_sha256") or hashlib.sha256(encoded).hexdigest(),
            "bytes": len(encoded),
        }

    def open_report(self, report_id: str) -> Dict[str, Any]:
        with self._lock:
            task = self._tasks.get(str(report_id))
            if task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            versions = list(task.get("versions") or [])
        if not versions:
            raise ServiceError("REPORT_HTML_NOT_READY", "报告尚未生成 HTML，无法打开", 404)
        current = int(task.get("current_version") or versions[-1].get("version") or 0)
        entry = next((item for item in versions if int(item.get("version") or 0) == current), versions[-1])
        path = self._report_dir(str(report_id)) / str(entry.get("file_name") or f"v{current}.html")
        if not path.is_file():
            raise ServiceError("REPORT_HTML_NOT_READY", f"报告 HTML 文件不存在：{path.name}", 404)
        return {"ok": True, "file_path": str(path)}

    def export_docx(
        self, report_id: str, *, version: Optional[int] = None, open_after: bool = False
    ) -> Dict[str, Any]:
        """把某个报告版本导出成 .docx（用上次生成时落盘的 package.json，不重新统计）。"""
        task = self._require_task(report_id)
        versions = list(task.get("versions") or [])
        if not versions:
            raise ServiceError("REPORT_HTML_NOT_READY", "报告还没有生成内容，无法导出 Word", 409)
        available = [int(item.get("version") or 0) for item in versions]
        target = int(version or 0) or int(task.get("current_version") or available[-1])
        if target not in available:
            raise ServiceError("REPORT_VERSION_NOT_FOUND", f"报告版本 v{target} 不存在", 404)
        package = self._load_saved_package(str(report_id))
        if not package:
            raise ServiceError(
                "REPORT_DATA_UNAVAILABLE",
                "报告数据包不存在（旧版本报告或数据已被清理），请重新生成报告后再导出",
                409,
            )
        # AI 叙述单独落在 narrative_v{n}.json，不在 package.json 里；
        # 不补这一步，Word 就只用 stats 拼文案，和 HTML 里的 AI 叙述对不上。
        narrative = self._load_narrative(str(report_id), target)
        if narrative:
            package = dict(package)
            package["narrative"] = narrative
        try:
            from report_docx import render_docx
        except Exception as exc:  # noqa: BLE001 - 组件缺失要给出可读原因
            raise ServiceError(
                "DOCX_EXPORT_UNAVAILABLE", f"Word 导出组件不可用：{type(exc).__name__}", 503
            ) from exc
        title = str(task.get("title") or "").strip() or _default_title(task)
        entry = next((item for item in versions if int(item.get("version") or 0) == target), {})
        instruction = ""
        if isinstance(entry, dict):
            instruction = str(entry.get("instruction") or "")
        try:
            result = render_docx(
                package,
                title=title,
                version=target,
                instruction=instruction,
                style=self.docx_style(),
                footer_text="舆见 OpinionLens",
            )
        except Exception as exc:  # noqa: BLE001 - 渲染失败转成可读错误，不抛栈
            log.exception("报告 %s 导出 Word 失败", report_id)
            raise ServiceError(
                "DOCX_EXPORT_FAILED", f"Word 生成失败：{type(exc).__name__}: {exc}", 500
            ) from exc
        data = result.get("docx") if isinstance(result, dict) else None
        if not isinstance(data, (bytes, bytearray)) or not data:
            raise ServiceError("DOCX_EXPORT_FAILED", "Word 生成结果为空", 500)
        directory = self._report_dir(str(report_id))
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"v{target}.docx"
        tmp = directory / f"v{target}.docx.tmp"
        tmp.write_bytes(bytes(data))
        os.replace(tmp, path)
        log.info("报告 %s v%s 已导出 Word：%s（%s 字节）", report_id, target, path.name, len(data))
        payload: Dict[str, Any] = {
            "ok": True,
            "report_id": str(report_id),
            "version": target,
            "file_path": str(path),
            "bytes": len(data),
            "style": self.docx_style().to_dict(),
        }
        if open_after:
            try:
                if os.name == "nt":
                    os.startfile(str(path))  # type: ignore[attr-defined]
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", str(path)])
                else:
                    subprocess.Popen(["xdg-open", str(path)])
                payload["opened"] = True
            except Exception:  # noqa: BLE001 - 打不开不影响导出成功
                log.warning("打开导出的 Word 失败（忽略）", exc_info=True)
                payload["opened"] = False
        return payload

    # -- 对外：创建 / 修订 ------------------------------------------------
    def create_report(self, body: Dict[str, Any]) -> Dict[str, Any]:
        # 模型 API 未配置/不可用不再拒绝，会走本地模板兜底（degraded）
        build_fn = self._ensure_build_fn()
        if build_fn is None:
            raise ServiceError(
                "REPORT_DATA_UNAVAILABLE",
                f"报告数据组件未就绪（report_data.build_report_package 缺失）：{self._build_error}",
                503,
            )
        window_start, window_end = self._parse_window(body)
        keywords = self._parse_keywords(body.get("keywords"))
        platforms = self._parse_platforms(body.get("platforms"))
        keyword_mode = self._parse_keyword_mode(body.get("keyword_mode"))
        # 用户显式标题（可选）：设置后优先级最高，AI 与关键词拼接都不会覆盖它。
        title_requested = " ".join(str(body.get("title") or "").split())[:120]
        report_id = REPORT_ID_PREFIX + uuid.uuid4().hex[:12]
        created = now_iso()
        task: Dict[str, Any] = {
            "report_id": report_id,
            "status": STATUS_QUEUED,
            "stage": "queued",
            "progress": 0,
            "window_start": window_start,
            "window_end": window_end,
            "keywords": keywords,
            "platforms": platforms,
            "keyword_mode": keyword_mode,
            "created_at": created,
            "updated_at": created,
            "remote_report_id": "",
            "current_version": 0,
            "versions": [],
            "error": None,
            "ai_fallback_reason": "",
            "narrative_generated_by": "",
            "stats_fingerprint": "",
            "counts": {},
            "title": "",
            "title_requested": title_requested,
            "source": "",
        }
        with self._lock:
            self._tasks[report_id] = task
            self._save_task(task)
        self._queue.put(_ReportJob(kind="create", report_id=report_id))
        return {
            "report_id": report_id,
            "status": STATUS_QUEUED,
            "window_start": window_start,
            "window_end": window_end,
            "keywords": keywords,
            "platforms": platforms,
        }

    def revise_report(
        self, report_id: str, instruction: Any, base_version: Optional[Any] = None
    ) -> Dict[str, Any]:
        report_id = str(report_id)
        # 本地模板报告也可修订（同 stats 重渲染，不需要模型 API 连接）
        text = str(instruction or "").strip()
        if not text:
            raise ServiceError("INVALID_PARAMS", "instruction 不能为空", 400)
        if len(text) > 4000:
            raise ServiceError("INVALID_PARAMS", "instruction 超过 4000 字", 400)
        with self._lock:
            task = self._tasks.get(report_id)
            if task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            if task.get("status") == STATUS_RUNNING:
                raise ServiceError("REPORT_BUSY", "报告正在生成中，请稍后再修订", 409)
            current = int(task.get("current_version") or 0)
            if current <= 0:
                raise ServiceError("REPORT_NOT_READY", "报告尚未生成完成，无法修订", 409)
            if current >= MAX_VERSIONS:
                raise ServiceError("REPORT_VERSION_LIMIT", f"报告版本已达上限 {MAX_VERSIONS}", 409)
            try:
                target_base = int(base_version) if base_version is not None else current
            except (TypeError, ValueError) as exc:
                raise ServiceError("INVALID_PARAMS", "base_version 必须是整数", 400) from exc
            if target_base != current:
                raise ServiceError(
                    "REPORT_VERSION_CONFLICT",
                    f"base_version={target_base} 与当前版本 v{current} 不一致，请刷新后重试",
                    409,
                )
            task["status"] = STATUS_QUEUED
            task["stage"] = "revision_queued"
            task["progress"] = 0
            task["updated_at"] = now_iso()
            self._save_task(task)
        self._queue.put(
            _ReportJob(
                kind="revise", report_id=report_id, instruction=text, base_version=target_base
            )
        )
        return {
            "report_id": report_id,
            "status": STATUS_QUEUED,
            "base_version": target_base,
            "target_version": target_base + 1,
        }

    # -- worker -----------------------------------------------------------
    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                job = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                if job.kind == "__stop__":
                    break
                if job.kind == "create":
                    self._run_create(job.report_id)
                elif job.kind == "revise":
                    self._run_revise(job.report_id, job.instruction, job.base_version)
            except ServiceError as exc:
                self._fail_job(job.report_id, exc.code, exc.message)
            except LLMError as exc:
                self._fail_job(job.report_id, exc.code, exc.message)
            except Exception as exc:  # noqa: BLE001 - 后台线程不允许崩
                log.exception("报告任务异常：%s", job.report_id)
                self._fail_job(
                    job.report_id, "REPORT_GENERATION_FAILED", f"{type(exc).__name__}: {exc}"
                )
            finally:
                try:
                    self._queue.task_done()
                except Exception:  # noqa: BLE001
                    pass

    def _run_create(self, report_id: str) -> None:
        task = self._require_task(report_id)
        if self._is_report_cancelled(report_id):
            return
        build_fn = self._ensure_build_fn()
        if build_fn is None:
            raise ServiceError(
                "REPORT_DATA_UNAVAILABLE", f"报告数据组件未就绪：{self._build_error}", 503
            )
        self._update(
            report_id,
            status=STATUS_RUNNING,
            stage="building",
            progress=3,
            error=None,
        )
        started = time.monotonic()
        sentiment_analyzer, sentiment_engine_used, sentiment_model = self._select_sentiment_analyzer()
        build_kwargs: Dict[str, Any] = {
            "db_path": str(self.cfg.media_db),
            "window_start": task["window_start"],
            "window_end": task["window_end"],
            "keywords": list(task.get("keywords") or []),
            "platforms": list(task.get("platforms") or []),
            "sentiment_analyzer": sentiment_analyzer,
            "report_date": task["window_end"],
            "data_dir": str(self.cfg.data_dir),
        }
        if self._build_accepts_param("sentiment_model"):
            build_kwargs["sentiment_model"] = sentiment_model
        # keyword_mode 只有真实 report_data 认识（替身/旧版模块签名里没有），按签名决定是否传，
        # 避免 selftest 注入的 _fake_report_data 因多一个参数报 TypeError。
        if self._build_accepts_keyword_mode():
            build_kwargs["keyword_mode"] = str(task.get("keyword_mode") or "auto")
        try:
            package = build_fn(**build_kwargs)
        except ServiceError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise ServiceError(
                "REPORT_DATA_FAILED",
                f"报告数据包构建失败：{type(exc).__name__}: {exc}",
                500,
            ) from exc
        if not isinstance(package, dict) or not package:
            raise ServiceError("REPORT_DATA_FAILED", "报告数据包为空或格式错误", 500)
        if self._is_report_cancelled(report_id):
            return
        package_report = as_dict(package.get("report"))
        # 标题第一层裁决：用户显式标题 > 数据包里的「关键词拼接」> 关键词兜底。
        # AI 标题要等 narrative 回来（见下面 narrative 分支），届时若无显式标题则覆盖。
        title = _resolve_report_title(task, str(package_report.get("title") or ""))
        _apply_report_title(package, title)
        self._save_package_assets(report_id, package)
        digest = _build_report_digest(
            package,
            title,
            sentiment_engine=sentiment_engine_used,
            window_start=str(task.get("window_start") or ""),
            window_end=str(task.get("window_end") or ""),
        )
        self._update(
            report_id,
            stage="probing",
            progress=6,
            title=title,
            counts=as_dict(package.get("counts")),
            stats_fingerprint=str((package.get("meta") or {}).get("stats_fingerprint") or ""),
            package_schema_version=str(package.get("schema_version") or ""),
            sentiment_engine=sentiment_engine_used,
            sentiment_model=sentiment_model,
            digest=digest,
        )
        log.info(
            "报告 %s 数据包构建完成（%.1fs，条数=%s），开始生成 AI 叙述…",
            report_id,
            time.monotonic() - started,
            (package.get("counts") or {}).get("total"),
        )
        counts = as_dict(package.get("counts"))
        try:
            total_items = int(counts.get("total") or 0)
        except (TypeError, ValueError):
            total_items = 0
        if total_items <= 0:
            # 把过滤计数摊到文案里：只报「没有匹配数据」会让人以为采集/数据库坏了，
            # 实际常见原因是「窗口外」或「正文没出现关键词的完整写法」（如 德科外企 / 外企德科）。
            window_filter: Dict[str, Any] = {}
            try:
                window_filter = (
                    ((package.get("stats") or {}).get("data_quality") or {}).get("window_filter") or {}
                )
            except AttributeError:
                window_filter = {}
            message = "所选时间窗口和平台没有匹配数据，未生成报告。请调整时间范围、平台或关键词后重试。"
            keyword_match: Dict[str, Any] = {}
            try:
                keyword_match = as_dict(
                    ((package.get("stats") or {}).get("data_quality") or {}).get("keyword_match")
                )
            except AttributeError:
                keyword_match = {}
            try:
                from report_data import no_data_message as _no_data_message

                message = _no_data_message(window_filter, keyword_match)
            except Exception:  # noqa: BLE001 - 文案增强失败不影响主流程
                log.debug("no_data_message 不可用，使用兜底文案", exc_info=True)
            self._update(
                report_id,
                status=STATUS_FAILED,
                stage="no-data",
                progress=100,
                counts=counts,
                error={"code": "REPORT_NO_DATA", "message": message},
            )
            log.warning(
                "报告 %s 未生成：窗口=%s~%s，平台=%s，条数=0",
                report_id,
                task.get("window_start"),
                task.get("window_end"),
                ",".join(task.get("platforms") or []),
            )
            _publish_report_event(
                "report.failed",
                "error",
                f"report:{report_id}:failed",
                dict(task, counts=counts, status=STATUS_FAILED),
                message=message,
                error="REPORT_NO_DATA",
            )
            return
        # 已配置模型 API → 直连生成 narrative，再由本地 report_pipeline 渲染 HTML；
        # 未配置 / 调用失败 / 输出不合格 → 本地模板降级（不标 failed）。
        if self._is_report_cancelled(report_id):
            return
        self._update(report_id, stage="narrative", progress=10)
        try:
            response = self.ai.generate_narrative(package)
            narrative = response.get("narrative") if isinstance(response, dict) else None
            meta = as_dict(response.get("meta") if isinstance(response, dict) else None)
            if not isinstance(narrative, dict) or not narrative:
                raise LLMError("模型返回的 narrative 为空", code="LLM_BAD_NARRATIVE")
            generated_by = str(meta.get("generated_by") or "local-llm")
            if self._is_report_cancelled(report_id):
                return
            # 标题第二层：AI 标题（narrative.title）在校验通过、且用户没显式指定标题时覆盖。
            # 必须在 render 之前定稿——封面/<title>/页眉都读 title，渲染后再改就对不上了。
            ai_title = self._apply_ai_title(report_id, task, package, narrative)
            if ai_title:
                title = ai_title
            version = self._render_local_fallback(
                report_id,
                package,
                reason="",
                version=1,
                narrative=narrative,
                narrative_generated_by=generated_by,
                source=LOCAL_AI_SOURCE,
                status=STATUS_COMPLETED,
            )
            log.info(
                "报告 %s 已由模型生成叙述并本地渲染（model=%s，v%s）",
                report_id,
                meta.get("model") or (response.get("model") if isinstance(response, dict) else "") or "",
                version,
            )
        except LLMError as exc:
            reason = (
                f"模型 API 调用失败：{exc.code}: {exc.message}；"
                "已使用本地模板生成（无 AI 叙述）"
            )
            log.warning("报告 %s 模型生成失败，回退本地模板：%s", report_id, reason[:300])
            if self._is_report_cancelled(report_id):
                return
            self._render_local_fallback(report_id, package, reason=reason, version=1)
        except Exception as exc:  # noqa: BLE001 - AI 阶段任何异常都回退本地，不标 failed
            reason = (
                f"模型 API 调用异常：{type(exc).__name__}: {exc}；"
                "已使用本地模板生成（无 AI 叙述）"
            )
            log.exception("报告 %s 模型生成异常，回退本地模板", report_id)
            if self._is_report_cancelled(report_id):
                return
            self._render_local_fallback(report_id, package, reason=reason, version=1)

    def _apply_ai_title(
        self,
        report_id: str,
        task: Dict[str, Any],
        package: Dict[str, Any],
        narrative: Dict[str, Any],
    ) -> str:
        """narrative.title 合法且用户没显式指定标题时，覆盖 package/task 的标题并落盘数据包。

        返回最终采用的 AI 标题（未采用返回空串）。**必须在 render 之前调用**：
        封面 kicker / <title> / 页眉都从 title 渲染，渲染后再改就只改到 DB 不改 HTML。
        """
        if str(task.get("title_requested") or "").strip():
            return ""  # 用户显式标题优先，AI 不许覆盖
        keywords = [str(item).strip() for item in (task.get("keywords") or []) if str(item).strip()]
        ai_title = normalize_report_title((narrative or {}).get("title"), keywords=keywords)
        if not ai_title:
            return ""
        _apply_report_title(package, ai_title)
        self._save_package_assets(report_id, package)
        self._update(report_id, title=ai_title)
        log.info("报告 %s 采用 AI 生成标题：%s", report_id, ai_title)
        return ai_title

    def _run_revise(self, report_id: str, instruction: str, base_version: int) -> None:
        task = self._require_task(report_id)
        if self._is_report_cancelled(report_id):
            return
        current = int(task.get("current_version") or 0)
        next_version = max(1, current + 1)
        self._update(
            report_id,
            status=STATUS_RUNNING,
            stage="revising",
            progress=5,
            error=None,
        )
        package = self._load_saved_package(report_id)
        if package is None:
            raise ServiceError(
                "REPORT_LOCAL_PACKAGE_MISSING",
                "报告缺少数据包（package.json/stats.json），无法修订；请重新生成报告",
                409,
            )
        if self._is_report_cancelled(report_id):
            return
        self._update(report_id, stage="narrative", progress=10)
        reason = ""
        try:
            previous = self._load_saved_narrative(report_id, int(base_version))
            response = self.ai.generate_narrative(
                package,
                instruction=instruction,
                previous_narrative=previous,
            )
            narrative = response.get("narrative") if isinstance(response, dict) else None
            meta = as_dict(response.get("meta") if isinstance(response, dict) else None)
            if not isinstance(narrative, dict) or not narrative:
                raise LLMError("模型返回的 narrative 为空", code="LLM_BAD_NARRATIVE")
            if self._is_report_cancelled(report_id):
                return
            # 修订只改文字：沿用报告已有标题（不因 narrative.title 变化而改名），
            # 否则用户改一句话就会看到封面标题被换掉。
            self._render_local_fallback(
                report_id,
                package,
                reason="",
                version=next_version,
                instruction=instruction,
                narrative=narrative,
                narrative_generated_by=str(meta.get("generated_by") or "local-llm"),
                source=LOCAL_AI_SOURCE,
                status=STATUS_COMPLETED,
            )
            return
        except LLMError as exc:
            reason = f"模型 API 修订失败：{exc.code}: {exc.message}；已使用本地模板重渲染"
            log.warning("报告 %s 模型修订失败：%s", report_id, reason[:300])
        except Exception as exc:  # noqa: BLE001 - 模型异常不阻塞修订
            reason = f"模型 API 修订异常：{type(exc).__name__}: {exc}；已使用本地模板重渲染"
            log.exception("报告 %s 模型修订异常", report_id)
        if self._is_report_cancelled(report_id):
            return
        self._render_local_fallback(
            report_id,
            package,
            reason=reason or "本地模板重渲染（无 AI 叙述）",
            version=next_version,
            instruction=instruction,
        )

    # -- 本地模板兜底 / 数据包持久化 --------------------------------------
    def _render_local_fallback(
        self,
        report_id: str,
        package: Dict[str, Any],
        *,
        reason: str,
        version: int,
        instruction: str = "",
        narrative: Optional[Dict[str, Any]] = None,
        narrative_generated_by: str = LOCAL_NARRATIVE_GENERATED_BY,
        source: str = LOCAL_FALLBACK_SOURCE,
        status: str = STATUS_DEGRADED,
    ) -> int:
        """本地渲染并落盘 v{n}.html；AI 成功时 status=completed/source=local-ai。"""
        task = self._require_task(report_id)
        version = max(1, int(version or 1))
        title = str(task.get("title") or "").strip() or _default_title(task)
        result = render_local_report(
            package,
            title=title,
            version=version,
            instruction=instruction,
            reason=reason,
            narrative=narrative,
            narrative_generated_by=narrative_generated_by,
        )
        html = str(result.get("html") or "")
        if not html.strip():
            raise ServiceError(
                "REPORT_LOCAL_TEMPLATE_FAILED", "本地模板渲染结果为空", 500
            )
        # POC 模板不可用时内置模板无法完整渲染 AI narrative，不能标 completed。
        if status == STATUS_COMPLETED and narrative and result.get("engine") != "poc":
            status = STATUS_DEGRADED
            reason = reason or "AI 叙述已获取，但本地 POC 模板不可用，使用内置模板"
        encoded = html.encode("utf-8")
        directory = self._report_dir(report_id)
        directory.mkdir(parents=True, exist_ok=True)
        file_name = f"v{version}.html"
        path = directory / file_name
        tmp = directory / (file_name + ".tmp")
        tmp.write_text(html, encoding="utf-8")
        os.replace(tmp, path)
        entry = {
            "version": version,
            "file_name": file_name,
            "bytes": len(encoded),
            "html_sha256": hashlib.sha256(encoded).hexdigest(),
            "created_at": now_iso(),
            "ai_fallback_reason": str(reason),
            "narrative_generated_by": str(result.get("narrative_generated_by") or narrative_generated_by),
            "engine": str(result.get("engine") or "local"),
            "template_version": str(result.get("template_version") or ""),
        }
        if isinstance(narrative, dict) and narrative:
            try:
                (directory / f"narrative_v{version}.json").write_text(
                    json.dumps(narrative, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            except OSError:
                log.warning("报告 %s narrative 落盘失败（忽略）", report_id, exc_info=True)
        with self._lock:
            current_task = self._tasks.get(report_id)
            if current_task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            versions = [
                item
                for item in (current_task.get("versions") or [])
                if int(item.get("version") or 0) != version
            ]
            versions.append(entry)
            versions.sort(key=lambda item: int(item.get("version") or 0))
            current_task["versions"] = versions[-MAX_VERSIONS:]
            current_task.update(
                {
                    "status": status,
                    "stage": "completed",
                    "progress": 100,
                    "source": source,
                    "narrative_generated_by": entry["narrative_generated_by"],
                    "ai_fallback_reason": str(reason),
                    "title": title,
                    "current_version": version,
                    "version": version,
                    "error": None,
                    "local_engine": str(result.get("engine") or ""),
                    "template_version": str(result.get("template_version") or ""),
                    "updated_at": now_iso(),
                }
            )
            self._save_task(current_task)
        snapshot = dict(task)
        snapshot.update(
            {
                "status": status,
                "source": source,
                "title": title,
                "current_version": version,
                "version": version,
                "narrative_generated_by": entry["narrative_generated_by"],
                "ai_fallback_reason": str(reason),
                "progress": 100,
                "stage": "completed",
                "error": None,
            }
        )
        if status == STATUS_COMPLETED:
            _publish_report_event(
                "report.finished",
                "info",
                f"report:{report_id}:v{version}:finished",
                snapshot,
                message=f"报告已生成：{title}（v{version}）",
                version=version,
            )
        else:
            _publish_report_event(
                "report.degraded",
                "warn",
                f"report:{report_id}:v{version}:degraded",
                snapshot,
                message=f"报告已生成（本地模板降级）：{title}（v{version}）",
                error=str(reason or "")[:500],
                version=version,
            )
        return version

    def _save_package_assets(self, report_id: str, package: Dict[str, Any]) -> None:
        """保存数据包/统计，供本地模板修订重渲染。"""
        try:
            directory = self._report_dir(report_id)
            directory.mkdir(parents=True, exist_ok=True)
            (directory / "package.json").write_text(
                json.dumps(package, ensure_ascii=False), encoding="utf-8"
            )
            stats = as_dict(package.get("stats"))
            (directory / "stats.json").write_text(
                json.dumps(stats, ensure_ascii=False), encoding="utf-8"
            )
        except OSError:
            log.exception("报告数据包落盘失败：%s", report_id)

    def _load_narrative(self, report_id: str, version: int) -> Optional[Dict[str, Any]]:
        """读取某一版的 AI 叙述缓存（narrative_v{n}.json）；没有就返回 None。

        叙述与数据包分开落盘（数据包用于重渲染，叙述用于修订），导出 Word 需要两者都在。
        """
        path = self._report_dir(str(report_id)) / f"narrative_v{int(version)}.json"
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            log.warning("叙述文件读取失败（忽略，Word 将使用统计口径文案）：%s", path.name)
            return None
        return data if isinstance(data, dict) and data else None

    def _load_saved_package(self, report_id: str) -> Optional[Dict[str, Any]]:
        directory = self._report_dir(report_id)
        package_path = directory / "package.json"
        if package_path.is_file():
            try:
                package = json.loads(package_path.read_text(encoding="utf-8"))
                if isinstance(package, dict) and package:
                    return package
            except Exception:  # noqa: BLE001
                log.warning("package.json 解析失败：%s", package_path)
        stats_path = directory / "stats.json"
        task = self._tasks.get(report_id) or {}
        if stats_path.is_file():
            try:
                stats = json.loads(stats_path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                return None
            report = {
                "title": task.get("title") or _default_title(task),
                "window": {
                    "start": str(task.get("window_start") or ""),
                    "end": str(task.get("window_end") or ""),
                    "timezone": "Asia/Shanghai",
                },
                "keywords": list(task.get("keywords") or []),
                "platforms": list(task.get("platforms") or []),
            }
            return {
                "report": report,
                "stats": stats if isinstance(stats, dict) else {},
                "counts": dict(task.get("counts") or {}),
                "meta": {"stats_fingerprint": str(task.get("stats_fingerprint") or "")},
            }
        return None

    def _load_saved_narrative(
        self, report_id: str, version: int
    ) -> Optional[Dict[str, Any]]:
        """读取本地 AI 报告版本对应的 narrative，供下一版修订使用。"""
        path = self._report_dir(report_id) / f"narrative_v{max(1, int(version or 1))}.json"
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:  # noqa: BLE001
            log.warning("narrative 解析失败：%s", path)
            return None

    # -- 内部 -------------------------------------------------------------
    def _ensure_build_fn(self) -> Optional[Callable]:
        if self._build_fn is not None:
            return self._build_fn
        # 懒加载：report_data.py 可能稍后就绪（开发期）
        self._build_fn, self._build_error = self._loader()
        self._accepts_keyword_mode = None  # 换了实现 → 重新探测签名
        return self._build_fn

    def _build_accepts_param(self, name: str) -> bool:
        """构建函数是否接受某个关键字参数（替身/旧版模块的签名更窄）。"""
        cached = self._accepts_param_cache.get(name)
        if cached is not None:
            return cached
        accepts = False
        if self._build_fn is not None:
            try:
                params = inspect.signature(self._build_fn).parameters
                accepts = name in params or any(
                    param.kind is inspect.Parameter.VAR_KEYWORD for param in params.values()
                )
            except (TypeError, ValueError):  # 内置/部分 C 扩展 callable 取不到签名
                accepts = False
        self._accepts_param_cache[name] = accepts
        return accepts

    def _build_accepts_keyword_mode(self) -> bool:
        """构建函数是否认识 ``keyword_mode``（替身/旧版模块没有该参数）。

        selftest 会用 ``SIDECAR_REPORT_DATA_MODULE=_fake_report_data`` 注入替身，
        它的签名固定，多传参数会 TypeError；这里按签名（或 **kwargs）判断后再决定是否传。
        """
        cached = self._accepts_keyword_mode
        if cached is not None:
            return cached
        accepts = False
        if self._build_fn is not None:
            try:
                params = inspect.signature(self._build_fn).parameters
                accepts = "keyword_mode" in params or any(
                    param.kind is inspect.Parameter.VAR_KEYWORD for param in params.values()
                )
            except (TypeError, ValueError):  # 内置/部分 C 扩展 callable 取不到签名
                accepts = False
        self._accepts_keyword_mode = accepts
        return accepts

    def _require_task(self, report_id: str) -> Dict[str, Any]:
        with self._lock:
            task = self._tasks.get(str(report_id))
            if task is None:
                raise ServiceError("REPORT_NOT_FOUND", f"报告不存在：{report_id}", 404)
            return dict(task)

    def _update(self, report_id: str, **fields: Any) -> None:
        with self._lock:
            task = self._tasks.get(str(report_id))
            if task is None:
                return
            # 已取消的任务不再被后台线程的状态/进度写回覆盖
            if str(task.get("status")) == STATUS_CANCELLED and str(fields.get("status") or "") != STATUS_CANCELLED:
                return
            task.update(fields)
            task["updated_at"] = now_iso()
            self._save_task(task)

    def _fail_job(self, report_id: str, code: str, message: str) -> None:
        try:
            with self._lock:
                task = self._tasks.get(str(report_id))
                if task is None:
                    return
                if str(task.get("status")) == STATUS_CANCELLED:
                    return
                error = {"code": str(code), "message": str(message)[:1000]}
                task["status"] = STATUS_FAILED
                task["stage"] = "failed"
                task["progress"] = 100
                task["error"] = error
                task["updated_at"] = now_iso()
                self._save_task(task)
                snapshot = dict(task)
            log.warning("报告任务失败 %s：%s %s", report_id, code, message[:300])
            _publish_report_event(
                "report.failed",
                "error",
                f"report:{report_id}:failed",
                snapshot,
                message=f"报告生成失败：{message[:300]}",
                error=f"{code}: {message}"[:500],
            )
        except Exception:  # noqa: BLE001
            log.exception("标记报告失败状态异常：%s", report_id)

    def _public(self, task: Dict[str, Any]) -> Dict[str, Any]:
        report_id = str(task.get("report_id"))
        versions = []
        for item in task.get("versions") or []:
            target = int(item.get("version") or 0)
            path = self._report_dir(report_id) / str(item.get("file_name") or f"v{target}.html")
            versions.append(
                {
                    "version": target,
                    "bytes": int(item.get("bytes") or 0),
                    "html_sha256": item.get("html_sha256"),
                    "created_at": item.get("created_at"),
                    "ai_fallback_reason": item.get("ai_fallback_reason") or "",
                    "narrative_generated_by": item.get("narrative_generated_by") or "",
                    "engine": item.get("engine") or "",
                    "template_version": item.get("template_version") or "",
                    "html_available": path.is_file(),
                }
            )
        versions.sort(key=lambda item: int(item.get("version") or 0))
        latest_version = int(task.get("current_version") or (versions[-1]["version"] if versions else 0))
        latest = next((item for item in versions if item["version"] == latest_version), None)
        file_path: Optional[str] = None
        if latest_version > 0:
            # 公开 versions 不含内部 file_name，统一按 v{n}.html 定位本地最新版 HTML
            candidate = self._report_dir(report_id) / f"v{latest_version}.html"
            if candidate.is_file():
                file_path = str(candidate.resolve())
        # 历史/详情统一返回 title + meta（旧 meta.json 缺字段也能推导）
        title = str(task.get("title") or "").strip() or _default_title(task)
        source = str(task.get("source") or "").strip()
        if not source:
            # 兼容历史任务：按叙述来源推断（旧版远端报告统一视为 AI 报告）
            if (
                str(task.get("narrative_generated_by") or "") == LOCAL_NARRATIVE_GENERATED_BY
                or str(task.get("local_engine") or "")
            ):
                source = LOCAL_FALLBACK_SOURCE
            elif task.get("remote_report_id") or str(task.get("narrative_generated_by") or "") == "local-llm":
                source = LOCAL_AI_SOURCE
            else:
                source = LOCAL_FALLBACK_SOURCE
        window = {
            "start": str(task.get("window_start") or ""),
            "end": str(task.get("window_end") or ""),
        }
        meta = {
            "window": window,
            "keywords": list(task.get("keywords") or []),
            "platforms": list(task.get("platforms") or []),
            "counts": dict(task.get("counts") or {}),
            "narrative_generated_by": str(task.get("narrative_generated_by") or ""),
            "ai_fallback_reason": str(task.get("ai_fallback_reason") or ""),
            "source": source,
            "remote_report_id": str(task.get("remote_report_id") or ""),
            "stats_fingerprint": str(task.get("stats_fingerprint") or ""),
            "version": latest_version,
            "local_engine": str(task.get("local_engine") or ""),
            "template_version": str(task.get("template_version") or ""),
        }
        return {
            "report_id": report_id,
            "title": title,
            "status": str(task.get("status") or ""),
            "stage": str(task.get("stage") or ""),
            "progress": int(task.get("progress") or 0),
            "window_start": str(task.get("window_start") or ""),
            "window_end": str(task.get("window_end") or ""),
            "keywords": list(task.get("keywords") or []),
            "platforms": list(task.get("platforms") or []),
            "platform_labels": {
                code: PLATFORM_LABELS.get(code, code) for code in task.get("platforms") or []
            },
            "created_at": str(task.get("created_at") or ""),
            "updated_at": str(task.get("updated_at") or ""),
            "remote_report_id": str(task.get("remote_report_id") or ""),
            "current_version": latest_version,
            "version": latest_version,
            "versions": versions,
            "html_available": bool(latest and latest.get("html_available")),
            "file_path": file_path,
            "ai_fallback_reason": str(task.get("ai_fallback_reason") or ""),
            "narrative_generated_by": str(task.get("narrative_generated_by") or ""),
            "source": source,
            "meta": meta,
            "stats_fingerprint": str(task.get("stats_fingerprint") or ""),
            "counts": dict(task.get("counts") or {}),
            "error": task.get("error") if isinstance(task.get("error"), dict) else None,
        }


    # -- 参数解析 ---------------------------------------------------------
    def _parse_window(self, body: Dict[str, Any]) -> Tuple[str, str]:
        today = datetime.now().date()
        end = _parse_date_value(body.get("window_end"), today)
        start_raw = body.get("window_start")
        if start_raw is None or (isinstance(start_raw, str) and not start_raw.strip()):
            start = end - timedelta(days=DEFAULT_WINDOW_DAYS - 1)
        else:
            start = _parse_date_value(start_raw, end)
        if start > end:
            raise ServiceError(
                "INVALID_PARAMS",
                f"window_start（{start.isoformat()}）不能晚于 window_end（{end.isoformat()}）",
                400,
            )
        # 不限制跨度（见文件头 DEFAULT_WINDOW_DAYS 附近的说明）：只校验起止顺序与日期合法性。
        # 趋势图由 report_package 按 90 天聚合，长窗口不会画成十年折线。
        return start.isoformat(), end.isoformat()

    def _parse_keywords(self, value: Any) -> List[str]:
        if value is None:
            return self._default_keywords()
        if isinstance(value, str):
            value = [value]
        if not isinstance(value, (list, tuple)):
            raise ServiceError("INVALID_PARAMS", "keywords 必须是字符串数组", 400)
        keywords: List[str] = []
        for item in value:
            text = str(item or "").strip()
            if text and text not in keywords:
                keywords.append(text)
        if not keywords:
            return self._default_keywords()
        if len(keywords) > 20:
            raise ServiceError("INVALID_PARAMS", "keywords 最多 20 个", 400)
        return keywords

    def _parse_keyword_mode(self, value: Any) -> str:
        """关键词匹配口径：``auto``（默认）/ ``strict`` / ``loose``。

        非法值不报 422（前端可能先上线、字段也可能被手工改），记一条 warning 后按 ``auto`` 处理：
        auto 本身是「strict 命中 0 条时自动放宽」，对用户最稳妥。
        """
        if value is None or (isinstance(value, str) and not value.strip()):
            return "auto"
        text = str(value).strip().lower()
        if text in ("auto", "strict", "loose"):
            return text
        log.warning("忽略非法的 keyword_mode=%r（可选 auto/strict/loose），按 auto 处理", value)
        return "auto"

    def _parse_platforms(self, value: Any) -> List[str]:
        if value is None or (isinstance(value, (list, tuple)) and not value):
            return list(ALL_PLATFORMS)
        if isinstance(value, str):
            value = [value]
        if not isinstance(value, (list, tuple)):
            raise ServiceError("INVALID_PARAMS", "platforms 必须是字符串数组", 400)
        platforms: List[str] = []
        for item in value:
            code = str(item or "").strip()
            if not code:
                continue
            if code not in ALL_PLATFORMS:
                raise ServiceError("INVALID_PLATFORM", f"不支持的平台：{code}", 400)
            if code not in platforms:
                platforms.append(code)
        return platforms or list(ALL_PLATFORMS)

    def _default_keywords(self) -> List[str]:
        """默认关键词：取 media_crawler.db 内容表中 distinct 非空 source_keyword（≤20）。

        report_data 按 source_keyword 过滤；多关键词采集时同一内容的 source_keyword
        只会保留一个，所以必须把库里出现过的 source_keyword 都带上，否则会漏数据。
        读不到时返回 ``[]``（表示全部，由 report_data 按全量统计）。
        """
        media_db = Path(self.cfg.media_db)
        if not media_db.is_file():
            return []
        keywords: List[str] = []
        try:
            conn = sqlite3.connect(f"file:{media_db}?mode=ro", uri=True, timeout=2.0)
            try:
                for table in CONTENT_TABLES:
                    try:
                        rows = conn.execute(
                            f"SELECT DISTINCT source_keyword FROM {table} "
                            "WHERE source_keyword IS NOT NULL AND TRIM(source_keyword) <> ''"
                        ).fetchall()
                    except sqlite3.Error:
                        continue
                    for row in rows:
                        text = str(row[0] or "").strip()
                        if text and text not in keywords:
                            keywords.append(text)
                        if len(keywords) >= 20:
                            break
                    if len(keywords) >= 20:
                        break
            finally:
                conn.close()
        except Exception:  # noqa: BLE001 - 默认关键词失败不阻断
            log.debug("读取默认关键词失败，按全部数据统计", exc_info=True)
            return []
        return keywords[:20]


__all__ = ["ReportManager", "ALL_PLATFORMS", "TERMINAL_STATUSES"]
