---
name: browser-extension
description: Auto-loaded for browser extension repos (manifest.json with manifest_version). Keeps MV3 service workers, permissions, and content scripts compliant and testable.
---

# Browser Extension (MV3) Builder

## Manifest V3 & service worker rules
- MV3 background scripts are ephemeral service workers: never store durable state only in module-level variables — persist in `chrome.storage.local` / `chrome.storage.session`.
- Register all `chrome.*.addListener(...)` hooks synchronously at top level of the service worker (never inside `async` callbacks).
- No remote code execution, `eval`, or inline `<script>` tags in popup/options HTML (enforced by MV3 CSP).

## Least-privilege permissions
- Request only the minimum `permissions` and `host_permissions` needed; prefer `activeTab` over `<all_urls>` whenever the user triggers the action explicitly.
- Never leak extension tokens or user data to untrusted page contexts via `window.postMessage` without validating `event.origin` and message shape.

## Build & verification
- Validate `manifest.json` JSON syntax and verify every referenced icon, popup HTML, content script, and service worker file exists in the built output directory.
- Run unit tests for message handlers and storage logic before asking the user to reload the unpacked extension in `chrome://extensions`.
