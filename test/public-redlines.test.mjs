import test from 'node:test';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import tarStream from 'tar-stream';
import yazl from 'yazl';
import {
  DEFAULT_BLOCKED_TOKEN_HASHES,
  createRedlineScanner,
  listRepoScanTargets,
} from './lib/redline-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const MARKETPLACE_PATH = path.join(REPO_ROOT, 'plugins', 'marketplace.json');

function buildTarBuffer(entries) {
  return new Promise((resolve, reject) => {
    const pack = tarStream.pack();
    const chunks = [];
    pack.on('data', (chunk) => chunks.push(chunk));
    pack.on('error', reject);
    pack.on('end', () => resolve(Buffer.concat(chunks)));
    (async () => {
      for (const { name, content = '', header = {} } of entries) {
        const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        await new Promise((res, rej) => {
          pack.entry({ name, size: data.length, ...header }, data, (err) => (err ? rej(err) : res()));
        });
      }
      pack.finalize();
    })().catch(reject);
  });
}

function addGzipHeaderFields(gzBuf, { fname, fcomment }) {
  const extras = [];
  let flags = gzBuf[3];
  if (fname) {
    flags |= 0x08;
    extras.push(Buffer.from(`${fname}\0`, 'latin1'));
  }
  if (fcomment) {
    flags |= 0x10;
    extras.push(Buffer.from(`${fcomment}\0`, 'latin1'));
  }
  const out = Buffer.concat([gzBuf.subarray(0, 10), ...extras, gzBuf.subarray(10)]);
  out[3] = flags;
  return out;
}

function buildZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const { name, content } of entries) {
      const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      zip.addBuffer(data, name);
    }
    const chunks = [];
    zip.outputStream.on('data', (chunk) => chunks.push(chunk));
    zip.outputStream.on('error', reject);
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.end();
  });
}

test('public marketplace catalog excludes blocked identifiers and local host traces', async () => {
  const scanner = createRedlineScanner({ blockedHashes: DEFAULT_BLOCKED_TOKEN_HASHES });
  const raw = await readFile(MARKETPLACE_PATH, 'utf8');
  const catalog = JSON.parse(raw);
  assert.ok(Array.isArray(catalog.plugins) && catalog.plugins.length > 0, 'marketplace.json must list plugins');

  for (const entry of catalog.plugins) {
    const idHit = scanner.findBlockedHashHit(String(entry.id ?? ''));
    assert.equal(idHit, null, `marketplace entry id matched blocked digest ${idHit?.digestPrefix}`);
    const srcHit = scanner.findBlockedHashHit(String(entry.source ?? ''));
    assert.equal(srcHit, null, `marketplace entry source matched blocked digest ${srcHit?.digestPrefix}`);
  }

  const rawHit = scanner.findBlockedHashHit(raw);
  assert.equal(rawHit, null, `plugins/marketplace.json matched blocked digest ${rawHit?.digestPrefix}`);
  assert.deepEqual(scanner.findStructuralViolations(raw, { checkIps: true }), []);
});

test('all tracked repository files (including binaries, archives, and release outputs) pass zero-plaintext redline and structural scans', async () => {
  const scanner = createRedlineScanner({ blockedHashes: DEFAULT_BLOCKED_TOKEN_HASHES });
  const targets = await listRepoScanTargets(REPO_ROOT);
  assert.ok(targets.length > 100, `expected full tracked repository inventory, got ${targets.length} files`);
  assert.ok(targets.includes('README.md'), 'root README.md must be in scan targets');
  assert.ok(targets.includes('plugins/marketplace.json'), 'plugins/marketplace.json must be in scan targets');

  const violations = await scanner.scanRepoFiles(REPO_ROOT, targets);
  assert.deepEqual(violations, [], `Public redline violations found:\n${violations.join('\n')}`);
});

