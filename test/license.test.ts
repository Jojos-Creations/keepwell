/** LICENSE is the Mozilla Public License 2.0 text byte for byte, and package.json and the lockfile root name its SPDX id. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const read = (name: string): string => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');

const MPL_2_0_SHA256 = '3f3d9e0024b1921b067d6f7f88deb4a60cbe7a78e76c64e3f1d7fc3b779b9d04';

test('LICENSE is the Mozilla Public License 2.0 text with no edit', () => {
  const license = read('LICENSE');
  assert.ok(license.startsWith('Mozilla Public License Version 2.0\n'));
  assert.equal(createHash('sha256').update(license).digest('hex'), MPL_2_0_SHA256);
});

test('package.json and the package-lock.json root entry carry the MPL-2.0 license id', () => {
  assert.equal(JSON.parse(read('package.json')).license, 'MPL-2.0');
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].license, 'MPL-2.0');
});

test('the README names the license and where each earlier version stands', () => {
  const readme = read('README.md');
  assert.match(readme, /Mozilla Public License 2\.0/);
  assert.match(readme, /Versions 0\.1\.0 through 0\.13\.0 were published under the keepwell Public License 1\.0\.0/);
  assert.match(readme, /0\.1\.0 through 0\.5\.0 carry the\s+same terms under the title "phonux Public License 1\.0\.0"/);
});

const NOTICE = ['This Source Code Form is subject to the terms of the Mozilla Public', 'License, v. 2.0. If a copy of the MPL was not distributed with this', 'file, You can obtain one at https://mozilla.org/MPL/2.0/.'];

/** True when the notice of Exhibit A sits in the first lines of `text`, after a shebang if there is one. */
const carriesNotice = (text: string): boolean => {
  const head = text.split('\n').slice(0, 8).join('\n').replace(/^\s*(?:\/\*|\/\/)\s?|\n\s*(?:\*|\/\/)\s?/g, '\n');
  return NOTICE.every((line) => head.includes(line));
};

const sources = (dir: string, extension: RegExp): string[] =>
  readdirSync(fileURLToPath(new URL(`../${dir}`, import.meta.url)), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && extension.test(e.name))
    .map((e) => join(e.parentPath, e.name));

test('every source file of the package and of both ports carries the Exhibit A notice', () => {
  const files = [...sources('src', /\.ts$/), ...sources('swift/Sources', /\.swift$/), ...sources('kotlin/src/main', /\.kt$/)];
  assert.ok(files.length > 100, `found ${files.length} source files`);
  const bare = files.filter((f) => !carriesNotice(readFileSync(f, 'utf8')));
  assert.deepEqual(bare, []);
});

test('the notice check can fail: a file without it, and one with a changed line, are bare', () => {
  assert.equal(carriesNotice('/** A file. */\nexport const a = 1;\n'), false);
  assert.equal(carriesNotice(`/* ${NOTICE[0]}\n * ${NOTICE[1]}\n * ${NOTICE[2]} */\n`), true);
  assert.equal(carriesNotice(`#!/usr/bin/env node\n/* ${NOTICE[0]}\n * License, v. 3.0. If a copy\n * ${NOTICE[2]} */\n`), false);
});

test('package.json ships the changelog and the documents the README names', () => {
  const files = JSON.parse(read('package.json')).files as string[];
  for (const name of ['CHANGELOG.md', 'docs/threat-model.md', 'docs/audits']) assert.ok(files.includes(name), name);
});
