// Run: node test/kernelCode.test.mjs (after tsc). Runs the wrapped code in real Python.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { scopedKernelCode } from '../lib/kernelCode.js';

const helper = scopedKernelCode([
  'import json',
  'result = {"made_by": "helper"}',
  'cell = 1',
  // globals() must still be the notebook's namespace (the cell AI reads it).
  'print(json.dumps({"sees_user_value": globals().get("result"), "out": result}))'
]);
// The notebook already has the user's own `result`, `cell` and `json`.
const program = `result = 'USER'\ncell = 'USER CELL'\njson = 'USER JSON'\n${helper}\nprint(result, cell, json, '__aif_run' in globals())`;
const lines = execFileSync('python3', ['-c', program], { encoding: 'utf8' }).trim().split('\n');
assert.deepEqual(JSON.parse(lines[0]), { sees_user_value: 'USER', out: { made_by: 'helper' } });
assert.equal(lines[1], 'USER USER CELL USER JSON False');
console.log('kernelCode: all passed');
