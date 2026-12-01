import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../../core/config.ts';
import { createCore } from '../../core/core.ts';
import { FakeEngine } from '../../core/testing/fake-engine.ts';
import { createFollower } from './feed-follower.ts';

const setup = () => {
  const engine = new FakeEngine();
  const seen: Array<string[] | null> = [];
  const follower = createFollower({ core: createCore(readConfig({ PGRDF_INSTANCE: 'demo' }), engine), onChange: (iris) => seen.push(iris) });
  let id = 0;
  const act = (xact: number, iri: string, what = 'load') => engine.acts.push({ xact, act_id: ++id, graph_id: 1, graph_iri: iri, act: what });
  return { engine, follower, seen, act };
};

test('the first poll takes the cursor and reports nothing, whatever the history holds', async () => {
  const { engine, follower, seen, act } = setup();
  act(10, 'urn:old');
  engine.completeBelow = 11;
  await follower.poll();
  assert.deepEqual(seen, []);
});

test('an act committed after the start is reported by graph name', async () => {
  const { engine, follower, seen, act } = setup();
  engine.completeBelow = 11;
  await follower.poll();
  act(11, 'urn:a');
  engine.completeBelow = 12;
  await follower.poll();
  assert.deepEqual(seen, [['urn:a']]);
});

test('several acts on one graph in one poll are one name', async () => {
  const { engine, follower, seen, act } = setup();
  engine.completeBelow = 11;
  await follower.poll();
  act(11, 'urn:a'); act(12, 'urn:a', 'lock'); act(12, 'urn:b');
  engine.completeBelow = 13;
  await follower.poll();
  assert.deepEqual(seen, [['urn:a', 'urn:b']]);
});

test('an act the feed repeats while its cursor waits is reported once', async () => {
  const { engine, follower, seen, act } = setup();
  engine.completeBelow = 11;
  await follower.poll();
  act(15, 'urn:a');            // committed, but an older transaction is still open:
  await follower.poll();       // the cursor stays at 11, so the feed will repeat this act
  await follower.poll();
  act(16, 'urn:b');
  await follower.poll();
  assert.deepEqual(seen, [['urn:a'], ['urn:b']]);
});

test('a poll with nothing new reports nothing', async () => {
  const { engine, follower, seen } = setup();
  engine.completeBelow = 11;
  await follower.poll();
  await follower.poll();
  assert.deepEqual(seen, []);
});

test('after the feed could not be read, everything is reported as possibly changed, once, and following resumes', async () => {
  const { engine, follower, seen, act } = setup();
  engine.completeBelow = 11;
  await follower.poll();
  engine.failNext('feed', new Error('Connection terminated'));
  await follower.poll();
  assert.deepEqual(seen, []);
  await follower.poll();       // answers again: the cursor is taken afresh
  assert.deepEqual(seen, [null]);
  act(20, 'urn:a');
  engine.completeBelow = 21;
  await follower.poll();
  assert.deepEqual(seen, [null, ['urn:a']]);
});

test('start polls on its interval and stop ends it', async () => {
  const { engine, follower, seen, act } = setup();
  engine.completeBelow = 11;
  follower.start(5);
  await new Promise((r) => setTimeout(r, 20));
  act(11, 'urn:a');
  engine.completeBelow = 12;
  await new Promise((r) => setTimeout(r, 30));
  follower.stop();
  const polls = engine.count('feed');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, [['urn:a']]);
  assert.equal(engine.count('feed'), polls, 'no poll after stop');
});
