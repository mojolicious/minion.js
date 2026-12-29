import assert from 'node:assert/strict';
import test from 'node:test';
import {desiredTasks, nextCronTime, parseCron} from '../src/util.ts';

test('Util', async t => {
  await t.test('desiredTasks', async () => {
    assert.deepEqual(desiredTasks({}, [], []), []);
    assert.deepEqual(desiredTasks({foo: 2}, ['foo', 'bar'], ['foo', 'foo']), ['bar']);
    assert.deepEqual(desiredTasks({foo: 0}, ['foo', 'bar'], []), ['bar']);
    assert.deepEqual(desiredTasks({foo: 2}, ['foo', 'bar'], ['foo', 'foo', 'foo']), ['bar']);
    assert.deepEqual(desiredTasks({foo: 2, bar: 1}, ['foo', 'bar', 'baz'], ['foo', 'bar', 'foo']), ['baz']);
    assert.deepEqual(desiredTasks({foo: 2, bar: 1}, ['foo', 'bar'], ['foo', 'foo', 'bar']), []);
    assert.deepEqual(desiredTasks({}, ['foo', 'bar'], ['foo', 'foo']), ['foo', 'bar']);
  });

  await t.test('parseCron: basic forms', async () => {
    assert.deepEqual(parseCron('* * * * *')[0].values, [...Array(60).keys()]);
    assert.equal(parseCron('* * * * *')[0].isStar, true);
    assert.equal(parseCron('5 * * * *')[0].isStar, false);
    assert.deepEqual(parseCron('5,15,25 * * * *')[0].values, [5, 15, 25]);
    assert.deepEqual(parseCron('0 9-17 * * *')[1].values, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
    assert.deepEqual(parseCron('*/15 * * * *')[0].values, [0, 15, 30, 45]);
    assert.deepEqual(parseCron('0-30/10 * * * *')[0].values, [0, 10, 20, 30]);
    assert.deepEqual(parseCron('5/10 * * * *')[0].values, [5]);
    assert.ok(parseCron('*/15 * * * *')[0].set.has(45));
  });

  await t.test('parseCron: nicknames', async () => {
    assert.deepEqual(parseCron('@hourly'), parseCron('0 * * * *'));
    assert.deepEqual(parseCron('@daily'), parseCron('0 0 * * *'));
    assert.deepEqual(parseCron('@midnight'), parseCron('0 0 * * *'));
    assert.deepEqual(parseCron('@weekly'), parseCron('0 0 * * 0'));
    assert.deepEqual(parseCron('@monthly'), parseCron('0 0 1 * *'));
    assert.deepEqual(parseCron('@yearly'), parseCron('0 0 1 1 *'));
    assert.deepEqual(parseCron('@annually'), parseCron('0 0 1 1 *'));
    assert.throws(() => parseCron('@bogus'), /Unknown cron nickname "@bogus"/);
  });

  await t.test('parseCron: symbolic names', async () => {
    assert.deepEqual(parseCron('0 0 * JAN *')[3].values, [1]);
    assert.deepEqual(parseCron('0 0 * jan-mar *')[3].values, [1, 2, 3]);
    assert.deepEqual(parseCron('0 0 * * MON-FRI')[4].values, [1, 2, 3, 4, 5]);
    assert.deepEqual(parseCron('0 0 * * sat,sun')[4].values, [0, 6]);
    assert.throws(() => parseCron('* * * BOGUS *'), /Invalid name "BOGUS" in month field/);
    assert.throws(() => parseCron('* MON * * *'), /Invalid name "MON" in hour field/);
  });

  await t.test('parseCron: 7 as Sunday', async () => {
    assert.deepEqual(parseCron('0 0 * * 7')[4].values, [0]);
    assert.deepEqual(parseCron('0 0 * * 5-7')[4].values, [0, 5, 6]);
    assert.deepEqual(parseCron('0 0 * * 0,7')[4].values, [0]);
  });

  await t.test('parseCron: errors', async () => {
    assert.throws(() => parseCron('* * * *'), /expected 5 fields/);
    assert.throws(() => parseCron('* * * * * *'), /expected 5 fields/);
    assert.throws(() => parseCron(''), /expected 5 fields/);
    assert.throws(() => parseCron('60 * * * *'), /Value out of range in minute field/);
    assert.throws(() => parseCron('* 24 * * *'), /Value out of range in hour field/);
    assert.throws(() => parseCron('* * 0 * *'), /Value out of range in day-of-month field/);
    assert.throws(() => parseCron('* * * 13 *'), /Value out of range in month field/);
    assert.throws(() => parseCron('* * * * 8'), /Value out of range in day-of-week field/);
    assert.throws(() => parseCron('?? * * * *'), /Invalid minute field/);
    assert.throws(() => parseCron('*/0 * * * *'), /Invalid step "0" in minute field/);
    assert.throws(() => parseCron('*/ * * * *'), /Invalid step "" in minute field/);
    assert.throws(() => parseCron('5-2 * * * *'), /Value out of range in minute field/);
  });

  await t.test('nextCronTime', async () => {
    // 2026-05-12 12:00:00 UTC (Tuesday)
    const base = new Date(Date.UTC(2026, 4, 12, 12));
    const after = seconds => new Date(base.getTime() + seconds * 1000);
    const utc = (...args) => new Date(Date.UTC(...args));

    assert.deepEqual(nextCronTime('* * * * *', base), after(60));
    assert.deepEqual(nextCronTime('*/5 * * * *', base), after(300));
    assert.deepEqual(nextCronTime('0 13 * * *', base), utc(2026, 4, 12, 13));
    assert.deepEqual(nextCronTime('0 9 * * *', base), utc(2026, 4, 13, 9));
    assert.deepEqual(nextCronTime('59 23 * * *', base), utc(2026, 4, 12, 23, 59));
    assert.deepEqual(nextCronTime('0 0 * * *', utc(2026, 11, 31, 23, 59)), utc(2027, 0, 1));

    // Weekday filter
    assert.deepEqual(nextCronTime('0 9 * * 1-5', base), utc(2026, 4, 13, 9));

    // Vixie OR semantics
    assert.deepEqual(nextCronTime('0 0 1 * 0', base), utc(2026, 4, 17));

    // Yearly
    assert.deepEqual(nextCronTime('0 0 1 1 *', base), utc(2027, 0, 1));

    // Boundary rounding
    assert.deepEqual(nextCronTime('* * * * *', after(30)), after(60));

    // Quadrennial leap years
    assert.deepEqual(nextCronTime('0 0 29 2 *', utc(2027, 0, 1)), utc(2028, 1, 29));

    // Nicknames
    assert.deepEqual(nextCronTime('@hourly', base), utc(2026, 4, 12, 13));
    assert.deepEqual(nextCronTime('@daily', base), utc(2026, 4, 13));
    assert.deepEqual(nextCronTime('@yearly', base), utc(2027, 0, 1));

    // Symbolic names
    assert.deepEqual(nextCronTime('0 9 * * MON-FRI', base), utc(2026, 4, 13, 9));
    assert.deepEqual(nextCronTime('0 0 1 JAN *', base), utc(2027, 0, 1));

    // 7 as Sunday
    assert.deepEqual(nextCronTime('0 0 * * 7', base), utc(2026, 4, 17));

    // Parse once
    const cron = parseCron('*/5 * * * *');
    assert.deepEqual(nextCronTime(cron, base), after(300));
    assert.deepEqual(nextCronTime(cron, after(300)), after(600));

    // No match
    assert.throws(() => nextCronTime('0 0 31 2 *', base), /No matching time found for cron expression/);
  });
});
