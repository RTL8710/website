import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareLabel } from '../console/lib/ui.js';

test('build label is display-only and tolerates old devices', () => {
  const device = {firmware:'1.3.8'};
  assert.equal(firmwareLabel(device), '1.3.8');
  for (const deviceBuildType of ['Debug','Test','Release']) {
    device.deviceBuildType = deviceBuildType;
    assert.equal(firmwareLabel(device), '1.3.8 · ' + deviceBuildType);
    assert.equal(device.firmware, '1.3.8');
  }
  assert.equal(firmwareLabel({firmware:'1.3.8',deviceBuildType:'other'}), '1.3.8');
  assert.equal(firmwareLabel(undefined), '');
});

test('live version and build type take precedence as a pair', () => {
  const cached = {firmware:'1.3.8', deviceBuildType:'Release'};
  assert.equal(firmwareLabel(cached,{deviceVersion:'1.3.9',deviceBuildType:'Test'}),'1.3.9 · Test');
  assert.equal(firmwareLabel(cached,{deviceVersion:'1.3.6'}),'1.3.6');
  assert.equal(firmwareLabel(cached,{diagnosticVersion:1}),'1.3.8');
});
