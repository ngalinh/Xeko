const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimerAt, clearTimerAt } = require('./src/utils/long-timer');

const DAY = 86_400_000;

test('a 60-day timer waits for its date instead of firing at once', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let fired = 0;
  setTimerAt(() => fired++, Date.now() + 60 * DAY);
  for (let d = 0; d < 59; d++) t.mock.timers.tick(DAY);
  assert.equal(fired, 0);
  t.mock.timers.tick(DAY);
  assert.equal(fired, 1);
});

test('cancel works after the timer has been re-armed', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let fired = 0;
  const h = setTimerAt(() => fired++, Date.now() + 60 * DAY);
  for (let d = 0; d < 30; d++) t.mock.timers.tick(DAY);
  clearTimerAt(h);
  for (let d = 0; d < 40; d++) t.mock.timers.tick(DAY);
  assert.equal(fired, 0);
});
