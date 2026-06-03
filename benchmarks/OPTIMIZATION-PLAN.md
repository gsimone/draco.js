# Decoder optimization plan

Goal: make the pure-JS Draco decoder significantly faster, closing the ~1.4×
gap to the `draco3d` WASM decoder — **without ever regressing correctness**
(output stays byte-for-byte identical to WASM).

## Guiding rule

Every change is gated by two questions, answered with data, never vibes:

1. **Is it still correct?** Output must match WASM (faces exact, attributes
   within epsilon).
2. **Is it actually faster?** Measured as `wasm vs v1 vs v2 …` on the same
   assets, same methodology, in isolated processes.

If a change isn't both correct and faster, it doesn't land.

## Profiling baseline (what we already know)

From `scripts/profile-draco.mjs` over the 4 heaviest meshes (nemetona,
LittlestTokyo, ferrari, venice_mask):

- **97.6%** of time is our own JS, **1.5%** GC → algorithmic/micro-opt problem,
  not allocation pressure. Real headroom exists.
- Hot self-time leaders:
  | % | function | file:line |
  |---|---|---|
  | 13% | `decodeSymbols` (rANS) | `ANSCoding.js:195` |
  | 9.6% | `_recomputeVerticesInternal` | `MeshAttributeCornerTable.js:153` |
  | 7.5% | `convertValue` | `PointAttribute.js:121` |
  | 7.4% | `traverseFromCorner` | `DepthFirstTraverser.js:73` |
  | 5.1% | `_assignPointsToCorners` | `MeshEdgebreakerDecoderImpl.js:948` |
  | 3.9% | `computeParallelogramPrediction` | `MeshPredictionSchemeParallelogramShared.js:25` |

The tight inner loops (rANS, `convertValue` fast paths) are already hand-tuned.
The remaining wins are structural.

## Phase 0 — Versioned comparison harness (prerequisite, build first)

We need to run **wasm vs v1 vs v2 (vs vN)** at any time. Design:

### Version storage

- A **frozen version** lives at `benchmarks/versions/<name>/` containing a copy
  of `src/` plus a `package.json` (`{"type":"module"}`, so its `.js` import as
  ESM) and a `meta.json` (git commit, timestamp, description). Once written it
  is immutable — a real reference point.
- The **working version** is always the live `./src/`. It is staged into a temp
  dir with the same ESM seam on each run, so it picks up uncommitted edits. Its
  name in reports is `working`.

### Tools

- `scripts/snapshot-decoder.mjs <name> [description]` — freezes the current
  `src/` into `benchmarks/versions/<name>/`. This is how we mint `v1`, `v2`, …
- `scripts/benchmark-versions.mjs [assets…] --versions v1,working --runs N` —
  the comparison driver. Resolves each version + WASM, runs them, prints a
  comparison table, writes `benchmarks/versions-latest.json`.
- `scripts/bench-version-worker.mjs` — internal: benchmarks ONE decoder in its
  own child process. **Process isolation per version** is the whole point — it
  removes JIT/inline-cache cross-contamination between two variants of the same
  code, so an A/B/C result is trustworthy.

### Methodology (identical across versions)

- Same assets, same `--runs` / `--warmup`.
- Each version benchmarked in a fresh `node` process (pristine JIT).
- Report per-asset and summary: absolute median ms for each version + WASM, and
  pairwise ratios — `v2/v1` (our speedup) and `version/wasm` (gap to native).

### Correctness gate (BUILT)

- `scripts/verify-decoder.mjs [assets] --versions …` decodes each sample with
  WASM (reference) and every JS version and compares element-by-element (face
  indices exact; attribute values within epsilon). Exits non-zero on any
  mismatch. Baseline run: all 18 samples match WASM with **maxAbsDiff 0**.
- `benchmark-versions.mjs --verify` runs this gate first and aborts the timing
  run if it fails — enforcing the order **correctness → faster → iterate**.

### Canonical iteration loop

```sh
# edit ./src, then gate + measure the whole chain in one shot:
node scripts/benchmark-versions.mjs samples/nemetona.glb samples/ferrari.glb \
  samples/LittlestTokyo.glb samples/venice_mask.glb \
  --versions v1,v2,working --runs 20 --verify
# the summary prints `working vs v1 (baseline)` AND `working vs <prev> (previous)`
# so a new version can't regress against the baseline OR the step before it.
# when correct AND faster → node scripts/snapshot-decoder.mjs vN "<what changed>"
```

### Phase 0 steps

1. Build the three scripts above + shared core (`scripts/lib/`).
2. `snapshot-decoder.mjs v1` → freeze today's decoder as the baseline.
3. Run `benchmark-versions.mjs --versions v1 --wasm` → record baseline numbers.
4. From here, `working` is the candidate; we compare `working` vs `v1` vs `wasm`
   on every change, and snapshot milestones (`v2`, `v3`, …) as we lock them in.

## Phase 1 — Bulk attribute extraction (DONE → v2)

