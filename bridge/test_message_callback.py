"""真跑消息回调（不连微信、不联网、不读配置）。

做法：从 wechat_bridge.py 里用 AST 单独取出 on_message 这个函数，
配一份最小环境执行它 —— 要验的是「这条消息该不该转进 DSH、转发时带什么」。
"""
import ast
import html
from pathlib import Path
import re
import time
import traceback
import unittest
from types import SimpleNamespace


SOURCE = Path(__file__).with_name("wechat_bridge.py")
HELPERS = ("_归一化时段时刻", "_归一化群自动回复时段", "in_group_auto_reply_window")


class MessageCallbackTests(unittest.TestCase):
    def setUp(self):
        tree = ast.parse(SOURCE.read_text(encoding="utf-8-sig"))
        wanted = {"on_message", *HELPERS}
        funcs = [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name in wanted]
        self.assertEqual({n.name for n in funcs}, wanted)
        self.sent = []
        self.logs = []
        self.env = {
            "re": re, "html": html, "traceback": traceback,
            "decode_wx_text": lambda value: value.decode(),
            "clean_text": lambda value: value.strip(),
            "me": "self", "START_TS": 0, "SKIP_OLDER": 0,
            "display_name": lambda username: "Test chat",
            "ONLY_CHATS": [], "seen": set(),
            "db": SimpleNamespace(get_nickname=lambda sender: "Sender"),
            "is_blocked": lambda *args: False,
            "CFG": {"日记": False, "群上下文条数": 3, "群自动回复时段": {"开启": False}},
            "self_name": "Bot", "self_remark": "",
            "group_context": lambda *args: "Context\n",
            "HOST_VERSION": (1, 2, 0),
            "_保存图片": lambda *args: "test-image.png",
            "LAST_CHAT": {}, "time": time,
            "http_json": self.receive,
            "log": lambda *args: self.logs.append(args),
        }
        # 同步消费投递队，检查回调放入的原始消息。
        self.env["投递队"] = SimpleNamespace(put=lambda item: self.receive("/dsh-wechat-bridge/receive", item[0]))

        module = ast.Module(body=funcs, type_ignores=[])
        exec(compile(ast.fix_missing_locations(module), str(SOURCE), "exec"), self.env)

    def receive(self, route, payload):
        self.assertEqual(route, "/dsh-wechat-bridge/receive")
        self.sent.append(payload)
        return {"ok": True}

    def dispatch(self, content="Private question", username="friend", **extra):
        msg = {"username": username, "sender_username": "sender",
               "type": "文本", "content": content, "create_time": 1}
        msg.update(extra)
        self.env["on_message"](msg, None)
        self.assertFalse(any("处理消息出错" in str(row) for row in self.logs),
                         "回调抛异常了，没有正常转发")

    def test_私聊问题原样转进DSH(self):
        self.dispatch()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["question"], "Private question")
        self.assertEqual(self.sent[0]["chatType"], "private")
        self.assertTrue(self.sent[0]["atMe"])

    def test_群聊真点名才转且提问不带上下文(self):
        self.dispatch("@Bot\u2005Group question", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["question"], "@Bot\u2005Group question")
        self.assertTrue(self.sent[0]["text"].startswith("Context\n"))
        self.assertEqual(self.sent[0]["chatType"], "group")

    def test_群聊里复制粘贴的假点名不理(self):
        self.dispatch("@Bot Group question", "room@chatroom")
        self.assertEqual(self.sent, [])

    def test_群聊里点名落在句末也算真点名(self):
        self.dispatch("Group question @Bot", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["chatType"], "group")

    def test_私聊图片带提问和附件路径(self):
        self.dispatch("image payload", type="图片")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["question"], "（发来一张图片）")
        self.assertEqual(self.sent[0]["图片"], ["test-image.png"])

    def test_屏蔽名单里的聊天不转(self):
        self.env["is_blocked"] = lambda *args: True
        self.dispatch()
        self.assertEqual(self.sent, [])

    def test_启动之前的旧消息不转(self):
        self.env["START_TS"] = 1000
        self.env["SKIP_OLDER"] = 15
        self.dispatch()
        self.assertEqual(self.sent, [])

    def test_自己发的消息不回环(self):
        self.dispatch(sender_username="self")
        self.assertEqual(self.sent, [])

    def test_文件传输助手当它不存在(self):
        self.dispatch(username="filehelper")
        self.assertEqual(self.sent, [])

    def test_同一条消息去重(self):
        self.dispatch()
        self.dispatch()
        self.assertEqual(len(self.sent), 1)

    def test_不支持的消息类型直接忽略(self):
        self.dispatch(type="语音")
        self.assertEqual(self.sent, [])

    def _给时段(self, window, hour, minute):
        self.env["CFG"]["群自动回复时段"] = window
        self.env["time"] = SimpleNamespace(
            time=lambda: 100,
            localtime=lambda now=None: time.struct_time((2026, 1, 1, hour, minute, 0, 3, 1, 0)),
        )

    def test_免艾特时段内未艾特的群消息也转进DSH(self):
        self._给时段({"开启": True, "开始": "09:00", "结束": "18:00", "群": []}, 12, 0)
        self.dispatch("Group question", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["atMe"], False)
        self.assertTrue(self.sent[0]["免@时段"])
        self.assertEqual(self.sent[0]["question"], "Group question")
        self.assertTrue(self.sent[0]["text"].startswith("Context\n"))
        self.assertIn("必须回", self.sent[0]["text"])
        self.assertIn("发送器不会替你 @ 人", self.sent[0]["text"])

    def test_免艾特时段外未艾特的群消息仍不理(self):
        self._给时段({"开启": True, "开始": "09:00", "结束": "18:00", "群": []}, 18, 0)
        self.dispatch("Group question", "room@chatroom")
        self.assertEqual(self.sent, [])

    def test_免艾特时段结束留空视为全天(self):
        self._给时段({"开启": True, "开始": "09:01", "结束": "", "群": []}, 14, 32)
        self.dispatch("Group question", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.assertTrue(self.sent[0]["免@时段"])

    def test_免艾特时段跨午夜并限定群(self):
        window = {"开启": True, "开始": "22:00", "结束": "02:00", "群": ["Test chat"]}
        self._给时段(window, 23, 30)
        self.dispatch("Group question", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.assertTrue(self.sent[0]["免@时段"])
        self._给时段(window, 12, 0)
        self.dispatch("Group question", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.env["display_name"] = lambda username: "Other chat"
        self._给时段(window, 23, 30)
        self.dispatch("Group question", "other@chatroom")
        self.assertEqual(len(self.sent), 1)


if __name__ == "__main__":
    unittest.main()
