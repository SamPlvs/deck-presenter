#!/usr/bin/env node
// Serves the presenter (web/) and one deck side by side, the same way the Mac app does:
//   /app/...            the presenter
//   /deck/<id>/...      the deck's folder
// so the presenter can be worked on in any browser.
//
//   node scripts/dev-server.mjs <deck.html | deck-folder> [--port 5178]

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..', 'web');
const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const port = portArg >= 0 ? Number(args[portArg + 1]) : 5178;
const target = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.pdf': 'application/pdf'
};

function locate(p) {
  if (!p) return null;
  const abs = path.resolve(p);
  const st = fs.statSync(abs);
  if (st.isFile()) return { root: path.dirname(abs), entry: path.basename(abs) };
  const html = fs.readdirSync(abs).filter(f => /\.html?$/i.test(f) && !f.startsWith('.'));
  const entry = html.find(f => /^index\.html?$/i.test(f)) || (html.length === 1 ? html[0] : null)
    || html.find(f => fs.readFileSync(path.join(abs, f), 'utf8').includes('<deck-stage'));
  if (!entry) throw new Error('No deck HTML found in ' + abs);
  return { root: abs, entry };
}

const deck = locate(target);
const deckId = 'dev';

function send(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1, status = 200;
    if (range && st.size) {
      start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return; }
      status = 206;
    }
    const headers = { 'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || !st.size) { res.end(); return; }
    fs.createReadStream(file, { start, end }).pipe(res);
  });
}

function inside(root, rel) {
  const file = path.resolve(root, '.' + path.sep + rel);
  return file === root || file.startsWith(root + path.sep) ? file : null;
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);
  if (p === '/') {
    const q = deck ? `?deck=${encodeURIComponent(`/deck/${deckId}/${deck.entry}`)}&name=${encodeURIComponent(deck.entry === 'index.html' ? path.basename(deck.root) + '.html' : deck.entry)}` : '';
    res.writeHead(302, { Location: '/app/index.html' + q }); res.end(); return;
  }
  if (p.startsWith('/app/')) {
    const file = inside(webRoot, p.slice(5)); if (file) return send(req, res, file);
  } else if (deck && p.startsWith(`/deck/${deckId}/`)) {
    const file = inside(deck.root, p.slice(`/deck/${deckId}/`.length)); if (file) return send(req, res, file);
  }
  res.writeHead(404); res.end('Not found');
}).listen(port, '127.0.0.1', () => {
  console.log(`Deck Presenter dev server: http://localhost:${port}/`);
  if (deck) console.log(`Deck: ${path.join(deck.root, deck.entry)}`);
});
