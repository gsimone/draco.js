#!/usr/bin/env node
// @ts-check

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';

const require = createRequire( import.meta.url );

/** @typedef {'glb' | 'gltf' | 'drc'} AssetKind */
/** @typedef {'js' | 'wasm'} DecoderName */

/**
 * @typedef {Object} CliOptions
 * @property {string} input
 * @property {number} runs
 * @property {number} warmup
 * @property {string} out
 * @property {boolean} includeDrc
 * @property {boolean} quiet
 */

/**
 * @typedef {Object} DracoPart
 * @property {string} id
 * @property {ArrayBuffer} buffer
 * @property {Record<string, string | number> | null} attributeIDs
 * @property {Record<string, string> | null} attributeTypes
 */

/**
 * @typedef {Object} BenchmarkAsset
 * @property {string} path
 * @property {AssetKind} kind
 * @property {number} bytes
 * @property {DracoPart[]} parts
 */

/**
 * @typedef {Object} DecodeStats
 * @property {number} geometries
 * @property {number} points
 * @property {number} faces
 * @property {number} attributes
 * @property {number} attributeValues
 */

/**
 * @typedef {Object} TimingStats
 * @property {number} runs
 * @property {number} minMs
 * @property {number} medianMs
 * @property {number} meanMs
 * @property {number} p95Ms
 * @property {number} maxMs
 * @property {number} stddevMs
 * @property {number} totalMs
 * @property {number[]} samplesMs
 */

/**
 * @typedef {Object} DecodeResult
 * @property {TimingStats | null} timing
 * @property {DecodeStats | null} stats
 * @property {string | null} error
 */

const repoRoot = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const defaultOut = join( repoRoot, 'benchmarks', 'draco-latest.json' );

const defaultAttributeIDs = {
	position: 'POSITION',
	normal: 'NORMAL',
	color: 'COLOR',
	uv: 'TEX_COORD'
};

const defaultAttributeTypes = {
	position: 'Float32Array',
	normal: 'Float32Array',
	color: 'Float32Array',
	uv: 'Float32Array'
};

const typedArrayByName = {
	Float32Array,
	Int8Array,
	Int16Array,
	Int32Array,
	Uint8Array,
	Uint16Array,
	Uint32Array
};

main().catch( ( error ) => {

	console.error( error && error.stack ? error.stack : error );
	process.exitCode = 1;

} );

async function main() {

	const options = parseArgs( process.argv.slice( 2 ) );
	const inputPath = resolve( process.cwd(), options.input );
	const assetPaths = discoverAssets( inputPath, options.includeDrc );

	if ( assetPaths.length === 0 ) {

		throw new Error( `No .glb/.gltf${ options.includeDrc ? '/.drc' : '' } assets found in ${ inputPath }.` );

	}

	log( options, `Found ${ assetPaths.length } asset${ assetPaths.length === 1 ? '' : 's' }.` );

	const assets = assetPaths.map( loadBenchmarkAsset ).filter( ( asset ) => asset.parts.length > 0 );

	if ( assets.length === 0 ) {

		throw new Error( 'No Draco-compressed payloads were found in the selected assets.' );

	}

	log( options, `Found ${ countParts( assets ) } Draco payload${ countParts( assets ) === 1 ? '' : 's' }.` );

	const jsInitStart = performance.now();
	const jsAdapter = await createJsAdapter();
	const jsInitMs = performance.now() - jsInitStart;

	const wasmInitStart = performance.now();
	const wasmAdapter = await createWasmAdapter();
	const wasmInitMs = performance.now() - wasmInitStart;

	/** @type {Array<Object>} */
	const assetResults = [];

	for ( const asset of assets ) {

		const label = relative( process.cwd(), asset.path );
		log( options, `Benchmarking ${ label } (${ asset.parts.length } payload${ asset.parts.length === 1 ? '' : 's' })...` );

		const js = await benchmarkAsset( jsAdapter, asset, options );
		const wasm = await benchmarkAsset( wasmAdapter, asset, options );

		assetResults.push( {
			path: label,
			kind: asset.kind,
			bytes: asset.bytes,
			parts: asset.parts.map( ( part ) => ( {
				id: part.id,
				bytes: part.buffer.byteLength,
				attributes: part.attributeIDs ? Object.keys( part.attributeIDs ) : Object.keys( defaultAttributeIDs )
			} ) ),
			js,
			wasm,
			ratio: ratioOf( js.timing, wasm.timing ),
			jsVsWasm: jsVsWasmOf( js.timing, wasm.timing )
		} );

		printAssetLine( options, label, js, wasm );

	}

	const result = {
		schemaVersion: 1,
		createdAt: new Date().toISOString(),
		environment: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			v8: process.versions.v8,
			gitCommit: readGitCommit(),
			draco3d: readPackageVersion( 'draco3d' ),
			three: readPackageVersion( 'three' )
		},
		config: {
			input: relative( process.cwd(), inputPath ) || '.',
			runs: options.runs,
			warmup: options.warmup,
			includeDrc: options.includeDrc
		},
		init: {
			jsMs: round( jsInitMs ),
			wasmMs: round( wasmInitMs ),
			ratio: jsInitMs > 0 ? round( wasmInitMs / jsInitMs ) : null
		},
		summary: summarizeResults( assetResults, jsInitMs, wasmInitMs ),
		assets: assetResults
	};

	writeJson( options.out, result );
	printSummary( options, result );

}

