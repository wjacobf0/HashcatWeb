'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const cfg = require('./config');
const jobs = require('./jobs');

// Complete hashcat hash-mode list, generated from `hashcat --hash-info`
// into app/modes.json ([{m, name, category, deprecated}], ~598 entries).
// Regenerate after a hashcat upgrade with scripts/gen-modes.sh.
let MODES = [];
try {
  MODES = JSON.parse(fs.readFileSync(path.join(__dirname, 'modes.json'), 'utf8'));
} catch (e) {
  console.error('WARNING: could not load modes.json:', e.message);
}

function send(res, code, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(data);
}

function listDir(dir) {
  try { return fs.readdirSync(dir).filter(f => !f.startsWith('.')); }
  catch (_) { return []; }
}

// Count the effective rules in a hashcat .rule file: non-blank lines that
// aren't comments (#). Cached by path+mtime+size so large files (dive.rule ~99k
// lines) aren't re-read on every page load. Returns null if unreadable.
const ruleCountCache = new Map();
function countRules(file) {
  try {
    const st = fs.statSync(file);
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = ruleCountCache.get(file);
    if (hit && hit.key === key) return hit.count;
    let count = 0;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim();
      if (t && t[0] !== '#') count++;
    }
    ruleCountCache.set(file, { key, count });
    return count;
  } catch (_) { return null; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 50 * 1024 * 1024) req.destroy(); });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

const CONTENT_TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

function serveStatic(res, file) {
  const full = path.join(cfg.paths.public, file);
  if (!full.startsWith(cfg.paths.public)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(full, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---- SSE clients ----
const sseClients = new Set();
function broadcast(obj) {
  const payload = `data: ${JSON.stringify(obj)}\n\n`;
  for (const c of sseClients) { try { c.write(payload); } catch (_) {} }
}
jobs.on('update', (id) => broadcast({ type: 'update', job: jobs.get(id) }));
jobs.on('remove', (id) => broadcast({ type: 'remove', id }));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/') return serveStatic(res, 'index.html');
    if (req.method === 'GET' && /^\/[\w.-]+\.(js|css|html)$/.test(p)) return serveStatic(res, p.slice(1));

    if (req.method === 'GET' && p === '/api/lists') {
      return send(res, 200, {
        modes: MODES,
        wordlists: listDir(cfg.paths.wordlists),
        // rules carry their rule count so the UI can show it in the dropdown
        rules: listDir(cfg.paths.rules).map(name => ({
          name, count: countRules(path.join(cfg.paths.rules, name)),
        })),
      });
    }

    if (req.method === 'GET' && p === '/api/env') {
      return execFile(cfg.hashcatBin, ['--version'], { env: { ...process.env, LD_LIBRARY_PATH: cfg.ldLibraryPath } }, (e, out) => {
        send(res, 200, { hashcat: (out || '').trim() || 'unknown', bin: cfg.hashcatBin });
      });
    }

    if (req.method === 'GET' && p === '/api/jobs') return send(res, 200, jobs.list());

    if (req.method === 'POST' && p === '/api/jobs') {
      const body = await readBody(req);
      let spec;
      try { spec = JSON.parse(body); } catch (_) { return send(res, 400, { error: 'invalid JSON' }); }
      if (!spec.hashes || !String(spec.hashes).trim()) return send(res, 400, { error: 'no hashes provided' });
      if (!spec.mode) return send(res, 400, { error: 'no hash mode selected' });
      if (spec.attack === '0' && !spec.wordlist) return send(res, 400, { error: 'dictionary attack needs a wordlist' });
      if (spec.attack === '3' && !spec.mask) return send(res, 400, { error: 'mask attack needs a mask' });
      return send(res, 201, jobs.create(spec));
    }

    let m;
    if ((m = p.match(/^\/api\/jobs\/([0-9a-f]+)$/)) && req.method === 'GET') {
      const job = jobs.jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'not found' });
      return send(res, 200, { ...jobs.get(m[1]), log: job.log.slice(-200) });
    }
    if ((m = p.match(/^\/api\/jobs\/([0-9a-f]+)\/cracked$/)) && req.method === 'GET') {
      const job = jobs.jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'not found' });
      return send(res, 200, { cracked: jobs.readCracked(job) });
    }
    if ((m = p.match(/^\/api\/jobs\/([0-9a-f]+)\/stop$/)) && req.method === 'POST') {
      return send(res, 200, { ok: jobs.stop(m[1]) });
    }
    if ((m = p.match(/^\/api\/jobs\/([0-9a-f]+)$/)) && req.method === 'DELETE') {
      const r = jobs.delete(m[1]);
      return send(res, r.ok ? 200 : 409, r);
    }

    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      sseClients.add(res);
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (_) {} }, 15000);
      req.on('close', () => { clearInterval(ka); sseClients.delete(res); });
      return;
    }

    return send(res, 404, { error: 'not found' });
  } catch (err) {
    return send(res, 500, { error: err.message });
  }
});

server.listen(cfg.port, cfg.host, () => {
  console.log(`HashcatWeb listening on http://${cfg.host}:${cfg.port}`);
  console.log(`hashcat: ${cfg.hashcatBin}`);
});
