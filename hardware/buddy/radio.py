"""USB pairing and encrypted BLE or Wi-Fi transport for orc buddy --stdio."""

import argparse
import asyncio
import base64
import contextlib
import getpass
import json
import os
import secrets
import sys
import time
from pathlib import Path

import serial
from bleak import BleakClient, BleakScanner
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

SERVICE = "7857e861-08df-4c18-a9c6-77db6b951501"
CHANNEL = "7857e861-08df-4c18-a9c6-77db6b951502"
HELLO = "7857e861-08df-4c18-a9c6-77db6b951503"
KEY = Path.home() / ".orc" / "buddy.key"


def pair(port, wifi):
    key = secrets.token_bytes(32)
    data = {"cmd": "pair", "key": base64.b64encode(key).decode()}
    if wifi:
        data["ssid"] = input("2.4 GHz SSID: ")
        data["pass"] = getpass.getpass("Wi-Fi password: ")
    KEY.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with serial.Serial(port, 115200, timeout=0.5, write_timeout=3) as usb:
        time.sleep(1)
        usb.write(json.dumps(data).encode() + b"\n")
        until = time.monotonic() + 8
        while time.monotonic() < until:
            try:
                ack = json.loads(usb.readline())
            except (ValueError, UnicodeError):
                continue
            if ack.get("ack") == "pair" and ack.get("ok") is True:
                with os.fdopen(
                    os.open(KEY, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb"
                ) as f:
                    f.write(key)
                print("Paired. Allow a few seconds for Buddy to restart.")
                return
    raise RuntimeError("No pairing confirmation. Check the port and firmware.")


class Session:
    def __init__(self, key, challenge):
        if len(base64.b64decode(challenge, validate=True)) != 16:
            raise ValueError("Invalid device challenge")
        self.box = AESGCM(key)
        self.host = secrets.token_hex(12).encode()
        self.prefix = challenge + b":" + self.host
        self.sent = self.received = 0

    def pack(self, data):
        nonce = secrets.token_bytes(12)
        aad = self.prefix + b":in:" + str(self.sent).encode()
        packet = self.box.encrypt(nonce, data, aad)
        self.sent += 1
        return self.host + b":" + base64.b64encode(nonce + packet) + b"\n"

    def unpack(self, line):
        packet = base64.b64decode(line.strip(), validate=True)
        aad = self.prefix + b":out:" + str(self.received).encode()
        data = self.box.decrypt(packet[:12], packet[12:], aad)
        self.received += 1
        return data


@contextlib.asynccontextmanager
async def connect(args):
    if args.wifi:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(args.wifi, 7718, limit=90000), 10
        )
        try:

            async def send(packet):
                writer.write(packet)
                await writer.drain()

            yield (await asyncio.wait_for(reader.readline(), 5)).strip(), reader, send
        finally:
            writer.close()
        return
    device = await BleakScanner.find_device_by_filter(
        lambda _, a: SERVICE in a.service_uuids, timeout=12
    )
    if device is None:
        raise ConnectionError("No paired Buddy in range")
    reader = asyncio.StreamReader(limit=90000)
    async with BleakClient(
        device, disconnected_callback=lambda _: reader.feed_eof(), timeout=15
    ) as client:
        await client.start_notify(CHANNEL, lambda _, chunk: reader.feed_data(chunk))
        challenge = bytes(await client.read_gatt_char(HELLO))

        async def send(packet):
            width = max(20, min(240, client.mtu_size - 3))
            for i in range(0, len(packet), width):
                await client.write_gatt_char(
                    CHANNEL, packet[i : i + width], response=True
                )

        yield challenge, reader, send


async def relay(args):
    key = KEY.read_bytes()
    async with connect(args) as (challenge, reader, send):
        session = Session(key, challenge)
        await send(session.pack(b'{"cmd":"status"}'))
        status = json.loads(
            session.unpack(await asyncio.wait_for(reader.readline(), 8))
        )
        if status.get("ack") != "status":
            raise ConnectionError("Unexpected handshake")
        print(
            "Buddy authenticated via", "Wi-Fi" if args.wifi else "BLE", file=sys.stderr
        )
        if args.check:
            print(json.dumps(status))
            return
        cmd = args.bridge or ["orc"]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            "buddy",
            "--stdio",
            *(["--project", args.project] if args.project else []),
            stdout=asyncio.subprocess.PIPE,
            stdin=asyncio.subprocess.PIPE,
            limit=90000,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )

        async def upstream():
            while line := await asyncio.wait_for(reader.readline(), 35):
                data = session.unpack(line)
                if json.loads(data).get("ack") == "snapshot":
                    print("Buddy received live snapshot", file=sys.stderr)
                proc.stdin.write(data + b"\n")
                await proc.stdin.drain()
            raise ConnectionError("Device disconnected")

        async def downstream():
            while line := await proc.stdout.readline():
                if line.startswith(b"{"):
                    await send(session.pack(line.strip()))
            raise RuntimeError("Bridge exited")

        tasks = [asyncio.create_task(f()) for f in (upstream, downstream)]
        try:
            await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                task.cancel()
            if proc.returncode is None:
                proc.stdin.close()
                try:
                    await asyncio.wait_for(proc.wait(), 2)
                except TimeoutError:
                    proc.terminate()
                    await proc.wait()


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--pair", metavar="PORT")
    mode.add_argument("--ble", action="store_true")
    mode.add_argument("--wifi", metavar="DEVICE_IP")
    parser.add_argument("--setup-wifi", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--project")
    parser.add_argument(
        "--bridge",
        nargs=argparse.REMAINDER,
        help="Command to launch ORC, before buddy --stdio",
    )
    args = parser.parse_args()
    if args.pair:
        pair(args.pair, args.setup_wifi)
        return
    if not KEY.is_file():
        parser.error("Pair over USB first")
    while True:
        try:
            await relay(args)
            return
        except Exception as error:
            if args.check:
                raise
            print(
                f"Link lost ({type(error).__name__}). Reconnecting in 4 seconds.",
                file=sys.stderr,
            )
            await asyncio.sleep(4)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
