#!/usr/bin/env node
// Provenance-verified Homebrew formula synchronizer for `notibuddy`.
// Verifies npm registry metadata, SHA-512 tarball integrity, and GitHub Actions OIDC SLSA v1 provenance
// from `yourbit-network/notibuddy` before updating `Formula/notibuddy.rb`.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EXPECTED_REPO_GIT_URL = 'git+https://github.com/yourbit-network/notibuddy.git';
const EXPECTED_SOURCE_REPO = 'https://github.com/yourbit-network/notibuddy';
const EXPECTED_WORKFLOW_PATH = '.github/workflows/publish.yml';
const SLSA_PREDICATE_TYPE = 'https://slsa.dev/provenance/v1';

function parseSemver(version) {
  const match = STABLE_SEMVER_RE.exec(version);
  if (!match) throw new Error(`Invalid stable semver: "${version}"`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function writeGithubOutputs(outputs) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

async function fetchBytes(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function verifySlsaProvenance(attestationsDoc, version, expectedSha512Hex) {
  const list = attestationsDoc?.attestations;
  assert.ok(Array.isArray(list) && list.length > 0, 'Missing npm attestations array');
  const slsa = list.find((entry) => entry?.predicateType === SLSA_PREDICATE_TYPE);
  assert.ok(slsa, `Missing ${SLSA_PREDICATE_TYPE} attestation for notibuddy@${version}`);

  const payloadB64 = slsa?.bundle?.dsseEnvelope?.payload;
  assert.equal(typeof payloadB64, 'string', 'Missing DSSE envelope payload in SLSA attestation');
  const statement = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));

  const expectedSubjectName = `pkg:npm/notibuddy@${version}`;
  const subject = statement?.subject?.find((s) => s?.name === expectedSubjectName);
  assert.ok(subject, `SLSA attestation subject missing ${expectedSubjectName}`);
  assert.equal(
    subject?.digest?.sha512,
    expectedSha512Hex,
    'SLSA attestation SHA-512 digest does not match downloaded tarball'
  );

  const workflow = statement?.predicate?.buildDefinition?.externalParameters?.workflow;
  assert.equal(workflow?.repository, EXPECTED_SOURCE_REPO, 'Unexpected SLSA source repository');
  assert.equal(workflow?.path, EXPECTED_WORKFLOW_PATH, 'Unexpected SLSA publish workflow path');
  assert.equal(workflow?.ref, `refs/tags/v${version}`, 'Unexpected SLSA tag ref');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const write = args.has('--write');
  const forceVerify = args.has('--verify-current');
  const explicitTarget = (process.env.TARGET_VERSION ?? '').trim();

  const tapRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
  const formulaPath = path.join(tapRoot, 'Formula/notibuddy.rb');
  const formulaBefore = readFileSync(formulaPath, 'utf8');

  const urlMatch = /^\s*url\s+"https:\/\/registry\.npmjs\.org\/notibuddy\/-\/notibuddy-(\d+\.\d+\.\d+)\.tgz"$/m.exec(
    formulaBefore
  );
  const shaMatch = /^\s*sha256\s+"([a-f0-9]{64})"$/m.exec(formulaBefore);
  assert.ok(urlMatch, 'Could not parse current npm tarball url in Formula/notibuddy.rb');
  assert.ok(shaMatch, 'Could not parse current sha256 in Formula/notibuddy.rb');

  const currentVersion = urlMatch[1];
  const currentSha256 = shaMatch[1];
  parseSemver(currentVersion);

  let targetVersion = explicitTarget;
  let latestMeta;
  if (!targetVersion) {
    latestMeta = await fetchJson('https://registry.npmjs.org/notibuddy/latest');
    targetVersion = String(latestMeta?.version ?? '');
  }
  parseSemver(targetVersion);

  const cmp = compareSemver(targetVersion, currentVersion);
  if (cmp < 0) {
    throw new Error(`Refusing to downgrade formula from ${currentVersion} to ${targetVersion}`);
  }
  if (cmp === 0 && !forceVerify) {
    console.log(`Formula/notibuddy.rb is already up to date at ${currentVersion}.`);
    writeGithubOutputs({ changed: 'false', version: currentVersion });
    return;
  }

  const exactMeta = await fetchJson(`https://registry.npmjs.org/notibuddy/${targetVersion}`);
  assert.equal(exactMeta?.name, 'notibuddy');
  assert.equal(exactMeta?.version, targetVersion);
  assert.equal(exactMeta?.repository?.url, EXPECTED_REPO_GIT_URL);
  if (latestMeta) {
    assert.equal(
      exactMeta?.dist?.integrity,
      latestMeta?.dist?.integrity,
      'Exact and latest npm metadata integrity mismatch'
    );
  }

  const expectedTarballUrl = `https://registry.npmjs.org/notibuddy/-/notibuddy-${targetVersion}.tgz`;
  assert.equal(exactMeta?.dist?.tarball, expectedTarballUrl, 'Unexpected npm tarball URL');
  assert.ok(
    typeof exactMeta?.dist?.integrity === 'string' && exactMeta.dist.integrity.startsWith('sha512-'),
    'Missing sha512 dist.integrity'
  );

  const tarballBytes = await fetchBytes(expectedTarballUrl);
  const sha512Base64 = createHash('sha512').update(tarballBytes).digest('base64');
  const sha512Hex = createHash('sha512').update(tarballBytes).digest('hex');
  const sha1Hex = createHash('sha1').update(tarballBytes).digest('hex');
  const sha256Hex = createHash('sha256').update(tarballBytes).digest('hex');

  assert.equal(`sha512-${sha512Base64}`, exactMeta.dist.integrity, 'Tarball SHA-512 integrity mismatch');
  if (exactMeta?.dist?.shasum) {
    assert.equal(sha1Hex, exactMeta.dist.shasum, 'Tarball SHA-1 shasum mismatch');
  }

  const attestationUrl =
    exactMeta?.dist?.attestations?.url ??
    `https://registry.npmjs.org/-/npm/v1/attestations/notibuddy@${targetVersion}`;
  const attestationsDoc = await fetchJson(attestationUrl);
  verifySlsaProvenance(attestationsDoc, targetVersion, sha512Hex);

  if (cmp === 0 && sha256Hex === currentSha256) {
    console.log(`Verified current formula notibuddy@${currentVersion} (sha256=${sha256Hex}, SLSA provenance OK).`);
    writeGithubOutputs({ changed: 'false', version: currentVersion });
    return;
  }

  const formulaAfter = formulaBefore
    .replace(
      /^(\s*url\s+")https:\/\/registry\.npmjs\.org\/notibuddy\/-\/notibuddy-\d+\.\d+\.\d+\.tgz(")$/m,
      `$1${expectedTarballUrl}$2`
    )
    .replace(/^(\s*sha256\s+")[a-f0-9]{64}(")$/m, `$1${sha256Hex}$2`);

  assert.notEqual(formulaAfter, formulaBefore, 'Formula contents did not change as expected');

  if (write) {
    writeFileSync(formulaPath, formulaAfter, 'utf8');
    console.log(`Updated Formula/notibuddy.rb: ${currentVersion} -> ${targetVersion} (sha256=${sha256Hex})`);
  } else {
    console.log(`[dry-run] Would update Formula/notibuddy.rb: ${currentVersion} -> ${targetVersion} (sha256=${sha256Hex})`);
  }
  writeGithubOutputs({ changed: 'true', version: targetVersion });
}

await main();
