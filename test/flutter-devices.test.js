// Flutter device menu (renderer/lib/flutter-devices.js): which device is selected after a re-read.
const test = require('node:test');
const assert = require('node:assert/strict');
const { isMobile, pickDevice } = require('../renderer/lib/flutter-devices');

const WIN = { id: 'windows', name: 'Windows', platform: 'windows-x64' };
const CHROME = { id: 'chrome', name: 'Chrome', platform: 'web-javascript' };
const PHONE = { id: 'R5CT', name: 'SM A736B', platform: 'android-arm64' };
const IPHONE = { id: 'abc', name: 'iPhone', platform: 'ios' };

test('isMobile: android and ios only', () => {
  assert.equal(isMobile(PHONE), true);
  assert.equal(isMobile(IPHONE), true);
  assert.equal(isMobile(WIN), false);
  assert.equal(isMobile(CHROME), false);
  assert.equal(isMobile({ id: 'x' }), false);
  assert.equal(isMobile(null), false);
});

test('a phone plugged in while Windows is selected takes the selection', () => {
  assert.deepEqual(pickDevice({ prev: [WIN, CHROME], list: [PHONE, WIN, CHROME], keep: 'windows', saved: 'windows' }),
    { id: 'R5CT', auto: true });
});

test('several new phones at once: the first in flutter order', () => {
  assert.deepEqual(pickDevice({ prev: [WIN], list: [IPHONE, PHONE, WIN], keep: 'windows' }), { id: 'abc', auto: true });
});

test('a desktop or web target appearing does not take the selection', () => {
  assert.deepEqual(pickDevice({ prev: [PHONE], list: [PHONE, WIN, CHROME], keep: 'R5CT' }), { id: 'R5CT', auto: false });
});

test('a phone already in the previous list does not override the user choice', () => {
  assert.deepEqual(pickDevice({ prev: [PHONE, WIN], list: [PHONE, WIN], keep: 'windows' }), { id: 'windows', auto: false });
});

test('first load: the saved device wins', () => {
  assert.deepEqual(pickDevice({ prev: null, list: [PHONE, WIN], keep: '', saved: 'windows' }), { id: 'windows', auto: false });
});

test('first load with nothing saved: the first phone beats Windows and Chrome', () => {
  assert.deepEqual(pickDevice({ list: [WIN, CHROME, PHONE] }), { id: 'R5CT', auto: false });
});

test('selected phone unplugged: saved, else first phone, else first device', () => {
  assert.deepEqual(pickDevice({ prev: [PHONE, WIN], list: [WIN, CHROME], keep: 'R5CT', saved: 'chrome' }), { id: 'chrome', auto: false });
  assert.deepEqual(pickDevice({ prev: [PHONE, IPHONE, WIN], list: [WIN, IPHONE], keep: 'R5CT', saved: 'R5CT' }), { id: 'abc', auto: false });
  assert.deepEqual(pickDevice({ prev: [PHONE, WIN], list: [WIN, CHROME], keep: 'R5CT' }), { id: 'windows', auto: false });
});

test('empty list selects nothing', () => {
  assert.deepEqual(pickDevice({ prev: [PHONE], list: [], keep: 'R5CT' }), { id: '', auto: false });
  assert.deepEqual(pickDevice(), { id: '', auto: false });
});
