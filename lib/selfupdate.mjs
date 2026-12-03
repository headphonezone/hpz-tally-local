// Self-update: every few minutes the app looks at GitHub's main branch; when there is newer merged code and the app is idle it pulls it
// (fast-forward only), checks the changed files, and exits with code 75 so pm2 / run.cmd start it again with the new code. So a merge on
// GitHub reaches every PC without anyone pulling by hand.
//
// A PC without git (no .git folder in the app folder) does the same by downloading main from GitHub's API instead (lib/selfupdate-download.mjs;
// needs SELF_UPDATE_TOKEN in .env). The app folder's name and the pm2 process name do not matter.
//
// What it will NOT do: touch .env (it is not in git — a PC's secrets and Tally address stay as they are), update when the folder is not on
// main, has local changes to tracked files, or has commits GitHub does not have, or while a job is running (it waits and tries again).
// New settings: when an update adds a key to .env.example that this PC's .env lacks, the status lists it (the page shows a banner).
//
// Off with SELF_UPDATE=off in .env. Interval: SELF_UPDATE_MIN (default 5).
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadUpdate } from './selfupdate-download.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RESTART_CODE = 75;

// KEY=value lines (not comments) -> Map(key -> value)
export function envKeys(text) {
  const m = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) m.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim().replace(/^["']|["']$/g, ''));
  }
  return m;
}

// Keys an update added to .env.example (in `after`, not in `before`) that this PC's .env does not have a value for.
export function newEnvKeys(before, after, envText, processEnv = {}) {
  const had = envKeys(before), now = envKeys(after), mine = envKeys(envText);
  return [...now.keys()].filter((k) => !had.has(k) && !(mine.get(k) || processEnv[k]));
}