test('unit: detects odd-offset UTF-16LE build paths and IPs inside binary buffers', async () => {
  const scanner = createRedlineScanner({ blockedHashes: new Set() });
  const syntheticWinPath = ['C:', 'Users', 'syntheticacct', '.cargo', 'registry', 'src', 'lib.rs'].join('\\');
  const oddAlignedPathBuf = Buffer.concat([
    Buffer.from([0x4d, 0x5a, 0x90]),
    Buffer.from(syntheticWinPath, 'utf16le'),
    Buffer.from([0x00, 0x00]),
  ]);

  const pathHits = await scanner.scanBuffer('fixture/sample.exe', oddAlignedPathBuf, { checkIps: true });
  assert.ok(
    pathHits.some((msg) => msg.includes('@utf16le@1') && msg.includes('non-placeholder Windows user path')),
    `expected odd-offset UTF-16LE Windows path violation, got: ${JSON.stringify(pathHits)}`,
  );

  const syntheticCgnat = ['100', '99', '42', '7'].join('.');
  const syntheticLan = ['192', '168', '0', '1'].join('.');
  const ipBinaryBuf = Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]),
    Buffer.from(`https://${syntheticCgnat}:8443/`, 'utf16le'),
    Buffer.from(`\0http://${syntheticLan}:8080/\0`, 'latin1'),
  ]);

  const ipHits = await scanner.scanBuffer('fixture/sample.bin', ipBinaryBuf, { checkIps: true });
  assert.ok(
    ipHits.some((msg) => msg.includes('@utf16le@1') && msg.includes('CGNAT/Tailscale IP')),
    `expected odd-offset UTF-16LE CGNAT IP violation, got: ${JSON.stringify(ipHits)}`,
  );
  assert.ok(
    ipHits.some((msg) => msg.includes('@latin1') && msg.includes('non-placeholder private LAN IP')),
    `expected ASCII private LAN IP violation (including 192.168.0.1) in binary, got: ${JSON.stringify(ipHits)}`,
  );
});

test('unit: detects subdomains and multi-label domain suffixes via injected SHA-256 digests', () => {
  const blockedDomain = 'synthetic-secret-host.internal';
  const blockedMultiLabel = 'corp.synthetic-zone.co.uk';
  const scanner = createRedlineScanner({
    blockedHashes: new Set([
      hash('sha256', blockedDomain),
      hash('sha256', blockedMultiLabel),
    ]),
  });

  for (const sample of [
    `https://api.${blockedDomain}/v1/health`,
    `endpoint = v2.edge.${blockedDomain}.`,
    `UPPERCASE: API.${blockedDomain.toUpperCase()}`,
    `https://gateway.${blockedMultiLabel}:443/rpc`,
    `archive_${blockedDomain}_backup.json`,
  ]) {
    const hit = scanner.findBlockedHashHit(sample);
    assert.notEqual(hit, null, `expected blocked domain suffix hit for: ${sample}`);
  }

  assert.equal(scanner.findBlockedHashHit('https://api.example.com/v1/health'), null);
});

test('unit: unpacks .tgz and .zip archives in memory and scans inner payloads and filenames', async () => {
  const blockedToken = 'synthetic-secret-host.internal';
  const scanner = createRedlineScanner({
    blockedHashes: new Set([hash('sha256', blockedToken)]),
  });

  const tgzPayload = gzipSync(await buildTarBuffer([
    { name: 'package/index.mjs', content: `export const url = "https://api.${blockedToken}/ping";\n` },
  ]));
  const tgzHits = await scanner.scanBuffer('vendor/sample.tgz', tgzPayload, { checkIps: true });
  assert.ok(
    tgzHits.some((msg) => msg.includes('vendor/sample.tgz!/package/index.mjs') && msg.includes('blocked digest')),
    `expected .tgz inner payload violation, got: ${JSON.stringify(tgzHits)}`,
  );

  const tgzFilename = gzipSync(await buildTarBuffer([
    { name: `package/config-${blockedToken}.txt`, content: 'clean body\n' },
  ]));
  const tgzNameHits = await scanner.scanBuffer('vendor/names.tar.gz', tgzFilename, { checkIps: true });
  assert.ok(
    tgzNameHits.some((msg) => msg.includes('member path matched blocked digest')),
    `expected .tar.gz member filename violation, got: ${JSON.stringify(tgzNameHits)}`,
  );

  const zipPayload = await buildZipBuffer([
    { name: 'plugin/config.json', content: JSON.stringify({ host: `svc.${blockedToken}` }) },
  ]);
  const zipHits = await scanner.scanBuffer('dist/sample.zip', zipPayload, { checkIps: true });
  assert.ok(
    zipHits.some((msg) => msg.includes('dist/sample.zip!/plugin/config.json') && msg.includes('blocked digest')),
    `expected .zip inner payload violation, got: ${JSON.stringify(zipHits)}`,
  );

  const zipName = await buildZipBuffer([
    { name: `nested/${blockedToken}/readme.txt`, content: 'ok\n' },
  ]);
  const zipNameHits = await scanner.scanBuffer('dist/names.zip', zipName, { checkIps: true });
  assert.ok(
    zipNameHits.some((msg) => msg.includes('member path matched blocked digest')),
    `expected .zip member filename violation, got: ${JSON.stringify(zipNameHits)}`,
  );
});

