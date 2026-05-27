import fs from 'node:fs';
import path from 'node:path';

/**
 * Named scope logger — single canonical format across the server modules.
 *
 *   [10:23:14] [scene]   Upload received: temple.ply (124.8 MB)
 *   [10:23:35] [convert] Parsing PLY (1.2M splats)
 *   [10:23:52] [error]   KSPLAT conversion failed (exit code 1)
 *
 * Outputs to stdout/stderr and (optionally) appends the same lines to a
 * rolling log file. Log file path is set via attachFile() — the logger
 * works correctly before that call too, just without persistence.
 */

const PAD_SCOPE = 7;

let fileStream = null;
let filePath = null;

function timestamp() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function format(scope, message) {
  return `[${timestamp()}] [${scope.padEnd(PAD_SCOPE)}] ${message}`;
}

function writeLine(line, sink) {
  sink.write(`${line}\n`);
  if (fileStream) fileStream.write(`${line}\n`);
}

/**
 * Direct a copy of every log line to a file. Subsequent calls replace the
 * stream. Pass null to detach.
 */
export function attachFile(logFilePath) {
  if (fileStream) {
    fileStream.end();
    fileStream = null;
  }
  filePath = logFilePath;
  if (!logFilePath) return;

  fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
  fileStream = fs.createWriteStream(logFilePath, { flags: 'a' });
}

export function getLogFilePath() {
  return filePath;
}

/** Construct a scoped logger. */
export function createLogger(scope) {
  return {
    info(message) {
      writeLine(format(scope, message), process.stdout);
    },
    warn(message) {
      writeLine(format(scope, `WARN  ${message}`), process.stdout);
    },
    error(message) {
      writeLine(format('error', message), process.stderr);
    },
    /**
     * Indented detail line — for multi-line context under a parent log. No
     * scope label, just a clean indent so context flows visually.
     */
    detail(message) {
      writeLine(`           ${message}`, process.stdout);
    }
  };
}
