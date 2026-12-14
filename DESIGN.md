# Phaethon — Design System (Hermes Agent style)

## Source

The interface is restyled after **Hermes Agent**'s official desktop design system, read from the upstream repository:

- `NousResearch/hermes-agent` → [`apps/desktop/DESIGN.md`](https://github.com/NousResearch/hermes-agent/blob/main/apps/desktop/DESIGN.md)
- Design tokens: `apps/desktop/src/app/redesign/tokens/` (`color.css`, `sidebar.css`, `space.css`) and generated token tables in `DESIGN.md` (Portal design language).
- Theme presets / fonts: `apps/desktop/src/themes/presets.ts` and `styles.css`.

The brief's principles carried over directly: **flat, not boxed** (whitespace and single hairlines instead of nested cards), **borderless elevation** for floating surfaces, **one brand gesture**, **tokens not literals**, **radius by role**, **quiet motion**.

## Brand & logo

- Product name: **Phaethon（法厄同）** — the sun-chariot driver of Greek myth.
- App icon / logo: a solar chariot emblem — electric-blue rounded square `#0000F2`, off-white flame-tipped sun rays and an eight-spoke wheel hub in navy `#0B0B24` (`build/icon.svg`, `build/icon.png`, `build/icon.ico`).
- **The logo is not shown anywhere inside the application UI.** The sidebar uses only the text wordmark "Phaethon" with a mono `// LOCAL AGENT` caption; assistant turns have no avatar/logo mark.

## Portal design language applied

1. **Navy, flat, layered.** Light: canvas `#F2F2F2`, stage `#FBFBFC`, panels `#FFFFFF`, sidebar `#F8F8F9`, ink navy `#0B0B24`. Dark: canvas `#07071A`, stage `#0E0E23`, panels/elevated `#0D0D1E`, sidebar `#0A0A1A`, ink `#F2F2F2`. Depth comes from 2–5% ink layers and 1px hairlines; only floating things (composer, dialogs, menus, toast) carry a shadow.
2. **One brand gesture.** Electric blue `#0000F2` fills primary actions, checked boxes, focus rings and the active selection wash; thin brand text/links use `#0000F2` on light and `#8585FF` on dark. Everything else stays neutral navy ink.
3. **Display for names, sans for everything else.** **Oswald Light (300)** for H1s, the wordmark, dialog/panel titles; **Mona Sans** for UI and prose; **JetBrains Mono** for paths, ids, code, tool names, captions and metadata (uppercase, tracked). All bundled offline as woff2 with CJK system fallbacks.
4. **A small, fixed type scale and AA ink ladder.** 10–12px mono signal, 13–14px UI, 15px composer, 19–22px display, 32–44px hero; muted/faint inks kept at ≥60% ink for readability.
5. **Radius by role.** 2px chips/checkboxes, 3px controls/inputs/rows, 4px cards/banners/notices, 6px chat surfaces (user bubble, code block, tool output, toast), 8px floating dialogs, 9px composer, round for status dots and the composer CTA.
6. **Rows, not boxes.** Tool calls are quiet disclosure rows separated by hairlines (not bordered cards); sidebar rows are flat with a 1px brand inset rule on the active conversation; settings sections are separated by spacing rather than dividers.
7. **Quiet motion.** Controls and hovers 120ms, disclosures 150–180ms; no navigation animation; `prefers-reduced-motion` respected.

## Token system

| Token | Light | Dark |
|---|---|---|
| `--bg` (canvas) | `#F2F2F2` | `#07071A` |
| `--stage` | `#FBFBFC` | `#0E0E23` |
| `--surface` | `#FFFFFF` | `#0D0D1E` |
| `--spine` | `#F8F8F9` | `#0A0A1A` |
| `--surface-2` | `#F0F0F4` | `#171733` |
| `--surface-3` | `#E5E5EB` | `#202033` |
| `--ink` | `#0B0B24` | `#F2F2F2` |
| `--muted` | `#4D4D63` | `#B0B0C2` |
| `--faint` | `#6F6F84` | `#8F8FA3` |
| `--line` | `rgba(11,11,36,.10)` | `rgba(242,242,242,.10)` |
| `--line-strong` | `rgba(11,11,36,.18)` | `rgba(242,242,242,.18)` |
| `--accent` | `#0000F2` | `#0000F2` |
| `--accent-ink` | `#FFFFFF` | `#FFFFFF` |
| `--accent-text` | `#0000F2` | `#8585FF` |
| `--accent-soft` | `rgba(0,0,242,.08)` | `rgba(0,0,242,.30)` |
| `--focus-ring` | `#0000F2` | `#8585FF` |
| `--warn` / `--warn-soft` | `#8A4B00` / `#FFF4E0` | `#F2C230` / `rgba(242,194,48,.14)` |
| `--danger` / `--danger-soft` | `#B42318` / `#FDECEC` | `#FF7373` / `rgba(162,42,32,.22)` |
| `--code-bg` / `--code-ink` | `#0B0B24` / `#F2F2F2` | `#05050F` / `#E2E2EE` |

Spacing: 4 / 8 / 12 / 16 / 24 / 32 / 48. Focus: 2px `--focus-ring` outline with 2px offset, or 1px ring + `--accent-soft` halo on fields. Type scale: 10 / 11 / 12 / 13 / 14 / 15 / 19 / 22 / 32–44.

## Icons

Every interface icon except the (never displayed) logo comes from **IconMCP** `https://iconmcp.com/mcp` via `get_icon`, inlined into the HTML sprite by `scripts/fetch-icons.js` and rendered as 16px outline symbols (stroke 1.35).