test('unit: fails closed on decompression bombs and multi-member gzip entry budgets', async () => {
  const scanner = createRedlineScanner({
    blockedHashes: new Set(),
    limits: { maxEntryBytes: 4096, maxTotalBytes: 8192, maxArchiveEntries: 3 },
  });

  const bombPayload = Buffer.alloc(64 * 1024, 0x41);
  const tgzBomb = gzipSync(await buildTarBuffer([{ name: 'bomb.txt', content: bombPayload }]));
  const tgzHits = await scanner.scanBuffer('fixture/bomb.tgz', tgzBomb, { checkIps: true });
  assert.ok(
    tgzHits.some((msg) => msg.includes('archive unpack failed')),
    `expected .tgz bomb rejection, got: ${JSON.stringify(tgzHits)}`,
  );

  const zipBomb = await buildZipBuffer([{ name: 'bomb.txt', content: bombPayload }]);
  const zipHits = await scanner.scanBuffer('fixture/bomb.zip', zipBomb, { checkIps: true });
  assert.ok(
    zipHits.some((msg) => msg.includes('archive unpack failed')),
    `expected .zip bomb rejection, got: ${JSON.stringify(zipHits)}`,
  );

  const m = gzipSync(Buffer.from('ok'));
  const fourMembers = Buffer.concat([m, m, m, m]);
  const memberLimitHits = await scanner.scanBuffer('fixture/many.gz', fourMembers, { checkIps: true });
  assert.ok(
    memberLimitHits.some((msg) => msg.includes('Archive entry count exceeds shared limit')),
    `expected multi-member gzip entry limit rejection, got: ${JSON.stringify(memberLimitHits)}`,
  );
});

