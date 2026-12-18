import base64
import secrets
import unittest

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from radio import Session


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


if __name__ == "__main__":
    unittest.main()
