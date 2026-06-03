// Shared core for the versioned Draco benchmark harness.
//
// Provides: asset → Draco-payload extraction, a JS-decoder adapter (loading a
// specific version's DRACOLoader.js), a WASM (draco3d) adapter, and timing
// statistics. Used by bench-version-worker.mjs (one decoder per child process)
// so that every version is measured with identical methodology.

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire( import.meta.url );

export const repoRoot = resolve( dirname( fileURLToPath( import.meta.url ) ), '..', '..' );

const defaultAttributeIDs = { position: 'POSITION', normal: 'NORMAL', color: 'COLOR', uv: 'TEX_COORD' };
const defaultAttributeTypes = { position: 'Float32Array', normal: 'Float32Array', color: 'Float32Array', uv: 'Float32Array' };
const typedArrayByName = { Float32Array, Int8Array, Int16Array, Int32Array, Uint8Array, Uint16Array, Uint32Array };

// --- Asset loading -------------------------------------------------------

// Returns the Draco payloads (one per compressed primitive) for an asset.
export function loadAssetParts( assetPath ) {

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
		throw new Error( `${ assetPath }: external/data-uri buffers are not supported by this harness.` );

	} );

	const parts = [];
	for ( const mesh of json.meshes || [] ) {

		for ( const primitive of mesh.primitives || [] ) {

			const dracoExt = primitive.extensions && primitive.extensions.KHR_draco_mesh_compression;
			if ( ! dracoExt ) continue;
			const bufferView = json.bufferViews[ dracoExt.bufferView ];
			const source = buffers[ bufferView.buffer || 0 ];
			const startByte = bufferView.byteOffset || 0;
			const attributeTypes = {};
			for ( const semantic in dracoExt.attributes ) attributeTypes[ semantic ] = 'Float32Array';
			parts.push( {
				id: `${ parts.length }`,
				buffer: source.buffer.slice( source.byteOffset + startByte, source.byteOffset + startByte + bufferView.byteLength ),
				attributeIDs: dracoExt.attributes,
				attributeTypes
			} );

		}

	}

	return parts;

}

// --- Version staging -----------------------------------------------------

// Stages the live ./src into a throwaway dir with a {type:module} seam so its
// .js files import as ESM, and returns the DRACOLoader.js URL. Used for the
// `working` version so it reflects uncommitted edits. Frozen versions under
// benchmarks/versions/<name>/ already carry their own package.json seam and are
// imported directly via versionLoaderUrl().
export function stageWorkingCopy() {

	const dest = join( repoRoot, '.context', 'bench-versions', 'working' );
	rmSync( dest, { recursive: true, force: true } );
	mkdirSync( dest, { recursive: true } );
	cpSync( join( repoRoot, 'src' ), join( dest, 'src' ), { recursive: true } );
	writeFileSync( join( dest, 'package.json' ), JSON.stringify( { type: 'module' } ) + '\n' );
	return pathToFileURL( join( dest, 'src', 'DRACOLoader.js' ) ).href;

}

// Resolves a frozen version name to its DRACOLoader.js URL.
export function versionLoaderUrl( name ) {

	const file = join( repoRoot, 'benchmarks', 'versions', name, 'src', 'DRACOLoader.js' );
	return pathToFileURL( file ).href;

}

// --- JS adapter ----------------------------------------------------------

export async function createJsAdapter( loaderUrl ) {

	const module = await import( loaderUrl );
	const loader = new module.DRACOLoader();

	return {
		async decode( part ) {

			const geometry = await new Promise( ( res, rej ) => {

				loader.decodeDracoFile( part.buffer.slice( 0 ), res, part.attributeIDs, part.attributeTypes, undefined, rej );

			} );
			const stats = statsFromThreeGeometry( geometry );
			if ( geometry.dispose ) geometry.dispose();
			return stats;

		}
	};

}

