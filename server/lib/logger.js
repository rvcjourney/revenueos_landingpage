// Minimal, dependency-free structured logger — timestamps + level tags,
// e.g. "[2026-07-30T12:00:00.000Z] [INFO] message". A custom logger (not a
// library like pino) was the right call here: this app's actual need is
// levels + timestamps + readable lines in `journalctl` (systemd captures
// stdout/stderr directly — see CLAUDE.md §5.7), which this covers in ~15
// lines. Pino's real value — structured JSON output, transports, child
// loggers, very high-throughput serialization — doesn't pay for itself at
// this app's request volume, and doesn't match this codebase's established
// minimal-dependency convention (CLAUDE.md §10: standard libraries/official
// SDKs only, no unnecessary abstractions). Still uses plain console under
// the hood — info/debug to stdout, warn/error to stderr, same split
// console itself already uses, so systemd/journald's own stream handling
// keeps working unchanged.
//
// Existing `console.log`/`console.error` calls throughout the codebase are
// deliberately NOT being rewritten to use this — this just makes leveled,
// timestamped logging available for new code (the global error handler,
// process-level crash handlers, and request logging in server/index.js).

function timestamp() {
  return new Date().toISOString();
}

function format(level, args) {
  return [`[${timestamp()}] [${level}]`, ...args];
}

export const logger = {
  info: (...args) => console.log(...format('INFO', args)),
  warn: (...args) => console.warn(...format('WARN', args)),
  error: (...args) => console.error(...format('ERROR', args)),
  debug: (...args) => console.log(...format('DEBUG', args)),
};
