/**
 * Make stdout and stderr write synchronously, so `process.exit()` cannot drop
 * output that is still queued.
 *
 * On macOS, Node writes to a pipe asynchronously. A tool that prints its report
 * and then calls `process.exit()` can quit before the pipe has taken it all: a
 * 4,000-line report piped into a reader that started 0.3 s late arrived as its
 * first 7 lines (2026-12-12). Agents read `doctor` and `scan` through a pipe,
 * so the cut lands on the summary and the findings at the end.
 *
 * Import this FIRST in every executable, before anything prints. `setBlocking`
 * is on the pipe and TTY handles Node creates; files are already synchronous,
 * so a missing handle or method is not an error.
 */
for (const stream of [process.stdout, process.stderr]) {
    stream?._handle?.setBlocking?.(true);
}
