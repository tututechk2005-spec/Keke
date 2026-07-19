import crypto from 'crypto';
import { EventEmitter } from 'events';
import { BOT_TOKEN } from './config.js';

// Global notification bus used to decouple trading/scanner logic from the
// Telegram layer (avoids circular imports). telegram.js subscribes to this
// to push messages to users/admin.
export const notifyBus = new EventEmitter();
notifyBus.setMaxListeners(50);

export function notify(chatId, text, extra) {
  notifyBus.emit('notify', { chatId: String(chatId), text, extra: extra || null });
}

const ENC_KEY = crypto.scryptSync(BOT_TOKEN, 'binance-ai-bot-static-salt', 32);
const ALGO = 'aes-256-gcm';

export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, ENC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

export function decrypt(payload) {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);
  const decipher = crypto.createDecipheriv(ALGO, ENC_KEY, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export function fmtNum(n, decimals = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '-';
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function fmtPrice(n) {
  const num = Number(n);
  if (Number.isNaN(num)) return '-';
  if (num >= 100) return fmtNum(num, 2);
  if (num >= 1) return fmtNum(num, 4);
  return fmtNum(num, 6);
}

export function fmtPct(n, decimals = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '-';
  const sign = n > 0 ? '+' : '';
  return `${sign}${Number(n).toFixed(decimals)}%`;
}

export function fmtUsd(n) {
  const num = Number(n) || 0;
  const sign = num > 0 ? '+' : '';
  return `${sign}$${fmtNum(num, 2)}`;
}

export function maskKey(key) {
  if (!key || key.length < 8) return '****';
  return `${key.slice(0, 4)}${'*'.repeat(Math.max(4, key.length - 8))}${key.slice(-4)}`;
}

export function isValidBinanceKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9]{20,90}$/.test(key.trim());
}

export function roundStep(value, step) {
  if (!step || step <= 0) return value;
  const precision = Math.max(0, Math.round(-Math.log10(step)));
  const rounded = Math.floor(value / step) * step;
  return Number(rounded.toFixed(precision));
}

export function nowIso() {
  return new Date().toISOString();
}

export function bytesToMb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

// ============================================================
// Safe Telegram formatting (HTML parse mode)
// ============================================================
// Telegram's Markdown/MarkdownV2 modes are extremely strict about escaping
// and unmatched entities ("_", "*", "`", "[", etc.) — any stray character in
// dynamic content (usernames, Binance error messages, user-typed broadcast
// text) throws "400: Bad Request: can't parse entities" and the message
// silently fails to send. HTML mode only needs three characters escaped
// (&, <, >), which we fully control here, so every helper below escapes its
// input before wrapping it in a tag — the resulting string is always valid,
// always-balanced HTML and can never crash a sendMessage/editMessageText call.

export function escapeHtml(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Strips all HTML tags, leaving plain readable text — used as a last-resort
 * fallback if Telegram ever rejects an HTML-formatted message for any reason. */
export function stripHtml(input) {
  return String(input || '').replace(/<\/?[a-zA-Z][^>]*>/g, '');
}

export function bold(text) {
  return `<b>${escapeHtml(text)}</b>`;
}

export function italic(text) {
  return `<i>${escapeHtml(text)}</i>`;
}

export function code(text) {
  return `<code>${escapeHtml(text)}</code>`;
}

export function pre(text) {
  return `<pre>${escapeHtml(text)}</pre>`;
}

export function spoiler(text) {
  return `<tg-spoiler>${escapeHtml(text)}</tg-spoiler>`;
}

export function link(text, url) {
  return `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>`;
}

/**
 * Sends a message via the bot API, guaranteed not to throw due to
 * formatting. Tries HTML first; if Telegram still rejects it as a parse
 * error (should be unreachable given the escaping above, but kept as a
 * defense-in-depth last resort), retries once as plain text with all tags
 * stripped so the user still receives the content.
 */
export async function safeSendMessage(api, chatId, text, extra = {}) {
  try {
    return await api.sendMessage(chatId, text, { parse_mode: 'HTML', ...extra });
  } catch (err) {
    const desc = err?.description || err?.message || '';
    if (/can't parse entities|can't find end/i.test(desc)) {
      try {
        return await api.sendMessage(chatId, stripHtml(text), { ...extra, parse_mode: undefined });
      } catch (fallbackErr) {
        throw fallbackErr;
      }
    }
    throw err;
  }
}

/** Same safety net as safeSendMessage, for editing an existing message by id. */
export async function safeEditMessageText(api, chatId, messageId, text, extra = {}) {
  try {
    return await api.editMessageText(chatId, messageId, text, { parse_mode: 'HTML', ...extra });
  } catch (err) {
    const desc = err?.description || err?.message || '';
    if (/can't parse entities|can't find end/i.test(desc)) {
      try {
        return await api.editMessageText(chatId, messageId, stripHtml(text), { ...extra, parse_mode: undefined });
      } catch (fallbackErr) {
        throw fallbackErr;
      }
    }
    throw err;
  }
}
