# Village asset parity

Milestones M9.5 and M9.6 replace all five Pillow support scripts from Commons
commit `88fafd0063ecfb66eb8230ffeafa5cbefa2df353` with TypeScript owned by
`apps/console/scripts`.

## Inputs and ownership

The repository contains the reviewed source inputs needed to rebuild every
asset without a Python checkout:

- seven layered-village chroma images;
- front, left, and rear Agent source images;
- the v2 object-mask/collision level and v3 layered level; and
- the source map already consumed by the Console.

New source files are byte-identical to the frozen commit and are listed in
`compatibility/source-import-allowlist.json`. The generated PNG byte encoding
is now owned by pinned `sharp` `0.35.3`; decoded visual data remains compatible
with the Pillow baseline.

`assets-source/village/source-manifest.json` independently pins every input the
generators read, including the committed map and twelve front-facing Agent
images under `public/village`. The same manifest records dimensions plus raw
RGBA and alpha hashes for every generated image, and a file hash for the atlas
metadata. Tests compare both fresh output and committed output to those frozen
values. Updating an input, implementation, and checked-in output together
therefore cannot silently redefine compatibility.

## Exact compatibility boundary

The blocking test rebuilds all assets in an isolated directory and requires:

- frozen SHA-256 values for all imported and committed generator inputs;
- exact dimensions and decoded RGBA bytes for seven layered sprites;
- exact dimensions and decoded RGBA bytes for all twelve four-direction walk
  sheets;
- exact object-atlas dimensions, RGBA bytes, alpha masks, frame count, frame
  rectangles, and sorted JSON metadata;
- successful pure-TypeScript collision, slot-clearance, semantic-layer, and
  navigation-connectivity validation; and
- exact decoded pixels for two approved 836 by 471 debug-render goldens; and
- independent Python-baseline hashes for all twenty generated images and the
  object-atlas metadata.

The nearest-neighbor scaler intentionally reproduces Pillow's incremental
coordinate evaluation. The polygon rasterizer intentionally reproduces
Pillow's integer scan-line endpoint rules. These details are required for
zero-pixel parity and are covered by the committed baseline outputs.

## Commands

```bash
npm run assets:build --workspace @agent-commons/console
npm run assets:debug --workspace @agent-commons/console
npm run test:gate:m9:assets
```

`assets:golden` updates review artifacts and is never part of a normal build or
CI repair. A maintainer must inspect both images before accepting a new golden:

```bash
npm run assets:golden --workspace @agent-commons/console
```

The standard build consumes committed generated assets. It does not generate
or silently approve new visual output.
