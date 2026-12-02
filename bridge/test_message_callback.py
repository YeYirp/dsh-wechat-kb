"""Run the actual message callback without WeChat, network, or profile access."""
import ast
import html
from pathlib import Path
import re
import traceback
import unittest
from types import SimpleNamespace


SOURCE = Path(__file__).with_name("wechat_bridge.py")


class MessageCallbackTests(unittest.TestCase):
    def setUp(self):
        tree = ast.parse(SOURCE.read_text(encoding="utf-8-sig"))
        callback = next(n for n in ast.walk(tree)
                        if isinstance(n, ast.FunctionDef) and n.name == "on_message")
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
            "CFG": {"日记": False, "群上下文条数": 3},
            "self_name": "Bot", "self_remark": "",
            "group_context": lambda *args: "Context\n",
            "HOST_VERSION": (1, 2, 0),
            "_保存图片": lambda *args: "test-image.png",
            "LAST_CHAT": {}, "time": SimpleNamespace(time=lambda: 100),
            "http_json": self.receive,
            "log": lambda *args: self.logs.append(args),
        }
        module = ast.Module(body=[callback], type_ignores=[])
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
                         "callback raised instead of forwarding")

    def test_private_question_is_forwarded(self):
        self.dispatch()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["question"], "Private question")
        self.assertEqual(self.sent[0]["chatType"], "private")
        self.assertTrue(self.sent[0]["atMe"])

    def test_group_question_excludes_context_and_instruction(self):
        self.dispatch("@Bot\u2005Group question", "room@chatroom")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["question"], "@Bot\u2005Group question")
        self.assertTrue(self.sent[0]["text"].startswith("Context\n"))
        self.assertEqual(self.sent[0]["chatType"], "group")

    def test_group_without_real_mention_is_ignored(self):
        self.dispatch("@Bot Group question", "room@chatroom")
        self.assertEqual(self.sent, [])

    def test_private_image_has_question_and_attachment(self):
        self.dispatch("image payload", type="图片")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["question"], "（发来一张图片）")
        self.assertEqual(self.sent[0]["图片"], ["test-image.png"])


if __name__ == "__main__":
    unittest.main()
