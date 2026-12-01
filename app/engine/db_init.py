# -*- coding: utf-8 -*-
"""数据库建表的跨进程串行化。

背景（0.7.0 平台并行引入的缺陷）：
    MediaCrawler 的 ``database.db.init_db()`` 会 ``Base.metadata.create_all``，
    一次性创建**所有平台**的表。串行采集时每个子进程先后建表没问题；改为平台并行后，
    N 个 engine 子进程会同时对同一个 sqlite 文件执行 create_all：

        P1: 反射 -> bilibili_video 不存在 -> CREATE TABLE ...
        P2: 反射 -> bilibili_video 不存在 -> CREATE TABLE ...  -> OperationalError: table bilibili_video already exists

    于是「抖音」进程报的是「bilibili_video already exists」——表名和平台对不上，
    正是这个竞态的特征。create_all 在事务里中断时，后面的表可能还没建。

处理方式：
    1. **跨进程互斥**：以数据库文件为界（``<db>.init.lock``）加内核级文件锁，
       同机多进程串行进入建表；进程崩溃时锁由操作系统自动释放，不会留死锁。
    2. **幂等重试**：即便罕见地漏过互斥（例如锁超时降级），
       重试 create_all 会重新反射、跳过已存在的表并补齐剩下的表，最终收敛。

两种措施都不改上游源码，也不改变建表语义。
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from pathlib import Path
from typing import Any, Dict, Optional

log = logging.getLogger("engine.db_init")

__all__ = ["InitLock", "DbInitResult", "init_db_once", "is_already_exists_error"]

# 单次等待上限：并行平台数 × 首建表耗时通常 < 2s，30s 只为兜住极慢磁盘
DEFAULT_TIMEOUT_S = 30.0
DEFAULT_RETRIES = 4
ALREADY_EXISTS_MARKERS = ("already exists", "duplicate table")


class DbInitResult(dict):
    """``init_db_once`` 的返回值：``{locked, waited_s, retries}``，便于自测断言。"""

    @property
    def locked(self) -> bool:
        return bool(self.get("locked"))

    @property
    def waited_s(self) -> float:
        return float(self.get("waited_s") or 0.0)

    @property
    def retries(self) -> int:
        return int(self.get("retries") or 0)


def is_already_exists_error(exc: BaseException) -> bool:
    """判断异常是否为「表已存在」竞态（sqlite3 / sqlalchemy 的措辞都覆盖）。"""
    text = str(exc).lower()
    return any(marker in text for marker in ALREADY_EXISTS_MARKERS)


def tune_sqlite(db_path: str | Path) -> Dict[str, Any]:
    """把 sqlite 调到适合「多进程并发写」的模式（一次性、幂等）。

    - ``journal_mode=WAL``：读写不互相阻塞，显著的减少并行采集时的 ``database is locked``；
    - ``synchronous=NORMAL``：WAL 下的推荐搭配，崩溃安全性与性能的平衡点；
    - ``busy_timeout``：本连接内的等待上限（文件级 WAL 是持久设置，busy_timeout 不是）。

    失败只记日志，不影响建表结果。
    """
    info: Dict[str, Any] = {}
    try:
        import sqlite3

        conn = sqlite3.connect(str(db_path), timeout=10.0)
        try:
            info["journal_mode"] = str(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0]).lower()
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=15000")
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - 调优失败不影响主流程
        log.warning("db_init: sqlite 调优失败（继续使用默认模式）", exc_info=True)
    return info



class InitLock:
    """基于目标文件的跨进程排他锁（Windows: ``msvcrt.locking``；POSIX: ``fcntl.flock``）。

    - 锁粒度是「一个锁文件」，锁文件固定放在数据库旁边，因此同一 DB 的所有进程天然互斥；
    - 获取失败不抛错，只返回 ``False``（调用方降级为「直接建表 + 重试」）；
    - 进程异常退出时内核释放锁，不会残留死锁。
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._fd: Optional[int] = None
        self._locked = False

    # ---- 平台差异 ------------------------------------------------
    def _open(self) -> Optional[int]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(self.path), os.O_RDWR | os.O_CREAT, 0o644)
        # msvcrt 锁要求锁区域存在：文件为空时先写 1 字节
        if os.fstat(fd).st_size == 0:
            try:
                os.write(fd, b"\0")
            except OSError:  # 只读文件系统等极端情况，忽略
                pass
        return fd

    def _try_lock(self, fd: int) -> bool:
        try:
            if os.name == "nt":
                import msvcrt

                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False

    def _unlock(self, fd: int) -> None:
        try:
            if os.name == "nt":
                import msvcrt

                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass

    # ---- 对外 ----------------------------------------------------
    def acquire_blocking(self, timeout: float = DEFAULT_TIMEOUT_S, poll: float = 0.02) -> float:
        """阻塞取锁，返回等待秒数；超时返回 ``-1``（调用方自行降级）。"""
        fd = self._open()
        if fd is None:
            return -1.0
        started = time.monotonic()
        deadline = started + max(0.0, float(timeout))
        while True:
            if self._try_lock(fd):
                self._fd = fd
                self._locked = True
                return time.monotonic() - started
            if time.monotonic() >= deadline:
                os.close(fd)
                return -1.0
            time.sleep(poll)

    def release(self) -> None:
        fd, self._fd = self._fd, None
        if fd is None:
            return
        if self._locked:
            self._unlock(fd)
            self._locked = False
        try:
            os.close(fd)
        except OSError:
            pass

    def __enter__(self) -> "InitLock":
        self.acquire_blocking()
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.release()


