#!/usr/bin/env node
// @ts-check
//
// Correctness gate: decodes every asset with the WASM reference decoder and
// with each JS version, and compares element-by-element (face indices exact,
// attribute values within epsilon). This is the FIRST gate — a version that
// fails here is wrong, and any speed it shows is meaningless.
//
//   node scripts/verify-decoder.mjs --versions v1,working
//   node scripts/verify-decoder.mjs samples/nemetona.glb --versions working
//
// Exits non-zero if any version mismatches the reference on any asset, so it
// can be chained: verify && benchmark.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	createJsDataAdapter,
	createWasmDataAdapter,
	compareDecoded,
	loadAssetParts,
	stageWorkingCopy,
	versionLoaderUrl
} from './lib/draco-bench-core.mjs';

const repoRoot = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const versionsDir = join( repoRoot, 'benchmarks', 'versions' );

await main();

async function main() {

	const opts = parseArgs( process.argv.slice( 2 ) );
	const assets = resolveAssets( opts.inputs );
	if ( assets.length === 0 ) throw new Error( 'No .glb/.drc assets found.' );

	const versions = opts.versions.length > 0 ? opts.versions : discoverVersions();
	for ( const v of versions ) {

		if ( v !== 'working' && ! existsSync( join( versionsDir, v, 'src', 'DRACOLoader.js' ) ) ) {

			throw new Error( `Unknown version "${ v }". Create it with: node scripts/snapshot-decoder.mjs ${ v }` );

		}

	}

	console.log( `Verifying [${ versions.join( ', ' ) }] vs WASM on ${ assets.length } asset(s), epsilon ${ opts.epsilon }\n` );

	const wasm = await createWasmDataAdapter();
	const jsAdapters = new Map();
	for ( const v of versions ) {

		jsAdapters.set( v, await createJsDataAdapter( v === 'working' ? stageWorkingCopy() : versionLoaderUrl( v ) ) );

	}

	let anyFail = false;

	for ( const asset of assets ) {

		const label = relative( process.cwd(), asset );
		const parts = loadAssetParts( asset );

		// Reference decode (once per part).
		const refs = parts.map( ( part ) => wasm.decodeToData( part ) );

		for ( const v of versions ) {

			const adapter = jsAdapters.get( v );
			let worstDiff = 0;
			const issues = [];

			for ( let i = 0; i < parts.length; i ++ ) {

				let report;
				try {

					const out = await adapter.decodeToData( parts[ i ] );
					report = compareDecoded( refs[ i ], out, opts.epsilon );

				} catch ( error ) {

					report = { ok: false, problems: [ 'threw: ' + ( error instanceof Error ? error.message : String( error ) ) ], maxAbsDiff: NaN };

				}

				if ( report.maxAbsDiff > worstDiff ) worstDiff = report.maxAbsDiff;
				if ( ! report.ok ) issues.push( `part ${ i }: ${ report.problems.join( '; ' ) }` );

			}

			const ok = issues.length === 0;
			if ( ! ok ) anyFail = true;
			const tag = ok ? 'PASS' : 'FAIL';
			console.log( `  ${ tag }  ${ pad( v, 10 ) } ${ pad( label, 30 ) } maxAbsDiff ${ worstDiff }` );
			for ( const issue of issues ) console.log( `          ${ issue }` );

		}

	}

	console.log( anyFail ? '\nVERIFY FAILED — at least one version diverges from WASM.' : '\nVERIFY OK — all versions match WASM.' );
	process.exit( anyFail ? 1 : 0 );

}

function discoverVersions() {

	const frozen = existsSync( versionsDir )
		? readdirSync( versionsDir, { withFileTypes: true } ).filter( ( e ) => e.isDirectory() ).map( ( e ) => e.name ).sort()
		: [];
	return [ ...frozen, 'working' ];

}

function resolveAssets( inputs ) {

	const list = inputs.length > 0 ? inputs : [ 'samples' ];
	const assets = [];
	for ( const input of list ) {

		const p = resolve( process.cwd(), input );
		if ( ! existsSync( p ) ) throw new Error( `Input does not exist: ${ input }` );
		if ( statSync( p ).isDirectory() ) {

			for ( const entry of readdirSync( p ) ) {

				const ext = extname( entry ).toLowerCase();
				if ( ext === '.glb' || ext === '.drc' ) assets.push( join( p, entry ) );

			}

		} else {

			assets.push( p );

		}

	}

	return assets.sort();

}

function parseArgs( args ) {

	const opts = { inputs: [], versions: [], epsilon: 1e-4 };
	for ( let i = 0; i < args.length; i ++ ) {

		const arg = args[ i ];
		if ( arg === '--versions' ) opts.versions = args[ ++ i ].split( ',' ).map( ( s ) => s.trim() ).filter( Boolean );
		else if ( arg === '--epsilon' ) opts.epsilon = Number( args[ ++ i ] );
		else if ( arg.startsWith( '-' ) ) throw new Error( `Unknown option: ${ arg }` );
		else opts.inputs.push( arg );

	}

	return opts;

}

function pad( s, n ) { return String( s ).padEnd( n ); }
