import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';

const LOG_DIR = path.resolve('./logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

function logFilePath() {
  const d = new Date();
  const name = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}.log`;
  return path.join(LOG_DIR, name);
}

export const logBus = new EventEmitter();
logBus.setMaxListeners(50);

const RECENT_BUFFER = [];
const RECENT_MAX = 200;

let dbRef = null;
export function attachDatabase(db) {
  dbRef = db;
}

function write(level, category, message, meta) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level}] [${category}] ${message}${
    meta ? ' ' + JSON.stringify(meta) : ''
  }`;

  try {
    fs.appendFileSync(logFilePath(), line + '\n');
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Failed to write log file:', err.message);
  }

  // eslint-disable-next-line no-console
  console.log(line);

  const entry = { ts, level, category, message, meta: meta || null };
  RECENT_BUFFER.push(entry);
  if (RECENT_BUFFER.length > RECENT_MAX) RECENT_BUFFER.shift();

  if (dbRef) {
    try {
      dbRef.insertLog(level, category, message, meta ? JSON.stringify(meta) : null);
    } catch (err) {
      // avoid infinite recursion, log to console only
      // eslint-disable-next-line no-console
      console.error('Failed to persist log to DB:', err.message);
    }
  }

  logBus.emit('log', entry);
}

export const logger = {
  info: (category, message, meta) => write('INFO', category, message, meta),
  warn: (category, message, meta) => write('WARN', category, message, meta),
  error: (category, message, meta) => write('ERROR', category, message, meta),
  success: (category, message, meta) => write('SUCCESS', category, message, meta),
  debug: (category, message, meta) => write('DEBUG', category, message, meta),
  recent: (count = 30) => RECENT_BUFFER.slice(-count),
};

export default logger;
