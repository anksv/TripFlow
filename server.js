// Local preview: serves the static site exactly as GitHub Pages will (public/ at the root, lib/ under
// /lib/), then opens the browser. All planning runs in the page; this server holds no logic.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const MOUNTS = [['/lib/', path.join(ROOT, 'lib')], ['/', path.join(ROOT, 'public')]];
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
};

http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const [prefix, dir] = MOUNTS.find(([p]) => pathname.startsWith(p));
  const rel = decodeURIComponent(pathname.slice(prefix.length)) || 'index.html';
  const file = path.normalize(path.join(dir, rel));
  if (!file.startsWith(dir + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}).listen(PORT, () => {
  const target = `http://localhost:${PORT}`;
  console.log(`TripFlow running at ${target}`);
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  if (!process.env.NO_OPEN) exec(`${opener} ${target}`);
});
