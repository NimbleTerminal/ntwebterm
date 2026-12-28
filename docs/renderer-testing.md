# Renderer regression testing

A small update should produce the same pixels as a full repaint. It should
also avoid unnecessary work. We test those properties separately because a
renderer that repaints every cell can still produce a perfect image.

## Quick start

From the repository root, with Bun, Node.js and the project's Zig toolchain
installed, run these commands.

```sh
bun install --frozen-lockfile
bun run build:wasm
bunx playwright install chromium --only-shell
bun test
bun run test:repaint
```

On Linux, add `--with-deps` to the Playwright install command if the browser
needs system libraries. The [repaint runner](../bench/repaint-check.mjs)
starts and stops its own local Vite server. It needs no shell session or PTY.
The [CI test job](../.github/workflows/ci.yml) runs the Bun suite and the
Canvas2D comparison in headless Chromium on pull requests and pushes to main.
A macOS job then repeats both and adds the GPU backends; see [GPU runs](#gpu-runs).

## What the comparison checks

Two terminals in one browser page receive the same operations. One follows
the normal renderer path. The other forces a full repaint before every
comparison. The runner checks every RGBA pixel at device pixel ratios 1,
1.25 and 2. It also checks that the first hover changes the image and that
Canvas2D handles it without fetching the entire viewport.

Each scale gets 15 fixed steps followed by 300 seeded batches of one to three
operations. The fixed steps exercise link hover, blinking, block glyphs,
Kitty image placement, selection, alternate screen, scrolling and resizing.
The random sequence mixes those kinds of state changes with cursor movement,
erasure, wide characters, combining marks, bidirectional text, shaped Arabic
runs and Devanagari marks that overflow their row. The runner
controls blink phase and frame boundaries so both terminals see the same state.

The two terminals share the rendering implementation. A bug common to both
paths can pass this comparison. Keep the [multilingual reference image
suite](../bench/results/multilingual/README.md) for changes to glyphs, font
metrics and layout. It compares against reviewed screenshots on macOS arm64.

## Reproduce a failure

The default seed is `0xb0bacafe`. Override the seed and random batch count
to replay a run or explore a longer sequence.

```sh
REPAINT_SEED=42 REPAINT_STEPS=600 bun run test:repaint
```

On a pixel mismatch the runner stops at the first differing frame. CI uploads
the `repaint-failure` artifact for seven days. Locally, look under
`.vite/repaint/<backend>-<decimal-seed>-<dpr>/`.

- `incremental.png` shows what the normal renderer left on the canvas.
- `full.png` shows the forced repaint.
- `trace.json` records the backend, seed, batch count, scale, zero-based step,
  first differing device pixel and operations through the failure.

Replay on the same revision with the recorded seed and batch count. Inspect
the last batch and earlier operations affecting that row. Reduce the sequence
to a focused regression test before changing the renderer. A difference has
no saved baseline to update here. Both paths must agree.

## GPU runs

On a machine with Chrome and the requested backend available, run each backend
explicitly. The runner fails if the requested backend cannot initialize.
Each comparison stays within one backend. GPU canvases are copied to a 2D
canvas for readback before presentation. Readback makes this a correctness
test and unsuitable for frame-time measurements.

```sh
CHROME_CHANNEL=chrome REPAINT_BACKEND=webgl bun run test:repaint
CHROME_CHANNEL=chrome REPAINT_BACKEND=webgpu bun run test:repaint
```

CI runs all three backends on macOS. The
[`test (macOS on …)` job](../.github/workflows/ci.yml) starts after every
Linux job has passed. It repeats the Bun suite and the Canvas2D comparison,
then runs the WebGL2 and WebGPU comparisons with Playwright's Chromium
(`CHROME_CHANNEL=chromium`). Its runner is the one named by the
`MACOS_RUNNER` repository or organization variable, or GitHub's
`macos-latest` when that is unset.

The [`gpu` workflow](../.github/workflows/gpu.yml) runs only the two GPU
comparisons. Start it by hand and name a runner, to learn whether that kind
of runner has a usable GPU.

## Work-count tests

Use Bun spies or counters at the expensive operation. Count work during the
event under test, excluding setup and unrelated frames. These checks run
with `bun test` and avoid machine-dependent timing limits.

| Test                                           | Property                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [Screen rows](../lib/ghostty-line.test.ts)     | Mouse reporting and hover share a row decode and never read the full viewport.                                            |
| [Link providers](../lib/link-detector.test.ts) | Output alone triggers no scan. Repeated misses on an unchanged row share a result.                                        |
| [Input echo](../lib/terminal.test.ts)          | Drag reports reach the application immediately and their writes share a scheduled paint.                                  |
| [Canvas2D](../lib/renderer-canvas2d.test.ts)   | Small edits, blink and hover read affected rows, plus neighbors needed for glyph overflow. Dense changes use a bulk read. |

## Credit

Thanks to the Ghostty contributors for two particularly useful examples.
Their [incremental render-state tests](https://github.com/ghostty-org/ghostty/blob/573c4a21e02311ae87844af26b6a7a179f82858e/src/terminal/render.zig#L3107-L3252)
compare seeded operations against a fresh rebuild. We borrowed the seed and
applied the same idea to browser pixels. Their [inactive-link allocation
test](https://github.com/ghostty-org/ghostty/blob/573c4a21e02311ae87844af26b6a7a179f82858e/src/renderer/link.zig#L278-L337)
uses an allocator that fails on the first allocation. Our work-count tests
apply that principle to viewport reads, provider scans and paints.