/**
 * @param {string[]} args
 * @returns {CliOptions}
 */
function parseArgs( args ) {

	/** @type {CliOptions} */
	const options = {
		input: 'samples',
		runs: 10,
		warmup: 2,
		out: defaultOut,
		includeDrc: false,
		quiet: false
	};

	for ( let i = 0; i < args.length; i ++ ) {

		const arg = args[ i ];

		if ( arg === '--help' || arg === '-h' ) {

			printHelp();
			process.exit( 0 );

		} else if ( arg === '--runs' ) {

			options.runs = readPositiveInteger( args[ ++ i ], '--runs' );

		} else if ( arg.startsWith( '--runs=' ) ) {

			options.runs = readPositiveInteger( arg.slice( '--runs='.length ), '--runs' );

		} else if ( arg === '--warmup' ) {

			options.warmup = readPositiveInteger( args[ ++ i ], '--warmup', true );

		} else if ( arg.startsWith( '--warmup=' ) ) {

			options.warmup = readPositiveInteger( arg.slice( '--warmup='.length ), '--warmup', true );

		} else if ( arg === '--out' ) {

			options.out = resolve( process.cwd(), args[ ++ i ] );

		} else if ( arg.startsWith( '--out=' ) ) {

			options.out = resolve( process.cwd(), arg.slice( '--out='.length ) );

		} else if ( arg === '--include-drc' ) {

			options.includeDrc = true;

		} else if ( arg === '--quiet' ) {

			options.quiet = true;

		} else if ( arg.startsWith( '-' ) ) {

			throw new Error( `Unknown option: ${ arg }` );

		} else {

			options.input = arg;

		}

	}

	if ( extname( options.input ).toLowerCase() === '.drc' ) {

		options.includeDrc = true;

	}

	return options;

}

function printHelp() {

	console.log( `
Usage:
  node scripts/benchmark-draco.mjs [input] [options]

Input may be a .glb, .gltf, .drc, or a directory. Directories include .glb/.gltf
by default; add --include-drc to include standalone .drc files too.

Options:
  --runs <n>       Timed runs per asset/decoder. Default: 10
  --warmup <n>     Untimed warmup runs per asset/decoder. Default: 2
  --out <path>     JSON output path. Default: benchmarks/draco-latest.json
  --include-drc    Include .drc files when input is a directory.
  --quiet          Only print the final JSON path.
` );

}

/**
 * @param {string} value
 * @param {string} name
 * @param {boolean} [allowZero]
 * @returns {number}
 */
function readPositiveInteger( value, name, allowZero = false ) {

	const parsed = Number( value );

	if ( ! Number.isInteger( parsed ) || parsed < ( allowZero ? 0 : 1 ) ) {

		throw new Error( `${ name } must be ${ allowZero ? 'a non-negative' : 'a positive' } integer.` );

	}

	return parsed;

}

/**
 * @param {string} inputPath
 * @param {boolean} includeDrc
 * @returns {string[]}
 */
function discoverAssets( inputPath, includeDrc ) {

	if ( ! existsSync( inputPath ) ) {

		throw new Error( `Input path does not exist: ${ inputPath }` );

	}

	const stat = readFileStat( inputPath );

	if ( stat.isFile ) {

		const ext = extname( inputPath ).toLowerCase();

		if ( ext === '.glb' || ext === '.gltf' || ext === '.drc' ) {

			return [ inputPath ];

		}

		throw new Error( `Unsupported input file: ${ inputPath }` );

	}

	/** @type {string[]} */
	const assets = [];
	collectAssets( inputPath, includeDrc, assets );
	assets.sort( ( a, b ) => a.localeCompare( b ) );
	return assets;

}

