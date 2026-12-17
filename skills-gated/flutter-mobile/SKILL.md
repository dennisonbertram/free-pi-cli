---
name: flutter-mobile
description: Auto-loaded for Flutter projects (pubspec.yaml with flutter:). Keeps widget layout, analyzer checks, and widget tests fast and reliable.
---

# Flutter Mobile Builder

## Verification loop (run after every UI or logic change)
1. Run `flutter analyze --no-pub` first; fix all errors and lints before running tests.
2. Run focused widget/unit tests (`flutter test test/<file>_test.dart`) rather than the entire suite on every edit.
3. For layout edits, check both phone portrait (`390x844`) and landscape / tablet sizes in widget tests (`tester.view.physicalSize`).

## Prevent `RenderFlex` overflow & layout crashes
- Wrap flexible text/children inside `Row` with `Expanded` or `Flexible` and set `overflow: TextOverflow.ellipsis`.
- Never place an unbounded `ListView` inside a `Column` without `Expanded` or `Flexible` (prefer `CustomScrollView` + `SliverList` over `shrinkWrap: true` on large lists).
- Wrap form screens in `SafeArea` + `SingleChildScrollView` so the on-screen keyboard never overflows the bottom.
- Guard `context` usage after `await` with `if (!context.mounted) return;`.

## State & assets
- Keep `const` constructors on leaf widgets to avoid unnecessary rebuilds.
- After editing `pubspec.yaml` assets or dependencies, run `flutter pub get` once and verify asset paths match exact case.
