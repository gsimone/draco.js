#!/usr/bin/env node
// @ts-check
//
// CPU self-time profiler for the pure-JS Draco decoder.
//
// Decodes one or more assets in a tight loop under V8's sampling profiler,
// then aggregates SELF time per function so the actual hot spots surface
// (file:line — clickable). This is the "where is the time going" tool;
// benchmark-draco.mjs is the "how fast overall vs wasm" tool.
//
//   node scripts/profile-draco.mjs samples/nemetona.glb --iterations 30
//   node scripts/profile-draco.mjs samples/nemetona.glb samples/ferrari.glb --top 40
//
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Session } from 'node:inspector/promises';

const repoRoot = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

main().catch( ( error ) => {

	console.error( error && error.stack ? error.stack : error );
	process.exitCode = 1;

} );

async function main() {

	const options = parseArgs( process.argv.slice( 2 ) );

	// Build a fresh ESM copy of src/ so Node imports the .js files as modules.
	const loaderUrl = prepareEsmSourceCopy();
	const module = await import( loaderUrl );
	const loader = new module.DRACOLoader();

	// Collect Draco payloads from every input asset.
	const parts = [];
	for ( const input of options.inputs ) {

		const assetPath = resolve( process.cwd(), input );
		for ( const part of partsFromAsset( assetPath ) ) parts.push( part );

	}

	if ( parts.length === 0 ) throw new Error( 'No Draco payloads found in the given assets.' );

	console.log( `Loaded ${ parts.length } Draco payload(s) from ${ options.inputs.length } asset(s).` );

	// Warm up so we profile steady-state (JIT-compiled) code, not the cold path.
	for ( let i = 0; i < options.warmup; i ++ ) {

		for ( const part of parts ) await decode( loader, part );

	}

	// --- Capture a CPU profile across the timed loop. ---
	const session = new Session();
	session.connect();
	await session.post( 'Profiler.enable' );
	// 100us sampling = finer-grained self-time attribution than the 1ms default.
	await session.post( 'Profiler.setSamplingInterval', { interval: 100 } );
	await session.post( 'Profiler.start' );

	const start = performance.now();
	for ( let i = 0; i < options.iterations; i ++ ) {

		for ( const part of parts ) await decode( loader, part );

	}
	const wallMs = performance.now() - start;

	const { profile } = await session.post( 'Profiler.stop' );
	session.disconnect();

	const perDecode = wallMs / ( options.iterations * parts.length );
	console.log( `Ran ${ options.iterations } iteration(s): ${ wallMs.toFixed( 1 ) } ms total, ${ perDecode.toFixed( 3 ) } ms / payload decode.\n` );

	report( profile, options );

	if ( options.out ) {

		writeFileSync( options.out, JSON.stringify( profile ) );
		console.log( `\nRaw .cpuprofile written to ${ relative( process.cwd(), options.out ) } (open in Chrome DevTools > Performance).` );

	}

}

/**
 * Aggregate the V8 sampling profile into self-time per function and per source
 * file, then print the hottest entries.
 */
