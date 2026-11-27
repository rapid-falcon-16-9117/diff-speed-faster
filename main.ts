// diff-speed-faster: the program the harness runs (`node /bot/main.ts`,
// node22). It reads every case from /input/cases.json (a JSON array of
// { id, input }), answers each one alone with run() from solve.js, and
// writes /output/answers.json: a JSON array of the answers, one per case and
// in the cases' order. Outside a container MAKEFUN_INPUT_DIR and
// MAKEFUN_OUTPUT_DIR stand in for /input and /output.
//
// V8's incremental marking is turned off before solve.js is imported, the
// same flag the house baseline runs with, so all of the work runs under it.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// Incremental marking off, set before solve.js is imported so its work runs under the flag.
setFlagsFromString('--no-incremental-marking');

/** solve.js, imported by its URL (a .js module carries no types) and typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
if (!Array.isArray(cases)) throw new Error('cases.json is not an array of cases');
const answers: unknown[] = [];
for (const c of cases) {
  const answer = run(c.input);
  if (typeof answer !== 'string') throw new Error(`case ${c.id} did not answer with a string`);
  answers.push(answer);
}
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
