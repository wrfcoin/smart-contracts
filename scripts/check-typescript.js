#!/usr/bin/env node

// This workspace has no TypeScript today, so there is nothing to compile. As soon
// as a TypeScript file is tracked, it must be covered by tsconfig.json and compile.

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(process.env.TYPESCRIPT_CHECK_ROOT || path.join(__dirname, '..'));

function fail(message) {
  console.error(`typescript: FAIL ${message}`);
  process.exit(1);
}

const sources = execFileSync(
  'git',
  ['ls-files', '-z', '--', '*.ts', '*.tsx', '*.mts', '*.cts'],
  { cwd: root, encoding: 'utf8' }
).split('\0').filter(Boolean);

if (sources.length === 0) {
  console.log('typescript: PASS no tracked TypeScript files');
  process.exit(0);
}
if (!fs.existsSync(path.join(root, 'tsconfig.json'))) {
  fail(`${sources.length} TypeScript file(s) but no tsconfig.json: ${sources.join(', ')}`);
}

const tsc = require.resolve('typescript/bin/tsc');
const compile = args =>
  spawnSync(process.execPath, [tsc, '--project', 'tsconfig.json', ...args], {
    cwd: root,
    encoding: 'utf8',
  });

const listed = compile(['--listFilesOnly']);
if (listed.status !== 0) fail(`tsconfig.json is not usable\n${listed.stdout}`);
const covered = new Set(listed.stdout.split(/\r?\n/).filter(Boolean).map(file => fs.realpathSync(path.resolve(root, file))));
const missed = sources.filter(file => !covered.has(fs.realpathSync(path.join(root, file))));
if (missed.length > 0) fail(`tsconfig.json does not cover: ${missed.join(', ')}`);

const result = compile(['--noEmit']);
if (result.status !== 0) fail(`compile errors\n${result.stdout}`);
console.log(`typescript: PASS ${sources.length} file(s) compile`);
