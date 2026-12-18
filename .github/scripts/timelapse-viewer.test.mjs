import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameLabel, hasTimelapse, kstStem, selectFrames, timelapseBase } from '../../timelapse-viewer.mjs';
import { cameraSlug } from '../../timelapse-slug.mjs';

const at = text => Date.parse(`${text}+09:00`);

test('frame names are KST wall-clock times and read as month/day hour:minute', () => {
  assert.equal(kstStem(at('2026-12-18T00:50:00')), '20261218/0050');
  assert.equal(kstStem(Date.parse('2026-12-17T15:50:00Z')), '20261218/0050');
  assert.equal(frameLabel('20261218/0705'), '12/18 07:05');
});

test('the player shows the last 24 hours or one day', () => {
  const frames = ['20261216/2350', '20261217/0700', '20261217/1440', '20261217/2350', '20261218/0700', '20261218/1430'];
  assert.deepEqual(selectFrames(frames, 'last24h', at('2026-12-18T14:35:00')), ['20261217/1440', '20261217/2350', '20261218/0700', '20261218/1430']);
  assert.deepEqual(selectFrames(frames, '20261217'), ['20261217/0700', '20261217/1440', '20261217/2350']);
  assert.deepEqual(selectFrames(frames, '20261219'), []);
});

test('cards get a button only for cameras the manifest lists, read from ski.atik.kr on GitHub Pages', async t => {
  assert.equal(timelapseBase('hletrd.github.io'), 'https://ski.atik.kr');
  assert.equal(timelapseBase('ski.atik.kr'), '');
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    requests.push(url);
    return new Response(JSON.stringify({ cameras: { [`konjiam/${cameraSlug('konjiam', '정상 휴게소')}`]: { frames: 3 } } }));
  };
  t.after(() => { globalThis.fetch = original; });
  assert.equal(await hasTimelapse('konjiam', '정상 휴게소', 'https://ski.atik.kr'), true);
  assert.equal(await hasTimelapse('konjiam', '없는 카메라', 'https://ski.atik.kr'), false);
  // One manifest request serves every card.
  assert.deepEqual(requests, ['https://ski.atik.kr/timelapse/index.json']);
});
