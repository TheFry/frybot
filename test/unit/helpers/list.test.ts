import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { List } from '../../../src/helpers/list';
// List imports Node's timers directly. Route its timeout through Jest's clock.
jest.mock('timers', () => ({
  ...jest.requireActual<typeof import('timers')>('timers'),
  setTimeout: (fn: () => void, ms: number) => global.setTimeout(fn, ms),
}));


function loadList(num: number, list: List<number>, func: 'lpush' | 'rpush' = 'lpush') {
  for(let i = 0; i < num; i++) {
    list[func](i);
  }
}

const testLists = [
  { count: 1, },
  { count: 3, },
  { count: 6 }
];

const asyncCases = [
  { delay: 0, timeout: undefined, expected: 0 },
  { delay: 2, timeout: undefined, expected: 0 },
  { delay: 2, timeout: 3, expected: 0 },
  { delay: 3, timeout: 2, expected: 0 }
];


describe('List Tests', () => {
  let list: List<number> = new List();

  beforeEach(() => {
    list = new List();
  });

  it('is created empty when no data provided', () => {
    expect(list.len).toBe(0);
    expect(list.head).toBe(null);
    expect(list.tail).toBe(null);
  });

  it('can be created with 1 item initially', () => {
    list = new List(0);
    expect(list.len).toBe(1);
  });

  it.each(testLists)('can lpush/lpop $count items', ({ count }) => {
    loadList(count, list, 'lpush');
    expect(list.len).toBe(count);
    for(let i = count - 1; i >= 0; i--) {
      expect(list.lpop()).toBe(i);
    }
    expect(list.len).toBe(0);
  });

  it.each(testLists)('can rpush/rpop $count items', ({ count }) => {
    loadList(count, list, 'rpush');
    expect(list.len).toBe(count);
    for(let i = count - 1; i >= 0; i--) {
      expect(list.rpop()).toBe(i);
    }
    expect(list.len).toBe(0);
  });

  it.each(testLists)('can lpush/rpop $count items', ({ count }) => {
    loadList(count, list, 'lpush');
    expect(list.len).toBe(count);
    for(let i = 0; i < count; i++) {
      expect(list.rpop()).toBe(i);
    }
    expect(list.len).toBe(0);
  });

  it.each(testLists)('can rpush/lpop $count items', ({ count }) => {
    loadList(count, list, 'rpush');
    expect(list.len).toBe(count);
    for(let i = 0; i < count; i++) {
      expect(list.lpop()).toBe(i);
    }
    expect(list.len).toBe(0);
  });

  it.each(asyncCases)('brpop: delay - $delay | timeout - $timeout', async ({ delay, timeout, expected }) => {
    jest.useFakeTimers();
    try {
      const settled = jest.fn();
      const result = list.brpop(timeout).then(value => {
        settled(value);
        return value;
      });
      setTimeout(() => list.rpush(expected), delay * 1000);
      const deadline = Math.min(delay, timeout ?? delay) * 1000;
      if(deadline > 0) {
        await jest.advanceTimersByTimeAsync(deadline - 1);
        expect(settled).not.toHaveBeenCalled();
      }
      await jest.advanceTimersByTimeAsync(deadline > 0 ? 1 : 0);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(await result).toBe(timeout && timeout < delay ? null : expected);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels brpop with a timer by calling list.abortBlocks', async () => {
    let start = 0, end = 0;
    const timeout = 10;
    const actual = await new Promise((resolve) => {
      start = Date.now();
      list.brpop(timeout)
        .then(val => {
          end = Date.now();
          resolve(val);
        });
      list.abortBlocks();
    });

    const elapsed = Math.floor((end - start) / 1000);
    expect(actual).toBe(null);
    expect(elapsed).toBe(0);
  });

  it('cancels brpop without a timer by calling list.abortBlocks', async () => {
    let start = 0, end = 0;
    const actual = await new Promise((resolve) => {
      start = Date.now();
      list.brpop()
        .then(val => {
          end = Date.now();
          resolve(val);
        });
      list.abortBlocks();
    });

    const elapsed = Math.floor((end - start) / 1000);
    expect(actual).toBe(null);
    expect(elapsed).toBe(0);
  });

  it('listAll does not throw on an empty list', () => {
    expect(() => list.listAll()).not.toThrow();
  });

  it('listAll does not throw on a populated list', () => {
    list.lpush(1);
    list.lpush(2);
    expect(() => list.listAll()).not.toThrow();
  });
});