// Like createJsAdapter, but decodeToData() returns the full decoded output
// (face index + attributes keyed by name) for elementwise correctness checks.
export async function createJsDataAdapter( loaderUrl ) {

	const module = await import( loaderUrl );
	const loader = new module.DRACOLoader();

	return {
		async decodeToData( part ) {

			const geometry = await new Promise( ( res, rej ) => {

				loader.decodeDracoFile( part.buffer.slice( 0 ), res, part.attributeIDs, part.attributeTypes, undefined, rej );

			} );

			const attributes = {};
			for ( const name in geometry.attributes ) {

				const a = geometry.attributes[ name ];
				attributes[ name ] = { array: a.array, itemSize: a.itemSize };

			}

			const data = { index: geometry.index ? geometry.index.array : null, attributes };
			if ( geometry.dispose ) geometry.dispose();
			return data;

		}
	};

}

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
		points,
		faces: geometry.index ? geometry.index.count / 3 : 0,
		attributes: attributeCount,
		attributeValues
	};

}

// --- WASM adapter --------------------------------------------------------

export async function createWasmAdapter() {

	const draco3d = require( 'draco3d' );
	const draco = await draco3d.createDecoderModule( {} );

	return {
		async decode( part ) {

			return decodeWithWasmModule( draco, part );

		}
	};

}

// WASM reference decoder that returns full decoded output keyed by the same
// attribute names the JS loader uses (so outputs line up for comparison).
export async function createWasmDataAdapter() {

	const draco3d = require( 'draco3d' );
	const draco = await draco3d.createDecoderModule( {} );

	return {
		decodeToData( part ) {

			const array = new Int8Array( part.buffer.slice( 0 ) );
			const decoder = new draco.Decoder();
			let geometry = null;

			try {

				const geometryType = decoder.GetEncodedGeometryType( array );
				let status;
				if ( geometryType === draco.TRIANGULAR_MESH ) {

					geometry = new draco.Mesh();
					status = decoder.DecodeArrayToMesh( array, array.byteLength, geometry );

				} else if ( geometryType === draco.POINT_CLOUD ) {

					geometry = new draco.PointCloud();
					status = decoder.DecodeArrayToPointCloud( array, array.byteLength, geometry );

				} else {

					throw new Error( 'Unexpected geometry type.' );

				}

				if ( ! status.ok() || geometry.ptr === 0 ) throw new Error( 'WASM decode failed: ' + status.error_msg() );

				const attributeIDs = part.attributeIDs || defaultAttributeIDs;
				const attributeTypes = part.attributeTypes || defaultAttributeTypes;
				const attributes = {};

				for ( const name in attributeIDs ) {

					const TypedArray = typedArrayByName[ attributeTypes[ name ] ];
					if ( ! TypedArray ) continue;

					let attribute;
					if ( part.attributeIDs ) {

						attribute = decoder.GetAttributeByUniqueId( geometry, attributeIDs[ name ] );

					} else {

						const id = decoder.GetAttributeId( geometry, draco[ attributeIDs[ name ] ] );
						if ( id === - 1 ) continue;
						attribute = decoder.GetAttribute( geometry, id );

					}

					if ( ! attribute || attribute.ptr === 0 ) continue;
					attributes[ name ] = {
						array: decodeWasmAttribute( draco, decoder, geometry, TypedArray, attribute ),
						itemSize: attribute.num_components()
					};

				}

				const index = geometryType === draco.TRIANGULAR_MESH ? decodeWasmIndex( draco, decoder, geometry ) : null;
				return { index, attributes };

			} finally {

				if ( geometry ) draco.destroy( geometry );
				draco.destroy( decoder );

			}

		}
	};

}

