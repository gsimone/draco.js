#!/usr/bin/env node
// @ts-check

import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {Object} CliOptions
 * @property {string} input
 * @property {string} out
 * @property {number} port
 * @property {boolean} includeDrc
 * @property {boolean} open
 * @property {boolean} once
 */

const repoRoot = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );
const benchmarkPage = '/benchmarks/browser-first-decompression.html';
const defaultOut = join( repoRoot, 'benchmarks', 'draco-browser-latest.json' );

/** @type {null | (() => void)} */
let resolveResultPromise = null;

main().catch( ( error ) => {

	console.error( error && error.stack ? error.stack : error );
	process.exitCode = 1;

} );

async function main() {

	const options = parseArgs( process.argv.slice( 2 ) );
	const assets = discoverAssets( resolve( process.cwd(), options.input ), options.includeDrc )
		.map( ( assetPath ) => '/' + relative( repoRoot, assetPath ).split( sep ).join( '/' ) );

	if ( assets.length === 0 ) {

		throw new Error( `No browser benchmark assets found in ${ options.input }.` );

	}

	const config = {
		assets,
		autorun: true,
		postResult: true
	};

	const resultPromise = options.once ? waitForResult( options.out ) : null;
	const server = createServer( ( request, response ) => {

		handleRequest( request, response, config, options.out );

	} );

	await new Promise( ( resolveListen, rejectListen ) => {

		server.once( 'error', rejectListen );
		server.listen( options.port, '127.0.0.1', resolveListen );

	} );

	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : options.port;
	const url = `http://127.0.0.1:${ port }${ benchmarkPage }?autorun=1&post=1`;

	console.log( `Browser benchmark URL: ${ url }` );
	console.log( `Assets: ${ assets.length }` );
	console.log( `Output: ${ relative( process.cwd(), options.out ) }` );

	if ( options.open ) {

		openBrowser( url );

	}

	if ( resultPromise ) {

		await resultPromise;
		await new Promise( ( resolveClose ) => server.close( resolveClose ) );
		console.log( `Saved ${ relative( process.cwd(), options.out ) }` );

	}

}

/**
 * @param {string[]} args
 * @returns {CliOptions}
 */
