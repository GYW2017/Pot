import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { forceKill } from '../../bin/admin/process-tree.js';
import { controlEnvironment } from '../../bin/admin/runtime/control-build.js';

test('Windows force kill targets the complete child tree and falls back safely',()=>{
  const calls=[],killed=[];
  const target={pid:4321,kill:signal=>{killed.push(signal);return true;}};
  let killer;
  forceKill(target,'win32',(...args)=>{
    calls.push(args);
    killer=Object.assign(new EventEmitter(),{unref(){}});
    return killer;
  });
  assert.deepEqual(calls[0].slice(0,2),['taskkill',['/pid','4321','/t','/f']]);
  assert.deepEqual(calls[0][2],{windowsHide:true,stdio:'ignore'});
  assert.deepEqual(killed,[]);
  killer.emit('close',1);
  assert.deepEqual(killed,['SIGKILL']);
  forceKill(target,'linux',()=>assert.fail('no taskkill on POSIX'));
  assert.deepEqual(killed,['SIGKILL','SIGKILL']);
});

test('control preflight keeps only the Windows runtime search environment',()=>{
  assert.deepEqual(controlEnvironment({
    PATH:'path',SystemRoot:'root',TEMP:'temp',TMP:'tmp',SECRET:'private',
  }),{PATH:'path',SystemRoot:'root',TEMP:'temp',TMP:'tmp'});
});
