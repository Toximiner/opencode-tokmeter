// Regenerates tui/speed.mjs (native ESM, for the TUI host) from gui/speed.js
// (CommonJS, for the Desktop host). The two files must stay identical apart
// from module syntax; test/tui-speed.parity.test.js guards the behaviour.
//
//   node scripts/sync-tui-tracker.mjs
//
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'gui', 'speed.js');
const target = join(root, 'tui', 'speed.mjs');

const TWIN_HEADER = [
  '// ESM copy of the TokMeter tracker (gui/speed.js, CommonJS for the Desktop',
  '// host). The TUI host transpiles plugin code to ESM and drops CJS exports,',
  '// so the terminal half needs this native-ESM twin. Keep the two in sync —',
  '// test/tui-speed.parity.test.js runs the same scenario through both.',
].join('\n');

// Everything the TUI half imports.
const EXPORTED = [
  'const WINDOW_MS',
  'const DEFAULT_CHARS_PER_TOKEN',
  'function formatClock',
  'function formatTokens',
  'function shortModel',
  'function shortSession',
  'function formatStepCells',
  'function formatModelCells',
  'function formatContextCells',
  'function formatDelegationCells',
  'function formatDailyCells',
  'function formatSessionCells',
  'const CONTEXT_WARN_TOKENS',
  'const MAX_DAYS',
  'function createTracker',
];

let code = readFileSync(source, 'utf8');

// 1. CommonJS prologue and the trailing export block.
code = code.replace(/^'use strict';\n\n/, '');
code = code.replace(/\nmodule\.exports = \{[\s\S]*?\};\n/, '\n');

// 2. The source header comment becomes the twin header.
code = code.replace(/^(?:\/\/[^\n]*\n)+/, TWIN_HEADER + '\n');

// 3. Export the shared surface.
for (const decl of EXPORTED) {
  const pattern = new RegExp('^' + decl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'm');
  if (!pattern.test(code)) throw new Error('not found in source: ' + decl);
  code = code.replace(pattern, 'export ' + decl);
}

if (code.includes('module.exports') || code.includes("require(")) {
  throw new Error('CommonJS leftovers after transform');
}

writeFileSync(target, code);
console.log('wrote ' + target);
