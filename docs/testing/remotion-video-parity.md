# Remotion video parity

Milestone M9.7 moves the existing public product film from `video` at Commons
commit `88fafd0063ecfb66eb8230ffeafa5cbefa2df353` into the private
`@agent-commons/video` workspace under `apps/video`.

## Preserved product surface

The composition, scene timing, synthetic identities, explanatory script,
operator screenshot, and original procedural score are unchanged. The source
describes only implemented Commons behavior and contains no Relay credentials,
real contact codes, private repository names, personal paths, or production
addresses.

The video package does not import `agent-commons`, Relay storage, or Console
runtime code. It is a reproducible communication artifact, not part of the
published CLI or production Relay dependency graph.

## Pinned media

`apps/video/media-manifest.json` binds the two reviewed media inputs to the
frozen source commit:

- the 55-second repository-authored M4A score is pinned by SHA-256, byte size,
  MP4 marker, and M4A brand;
- the 1440x1000 synthetic Console screenshot is pinned by SHA-256, byte size,
  PNG format, width, and height.

The media check runs before rendering. An edit must be explicitly reviewed and
the manifest deliberately updated; changing the application and media together
cannot silently redefine the baseline.

## Real render gate

```bash
npm run test:gate:m9:video
```

The gate:

1. type-checks the complete Remotion source and verification scripts;
2. verifies both committed media inputs;
3. bundles the primary `CommonsIntroduction` composition;
4. renders one midpoint frame from each of the eight scenes;
5. requires every 1920x1080 PNG to meet bounded size, entropy, and channel
   variation checks;
6. renders frames 300 through 329 as H.264/AAC and verifies populated video and
   audio sample tables in the resulting MP4; and
7. gives every command an explicit deadline, tracks descendants and process
   groups, terminates them on all exit paths, and removes the temporary tree.

This is a real browser and encoder gate, not a component snapshot. Full output
of all 1,650 frames remains an explicit maintainer command because it is too
expensive for the bounded pull-request gate.

Remotion 4.0.499's legacy Webpack loader is incompatible with TypeScript 7.
The video workspace therefore pins TypeScript 5.9.3 and enables Remotion's
Rspack path. The Relay and CLI packages remain on the repository compiler and
are not constrained by the video toolchain.
