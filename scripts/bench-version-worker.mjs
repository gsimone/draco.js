#!/usr/bin/env node
// @ts-check
//
// Internal worker for benchmark-versions.mjs. Benchmarks exactly ONE decoder
// (a frozen version, the live `working` source, or WASM) over a set of assets,
// in its own pristine process, and prints the result as JSON on stdout.
//
// Running each decoder in a separate process is deliberate: it gives every
// version a clean JIT / inline-cache state, so comparing two variants of the
// same code is not confounded by cross-contamination.
//
// Usage (invoked by the orchestrator, not by hand):
//   node scripts/bench-version-worker.mjs --decoder working --assets a.glb,b.glb --runs 12 --warmup 3
//   node scripts/bench-version-worker.mjs --decoder version --name v1 --assets … --runs …
//   node scripts/bench-version-worker.mjs --decoder wasm --assets … --runs …

import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import {
	createJsAdapter,
	createWasmAdapter,
	loadAssetParts,
	stageWorkingCopy,
	versionLoaderUrl,
	timingStats
} from './lib/draco-bench-core.mjs';

main().catch( ( error ) => {

	process.stderr.write( ( error && error.stack ? error.stack : String( error ) ) + '\n' );
	process.exit( 1 );

} );

async function main() {

	const opts = parseArgs( process.argv.slice( 2 ) );

	const adapter = await ( opts.decoder === 'wasm'
		? createWasmAdapter()
		: createJsAdapter( opts.decoder === 'working' ? stageWorkingCopy() : versionLoaderUrl( opts.name ) ) );

	const assets = [];
	for ( const assetPath of opts.assets ) {

		const parts = loadAssetParts( assetPath );
		assets.push( { path: assetPath, parts, result: await benchmark( adapter, parts, opts ) } );

	}

	process.stdout.write( JSON.stringify( { assets } ) );

}

async function benchmark( adapter, parts, opts ) {

	try {

		for ( let i = 0; i < opts.warmup; i ++ ) {

			for ( const part of parts ) await adapter.decode( part );

		}

		const samples = [];
		let stats = null;
		for ( let i = 0; i < opts.runs; i ++ ) {

			const start = performance.now();
			let agg = { points: 0, faces: 0, attributes: 0, attributeValues: 0 };
			for ( const part of parts ) {

				const s = await adapter.decode( part );
				agg.points += s.points; agg.faces += s.faces;
				agg.attributes += s.attributes; agg.attributeValues += s.attributeValues;

			}
			samples.push( performance.now() - start );
			stats = agg;

		}

		return { timing: timingStats( samples ), samplesMs: samples, stats, error: null };

	} catch ( error ) {

		return { timing: null, stats: null, error: error instanceof Error ? error.message : String( error ) };

	}

}

function parseArgs( args ) {

	const opts = { decoder: 'working', name: '', assets: [], runs: 12, warmup: 3 };
	for ( let i = 0; i < args.length; i ++ ) {

		const arg = args[ i ];
		if ( arg === '--decoder' ) opts.decoder = args[ ++ i ];
		else if ( arg === '--name' ) opts.name = args[ ++ i ];
		else if ( arg === '--assets' ) opts.assets = args[ ++ i ].split( ',' ).map( ( p ) => resolve( process.cwd(), p ) );
		else if ( arg === '--runs' ) opts.runs = Number( args[ ++ i ] );
		else if ( arg === '--warmup' ) opts.warmup = Number( args[ ++ i ] );
		else throw new Error( `Unknown worker option: ${ arg }` );

	}

	return opts;

}
