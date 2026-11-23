// Tests the certificate script that release.yml's TestFlight job writes out and runs, against a
// mock App Store Connect API. Run: node --test tests/*.test.mjs
// Needs node 22+ and openssl (to make test certificates with chosen serial numbers).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'signing-certs-'));

// The heredoc between `<<'SCRIPT'` and `SCRIPT` in release.yml, with YAML's indentation removed,
// is exactly what bash writes to signing-certs.mjs on the runner.
function extractScript() {
  const lines = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.includes(`"$RUNNER_TEMP/signing-certs.mjs" <<'SCRIPT'`));
  assert.ok(start > 0, 'release.yml has the signing-certs heredoc');
  const indent = lines[start].match(/^ */)[0].length;
  const end = lines.findIndex((l, i) => i > start && l.trim() === 'SCRIPT');
  assert.equal(lines[end].match(/^ */)[0].length, indent, 'the terminator sits at the run block indentation');
  return lines.slice(start + 1, end).map((l) => l.slice(indent)).join('\n') + '\n';
}

const scriptPath = path.join(tmp, 'signing-certs.mjs');
const keyPath = path.join(tmp, 'AuthKey_TESTKEY.p8');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

// A self-signed certificate with a chosen serial, standing in for one in the runner's keychain.
function certWithSerial(hexSerial) {
  const out = path.join(tmp, `cert-${hexSerial}.pem`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', path.join(tmp, 'k.pem'), '-out', out, '-days', '1', '-subj', '/CN=Apple Development: Created via API',
    '-set_serial', `0x${hexSerial}`], { stdio: 'ignore' });
  return fs.readFileSync(out, 'utf8');
}

// Mock API: GET /v1/certificates (two pages), DELETE /v1/certificates/:id.
let certs = [];
let deleted = [];
let failDelete = new Set();
let tokens = [];
const server = http.createServer((req, res) => {
  tokens.push((req.headers.authorization || '').replace(/^Bearer /, ''));
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/v1/certificates') {
    const pageNo = Number(url.searchParams.get('page') || 0);
    const data = certs.slice(pageNo * 2, pageNo * 2 + 2);
    const more = (pageNo + 1) * 2 < certs.length;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({
      data,
      links: more ? { next: `http://127.0.0.1:${server.address().port}/v1/certificates?page=${pageNo + 1}` } : {},
    }));
  }
  const m = url.pathname.match(/^\/v1\/certificates\/(.+)$/);
  if (req.method === 'DELETE' && m) {
    if (failDelete.has(m[1])) { res.statusCode = 500; return res.end('{}'); }
    deleted.push(m[1]);
    certs = certs.filter((c) => c.id !== m[1]);
    res.statusCode = 204;
    return res.end();
  }
  res.statusCode = 404;
  res.end();
});

const cert = (id, type, serialNumber) => ({
  type: 'certificates', id,
  attributes: { certificateType: type, serialNumber, name: 'Created via API', displayName: 'Created via API', expirationDate: '2027-11-23T00:00:00.000+0000' },
});

// Async: the mock server lives in this process, so a blocking spawnSync would deadlock.
function exec(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { env: { PATH: process.env.PATH, ...env } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

function run(mode, localPem = '') {
  const localFile = path.join(tmp, 'local.pem');
  fs.writeFileSync(localFile, localPem);
  return exec([mode], {
    ASC_API: `http://127.0.0.1:${server.address().port}`,
    KEY_ID: 'TESTKEY', ISSUER_ID: 'issuer-1', KEY_PATH: keyPath,
    STATE_FILE: path.join(tmp, 'before.json'), LOCAL_CERTS_PEM: localFile,
  });
}

before(async () => {
  fs.writeFileSync(scriptPath, extractScript());
  fs.writeFileSync(keyPath, keyPem);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
});
after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function reset(list) { certs = list; deleted = []; failDelete = new Set(); tokens = []; }

test('snapshot records every certificate id across pages', async () => {
  reset([cert('A', 'DEVELOPMENT', '01'), cert('B', 'DISTRIBUTION', '02'), cert('C', 'DEVELOPER_ID_APPLICATION', '03')]);
  const r = await run('snapshot');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'before.json'), 'utf8')), ['A', 'B', 'C']);
  assert.match(r.out, /3 certificates, 1 of them development/);
});