`_extractAttributeData` (`DRACOLoader.js:284`) called `convertValue` per point
into a **boxed `Array` temp**, then copied element-by-element (~10% of decode).

Replaced with `PointAttribute.convertAllValues(numPoints, outArray)`, which
hoists the cached typed-array view + the point→value mapping out of the
per-point method dispatch, and collapses the common identity-mapped, packed,
4-byte case into a single `TypedArray.set(subarray)`. Sub-4-byte source types
fall back to the exact per-point path, so output stays bit-identical.

**Result (min-based, interleaved rounds):** byte-identical to WASM
(maxAbsDiff 0 on all 18 samples), **~11% faster than v1**, gap to WASM ~1.25×
(from ~1.44×). Biggest wins on attribute-heavy meshes (ferrari 1.44×→1.19×).
Frozen as `benchmarks/versions/v2/`.

### Harness hardening done alongside

The first chain run showed identical code (v2 vs working) drifting 4%, so the
driver now runs **interleaved rounds** (`--rounds`, default 3 — all decoders
once per round, repeated) and bases the non-regression verdict on **sum of
min** (the least-interrupted run), with median shown alongside. Identical code
now reads `~same` (<1%), so sub-2% regressions are detectable.

## Phase 2 — De-churn the attribute traversal/sequencer (DONE → v3)

**Result (min-based, interleaved rounds):** byte-identical to WASM (all 18
samples), **+2.8% over v2, +11.4% over v1**, gap to WASM **1.20×** (from 1.41× at
v1). As predicted, the gains landed on connectivity-bound meshes that Phase 1
didn't touch — venice_mask 1.15×, nemetona 1.21×. Chain is monotonic
(718.7 < 739.6 < 810.8 ms min). Frozen as `benchmarks/versions/v3/`.

<details><summary>design</summary>


Re-profiling on v2 shows the connectivity/topology subsystem is ~45% of decode,
and the most *removable* slice (~18%) is the attribute-sequence traversal +
observer + sequencer. The smoking gun is in the per-vertex observer hot loop
(`MeshAttributeIndicesEncodingObserver.onNewVertexVisited`, run once per vertex
per attribute decoder):

```js
this._sequencer.addPointId(pointId);                                   // _outPointIds.push()
this._encodingData.encodedAttributeValueIndexToCornerMap.push(corner); // plain Array.push()
```

Both targets are **plain, dynamically-grown JS arrays** (`_outPointIds = []`,
`encodedAttributeValueIndexToCornerMap = []`) — so every vertex pays array-growth
realloc + boxed-number storage, and that drives most of the ~2% GC. The rest of
the codebase already uses the right pattern (preallocated `Int32Array(N)` +
counter; e.g. `_recomputeVerticesInternal`, and `vertexToEncodedAttributeValue-
IndexMap` which is already typed).

The change:

- Preallocate `encodedAttributeValueIndexToCornerMap` and `_outPointIds` as
  `Int32Array` sized to the corner table's vertex count (the exact upper bound
  on visits, already passed to `encodingData.init`), write by counter, then
  expose an exact-length `subarray(0, count)` view (consumers read
  `dataToCornerMap.length` / `pointIds.length`, so the view must be exact).
- Inline `pointId = mesh.faces_[corner]` in the observer (corner already encodes
  `faceIndex*3 + localIndex`), dropping the `faceVertex()` dispatch + the
  `/3`,`%3` per vertex.
- Use direct field writes instead of the `numValues` getter/setter per vertex.

**Deliberately NOT doing full observer→traverser fusion.** The profile shows
`traverseFromCorner`'s 9.7% is its own traversal work (array reads + loop), not
the observer call, and the observer call site is monomorphic (so already cheap).
Fusing would couple the generic DFS traverser to encoding data for negligible
gain. The win here is removing allocation/boxing/GC, not dispatch.

Gate: verify vs WASM, then `working` vs v1 (baseline) and v2 (previous). Expected
~3–7%, concentrated on the connectivity-bound meshes (nemetona, LittlestTokyo)
that Phase 1 didn't help. If correct AND faster → snapshot `v3`.
</details>

## v4 attempt — MeshAttributeCornerTable micro-opts (REJECTED, no measurable gain)

`_recomputeVerticesInternal` is the #1 self-time hotspot on v3 (~13.7%). Tried
two targeted micro-opts: (a) build `oppositeCornerArray` from the base table's
flat `Int32Array` instead of polymorphic `ct.opposite(c)` per corner, and (b)
remove a redundant second `actC % 3` division in the swing-right loop.

**Result:** byte-identical to WASM, but **not measurably faster** — a
high-confidence run (25 runs × 5 rounds) put working vs v3 at ~same
(618.65 vs 619.58 ms min, 0.15%). A noisier first run had hinted at ~3%, but it
didn't hold up. Per the guiding rule (correct **and** faster), this was
**reverted** — `src` stays equal to v3, and no v4 is minted.

