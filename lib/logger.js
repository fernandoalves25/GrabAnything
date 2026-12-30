'use strict';

const fs = require('fs');
const path = require('path');

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  magenta: '\x1b[35m',
};

// Mesma regra do config.js; não dá para importar de lá sem criar um ciclo
const LOG_DIR = path.join(path.resolve(process.env.ASTALA_DATA_DIR || path.join(__dirname, '..')), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'app.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;

let fileStream = null;

function openLogFile() {
  if (fileStream) return fileStream;
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    // Rotaciona quando passa do limite (mantém 1 backup)
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    } catch (e) { /* arquivo ainda não existe */ }
    fileStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
    fileStream.on('error', () => { fileStream = null; });
  } catch (e) {
    fileStream = null;
  }
  return fileStream;
}

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 23);
}

function toFile(level, msg) {
  const s = openLogFile();
  if (!s) return;
  try {
    s.write(`[${stamp()}] [${level}] ${msg}\n`);
  } catch (e) { /* disco cheio / stream fechado */ }
}

function log(msg, color = 'reset') {
  console.log(`${colors[color] || ''}${msg}${colors.reset}`);
  toFile('INFO', String(msg).replace(/\x1b\[\d+m/g, ''));
}

function debug(msg) {
  // Só vai para o arquivo — não polui o console
  toFile('DEBUG', String(msg));
}

function logError(context, err) {
  const message = (err && (err.stack || err.message)) || String(err);
  console.error(`${colors.red}[ERRO ${context}] ${(err && err.message) || err}${colors.reset}`);
  toFile('ERROR', `${context}: ${message}`);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0 || !isFinite(bytes)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function formatDuration(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '--:--';
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

module.exports = { colors, log, debug, logError, formatBytes, formatDuration, LOG_FILE };
