import '../lib/isolate.mjs';
import { PromptQueue } from '../../core/pool/acp/prompt-queue.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== prompt queue ===\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = new PromptQueue();
const order = [];
const job = (name, ms, fail = false) => async () => {
  order.push(`start:${name}`);
  await sleep(ms);
  order.push(`end:${name}`);
  if (fail) throw new Error(`${name} failed`);
  return name;
};
const gone = () => Object.assign(new Error('cancelled'), { kind: 'cancelled' });
const settle = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }));

const a = q.submit('a', 'first', job('a', 80), gone);
const b = q.submit('b', 'second', job('b', 10), gone);
const c = q.submit('c', 'third', job('c', 10), gone);
check('each says how many were ahead', a.ahead === 0 && b.ahead === 1 && c.ahead === 2, [a.ahead, b.ahead, c.ahead].join());
check('all are counted', q.inflight === 3);
check('the line lists the waiting, oldest first', q.waiting().map((j) => j.text).join() === 'first,second,third');

check('a waiting prompt can be cancelled', q.cancelWaiting('b') === true);
check('it no longer shows in the list', q.waiting().every((j) => j.jobId !== 'b'));
const ob = await settle(b.done);
check('and is answered at once, before the one in front is done', !ob.ok && ob.e.kind === 'cancelled' && !order.includes('end:a'), order.join());
const oc = await settle(c.done);
const oa = await settle(a.done);
check('the others ran, in order, and the cancelled one never did', oa.ok && oc.ok && order.join() === 'start:a,end:a,start:c,end:c', order.join());

check('a running or finished prompt is not waiting', q.cancelWaiting('a') === false && q.cancelWaiting('nope') === false);

order.length = 0;
const f = q.submit('f', 'fails', job('f', 5, true), gone);
const s = q.enqueue(async () => order.push('session-op'));
const g = q.submit('g', 'after', job('g', 5), gone);
const of = await settle(f.done);
await s;
const og = await settle(g.done);
check('a failing task reports its error', !of.ok && /f failed/.test(of.e.message));
check('the one behind it still runs, and a session operation waits its turn', og.ok && order.join() === 'start:f,end:f,session-op,start:g,end:g', order.join());

order.length = 0;
const p1 = q.submit('p1', 'one', job('p1', 40), gone);
const p2 = q.submit('p2', 'two', job('p2', 5), gone);
const so = q.enqueue(async () => order.push('session-op'));
const p3 = q.submit('p3', 'three', job('p3', 5), gone);
const p4 = q.submit('p4', 'four', job('p4', 5), gone);
await sleep(5);
check('promoting an unknown, running or finished prompt does nothing', q.promote('nope').promoted === false && q.promote('p1').promoted === false);
check('a waiting prompt goes to the front, after the one that runs', q.promote('p4').promoted === true && q.waiting().map((j) => j.jobId).join() === 'p4,p2,p3', q.waiting().map((j) => j.jobId).join());
check('a second one goes behind the first that was promoted, ahead of the rest', q.promote('p3').position === 2 && q.waiting().map((j) => j.jobId).join() === 'p4,p3,p2' && q.waiting()[0].priority === true);
await Promise.all([p1.done, p2.done, so, p3.done, p4.done].map(settle));
check('they ran in that order, and the session operation kept its place behind them', order.filter((x) => x.startsWith('start') || x === 'session-op').join() === 'start:p1,start:p4,start:p3,start:p2,session-op', order.join());

{
  order.length = 0;
  const q2 = new PromptQueue();
  const r1 = q2.submit('r1', 'running', job('r1', 40), gone);
  const r2 = q2.submit('r2', 'two', job('r2', 5), gone);
  const r3 = q2.submit('r3', 'three', job('r3', 5), gone);
  const r4 = q2.submit('r4', 'four', job('r4', 5), gone);
  await sleep(5);
  const firstPromote = q2.promote('r4');
  const secondPromote = q2.promote('r3');
  const repeatFirst = q2.promote('r4');
  const repeatSecond = q2.promote('r3');
  check(
    'promoting an already-priority job is idempotent, preserves its 1-based position, and inserts no hidden wrapper ops',
    firstPromote.promoted &&
      firstPromote.position === 1 &&
      secondPromote.promoted &&
      secondPromote.position === 2 &&
      repeatFirst.promoted &&
      repeatFirst.position === 1 &&
      repeatSecond.promoted &&
      repeatSecond.position === 2 &&
      q2.items.length === 3 &&
      q2.items.every((x) => x.jobId !== null) &&
      q2.waiting().map((j) => j.jobId).join() === 'r4,r3,r2',
    JSON.stringify({ firstPromote, secondPromote, repeatFirst, repeatSecond, waiting: q2.waiting().map((j) => j.jobId) }),
  );
  const cancelledPromoted = q2.cancelWaiting('r4');
  const or4 = await settle(r4.done);
  check(
    'cancelling a promoted job removes it cleanly and leaves remaining promoted order intact',
    cancelledPromoted === true &&
      !or4.ok &&
      or4.e.kind === 'cancelled' &&
      q2.waiting().map((j) => j.jobId).join() === 'r3,r2',
    q2.waiting().map((j) => j.jobId).join(),
  );
  await Promise.all([r1.done, r2.done, r3.done].map(settle));
  check('remaining jobs run in promoted-then-fifo order', order.filter((x) => x.startsWith('start:')).join() === 'start:r1,start:r3,start:r2', order.join());
}

{
  order.length = 0;
  const unstarted = () => Object.assign(new Error('cancelled before start'), { kind: 'cancelled', neverStarted: true });
  const c1 = q.submit('c1', 'running', job('c1', 35), unstarted);
  const c2 = q.submit('c2', 'queued-1', job('c2', 5), unstarted);
  const cs = q.enqueue(async () => order.push('queued-session'));
  const c3 = q.submit('c3', 'queued-2', job('c3', 5), unstarted);
  await sleep(5);
  const dropped = q.clearWaiting();
  check('clearWaiting drops every waiting prompt and clears the waiting list', dropped === 2 && q.waiting().length === 0, `${dropped} / ${q.waiting().length}`);
  const [oc2, ocs, oc3, oc1] = await Promise.all([c2.done, cs, c3.done, c1.done].map(settle));
  check('dropped prompts carry neverStarted and never execute after c1 finishes', !oc2.ok && oc2.e.neverStarted === true && !oc3.ok && oc3.e.neverStarted === true && !ocs.ok && oc1.ok && order.join() === 'start:c1,end:c1', order.join());
}

await sleep(20);
check('nothing is left behind', q.inflight === 0 && q.queuedJobs.size === 0 && q.items.length === 0 && !q.running, JSON.stringify([q.inflight, q.queuedJobs.size, q.items.length, q.running]));

console.log(process.exitCode ? '\n=> ✗ PROMPT QUEUE BROKEN' : '\n=> ✓ PROMPT QUEUE OK');