export function startSelfUpdate({ isIdle, log = console.log, root = join(HERE, '..'), everyMs, restart, env = process.env } = {}) {
  const dataDir = join(root, 'data'), stateFile = join(dataDir, 'selfupdate.json');
  const enabled = String(env.SELF_UPDATE || 'on').toLowerCase() !== 'off';
  const st = { enabled, lastCheck: null, state: enabled ? 'starting' : 'off', waiting: false, error: '', commit: '', lastUpdate: null, envAdded: [] };
  try { Object.assign(st, { lastUpdate: JSON.parse(readFileSync(stateFile, 'utf8')) }); st.envAdded = st.lastUpdate?.envAdded || []; } catch { /* first run */ }
  let running = false;

  // GitHub login for the private repo. By default git uses the Windows user's own saved login (fine when the app runs as that user, e.g. run.cmd).
  // When pm2 runs the app as a service account (LOCAL SERVICE) that login is out of reach and even ~/.gitconfig cannot be read: then
  // SELF_UPDATE_TOKEN in .env (a read-only GitHub token for this repo) is used instead, handed to git through its environment only —
  // never in a command line or a file — and git's global config is replaced by an empty one.
  const token = String(env.SELF_UPDATE_TOKEN || '').trim();
  let gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  if (token) {
    const empty = join(dataDir, 'selfupdate-gitconfig');
    try { mkdirSync(dataDir, { recursive: true }); if (!existsSync(empty)) writeFileSync(empty, ''); } catch { /* reported by the first git call */ }
    gitEnv = { ...gitEnv, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64') };
  }
  const hint = (m) => (/permission denied|authentication|could not read|terminal prompts|403|404|not found/i.test(m) && !token
    ? `${m} — if the app runs as a service account, put a read-only GitHub token in .env as SELF_UPDATE_TOKEN` : m);

  const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: root, timeout: 5 * 60e3, windowsHide: true, maxBuffer: 20e6, ...opts }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error((stderr || err.message || '').toString().trim().split('\n').slice(-3).join(' | ')), { code: err.code })); else resolve(String(stdout).trim());
    });
  });
  // The app often runs as another Windows user than the one that owns the folder (pm2): git then refuses with "dubious ownership"
  // unless the folder is trusted — said on the command line, so no global git setting has to be changed on the PC.
  const git = (...a) => run('git', ['-c', `safe.directory=${root.replaceAll('\\', '/')}`, ...a], { env: gitEnv });

  // A PC with git (the app folder is a clone) updates through git; a PC without it downloads the code from GitHub's API (lib/selfupdate-download.mjs).
  const gitMode = existsSync(join(root, '.git')) && String(env.SELF_UPDATE_MODE || '').toLowerCase() !== 'download';
  const restartSoon = () => {
    st.state = 'updated — restarting';
    if (!isIdle()) { st.state = 'updated — restart waiting: the app is busy'; st.waiting = true; return; }   // the code is new; the next tick restarts it
    setTimeout(() => (restart || ((c) => process.exit(c)))(RESTART_CODE), 1500);
  };
  async function check() {
    if (gitMode) return checkGit();
    if (!enabled || running) return;
    running = true; st.error = '';
    try { await downloadUpdate({ root, dataDir, stateFile, env, token, st, isIdle, run, newEnvKeys, restartSoon, log }); }
    catch (err) { st.error = hint(err.message); st.state = 'update failed'; log('Self-update: ' + st.error); }
    finally { running = false; }
  }

  async function checkGit() {
    if (!enabled || running) return;
    running = true; st.error = '';
    try {
      const branch =await git('rev-parse', '--abbrev-ref', 'HEAD');
      st.commit = (await git('rev-parse', '--short', 'HEAD'));
      if (branch !== 'main') { st.state = `not on main (on ${branch}) — not updating`; return; }
      await git('fetch', '--quiet', 'origin', 'main');
      const local = await git('rev-parse', 'HEAD'), remote = await git('rev-parse', 'origin/main');
      st.lastCheck = new Date().toISOString();
      if (local === remote) { st.state = 'up to date'; st.waiting = false; return; }
      const ahead = await git('merge-base', '--is-ancestor', local, remote).then(() => true, () => false);
      if (!ahead) { st.state = 'this PC has commits GitHub does not have — not updating'; return; }
      if (await git('status', '--porcelain', '--untracked-files=no')) { st.state = 'files were changed on this PC — not updating'; return; }
      if (!isIdle()) { st.state = 'update waiting: the app is busy'; st.waiting = true; return; }

      // Apply: fast-forward, check the changed code, install packages if they changed; any failure puts the old code back.
      const exampleBefore = await git('show', `${local}:.env.example`).catch(() => '');
      await git('merge', '--ff-only', remote);
      try {
        const files = (await git('diff', '--name-only', local, remote)).split('\n').filter(Boolean);
        for (const f of files.filter((x) => /\.(mjs|js)$/.test(x) && existsSync(join(root, x)) && !x.startsWith('public/') && !x.startsWith('test/'))) await run(process.execPath, ['--check', f]);
        if (files.some((f) => f === 'package.json' || f === 'package-lock.json')) await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { shell: true });
        const exampleAfter = readFileSync(join(root, '.env.example'), 'utf8');
        const envText = existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : '';
        const added = newEnvKeys(exampleBefore, exampleAfter, envText, env);
        st.lastUpdate = { at: new Date().toISOString(), from: local.slice(0, 7), to: remote.slice(0, 7), files: files.length, envAdded: [...new Set([...(st.envAdded || []), ...added])] };
        mkdirSync(dataDir, { recursive: true }); writeFileSync(stateFile, JSON.stringify(st.lastUpdate));
        st.envAdded = st.lastUpdate.envAdded;
      } catch (err) {
        await git('reset', '--hard', local).catch(() => {});
        throw new Error(`update to ${remote.slice(0, 7)} was undone: ${err.message}`);
      }
      log(`Self-update: ${local.slice(0, 7)} -> ${remote.slice(0, 7)}${st.envAdded.length ? ` — new .env settings missing on this PC: ${st.envAdded.join(', ')}` : ''}; restarting`);
      st.state = 'updated — restarting';
      if (!isIdle()) { st.state = 'updated — restart waiting: the app is busy'; st.waiting = true; return; }   // code is new; the next tick restarts it
      setTimeout(() => (restart || ((c) => process.exit(c)))(RESTART_CODE), 1500);
    } catch (err) {
      st.error = hint(err.message); st.state = 'update failed'; log('Self-update: ' + st.error);
    } finally { running = false; }
  }

  // The code is already updated but the restart had to wait for a job: restart as soon as the app is idle.
  async function tick() {
    if (st.state.startsWith('updated — restart waiting') && isIdle()) { log('Self-update: app idle — restarting'); st.state = 'updated — restarting'; setTimeout(() => (restart || ((c) => process.exit(c)))(RESTART_CODE), 1500); return; }
    await check();
  }
  if (enabled) {
    const ms = everyMs || Math.max(1, Number(env.SELF_UPDATE_MIN) || 5) * 60e3;
    setTimeout(() => { tick(); }, 45e3).unref();
    setInterval(() => { tick(); }, ms).unref();
  }
  const status = () => {
    // A key stops being "missing" once the PC's .env has it.
    let envText = ''; try { envText = readFileSync(join(root, '.env'), 'utf8'); } catch { /* none */ }
    const mine = envKeys(envText);
    return { enabled: st.enabled, state: st.state, lastCheck: st.lastCheck, waiting: st.waiting, error: st.error, commit: st.commit, lastUpdate: st.lastUpdate,
      envMissing: (st.envAdded || []).filter((k) => !(mine.get(k) || env[k])) };
  };
  return { status, check: tick };
}
