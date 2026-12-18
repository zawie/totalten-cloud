// Replays a move log against the starting board.
// Board: gameCode "r0c0,r0c1;r1c0,..." (row-major). Cells are zeroed in place; nothing ever shifts.
// Log:   "<topLeft>-<bottomRight>:<ms>|u:<ms>|..." — indices into the STARTING board, ms since previous action.
// A move is legal iff the CURRENT values inside its rectangle sum to exactly 10. "u" restores the previous board.

export function parseBoard(gameCode) {
  const rows = gameCode.split(';').map((r) => r.split(',').map(Number));
  return { rows: rows.length, cols: rows[0].length, cells: rows.flat() };
}

// Number of rectangles on the current board whose values sum to exactly 10 (2D prefix sums).
// 0 at the end of a non-cleared game = true dead end; >0 = the player stopped with a move available.
export function countLegalMoves(board, rows, cols) {
  const P = Array.from({ length: rows + 1 }, () => new Array(cols + 1).fill(0));
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++)
    P[r + 1][c + 1] = board[r * cols + c] + P[r][c + 1] + P[r + 1][c] - P[r][c];
  let n = 0;
  for (let r0 = 0; r0 < rows; r0++) for (let r1 = r0; r1 < rows; r1++)
    for (let c0 = 0; c0 < cols; c0++) for (let c1 = c0; c1 < cols; c1++) {
      const s = P[r1 + 1][c1 + 1] - P[r0][c1 + 1] - P[r1 + 1][c0] + P[r0][c0];
      if (s === 10) n++;
      else if (s > 10) break; // values are non-negative: widening only grows the sum
    }
  return n;
}

export function replay(gameCode, log) {
  const { rows, cols, cells } = parseBoard(gameCode);
  let board = cells.slice();
  const stack = [];
  const out = { valid: true, moves: 0, undos: 0, gaps: [], error: null };
  if (!log) return finish();
  for (const tok of log.split('|')) {
    const m = /^(?:(\d{1,3})-(\d{1,3})|(u)):(\d{1,7})$/.exec(tok);
    if (!m) return fail(`bad token ${tok}`);
    out.gaps.push(Number(m[4]));
    if (m[3]) {
      if (!stack.length) return fail('undo with nothing to undo');
      board = stack.pop();
      out.undos++;
      continue;
    }
    const a = Number(m[1]), b = Number(m[2]);
    if (a >= board.length || b >= board.length) return fail(`index out of range ${tok}`);
    const r0 = Math.floor(a / cols), c0 = a % cols, r1 = Math.floor(b / cols), c1 = b % cols;
    if (r1 < r0 || c1 < c0) return fail(`not top-left/bottom-right ${tok}`);
    let sum = 0;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) sum += board[r * cols + c];
    if (sum !== 10) return fail(`rectangle sums to ${sum} ${tok}`);
    stack.push(board.slice());
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) board[r * cols + c] = 0;
    out.moves++;
  }
  return finish();

  function fail(msg) { out.valid = false; out.error = msg; return finish(); }
  function finish() {
    const { gaps, ...rest } = out;
    return {
      ...rest,
      rows, cols,
      cellsRemaining: board.filter((v) => v !== 0).length,
      sumRemaining: board.reduce((s, v) => s + v, 0),
      cleared: board.every((v) => v === 0),
      legalMovesLeft: countLegalMoves(board, rows, cols),
      activeMs: gaps.reduce((s, g) => s + g, 0),
      maxGapMs: gaps.length ? Math.max(...gaps) : 0,
    };
  }
}