test("cleanup revokes only the new development certificate whose serial is in this runner's keychain", async () => {
  const mine = certWithSerial('0ABC123');
  reset([cert('OLD', 'DEVELOPMENT', 'ABC123'), cert('DIST', 'DISTRIBUTION', 'D1')]);
  assert.equal((await run('snapshot')).code, 0);
  // During the "archive": this run's certificate, another app's run's certificate, and a new
  // distribution certificate whose serial happens to match ours.
  certs.push(
    cert('MINE', 'DEVELOPMENT', 'abc123'), // lower case, no leading zero: still ours
    cert('OTHER_RUN', 'DEVELOPMENT', 'FFFF01'),
    cert('NEW_DIST', 'DISTRIBUTION', 'ABC123'),
  );
  const r = await run('cleanup', mine);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(deleted, ['MINE']);
  assert.match(r.out, /Revoked this run's certificate MINE/);
  assert.match(r.out, /Left alone, not this run's: OTHER_RUN/);
  assert.match(r.out, /Left alone, not this run's: NEW_DIST/);
});

test('cleanup never revokes a certificate that existed before the archive, even one in the keychain', async () => {
  const mine = certWithSerial('123456');
  reset([cert('OLD', 'DEVELOPMENT', '123456')]);
  assert.equal((await run('snapshot')).code, 0);
  const r = await run('cleanup', mine);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(deleted, []);
  assert.match(r.out, /nothing to revoke/);
});

test("warns, and revokes nothing, when new development certificates appear but the keychain holds none", async () => {
  reset([]);
  assert.equal((await run('snapshot')).code, 0);
  certs.push(cert('SOMEONES', 'DEVELOPMENT', 'C0FFEE'));
  const r = await run('cleanup', '');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(deleted, []);
  assert.match(r.out, /::warning::1 development certificate\(s\) appeared during the run, but this runner's keychain holds none/);
});

test('also revokes the older IOS_DEVELOPMENT type, never Developer ID or push', async () => {
  const pem = certWithSerial('AA01') + certWithSerial('AA02') + certWithSerial('AA03');
  reset([]);
  assert.equal((await run('snapshot')).code, 0);
  certs.push(cert('IOSDEV', 'IOS_DEVELOPMENT', 'AA01'), cert('DEVID', 'DEVELOPER_ID_APPLICATION', 'AA02'), cert('PUSH', 'APPLE_PUSH_SERVICES', 'AA03'));
  const r = await run('cleanup', pem);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(deleted, ['IOSDEV']);
});

test('a revoke Apple refuses fails the step with a warning naming the certificate', async () => {
  const mine = certWithSerial('BEEF');
  reset([]);
  assert.equal((await run('snapshot')).code, 0);
  certs.push(cert('MINE', 'DEVELOPMENT', 'BEEF'));
  failDelete.add('MINE');
  const r = await run('cleanup', mine);
  assert.equal(r.code, 1);
  assert.match(r.out, /::warning::Could not revoke this run's certificate MINE .*HTTP 500/);
});

test('an unreachable API fails the snapshot, so the archive never starts', async () => {
  const r = await exec(['snapshot'], { ASC_API: 'http://127.0.0.1:1', KEY_ID: 'TESTKEY', ISSUER_ID: 'i', KEY_PATH: keyPath, STATE_FILE: path.join(tmp, 'x.json') });
  assert.equal(r.code, 1);
  assert.match(r.out, /::error::snapshot:/);
});

test('signs a valid ES256 token for App Store Connect and never prints it or the key', async () => {
  reset([cert('A', 'DEVELOPMENT', '01')]);
  const r = await run('snapshot');
  const [h, p, s] = tokens[0].split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const payload = JSON.parse(Buffer.from(p, 'base64url'));
  assert.deepEqual(header, { alg: 'ES256', kid: 'TESTKEY', typ: 'JWT' });
  assert.equal(payload.iss, 'issuer-1');
  assert.equal(payload.aud, 'appstoreconnect-v1');
  assert.ok(payload.exp - payload.iat <= 1200, 'Apple refuses tokens valid for more than 20 minutes');
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
  assert.ok(!r.out.includes(tokens[0]));
  assert.ok(!r.out.includes(keyPem.split('\n')[1]));
});
