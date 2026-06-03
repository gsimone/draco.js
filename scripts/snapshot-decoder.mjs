#!/usr/bin/env node
// @ts-check
//
// Freezes the current ./src decoder into benchmarks/versions/<name>/ as an
// immutable reference point for the versioned benchmark (wasm vs v1 vs v2 …).
//
// The frozen copy carries its own package.json ({"type":"module"}) so its .js
// files import as ESM directly, plus a meta.json recording the git commit,
// timestamp and description.
//
//   node scripts/snapshot-decoder.mjs v1 "baseline before optimization"

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve( dirname( fileURLToPath( import.meta.url ) ), '..' );

const name = process.argv[ 2 ];
const description = process.argv.slice( 3 ).join( ' ' );

if ( ! name || name.startsWith( '-' ) ) {

	console.error( 'Usage: node scripts/snapshot-decoder.mjs <name> [description]' );
	process.exit( 1 );

}

if ( ! /^[\w.-]+$/.test( name ) ) {

	console.error( `Invalid version name: ${ name } (use letters, digits, ., _, -).` );
	process.exit( 1 );

}

const dest = join( repoRoot, 'benchmarks', 'versions', name );

if ( existsSync( dest ) && process.env.FORCE !== '1' ) {

	console.error( `Version "${ name }" already exists at ${ relative( repoRoot, dest ) }. Frozen versions are immutable; re-run with FORCE=1 to overwrite.` );
	process.exit( 1 );

}

rmSync( dest, { recursive: true, force: true } );
mkdirSync( dest, { recursive: true } );
cpSync( join( repoRoot, 'src' ), join( dest, 'src' ), { recursive: true } );
writeFileSync( join( dest, 'package.json' ), JSON.stringify( { type: 'module' }, null, 2 ) + '\n' );
writeFileSync( join( dest, 'meta.json' ), JSON.stringify( {
	name,
	description: description || null,
	gitCommit: gitCommit(),
	gitDirty: gitDirty(),
	createdAt: new Date().toISOString()
}, null, 2 ) + '\n' );

console.log( `Froze ./src → ${ relative( repoRoot, dest ) } (commit ${ gitCommit() || 'n/a' }${ gitDirty() ? ', dirty' : '' }).` );

function gitCommit() {

	try {

		return execFileSync( 'git', [ 'rev-parse', '--short', 'HEAD' ], { cwd: repoRoot, encoding: 'utf8' } ).trim();

	} catch {

		return null;

	}

}

function gitDirty() {

	try {

		return execFileSync( 'git', [ 'status', '--porcelain', 'src' ], { cwd: repoRoot, encoding: 'utf8' } ).trim().length > 0;

	} catch {

		return false;

	}

}
