// Self-update on a PC WITHOUT git: the code comes from "GitHub" (a local web server with a real tar.gz).   node test/selfupdate-download.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSelfUpdate, RESTART_CODE } from '../lib/selfupdate.mjs';

const base = mkdtempSync(join(tmpdir(), 'selfupdate-dl-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- a fake GitHub: the newest commit and a tarball of it (one folder around everything, like GitHub's)
let version = null;   // { sha, files: { 'server.mjs': '...' } }
const seen = [];
const server = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url} auth=${req.headers.authorization ? 'yes' : 'no'}`);
  if (req.headers.authorization !== 'Bearer tok123') { res.writeHead(401); return res.end('bad credentials'); }
  if (req.url === '/repos/o/r/commits/main') { res.writeHead(200); return res.end(version.sha); }
  const m = /^\/repos\/o\/r\/tarball\/(\w+)$/.exec(req.url);
  if (m && m[1] === version.sha) {
    const dir = mkdtempSync(join(base, 'snap-')), top = `o-r-${version.sha.slice(0, 7)}`;
    for (const [rel, text] of Object.entries(version.files)) { mkdirSync(join(dir, top, rel, '..'), { recursive: true }); writeFileSync(join(dir, top, rel), text); }
    const tgz = join(dir, 'x.tgz'); execFileSync('tar', ['-czf', 'x.tgz', top], { cwd: dir });
    res.writeHead(200); return res.end(readFileSync(tgz));
  }
  res.writeHead(404); res.end('nope');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const api = `http://127.0.0.1:${server.address().port}`;

// --- a PC: an app folder with no .git, its own .env and data
const pc = join(base, 'any-name-app');
mkdirSync(join(pc, 'lib'), { recursive: true }); mkdirSync(join(pc, 'data'), { recursive: true });
writeFileSync(join(pc, 'server.mjs'), 'export const v = 1;\n'); writeFileSync(join(pc, 'lib', 'a.mjs'), 'export const a = 1;\n');
writeFileSync(join(pc, '.env.example'), 'A=\n'); writeFileSync(join(pc, '.env'), 'A=1\nSELF_UPDATE_TOKEN=tok123\n'); writeFileSync(join(pc, 'data', 'keep.txt'), 'mine');
const V1 = { sha: 'a'.repeat(40), files: { 'server.mjs': 'export const v = 1;\n', 'lib/a.mjs': 'export const a = 1;\n', '.env.example': 'A=\n' } };

let busy = false; const exits = [];
const mk = (extra = {}) => startSelfUpdate({ root: pc, isIdle: () => !busy, log: () => {}, restart: (c) => exits.push(c),
  env: { SELF_UPDATE: 'on', SELF_UPDATE_MIN: '999', SELF_UPDATE_API: api, SELF_UPDATE_REPO: 'o/r', SELF_UPDATE_TOKEN: 'tok123', ...extra } });
const su = mk();

// 1) first run: the installed version is unknown, the files are the same -> recorded, nothing changed, no restart
version = V1;
await su.check();
assert.equal(su.status().state, 'up to date'); assert.equal(exits.length, 0);
assert.equal(su.status().lastUpdate.sha, V1.sha);
assert.ok(seen.every((s) => s.endsWith('auth=yes')), 'every request carries the token');
await su.check(); const n = seen.length; await su.check(); assert.equal(seen.length, n + 1, 'up to date: one small version request, no download');

// 2) new code while busy: waits
const V2 = { sha: 'b'.repeat(40), files: { 'server.mjs': 'export const v = 2;\n', 'lib/a.mjs': 'export const a = 1;\n', 'lib/new.mjs': 'export const n = 1;\n', 'public/index.html': '<p>2</p>', '.env.example': 'A=\nB=\n' } };
version = V2; busy = true;
await su.check();
assert.equal(su.status().waiting, true); assert.match(readFileSync(join(pc, 'server.mjs'), 'utf8'), /v = 1/);

// 3) idle: files replaced (only different ones), new ones created, .env and data untouched, restart code 75, new setting B reported
busy = false;
await su.check(); await sleep(1700);
assert.match(readFileSync(join(pc, 'server.mjs'), 'utf8'), /v = 2/); assert.ok(existsSync(join(pc, 'lib', 'new.mjs'))); assert.ok(existsSync(join(pc, 'public', 'index.html')));
assert.equal(readFileSync(join(pc, '.env'), 'utf8'), 'A=1\nSELF_UPDATE_TOKEN=tok123\n'); assert.equal(readFileSync(join(pc, 'data', 'keep.txt'), 'utf8'), 'mine');
assert.deepEqual(exits, [RESTART_CODE]); assert.deepEqual(su.status().envMissing, ['B']);
assert.equal(su.status().lastUpdate.files, 4);
assert.deepEqual(readdirSync(join(pc, 'data')).filter((f) => f.startsWith('selfupdate-') && f !== 'selfupdate.json' && !f.endsWith('gitconfig')), [], 'temporary download files are cleaned up');

// 4) a bad update (syntax error) is undone: old files back, the new file removed, no restart
const V3 = { sha: 'c'.repeat(40), files: { ...V2.files, 'server.mjs': 'export const = ;\n', 'lib/added.mjs': 'export const x = 1;\n' } };
version = V3;
await su.check(); await sleep(200);
assert.match(readFileSync(join(pc, 'server.mjs'), 'utf8'), /v = 2/); assert.ok(!existsSync(join(pc, 'lib', 'added.mjs')));
assert.equal(su.status().state, 'update failed'); assert.match(su.status().error, /undone/); assert.equal(exits.length, 1);
assert.equal(su.status().lastUpdate.sha, V2.sha, 'still on the old version');

// 5) only a page changed: applied, no restart
const V4 = { sha: 'd'.repeat(40), files: { ...V2.files, 'public/index.html': '<p>4</p>' } };
version = V4;
await su.check(); await sleep(1700);
assert.equal(readFileSync(join(pc, 'public', 'index.html'), 'utf8'), '<p>4</p>'); assert.equal(exits.length, 1); assert.match(su.status().state, /no restart needed/);

// 6) wrong token: a clear message; no token: asks for it
const bad = mk({ SELF_UPDATE_TOKEN: 'nope' }); await bad.check();
assert.match(bad.status().error, /token is wrong|SELF_UPDATE_TOKEN/);
const none = mk({ SELF_UPDATE_TOKEN: '' }); await none.check();
assert.match(none.status().state, /SELF_UPDATE_TOKEN/);

server.close();
console.log('selfupdate-download: ok');
