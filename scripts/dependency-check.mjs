import { readFile, appendFile } from 'node:fs/promises';

const rows = [];
const read = (file) => readFile(file, 'utf8');
const number = (v) => v.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
function compare(left, right) {
  const a = number(left), b = number(right);
  if (!a || !b) return NaN;
  return (+a[1] - +b[1]) || (+(a[2] ?? 0) - +(b[2] ?? 0)) || (+(a[3] ?? 0) - +(b[3] ?? 0));
}
function stableLatest(versions) {
  return versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => compare(b, a))[0];
}
function classify(current, latest, runtime = false) {
  const a = number(current);
  const b = number(latest);
  if (!a || !b) return 'Review compatibility';
  if (+b[1] > +a[1]) return runtime ? 'Major / runtime migration' : 'Major';
  if (runtime && +b[2] > +a[2]) return 'Minor / runtime migration';
  return +b[2] > +a[2] ? 'Minor' : 'Patch';
}
async function json(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
function add(source, name, current, latest, runtime = false) {
  if (current === latest || compare(latest, current) <= 0) {
    rows.push({ source, name, current, latest, type: 'Current' });
    return;
  }
  const type = classify(current, latest, runtime);
  rows.push({ source, name, current, latest, type });
  console.log(`::warning::${source} ${name} ${current} → ${latest} (${type})`);
}
function unavailable(source, name, current, error) {
  rows.push({ source, name, current, latest: 'Unavailable', type: 'Registry/tool failure' });
  console.log(`::warning::${source} ${name} check unavailable: ${error.message}`);
}
async function check(source, name, current, get, runtime = false) {
  try {
    const latest = await get();
    if (!latest) throw new Error('No stable version returned');
    add(source, name, current, latest, runtime);
  } catch (error) {
    unavailable(source, name, current, error instanceof Error ? error : new Error(String(error)));
  }
}
async function npm(dir, label) {
  const manifest = JSON.parse(await read(`${dir}/package.json`));
  const lock = JSON.parse(await read(`${dir}/package-lock.json`));
  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  await Promise.all(Object.keys(deps).map(async (name) => {
    const current = lock.packages[`node_modules/${name}`]?.version ?? deps[name];
    await check(label, name, current, async () => stableLatest(Object.keys((await json(`https://registry.npmjs.org/${encodeURIComponent(name)}`)).versions)));
  }));
}
async function python() {
  const constraints = await read('analysis/constraints.txt');
  const manifest = await read('analysis/pyproject.toml');
  const packages = new Map();
  for (const match of (constraints + '\n' + manifest).matchAll(/([A-Za-z][A-Za-z0-9_-]*)==([0-9]+(?:\.[0-9]+)+)/g)) packages.set(match[1], match[2]);
  await Promise.all([...packages].map(([name, current]) =>
    check('Python', name, current, async () => Object.entries((await json(`https://pypi.org/pypi/${name}/json`)).releases).filter(([v, files]) => /^\d+(?:\.\d+){1,2}$/.test(v) && files.some((file) => !file.yanked)).map(([v]) => v).sort((a, b) => compare(b, a))[0])));
}
async function docker() {
  const files = ['Dockerfile', 'frontend/Dockerfile', 'compose.yaml'];
  const images = new Map();
  for (const file of files) {
    const content = await read(file);
    for (const m of content.matchAll(/(?:FROM\s+|image:\s*)(node|python|nginx|redis|postgres):([\w.-]+)/g)) images.set(`${file} ${m[1]}`, { file, name: m[1], current: m[2] });
  }
  await Promise.all([...images.values()].map(({ file, name, current }) =>
    check(file, name, current, async () => {
      const suffix = current.match(/(-[a-z][\w.-]*)$/)?.[1] ?? '';
      const data = await json(`https://hub.docker.com/v2/repositories/library/${name}/tags?page_size=100&ordering=last_updated`);
      const tags = data.results.map((entry) => entry.name).filter((tag) => {
        if (!tag.endsWith(suffix)) return false;
        const version = suffix ? tag.slice(0, -suffix.length) : tag;
        return /^\d+(?:\.\d+){0,2}$/.test(version);
      });
      tags.sort((a, b) => {
        const x = number(a), y = number(b);
        return (+y[1] - +x[1]) || (+(y[2] ?? 0) - +(x[2] ?? 0)) || (+(y[3] ?? 0) - +(x[3] ?? 0));
      });
      return tags[0];
    }, name === 'node' || name === 'python')));
}
async function actions() {
  const file = await read('.github/workflows/ci.yml');
  const refs = new Map([...file.matchAll(/uses:\s*([\w.-]+\/[\w.-]+)@(v\d+(?:\.\d+){0,2})/g)].map((m) => [m[1], m[2]]));
  const headers = { 'User-Agent': 'ChessReplay-dependency-check', Accept: 'application/vnd.github+json', ...(process.env.GH_TOKEN && { Authorization: `Bearer ${process.env.GH_TOKEN}` }) };
  await Promise.all([...refs].map(([name, ref]) =>
    check('GitHub Actions', name, ref.slice(1), async () => {
      const releases = await json(`https://api.github.com/repos/${name}/releases?per_page=100`, headers);
      const stable = releases.filter((r) => !r.draft && !r.prerelease && /^v\d+(?:\.\d+){0,2}$/.test(r.tag_name));
      if (!stable.length) throw new Error('No stable releases');
      const currentRelease = stable.find((r) => r.tag_name === ref);
      const latest = stable[0].tag_name.slice(1);
      return currentRelease?.tag_name === stable[0].tag_name ? ref.slice(1) : latest;
    })));
}
try {
  await Promise.all([npm('.', 'Backend npm'), npm('frontend', 'Frontend npm'), python(), docker(), actions()]);
} catch (error) {
  unavailable('Checker', 'manifest', 'unknown', error instanceof Error ? error : new Error(String(error)));
}
const escape = (v) => String(v).replaceAll('|', '\\|').replaceAll('\n', ' ');
const table = (list) => ['| Source | Dependency | Current | Available | Update type |', '| --- | --- | --- | --- | --- |', ...list.map((r) => `| ${[r.source, r.name, r.current, r.latest, r.type].map(escape).join(' | ')} |`)].join('\n');
const groups = [
  ['Current versions', rows.filter((r) => r.type === 'Current')],
  ['Compatible updates', rows.filter((r) => ['Minor', 'Patch'].includes(r.type))],
  ['Major or potentially incompatible upgrades', rows.filter((r) => !['Current', 'Minor', 'Patch', 'Registry/tool failure'].includes(r.type))],
  ['Unavailable checks', rows.filter((r) => r.type === 'Registry/tool failure')],
];
const summary = '# Dependency Check\n\n' + groups.map(([title, list]) => `## ${title}\n\n${list.length ? table(list) : 'None.'}\n`).join('\n');
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
else console.log(summary);
