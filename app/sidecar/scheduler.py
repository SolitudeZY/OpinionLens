# -*- coding: utf-8 -*-
"""
scheduler.py — 定时采集（服务端调度，进程常驻才有意义）

为什么放在 sidecar 里而不是 Windows 计划任务：

* 计划任务要另开一个「无界面跑一次」的入口，等于把 sidecar 的编排、账号池、报告队列
  再实现一遍；而托盘常驻之后 sidecar 本来就在跑，进程内调度是零额外成本。
* 计划任务的触发和应用的健康状态是两套东西（用户手动停掉应用时计划任务照跑），
  进程内调度天然跟着应用生死走——更符合「我的工具在后台帮我盯着」的预期。

设计取舍：

* **单线程串行**：同一时刻只跑一个定时任务。采集本身就是重活，并发只会更容易触发风控。
* **错过就不补**：应用关了两天再打开，不会把两天的任务一次性堆出来跑。
  超过 ``MAX_CATCHUP_SECONDS`` 的过期任务直接跳到下一次，并在 ``last_error`` 里留痕。
* **不抢用户**：手动采集正在跑时，定时任务这一轮直接跳过（``BUSY``），下一分钟再试也行、等下一次也行。
* **只做采集 + 出报告**，不做「跑完自动发通知」——报告生成本身已经会走事件总线推通知。
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import uuid
from datetime import datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Sequence

log = logging.getLogger("sidecar.scheduler")

TICK_SECONDS = 20.0
# 超过这个时长的「过期任务」不再补跑（应用关机一整晚，早上打开不该突然跑一次凌晨三点的任务）
MAX_CATCHUP_SECONDS = 6 * 3600
RUN_POLL_SECONDS = 5.0
RUN_MAX_WAIT_SECONDS = 3 * 3600

_HHMM_RE = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")
_TERMINAL_RUN_STATUSES = ("done", "failed", "cancelled")


class ScheduleError(ValueError):
    """调度参数不合法（API 层转 400）。"""


def parse_hhmm(value: Any) -> str:
    text = str(value or "").strip()
    if not _HHMM_RE.match(text):
        raise ScheduleError("时间必须是 HH:MM（24 小时制）")
    hour, minute = text.split(":")
    return f"{int(hour):02d}:{int(minute):02d}"


def parse_weekdays(value: Any) -> List[int]:
    """接受 ``[1,3,5]`` / ``"1,3,5"``；0=周一 … 6=周日（与 datetime.weekday() 对齐）。"""
    if value is None or value == "":
        return [0, 1, 2, 3, 4, 5, 6]
    if isinstance(value, str):
        raw = [item for item in re.split(r"[,，\s]+", value) if item]
    elif isinstance(value, (list, tuple, set)):
        raw = list(value)
    else:
        raise ScheduleError("weekdays 必须是数组或逗号分隔字符串")
    days: List[int] = []
    for item in raw:
        try:
            day = int(item)
        except (TypeError, ValueError):
            raise ScheduleError(f"weekdays 含非法值：{item!r}") from None
        if day < 0 or day > 6:
            raise ScheduleError("weekdays 取值需在 0–6（0=周一）")
        if day not in days:
            days.append(day)
    if not days:
        raise ScheduleError("weekdays 不能为空")
    return sorted(days)


def next_occurrence(hhmm: str, weekdays: Sequence[int], now: Optional[float] = None) -> int:
    """下一次触发的 epoch 秒（严格大于 now）。逐日试探，最多找 8 天。"""
    hour, minute = (int(part) for part in hhmm.split(":"))
    base = datetime.fromtimestamp(now if now is not None else time.time())
    allowed = set(int(day) for day in weekdays)
    for offset in range(0, 8):
        day = (base + timedelta(days=offset)).date()
        if day.weekday() not in allowed:
            continue
        candidate = datetime(day.year, day.month, day.day, hour, minute)
        stamp = int(candidate.timestamp())
        if stamp > int(base.timestamp()):
            return stamp
    # 理论上走不到（8 天内必然命中一周内的某天）
    return int((base + timedelta(days=1)).timestamp())


def _normalize_str_list(value: Any, label: str, limit: int = 20) -> List[str]:
    if value is None:
        return []
    if isinstance(value, str):
        items = [part for part in re.split(r"[,，\s]+", value) if part]
    elif isinstance(value, (list, tuple)):
        items = [str(item) for item in value]
    else:
        raise ScheduleError(f"{label} 必须是数组或逗号分隔字符串")
    result: List[str] = []
    for item in items:
        token = item.strip()
        if token and token not in result:
            result.append(token[:60])
    if len(result) > limit:
        raise ScheduleError(f"{label} 最多 {limit} 个")
    return result


class ScheduleService:
    """定时任务的内存态 + 后台线程 + CRUD。

    ``run_creator`` / ``run_getter`` / ``report_creator`` 由 main.py 注入（避免与
    EngineService / ReportManager 形成 import 环）。
    """

    def __init__(
        self,
        state: Any,
        *,
        run_creator: Callable[[Dict[str, Any]], Dict[str, Any]],
        run_getter: Callable[[str], Dict[str, Any]],
        report_creator: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.state = state
        self._run_creator = run_creator
        self._run_getter = run_getter
        self._report_creator = report_creator
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._executing = ""  # 正在执行的 job_id（空=空闲）

    # -- 生命周期 --------------------------------------------------------
    def start(self) -> None:
        if self._thread is not None:
            return
        self._ensure_next_runs()
        self._thread = threading.Thread(target=self._loop, name="schedule-worker", daemon=True)
        self._thread.start()
        log.info("[schedule] 调度线程已启动（tick=%.0fs）", TICK_SECONDS)

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=3.0)
        self._thread = None

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self._tick()
            except Exception:  # noqa: BLE001 - 调度线程不允许退出
                log.exception("[schedule] tick 异常（已忽略，继续运行）")
            self._wake.wait(TICK_SECONDS)
            self._wake.clear()

    def _ensure_next_runs(self) -> None:
        """启动时补齐 next_run_ts（首次建表 / 系统时间跳变后都能自愈）。"""
        now = int(time.time())
        for row in self.state.query("SELECT * FROM schedule_jobs"):
            if int(row.get("next_run_ts") or 0) > 0:
                continue
            stamp = next_occurrence(
                str(row["time_hhmm"]), parse_weekdays(row["weekdays"]), now
            )
            self.state.execute(
                "UPDATE schedule_jobs SET next_run_ts = ?, updated_at = ? WHERE job_id = ?",
                (stamp, now, row["job_id"]),
            )

    # -- CRUD ------------------------------------------------------------
    def _row_to_job(self, row: Dict[str, Any]) -> Dict[str, Any]:
        def _json_list(raw: Any) -> List[str]:
            try:
                value = json.loads(raw or "[]")
            except (TypeError, ValueError):
                return []
            return [str(item) for item in value] if isinstance(value, list) else []

        return {
            "job_id": str(row["job_id"]),
            "name": row.get("name") or "",
            "enabled": bool(row.get("enabled")),
            "time": str(row.get("time_hhmm") or ""),
            "weekdays": parse_weekdays(row.get("weekdays")),
            "keywords": _json_list(row.get("keywords_json")),
            "platforms": _json_list(row.get("platforms_json")),
            "max_notes": int(row.get("max_notes") or 0),
            "comments": bool(row.get("comments")),
            "max_comments": int(row.get("max_comments") or 0),
            "make_report": bool(row.get("make_report")),
            "report_days": int(row.get("report_days") or 1),
            "next_run_at": int(row.get("next_run_ts") or 0),
            "last_run_at": int(row.get("last_run_ts") or 0),
            "last_run_id": row.get("last_run_id") or "",
            "last_status": row.get("last_status") or "",
            "last_error": row.get("last_error") or "",
            "running": self._executing == str(row["job_id"]),
        }

    def list_jobs(self) -> Dict[str, Any]:
        rows = self.state.query("SELECT * FROM schedule_jobs ORDER BY time_hhmm ASC, created_at ASC")
        return {
            "jobs": [self._row_to_job(row) for row in rows],
            "executing": self._executing,
            "now": int(time.time()),
        }

    def get_job(self, job_id: str) -> Dict[str, Any]:
        rows = self.state.query("SELECT * FROM schedule_jobs WHERE job_id = ?", (str(job_id),))
        if not rows:
            raise ScheduleError("定时任务不存在")
        return self._row_to_job(rows[0])

    def create_job(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        payload = payload if isinstance(payload, dict) else {}
        hhmm = parse_hhmm(payload.get("time"))
        weekdays = parse_weekdays(payload.get("weekdays"))
        keywords = _normalize_str_list(payload.get("keywords"), "keywords", 20)
        platforms = _normalize_str_list(payload.get("platforms"), "platforms", 7)
        if not keywords:
            raise ScheduleError("keywords 不能为空")
        if not platforms:
            raise ScheduleError("platforms 不能为空")
        max_notes = _clamp_int(payload.get("max_notes"), 15, 1, 1000)
        comments = bool(payload.get("comments", True))
        max_comments = _clamp_int(payload.get("max_comments"), 20, 0, 1000) if comments else 0
        make_report = bool(payload.get("make_report", True))
        report_days = _clamp_int(payload.get("report_days"), 1, 1, 30)
        now = int(time.time())
        job_id = f"sch_{uuid.uuid4().hex[:12]}"
        self.state.execute(
            "INSERT INTO schedule_jobs(job_id, name, enabled, time_hhmm, weekdays, keywords_json, "
            "platforms_json, max_notes, comments, max_comments, make_report, report_days, "
            "next_run_ts, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                job_id,
                str(payload.get("name") or "")[:60],
                1 if payload.get("enabled", True) else 0,
                hhmm,
                ",".join(str(day) for day in weekdays),
                json.dumps(keywords, ensure_ascii=False),
                json.dumps(platforms, ensure_ascii=False),
                max_notes,
                1 if comments else 0,
                max_comments,
                1 if make_report else 0,
                report_days,
                next_occurrence(hhmm, weekdays, now),
                now,
                now,
            ),
        )
        log.info("[schedule] 新建定时任务 %s（%s）", job_id, hhmm)
        return self.get_job(job_id)

    def update_job(self, job_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        current = self.get_job(job_id)
        payload = payload if isinstance(payload, dict) else {}
        merged = dict(current)
        for key in (
            "name", "time", "weekdays", "keywords", "platforms", "max_notes",
            "comments", "max_comments", "make_report", "report_days", "enabled",
        ):
            if key in payload:
                merged[key] = payload[key]
        hhmm = parse_hhmm(merged.get("time"))
        weekdays = parse_weekdays(merged.get("weekdays"))
        keywords = _normalize_str_list(merged.get("keywords"), "keywords", 20)
        platforms = _normalize_str_list(merged.get("platforms"), "platforms", 7)
        if not keywords or not platforms:
            raise ScheduleError("keywords / platforms 不能为空")
        comments = bool(merged.get("comments"))
        now = int(time.time())
        next_run = next_occurrence(hhmm, weekdays, now)
        self.state.execute(
            "UPDATE schedule_jobs SET name=?, enabled=?, time_hhmm=?, weekdays=?, keywords_json=?, "
            "platforms_json=?, max_notes=?, comments=?, max_comments=?, make_report=?, report_days=?, "
            "next_run_ts=?, updated_at=? WHERE job_id=?",
            (
                str(merged.get("name") or "")[:60],
                1 if merged.get("enabled") else 0,
                hhmm,
                ",".join(str(day) for day in weekdays),
                json.dumps(keywords, ensure_ascii=False),
                json.dumps(platforms, ensure_ascii=False),
                _clamp_int(merged.get("max_notes"), 15, 1, 1000),
                1 if comments else 0,
                _clamp_int(merged.get("max_comments"), 20, 0, 1000) if comments else 0,
                1 if merged.get("make_report") else 0,
                _clamp_int(merged.get("report_days"), 1, 1, 30),
                next_run,
                now,
                str(job_id),
            ),
        )
        return self.get_job(job_id)

    def delete_job(self, job_id: str) -> Dict[str, Any]:
        removed = self.state.execute("DELETE FROM schedule_jobs WHERE job_id = ?", (str(job_id),))
        return {"deleted": int(removed or 0)}

    def run_now(self, job_id: str) -> Dict[str, Any]:
        """手动触发一次（不影响既定的下一次计划）。"""
        self.get_job(job_id)
        if self._executing:
            raise ScheduleError("已有定时任务在跑，请稍后")
        threading.Thread(
            target=self._execute, args=(str(job_id),), name="schedule-run-now", daemon=True
        ).start()
        return {"ok": True, "job_id": str(job_id), "started": True}

    # -- 执行 ------------------------------------------------------------
    def _tick(self) -> None:
        if self._executing:
            return  # 上一轮还在跑，这轮直接跳过（串行，避免同时开多个采集）
        now = int(time.time())
        rows = self.state.query(
            "SELECT * FROM schedule_jobs WHERE enabled = 1 AND next_run_ts > 0 AND next_run_ts <= ? "
            "ORDER BY next_run_ts ASC",
            (now,),
        )
        if not rows:
            return
        row = rows[0]
        job_id = str(row["job_id"])
        due = int(row["next_run_ts"] or 0)
        hhmm = str(row["time_hhmm"])
        weekdays = parse_weekdays(row["weekdays"])
        late = now - due
        if late > MAX_CATCHUP_SECONDS:
            # 错过太久：不补跑，只把计划推到下一次，并留下痕迹
            self.state.execute(
                "UPDATE schedule_jobs SET next_run_ts=?, last_status=?, last_error=?, updated_at=? "
                "WHERE job_id=?",
                (
                    next_occurrence(hhmm, weekdays, now),
                    "missed",
                    f"错过触发时间 {late // 60} 分钟（超过 6 小时不补跑），已顺延到下一次",
                    now,
                    job_id,
                ),
            )
            log.warning("[schedule] 任务 %s 错过触发 %ss，不补跑", job_id, late)
            return
        # 先把计划推到下一次：即使执行线程崩了也不会每一 tick 都重跑
        self.state.execute(
            "UPDATE schedule_jobs SET next_run_ts=?, updated_at=? WHERE job_id=?",
            (next_occurrence(hhmm, weekdays, now), now, job_id),
        )
        self._execute(job_id, scheduled=True)

    def _execute(self, job_id: str, *, scheduled: bool = False) -> None:
        with self._lock:
            if self._executing:
                log.info("[schedule] 已有任务在执行（%s），跳过 %s", self._executing, job_id)
                return
            self._executing = job_id
        started = int(time.time())
        row: Dict[str, Any] = {}
        try:
            rows = self.state.query("SELECT * FROM schedule_jobs WHERE job_id = ?", (job_id,))
            if not rows:
                return
            row = rows[0]
            job = self._row_to_job(row)
            log.info(
                "[schedule] 开始执行 %s（%s，关键词=%s，平台=%s）",
                job_id, job["name"] or job["time"], job["keywords"], job["platforms"],
            )
            params = {
                "keywords": job["keywords"],
                "platforms": job["platforms"],
                "max_notes": job["max_notes"],
                "comments": job["comments"],
                "max_comments": job["max_comments"],
                "name": job["name"] or f"定时采集 {job['time']}",
            }
            created = self._run_creator(params)
            run_id = str((created or {}).get("run_id") or "")
            self._store_result(job_id, last_run_id=run_id, last_run_ts=started, last_status="running", last_error="")
            status = self._wait_run(run_id)
            if status in ("failed", "cancelled"):
                self._store_result(
                    job_id, last_status=str(status), last_run_id=run_id,
                    last_error=f"采集{('失败' if status == 'failed' else '被取消')}（run={run_id}）",
                )
                return
            message = ""
            if job["make_report"] and self._report_creator is not None:
                message = self._create_report(job)
            self._store_result(job_id, last_status="done", last_run_id=run_id, last_error=message)
        except Exception as exc:  # noqa: BLE001 - 单个任务失败不能拖垮调度线程
            code = type(exc).__name__
            detail = str(getattr(exc, "message", "") or exc)[:200]
            log.warning("[schedule] 任务 %s 执行失败：%s %s", job_id, code, detail)
            self._store_result(job_id, last_status="failed", last_error=f"{code}: {detail}")
        finally:
            with self._lock:
                if self._executing == job_id:
                    self._executing = ""

    def _store_result(self, job_id: str, **fields: Any) -> None:
        if not fields:
            return
        columns = ", ".join(f"{key}=?" for key in fields)
        values = list(fields.values()) + [int(time.time()), str(job_id)]
        try:
            self.state.execute(
                f"UPDATE schedule_jobs SET {columns}, updated_at=? WHERE job_id=?", tuple(values)
            )
        except Exception:  # noqa: BLE001
            log.warning("[schedule] 回写任务状态失败：%s", job_id)

    def _wait_run(self, run_id: str) -> str:
        """轮询采集任务直到终态；超时按失败处理（不让调度线程无限等）。"""
        if not run_id:
            return "failed"
        deadline = time.time() + RUN_MAX_WAIT_SECONDS
        while time.time() < deadline:
            if self._stop.is_set():
                return "cancelled"
            try:
                detail = self._run_getter(run_id) or {}
            except Exception:  # noqa: BLE001
                detail = {}
            status = str(detail.get("status") or "")
            if status in _TERMINAL_RUN_STATUSES:
                return status
            time.sleep(RUN_POLL_SECONDS)
        return "failed"

    def _create_report(self, job: Dict[str, Any]) -> str:
        """跑完顺手出一份报告；失败只记在 last_error，不把整次任务判为失败。"""
        if self._report_creator is None:
            return ""
        days = max(1, int(job.get("report_days") or 1))
        today = datetime.now()
        window_end = today.strftime("%Y-%m-%d")
        window_start = (today - timedelta(days=days - 1)).strftime("%Y-%m-%d")
        try:
            self._report_creator(
                {
                    "window_start": window_start,
                    "window_end": window_end,
                    "keywords": job["keywords"],
                    "platforms": job["platforms"],
                }
            )
            return ""
        except Exception as exc:  # noqa: BLE001
            detail = str(getattr(exc, "message", "") or exc)[:160]
            log.warning("[schedule] 报告生成失败：%s", detail)
            return f"采集完成，但报告生成失败：{detail}"


def _clamp_int(value: Any, default: int, low: int, high: int) -> int:
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return default
    return max(low, min(high, number))


__all__ = [
    "MAX_CATCHUP_SECONDS",
    "ScheduleError",
    "ScheduleService",
    "TICK_SECONDS",
    "next_occurrence",
    "parse_hhmm",
    "parse_weekdays",
]
