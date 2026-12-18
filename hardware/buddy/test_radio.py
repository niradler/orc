import base64
import secrets
import unittest
from types import SimpleNamespace

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from radio import Outbox, Session, controls


class RadioTest(unittest.TestCase):
    def setUp(self):
        self.key = secrets.token_bytes(32)
        self.challenge = base64.b64encode(secrets.token_bytes(16))
        self.link = Session(self.key, self.challenge)

    def test_host_packet(self):
        line = self.link.pack(b"hello")
        host, message = line.split(b":")
        packet = base64.b64decode(message)
        aad = self.challenge + b":" + host + b":in:0"
        self.assertEqual(
            AESGCM(self.key).decrypt(packet[:12], packet[12:], aad), b"hello"
        )
        with self.assertRaises(InvalidTag):
            self.link.unpack(message)

    def test_device_packet_replay_and_wrong_connection(self):
        nonce = secrets.token_bytes(12)
        encrypted = AESGCM(self.key).encrypt(
            nonce, b"status", self.link.prefix + b":out:0"
        )
        packet = base64.b64encode(nonce + encrypted)
        with self.assertRaises(InvalidTag):
            Session(self.key, self.challenge).unpack(packet)
        with self.assertRaises(InvalidTag):
            self.link.unpack(
                base64.b64encode(nonce + encrypted[:-1] + bytes([encrypted[-1] ^ 1]))
            )
        self.assertEqual(self.link.unpack(packet), b"status")
        with self.assertRaises(InvalidTag):
            self.link.unpack(packet)


class SchedulingTests(unittest.IsolatedAsyncioTestCase):
    async def test_replies_precede_latest_snapshot_in_order(self):
        box = Outbox()
        box.put(b'{"sessions":{},"t":1}')
        box.put(b'{"ack":"respond","seq":4}')
        box.put(b'{"sessions":{},"t":2}')
        box.put(b'{"ack":"read","seq":5}')
        self.assertEqual(await box.get(), b'{"ack":"respond","seq":4}')
        self.assertEqual(await box.get(), b'{"ack":"read","seq":5}')
        self.assertEqual(await box.get(), b'{"sessions":{},"t":2}')
        self.assertFalse(box.ready.is_set())


class ControlTests(unittest.TestCase):
    def test_false_and_zero_are_not_omitted(self):
        self.assertEqual(
            controls(SimpleNamespace(volume=0, sleep=False, mute=False)),
            [
                {"cmd": "control", "field": "volume", "value": 0},
                {"cmd": "control", "field": "mute", "value": False},
                {"cmd": "control", "field": "sleep", "value": False},
            ],
        )

    def test_chime_is_explicit_and_last(self):
        self.assertEqual(controls(SimpleNamespace(chime=None)), [])
        self.assertEqual(
            [
                item["field"]
                for item in controls(
                    SimpleNamespace(
                        chime=True,
                        volume=80,
                        mute=False,
                        brightness=90,
                        orientation="portrait",
                    )
                )
            ],
            ["volume", "brightness", "orientation", "mute", "chime"],
        )


if __name__ == "__main__":
    unittest.main()
