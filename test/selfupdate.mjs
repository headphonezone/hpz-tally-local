// Self-update against real temporary git repos (a "GitHub" bare repo, a developer clone, a PC clone).   node test/selfupdate.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envKeys, newEnvKeys, startSelfUpdate, RESTART_CODE } from '../lib/selfupdate.mjs';

// --- pure helpers
assert.deepEqual([...envKeys('# c\nA=1\nB="x y"\n\nC=\n').entries()], [['A', '1'], ['B', 'x y'], ['C', '']]);
assert.deepEqual(newEnvKeys('A=\n', 'A=\nB=\nC=\n', 'A=1\nC=5\n'), ['B'], 'only keys the update added that this .env lacks');
assert.deepEqual(newEnvKeys('A=\n', 'A=\nB=\n', 'A=1\n', { B: 'from-process' }), [], 'set in the process environment counts');
assert.deepEqual(newEnvKeys('A=\nB=\n', 'A=\nB=\n', ''), [], 'keys that were already in .env.example are not news');

// --- real repos
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim();
const base = mkdtempSync(join(tmpdir(), 'selfupdate-'));
const remote = join(base, 'remote.git'), dev = join(base, 'dev'), pc = join(base, 'pc');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
execFileSync('git', ['clone', '-q', remote, dev], { env });
g(dev, 'checkout', '-q', '-b', 'main');
mkdirSync(join(dev, 'lib'));
writeFileSync(join(dev, '.env.example'), 'A=\n');
writeFileSync(join(dev, 'lib', 'a.mjs'), 'export const v = 1;\n');
g(dev, 'add', '.'); g(dev, 'commit', '-q', '-m', 'one'); g(dev, 'push', '-q', 'origin', 'main');
execFileSync('git', ['clone', '-q', remote, pc], { env });
writeFileSync(join(pc, '.env'), 'A=1\n');   // this PC's own .env (not in git)

let busy = true, exitCodes = [];
const mk = () => startSelfUpdate({ root: pc, isIdle: () => !busy, log: () => {}, restart: (c) => exitCodes.push(c), env: { SELF_UPDATE: 'on', SELF_UPDATE_MIN: '999' } });
const su = mk();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await su.check();
assert.equal(su.status().state, 'up to date');

// 1) new code on GitHub while the app is busy: waits, nothing pulled
writeFileSync(join(dev, 'lib', 'a.mjs'), 'export const v = 2;\n');
writeFileSync(join(dev, '.env.example'), 'A=\nB=\n');
g(dev, 'add', '.'); g(dev, 'commit', '-q', '-m', 'two'); g(dev, 'push', '-q', 'origin', 'main');
await su.check();
assert.equal(su.status().waiting, true); assert.match(su.status().state, /busy/);
assert.match(readFileSync(join(pc, 'lib', 'a.mjs'), 'utf8'), /v = 1/);

// 2) idle: pulled, restart asked with code 75, the new setting B is reported as missing until it is in .env
busy = false;
await su.check(); await sleep(1700);
assert.match(readFileSync(join(pc, 'lib', 'a.mjs'), 'utf8'), /v = 2/);
assert.deepEqual(exitCodes, [RESTART_CODE]);
assert.deepEqual(su.status().envMissing, ['B']);
assert.equal(readFileSync(join(pc, '.env'), 'utf8'), 'A=1\n', '.env is never touched');
writeFileSync(join(pc, '.env'), 'A=1\nB=2\n');
assert.deepEqual(su.status().envMissing, []);

// 3) an update with a syntax error is undone
const head = g(pc, 'rev-parse', 'HEAD');
writeFileSync(join(dev, 'lib', 'bad.mjs'), 'export const = ;\n');
g(dev, 'add', '.'); g(dev, 'commit', '-q', '-m', 'bad'); g(dev, 'push', '-q', 'origin', 'main');
await su.check(); await sleep(200);
assert.equal(g(pc, 'rev-parse', 'HEAD'), head, 'bad update undone');
assert.equal(su.status().state, 'update failed'); assert.match(su.status().error, /undone/);
assert.equal(exitCodes.length, 1, 'no restart for a bad update');

// 4) a tracked file changed on this PC: not updated
g(dev, 'rm', '-q', 'lib/bad.mjs'); g(dev, 'commit', '-q', '-m', 'fix'); g(dev, 'push', '-q', 'origin', 'main');
writeFileSync(join(pc, 'lib', 'a.mjs'), 'export const v = 99;\n');
await su.check();
assert.match(su.status().state, /changed on this PC/);
g(pc, 'checkout', '--', 'lib/a.mjs');
await su.check(); await sleep(1700);
assert.equal(g(pc, 'rev-parse', 'HEAD'), g(dev, 'rev-parse', 'HEAD'));
assert.equal(exitCodes.length, 2);

// 5) token mode (the app runs as a service account): git's global config is replaced by an empty one and updates still work
g(dev, 'commit', '-q', '--allow-empty', '-m', 'three'); g(dev, 'push', '-q', 'origin', 'main');
const tok = startSelfUpdate({ root: pc, isIdle: () => true, log: () => {}, restart: (c) => exitCodes.push(c), env: { SELF_UPDATE: 'on', SELF_UPDATE_TOKEN: 'ghp_test', SELF_UPDATE_MIN: '999' } });
await tok.check(); await sleep(1700);
assert.equal(g(pc, 'rev-parse', 'HEAD'), g(dev, 'rev-parse', 'HEAD')); assert.equal(exitCodes.length, 3);
assert.ok(existsSync(join(pc, 'data', 'selfupdate-gitconfig')));
assert.ok(!JSON.stringify(tok.status()).includes('ghp_test'), 'the token never appears in the status');

// 6) off switch
const off = startSelfUpdate({ root: pc, isIdle: () => true, log: () => {}, env: { SELF_UPDATE: 'off' } });
assert.equal(off.status().enabled, false);
console.log('selfupdate: ok');