test('unit: handles PAX headers, concatenated multi-member gzip Latin-1 metadata, and disguised media extensions', async () => {
  const blockedToken = 'synthetic-secret-host.internal';
  const scanner = createRedlineScanner({
    blockedHashes: new Set([hash('sha256', blockedToken)]),
  });

  const secretBody = `endpoint=https://api.${blockedToken}/v1\n`;
  const longPaxPath = `${'nested/'.repeat(20)}payload.txt`;
  const paxTar = await buildTarBuffer([
    { name: longPaxPath, content: secretBody, header: { type: 'contiguous-file', pax: { comment: 'pax-test' } } },
  ]);
  const paxHits = await scanner.scanBuffer('fixture/pax.tar', paxTar, { checkIps: true });
  assert.ok(
    paxHits.some((msg) => msg.includes(`fixture/pax.tar!/${longPaxPath}`) && msg.includes('blocked digest')),
    `expected PAX + contiguous-file TAR violation, got: ${JSON.stringify(paxHits)}`,
  );

  const truncatedTar = paxTar.subarray(0, 600);
  const truncHits = await scanner.scanBuffer('fixture/truncated.tar', truncatedTar, { checkIps: true });
  assert.ok(
    truncHits.some((msg) => msg.includes('archive unpack failed')),
    `expected truncated TAR fail-closed violation, got: ${JSON.stringify(truncHits)}`,
  );

  // Concatenated 2-member gzip where member #1 is clean and member #2 carries Latin-1 FNAME + FCOMMENT leaks.
  const member1 = addGzipHeaderFields(gzipSync(Buffer.from('clean-1\n', 'utf8')), { fname: 'clean.log' });
  const member2 = addGzipHeaderFields(gzipSync(Buffer.from('clean-2\n', 'utf8')), {
    fname: `\xe9-${blockedToken}.log`,
    fcomment: `host=${blockedToken}`,
  });
  const concatGz = Buffer.concat([member1, member2]);
  const gzHits = await scanner.scanBuffer('fixture/concat.gz', concatGz, { checkIps: true });
  assert.ok(
    gzHits.some((msg) => msg.includes('gzip FNAME matched blocked digest')),
    `expected 2nd gzip member FNAME violation, got: ${JSON.stringify(gzHits)}`,
  );
  assert.ok(
    gzHits.some((msg) => msg.includes('gzip FCOMMENT matched blocked digest')),
    `expected 2nd gzip member FCOMMENT violation, got: ${JSON.stringify(gzHits)}`,
  );

  const disguisedZip = await buildZipBuffer([
    { name: 'hidden.txt', content: `https://sub.${blockedToken}/` },
  ]);
  const polyglotHits = await scanner.scanBuffer('assets/icon.png', disguisedZip, { checkIps: true });
  assert.ok(
    polyglotHits.some((msg) => msg.includes('assets/icon.png!/hidden.txt') && msg.includes('blocked digest')),
    `expected disguised .png ZIP violation, got: ${JSON.stringify(polyglotHits)}`,
  );
});

test('unit: detects NFD combining-mark and quoted space-containing paths plus 192.168.0.1/1.1 IPs', () => {
  const scanner = createRedlineScanner({ blockedHashes: new Set() });

  const nfdUser = 'mu\u0308ller'; // NFD decomposed combining diaeresis (\p{M})
  const badPaths = [
    ['C:', 'Users', 'syntheticacct', '.cargo', 'config.toml'].join('\\\\'),
    ['C:', 'Users', 'Synthetic Dev', 'AppData', 'Local'].join('\\'),
    `"${['C:', 'Users', 'Synthetic Dev'].join('\\')}"`,
    `"${['C:', 'Users', '开发者'].join('\\')}"`,
    ['', 'Users', nfdUser, 'workspace', 'main.ts'].join('/'),
    `HOME=${['', 'home', nfdUser].join('/')}`,
  ];
  for (const sample of badPaths) {
    const hits = scanner.findStructuralViolations(sample, { checkIps: false });
    assert.ok(hits.length > 0, `expected path violation for: ${sample}`);
  }

  const allowedSamples = [
    ['C:', 'Users', '<name>', '.config'].join('\\'),
    ['C:', 'Users', 'alice', 'projects'].join('\\'),
    ['C:', 'Users', 'runner', 'work'].join('\\'),
    ['', 'home', 'ubuntu', 'app'].join('/'),
    ['', 'Users', 'user', 'docs'].join('/'),
  ];
  for (const sample of allowedSamples) {
    const hits = scanner.findStructuralViolations(sample, { checkIps: false });
    assert.deepEqual(hits, [], `expected placeholder path to pass: ${sample}`);
  }

  for (const ip of [
    ['100', '99', '42', '7'].join('.'),
    ['100', '64', '0', '1'].join('.'),
    ['192', '168', '0', '1'].join('.'),
    ['192', '168', '1', '1'].join('.'),
    ['192', '168', '1', '42'].join('.'),
  ]) {
    const hits = scanner.findStructuralViolations(`Endpoint ${ip}.`, { checkIps: true });
    assert.ok(hits.length > 0, `expected IP violation for: ${ip}`);
  }

  assert.deepEqual(
    scanner.findStructuralViolations(`OID 1.2.${['100', '99', '42', '7'].join('.')} and subnet 192.168.0.0/16`, { checkIps: true }),
    [],
  );
});

