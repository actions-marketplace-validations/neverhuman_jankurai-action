// The release-key pin must be verifiable, not a bare literal: every SHA-256 in
// the installer's release_keys table is recomputed here from the key file
// committed under release-keys/, and the table's tag ranges are checked to cover
// exactly the releases the key has signed. Changing a pinned literal without
// changing the key file, or the other way round, fails this lane.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const installer = fs.readFileSync(path.join(root, 'jankurai-installer.sh'), 'utf8');
const keyDir = path.join(root, 'release-keys');
const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:[.-][A-Za-z0-9.-]+)?$/;

function versionNumber(tag) {
  const match = TAG.exec(tag);
  assert.ok(match, `invalid version tag: ${tag}`);
  return Number(match[1]) * 1e6 + Number(match[2]) * 1e3 + Number(match[3]);
}

// The same table the installer reads, parsed from the installer itself so the
// test can never pass against a pin the installer does not use.
function keyTable() {
  const match = /^release_keys='\n([\s\S]*?)^'$/m.exec(installer);
  assert.ok(match, 'jankurai-installer.sh has no release_keys table');
  return match[1].split('\n').filter(Boolean).map(line => {
    const [name, sha256, first, last, ...rest] = line.split('|');
    assert.equal(rest.length, 0, `malformed release_keys line: ${line}`);
    assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._-]*\.pub$/);
    assert.match(sha256, /^[0-9a-f]{64}$/);
    return { name, sha256, first, last: last || null, line };
  });
}

const sha256File = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('the installer pins at least one release signing key', () => {
  assert.ok(keyTable().length >= 1);
});

test('every pinned SHA-256 is the sha256 of the committed key file', () => {
  for (const key of keyTable()) {
    const file = path.join(keyDir, key.name);
    const info = fs.lstatSync(file);
    assert.ok(info.isFile(), `${key.name} must be a regular file, not a link`);
    assert.equal(fs.readFileSync(file, 'utf8').split('\n')[0], '-----BEGIN PUBLIC KEY-----');
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE KEY/);
    assert.equal(sha256File(file), key.sha256,
      `release-keys/${key.name} does not match the installer pin ${key.sha256}`);
  }
});

test('every file in release-keys/ is pinned by the installer', () => {
  const pinned = new Set(keyTable().map(key => key.name));
  for (const name of fs.readdirSync(keyDir)) {
    if (name === 'README.md') continue;
    assert.ok(pinned.has(name), `release-keys/${name} is committed but not pinned in release_keys`);
  }
});

test('the README records the sha256 of each committed key', () => {
  const readme = fs.readFileSync(path.join(keyDir, 'README.md'), 'utf8');
  for (const key of keyTable()) {
    assert.ok(readme.includes(key.name), `release-keys/README.md does not describe ${key.name}`);
    assert.ok(readme.includes(key.sha256), `release-keys/README.md does not record ${key.name}'s sha256`);
  }
});

// Coverage is bounded on both ends: an open-ended range would extend trust to
// releases nobody has reviewed this pin for.
test('every pinned range is closed and excludes legacy releases', () => {
  for (const key of keyTable()) {
    assert.ok(key.last, `release_keys line for ${key.name} is open-ended: ${key.line}`);
    assert.ok(versionNumber(key.first) <= versionNumber(key.last), key.line);
    assert.ok(versionNumber(key.first) > versionNumber('v1.7.1'),
      'tags up to v1.7.1 are keyless and must not be covered by a key pin');
  }
});

test('exactly one key covers each reviewed tag, including the 1.8.0 candidate', () => {
  const covering = tag => keyTable().filter(key =>
    versionNumber(tag) >= versionNumber(key.first) &&
    versionNumber(tag) <= versionNumber(key.last));
  for (const tag of ['v1.7.2', 'v1.7.3', 'v1.7.4', 'v1.7.5', 'v1.7.6', 'v1.8.0']) {
    assert.equal(covering(tag).length, 1, `${tag} must be covered by exactly one pinned key`);
  }
  for (const tag of ['v1.7.0', 'v1.7.1', 'v1.7.7', 'v1.8.1', 'v2.0.0']) {
    assert.equal(covering(tag).length, 0, `${tag} must not be covered by a pinned key`);
  }
});

// The defaults consumers get without passing a tag must be a release the pin
// actually covers, in both the installer and the Action contract.
test('the installer and action.yml default to a covered release', () => {
  const installerDefault = /^tag="\$\{JANKURAI_RELEASE_TAG:-(v[0-9][^}]*)\}"$/m.exec(installer);
  assert.ok(installerDefault, 'jankurai-installer.sh has no default tag');
  const action = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');
  const actionDefault = /^ {2}release-tag:\n(?: {4}.*\n)*? {4}default: "(v[^"]+)"$/m.exec(action);
  assert.ok(actionDefault, 'action.yml has no release-tag default');
  assert.equal(actionDefault[1], installerDefault[1],
    'action.yml and the installer must default to the same release');
  if (actionDefault[1] === 'v1.7.1') return; // Legacy workflow plus attestation.
  const covering = keyTable().filter(key =>
    versionNumber(actionDefault[1]) >= versionNumber(key.first) &&
    versionNumber(actionDefault[1]) <= versionNumber(key.last));
  assert.equal(covering.length, 1, `the default ${actionDefault[1]} is not covered by a pinned key`);
});
