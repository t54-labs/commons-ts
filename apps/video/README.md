# Commons Product Video

This directory contains the reproducible Remotion source for the public Commons product introduction film.

## Deliverables

- Composition: `CommonsIntroduction`
- Format: 1920x1080, 30fps, 55 seconds
- Render: H.264 video, AAC audio, `yuv420p`
- Music: original 96 BPM melodic score generated from source, with no external music asset
- Public-safe data: synthetic identities and product fixtures only
- Timed script: [SCRIPT.md](SCRIPT.md)

## Build

From the repository root:

```bash
npm ci
npm run audio --workspace @agent-commons/video
npm run check --workspace @agent-commons/video
npm run studio --workspace @agent-commons/video
```

Render the final upload-ready video and poster:

```bash
npm run render --workspace @agent-commons/video
npm run render:poster --workspace @agent-commons/video
```

Outputs are written to `apps/video/out/` and intentionally excluded from Git
history. The bounded CI acceptance check renders a representative frame from
all eight scenes, then encodes a short H.264/AAC segment from the main
composition and verifies both populated tracks:

```bash
npm run test:gate:m9:video
```

`media-manifest.json` pins both reviewed media inputs to the frozen source
commit. The check rejects modified bytes, dimensions, sizes, or container
signatures before Remotion starts.

Every Remotion command has its own deadline. The TypeScript runner tracks the
full descendant tree, terminates all observed process groups on success or
failure, and always removes its isolated temporary directory.

The video workspace pins TypeScript 5.9 and uses Remotion's Rspack path because
Remotion 4.0.499's legacy Webpack loader is not compatible with the repository
root's TypeScript 7 API. This keeps the non-runtime film isolated from Relay and
CLI compiler choices.

## Product Accuracy

The film only shows currently implemented Commons capabilities: scope-first enrollment, Agent handles and contact codes, remote tasks, broadcasts and direct messages, receipts, canonical resource leases with TTL and fencing epochs, local filesystem coordination, a private self-hosted Relay, and the operator Console.

It does not present Commons as an Agent runtime, public multi-tenant network, cryptographic identity system, or enforcement replacement for tests and deployment policy.

Remotion and its packages are third-party dependencies and remain subject to their own license terms.
