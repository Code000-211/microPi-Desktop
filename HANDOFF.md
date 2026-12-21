# Handoff: `feat/orca-shell`

## Overview

Applies Orca-inspired neutral outer shell chrome, floating workspace card layout, activity rail, inbox view, status bar, underline tabs, and a redesigned `ask_question` card to `microPi-Desktop`.

**Design constraint:** keep the existing bubbleless chat design in `web/src/components/ChatView.tsx` untouched (left-accented user prompt, collapsible `Worked` row, floating `24px` composer).

- **Branch:** `feat/orca-shell` (branched from `release-v0.2.1`)
- **Implementation commit:** `4a25836` (`feat(ui): apply Orca shell design, activity rail, inbox, and redesigned ask_question card`)
- **Visual reference prototype:** [`docs/prototypes/orca-shell-prototype.html`](docs/prototypes/orca-shell-prototype.html) — standalone interactive HTML prototype (Dark & Light modes, activity rail, worktree sidebar, floating workspace card, underline tabs, hairline inspector, inbox, bubbleless µPi chat, and redesigned `ask_question` card)

## Completed Changes

| Area | Files | Notes |
|---|---|---|
| Tokens & theme | `web/src/styles/tokens.css` | Added `--shell-frame`, `--shell-card-inset: 6px`, `--shell-card-radius: 10px`. Neutral dark (`#0f0f11` frame / `#151517` base) and light (`#f0f0f2` frame / `#ffffff` base) palette. Removed blue/purple radial gradient washes. |
| Floating shell & status bar | `web/src/components/AppShell.module.css`, `web/src/App.tsx` | Solid `--shell-frame` stage, `0.5px` topBar divider, `.workspaceShell` as floating rounded card (`6px` inset, `10px` radius, including hidden-sidebar state). Tightened sidebar button/row radii from `10px` to `6px`. Added `24px` bottom status bar (daemon connection dot, `microPiVersion`, running job count, active branch). |
| Top bar | `web/src/components/TopBar.tsx`, `web/src/components/Icons.tsx` | Breadcrumb (`µPi / workspace / branch`), centered `Jump to worktree… ⌘K` button, compact waiting counter dot (opens Inbox), direct theme toggle (`SunIcon` / `MoonIcon`), plus existing terminal/right-panel/settings actions. |
| Activity rail | `web/src/components/ActivityRail.tsx` | `40px` left rail with `Worktrees`, `Inbox` (with amber indicator dot when `needsCount > 0`), `Memory & Skills`, `Terminal`, and bottom `Settings`. |
| Needs-You inbox | `web/src/components/InboxView.tsx` | Hairline list rendered inside `.workspaceShell` when `railView === 'inbox'`. Shows `Needs input` (active session pending UI requests), `Running`, and `Recent` sessions with direct jump back to chat. |
| RightPanel tabs | `web/src/components/RightPanel.module.css` | Switched `.dockTab` from pills to `40px` underline tabs with a `1.5px` bottom indicator; hid gradient `.tabSep`. |
| `ask_question` card | `web/src/components/ExtensionUIDock.tsx`, `web/src/components/Chat.module.css` | Replaced boxy nested card and orange tool-name header with a quiet `Question` header, plain muted context text, radio/checkbox rows with keycaps and `Recommended` badge, and integrated footer (`Other — write a custom answer...`, `Skip`, `Submit`/`Next`). Preserves `multiSelect`, `allowWriteIn`, `Back`, `Skip`, `Next`/`Submit`, and `Esc`. |

## Intentionally Untouched

- `web/src/components/ChatView.tsx` and the bubbleless thread/composer styles in `web/src/components/Chat.module.css` (`.userBubble`, `.workGroup`, `.composerCard`).
- `RightPanel.tsx` content/logic (only tab styling changed in `RightPanel.module.css`).

## Verification

Run from `web/`:

- `npm run build` (`tsc --noEmit && vite build`) — passed.
- `npm test -- --run` — **17/17 test files, 146/146 tests passed**.

Note: `SettingsModal.test.tsx` can occasionally be sensitive to load timing during full parallel runs; rerunning it standalone passes cleanly.

## Known Gaps / Next Steps

1. **Manual visual QA** in both Dark and Light modes (check sidebar collapsed/expanded, narrow window widths, bottom terminal drawer, and live `ask_question` with single-select, multi-select, and write-in).
2. **Cross-session `Needs input` counts:** `needsCount` in `App.tsx` currently tracks `activeSession?.ui?.pending`. To badge background sessions waiting for input across all worktrees, surface pending UI state per session in `SessionSummary` from the Go daemon.
3. **Optional Orca follow-ups:**
   - Embedded **Preview** tab (dev server URL bound per worktree).
   - Scheduled **Autopilots** rail view (cron jobs).
   - Inspector layout polish (flatten remaining boxed cards in `RightPanel.module.css` to hairline sections).
4. **Build & release:** Once QA looks good, open a PR from `feat/orca-shell` into the target branch (`release-v0.2.1` or `main`).