// Compares a candidate decode against a reference. Face indices must match
// exactly; attribute values must match within |epsilon|. Returns a report.
export function compareDecoded( reference, candidate, epsilon = 1e-4 ) {

	const problems = [];
	let maxAbsDiff = 0;

	// Face index — exact.
	const ri = reference.index;
	const ci = candidate.index;
	if ( ( ri === null ) !== ( ci === null ) ) {

		problems.push( `index presence differs (ref ${ ri ? ri.length : 'none' } vs cand ${ ci ? ci.length : 'none' })` );

	} else if ( ri && ci ) {

		if ( ri.length !== ci.length ) {

			problems.push( `index length ${ ci.length } != ref ${ ri.length }` );

		} else {

			let mism = 0;
			for ( let i = 0; i < ri.length; i ++ ) if ( ri[ i ] !== ci[ i ] ) mism ++;
			if ( mism > 0 ) problems.push( `${ mism } face-index value(s) differ` );

		}

	}

	// Attributes — within epsilon, same key set.
	const refKeys = Object.keys( reference.attributes ).sort();
	const candKeys = Object.keys( candidate.attributes ).sort();
	if ( refKeys.join( ',' ) !== candKeys.join( ',' ) ) {

		problems.push( `attribute set differs (ref [${ refKeys }] vs cand [${ candKeys }])` );

	}

	for ( const key of refKeys ) {

		const r = reference.attributes[ key ];
		const c = candidate.attributes[ key ];
		if ( ! c ) continue;
		if ( r.array.length !== c.array.length ) {

			problems.push( `attribute "${ key }" length ${ c.array.length } != ref ${ r.array.length }` );
			continue;

		}

		let bad = 0;
		for ( let i = 0; i < r.array.length; i ++ ) {

			const d = Math.abs( r.array[ i ] - c.array[ i ] );
			if ( d > maxAbsDiff ) maxAbsDiff = d;
			if ( d > epsilon ) bad ++;

		}

		if ( bad > 0 ) problems.push( `attribute "${ key }": ${ bad } value(s) exceed epsilon ${ epsilon }` );

	}

	return { ok: problems.length === 0, problems, maxAbsDiff: round( maxAbsDiff ) };

}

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

			throw new Error( 'Unexpected geometry type.' );

		}

		if ( ! status.ok() || dracoGeometry.ptr === 0 ) throw new Error( 'WASM decode failed: ' + status.error_msg() );

		const attributeIDs = part.attributeIDs || defaultAttributeIDs;
		const attributeTypes = part.attributeTypes || defaultAttributeTypes;
		const stats = {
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

		if ( geometryType === draco.TRIANGULAR_MESH ) decodeWasmIndex( draco, decoder, dracoGeometry );

		return stats;

	} finally {

		if ( dracoGeometry ) draco.destroy( dracoGeometry );
		draco.destroy( decoder );

	}

}

function decodeWasmIndex( draco, decoder, dracoGeometry ) {

	const numIndices = dracoGeometry.num_faces() * 3;
	const byteLength = numIndices * Uint32Array.BYTES_PER_ELEMENT;
	const ptr = draco._malloc( byteLength );
	try {

		decoder.GetTrianglesUInt32Array( dracoGeometry, byteLength, ptr );
		return new Uint32Array( draco.HEAPU8.buffer, ptr, numIndices ).slice();

	} finally {

		draco._free( ptr );

	}

}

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
		if ( srcByteStride === dstByteStride ) return srcArray.slice();

		const dstArray = new TypedArray( dstByteLength / TypedArray.BYTES_PER_ELEMENT );
		let dstOffset = 0;
		for ( let i = 0; i < count; i ++ ) {

			const srcOffset = i * itemSize;
			for ( let j = 0; j < itemSize; j ++ ) dstArray[ dstOffset + j ] = srcArray[ srcOffset + j ];
			dstOffset += dstStride;

		}

		return dstArray;

	} finally {

		draco._free( ptr );

	}

}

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

// --- Timing --------------------------------------------------------------

export function timingStats( samples ) {

	const sorted = [ ...samples ].sort( ( a, b ) => a - b );
	const total = samples.reduce( ( sum, v ) => sum + v, 0 );
	const mean = total / samples.length;
	const variance = samples.reduce( ( sum, v ) => sum + ( v - mean ) ** 2, 0 ) / samples.length;
	return {
		runs: samples.length,
		minMs: round( sorted[ 0 ] ),
		medianMs: round( percentile( sorted, 0.5 ) ),
		meanMs: round( mean ),
		p95Ms: round( percentile( sorted, 0.95 ) ),
		maxMs: round( sorted[ sorted.length - 1 ] ),
		stddevMs: round( Math.sqrt( variance ) )
	};

}

function percentile( sorted, p ) {

	if ( sorted.length === 1 ) return sorted[ 0 ];
	const index = ( sorted.length - 1 ) * p;
	const lower = Math.floor( index );
	const upper = Math.ceil( index );
	const weight = index - lower;
	return sorted[ lower ] * ( 1 - weight ) + sorted[ upper ] * weight;

}

export function round( value ) { return Math.round( value * 1000 ) / 1000; }
function toUint8Array( b ) { return new Uint8Array( b.buffer, b.byteOffset, b.byteLength ); }
function toArrayBuffer( b ) { return b.buffer.slice( b.byteOffset, b.byteOffset + b.byteLength ); }
