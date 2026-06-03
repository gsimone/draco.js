# v2 — Bulk attribute extraction

Builds on [v1](../v1/README.md).

## Change

`DRACOLoader._extractAttributeData` previously called `PointAttribute.convertValue`
once per point into an intermediate **boxed `Array`**, then copied element-by-element
into the output — ~10% of decode time on attribute-heavy meshes.

Replaced with a new `PointAttribute.convertAllValues(numPoints, outArray)` that:
- hoists the cached typed-array view and the point→value mapping out of the
  per-point method dispatch, and
- collapses the common identity-mapped, tightly-packed, 4-byte case into a single
  `TypedArray.set(subarray)` (a bulk copy, like the WASM decoder's memcpy).

Sub-4-byte source types fall back to the exact per-point path, so output stays
bit-identical.

**Files:** `src/attributes/PointAttribute.js`, `src/DRACOLoader.js`.

## Performance

Same methodology as [v1](../v1/README.md) (6 heaviest meshes, sum of per-asset
min, 20 runs × 6 rounds).

| decoder | total (ms) | vs WASM | vs v1 |
|---|---|---|---|
| WASM (`draco3d`) | 378.31 | — | |
| v1 | 535.38 | 1.42× | — |
| **v2** | **475.73** | **1.26×** | **11.1% faster** |

Biggest gains on attribute-heavy meshes (ferrari 1.44×→1.21× vs WASM).

## Correctness

Byte-identical to WASM (maxAbsDiff 0) across all 18 samples
(`npm run verify -- --versions v2`).
