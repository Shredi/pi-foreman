import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
const runner = path.resolve('scripts/foreman_test_run.mjs');
test('a detached sub-run that outlives the parent gets a usable temporary directory, removed after completion', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-'));
  const env = {...process.env, HOME:base, USERPROFILE:base, TMPDIR:base, TMP:base, TEMP:base, FOREMAN_TEST_LOCK_DIR:path.join(base,'state'), FOREMAN_TEST_REUSE:'0'};
  for (const key of ['FOREMAN_TEST_TMP_ROOT','PI_FOREMAN_TEST_TMP','NODE_TEST_CONTEXT','FOREMAN_TEST_OUTER_RUN','FOREMAN_TEST_LOCK','FOREMAN_OUT','CI']) delete env[key];
  const worker = `
    const fs = require('node:fs'), path = require('node:path');
    const end = Date.now()+10000;
    while (!fs.existsSync('outer-finished') && Date.now()<end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    if (!fs.existsSync('outer-finished')) throw Error('timed out');
    const root = process.env.FOREMAN_TEST_TMP_ROOT;
    fs.writeFileSync('worker.json', JSON.stringify({root, existed: fs.existsSync(root)}));
    fs.mkdirSync(root,{recursive:true});
    fs.mkdtempSync(path.join(root,'example-'));
  `;
  const launch = `
    const fs = require('node:fs');
    fs.writeFileSync('outer-root', process.env.FOREMAN_TEST_TMP_ROOT);
    const r = require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(runner)},'--detach','--exec','--',process.execPath,'-e',${JSON.stringify(worker)}],{encoding:'utf8'});
    if (r.status!==0) throw new Error(r.stderr);
    process.stdout.write(r.stdout);
  `;
  const run = args => spawnSync(process.execPath,[runner,...args],{env,cwd:base,encoding:'utf8',timeout:30000});
  const outer = run(['--exec','--',process.execPath,'-e',launch]);
  fs.writeFileSync(path.join(base,'outer-finished'),'done');
  assert.equal(outer.status,0,outer.stderr);
  const id = /run ([a-z0-9-]+) detached/.exec(outer.stdout)?.[1];
  assert.ok(id,outer.stdout);
  const done = run(['--wait',id,'--max','20']);
  assert.equal(done.status,0,done.stdout+done.stderr);
  const {root,existed} = JSON.parse(fs.readFileSync(path.join(base,'worker.json'),'utf8'));
  const outerRoot = fs.readFileSync(path.join(base,'outer-root'),'utf8');
  assert.notEqual(root,outerRoot);
  try {
  assert.deepEqual({existed,leaked:fs.existsSync(root)},{existed:true,leaked:false});
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
});
