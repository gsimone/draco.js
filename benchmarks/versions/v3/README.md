# v3 — De-churned attribute traversal/sequencer

Builds on [v2](../v2/README.md). Current head of the optimization line.

## Change

The per-vertex attribute-traversal observer (`onNewVertexVisited`, run once per
vertex per attribute decoder) appended to two **plain, dynamically-grown JS
arrays** via `Array.push()` — `_outPointIds` and
`encodedAttributeValueIndexToCornerMap` — so every vertex paid array-growth
realloc + boxed-number storage, which also drove most of the GC.

Changes:
- Preallocate both accumulators as `Int32Array` sized to the corner table's
  vertex count (the exact upper bound on visits), write by counter, then expose
  an exact-length `subarray(0, count)` view (consumers read `.length`).
- Inline `pointId = mesh.faces_[corner]` in the observer (the corner already
  encodes `faceIndex*3 + localIndex`), dropping the `faceVertex()` dispatch and a
  divide/modulo per vertex.
- Direct field writes instead of the `numValues` getter/setter per vertex.

**Files:** `src/compression/mesh/MeshEdgebreakerDecoderImpl.js`,
`src/compression/mesh/traverser/MeshAttributeIndicesEncodingObserver.js`,
`src/compression/mesh/traverser/MeshTraversalSequencer.js`.

## Performance

Same methodology as [v1](../v1/README.md) (6 heaviest meshes, sum of per-asset
min, 20 runs × 6 rounds).

| decoder | total (ms) | vs WASM | vs prev (v2) | vs v1 |
|---|---|---|---|---|
| WASM (`draco3d`) | 378.31 | — | | |
| v1 | 535.38 | 1.42× | | — |
| v2 | 475.73 | 1.26× | — | +11.1% |
| **v3** | **459.35** | **1.21×** | **+3.4%** | **+14.2%** |

Gains land on the connectivity-bound meshes that v2 didn't help (nemetona,
LittlestTokyo).

## Correctness

Byte-identical to WASM (maxAbsDiff 0) across all 18 samples
(`npm run verify -- --versions v3`).

## Note on what's past v3

Two further rigorously-measured attempts (corner-table micro-opts; fusing the
parallelogram predictor with the Wrap transform) both came back within noise and
were reverted — the remaining cost is either fundamental (entropy must use JS
doubles where WASM uses native ints) or memory-latency-bound (random-access
connectivity/prediction reads). v3 (~1.21× WASM) is the current practical floor
for scalar JS. See `benchmarks/OPTIMIZATION-PLAN.md`.