function report( profile, options ) {

	const { nodes, samples, timeDeltas } = profile;
	const byId = new Map();
	for ( const node of nodes ) byId.set( node.id, node );

	// Self time = time attributed to a sample's leaf node.
	const selfByNode = new Map();
	let total = 0;
	for ( let i = 0; i < samples.length; i ++ ) {

		const dt = timeDeltas[ i ] || 0;
		if ( dt <= 0 ) continue;
		selfByNode.set( samples[ i ], ( selfByNode.get( samples[ i ] ) || 0 ) + dt );
		total += dt;

	}

	const fnRows = [];
	const fileTotals = new Map();
	for ( const [ id, us ] of selfByNode ) {

		const node = byId.get( id );
		if ( ! node ) continue;
		const cf = node.callFrame;
		const where = locationOf( cf );
		fnRows.push( { name: cf.functionName || '(anonymous)', where, us, kind: classify( cf ) } );
		fileTotals.set( where.file, ( fileTotals.get( where.file ) || 0 ) + us );

	}

	fnRows.sort( ( a, b ) => b.us - a.us );

	const totalMs = total / 1000;
	console.log( `=== Self time by FUNCTION (top ${ options.top }) — total ${ totalMs.toFixed( 1 ) } ms sampled ===` );
	console.log( pad( 'self%', 7 ), pad( 'ms', 9 ), pad( 'function', 46 ), 'location' );
	for ( const row of fnRows.slice( 0, options.top ) ) {

		const pct = ( row.us / total ) * 100;
		console.log(
			pad( pct.toFixed( 1 ), 7 ),
			pad( ( row.us / 1000 ).toFixed( 2 ), 9 ),
			pad( truncate( row.name, 46 ), 46 ),
			row.where.label
		);

	}

	// Roll up by source file — tells you which module to open first.
	const fileRows = [ ...fileTotals ].map( ( [ file, us ] ) => ( { file, us } ) );
	fileRows.sort( ( a, b ) => b.us - a.us );
	console.log( `\n=== Self time by FILE (top 20) ===` );
	console.log( pad( 'self%', 7 ), pad( 'ms', 9 ), 'file' );
	for ( const row of fileRows.slice( 0, 20 ) ) {

		const pct = ( row.us / total ) * 100;
		console.log( pad( pct.toFixed( 1 ), 7 ), pad( ( row.us / 1000 ).toFixed( 2 ), 9 ), prettyFile( row.file ) );

	}

	// How much time is JS we can optimize vs GC / builtins / native.
	const buckets = new Map();
	for ( const row of fnRows ) buckets.set( row.kind, ( buckets.get( row.kind ) || 0 ) + row.us );
	console.log( `\n=== Self time by CATEGORY ===` );
	for ( const [ kind, us ] of [ ...buckets ].sort( ( a, b ) => b[ 1 ] - a[ 1 ] ) ) {

		console.log( pad( ( ( us / total ) * 100 ).toFixed( 1 ), 7 ), pad( ( us / 1000 ).toFixed( 2 ), 9 ), kind );

	}

}

function classify( cf ) {

	const url = cf.url || '';
	const name = cf.functionName || '';
	if ( name === '(garbage collector)' ) return 'gc';
	if ( name === '(program)' || name === '(idle)' || name === '(root)' ) return 'vm';
	if ( ! url || cf.scriptId === '0' ) return 'native/builtin';
	if ( url.includes( '/src/' ) || url.includes( 'benchmark-draco-esm' ) ) return 'decoder (ours)';
	return 'other js';

}

