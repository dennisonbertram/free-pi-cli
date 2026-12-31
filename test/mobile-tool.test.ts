import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createMobileDeviceToolExtension,
  MOBILE_DEVICE_EXT_NAME,
  MOBILE_DEVICE_TOOL_NAME,
} from "../src/mobile-tool";
import type { ExecFileLike } from "../src/mobile/ios-driver";
import {
  formatUiTree,
  parseAndroidUiTree,
  parseAxeUiTree,
  resolveUiTarget,
} from "../src/mobile/ui-tree";

// Minimal valid 1x1 PNG (67 bytes).
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9sAAAAASUVORK5CYII=",
  "base64",
);

function makeTempDir(prefix = "freepi-mobile-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function captureTool(opts: Parameters<typeof createMobileDeviceToolExtension>[0]) {
  let registered: any;
  const ext = createMobileDeviceToolExtension(opts);
  const named = ext as { name: string; factory: (api: ExtensionAPI) => void };
  expect(named.name).toBe(MOBILE_DEVICE_EXT_NAME);
  const api = {
    registerTool(def: unknown) {
      registered = def;
    },
  } as unknown as ExtensionAPI;
  named.factory(api);
  expect(registered?.name).toBe(MOBILE_DEVICE_TOOL_NAME);
  return registered;
}

const SAMPLE_SIMCTL_JSON = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
      {
        udid: "IOS-BOOTED-1",
        name: "iPhone 16 Pro",
        state: "Booted",
        isAvailable: true,
      },
      {
        udid: "IOS-OFF-2",
        name: "iPhone 16",
        state: "Shutdown",
        isAvailable: true,
      },
    ],
  },
});

const SAMPLE_AXE_TREE = JSON.stringify([
  {
    type: "Application",
    AXLabel: "MyApp",
    frame: { x: 0, y: 0, width: 393, height: 852 },
    children: [
      {
        type: "TextField",
        AXLabel: "Email",
        AXUniqueId: "email_input",
        AXValue: "alex@example.com",
        frame: { x: 20, y: 180, width: 353, height: 44 },
      },
      {
        type: "Button",
        AXLabel: "Sign In",
        AXUniqueId: "sign_in_btn",
        frame: { x: 20, y: 240, width: 353, height: 48 },
      },
      {
        type: "Group",
        frame: { x: 0, y: 0, width: 0, height: 0 },
      },
    ],
  },
]);

const SAMPLE_ANDROID_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
    <node index="1" text="Welcome &amp; Hello" resource-id="com.app:id/title" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[40,100][1040,200]" />
    <node index="2" text="Continue" resource-id="com.app:id/continue_btn" class="android.widget.Button" content-desc="Continue button" clickable="true" enabled="true" bounds="[100,800][980,940]" />
  </node>
