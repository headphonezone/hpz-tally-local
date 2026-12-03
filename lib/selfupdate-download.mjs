// Self-update for a PC WITHOUT git (lib/selfupdate.mjs uses this when the app folder has no .git): the code of GitHub's main branch is downloaded
// through GitHub's API (a private repository: SELF_UPDATE_TOKEN in .env, a read-only token), unpacked with the PC's own `tar`, and copied over the
// app folder — except .env, data, node_modules and the like, which are never touched. Nothing depends on the app's folder name or its pm2 name:
// the folder is wherever this code runs from, and the restart is the app quitting (exit code 75) for pm2 / run.cmd to start it again.
//
// Safety: only files whose content differs are replaced, the old copies are kept until the new code passes `node --check`, and any failure puts
// the old files back. The version that is installed is remembered in data/selfupdate.json (the first run on a PC does not know it, downloads
// main once and changes nothing — and restarts nothing — when the files are already the same).
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const KEEP = /^(\.env|\.git|\.claude|data|data-backup[^/]*|node_modules|graphify-out)(\/|$)/;   // never replaced, never deleted
const listFiles = (dir, base = '') => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name), base + e.name + '/') : [base + e.name]));

export async function downloadUpdate({ root, dataDir, stateFile, env, token, st, isIdle, run, newEnvKeys, restartSoon, log }) {
  const api = String(env.SELF_UPDATE_API || 'https://api.github.com').replace(/\/$/, '');
  const repo = env.SELF_UPDATE_REPO || 'headphonezone/hpz-tally-local';
  if (!token) { st.state = 'cannot check: put SELF_UPDATE_TOKEN in .env (this PC has no git)'; return; }
  const headers = { Authorization: `Bearer ${token}`, 'User-Agent': 'hpz-tally-app', 'X-GitHub-Api-Version': '2022-11-28' };
  const fail = (what, res) => new Error(`GitHub ${what}: answered ${res.status}${[401, 403, 404].includes(res.status) ? ' — the SELF_UPDATE_TOKEN is wrong, expired or has no access to the repository' : ' — try again later'}`);

  const r1 = await fetch(`${api}/repos/${repo}/commits/main`, { headers: { ...headers, Accept: 'application/vnd.github.sha' }, signal: AbortSignal.timeout(30e3) });
  if (!r1.ok) throw fail('version check', r1);
  const remote = (await r1.text()).trim();
  st.lastCheck = new Date().toISOString();
  const have = st.lastUpdate?.sha || '';
  st.commit = (have || '').slice(0, 7);
  if (have === remote) { st.state = 'up to date'; st.waiting = false; return; }
  if (!isIdle()) { st.state = 'update waiting: the app is busy'; st.waiting = true; return; }

  const tgz = join(dataDir, `selfupdate-${remote.slice(0, 7)}.tgz`), tmp = join(dataDir, 'selfupdate-new'), bak = join(dataDir, 'selfupdate-old');
  mkdirSync(dataDir, { recursive: true });
  for (const p of [tmp, bak]) rmSync(p, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    const r2 = await fetch(`${api}/repos/${repo}/tarball/${remote}`, { headers: { ...headers, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(180e3) });
    if (!r2.ok) throw fail('download', r2);
    writeFileSync(tgz, Buffer.from(await r2.arrayBuffer()));
    // Windows' own tar.exe when it exists (Git's GNU tar, first on the PATH of a PC with Git, reads "C:" as a remote computer), and relative
    // paths from the data folder, so no drive letter is on the command line at all. GitHub's archive has one folder around everything.
    const sysTar = join(env.SystemRoot || process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe');
    await run(existsSync(sysTar) ? sysTar : 'tar', ['-xzf', basename(tgz), '-C', basename(tmp), '--strip-components=1'], { cwd: dataDir });
    const wanted = listFiles(tmp).filter((rel) => !KEEP.test(rel));
    if (!wanted.includes('server.mjs')) throw new Error('the download does not look like the app (no server.mjs in it)');
    const changed = wanted.filter((rel) => !existsSync(join(root, rel)) || !readFileSync(join(root, rel)).equals(readFileSync(join(tmp, rel))));
    const exampleBefore = existsSync(join(root, '.env.example')) ? readFileSync(join(root, '.env.example'), 'utf8') : '';
    const created = [];
    try {
      for (const rel of changed) {
        const dst = join(root, rel);
        mkdirSync(dirname(dst), { recursive: true });
        if (existsSync(dst)) { mkdirSync(dirname(join(bak, rel)), { recursive: true }); copyFileSync(dst, join(bak, rel)); } else created.push(rel);
        copyFileSync(join(tmp, rel), dst);
      }
      for (const f of changed.filter((x) => /\.(mjs|js)$/.test(x) && !/^(public|test)\//.test(x))) await run(process.execPath, ['--check', f]);
      if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { shell: true });
    } catch (err) {
      for (const rel of changed) {
        try { if (created.includes(rel)) rmSync(join(root, rel), { force: true }); else if (existsSync(join(bak, rel))) copyFileSync(join(bak, rel), join(root, rel)); } catch { /* best effort */ }
      }
      throw new Error(`update to ${remote.slice(0, 7)} was undone: ${err.message}`);
    }
    const exampleAfter = existsSync(join(root, '.env.example')) ? readFileSync(join(root, '.env.example'), 'utf8') : '';
    const envText = existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : '';
    const added = have ? newEnvKeys(exampleBefore, exampleAfter, envText, env) : [];
    st.lastUpdate = { at: new Date().toISOString(), from: have.slice(0, 7) || 'unknown', to: remote.slice(0, 7), sha: remote, files: changed.length, envAdded: [...new Set([...(st.envAdded || []), ...added])] };
    writeFileSync(stateFile, JSON.stringify(st.lastUpdate));
    st.envAdded = st.lastUpdate.envAdded; st.commit = remote.slice(0, 7); st.waiting = false;
    // Only a change to something the running app has loaded needs a restart (a new page for the browser does not).
    const restartNeeded = changed.some((f) => !/^(public|test)\//.test(f) && !/\.(md|txt)$/i.test(f));
    if (!changed.length) { st.state = 'up to date'; return; }
    log(`Self-update: ${st.lastUpdate.from} -> ${st.lastUpdate.to} (${changed.length} file${changed.length === 1 ? '' : 's'})${added.length ? ` — new .env settings missing on this PC: ${added.join(', ')}` : ''}${restartNeeded ? '; restarting' : ''}`);
    if (restartNeeded) restartSoon(); else st.state = 'updated (no restart needed)';
  } finally {
    for (const p of [tmp, bak, tgz]) rmSync(p, { recursive: true, force: true });
  }
}
