# Desktop buddy

Connect a Freenove FNK0104B to your computer by USB. Run `orc buddy --list-ports`, then start the bridge with the port you found.

```sh
orc buddy --device COM3
```

The display shows live session counts, active work, daily token usage and alerts. Tap **Inbox** to review an item. Tap **Feed** to review notifications and mark one read. The badge shows the total unread count. Buddy puts unread items first within the latest 50 notifications. Buddy starts muted. Tap **Muted** for a short chime and audible alerts, or **Sound** to mute again. A disconnected Buddy clears its live view after 30 seconds without a fresh snapshot.

Tap **ORC** in the top left to switch between portrait and landscape, even when offline. Buddy remembers the layout after a restart. Turning the display during confirmation cancels the selection. Review the request again to send a response.

## Install the firmware

Use the [firmware and adapter](https://github.com/niradler/orc/tree/master/hardware/buddy) from the same checkout as the bridge. This target is the 2.8-inch, 240×320 ILI9341 ESP32-S3 with FT6336U capacitive touch, 16 MB flash and 8 MB octal PSRAM. Other boards can use different wiring.

Back up the existing firmware and verify the port before flashing. With PlatformIO Core installed, run from the ORC checkout:

```sh
cd hardware/buddy
pio run
pio run --target upload --upload-port COM3
```

Close other serial monitors before starting the bridge. For USB, use the npm or Bun installation with the native serial binding. On Windows, install Node.js on your PATH as well. Bun uses a Node.js helper for serial I/O. The standalone binary can run the simulator or a standard input/output adapter.

## Try a safe demo

From the repository root with Bun dependencies installed, run `bun scripts/buddy-demo.ts COM3` instead of the live bridge. The demo creates a test approval and a colour choice in a temporary, in-memory ORC database. Neither choice runs a command. The terminal shows the recorded responses. Run it again to start over. For Bluetooth, use `python hardware/buddy/radio.py --ble --bridge bun scripts/buddy-demo.ts` after pairing. The adapter restarts the demo when it ends. Stop it with Ctrl+C.

## Answer a request

1. Open **Inbox**. Use **Next** and **Prev** to move between requests.
2. For a permission, check the action and choose **Allow** or **Deny**. For a single-choice question, use **>** to cycle through options and tap the one you want.
3. Check the confirmation screen. Hold the action for one second and release. Wait for **Saved in ORC**. **Waiting for ORC** means your response is still pending. If you see **Verify in ORC** or **Check ORC**, check the original request there. Buddy blocks repeat submissions while the item remains on screen.

Long or unsupported text, complex actions, free text, multiple selections and native terminal waits require review in ORC. Secret requests stay off the device. Anyone holding a paired Buddy can act on displayed requests. Keep the device and its USB connection trusted. Restrict a bridge with `--project <id>` to avoid showing unrelated work. Account-wide token usage is hidden in this mode.

## Wireless pairing

Use Python 3.11 or newer in a virtual environment. From `hardware/buddy`, run the following with the serial bridge stopped:

```sh
python -m pip install -r requirements.txt
python radio.py --pair COM3
python radio.py --ble --check
python radio.py --ble
```

Pairing generates a new key, provisions it over USB and restarts the board. This adapter manages one Buddy per user. Pairing replaces the host key in `~/.orc/buddy.key`. Keep the key private. Re-pairing the same board invalidates the old key.

For a paired Buddy, stop the bridge and run `python radio.py --ble --setup-wifi` to configure Wi-Fi over encrypted Bluetooth. To configure it during USB pairing, use `python radio.py --pair COM3 --setup-wifi` and enter a 2.4 GHz network and password at the prompts. The board shows its address when offline. Run `python radio.py --wifi <device-ip>`. The computer connects to TCP port 7718 on the board. Use a trusted network. Pair again without Wi-Fi to clear the stored network settings. The pairing key and Wi-Fi settings are stored in device flash without hardware-backed encryption.

Use one bridge at a time. The wireless adapter authenticates the device, then launches `orc buddy --stdio`. Pass `--project <id>` to the adapter to limit visibility. For a source checkout use `python radio.py --ble --bridge bun ../../packages/cli/src/index.ts`. Stop with Ctrl+C. If USB disconnects, start the bridge again once the port returns.

To change settings, stop the bridge first. For example, run `python radio.py --ble --volume 65 --no-mute --chime` to test the speaker. Use `--mute` to silence it. Volume ranges from 0 to 100 and persists across restarts. Buddy always starts muted. Use `--brightness 75` (1–100), `--orientation landscape` or `--orientation portrait`, and `--sleep` or `--no-sleep` to control the display. A tap wakes the display. Use `--check` to see device status. Battery percentage is a voltage-based estimate and may read high on USB power.

## Bridge options

- `--simulate` previews live data in a terminal. Simulator actions affect real requests.
- `--url` selects an HTTPS or loopback ORC API. Set `ORC_BUDDY_TOKEN` securely for an alternate API. The bridge keeps API credentials on the computer.
- `--baud` defaults to 115200. `--list-ports` lists connected serial ports.
- `--stdio` exchanges newline-delimited UTF-8 JSON with a trusted local adapter. Logs go to standard error.

## Protocol v1

Each snapshot carries `v`, Unix seconds `t`, `mood`, `sessions`, `needs_you`, `recent`, `unread` and `tokens_today`. The bridge sends changes and checks the API at ten-second intervals. Frames are limited to 64 KiB. Device commands are validated against the displayed items.

```json
{"cmd":"respond","id":"request-id","decision":"deny"}
```

Other commands are `answer` with `id` and `choice`, `read` with `id`, and `ping`. The bridge responds with `ack` naming the command and a boolean `ok`. For `respond`, `answer` and `read`, it echoes the optional nonzero 32-bit unsigned `seq` number. Update the bridge before the firmware so each confirmation can be matched to its action. Chat requests use `chat:<runId>:<requestId>`. A device must never act on a display-only item.