</hierarchy>`;

describe("mobile ui-tree parsers", () => {
  test("parseAxeUiTree extracts interactive elements with logical centers", () => {
    const elements = parseAxeUiTree(SAMPLE_AXE_TREE);
    expect(elements.length).toBe(3);
    expect(elements[1]).toMatchObject({
      ref: 2,
      role: "TextField",
      label: "Email",
      id: "email_input",
      value: "alex@example.com",
      x: 197,
      y: 202,
      interactive: true,
    });
    expect(elements[2]).toMatchObject({
      ref: 3,
      role: "Button",
      label: "Sign In",
      id: "sign_in_btn",
      x: 197,
      y: 264,
      interactive: true,
    });
    const formatted = formatUiTree(elements);
    expect(formatted).toContain('[2] TextField "Email" id="email_input"');
    expect(formatted).toContain('[3] Button "Sign In" id="sign_in_btn" @(197, 264)');
  });

  test("parseAndroidUiTree parses uiautomator XML and decodes entities", () => {
    const elements = parseAndroidUiTree(SAMPLE_ANDROID_XML);
    expect(elements.length).toBe(2);
    expect(elements[0]).toMatchObject({
      ref: 1,
      role: "TextView",
      label: "Welcome & Hello",
      id: "title",
      x: 540,
      y: 150,
    });
    expect(elements[1]).toMatchObject({
      ref: 2,
      role: "Button",
      label: "Continue",
      id: "continue_btn",
      x: 540,
      y: 870,
      interactive: true,
    });
  });

  test("resolveUiTarget supports ref, id, and label", () => {
    const elements = parseAxeUiTree(SAMPLE_AXE_TREE);
    expect(resolveUiTarget(elements, { ref: 3 })).toMatchObject({
      ref: 3,
      role: "Button",
      label: "Sign In",
      x: 197,
      y: 264,
    });
    expect(resolveUiTarget(elements, { id: "email_input" })).toMatchObject({
      ref: 2,
      role: "TextField",
      x: 197,
      y: 202,
    });
    expect(resolveUiTarget(elements, { label: "sign in" })).toMatchObject({
      ref: 3,
      role: "Button",
      x: 197,
      y: 264,
    });
    expect(resolveUiTarget(elements, { ref: 99 })).toBeUndefined();
    expect(resolveUiTarget(elements, { label: "Nonexistent" })).toBeUndefined();
  });
});

describe("mobile_device tool", () => {
  test("status lists iOS and Android devices and reports AXe availability", async () => {
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "help") {
        return { stdout: "usage: simctl", stderr: "" };
      }
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      if (cmd === "axe" && args[0] === "--version") {
        return { stdout: "axe 1.0.0\n", stderr: "" };
      }
      if (cmd.endsWith("adb") && args[0] === "version") {
        return { stdout: "Android Debug Bridge version 1.0.41\n", stderr: "" };
      }
      if (cmd.endsWith("adb") && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\tmodel:Pixel_9\n", stderr: "" };
      }
      if (cmd.endsWith("adb") && args.includes("getprop")) {
        return { stdout: "15\n", stderr: "" };
      }
      if (cmd.endsWith("emulator") && args[0] === "-list-avds") {
        return { stdout: "Pixel_9_API_35\n", stderr: "" };
      }
      throw new Error(`unexpected call: ${cmd} ${args.join(" ")}`);
    };

    const tool = captureTool({ cwd: makeTempDir(), platform: "darwin", execImpl });
    const res = await tool.execute("call-1", { action: "status" }, undefined, undefined, {});
    expect(res.details.ok).toBe(true);
    expect(res.content[0].text).toContain("Capabilities: simctl=yes, axe=yes, adb=yes");
    expect(res.content[0].text).toContain("iPhone 16 Pro");
    expect(res.content[0].text).toContain("IOS-BOOTED-1");
    expect(res.content[0].text).toContain("emulator-5554");
  });

  test("a running emulator is listed once, and booting its AVD name reports it is already booted", async () => {
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd.endsWith("adb") && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\tmodel:sdk_gphone64_arm64\n", stderr: "" };
      }
      if (cmd.endsWith("adb") && args.join(" ") === "-s emulator-5554 emu avd name") {
        return { stdout: "Pixel_8_API_34\r\nOK\r\n", stderr: "" };
      }
      if (cmd.endsWith("emulator") && args[0] === "-list-avds") return { stdout: "Pixel_8_API_34\n", stderr: "" };
      throw new Error(`unexpected call: ${cmd} ${args.join(" ")}`);
    };
    const tool = captureTool({ cwd: makeTempDir(), platform: "linux", execImpl });
    const status = await tool.execute("c1", { action: "status", platform: "android" }, undefined, undefined, {});
    expect(status.details.total).toBe(1);
    expect(status.content[0].text).toContain("sdk gphone64 arm64 (emulator-5554)");
    const boot = await tool.execute("c2", { action: "boot", platform: "android", device: "Pixel_8_API_34" }, undefined, undefined, {});
    expect(boot.content[0].text).toContain("already booted");
  });

  test("ui_tree caches elements and tap resolves numeric ref without re-fetching", async () => {
    const axeCalls: Array<readonly string[]> = [];
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      if (cmd === "axe") {
        axeCalls.push(args);
        if (args[0] === "--version") {
          return { stdout: "axe 1.0.0\n", stderr: "" };
        }
        if (args[0] === "describe-ui") {
          return { stdout: SAMPLE_AXE_TREE, stderr: "" };
        }
        if (args[0] === "tap") {
          return { stdout: "ok", stderr: "" };
        }
      }
      if (cmd.endsWith("adb")) {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      }
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`);
    };

    const tool = captureTool({ cwd: makeTempDir(), platform: "darwin", execImpl });
    const treeRes = await tool.execute("call-1", { action: "ui_tree", platform: "ios" }, undefined, undefined, {});
    expect(treeRes.details.ok).toBe(true);
    expect(treeRes.content[0].text).toContain('[3] Button "Sign In"');

    const tapRes = await tool.execute("call-2", { action: "tap", platform: "ios", ref: 3 }, undefined, undefined, {});
    expect(tapRes.details.ok).toBe(true);
    expect(tapRes.content[0].text).toContain('Tapped (197, 264) (Button "Sign In")');
    expect(axeCalls.some((a) => a[0] === "tap" && a.includes("197") && a.includes("264") && a.includes("IOS-BOOTED-1"))).toBe(true);
  });

  test("iOS tap without AXe returns clear install hint", async () => {
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      if (cmd === "axe") {
        throw Object.assign(new Error("spawn axe ENOENT"), { code: "ENOENT" });
      }
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    };

    const tool = captureTool({ cwd: makeTempDir(), platform: "darwin", execImpl });
    const res = await tool.execute(
      "call-1",
      { action: "tap", platform: "ios", x: 100, y: 200 },
      undefined,
      undefined,
      {},
    );
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("brew install cameroncooke/axe/axe");
  });

  test("screenshot attaches native image block for multimodal models and omits it for text-only models", async () => {
    const dir = makeTempDir();
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "io" && args[3] === "screenshot") {
        const outPath = args[args.length - 1]!;
        writeFileSync(outPath, PNG_1X1);
        return { stdout: "", stderr: "" };
      }
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    };

    const tool = captureTool({ cwd: dir, platform: "darwin", execImpl });

    // Multimodal model gets image block attached.
    const mmRes = await tool.execute(
      "call-1",
      { action: "screenshot", platform: "ios" },
      undefined,
      undefined,
      { model: { input: ["text", "image"] } },
    );
    expect(mmRes.details.ok).toBe(true);
    expect(mmRes.details.path).toContain(".freepi/screenshots/");
    expect(mmRes.content.some((c: any) => c.type === "image" && c.mimeType === "image/png")).toBe(true);

    // Text-only model gets text + path only.
    const txtRes = await tool.execute(
      "call-2",
      { action: "screenshot", platform: "ios" },
      undefined,
      undefined,
      { model: { input: ["text"] } },
    );
    expect(txtRes.details.ok).toBe(true);
    expect(txtRes.content.some((c: any) => c.type === "image")).toBe(false);
    expect(txtRes.content[0].text).toContain("look_at_image");
  });

  test("screenshot rejects symlinked .freepi/screenshots directory", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir("freepi-outside-");
    mkdirSync(join(dir, ".freepi"), { recursive: true });
    symlinkSync(outside, join(dir, ".freepi", "screenshots"));

    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    };

    const tool = captureTool({ cwd: dir, platform: "darwin", execImpl });
    const res = await tool.execute("call-1", { action: "screenshot", platform: "ios" }, undefined, undefined, {});
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("symlink_not_allowed");
  });

  test("disambiguates when both iOS and Android devices are booted and no platform/device is passed", async () => {
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      if (cmd.endsWith("adb") && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\tmodel:Pixel_9\n", stderr: "" };
      }
      if (cmd.endsWith("adb") && args.includes("getprop")) {
        return { stdout: "15\n", stderr: "" };
      }
      if (cmd.endsWith("emulator")) {
        return { stdout: "", stderr: "" };
      }
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    };

    const tool = captureTool({ cwd: makeTempDir(), platform: "darwin", execImpl });
    const res = await tool.execute("call-1", { action: "open_url", url: "https://freepi.ai" }, undefined, undefined, {});
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("Multiple devices are booted");
  });

  test("Android swipe, type, button, open_url, install, launch, and logs invoke adb cleanly", async () => {
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd.endsWith("adb") && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\tmodel:Pixel_9\n", stderr: "" };
      }
      if (cmd.endsWith("adb") && args.includes("getprop")) {
        return { stdout: "15\n", stderr: "" };
      }
      if (cmd.endsWith("emulator")) {
        return { stdout: "", stderr: "" };
      }
      if (cmd.endsWith("adb") && args.includes("logcat")) {
        return { stdout: "04-18 10:00:00.000 I/App: Started\n", stderr: "" };
      }
      if (cmd.endsWith("adb")) {
        return { stdout: "Success\n", stderr: "" };
      }
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    };

    const tool = captureTool({ cwd: makeTempDir(), platform: "linux", execImpl });

    const swipeRes = await tool.execute("c1", { action: "swipe", direction: "up" }, undefined, undefined, {});
    expect(swipeRes.details.ok).toBe(true);

    const typeRes = await tool.execute("c2", { action: "type", text: "hello world" }, undefined, undefined, {});
    expect(typeRes.details.ok).toBe(true);

    const btnRes = await tool.execute("c3", { action: "button", button: "back" }, undefined, undefined, {});
    expect(btnRes.details.ok).toBe(true);

    const urlRes = await tool.execute("c4", { action: "open_url", url: "myapp://home" }, undefined, undefined, {});
    expect(urlRes.details.ok).toBe(true);

    const launchRes = await tool.execute("c5", { action: "launch", app_id: "com.example.app" }, undefined, undefined, {});
    expect(launchRes.details.ok).toBe(true);

    const logsRes = await tool.execute("c6", { action: "logs", lines: 20 }, undefined, undefined, {});
    expect(logsRes.details.ok).toBe(true);
    expect(logsRes.content[0].text).toContain("I/App: Started");
  });

  test("security and platform edge cases: adb shell quoting, invalid package, iOS back/enter, already-booted short-circuit", async () => {
    const adbCalls: Array<readonly string[]> = [];
    const axeCalls: Array<readonly string[]> = [];
    const execImpl: ExecFileLike = async (cmd, args) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: SAMPLE_SIMCTL_JSON, stderr: "" };
      }
      if (cmd === "axe") {
        axeCalls.push(args);
        return { stdout: "ok", stderr: "" };
      }
      if (cmd.endsWith("adb")) {
        adbCalls.push(args);
        if (args[0] === "devices") {
          return { stdout: "List of devices attached\nemulator-5554\tdevice\tmodel:Pixel_9\n", stderr: "" };
        }
        if (args.includes("getprop")) return { stdout: "15\n", stderr: "" };
        return { stdout: "Success\n", stderr: "" };
      }
      if (cmd.endsWith("emulator")) return { stdout: "", stderr: "" };
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    };

    const androidTool = captureTool({ cwd: makeTempDir(), platform: "linux", execImpl });

    // Android open_url single-quotes URLs with & so adb shell does not split commands.
    const urlRes = await androidTool.execute("s1", { action: "open_url", url: "https://freepi.ai/?a=1&b=2" }, undefined, undefined, {});
    expect(urlRes.details.ok).toBe(true);
    expect(adbCalls.some((a) => a.includes("'https://freepi.ai/?a=1&b=2'"))).toBe(true);

    // Invalid Android package name rejected before adb.
    const badPkg = await androidTool.execute("s2", { action: "launch", app_id: "com.a;id" }, undefined, undefined, {});
    expect(badPkg.details.ok).toBe(false);

    // Newline in Android type rejected.
    const badType = await androidTool.execute("s3", { action: "type", text: "hello\nid" }, undefined, undefined, {});
    expect(badType.details.ok).toBe(false);

    // Already-booted Android emulator short-circuits boot without spawning emulator.
    const alreadyBooted = await androidTool.execute("s4", { action: "boot", platform: "android" }, undefined, undefined, {});
    expect(alreadyBooted.details.ok).toBe(true);
    expect(alreadyBooted.content[0].text).toContain("already booted");

    // iOS button: "back" explains no hardware back button; "enter" uses HID key 40.
    const iosTool = captureTool({ cwd: makeTempDir(), platform: "darwin", execImpl });
    const iosBack = await iosTool.execute("s5", { action: "button", platform: "ios", button: "back" }, undefined, undefined, {});
    expect(iosBack.details.ok).toBe(false);
    expect(iosBack.content[0].text).toContain("no hardware back button");

    const iosEnter = await iosTool.execute("s6", { action: "button", platform: "ios", button: "enter" }, undefined, undefined, {});
    expect(iosEnter.details.ok).toBe(true);
    expect(axeCalls.some((a) => a[0] === "key" && a[1] === "40")).toBe(true);
  });
});
