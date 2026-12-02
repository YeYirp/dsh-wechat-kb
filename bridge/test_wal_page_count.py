"""WAL 合并后页数写错的回归测试（不连接微信、不启动桥接）。

上游 wechatauto 的 _merge_wal 把 SQLite 头里的「数据库页数」写成了文件大小
换算出的页数，导致随后的 PRAGMA quick_check 报 never used，整份合并结果被丢弃，
桥接只能退回「仅主库快照」，读不到 WAL 里最新的消息。
wechat_bridge._patch_wal_page_count() 在运行时把这个函数换掉。

这里用一个最小桩模块冒充 wechatauto.db（只要 PAGE_SZ、_decrypt_page、WeChatDB），
补丁代码一个字都不改地跑起来 —— 加密在 _decrypt_page 处就隔离掉了，
要验的只有「页数怎么写」和「返回几帧」。所以本测试不需要 cryptography、
不需要 pywin32，也不需要装过微信。
"""
import os
import shutil
import sqlite3
import struct
import sys
import tempfile
import types

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PAGE = 4096
WAL_HDR = 32
WAL_FRAME = 4120


def _装桩():
    """在 import wechat_bridge 之前把 wechatauto 换成桩。"""
    wechatauto = types.ModuleType("wechatauto")
    wdb = types.ModuleType("wechatauto.db")
    wdb.PAGE_SZ = PAGE
    wdb._decrypt_page = lambda key, page, pgno: page  # 本测试不碰加密

    class WeChatDB:
        WAL_HEADER_SZ = WAL_HDR
        WAL_FRAME_SZ = WAL_FRAME

        def _merge_wal(self, dst, wal_path, key, from_frame):  # 待补丁替换
            raise AssertionError("补丁没打上")

    wdb.WeChatDB = WeChatDB
    wechatauto.db = wdb
    sys.modules["wechatauto"] = wechatauto
    sys.modules["wechatauto.db"] = wdb
    return wdb, WeChatDB


def 页数(path):
    with open(path, "rb") as f:
        return struct.unpack(">I", f.read(PAGE)[28:32])[0]


def quick_check(path):
    conn = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        return [str(row[0]) for row in conn.execute("PRAGMA quick_check").fetchall()]
    finally:
        conn.close()


def 造库(work):
    """造一个真 SQLite 库，再把文件补零撑大，复现「文件页数 >> 逻辑页数」。

    本机实测的微信库就是这样：解密出来 30MB（7680 页），逻辑只有 110 页。
    """
    db = os.path.join(work, "main.db")
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE msg(id INTEGER PRIMARY KEY, body TEXT)")
    conn.executemany(
        "INSERT INTO msg(body) VALUES (?)", [("old-%d" % i,) for i in range(200)]
    )
    conn.commit()
    conn.close()
    with sqlite3.connect(db) as c:
        c.execute("PRAGMA journal_mode=DELETE")
    逻辑 = 页数(db)
    with open(db, "r+b") as f:
        f.seek(40 * PAGE - 1)
        f.write(b"\x00")
    return db, 逻辑, (os.path.getsize(db) + PAGE - 1) // PAGE


def 造wal(db):
    """两帧：一帧当世代（覆盖第 2 页），一帧旧世代（salt 不同，必须跳过）。"""
    with open(db, "rb") as f:
        page2 = f.read(2 * PAGE)[PAGE : 2 * PAGE]
    salt = b"\xaa" * 8
    wal = db + "-wal"
    with open(wal, "wb") as w:
        w.write(b"\x37\x7f\x06\x82" + b"\x00" * 12 + salt + b"\x00" * 8)
        w.write(struct.pack(">I", 2) + b"\x00" * 4 + salt + b"\x00" * 8)
        w.write(page2)
        w.write(struct.pack(">I", 3) + b"\x00" * 4 + b"\xbb" * 8 + b"\x00" * 8)
        w.write(page2)
    return wal


def 上游旧实现(self, dst, wal_path, key, from_frame):
    """照抄 wechatauto/db.py:1628 的 _merge_wal，只作对照用。"""
    out = open(dst, "r+b")
    try:
        max_pgno = 0
        last = from_frame
        with open(wal_path, "rb") as w:
            wal_salt = w.read(WAL_HDR)[16:24]
            n = (os.path.getsize(wal_path) - WAL_HDR) // WAL_FRAME
            for i in range(from_frame, n):
                w.seek(WAL_HDR + i * WAL_FRAME)
                hdr = w.read(24)
                page = w.read(PAGE)
                if len(page) < PAGE:
                    break
                pgno = struct.unpack(">I", hdr[:4])[0]
                last = i + 1  # 扫过就算，salt 不匹配也算
                if hdr[8:16] != wal_salt:
                    continue
                out.seek((pgno - 1) * PAGE)
                out.write(page)
                max_pgno = max(max_pgno, pgno)
        out.flush()
        db_pages = (os.path.getsize(dst) + PAGE - 1) // PAGE
        out.seek(0)
        page1 = out.read(PAGE)
        hdr_pages = struct.unpack(">I", page1[28:32])[0]
        new_pages = max(hdr_pages, max_pgno, db_pages)  # ← bug 在这行
        if new_pages != hdr_pages:
            out.seek(0)
            out.write(page1[:28] + struct.pack(">I", new_pages) + page1[32:])
        out.flush()
    finally:
        out.close()
    return last


def test_wal_页数补丁():
    wdb, 桩类 = _装桩()
    from wechat_bridge import _patch_wal_page_count

    work = tempfile.mkdtemp(prefix="walfix-")
    try:
        db, 逻辑页数, 文件页数 = 造库(work)
        wal = 造wal(db)
        assert 文件页数 > 逻辑页数, "测试前提没成立：文件页数应远大于逻辑页数"

        # 旧实现：页数被写成文件页数，quick_check 失败 → 上游把整份合并丢弃
        旧 = os.path.join(work, "old.db")
        shutil.copyfile(db, 旧)
        返回旧 = 上游旧实现(桩类(), 旧, wal, b"k" * 32, 0)
        报告旧 = quick_check(旧)
        assert 页数(旧) == 文件页数, "旧实现应把页数写成 %d，实际 %d" % (文件页数, 页数(旧))
        assert any("never used" in x for x in 报告旧), "旧实现应报 never used，实际 %r" % 报告旧
        assert 返回旧 == 2, "旧实现返回扫过的帧数 2，实际 %r" % 返回旧

        # 补丁后：页数保持逻辑页数，quick_check 通过，WAL 数据真的合进去了
        assert _patch_wal_page_count() is True
        assert _patch_wal_page_count() is True, "重复调用应幂等"
        新 = os.path.join(work, "new.db")
        shutil.copyfile(db, 新)
        返回新 = wdb.WeChatDB._merge_wal(桩类(), 新, wal, b"k" * 32, 0)
        报告新 = quick_check(新)
        assert 报告新 == ["ok"], "补丁后应通过 quick_check，实际 %r" % 报告新
        assert 页数(新) == 逻辑页数, "页数应为 %d，实际 %d" % (逻辑页数, 页数(新))
        assert 返回新 == 1, "只有 1 帧 salt 匹配，应返回实际应用的 1 帧，实际 %r" % 返回新

        conn = sqlite3.connect("file:%s?mode=ro" % 新, uri=True)
        try:
            行数 = conn.execute("SELECT count(*) FROM msg").fetchone()[0]
        finally:
            conn.close()
        assert 行数 == 200, "合并后应能正常读表，实际 %r 行" % 行数
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    test_wal_页数补丁()
    print("wal page count tests: 1 passed")