function parseArgs( args ) {

	/** @type {CliOptions} */
	const options = {
		input: 'samples',
		out: defaultOut,
		port: 0,
		includeDrc: false,
		open: false,
		once: false
	};

	for ( let i = 0; i < args.length; i ++ ) {

		const arg = args[ i ];

		if ( arg === '--help' || arg === '-h' ) {

			printHelp();
			process.exit( 0 );

		} else if ( arg === '--out' ) {

			options.out = resolve( process.cwd(), args[ ++ i ] );

		} else if ( arg.startsWith( '--out=' ) ) {

			options.out = resolve( process.cwd(), arg.slice( '--out='.length ) );

		} else if ( arg === '--port' ) {

			options.port = readPort( args[ ++ i ] );

		} else if ( arg.startsWith( '--port=' ) ) {

			options.port = readPort( arg.slice( '--port='.length ) );

		} else if ( arg === '--include-drc' ) {

			options.includeDrc = true;

		} else if ( arg === '--open' ) {

			options.open = true;

		} else if ( arg === '--once' ) {

			options.once = true;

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
  node scripts/benchmark-draco-browser.mjs [input] [options]

Starts a local no-store HTTP server for the real-browser first-decompression
benchmark. Input may be a .glb, .gltf, .drc, or directory.

Options:
  --out <path>     JSON output path. Default: benchmarks/draco-browser-latest.json
  --port <n>       Port to listen on. Default: 0, an available random port
  --include-drc    Include .drc files when input is a directory
  --open           Open the benchmark URL in the default browser
  --once           Wait for the browser result, save JSON, then stop the server
` );

}

/**
 * @param {string} value
 * @returns {number}
 */
function readPort( value ) {

	const parsed = Number( value );

	if ( ! Number.isInteger( parsed ) || parsed < 0 || parsed > 65535 ) {

		throw new Error( '--port must be an integer from 0 to 65535.' );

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

	const stat = statSync( inputPath );

	if ( stat.isFile() ) {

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

	for ( const entry of readdirSync( directory, { withFileTypes: true } ) ) {

		if ( entry.name === '.git' || entry.name === '.context' || entry.name === 'node_modules' ) continue;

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
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {Object} config
 * @param {string} outPath
 */
function handleRequest( request, response, config, outPath ) {

	const url = new URL( request.url || '/', 'http://127.0.0.1' );

	if ( request.method === 'GET' && url.pathname === '/__benchmark-config' ) {

		sendJson( response, config );
		return;

	}

	if ( request.method === 'POST' && url.pathname === '/__benchmark-result' ) {

		readBody( request ).then( ( body ) => {

			mkdirSync( dirname( outPath ), { recursive: true } );
			writeFileSync( outPath, JSON.stringify( JSON.parse( body ), null, 2 ) + '\n' );
			sendJson( response, { ok: true } );
			resolveResult();

		} ).catch( ( error ) => {

			response.writeHead( 500, { 'content-type': 'text/plain; charset=utf-8' } );
			response.end( error.message );

		} );
		return;

	}

	if ( request.method !== 'GET' && request.method !== 'HEAD' ) {

		response.writeHead( 405 );
		response.end();
		return;

	}

	const filePath = safeFilePath( url.pathname );

	if ( ! filePath || ! existsSync( filePath ) || ! statSync( filePath ).isFile() ) {

		response.writeHead( 404, { 'content-type': 'text/plain; charset=utf-8' } );
		response.end( 'Not found' );
		return;

	}

	response.writeHead( 200, {
		'content-type': mimeType( filePath ),
		'cache-control': 'no-store, max-age=0',
		'access-control-allow-origin': '*'
	} );

	if ( request.method === 'HEAD' ) {

		response.end();
		return;

	}

	response.end( readFileSync( filePath ) );

}

/**
 * @param {string} pathname
 * @returns {string | null}
 */
function safeFilePath( pathname ) {

	const decoded = decodeURIComponent( pathname );
	const normalized = resolve( repoRoot, decoded.replace( /^\/+/, '' ) );

	if ( normalized !== repoRoot && ! normalized.startsWith( repoRoot + sep ) ) {

		return null;

	}

	return normalized;

}

/**
 * @param {string} filePath
 * @returns {string}
 */
function mimeType( filePath ) {

	switch ( extname( filePath ).toLowerCase() ) {

		case '.html': return 'text/html; charset=utf-8';
		case '.js': return 'text/javascript; charset=utf-8';
		case '.json': return 'application/json; charset=utf-8';
		case '.wasm': return 'application/wasm';
		case '.glb': return 'model/gltf-binary';
		case '.gltf': return 'model/gltf+json; charset=utf-8';
		case '.drc': return 'application/octet-stream';
		default: return 'application/octet-stream';

	}

}

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<string>}
 */
function readBody( request ) {

	return new Promise( ( resolveBody, rejectBody ) => {

		let body = '';
		request.setEncoding( 'utf8' );
		request.on( 'data', ( chunk ) => {

			body += chunk;

		} );
		request.on( 'end', () => resolveBody( body ) );
		request.on( 'error', rejectBody );

	} );

}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {any} value
 */
function sendJson( response, value ) {

	response.writeHead( 200, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store, max-age=0'
	} );
	response.end( JSON.stringify( value ) );

}

/**
 * @param {string} url
 */
function openBrowser( url ) {

	const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
	const args = process.platform === 'win32' ? [ '/c', 'start', '', url ] : [ url ];
	execFile( command, args, ( error ) => {

		if ( error ) console.error( `Could not open browser: ${ error.message }` );

	} );

}

/**
 * @param {string} outPath
 * @returns {Promise<void>}
 */
function waitForResult( outPath ) {

	return new Promise( ( resolveWait ) => {

		resolveResultPromise = resolveWait;
		console.log( `Waiting for browser result to save ${ relative( process.cwd(), outPath ) }...` );

	} );

}

function resolveResult() {

	if ( resolveResultPromise ) {

		resolveResultPromise();
		resolveResultPromise = null;

	}

}