function locationOf( cf ) {

	const file = cf.url ? cf.url.replace( /^file:\/\// , '' ) : ( cf.functionName ? `<${ cf.functionName }>` : '<native>' );
	const line = ( cf.lineNumber ?? - 1 ) + 1;
	const label = cf.url ? `${ prettyFile( file ) }:${ line }` : file;
	return { file, line, label };

}

function prettyFile( file ) {

	const marker = 'benchmark-draco-esm/';
	const idx = file.indexOf( marker );
	if ( idx !== - 1 ) return file.slice( idx + marker.length );
	const nm = file.lastIndexOf( 'node_modules/' );
	if ( nm !== - 1 ) return file.slice( nm );
	return file.startsWith( repoRoot ) ? relative( repoRoot, file ) : file;

}

// --- decode plumbing (mirrors benchmark-draco.mjs) ---

function decode( loader, part ) {

	return new Promise( ( resolveP, reject ) => {

		loader.decodeDracoFile( part.buffer.slice( 0 ), ( geometry ) => {

			if ( geometry && geometry.dispose ) geometry.dispose();
			resolveP();

		}, part.attributeIDs, part.attributeTypes, undefined, reject );

	} );

}

function partsFromAsset( assetPath ) {

	const ext = extname( assetPath ).toLowerCase();
	const bytes = readFileSync( assetPath );

	if ( ext === '.drc' ) {

		return [ { id: 'drc:0', buffer: toArrayBuffer( bytes ), attributeIDs: null, attributeTypes: null } ];

	}

	if ( ext !== '.glb' ) throw new Error( `Unsupported input (use .glb or .drc): ${ assetPath }` );

	const data = toUint8Array( bytes );
	const view = new DataView( data.buffer, data.byteOffset, data.byteLength );
	if ( view.getUint32( 0, true ) !== 0x46546c67 ) throw new Error( `${ assetPath } is not a valid GLB.` );

	const declaredLength = view.getUint32( 8, true );
	let json = null;
	let bin = null;
	let offset = 12;
	while ( offset + 8 <= declaredLength ) {

		const chunkLength = view.getUint32( offset, true );
		const chunkType = view.getUint32( offset + 4, true );
		const chunkStart = offset + 8;
		const chunk = data.subarray( chunkStart, chunkStart + chunkLength );
		if ( chunkType === 0x4e4f534a ) json = JSON.parse( new TextDecoder().decode( chunk ) );
		else if ( chunkType === 0x004e4942 ) bin = chunk;
		offset = chunkStart + chunkLength;

	}

	if ( ! json ) throw new Error( `${ assetPath } has no JSON chunk.` );

	const buffers = ( json.buffers || [] ).map( ( def, index ) => {

		if ( index === 0 && ! def.uri && bin ) return bin.subarray( 0, def.byteLength || bin.byteLength );
		throw new Error( `${ assetPath }: external/data-uri buffers not supported in profiler.` );

	} );

	const parts = [];
	for ( const mesh of json.meshes || [] ) {

		for ( const primitive of mesh.primitives || [] ) {

			const ext2 = primitive.extensions && primitive.extensions.KHR_draco_mesh_compression;
			if ( ! ext2 ) continue;
			const bufferView = json.bufferViews[ ext2.bufferView ];
			const source = buffers[ bufferView.buffer || 0 ];
			const startByte = bufferView.byteOffset || 0;
			const attributeTypes = {};
			for ( const semantic in ext2.attributes ) attributeTypes[ semantic ] = 'Float32Array';
			parts.push( {
				id: `${ parts.length }`,
				buffer: source.buffer.slice( source.byteOffset + startByte, source.byteOffset + startByte + bufferView.byteLength ),
				attributeIDs: ext2.attributes,
				attributeTypes
			} );

		}

	}

	return parts;

}

function prepareEsmSourceCopy() {

	const contextRoot = join( repoRoot, '.context', 'benchmark-draco-esm' );
	const srcCopy = join( contextRoot, 'src' );
	rmSync( contextRoot, { recursive: true, force: true } );
	mkdirSync( contextRoot, { recursive: true } );
	cpSync( join( repoRoot, 'src' ), srcCopy, { recursive: true } );
	writeFileSync( join( contextRoot, 'package.json' ), JSON.stringify( { type: 'module' } ) + '\n' );
	return pathToFileURL( join( srcCopy, 'DRACOLoader.js' ) ).href;

}

function parseArgs( args ) {

	const options = { inputs: [], iterations: 30, warmup: 3, top: 30, out: null };
	for ( let i = 0; i < args.length; i ++ ) {

		const arg = args[ i ];
		if ( arg === '--iterations' || arg === '-i' ) options.iterations = Number( args[ ++ i ] );
		else if ( arg === '--warmup' ) options.warmup = Number( args[ ++ i ] );
		else if ( arg === '--top' ) options.top = Number( args[ ++ i ] );
		else if ( arg === '--out' ) options.out = resolve( process.cwd(), args[ ++ i ] );
		else if ( arg.startsWith( '-' ) ) throw new Error( `Unknown option: ${ arg }` );
		else options.inputs.push( arg );

	}

	if ( options.inputs.length === 0 ) options.inputs = [ 'samples/nemetona.glb' ];
	return options;

}

function pad( s, n ) { return String( s ).padStart( n ); }
function truncate( s, n ) { return s.length > n ? s.slice( 0, n - 1 ) + '…' : s; }
function toUint8Array( b ) { return new Uint8Array( b.buffer, b.byteOffset, b.byteLength ); }
function toArrayBuffer( b ) { return b.buffer.slice( b.byteOffset, b.byteOffset + b.byteLength ); }