async def init_db_once(
    mc_db: Any,
    db_type: str = "sqlite",
    *,
    db_path: Optional[str | Path] = None,
    timeout: float = DEFAULT_TIMEOUT_S,
    retries: int = DEFAULT_RETRIES,
    on_wait: Optional[Any] = None,
) -> DbInitResult:
    """串行化执行 ``mc_db.init_db(db_type)``，并容忍「表已存在」竞态。

    参数：
        mc_db:    MediaCrawler 的 ``database.db`` 模块（只需有 ``async init_db``）。
        db_path:  sqlite 文件路径；给出时以 ``<db>.init.lock`` 做跨进程互斥。
        timeout:  等锁上限（秒）；超时后降级为「直接建表 + 重试」。
        retries:  「表已存在」时的最大重试次数。
        on_wait:  回调 ``(waited_s) -> None``；等锁超过 0.3s 时调用，用于给 UI 发进度。
    """
    result = DbInitResult(locked=False, waited_s=0.0, retries=0)
    lock: Optional[InitLock] = None
    if db_path:
        lock = InitLock(Path(str(db_path) + ".init.lock"))
        waited = await asyncio.to_thread(lock.acquire_blocking, timeout)
        result["waited_s"] = round(waited, 3) if waited >= 0 else round(timeout, 3)
        result["locked"] = waited >= 0
        if waited < 0:
            log.warning("db_init: 等锁超时（%.1fs），降级为直接建表 + 重试", timeout)
            lock = None  # 已自行关闭 fd
        elif waited > 0.3:
            log.info("db_init: 等待其他进程建表 %.2fs", waited)
            if on_wait is not None:
                try:
                    on_wait(waited)
                except Exception:  # noqa: BLE001 - 进度回调失败不影响建表
                    log.debug("db_init: on_wait 回调异常", exc_info=True)

    try:
        attempt = 0
        while True:
            try:
                await mc_db.init_db(db_type)
                break
            except Exception as exc:  # noqa: BLE001 - 只对「表已存在」重试，其余原样抛出
                if not is_already_exists_error(exc) or attempt >= retries:
                    raise
                attempt += 1
                result["retries"] = attempt
                delay = 0.15 * (2 ** (attempt - 1))
                log.warning(
                    "db_init: 建表竞态（第 %d 次重试，%.2fs 后）：%s",
                    attempt,
                    delay,
                    str(exc).splitlines()[0][:160],
                )
                await asyncio.sleep(delay)
        # 建表成功后一次性调优（锁内执行，避免多进程互相改 PRAGMA）
        if db_type == "sqlite" and db_path:
            result["sqlite"] = tune_sqlite(db_path)
        return result
    finally:
        if lock is not None:
            lock.release()
