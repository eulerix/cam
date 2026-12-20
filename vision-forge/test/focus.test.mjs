import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post } from './helpers/server.mjs';

test('focus API reports unsupported with reason when no camera is connected', async () => {
  const r = await get('/api/camera/focus');
  assert.equal(r.response.status, 200);
  assert.equal(r.body.supported, false);
  assert.match(r.body.reason, /未连接相机/);
  for (const key of ['value', 'min', 'max', 'step']) assert.ok(key in r.body, `${key} missing`);
});

test('focus API rejects setting while no camera is connected', async () => {
  const r = await post('/api/camera/focus', { value: 20 });
  assert.equal(r.response.status, 409);
  assert.equal(r.body.ok, false);
  assert.match(r.body.error, /尚未连接相机/);
});

test('mock camera exposes focus capability, applies value, rejects invalid input and persists across reconnect', async () => {
  const connected = await post('/api/camera/connect', { id: 'mock' });
  assert.equal(connected.response.status, 200, connected.body.error);

  const capability = await get('/api/camera/focus');
  assert.equal(capability.response.status, 200);
  assert.equal(capability.body.supported, true);
  assert.equal(capability.body.min, 0);
  assert.equal(capability.body.max, 255);
  assert.equal(capability.body.step, 1);

  const nonNumeric = await post('/api/camera/focus', { value: 'abc' });
  assert.equal(nonNumeric.response.status, 400);
  assert.equal(nonNumeric.body.ok, false);

  const outOfRange = await post('/api/camera/focus', { value: 999 });
  assert.equal(outOfRange.response.status, 400);
  assert.equal(outOfRange.body.ok, false);

  const applied = await post('/api/camera/focus', { value: 64 });
  assert.equal(applied.response.status, 200, applied.body.error);
  assert.equal(applied.body.ok, true);
  assert.equal(applied.body.value, 64);

  const reread = await get('/api/camera/focus');
  assert.equal(reread.body.value, 64);

  await post('/api/camera/disconnect', {});
  const reconnected = await post('/api/camera/connect', { id: 'mock' });
  assert.equal(reconnected.response.status, 200, reconnected.body.error);
  const persisted = await get('/api/camera/focus');
  assert.equal(persisted.body.supported, true);
  assert.equal(persisted.body.value, 64, '调焦值必须在重连后恢复');
  await post('/api/camera/disconnect', {});
});
