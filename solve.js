// diff-speed: a fast, byte-exact reimplementation of makefun-diff 1.0.0's
// diffPatch ({ old, new } -> patch string). Written from the rule stated in
// the competition's RULES.txt and the house baseline's header comment:
//
// Lines: a text is cut after every '\n' (the only separator; '\r' stays part
// of its line); a last line with no '\n' is a line too; the empty text has no
// lines. Two lines are equal only as the same code units, newline included.
//
// Edit script: the common prefix of lines is kept, then the common suffix of
// what is left; between them Myers's greedy search from the first lines keeps
// on each diagonal the path reaching furthest into the old text, and when a
// deletion and an insertion reach the same point the deletion wins; it never
// moves past either text's end, prunes no edge diagonal, and follows every
// run of equal lines as far as it goes; the first path to reach both ends is
// the script.
//
// Patch: 'makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I', then each
// hunk '@ os ol ns nl' and one line per line it covers ('=' kept, '-' deleted,
// '+' inserted); each change run lists deletions before insertions, shows up
// to 3 kept lines before and after it, and two runs at most 6 kept lines
// apart share a hunk. A line ending its text with no newline is written with
// one and followed by a '%' line. Identical texts are the header alone.
//
// Speed shape (DeepAI DeepSeek V4.1 Flash advice, 27 Nov 2026): lines are
// interned to int32 ids (one Map per call; a bare last line — the only line
// that may lack '\n' — gets a fresh id, so it can never equal a terminated
// line of the same text, exactly as the reference's token equality holds),
// the search runs on Int32Arrays with a single flat Int32Array V trace, and
// the formatter joins string pieces. No bit-parallel Myers, no Hirschberg:
// both change the chosen path. The tie-break is one comparison — deletion
// wins on equality — in the forward pass and mirrored in the backtrack.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** No path reaches a diagonal: below every real furthest-x value (>= 0). */
const DEAD = -2;

/** The V trace, reused across calls (every cell is written before it is read). Row d starts at d*d, holds 2d+1 values. */
let trace = new Int32Array(1 << 24);

/** Grow the trace so row d (2d+1 cells at offset d*d) fits; returns the array to use. */
function ensureTrace(d, current) {
  const need = d * d + 2 * d + 1;
  if (need <= current.length) return current;
  let size = current.length;
  while (size < need) size *= 2;
  const next = new Int32Array(size);
  next.set(current.subarray(0, (d - 1) * (d - 1) + 2 * (d - 1) + 1));
  trace = next;
  return next;
}

/**
 * Intern both texts' lines to int32 ids. parts are text.split('\n'); a text
 * of n lines has parts.length - 1 ordinary lines plus, when its last part is
 * not '', one bare last line. Ordinary lines intern by their text (the '\n'
 * they carry is implied by position); a bare last line gets a fresh id, equal
 * to the other text's bare line id only when the two bare strings are equal.
 * Returns { a, b, n, m } with Int32Array a/b of the line ids.
 */
function intern(oldText, newText) {
  const oldParts = oldText.split('\n');
  const newParts = newText.split('\n');
  const oldLast = oldParts.length - 1;
  const newLast = newParts.length - 1;
  const oldBare = oldParts[oldLast] !== '';
  const newBare = newParts[newLast] !== '';
  const n = oldLast + (oldBare ? 1 : 0);
  const m = newLast + (newBare ? 1 : 0);
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  const ids = new Map();
  const internOrdinary = (parts, last, out) => {
    // Ordinary lines are indices 0..last-1: parts[last] is the bare line
    // (handled separately) or '' when the text ends in '\n' (no line).
    const end = last;
    for (let i = 0; i < end; i++) {
      let id = ids.get(parts[i]);
      if (id === undefined) {
        id = ids.size;
        ids.set(parts[i], id);
      }
      out[i] = id;
    }
  };
  internOrdinary(oldParts, oldLast, a);
  internOrdinary(newParts, newLast, b);
  // Bare last lines: fresh ids past every map id, shared only when equal.
  if (oldBare && newBare) {
    if (oldParts[oldLast] === newParts[newLast]) {
      a[n - 1] = ids.size;
      b[m - 1] = ids.size;
    } else {
      a[n - 1] = ids.size;
      b[m - 1] = ids.size + 1;
    }
  } else if (oldBare) {
    a[n - 1] = ids.size;
  } else if (newBare) {
    b[m - 1] = ids.size;
  }
  return { a, b, n, m, oldParts, newParts, oldBare, newBare };
}

/**
 * The edit-script runs of the middle slices a[a0..a1), b[b0..b1): [{ kind,
 * count }] in order, kinds '=' / '-' / '+'. Greedy Myers over furthest-x
 * values (consumed old-line counts), the flat trace kept whole for the
 * backtrack. Tie-break: deletion wins on equality, forward and back.
 */
