---
name: mobile-dev
description: "Build, run, inspect, and visually verify iOS (Swift/Xcode Simulator) and Android (Kotlin/Gradle Emulator) apps using the built-in mobile_device tool."
---

# Mobile App Development (iOS Simulator & Android Emulator)

Use the built-in `mobile_device` tool whenever developing, debugging, or visually verifying an iOS or Android app.

## Core Loop

1. **Discover & boot:** Call `mobile_device({ action: "status" })` to see booted simulators/emulators and installed drivers (`simctl`, `axe`, `adb`). If none is booted, call `mobile_device({ action: "boot", device: "<udid-or-avd>", open_window: true })`.
2. **Build, install & launch:**
   - **iOS:** Build for simulator (`xcodebuild -scheme <Scheme> -destination 'platform=iOS Simulator,id=<udid>' build`), then `mobile_device({ action: "install", path: "<App.app>" })` and `mobile_device({ action: "launch", app_id: "<bundle.id>" })`.
   - **Android:** Build APK (`./gradlew assembleDebug`), then `mobile_device({ action: "install", path: "app/build/outputs/apk/debug/app-debug.apk" })` and `mobile_device({ action: "launch", app_id: "<com.pkg.name>" })`.
3. **Accessibility tree first, vision second:**
   - Call `mobile_device({ action: "ui_tree" })` to get compact numbered refs (`[1] Button "Sign In" @(195, 612)`).
   - Tap by `ref` or `label`/`id` (`mobile_device({ action: "tap", ref: 1 })`) instead of guessing pixel coordinates.
   - Use `type`, `swipe` (`up`/`down`/`left`/`right`), `button` (`home`/`back`/`enter`), and `open_url` to drive real flows.
4. **Visual verification (`pixel-perfect`):**
   - Call `mobile_device({ action: "screenshot" })` to render the live device screen inline in the terminal.
   - On natively multimodal models, the screenshot is attached directly; on text-only models, call `look_at_image` on the returned path when verifying layout, typography, spacing, or alignment.
5. **Debug crashes & runtime errors:**
   - Call `mobile_device({ action: "logs", app_id: "<AppNameOrTag>", lines: 80 })` for a bounded snapshot of recent logs (never stream unbounded `logcat` or `log stream`).

## iOS Touch Control Note
`xcrun simctl` handles lifecycle, screenshots, deep links, install, launch, and logs out of the box. For `ui_tree`, `tap`, `swipe`, `type`, and `button` on iOS Simulator, `AXe` is used when installed on `PATH` (`brew install cameroncooke/axe/axe`).
