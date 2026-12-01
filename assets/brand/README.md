# Brand assets

| File | What |
| --- | --- |
| `twinise-logo-white.png`, `twinise-logo-black.png` | The Twinise logo as published at `https://twinise.com/brand/` (fetched 2026-12-01, 640×640 RGBA) |
| `twinise-logo-white.svg`, `twinise-logo-black.svg` | Vector tracing of those PNGs: same 640×640 canvas and padding, four straight-edged shapes, the back panel at the PNG's 75 % opacity |
| `powered-by-twinise-dark.svg` | "Powered by Twinise" lockup for dark grounds (white mark, text `#A5ABB2` / `#F1F4F6`) |
| `powered-by-twinise-light.svg` | The same lockup for light grounds (black mark, near-black text) |
| `tools/make-lockup.mjs` | Regenerates the two lockups (Space Grotesk words converted to outlines, so no font is needed to show them) |
| `tools/check-logo.sh` | Renders the SVGs and the PNGs at 16, 48 and 256 px in librsvg and headless Chromium and compares them |

These files are **not** covered by this repository's MIT licence: "Twinise" and its logo are trademarks of their
owner and are used here, unmodified, only to say "Powered by Twinise". The words in the lockups are set in Space
Grotesk (SIL Open Font License 1.1).

## How the SVG was made

No public SVG exists (`/brand/*.svg` answers 404), so the PNG was traced. The logo is made of straight edges at 0°,
90° and 45°: a top bar, a thin diagonal, a front panel and a back panel drawn at alpha 191/255. Each edge was fitted by
rendering candidate shapes with librsvg at 640 px and minimising the difference to the PNG's alpha channel. The
final mean difference is 0.06/255 per pixel at full size. `tools/check-logo.sh` repeats the comparison at the sizes
the project uses (RMSE ≤ 0.02 in librsvg at 16, 48 and 256 px; Chromium's own rasteriser adds about 0.03 at 16 px,
measured on the same SVG).

## Rules

Use white on dark grounds and black on light; never recolour, stretch, crop or add effects; minimum 24 px; keep
clear space of one logo-height from Twinlet's own mark. The PNGs stay as the reference. If the owner supplies an
official vector file, it replaces the tracing.
