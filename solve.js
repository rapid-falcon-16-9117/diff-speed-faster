// diff-speed-faster: a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly what makefun-diff 1.0.0's diffPatch returns for
// { old, new }: the same patch, byte for byte, on every input. The rules it
// follows are the ones the house baseline's vendor/makefun-diff/index.js
// states in its header comment: lines cut after every "\n" only, common
// prefix then common suffix trimmed, then Myers's greedy search with the
// deletion-preferred tie-break, no edge-diagonal pruning, every equal run
// followed fully, and the patch format "makefun-diff/1 old=N new=M
// hunks=H deleted=D inserted=I" with "@ os ol ns nl" hunks, "=" / "-" / "+"
// lines, deletions before insertions in each run, up to 3 kept lines of
// context, runs at most 6 kept lines apart sharing a hunk, and a "%" line
// after a line that ends its text with no newline.
//
// What is faster here is the machinery, never the answer:
//   - Lines are interned to small integer ids (one shared Map for both
//     texts), so every equality test in the search is an integer compare
//     instead of a string compare, and the prefix/suffix trims run on
//     typed arrays.
//   - The search keeps its furthest-reached point per diagonal in flat
//     Int32Array rows, one row per edit distance d, instead of the
//     baseline's heap-allocated path objects with linked-list components.
//     A row also records, per diagonal, whether the step there was a
//     deletion or an insertion, so the exact edit script is recovered by
//     walking the rows backwards from the first (d, k) that reaches both
//     ends, in the same k order the baseline scans them. The candidate
//     tests (canRemove / canAdd) and the tie-break are the baseline's own:
//     the candidate further into the old text wins, a deletion wins a tie.
//   - Fast paths: identical texts (one string compare) answer with the
//     header alone, and a middle that is empty on one side answers with a
//     single deletion/insertion run, no search at all.
//   - The patch is rendered from the same run list the baseline builds,
//     with the same hunk merging and the same line writing.
//
// Nothing is cached from one case to the next: every run(input) call builds
// its own tables. No network, no file reads, no dependencies.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, internal codes (rendered as "=", "-", "+"). */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The value a V row holds where no path reaches a diagonal. */
const UNSET = -2;

/** Split a text into its lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text, out) {
  let start = 0;
  const len = text.length;
  while (start < len) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) break;
    out.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
  if (start < len) out.push(text.slice(start));
  return out;
}

/**
 * The runs of the edit script of a into b: [{ kind, count }], in order.
 * a and b are Int32Arrays of interned line ids, already trimmed of their
 * common prefix and suffix, so a[0] !== b[0] whenever both are non-empty.
 * This is the baseline's editRuns with the same search order, the same
 * candidate tests and the same tie-break, replayed on flat arrays.
 */
function myersRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];

  const maxEdit = n + m;
  // rows[d]: the furthest old-line position reached on each diagonal after
  // d edits and its snake, indexed by j = (k + d) / 2, k = x - y.
  // picks[d]: 0 when that point came by a deletion (from diagonal k - 1),
  // 1 when by an insertion (from diagonal k + 1).
  const rows = new Array(maxEdit + 1);
  const picks = new Array(maxEdit + 1);

  // d = 0: the snake from before both texts' first lines.
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  const v0 = new Int32Array(1);
  v0[0] = x;
  rows[0] = v0;

  let d = 0;
  let j = 0;
  if (x + 1 < n || y + 1 < m) {
    let done = false;
    for (let dd = 1; dd <= maxEdit && !done; dd++) {
      const prev = rows[dd - 1];
      const cur = new Int32Array(dd + 1);
      cur.fill(UNSET);
      const ch = new Uint8Array(dd + 1);
      for (let jj = 0; jj <= dd; jj++) {
        const k = 2 * jj - dd;
        // Diagonal k - 1 at d - 1 is prev[jj - 1]; diagonal k + 1 is prev[jj].
        const rx = jj > 0 ? prev[jj - 1] : UNSET;
        const ax = jj < dd ? prev[jj] : UNSET;
        const canRemove = rx !== UNSET && rx + 1 < n;
        const canAdd = ax !== UNSET && ax - k < m;
        if (!canRemove && !canAdd) continue;
        // The candidate further into the old text, the deletion on a tie.
        let xx;
        if (canRemove && (!canAdd || rx + 1 >= ax)) {
          xx = rx + 1;
          ch[jj] = 0;
        } else {
          xx = ax;
          ch[jj] = 1;
        }
        // Follow every run of lines equal in both as far as it goes.
        let yy = xx - k;
        while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) {
          xx++;
          yy++;
        }
        cur[jj] = xx;
        if (xx + 1 >= n && yy + 1 >= m) {
          d = dd;
          j = jj;
          done = true;
          break;
        }
      }
      rows[dd] = cur;
      picks[dd] = ch;
    }
    if (!done) throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  // Walk the rows backwards from the first (d, k) that reached both ends.
  // At each depth the snake's length is the point's x less the point the
  // edit step landed on; the step itself is one deletion or insertion.
  const rev = [];
  let cd = d;
  let cj = j;
  let xx = rows[d][j];
  while (cd > 0) {
    const ch = picks[cd][cj];
    const prev = rows[cd - 1];
    let px;
    let xStart;
    if (ch === 0) {
      px = prev[cj - 1];
      xStart = px + 1;
    } else {
      px = prev[cj];
      xStart = px;
    }
    const keep = xx - xStart;
    if (keep > 0) rev.push({ kind: KEEP, count: keep });
    rev.push({ kind: ch === 0 ? DELETE : INSERT, count: 1 });
    xx = px;
    if (ch === 0) cj -= 1;
    cd--;
  }
  if (xx + 1 > 0) rev.push({ kind: KEEP, count: xx + 1 });
  rev.reverse();

  // Adjacent runs of one kind are one run (the baseline's addToPath merge).
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new, as one string. */
function diffPatch(input) {
  const oldText = input.old;
  const newText = input.new;

  // Identical texts: the first line alone.
  if (oldText === newText) {
    let n = 0;
    for (let i = oldText.indexOf('\n'); i !== -1; i = oldText.indexOf('\n', i + 1)) n++;
    if (oldText.length > 0 && !oldText.endsWith('\n')) n++;
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const oldLines = splitLines(oldText, []);
  const newLines = splitLines(newText, []);
  const n = oldLines.length;
  const m = newLines.length;

  // Intern every line to a small id, one Map shared by both texts, so
  // equal lines share an id and the search compares integers.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const line = oldLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const line = newLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const minLen = n < m ? n : m;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  // The runs: the prefix kept, the middle's edit script, the suffix kept.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, prefix);
  for (const r of myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix))) pushRun(r.kind, r.count);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldLines[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input);
}
