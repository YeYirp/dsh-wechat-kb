"""压缩文本还原的自测（不连接微信、不启动桥接）。

用标准库 unittest 跑；本机没有 zstd 实现时，压缩帧那一条自动跳过，
其余几条照常验证明文、空值和损坏数据的行为。
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from wechat_bridge import _ZSTD_MAGIC, decode_wx_text, zstd_status  # noqa: E402


def 压缩(text):
    """优先用标准库 compression.zstd，其次用第三方 zstandard；都没有就返回 None。"""
    raw = text.encode("utf-8")
    try:
        from compression import zstd

        return zstd.compress(raw)
    except Exception:
        pass
    try:
        import zstandard

        return zstandard.ZstdCompressor().compress(raw)
    except Exception:
        return None


class DecodeWxTextTests(unittest.TestCase):
    def test_明文原样还原(self):
        self.assertEqual(decode_wx_text("你好".encode("utf-8")), "你好")

    def test_空值和空字节都回空串(self):
        self.assertEqual(decode_wx_text(b""), "")
        self.assertEqual(decode_wx_text(None), "")
        self.assertEqual(decode_wx_text(""), "")

    def test_非字节输入按字符串处理(self):
        self.assertEqual(decode_wx_text(123), "123")

    def test_损坏的压缩帧不抛异常(self):
        import wechat_bridge

        原日志 = wechat_bridge.log
        wechat_bridge.log = lambda *args: None
        try:
            坏帧 = _ZSTD_MAGIC + b"\x00\x01\x02\x03"
            self.assertIsInstance(decode_wx_text(坏帧), str)
        finally:
            wechat_bridge.log = 原日志

    def test_压缩帧能还原(self):
        text = "wxid_biswps9aw3hc22:\n@海阔天空\u2005回我消息"
        frame = 压缩(text)
        if frame is None:
            self.skipTest("本机没有可用的 zstd 实现：%s" % zstd_status())
        self.assertEqual(decode_wx_text(frame), text)

    def test_魔数常量(self):
        self.assertEqual(_ZSTD_MAGIC, b"\x28\xb5\x2f\xfd")


if __name__ == "__main__":
    unittest.main()
