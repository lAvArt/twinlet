// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Development and test server for the studio: serves studio/ as static files on 127.0.0.1 and forwards the /rpc
// WebSocket to a control server (`twinlet mock-control --ws`, or a daemon), byte for byte, so the page and its
// WebSocket share one origin exactly as under the real studio server. It sends the same Content-Security-Policy
// the daemon does (contracts/project.json studio.auth), so a request to any other host fails here too.
//
//   node studio/tools/serve.mjs --root studio --rpc ws://127.0.0.1:PORT/rpc [--data demo] [--port 0]
// --data maps /data/... to a directory laid out like the daemon's (areas/<id>/<layer>.geojson, models/<id>/model.obj),
// e.g. the repository's demo/ folder.
// Prints one line: {"ready":true,"url":"http://127.0.0.1:N/"}

import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const root = resolve(args.root || 'studio');
const rpc = args.rpc ? new URL(args.rpc) : null;
const port = Number(args.port || 0);
const data = args.data ? resolve(args.data) : null;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.geojson': 'application/geo+json', '.obj': 'text/plain',
};
const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let path = decodeURIComponent(url.pathname);
  if (path.endsWith('/')) path += 'index.html';
  const base = data && path.startsWith('/data/') ? data : root;
  const file = normalize(join(base, base === data ? path.slice('/data'.length) : path));
  if (!file.startsWith(base + sep)) { res.writeHead(403).end(); return; }
  let st;
  try { st = statSync(file); } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Content-Security-Policy': CSP,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  createReadStream(file).pipe(res);
});

// WebSocket upgrade on /rpc: replay the client's handshake to the control server and splice the two sockets.
server.on('upgrade', (req, socket, head) => {
  if (!rpc || new URL(req.url, 'http://x').pathname !== '/rpc') { socket.destroy(); return; }
  const upstream = connect(Number(rpc.port), rpc.hostname, () => {
    const lines = [`GET ${rpc.pathname} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      lines.push(`${name}: ${name.toLowerCase() === 'host' ? rpc.host : req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const end = () => { upstream.destroy(); socket.destroy(); };
  upstream.on('error', end);
  socket.on('error', end);
});

server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, url: `http://127.0.0.1:${server.address().port}/` }));
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
