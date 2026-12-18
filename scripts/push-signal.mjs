#!/usr/bin/env node
/**
 * Publish a Crypto Quantum Watch signal to the PocketTrader public feed (branch `signals`, file signals.json).
 * Uses the GitHub CLI (`gh`) already authenticated on this machine. Signals contain NO secrets.
 *
 *   node scripts/push-signal.mjs --asset BTC --side buy --price 44800 --reason "Seuil d'entrée franchi"
 *   node scripts/push-signal.mjs --json '{"asset":"ALGO","side":"sell","price":0.095,"reason":"Seuil de sortie"}'
 *   node scripts/push-signal.mjs --list
 *   node scripts/push-signal.mjs --clear-tests
 * Options: --id <id> (default: cqw-<timestamp>-<asset>), --amount <EUR> (optional, capped in the app), --test, --dry-run,
 *          --repo owner/name (default lyonkg/pockettrader), --branch (default signals)
 */
import { execFileSync } from 'node:child_process';

const ASSETS = ['STRK', 'ALGO', 'BTC', 'NEAR'];
const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const KEEP = 100;
const MAX_AGE_MS = 7 * 24 * 3600_000;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

function fail(msg) {
  console.error(`push-signal: ${msg}`);
  process.exit(1);
}

function gh(apiArgs, body) {
  const a = ['api', ...apiArgs];
  if (body) a.push('--input', '-');
  return execFileSync('gh', a, { input: body ? JSON.stringify(body) : undefined, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function normalizeAsset(v) {
  let s = String(v ?? '').trim().toUpperCase().replace(/[-/ ]?(EUR|USD|USDT)$/, '');
  if (s === 'XBT' || s === 'XXBT') s = 'BTC';
  return ASSETS.includes(s) ? s : null;
}

export function buildSignal(o, now = Date.now()) {
  const asset = normalizeAsset(o.asset);
  if (!asset) throw new Error(`asset must be one of ${ASSETS.join(', ')} (CKB is not listed on Kraken), got "${o.asset}"`);
  const side = o.side === 'buy' || o.side === 'sell' ? o.side : null;
  if (!side) throw new Error('side must be buy or sell');
  const price = Number(o.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error('price must be a positive number (EUR)');
  const ts = o.ts != null ? new Date(typeof o.ts === 'number' && o.ts < 1e12 ? o.ts * 1000 : o.ts).getTime() : now;
  if (!Number.isFinite(ts)) throw new Error('invalid ts');
  const test = o.test === true || o.test === 'true';
  const id = String(o.id ?? `cqw-${new Date(ts).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${asset}${test ? '-test' : ''}`);
  if (!ID_RE.test(id)) throw new Error('id must match ' + ID_RE);
  const reason = String(o.reason ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 200) || 'Signal Crypto Quantum Watch';
  const s = { id, ts: new Date(ts).toISOString(), asset, side, price, reason };
  if (o.amount != null || o.amountEur != null) {
    const amt = Number(o.amount ?? o.amountEur);
    if (!Number.isFinite(amt) || amt <= 0) throw new Error('amount must be a positive number (EUR)');
    s.amountEur = amt;
  }
  if (test) s.test = true;
  return s;
}

function readFeed(repo, branch) {
  try {
    const res = JSON.parse(gh([`repos/${repo}/contents/signals.json?ref=${branch}`]));
    const feed = JSON.parse(Buffer.from(res.content, 'base64').toString('utf8'));
    return { sha: res.sha, feed: Array.isArray(feed) ? { version: 1, signals: feed } : feed };
  } catch (e) {
    const msg = String(e.stderr || e.message);
    if (/404|Not Found/i.test(msg)) return { sha: undefined, feed: { version: 1, signals: [] } };
    throw e;
  }
}

function ensureBranch(repo, branch) {
  try {
    gh([`repos/${repo}/branches/${branch}`]);
  } catch {
    const main = JSON.parse(gh([`repos/${repo}/git/ref/heads/main`])).object.sha;
    gh([`repos/${repo}/git/refs`, '-X', 'POST'], { ref: `refs/heads/${branch}`, sha: main });
  }
}

function writeFeed(repo, branch, feed, sha, message) {
  feed.updatedAt = new Date().toISOString();
  const content = Buffer.from(JSON.stringify(feed, null, 2) + '\n').toString('base64');
  const body = { message, content, branch };
  if (sha) body.sha = sha;
  return JSON.parse(gh([`repos/${repo}/contents/signals.json`, '-X', 'PUT'], body));
}

function main() {
  const a = args(process.argv.slice(2));
  const repo = a.repo || 'lyonkg/pockettrader';
  const branch = a.branch || 'signals';
  if (a.help || a.h) {
    console.log('Usage: node scripts/push-signal.mjs --asset STRK|ALGO|BTC|NEAR --side buy|sell --price <EUR> --reason "..." [--id ID] [--amount EUR] [--test] [--dry-run]');
    console.log('       node scripts/push-signal.mjs --list | --clear-tests');
    return;
  }
  if (a.list) {
    const { feed } = readFeed(repo, branch);
    console.log(JSON.stringify(feed, null, 2));
    return;
  }
  if (!a['dry-run']) ensureBranch(repo, branch);
  const { sha, feed } = readFeed(repo, branch);
  feed.version = 1;
  feed.signals = Array.isArray(feed.signals) ? feed.signals : [];
  if (a['clear-tests']) {
    const before = feed.signals.length;
    feed.signals = feed.signals.filter((s) => s.test !== true);
    if (a['dry-run']) return console.log(`would remove ${before - feed.signals.length} test signal(s)`);
    writeFeed(repo, branch, feed, sha, 'signals: clear test signals');
    console.log(`removed ${before - feed.signals.length} test signal(s)`);
    return;
  }
  let input = a;
  if (typeof a.json === 'string') {
    try { input = { ...JSON.parse(a.json), test: a.test || JSON.parse(a.json).test }; } catch { fail('--json is not valid JSON'); }
  }
  let s;
  try { s = buildSignal(input); } catch (e) { fail(e.message); }
  if (feed.signals.some((x) => x.id === s.id)) fail(`a signal with id ${s.id} already exists`);
  const now = Date.now();
  feed.signals = [...feed.signals.filter((x) => now - new Date(x.ts).getTime() < MAX_AGE_MS), s].slice(-KEEP);
  if (a['dry-run']) return console.log(JSON.stringify(s, null, 2));
  const res = writeFeed(repo, branch, feed, sha, `signal: ${s.side} ${s.asset} @ ${s.price}${s.test ? ' (TEST)' : ''}`);
  console.log(JSON.stringify({ ok: true, signal: s, commit: res.commit?.sha, feed: `https://raw.githubusercontent.com/${repo}/${branch}/signals.json` }, null, 2));
}

main();
