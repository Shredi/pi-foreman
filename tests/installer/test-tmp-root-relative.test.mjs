import "./_sandbox-home.mjs";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
const preload = pathToFileURL(path.resolve('scripts/test_tmp_root_preload.mjs')).href;
test('direct preload: a relative TMPDIR does not move the exit cleanup after a chdir', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-'));
  const first = path.join(base, 'first'), second = path.join(base, 'second');
  for (const dir of [first, second]) fs.mkdirSync(dir);
  const env = {...process.env, HOME:base, TMPDIR:'temp', TMP:'temp', TEMP:'temp'};
  for (const key of ['FOREMAN_TEST_TMP_ROOT','PI_FOREMAN_TEST_TMP','NODE_TEST_CONTEXT']) delete env[key];
  const result = spawnSync(process.execPath, ['--import',preload,'-e', `
    const fs = require('node:fs'), path = require('node:path');
    const original = path.resolve(process.env.FOREMAN_TEST_TMP_ROOT);
    const copy = path.join(process.argv[1], 'temp', path.basename(original));
    fs.cpSync(original,copy,{recursive:true});
    fs.writeFileSync(path.join(copy,'foreign-marker'),'keep');
    process.chdir(process.argv[1]);
    process.stdout.write(JSON.stringify({original,copy}));
  `,second],{env,cwd:first,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const {original,copy} = JSON.parse(result.stdout);
  assert.notEqual(original,copy);
  try {
  assert.deepEqual({originalExists:fs.existsSync(original),copyIntact:fs.existsSync(path.join(copy,'foreign-marker'))},{originalExists:false,copyIntact:true});
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
});