function myersRuns(a, a0, a1, b, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  const A = a.subarray(a0, a1);
  const B = b.subarray(b0, b1);

  // Depth 0: the snake from (0, 0); row 0 holds one value, k = 0.
  // T is the trace as a local, so the JIT keeps it in a register; ensureTrace
  // returns it (possibly grown) at every depth.
  let T = trace;
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  T[0] = x;
  if (x === n && x === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let finalD = -1;
  let finalK = 0;
  for (let d = 1; d <= n + m; d++) {
    T = ensureTrace(d, T);
    const base = d * d;
    const prevBase = (d - 1) * (d - 1);
    // k = -d: insertion only, from diagonal k + 1 at depth d - 1.
    {
      const pv = T[prevBase];
      let nextX = DEAD;
      if (pv !== DEAD && pv + d - 1 < m) nextX = pv;
      if (nextX !== DEAD) {
        let y = nextX + d;
        while (nextX < n && y < m && A[nextX] === B[y]) {
          nextX++;
          y++;
        }
        T[base] = nextX;
        if (nextX === n && y === m) {
          finalD = d;
          finalK = -d;
        }
      } else T[base] = DEAD;
    }
    if (finalD !== -1) break;
    // Interior k = -d + 2 .. d - 2: w is the write index, r the read index
    // of the deletion source (k - 1); the insertion source (k + 1) is r + 2.
    // A candidate whose source is DEAD (-2) reads as delX = -1 / insX = -2:
    // it can only win when the other side is dead too, and then nextX < 0,
    // which marks the cell dead — so no explicit DEAD test is needed here.
    let w = base + 2;
    let r = prevBase;
    let mK = m - d + 3; // m + k + 1 at k = -d + 2; grows by 2 per step.
    for (let k = -d + 2; k <= d - 2; k += 2) {
      const pvDel = T[r];
      const pvIns = T[r + 2];
      const delX = pvDel < n ? pvDel + 1 : DEAD;
      const insX = pvIns < mK ? pvIns : DEAD;
      // Deletion wins the tie: delX >= insX.
      const nextX = delX >= insX ? delX : insX;
      if (nextX < 0) {
        // Dead diagonal: write the marker, so a later call reusing this
        // trace never mistakes a stale value for a path.
        T[w] = DEAD;
      } else {
        let y = nextX - k;
        let nx = nextX;
        while (nx < n && y < m && A[nx] === B[y]) {
          nx++;
          y++;
        }
        T[w] = nx;
        if (nx === n && y === m) {
          finalD = d;
          finalK = k;
          break;
        }
      }
      w += 2;
      r += 2;
      mK += 2;
    }
    if (finalD !== -1) break;
    // k = d: deletion only, from diagonal k - 1 at depth d - 1.
    {
      const pv = T[prevBase + 2 * d - 2];
      let nextX = DEAD;
      if (pv !== DEAD && pv < n) nextX = pv + 1;
      if (nextX !== DEAD) {
        let y = nextX - d;
        while (nextX < n && y < m && A[nextX] === B[y]) {
          nextX++;
          y++;
        }
        T[base + 2 * d] = nextX;
        if (nextX === n && y === m) {
          finalD = d;
          finalK = d;
        }
      } else T[base + 2 * d] = DEAD;
    }
    if (finalD !== -1) break;
  }
  if (finalD === -1) throw new Error('diff-speed: the search ended without reaching both ends');

  // Backtrack: mirror the forward choice at every depth, recording each
  // depth's edit and the snake that followed it.
  const steps = [];
  let k = finalK;
  for (let d = finalD; d >= 1; d--) {
    const base = d * d;
    const prevBase = (d - 1) * (d - 1);
    const endX = T[base + k + d];
    let prevK;
    let edit;
    let editX;
    if (k === -d) {
      prevK = k + 1;
      edit = INSERT;
      editX = T[prevBase + prevK + (d - 1)];
    } else if (k === d) {
      prevK = k - 1;
      edit = DELETE;
      editX = T[prevBase + prevK + (d - 1)] + 1;
    } else {
      const pvDel = T[prevBase + (k - 1) + (d - 1)];
      const pvIns = T[prevBase + (k + 1) + (d - 1)];
      const delOk = pvDel !== DEAD && pvDel < n;
      const insOk = pvIns !== DEAD && pvIns - (k + 1) < m;
      const delX = delOk ? pvDel + 1 : DEAD;
      const insX = insOk ? pvIns : DEAD;
      if (delX >= insX) {
        prevK = k - 1;
        edit = DELETE;
        editX = delX;
      } else {
        prevK = k + 1;
        edit = INSERT;
        editX = insX;
      }
    }
    steps.push({ edit, snake: endX - editX });
    k = prevK;
  }

  // Forward order: the depth-0 snake, then per depth its edit and its snake.
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  push(KEEP, trace[0]);
  for (let i = steps.length - 1; i >= 0; i--) {
    push(steps[i].edit, 1);
    push(KEEP, steps[i].snake);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line's text, a newline, and '%' on a line of its own when it had none. */
function written(op, text, bare) {
  return bare ? op + text + '\n%\n' : op + text + '\n';
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const { a, b, n, m, oldParts, newParts, oldBare, newBare } = intern(input.old, input.new);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(a, prefix, n - suffix, b, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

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
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  // A line's text is parts[i]; it is bare exactly when it is its text's last
  // line and the text does not end in '\n'.
  const oldWritten = (op, i) => written(op, oldParts[i], oldBare && i === n - 1);
  const newWritten = (op, i) => written(op, newParts[i], newBare && i === m - 1);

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
      for (; at < c.o; at++) out.push(oldWritten(KEEP, at));
      for (let i = 0; i < c.dels; i++) out.push(oldWritten(DELETE, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(newWritten(INSERT, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(oldWritten(KEEP, at));
  }
  return out.join('');
}
