# -*- coding: utf-8 -*-
"""``init_db_once`` 的离线单测：不需要 MediaCrawler，只用标准库 sqlite3。

被测问题（0.7.0 平台并行引入）：
    多个 engine 子进程同时对同一个 sqlite 文件 ``create_all``，SQLAlchemy 的
    ``checkfirst=True`` 是先反射再建表，两个进程都看到「不存在」就会有一个撞
    ``table xxx already exists``，并让整个建表中断（后续表可能没建）。

本文件验证两层防护：
    1. 跨进程文件锁：4 个进程并发建表，全部成功且只建一次；
    2. 幂等重试：锁失效（模拟）时，「表已存在」被识别并重试到收敛。

用法：
    python tests/python/test_db_init.py
"""

from __future__ import annotations

import asyncio
import os
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
from pathlib import Path
from typing import Any, List

ROOT = Path(__file__).resolve().parents[2]
ENGINE_DIR = ROOT / "app" / "engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from db_init import InitLock, init_db_once, is_already_exists_error  # noqa: E402

CHECKS: List[tuple] = []
FAILED: List[tuple] = []

TABLES = ["xhs_note", "douyin_aweme", "bilibili_video", "kuaishou_video", "weibo_note"]


def check(name: str, ok: bool, detail: str = "") -> bool:
    CHECKS.append((name, bool(ok)))
    if not ok:
        FAILED.append((name, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  |  {detail}" if detail else ""))
    return bool(ok)


class FakeMcDb:
    """复刻 SQLAlchemy ``create_all(checkfirst=True)`` 的竞态形状。

    - 先反射（读 sqlite_master），再对缺失的表逐条 CREATE；
    - 建表期间故意 sleep 一小段，放大并发窗口。
    """

    def __init__(self, db_path: Path, delay: float = 0.02, tables: List[str] | None = None) -> None:
        self.db_path = Path(db_path)
        self.delay = delay
        self.tables = list(tables or TABLES)
        self.calls = 0

    async def init_db(self, db_type: str = "sqlite") -> None:
        self.calls += 1
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        try:
            existing = {
                row[0]
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            missing = [t for t in self.tables if t not in existing]
            for name in missing:
                await asyncio.sleep(self.delay)  # 放大竞态窗口
                conn.execute(f'CREATE TABLE "{name}" (id INTEGER PRIMARY KEY, payload TEXT)')
                conn.commit()
        finally:
            conn.close()


def _make_db(tmp: Path) -> Path:
    return tmp / "crawler" / "media_crawler.db"


def test_lock_is_exclusive(tmp: Path) -> None:
    print("\n--- 1. 文件锁互斥 ---")
    lock_path = tmp / "crawler" / "mutex.lock"
    first = InitLock(lock_path)
    second = InitLock(lock_path)
    waited = first.acquire_blocking(timeout=2.0)
    check("首个锁立即拿到（等待≈0）", 0 <= waited < 0.5, f"waited={waited:.3f}s")
    blocked = second.acquire_blocking(timeout=0.2)
    check("第二个锁在 0.2s 内拿不到（超时返回 -1）", blocked < 0, f"waited={blocked}")
    first.release()
    after = second.acquire_blocking(timeout=2.0)
    check("释放后第二个锁立即拿到", 0 <= after < 0.5, f"waited={after:.3f}s")
    second.release()


def test_serialized_init(tmp: Path) -> None:
    print("\n--- 2. 串行化建表（单进程内并发协程）---")
    db = _make_db(tmp)
    db.parent.mkdir(parents=True, exist_ok=True)
    fake = FakeMcDb(db, delay=0.02)

    async def main() -> None:
        await asyncio.gather(*[init_db_once(fake, "sqlite", db_path=db) for _ in range(4)])

    asyncio.run(main())
    conn = sqlite3.connect(str(db))
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    finally:
        conn.close()
    check("4 个并发任务后表齐全", set(TABLES) <= tables, str(sorted(tables)))
    check("建表调用被串行化（后到者等待，不重复创建）", fake.calls == 4, f"calls={fake.calls}")


CHILD_SCRIPT = textwrap.dedent(
    """
    import asyncio, sys
    from pathlib import Path
    sys.path.insert(0, sys.argv[1])
    from db_init import init_db_once
    from test_db_init import FakeMcDb  # 复用同一份假实现

    async def main():
        db = Path(sys.argv[2])
        fake = FakeMcDb(db, delay=0.05)
        res = await init_db_once(fake, "sqlite", db_path=db, timeout=20.0)
        print(f"OK locked={res['locked']} waited={res['waited_s']} retries={res['retries']}")

    asyncio.run(main())
    """
)


def test_multiprocess(tmp: Path) -> None:
    print("\n--- 3. 多进程并发建表（真实竞态场景）---")
    db = _make_db(tmp / "mp")
    db.parent.mkdir(parents=True, exist_ok=True)
    script = tmp / "child.py"
    script.write_text(CHILD_SCRIPT, encoding="utf-8")
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT / "tests" / "python")  # 让子进程 import test_db_init.FakeMcDb

    started = time.monotonic()
    procs = [
        subprocess.Popen(
            [sys.executable, str(script), str(ENGINE_DIR), str(db)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
        )
        for _ in range(4)
    ]
    outs = [(p.wait(timeout=120), (p.stdout.read() if p.stdout else "")) for p in procs]
    elapsed = time.monotonic() - started

    bad = [(code, out) for code, out in outs if code != 0]
    check("4 个进程全部退出码 0（无 already exists 异常）", not bad, str(bad[:1]))
    check(
        "所有子进程都成功建表（输出含 OK）",
        all("OK " in out for _code, out in outs),
        " / ".join(out.strip().splitlines()[-1] for _c, out in outs),
    )
    conn = sqlite3.connect(str(db))
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    finally:
        conn.close()
    check("多进程后表齐全且无重复", set(TABLES) <= tables, f"{len(tables)} 张 · {elapsed:.1f}s")


def test_retry_on_already_exists(tmp: Path) -> None:
    print("\n--- 4. 「表已存在」幂等重试（锁降级时的兜底）---")
    db = _make_db(tmp / "retry")
    db.parent.mkdir(parents=True, exist_ok=True)

    class FlakyDb:
        def __init__(self) -> None:
            self.calls = 0

        async def init_db(self, db_type: str = "sqlite") -> None:
            self.calls += 1
            if self.calls < 3:
                raise RuntimeError(
                    "(sqlite3.OperationalError) table bilibili_video already exists "
                    "[SQL: CREATE TABLE bilibili_video (...)]"
                )

    flaky = FlakyDb()
    res = asyncio.run(init_db_once(flaky, "sqlite", db_path=db, retries=4))
    check("连续两次「already exists」后成功", flaky.calls == 3, f"calls={flaky.calls}")
    check("返回值带重试次数", res.get("retries") == 2, str(dict(res)))

    class HardFail:
        async def init_db(self, db_type: str = "sqlite") -> None:
            raise RuntimeError("disk I/O error")

    raised = False
    try:
        asyncio.run(init_db_once(HardFail(), "sqlite", db_path=db, retries=3))
    except RuntimeError as exc:
        raised = "disk I/O" in str(exc)
    check("非竞态错误不重试、原样抛出", raised)


def test_error_classifier() -> None:
    print("\n--- 5. 竞态错误识别 ---")
    check(
        "识别 sqlalchemy/sqlite3 的 already exists",
        is_already_exists_error(RuntimeError("(sqlite3.OperationalError) table x already exists")),
    )
    check("识别 MySQL 的 duplicate table", is_already_exists_error(RuntimeError("(1050) duplicate table")))
    check("不误判普通错误", not is_already_exists_error(RuntimeError("database is locked")))


def main() -> int:
    print("db_init 单测（离线，仅标准库）")
    with tempfile.TemporaryDirectory(prefix="dbinit_") as raw:
        tmp = Path(raw)
        for test in (
            lambda: test_lock_is_exclusive(tmp),
            lambda: test_serialized_init(tmp),
            lambda: test_multiprocess(tmp),
            lambda: test_retry_on_already_exists(tmp),
            test_error_classifier,
        ):
            try:
                test()
            except Exception:  # noqa: BLE001 - 单测框架：异常记为失败
                import traceback

                traceback.print_exc()
                FAILED.append((getattr(test, "__name__", "case"), "unexpected exception"))

    passed = sum(1 for _name, ok in CHECKS if ok)
    total = len(CHECKS)
    print("\n" + "=" * 70)
    if FAILED:
        print(f"DB INIT SELFTEST: FAIL（{passed}/{total} 项通过；失败 {len(FAILED)}）")
        for name, detail in FAILED:
            print(f"  - {name}  {detail}")
        print("=" * 70)
        return 1
    print(f"DB INIT SELFTEST: PASS（{passed}/{total} 项通过）")
    print("=" * 70)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