test('unit: listRepoScanTargets includes optional release output archives when present', async () => {
  await mkdir(path.join(REPO_ROOT, '.tmp'), { recursive: true });
  const tempReleaseDir = await mkdtemp(path.join(REPO_ROOT, '.tmp', 'redline-release-'));
  try {
    const blockedToken = 'synthetic-release-leak.internal';
    const zipBuf = await buildZipBuffer([
      { name: 'plugin/entry.mjs', content: `export const host = "edge.${blockedToken}";\n` },
    ]);
    const relDir = path.relative(REPO_ROOT, tempReleaseDir).split(path.sep).join('/');
    const zipRel = `${relDir}/plugin-0.1.0.zip`;
    await writeFile(path.join(REPO_ROOT, zipRel), zipBuf);

    const targets = await listRepoScanTargets(REPO_ROOT, { releaseDirs: [relDir] });
    assert.ok(targets.includes(zipRel), `expected release output ${zipRel} in scan targets`);

    const scanner = createRedlineScanner({ blockedHashes: new Set([hash('sha256', blockedToken)]) });
    const violations = await scanner.scanRepoFiles(REPO_ROOT, [zipRel]);
    assert.ok(
      violations.some((msg) => msg.includes(`${zipRel}!/plugin/entry.mjs`) && msg.includes('blocked digest')),
      `expected release ZIP inner violation, got: ${JSON.stringify(violations)}`,
    );
  } finally {
    await rm(tempReleaseDir, { recursive: true, force: true });
  }
});

test('unit: release ZIP members inherit exact verified IP allowlist only for matching plugin and path', async () => {
  const verifiedIp = ['192', '168', '1', '8'].join('.');
  const unverifiedIp = ['192', '168', '1', '99'].join('.');
  const scanner = createRedlineScanner({
    blockedHashes: new Set(),
    verifiedIpExamples: new Map([['plugins/official/demo-plugin/README.md', new Set([verifiedIp])]]),
  });

  const matchingZip = await buildZipBuffer([
    { name: 'demo-plugin/README.md', content: `Example device ${verifiedIp}:5555\n` },
  ]);
  assert.deepEqual(
    await scanner.scanBuffer('dist/assets/demo-plugin-0.1.0.zip', matchingZip, { checkIps: true }),
    [],
  );

  const unverifiedIpZip = await buildZipBuffer([
    { name: 'demo-plugin/README.md', content: `Leaked host ${unverifiedIp}:5555\n` },
  ]);
  const unverifiedHits = await scanner.scanBuffer('dist/assets/demo-plugin-0.1.0.zip', unverifiedIpZip, { checkIps: true });
  assert.ok(
    unverifiedHits.some((msg) => msg.includes('dist/assets/demo-plugin-0.1.0.zip!/demo-plugin/README.md:1') && msg.includes('private LAN IP')),
    `expected unverified IP in matching file to fail, got: ${JSON.stringify(unverifiedHits)}`,
  );

  const mismatchedPluginZip = await buildZipBuffer([
    { name: 'demo-plugin/README.md', content: `Spoofed archive ${verifiedIp}:5555\n` },
  ]);
  const mismatchHits = await scanner.scanBuffer('dist/assets/other-plugin-0.1.0.zip', mismatchedPluginZip, { checkIps: true });
  assert.ok(
    mismatchHits.some((msg) => msg.includes('dist/assets/other-plugin-0.1.0.zip!/demo-plugin/README.md:1') && msg.includes('private LAN IP')),
    `expected mismatched archive name to reject verified IP, got: ${JSON.stringify(mismatchHits)}`,
  );

  const wrongFileZip = await buildZipBuffer([
    { name: 'demo-plugin/entry.mjs', content: `const host = "${verifiedIp}";\n` },
  ]);
  const wrongFileHits = await scanner.scanBuffer('dist/assets/demo-plugin-0.1.0.zip', wrongFileZip, { checkIps: true });
  assert.ok(
    wrongFileHits.some((msg) => msg.includes('dist/assets/demo-plugin-0.1.0.zip!/demo-plugin/entry.mjs:1') && msg.includes('private LAN IP')),
    `expected non-allowlisted file inside matching archive to fail, got: ${JSON.stringify(wrongFileHits)}`,
  );
});
