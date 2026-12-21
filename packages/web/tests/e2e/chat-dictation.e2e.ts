import { expect, type Page, type Route, test } from "@playwright/test";
import { openChatHistory } from "./_chat-ui";
import { gotoView } from "./_helpers";

test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
  permissions: ["microphone"],
});

async function openComposer(page: Page, available: boolean) {
  await page.route("**/api/chat/models?**", (route) =>
    route.fulfill({ json: { models: [], warning: null } }),
  );
  await page.route("**/api/speech/status", (route) => route.fulfill({ json: { available } }));
  await gotoView(page, "tasks");
  await page.goto("/tasks?project=all&chat=full");
  await expect(page.getByTestId("chat-input")).toBeEnabled();
}

async function shoot(page: Page, name: string) {
  const dir = process.env.DICTATION_SCREENS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

async function expectNoHorizontalScroll(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
}

function micAudio(call: MediaStreamConstraints | undefined): MediaTrackConstraints {
  return (call?.audio ?? {}) as MediaTrackConstraints;
}

for (const [label, size] of [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  test.describe(`dictation at ${size.width}px`, () => {
    test.use({ viewport: size, hasTouch: label === "phone" });

    test("unavailable dictation leaves no control or shortcut", async ({ page }) => {
      await openComposer(page, false);
      await shoot(page, `idle-unconfigured-${label}`);
      await expect(page.getByTestId("chat-dictation-button")).toHaveCount(0);
      await page.getByTestId("chat-input").press("ControlOrMeta+Shift+D");
      await expectNoHorizontalScroll(page);
      await expect(page.getByTestId("chat-dictation-pill")).toHaveCount(0);
    });

    test("record, transcribe and insert at the cursor without sending", async ({ page }) => {
      await openComposer(page, true);
      const chatPosts: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && /\/api\/chat(\/uploads)?$/.test(request.url()))
          chatPosts.push(request.url());
      });
      let release: (() => void) | undefined;
      let uploaded = Buffer.alloc(0);
      await page.route("**/api/speech/transcribe", async (route: Route) => {
        uploaded = route.request().postDataBuffer() ?? Buffer.alloc(0);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await route.fulfill({ json: { text: "login" } });
      });
      const input = page.getByTestId("chat-input");
      await input.fill("fix the bug");
      await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(7, 7));
      await shoot(page, `idle-${label}`);
      const mic = page.getByTestId("chat-dictation-button");
      await expect(mic).toHaveAttribute("data-available", "true");
      if (label === "phone") expect((await mic.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await mic.click();

      const pill = page.getByTestId("chat-dictation-pill");
      await expect(pill).toHaveAttribute("data-phase", "recording", { timeout: 20_000 });
      await expect(page.getByTestId("chat-dictation-elapsed")).toHaveText(/0:0[1-9]/, {
        timeout: 5_000,
      });
      await expect
        .poll(async () =>
          Number(await page.getByTestId("chat-dictation-level").getAttribute("data-level")),
        )
        .toBeGreaterThan(0);
      await expect(page.getByTestId("chat-send-button")).toBeDisabled();
      if (label === "phone")
        for (const id of ["chat-dictation-cancel", "chat-dictation-stop"])
          expect((await page.getByTestId(id).boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await expectNoHorizontalScroll(page);
      await shoot(page, `recording-${label}`);

      await page.getByTestId("chat-dictation-stop").click();
      await expect(pill).toHaveAttribute("data-phase", "transcribing");
      await expect(page.getByTestId("chat-send-button")).toBeDisabled();
      if (label === "desktop") await input.press("Enter");
      await shoot(page, `transcribing-${label}`);
      await expect.poll(() => release !== undefined).toBe(true);
      expect(uploaded.toString("latin1")).toContain(
        'filename="dictation.wav"\r\nContent-Type: audio/wav',
      );
      const wav = uploaded.subarray(uploaded.indexOf("RIFF"));
      expect(wav.toString("latin1", 8, 16)).toBe("WAVEfmt ");
      expect([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24)]).toEqual([
        1, 1, 16_000,
      ]);
      expect(wav.readUInt16LE(34)).toBe(16);
      expect(wav.readUInt32LE(40) / 32_000).toBeGreaterThan(0.9);
      release?.();

      await expect(input).toHaveValue("fix the login bug");
      await expect(pill).toHaveCount(0);
      await expect(input).toBeFocused();
      expect(await input.evaluate((field: HTMLTextAreaElement) => field.selectionStart)).toBe(13);
      await expect(page.getByTestId("chat-send-button")).toBeEnabled();
      expect(chatPosts).toEqual([]);
    });

    test("switching sessions cancels pending dictation before it can edit either draft", async ({
      page,
    }) => {
      await openComposer(page, true);
      const pending = Promise.withResolvers<Route>();
      await page.route("**/api/speech/transcribe", (route) => pending.resolve(route));
      const input = page.getByTestId("chat-input");
      await input.fill("First draft");
      await page.getByTestId("chat-dictation-button").click();
      await expect(page.getByTestId("chat-dictation-elapsed")).toHaveText(/0:0[1-9]/);
      await page.getByTestId("chat-dictation-stop").click();
      const route = await pending.promise;
      await page.getByTestId("chat-clear-button").filter({ visible: true }).first().click();
      await expect(input).toHaveValue("");
      await input.fill("Second draft");
      await route.fulfill({ json: { text: "late transcription" } });
      await expect(page.getByTestId("chat-dictation-pill")).toHaveCount(0);
      await expect(input).toHaveValue("Second draft");
      await openChatHistory(page);
      await page
        .locator('[data-history-id^="draft:"]:not([data-active="true"])')
        .getByTestId("chat-session-select")
        .click();
      await expect(input).toHaveValue("First draft");
    });

    test("the shortcut starts and Escape discards the recording", async ({ page }) => {
      await openComposer(page, true);
      let transcribed = false;
      await page.route("**/api/speech/transcribe", (route) => {
        transcribed = true;
        return route.fulfill({ json: { text: "nope" } });
      });
      const input = page.getByTestId("chat-input");
      await input.fill("keep this");
      await input.press("ControlOrMeta+Shift+D");
      await expect(page.getByTestId("chat-dictation-pill")).toHaveAttribute(
        "data-phase",
        "recording",
        { timeout: 20_000 },
      );
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("chat-dictation-pill")).toHaveCount(0);
      await expect(input).toHaveValue("keep this");
      expect(transcribed).toBe(false);
    });

    test("cancelling while the mic starts never leaves a second recording", async ({ page }) => {
      await page.addInitScript(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        const w = window as unknown as { streams: MediaStream[]; releaseFirst?: () => void };
        w.streams = [];
        let calls = 0;
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const stream = await original(constraints);
          w.streams.push(stream);
          if (++calls === 1) await new Promise<void>((resolve) => (w.releaseFirst = resolve));
          return stream;
        };
      });
      await openComposer(page, true);
      await page.route("**/api/speech/transcribe", (route) =>
        route.fulfill({ json: { text: "second" } }),
      );
      const pill = page.getByTestId("chat-dictation-pill");
      await page.getByTestId("chat-dictation-button").click();
      await expect(pill).toHaveAttribute("data-phase", "starting");
      await page.getByTestId("chat-dictation-cancel").click();
      await expect(pill).toHaveCount(0);
      await page.getByTestId("chat-dictation-button").click();
      await expect(pill).toHaveAttribute("data-phase", "recording", { timeout: 20_000 });
      await page.evaluate(() => (window as unknown as { releaseFirst: () => void }).releaseFirst());
      await expect
        .poll(() =>
          page.evaluate(() =>
            (window as unknown as { streams: MediaStream[] }).streams.map((stream) =>
              stream.getTracks().some((track) => track.readyState === "live"),
            ),
          ),
        )
        .toEqual([false, true]);
      await page.getByTestId("chat-dictation-stop").click();
      await expect(page.getByTestId("chat-input")).toHaveValue("second");
      await expect
        .poll(() =>
          page.evaluate(() =>
            (window as unknown as { streams: MediaStream[] }).streams.some((stream) =>
              stream.getTracks().some((track) => track.readyState === "live"),
            ),
          ),
        )
        .toBe(false);
    });

    test("silence shows Nothing heard and Retry records again", async ({ page }) => {
      await openComposer(page, true);
      let calls = 0;
      await page.route("**/api/speech/transcribe", (route) => {
        calls++;
        return route.fulfill({ json: { text: "  " } });
      });
      await page.getByTestId("chat-dictation-button").click();
      const pill = page.getByTestId("chat-dictation-pill");
      await expect(pill).toHaveAttribute("data-phase", "recording", { timeout: 20_000 });
      await page.getByTestId("chat-dictation-stop").click();
      await expect(page.getByTestId("chat-dictation-error")).toHaveText("Nothing heard.");
      await shoot(page, `nothing-heard-${label}`);
      await page.getByTestId("chat-dictation-retry").click();
      await expect(pill).toHaveAttribute("data-phase", "recording", { timeout: 20_000 });
      expect(calls).toBe(1);
      await page.keyboard.press("Escape");
      await expect(pill).toHaveCount(0);
    });

    test("a suspended audio context errors instead of recording silence", async ({ page }) => {
      await page.addInitScript(() => {
        const w = window as unknown as { streams: MediaStream[] };
        w.streams = [];
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const stream = await original(constraints);
          w.streams.push(stream);
          return stream;
        };
        AudioContext.prototype.resume = () => Promise.resolve();
        Object.defineProperty(BaseAudioContext.prototype, "state", { get: () => "suspended" });
      });
      await openComposer(page, true);
      let transcribed = false;
      await page.route("**/api/speech/transcribe", (route) => {
        transcribed = true;
        return route.fulfill({ json: { text: "silence" } });
      });
      await page.getByTestId("chat-dictation-button").click();
      await expect(page.getByTestId("chat-dictation-pill")).toHaveAttribute("data-phase", "error");
      await expect(page.getByTestId("chat-dictation-error")).toHaveText(
        "Audio didn't start. Tap Retry.",
      );
      await expect(page.getByTestId("chat-dictation-retry")).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(() =>
            (window as unknown as { streams: MediaStream[] }).streams.some((stream) =>
              stream.getTracks().some((track) => track.readyState === "live"),
            ),
          ),
        )
        .toBe(false);
      expect(transcribed).toBe(false);
    });

    test("a blocked microphone says how to fix it and offers a retry", async ({ page }) => {
      await page.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = () =>
          Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
      });
      await openComposer(page, true);
      await page.getByTestId("chat-dictation-button").click();
      await expect(page.getByTestId("chat-dictation-pill")).toHaveAttribute("data-phase", "error");
      await expect(page.getByTestId("chat-dictation-error")).toContainText("Microphone blocked");
      await expect(page.getByTestId("chat-dictation-retry")).toBeVisible();
      await expectNoHorizontalScroll(page);
      await shoot(page, `denied-${label}`);
      await page.getByTestId("chat-dictation-cancel").click();
      await expect(page.getByTestId("chat-dictation-pill")).toHaveCount(0);
    });

    test("dictation records from the microphone chosen in settings", async ({ page }) => {
      await page.addInitScript(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        const w = window as unknown as { micCalls: MediaStreamConstraints[] };
        w.micCalls = [];
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          w.micCalls.push(constraints ?? {});
          return original(constraints);
        };
      });
      await openComposer(page, true);
      await page.route("**/api/speech/transcribe", (route) =>
        route.fulfill({ json: { text: "hello" } }),
      );
      // Save the choice the way Settings → General → Voice does. Chromium's fake
      // device ids regenerate on navigation, so pick from this document's list.
      const deviceId = await page.evaluate(async () => {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const inputs = devices.filter(
          (device) => device.kind === "audioinput" && device.deviceId !== "default",
        );
        const id = inputs[inputs.length - 1]?.deviceId ?? "";
        localStorage.setItem("orc_voice_input_device", id);
        return id;
      });
      expect(deviceId).not.toBe("");
      await page.getByTestId("chat-dictation-button").click();
      const pill = page.getByTestId("chat-dictation-pill");
      await expect(pill).toHaveAttribute("data-phase", "recording", { timeout: 20_000 });
      const calls = await page.evaluate(
        () => (window as unknown as { micCalls: MediaStreamConstraints[] }).micCalls,
      );
      expect(calls).toHaveLength(1);
      expect(micAudio(calls[0]).deviceId).toEqual({ exact: deviceId });
      await page.getByTestId("chat-dictation-stop").click();
      await expect(page.getByTestId("chat-input")).toHaveValue("hello");
    });

    test("a missing selected microphone falls back to the system default", async ({ page }) => {
      await page.addInitScript(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        const w = window as unknown as { micCalls: MediaStreamConstraints[] };
        w.micCalls = [];
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          w.micCalls.push(constraints ?? {});
          return original(constraints);
        };
      });
      await openComposer(page, true);
      await page.route("**/api/speech/transcribe", (route) =>
        route.fulfill({ json: { text: "fallback" } }),
      );
      await page.evaluate(() => localStorage.setItem("orc_voice_input_device", "unplugged-mic"));
      await page.getByTestId("chat-dictation-button").click();
      const pill = page.getByTestId("chat-dictation-pill");
      await expect(pill).toHaveAttribute("data-phase", "recording", { timeout: 20_000 });
      const calls = await page.evaluate(
        () => (window as unknown as { micCalls: MediaStreamConstraints[] }).micCalls,
      );
      expect(calls).toHaveLength(2);
      expect(micAudio(calls[0]).deviceId).toEqual({ exact: "unplugged-mic" });
      expect(micAudio(calls[1]).deviceId).toBeUndefined();
      await page.getByTestId("chat-dictation-stop").click();
      await expect(page.getByTestId("chat-input")).toHaveValue("fallback");
    });
  });
}
