# v1 — Baseline

The pure-JS Draco decoder as originally ported, frozen as the optimization
baseline. Every later version is measured against this.

## Change

None — this is the reference point.

## Performance

Measured by `scripts/benchmark-versions.mjs` over the six heaviest sample meshes
(nemetona, LittlestTokyo, ferrari, venice_mask, rolex, kira), each decoder run in
its own process, 20 runs × 6 interleaved rounds, reported as the sum of per-asset
**min** decode time (the least-interrupted run — the most stable estimate for
CPU-bound work).

| decoder | total (ms) | vs WASM |
|---|---|---|
| WASM (`draco3d`) | 378.31 | — |
| **v1** | **535.38** | **1.42× slower** |

## Correctness

Byte-identical to the `draco3d` WASM decoder: face indices match exactly and all
attribute values match (maxAbsDiff 0) across all 18 samples
(`npm run verify -- --versions v1`).

## Profile (where the time goes)

97.6% of decode time is in the decoder's own JS (only ~1.5% GC), so the headroom
is algorithmic/micro-optimization rather than allocation. The hot subsystems:
mesh connectivity/topology reconstruction (~45%), entropy decoding (~22%), and
attribute prediction/transforms (~19%). See `benchmarks/OPTIMIZATION-PLAN.md`.
