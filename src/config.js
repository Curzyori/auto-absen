import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';

// VPS Tencent kadang timeout kalau koneksi keluar lewat IPv6; paksa IPv4 untuk Telegram.
dns.setDefaultResultOrder('ipv4first');

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile(path.join(ROOT_DIR, '.env'));

function required(name) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`Env ${name} belum diisi di .env`);
  return value;
}

export const config = {
  miraKey: required('MIRA_KEY'),
  miraBaseUrl: (process.env.MIRA_BASE_URL || 'https://api.muaraai.com/v1/mira').replace(/\/+$/, ''),
  telegramToken: required('TELEGRAM_MIRA_CURZY_BOT_KEY'),
  ownerId: required('TELEGRAM_OWNER_ID'),
  pollIntervalSec: Math.max(5, Number(process.env.POLL_INTERVAL_SEC) || 15),
  classWindowBeforeMin: Math.max(0, Number(process.env.CLASS_WINDOW_BEFORE_MIN ?? 15)),
  classWindowAfterMin: Math.max(0, Number(process.env.CLASS_WINDOW_AFTER_MIN ?? 15)),
  timezone: process.env.TIMEZONE || 'Asia/Jakarta',
  dataDir: process.env.DATA_DIR
    ? path.resolve(ROOT_DIR, process.env.DATA_DIR)
    : path.join(ROOT_DIR, 'data'),
};