/**
 * @param {string} directory
 * @param {boolean} includeDrc
 * @param {string[]} assets
 */
function collectAssets( directory, includeDrc, assets ) {

	const { readdirSync } = require( 'node:fs' );

	for ( const entry of readdirSync( directory, { withFileTypes: true } ) ) {

		if ( entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.context' ) continue;

		const fullPath = join( directory, entry.name );

		if ( entry.isDirectory() ) {

			collectAssets( fullPath, includeDrc, assets );
			continue;

		}

		if ( ! entry.isFile() ) continue;

		const ext = extname( entry.name ).toLowerCase();

		if ( ext === '.glb' || ext === '.gltf' || ( includeDrc && ext === '.drc' ) ) {

			assets.push( fullPath );

		}

	}

}

/**
 * @param {string} path
 * @returns {{ isFile: boolean }}
 */
function readFileStat( path ) {

	const { statSync } = require( 'node:fs' );
	const stat = statSync( path );
	return { isFile: stat.isFile() };

}

/**
 * @param {string} assetPath
 * @returns {BenchmarkAsset}
 */
function loadBenchmarkAsset( assetPath ) {

	const ext = extname( assetPath ).toLowerCase();
	const bytes = readFileSync( assetPath );

	if ( ext === '.drc' ) {

		return {
			path: assetPath,
			kind: 'drc',
			bytes: bytes.byteLength,
			parts: [ {
				id: 'drc:0',
				buffer: toArrayBuffer( bytes ),
				attributeIDs: null,
				attributeTypes: null
			} ]
		};

	}

	const gltf = ext === '.glb' ? loadGlb( assetPath, bytes ) : loadGltf( assetPath, bytes );

	return {
		path: assetPath,
		kind: ext.slice( 1 ),
		bytes: bytes.byteLength,
		parts: partsFromGltf( gltf.json, gltf.buffers )
	};

}

/**
 * @typedef {Object} LoadedGltf
 * @property {any} json
 * @property {Array<Uint8Array>} buffers
 */

/**
 * @param {string} assetPath
 * @param {Buffer} bytes
 * @returns {LoadedGltf}
 */
function loadGlb( assetPath, bytes ) {

	const data = toUint8Array( bytes );
	const view = new DataView( data.buffer, data.byteOffset, data.byteLength );

	if ( view.getUint32( 0, true ) !== 0x46546c67 ) {

		throw new Error( `${ assetPath } is not a valid GLB file.` );

	}

	const version = view.getUint32( 4, true );

	if ( version !== 2 ) {

		throw new Error( `${ assetPath } uses unsupported GLB version ${ version }.` );

	}

	const declaredLength = view.getUint32( 8, true );

	if ( declaredLength > data.byteLength ) {

		throw new Error( `${ assetPath } declares ${ declaredLength } bytes but only ${ data.byteLength } were read.` );

	}

	let json = null;
	/** @type {Uint8Array | null} */
	let bin = null;
	let offset = 12;

	while ( offset + 8 <= declaredLength ) {

		const chunkLength = view.getUint32( offset, true );
		const chunkType = view.getUint32( offset + 4, true );
		const chunkStart = offset + 8;
		const chunkEnd = chunkStart + chunkLength;
		const chunk = data.subarray( chunkStart, chunkEnd );

		if ( chunkType === 0x4e4f534a ) {

			json = JSON.parse( new TextDecoder().decode( chunk ) );

		} else if ( chunkType === 0x004e4942 ) {

			bin = chunk;

		}

		offset = chunkEnd;

	}

	if ( ! json ) {

		throw new Error( `${ assetPath } does not contain a JSON chunk.` );

	}

	const buffers = loadGltfBuffers( assetPath, json, bin );
	return { json, buffers };

}

/**
 * @param {string} assetPath
 * @param {Buffer} bytes
 * @returns {LoadedGltf}
 */
function loadGltf( assetPath, bytes ) {

	const json = JSON.parse( bytes.toString( 'utf8' ) );
	const buffers = loadGltfBuffers( assetPath, json, null );
	return { json, buffers };

}

/**
 * @param {string} assetPath
 * @param {any} json
 * @param {Uint8Array | null} glbBin
 * @returns {Array<Uint8Array>}
 */
function loadGltfBuffers( assetPath, json, glbBin ) {

	const baseDirectory = dirname( assetPath );

	return ( json.buffers || [] ).map( ( bufferDef, index ) => {

		if ( index === 0 && ! bufferDef.uri && glbBin ) {

			return glbBin.subarray( 0, bufferDef.byteLength || glbBin.byteLength );

		}

		if ( ! bufferDef.uri ) {

			throw new Error( `${ assetPath } buffer ${ index } has no uri and no GLB BIN chunk.` );

		}

		if ( bufferDef.uri.startsWith( 'data:' ) ) {

			return decodeDataUri( bufferDef.uri );

		}

		return toUint8Array( readFileSync( resolve( baseDirectory, bufferDef.uri ) ) );

	} );

}

/**
 * @param {string} uri
 * @returns {Uint8Array}
 */
function decodeDataUri( uri ) {

	const comma = uri.indexOf( ',' );

	if ( comma === - 1 ) {

		throw new Error( 'Invalid data URI.' );

	}

	const meta = uri.slice( 0, comma );
	const payload = uri.slice( comma + 1 );

	if ( meta.endsWith( ';base64' ) ) {

		return toUint8Array( Buffer.from( payload, 'base64' ) );

	}

	return toUint8Array( Buffer.from( decodeURIComponent( payload ), 'utf8' ) );

}

/**
 * @param {any} json
 * @param {Array<Uint8Array>} buffers
 * @returns {DracoPart[]}
 */
function partsFromGltf( json, buffers ) {

	/** @type {DracoPart[]} */
	const parts = [];
	const meshes = json.meshes || [];

	for ( let meshIndex = 0; meshIndex < meshes.length; meshIndex ++ ) {

		const primitives = meshes[ meshIndex ].primitives || [];

		for ( let primitiveIndex = 0; primitiveIndex < primitives.length; primitiveIndex ++ ) {

			const primitive = primitives[ primitiveIndex ];
			const extension = primitive.extensions && primitive.extensions.KHR_draco_mesh_compression;

			if ( ! extension ) continue;

			const bufferView = json.bufferViews[ extension.bufferView ];
			const source = buffers[ bufferView.buffer || 0 ];
			const start = bufferView.byteOffset || 0;
			const end = start + bufferView.byteLength;
			const attributeTypes = {};

			for ( const semantic in extension.attributes ) {

				attributeTypes[ semantic ] = 'Float32Array';

			}

			parts.push( {
				id: `mesh:${ meshIndex }/primitive:${ primitiveIndex }`,
				buffer: source.buffer.slice( source.byteOffset + start, source.byteOffset + end ),
				attributeIDs: extension.attributes,
				attributeTypes
			} );

		}

	}

	return parts;

}

/**
 * @returns {Promise<{ name: DecoderName, decode: (part: DracoPart) => Promise<DecodeStats> }>}
 */
async function createJsAdapter() {

	const modulePath = prepareEsmSourceCopy();
	const module = await import( pathToFileURL( modulePath ).href );
	const loader = new module.DRACOLoader();

	return {
		name: 'js',
		async decode( part ) {

			const geometry = await decodeWithJsLoader( loader, part );
			const stats = statsFromThreeGeometry( geometry );

			if ( geometry.dispose ) geometry.dispose();

			return stats;

		}
	};

}

/**
 * Node treats this package's .js files as CommonJS because package.json does not
 * declare "type": "module". The benchmark needs to import the source loader
 * without changing package semantics, so it copies src/ into .context with a
 * local package.json seam declaring ESM only for the copied files.
 *
 * @returns {string}
 */
function prepareEsmSourceCopy() {

	const contextRoot = join( repoRoot, '.context', 'benchmark-draco-esm' );
	const srcCopy = join( contextRoot, 'src' );

	rmSync( contextRoot, { recursive: true, force: true } );
	mkdirSync( contextRoot, { recursive: true } );
	cpSync( join( repoRoot, 'src' ), srcCopy, { recursive: true } );
	writeFileSync( join( contextRoot, 'package.json' ), JSON.stringify( { type: 'module' }, null, 2 ) + '\n' );

	return join( srcCopy, 'DRACOLoader.js' );

}

/**
 * @param {any} loader
 * @param {DracoPart} part
 * @returns {Promise<any>}
 */
function decodeWithJsLoader( loader, part ) {

	return new Promise( ( resolve, reject ) => {

		loader.decodeDracoFile(
			part.buffer.slice( 0 ),
			resolve,
			part.attributeIDs,
			part.attributeTypes,
			undefined,
			reject
		);

	} );

}

/**
 * @returns {Promise<{ name: DecoderName, decode: (part: DracoPart) => Promise<DecodeStats> }>}
 */
async function createWasmAdapter() {

	const draco3d = require( 'draco3d' );
	const draco = await draco3d.createDecoderModule( {} );

	return {
		name: 'wasm',
		async decode( part ) {

			return decodeWithWasmModule( draco, part );

		}
	};

}

/**
 * @param {any} draco
 * @param {DracoPart} part
 * @returns {DecodeStats}
 */
function decodeWithWasmModule( draco, part ) {

	const array = new Int8Array( part.buffer.slice( 0 ) );
	const decoder = new draco.Decoder();
	let dracoGeometry = null;

	try {

		const geometryType = decoder.GetEncodedGeometryType( array );
		let status;

		if ( geometryType === draco.TRIANGULAR_MESH ) {

			dracoGeometry = new draco.Mesh();
			status = decoder.DecodeArrayToMesh( array, array.byteLength, dracoGeometry );

		} else if ( geometryType === draco.POINT_CLOUD ) {

			dracoGeometry = new draco.PointCloud();
			status = decoder.DecodeArrayToPointCloud( array, array.byteLength, dracoGeometry );

		} else {

			throw new Error( 'THREE.DRACOLoader: Unexpected geometry type.' );

		}

		if ( ! status.ok() || dracoGeometry.ptr === 0 ) {

			throw new Error( 'THREE.DRACOLoader: Decoding failed: ' + status.error_msg() );

		}

		const attributeIDs = part.attributeIDs || defaultAttributeIDs;
		const attributeTypes = part.attributeTypes || defaultAttributeTypes;
		const stats = {
			geometries: 1,
			points: dracoGeometry.num_points(),
			faces: geometryType === draco.TRIANGULAR_MESH ? dracoGeometry.num_faces() : 0,
			attributes: 0,
			attributeValues: 0
		};

		for ( const attributeName in attributeIDs ) {

			const TypedArray = typedArrayByName[ attributeTypes[ attributeName ] ];
			if ( ! TypedArray ) continue;

			let attribute;

			if ( part.attributeIDs ) {

				attribute = decoder.GetAttributeByUniqueId( dracoGeometry, attributeIDs[ attributeName ] );

			} else {

				const attributeId = decoder.GetAttributeId( dracoGeometry, draco[ attributeIDs[ attributeName ] ] );
				if ( attributeId === - 1 ) continue;
				attribute = decoder.GetAttribute( dracoGeometry, attributeId );

			}

			if ( ! attribute || attribute.ptr === 0 ) continue;

			const decoded = decodeWasmAttribute( draco, decoder, dracoGeometry, TypedArray, attribute );
			stats.attributes ++;
			stats.attributeValues += decoded.length;

		}

		if ( geometryType === draco.TRIANGULAR_MESH ) {

			decodeWasmIndex( draco, decoder, dracoGeometry );

		}

		return stats;

	} finally {

		if ( dracoGeometry ) draco.destroy( dracoGeometry );
		draco.destroy( decoder );

	}

}

/**
 * @param {any} draco
 * @param {any} decoder
 * @param {any} dracoGeometry
 * @returns {Uint32Array}
 */
function decodeWasmIndex( draco, decoder, dracoGeometry ) {

	const numFaces = dracoGeometry.num_faces();
	const numIndices = numFaces * 3;
	const byteLength = numIndices * Uint32Array.BYTES_PER_ELEMENT;
	const ptr = draco._malloc( byteLength );

	try {

		decoder.GetTrianglesUInt32Array( dracoGeometry, byteLength, ptr );
		return new Uint32Array( draco.HEAPU8.buffer, ptr, numIndices ).slice();

	} finally {

		draco._free( ptr );

	}

}

/**
 * @param {any} draco
 * @param {any} decoder
 * @param {any} dracoGeometry
 * @param {Float32ArrayConstructor | Int8ArrayConstructor | Int16ArrayConstructor | Int32ArrayConstructor | Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor} TypedArray
 * @param {any} attribute
 * @returns {TypedArray}
 */
function decodeWasmAttribute( draco, decoder, dracoGeometry, TypedArray, attribute ) {

	const count = dracoGeometry.num_points();
	const itemSize = attribute.num_components();
	const dracoDataType = getDracoDataType( draco, TypedArray );
	const srcByteStride = itemSize * TypedArray.BYTES_PER_ELEMENT;
	const dstByteStride = Math.ceil( srcByteStride / 4 ) * 4;
	const dstStride = dstByteStride / TypedArray.BYTES_PER_ELEMENT;
	const srcByteLength = count * srcByteStride;
	const dstByteLength = count * dstByteStride;
	const ptr = draco._malloc( srcByteLength );

	try {

		decoder.GetAttributeDataArrayForAllPoints( dracoGeometry, attribute, dracoDataType, srcByteLength, ptr );

		const srcArray = new TypedArray( draco.HEAPU8.buffer, ptr, srcByteLength / TypedArray.BYTES_PER_ELEMENT );

		if ( srcByteStride === dstByteStride ) {

			return srcArray.slice();

		}

		const dstArray = new TypedArray( dstByteLength / TypedArray.BYTES_PER_ELEMENT );
		let dstOffset = 0;

		for ( let i = 0, il = count; i < il; i ++ ) {

			const srcOffset = i * itemSize;

			for ( let j = 0; j < itemSize; j ++ ) {

				dstArray[ dstOffset + j ] = srcArray[ srcOffset + j ];

			}

			dstOffset += dstStride;

		}

		return dstArray;

	} finally {

		draco._free( ptr );

	}

}

/**
 * @param {any} draco
 * @param {Function} TypedArray
 * @returns {number}
 */
function getDracoDataType( draco, TypedArray ) {

	switch ( TypedArray ) {

		case Float32Array: return draco.DT_FLOAT32;
		case Int8Array: return draco.DT_INT8;
		case Int16Array: return draco.DT_INT16;
		case Int32Array: return draco.DT_INT32;
		case Uint8Array: return draco.DT_UINT8;
		case Uint16Array: return draco.DT_UINT16;
		case Uint32Array: return draco.DT_UINT32;
		default: throw new Error( `Unsupported typed array: ${ TypedArray.name }` );

	}

}

/**
 * @param {{ name: DecoderName, decode: (part: DracoPart) => Promise<DecodeStats> }} adapter
 * @param {BenchmarkAsset} asset
 * @param {CliOptions} options
 * @returns {Promise<DecodeResult>}
 */
async function benchmarkAsset( adapter, asset, options ) {

	try {

		for ( let i = 0; i < options.warmup; i ++ ) {

			for ( const part of asset.parts ) {

				await adapter.decode( part );

			}

		}

		const samples = [];
		/** @type {DecodeStats | null} */
		let stats = null;

		for ( let i = 0; i < options.runs; i ++ ) {

			const start = performance.now();
			stats = emptyDecodeStats();

			for ( const part of asset.parts ) {

				addDecodeStats( stats, await adapter.decode( part ) );

			}

			samples.push( performance.now() - start );

		}

		return {
			timing: timingStats( samples ),
			stats,
			error: null
		};

	} catch ( error ) {

		return {
			timing: null,
			stats: null,
			error: error instanceof Error ? error.message : String( error )
		};

	}

}

/**
 * @param {any} geometry
 * @returns {DecodeStats}
 */
function statsFromThreeGeometry( geometry ) {

	const attributes = geometry.attributes || {};
	let points = 0;
	let attributeValues = 0;
	let attributeCount = 0;

	for ( const name in attributes ) {

		const attribute = attributes[ name ];
		attributeCount ++;
		attributeValues += attribute.array ? attribute.array.length : 0;
		if ( points === 0 && attribute.count ) points = attribute.count;

	}

	return {
		geometries: 1,
		points,
		faces: geometry.index ? geometry.index.count / 3 : 0,
		attributes: attributeCount,
		attributeValues
	};

}

/**
 * @returns {DecodeStats}
 */
function emptyDecodeStats() {

	return {
		geometries: 0,
		points: 0,
		faces: 0,
		attributes: 0,
		attributeValues: 0
	};

}

/**
 * @param {DecodeStats} target
 * @param {DecodeStats} source
 */
function addDecodeStats( target, source ) {

	target.geometries += source.geometries;
	target.points += source.points;
	target.faces += source.faces;
	target.attributes += source.attributes;
	target.attributeValues += source.attributeValues;

}

/**
 * @param {number[]} samples
 * @returns {TimingStats}
 */
function timingStats( samples ) {

	const sorted = [ ...samples ].sort( ( a, b ) => a - b );
	const total = samples.reduce( ( sum, value ) => sum + value, 0 );
	const mean = total / samples.length;
	const variance = samples.reduce( ( sum, value ) => sum + ( value - mean ) ** 2, 0 ) / samples.length;

	return {
		runs: samples.length,
		minMs: round( sorted[ 0 ] ),
		medianMs: round( percentile( sorted, 0.5 ) ),
		meanMs: round( mean ),
		p95Ms: round( percentile( sorted, 0.95 ) ),
		maxMs: round( sorted[ sorted.length - 1 ] ),
		stddevMs: round( Math.sqrt( variance ) ),
		totalMs: round( total ),
		samplesMs: samples.map( round )
	};

}

/**
 * @param {number[]} sorted
 * @param {number} p
 * @returns {number}
 */
function percentile( sorted, p ) {

	if ( sorted.length === 1 ) return sorted[ 0 ];

	const index = ( sorted.length - 1 ) * p;
	const lower = Math.floor( index );
	const upper = Math.ceil( index );
	const weight = index - lower;
	return sorted[ lower ] * ( 1 - weight ) + sorted[ upper ] * weight;

}

/**
 * @param {TimingStats | null} js
 * @param {TimingStats | null} wasm
 * @returns {number | null}
 */
function ratioOf( js, wasm ) {

	if ( ! js || ! wasm || js.medianMs === 0 ) return null;
	return round( wasm.medianMs / js.medianMs );

}

/**
 * @param {Array<BenchmarkAsset>} assets
 * @returns {number}
 */
function countParts( assets ) {

	return assets.reduce( ( count, asset ) => count + asset.parts.length, 0 );

}

/**
 * @param {Array<any>} assetResults
 * @param {number} jsInitMs
 * @param {number} wasmInitMs
 * @returns {Object}
 */
function summarizeResults( assetResults, jsInitMs, wasmInitMs ) {

	const summary = {
		assetCount: assetResults.length,
		primitiveCount: assetResults.reduce( ( count, asset ) => count + asset.parts.length, 0 ),
		bytes: assetResults.reduce( ( count, asset ) => count + asset.bytes, 0 ),
		jsDecodeMedianTotalMs: 0,
		wasmDecodeMedianTotalMs: 0,
		jsOverallMs: 0,
		wasmOverallMs: 0,
		ratio: null,
		jsVsWasm: null,
		failures: []
	};

	for ( const asset of assetResults ) {

		if ( asset.js.error ) summary.failures.push( { path: asset.path, decoder: 'js', error: asset.js.error } );
		if ( asset.wasm.error ) summary.failures.push( { path: asset.path, decoder: 'wasm', error: asset.wasm.error } );
		if ( asset.js.timing ) summary.jsDecodeMedianTotalMs += asset.js.timing.medianMs;
		if ( asset.wasm.timing ) summary.wasmDecodeMedianTotalMs += asset.wasm.timing.medianMs;

	}

	summary.jsDecodeMedianTotalMs = round( summary.jsDecodeMedianTotalMs );
	summary.wasmDecodeMedianTotalMs = round( summary.wasmDecodeMedianTotalMs );
	summary.jsOverallMs = round( summary.jsDecodeMedianTotalMs + jsInitMs );
	summary.wasmOverallMs = round( summary.wasmDecodeMedianTotalMs + wasmInitMs );
	summary.ratio = summary.jsDecodeMedianTotalMs > 0 ?
		round( summary.wasmDecodeMedianTotalMs / summary.jsDecodeMedianTotalMs ) :
		null;
	summary.jsVsWasm = summary.wasmDecodeMedianTotalMs > 0 ?
		round( summary.jsDecodeMedianTotalMs / summary.wasmDecodeMedianTotalMs ) :
		null;

	return summary;

}

/**
 * @param {TimingStats | null} js
 * @param {TimingStats | null} wasm
 * @returns {number | null}
 */
function jsVsWasmOf( js, wasm ) {

	if ( ! js || ! wasm || wasm.medianMs === 0 ) return null;
	return round( js.medianMs / wasm.medianMs );

}

/**
 * @param {number | null} jsVsWasm
 * @returns {string}
 */
function describeJsVsWasm( jsVsWasm ) {

	if ( jsVsWasm === null ) return 'n/a';
	if ( jsVsWasm === 1 ) return 'same speed';
	if ( jsVsWasm > 1 ) return `JS is ${ jsVsWasm }x slower`;
	return `JS is ${ round( 1 / jsVsWasm ) }x faster`;

}

/**
 * @param {string} outPath
 * @param {any} result
 */
function writeJson( outPath, result ) {

	const resolved = isAbsolute( outPath ) ? outPath : resolve( process.cwd(), outPath );
	mkdirSync( dirname( resolved ), { recursive: true } );
	writeFileSync( resolved, JSON.stringify( result, null, 2 ) + '\n' );

}

/**
 * @param {CliOptions} options
 * @param {string} message
 */
function log( options, message ) {

	if ( ! options.quiet ) console.log( message );

}

/**
 * @param {CliOptions} options
 * @param {string} label
 * @param {DecodeResult} js
 * @param {DecodeResult} wasm
 */
function printAssetLine( options, label, js, wasm ) {

	if ( options.quiet ) return;

	const jsText = js.timing ? `${ formatMs( js.timing.medianMs ) } median` : `error: ${ js.error }`;
	const wasmText = wasm.timing ? `${ formatMs( wasm.timing.medianMs ) } median` : `error: ${ wasm.error }`;
	const ratio = ratioOf( js.timing, wasm.timing );
	const jsVsWasm = jsVsWasmOf( js.timing, wasm.timing );
	const ratioText = ratio === null ? 'n/a' : `${ ratio }x wasm/js (${ describeJsVsWasm( jsVsWasm ) })`;

	console.log( `  ${ label }` );
	console.log( `    JS   ${ jsText }` );
	console.log( `    WASM ${ wasmText }` );
	console.log( `    ${ ratioText }` );

}

/**
 * @param {CliOptions} options
 * @param {any} result
 */
function printSummary( options, result ) {

	const relativeOut = relative( process.cwd(), options.out );

	if ( options.quiet ) {

		console.log( relativeOut );
		return;

	}

	console.log( '' );
	console.log( 'Summary' );
	console.log( `  Assets: ${ result.summary.assetCount }` );
	console.log( `  Draco payloads: ${ result.summary.primitiveCount }` );
	console.log( `  JS decode median total: ${ formatMs( result.summary.jsDecodeMedianTotalMs ) }` );
	console.log( `  WASM decode median total: ${ formatMs( result.summary.wasmDecodeMedianTotalMs ) }` );
	console.log( `  Ratio (WASM / JS): ${ result.summary.ratio === null ? 'n/a' : `${ result.summary.ratio }x` }` );
	console.log( `  JS vs WASM: ${ describeJsVsWasm( result.summary.jsVsWasm ) }` );
	console.log( `  JSON: ${ relativeOut }` );

	if ( result.summary.failures.length > 0 ) {

		console.log( `  Failures: ${ result.summary.failures.length }` );

	}

}

/**
 * @param {number} value
 * @returns {number}
 */
function round( value ) {

	return Math.round( value * 1000 ) / 1000;

}

/**
 * @param {number} value
 * @returns {string}
 */
function formatMs( value ) {

	return `${ value.toFixed( value < 10 ? 2 : 1 ) } ms`;

}

/**
 * @returns {string | null}
 */
function readGitCommit() {

	try {

		return execFileSync( 'git', [ 'rev-parse', 'HEAD' ], { cwd: repoRoot, encoding: 'utf8' } ).trim();

	} catch {

		return null;

	}

}

/**
 * @param {string} packageName
 * @returns {string | null}
 */
function readPackageVersion( packageName ) {

	try {

		const packageJsonPath = require.resolve( `${ packageName }/package.json` );
		return JSON.parse( readFileSync( packageJsonPath, 'utf8' ) ).version;

	} catch {

		return null;

	}

}

/**
 * @param {Buffer} buffer
 * @returns {Uint8Array}
 */
function toUint8Array( buffer ) {

	return new Uint8Array( buffer.buffer, buffer.byteOffset, buffer.byteLength );

}

/**
 * @param {Buffer} buffer
 * @returns {ArrayBuffer}
 */
function toArrayBuffer( buffer ) {

	return buffer.buffer.slice( buffer.byteOffset, buffer.byteOffset + buffer.byteLength );

}