Takeaway: the 13.7% is dominated by inherent random-access memory work (the
swing-right loop chasing `baseOpp[pv]` around vertex rings = cache misses, plus
`cornerToVertex` scatter writes), not dispatch or arithmetic. It's largely
memory-latency-bound, so scalar micro-opts can't move it. A real win here would
need an algorithmic change (better locality), which is high-risk. Next real
levers are more likely in the prediction transforms (in aggregate ~19%) — or we
accept v3 (1.20× WASM) is near the practical floor for the connectivity path.

## v4 attempt #2 — fuse parallelogram predictor + Wrap transform (REJECTED)

Parallelogram prediction (~5%) + Wrap transform (~4.6%) are the two biggest
prediction-path functions and the common position-attribute pairing. The generic
loop makes two calls + a `predVals` round-trip per entry; fused them into one
component pass (inlined predict + clamp + unwrap), with a fallback to the generic
path for any non-Wrap transform.

**Result:** byte-identical to WASM, but **not faster** — high-confidence run
(20 runs × 8 rounds) gave working vs v3 ~same (464.08 vs 463.93 ms min); a few
assets edged faster but nemetona went ~5% slower. **Reverted.**

Same lesson as v4 attempt #1: V8 already inlines those monomorphic calls, and the
real cost is the random-access reads (`vertexToDataMap[cornerToVertex[…]]`,
`inData[…]`) — cache misses that fusion can't remove. The prediction transforms
are memory-bound, not call-bound.

## v4 attempt #3 — slot-indexed rANS decode table (research-informed, REJECTED)

The biggest single hotspot is `decodeSymbols` (rANS, ~20%). Researched the rANS
literature (ryg's "rANS in practice", ryg_rans, the interleaved-entropy-coders
paper, Draco's rans.decoding spec) for a decode-side win:

- **Interleaved / SIMD rANS** (the headline speedups) require the *encoder* to
  interleave independent streams — Draco's bitstream is fixed — and JS has no
  SIMD. Not applicable.
- Tried the one single-stream idea: a **slot-indexed decode table** so the state
  update reads `freq[rem]`/`cumBase[rem]` directly (one cache line, interleaved)
  instead of the dependent `lut[rem] → symbol → prob[symbol]` chain.

**Result:** byte-identical to WASM, but **0.7% slower** overall (kira −6.1%,
LittlestTokyo −3.3%) at high confidence (20 runs × 6 rounds). **Reverted.**

Why it lost — and it's instructive: our existing table is already the
cache-optimal layout. `prob[symbol]`/`cumProb[symbol]` are tiny (`numSymbols`
entries) and stay L1-resident, so the "dependent" loads are nearly free; the
slot-indexed tables are `ransPrecision`-sized (up to 2^20) and accessed at random
`rem`, so they trade cheap cached loads for expensive random ones. The
dependency-chain shortening can't pay for the worse cache behaviour. The research
confirmed the structure we already had is the recommended one.

## Conclusion: v3 is the practical floor (~1.20× WASM)

Three rigorous attempts past v3 — corner-table micro-opts, parallelogram+Wrap
fusion, and a research-informed slot-indexed rANS table — all came back within
noise or slightly negative. The remaining cost is split between work that's
*fundamental* (entropy must use JS doubles where its arithmetic overflows 32 bits;
SIMD/interleaved rANS need encoder cooperation + hardware JS lacks) and work
that's *memory-latency-bound* (random-access connectivity + prediction reads).
Neither yields to scalar micro-optimization, and the hot paths already use the
cache-optimal data layouts. Beating ~1.20× would require SIMD (not available in
plain JS) or Web Worker parallelism across primitives (a different axis — real
apps, not single-payload latency). **Recommendation: lock in v3** and update the
README's "~1.4–1.6×" claim to the measured ~1.20×.

## Rejected: corner-index arithmetic micro-opt

Considered precomputing `cornerToFace` / `cornerLocalIndex` tables to replace the
pervasive `(c/3)|0` and `c%3`. **Measured and rejected:** `(c/3)|0` runs in ~1ns
(V8 strength-reduces division by the constant 3); a reciprocal-multiply
replacement benchmarked **10× slower**. Not a lever.

## Notes on the ceiling

The two biggest raw buckets are the least movable: entropy (`decodeSymbols`,
~22%) must use JS doubles where its `state*prob` / `state*256+byte` arithmetic
overflows 32 bits (WASM uses native ints), and base edgebreaker connectivity
(~12%) is inherent topology work. So closing the remaining gap to WASM means
stacking several medium wins (Phase 2, then `MeshAttributeCornerTable` rebuild,
then batching the prediction transforms), not one silver bullet.

## Tracking progress

`benchmarks/versions-latest.json` is the running scoreboard. Each locked-in
milestone gets its own frozen `benchmarks/versions/vN/` so we can always
re-run the full `wasm vs v1 vs v2 … vs vN` comparison and see the trajectory.
