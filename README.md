# Draco.js

A pure-JavaScript [Draco](https://github.com/google/draco) mesh **loader** for
three.js. It's a drop-in `DRACOLoader` that decodes Draco-compressed triangle
meshes (the EdgeBreaker connectivity used by glTF's `KHR_draco_mesh_compression`)
directly in JavaScript.

**[Live demo →](https://mrdoob.github.io/draco.js/)**

Why a JS port instead of the official WASM build?

- **Small** — ~24 KB gzipped, vs ~104 KB for the `draco3d` WASM decoder + glue
  (~4.3× smaller).
- **Simple to ship** — one ES module. No `.wasm` fetch, no worker/glue setup,
  no cross-origin or CSP headaches.
- **Fast** — within ~1.2× of the WASM decoder on substantial meshes (it
  decodes byte-for-byte identical output; see [Correctness](#correctness)).

WASM is still faster in absolute terms — this trades a modest amount of decode
speed for a much smaller, simpler-to-deploy loader.

## Status

The EdgeBreaker triangle-mesh path is complete and is what glTF/Draco content
uses in practice (positions, normals, colors, texture coords, generic
attributes; quantization, octahedral-normal, and parallelogram/multi-parallelogram
prediction). Point-cloud, KD-tree, and the sequential connectivity paths, plus
metadata decoding, are not implemented yet.

## Usage

`DRACOLoader` is a drop-in replacement for three.js's own `DRACOLoader` — plug it
into `GLTFLoader` the usual way. There's no decoder path or WASM to configure
(`setDecoderPath` / `setDecoderConfig` are accepted but do nothing).

```js
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from './build/DRACOLoader.js';

const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader( new DRACOLoader() );

gltfLoader.load( 'model.glb', ( gltf ) => scene.add( gltf.scene ) );
```

It can also load standalone `.drc` files:

```js
const geometry = await new DRACOLoader().loadAsync( 'model.drc' ); // BufferGeometry
```

## Build

`npm run build` bundles `src/DRACOLoader.js` (via Rollup) into `build/DRACOLoader.js`
(readable ESM) and `build/DRACOLoader.min.js` (minified), with `three` kept
external. Prebuilt copies are checked in.

## Benchmark

`npm run benchmark:draco` runs the sample `.glb` files through both this
project's JavaScript decoder and the `draco3d` WASM decoder, then saves timing
data to `benchmarks/draco-latest.json`.

```sh
node scripts/benchmark-draco.mjs path/to/models --runs 20 --warmup 3 --out benchmarks/run.json
```

The input may be a `.glb`, `.gltf`, `.drc`, or a directory. Directory runs include
`.glb` and `.gltf` files by default; pass `--include-drc` to include standalone
Draco files too.

`npm run benchmark:browser` opens a local browser benchmark that measures
time-to-first-decompression with asset network parity: the selected asset bytes
are fetched once and reused for both decoders, while each decoder pays its own
browser delivery, worker/WASM initialization, and first decode cost. The page
renders a waterfall of network and work spans, and saves the same data to
`benchmarks/draco-browser-latest.json`.

```sh
node scripts/benchmark-draco-browser.mjs samples/duck.glb --open --once
```

On the six heaviest sample meshes (sum of per-asset min decode time, each decoder
in its own process), the JavaScript decoder currently runs at **~1.2×** the
`draco3d` WASM decoder — down from ~1.4× for the initial port (see
`benchmarks/OPTIMIZATION-PLAN.md` and `benchmarks/versions/` for the per-version
history).

### Comparing decoder versions

`npm run benchmark:versions` compares WASM against one or more frozen decoder
versions (under `benchmarks/versions/`) and/or the live `src/`, each in its own
process with interleaved rounds and a min-based, non-regression verdict:

```sh
node scripts/benchmark-versions.mjs --versions v1,v3,working --runs 20 --rounds 6
node scripts/snapshot-decoder.mjs v4 "describe the change"   # freeze src/ as a new version
node scripts/profile-draco.mjs samples/nemetona.glb          # CPU self-time hotspots
```

## Correctness

Output is validated against Google's reference `draco3d` WASM decoder: every
sample is decoded by both and compared element-by-element — face indices must
match exactly and per-point attribute values within a small epsilon. All
samples match.

```sh
npm run verify                 # gate every sample (and version) against WASM
```

## Project layout

```
src/          decoder source, mirroring draco/src/draco/ file-for-file
build/        bundled output (build/DRACOLoader.js + .min.js)
libs/         three.js's WASM Draco loader, vendored for the comparison
samples/      .drc and Draco-compressed .glb test models
scripts/      benchmark, versioned-comparison, verification, and profiling tools
benchmarks/   OPTIMIZATION-PLAN.md + frozen decoder versions (versions/)
index.html    JS-vs-WASM comparison viewer
```

## Credits

- Decoder logic is a port of [Google Draco](https://github.com/google/draco)
  (Apache-2.0); it mirrors the original C++ file structure.
- `DRACOLoader.js` follows the API of three.js's
  [`DRACOLoader`](https://github.com/mrdoob/three.js/blob/dev/examples/jsm/loaders/DRACOLoader.js)
  (MIT) so it drops into `GLTFLoader` unchanged.
