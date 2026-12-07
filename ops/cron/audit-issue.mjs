// Keeps one GitHub issue listing the cameras that failed the daily audit.
// The body is rewritten each run; a comment (which notifies watchers) is added only when the set of failures changes.
// The issue closes when every camera passes. Authentication uses the site's GitHub App (issues: write).
import { readFile } from 'node:fs/promises';
import { createSign } from 'node:crypto';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const repo = option('--repo') || 'hletrd/slopes';
const report = JSON.parse(await readFile(option('--report'), 'utf8'));
const secretsPath = option('--secrets') || '/var/www/ski/secrets.json';
const secrets = JSON.parse(await readFile(secretsPath, 'utf8'));
const MARKER = '<!-- webcam-audit -->';
const FAILED = new Set(['unavailable', 'not_advancing', 'ended', 'not_live']);
const api = 'https://api.github.com';

const base64url = value => Buffer.from(value).toString('base64url');
async function token() {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: secrets.github_app_id }))}`;
  const key = await readFile(resolve(dirname(secretsPath), secrets.github_app_private_key_path), 'utf8');
  const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
  const response = await fetch(`${api}/app/installations/${secrets.github_app_installation_id}/access_tokens`, {
    method: 'POST', headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'User-Agent': 'slopes-audit' },
  });
  if (!response.ok) throw Error(`GitHub App token: HTTP ${response.status}`);
  return (await response.json()).token;
}

let auth;
async function github(path, method = 'GET', body) {
  const response = await fetch(`${api}${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { Authorization: `Bearer ${auth}`, Accept: 'application/vnd.github+json', 'User-Agent': 'slopes-audit' },
  });
  if (!response.ok) throw Error(`${method} ${path}: HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

// Error text can quote stream URLs, and some carry access tokens.
const clean = text => (text || '').replace(/\?\S*/g, '').replace(/[|\n]/g, ' ').slice(0, 120);
// Failures are keyed by camera name because catalog edits can shift indices.
const failures = report.rows.filter(row => FAILED.has(row.status))
  .map(row => ({ key: `${row.resort}/${row.name}`, line: `| ${row.resortName} | [${row.name}](https://ski.atik.kr/#${row.resort}/${row.index}) | ${row.status} | ${clean(row.error)} |` }));
const keys = failures.map(failure => failure.key).sort();
const recovered = report.rows.filter(row => row.recovered).map(row => `${row.resortName} ${row.name}`);
const allClear = report.counts.offline_known ? `새로 중단된 카메라가 없습니다. (offline으로 표시한 카메라 ${report.counts.offline_known}개 제외)` : '모든 카메라가 정상입니다.';
const counts = Object.entries(report.counts).map(([status, count]) => `${status} ${count}`).join(', ');
const body = [
  MARKER, `<!-- failures: ${JSON.stringify(keys)} -->`,
  `점검 시각: ${report.checkedAt} (카메라 ${report.rows.length}개, ${report.elapsedSeconds}초)`, '',
  `상태별 개수: ${counts}`, '',
  failures.length ? '| 리조트 | 카메라 | 상태 | 오류 |\n|---|---|---|---|\n' + failures.map(failure => failure.line).join('\n') : allClear,
  ...(recovered.length ? ['', `links.json에 offline으로 표시되어 있지만 영상이 재생되는 카메라: ${recovered.join(', ')}`] : []),
  '', 'YouTube가 서버 요청에 봇 확인을 요구해 점검하지 못한 카메라는 unverified로 집계하고 실패에 포함하지 않습니다.',
].join('\n');

if (args.includes('--dry-run')) {
  console.log(`${keys.length} failures\n${body}`);
  process.exit(0);
}
auth = await token();
let open = null;
for (let page = 1; page <= 10 && !open; page++) {
  const issues = await github(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
  open = issues.find(issue => !issue.pull_request && issue.body?.includes(MARKER)) || null;
  if (issues.length < 100) break;
}
const previous = JSON.parse(/<!-- failures: (\[.*?\]) -->/.exec(open?.body || '')?.[1] || '[]');
const added = keys.filter(key => !previous.includes(key));
const removed = previous.filter(key => !keys.includes(key));
const title = `웹캠 점검: 중단된 카메라 ${keys.length}개`;

if (!open) {
  if (keys.length) await github(`/repos/${repo}/issues`, 'POST', { title, body });
} else {
  await github(`/repos/${repo}/issues/${open.number}`, 'PATCH', { title, body });
  if (!keys.length) {
    await github(`/repos/${repo}/issues/${open.number}/comments`, 'POST', { body: `${allClear} 이슈를 닫습니다.` });
    await github(`/repos/${repo}/issues/${open.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
  } else if (added.length || removed.length) {
    const lines = [added.length && `새로 중단됨: ${added.join(', ')}`, removed.length && `복구: ${removed.join(', ')}`].filter(Boolean);
    await github(`/repos/${repo}/issues/${open.number}/comments`, 'POST', { body: lines.join('\n') });
  }
}
console.log(JSON.stringify({ failures: keys.length, added, removed, issue: open?.number || null }));
