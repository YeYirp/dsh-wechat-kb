"""WAL 合并后页数写错的回归测试（不连接微信、不启动桥接）。

上游 wechatauto 的 _merge_wal 把 SQLite 头里的「数据库页数」写成了文件大小换算出的页数，
随后的 PRAGMA quick_check 会报 never used，整份合并结果被丢弃，桥接只能退回
「仅主库快照」，读不到 WAL 里最新的消息。wechat_bridge._patch_wal_page_count() 在运行时
把这个函数换掉。

这里用一个最小桩模块冒充 wechatauto.db（只要 PAGE_SZ、_decrypt_page、WeChatDB），
补丁代码原样跑起来 —— 加密在 _decrypt_page 处就隔离掉了，要验的只有
「页数怎么写」和「返回几帧」。不需要 cryptography、pywin32，也不需要装过微信。
"""
import os
import shutil
import sqlite3
import struct
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PAGE = 4096
WAL_HDR = 32
WAL_FRAME = 4120


def 装桩():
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
    """造一个真 SQLite 库，再把文件补零撑大，复现「文件页数 >> 逻辑页数」。"""
    db = os.path.join(work, "main.db")
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE msg(id INTEGER PRIMARY KEY, body TEXT)")
    conn.executemany("INSERT INTO msg(body) VALUES (?)", [("old-%d" % i,) for i in range(200)])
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
        page2 = f.read(2 * PAGE)[PAGE:2 * PAGE]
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
    """照抄上游 _merge_wal 的写法，只作对照用。"""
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
        new_pages = max(hdr_pages, max_pgno, db_pages)  # ← 上游的问题在这行
        if new_pages != hdr_pages:
            out.seek(0)
            out.write(page1[:28] + struct.pack(">I", new_pages) + page1[32:])
        out.flush()
    finally:
        out.close()
    return last


class WalPageCountTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.wdb, cls.桩类 = 装桩()
        from wechat_bridge import _patch_wal_page_count

        cls.补丁 = staticmethod(_patch_wal_page_count)

    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="walfix-")
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.db, self.逻辑页数, self.文件页数 = 造库(self.work)
        self.wal = 造wal(self.db)
        self.assertGreater(self.文件页数, self.逻辑页数, "测试前提没成立：文件页数应远大于逻辑页数")

    def test_上游旧实现把页数写成文件页数_导致整份合并被丢弃(self):
        旧 = os.path.join(self.work, "old.db")
        shutil.copyfile(self.db, 旧)
        返回 = 上游旧实现(self.桩类(), 旧, self.wal, b"k" * 32, 0)
        报告 = quick_check(旧)
        self.assertEqual(页数(旧), self.文件页数)
        self.assertTrue(any("never used" in x for x in 报告), "旧实现应报 never used，实际 %r" % 报告)
        self.assertEqual(返回, 2, "旧实现返回扫过的帧数 2")

    def test_补丁后页数保持逻辑页数_只应用同世代的帧(self):
        self.assertTrue(self.补丁())
        新 = os.path.join(self.work, "new.db")
        shutil.copyfile(self.db, 新)
        返回 = self.wdb.WeChatDB._merge_wal(self.桩类(), 新, self.wal, b"k" * 32, 0)
        self.assertEqual(quick_check(新), ["ok"])
        self.assertEqual(页数(新), self.逻辑页数)
        self.assertEqual(返回, 1, "只有 1 帧 salt 匹配，应返回实际应用的 1 帧")
        conn = sqlite3.connect("file:%s?mode=ro" % 新, uri=True)
        try:
            行数 = conn.execute("SELECT count(*) FROM msg").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(行数, 200, "合并后应能正常读表")

    def test_补丁重复调用是幂等的(self):
        self.assertTrue(self.补丁())
        self.assertTrue(self.补丁())


if __name__ == "__main__":
    unittest.main()
