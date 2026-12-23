import { getEventListeners } from 'events';
import { describe, expect, it, jest, beforeEach } from '@jest/globals';

const mockEnqueue = jest.fn();
const mockLlen = jest.fn();
const mockRpop = jest.fn();
const mockMultiExec = jest.fn();
const mockMulti = jest.fn();
const mockDuplicate = jest.fn();
const mockBrpop = jest.fn();
const mockBlmove = jest.fn();
const mockDisconnect = jest.fn();

jest.mock('../../../src/helpers/redis', () => ({
  redisClient: {
    enqueue: mockEnqueue,
    llen: mockLlen,
    rpop: mockRpop,
    multi: mockMulti,
    duplicate: mockDuplicate,
  },
  newClient: jest.fn(),
}));

 
const { enqueue, dequeue } = require('../../../src/helpers/message_queue') as typeof import('../../../src/helpers/message_queue');

describe('message_queue unit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMulti.mockReturnValue({ call: jest.fn().mockReturnThis(), del: jest.fn().mockReturnThis(), exec: mockMultiExec });
  });

  describe('enqueue', () => {
    it('sends the replay permit in the same Redis operation as the song', async () => {
      mockEnqueue.mockResolvedValueOnce(['OK', 1] as never);
      await enqueue('q', [{ data: 1 }], true, 'permit');
      expect(mockEnqueue).toHaveBeenCalledWith('q', expect.any(String), expect.any(String), '{"data":1}', 'true', 'permit');
    });

    it('returns success response on enqueue', async () => {
      mockEnqueue.mockResolvedValue(['OK', 1] as never);
      const result = await enqueue('q', [{ data: 1 }]);
      expect(result[0].error).toBeUndefined();
      expect(result[0].status?.jsonSet).toBe('OK');
    });

    it('returns error response when enqueue command throws', async () => {
      mockEnqueue.mockRejectedValue(new Error('redis error') as never);
      const result = await enqueue('q', [{ data: 1 }]);
      expect(result[0].error).toContain('redis error');
    });

    it('returns error response when enqueue returns null/falsy', async () => {
      mockEnqueue.mockResolvedValue(null as never);
      const result = await enqueue('q', [{ data: 1 }]);
      expect(result[0].error).toContain('Enqueue Error');
    });

    it('handles multiple messages', async () => {
      mockEnqueue.mockResolvedValue(['OK', 1] as never);
      const result = await enqueue('q', [{ a: 1 }, { b: 2 }]);
      expect(result).toHaveLength(2);
      expect(result[0].error).toBeUndefined();
      expect(result[1].error).toBeUndefined();
    });
  });

  describe('dequeue', () => {
    it('returns empty array when queue is empty (rpop returns null)', async () => {
      mockRpop.mockResolvedValue(null as never);
      const result = await dequeue('q', 1);
      expect(result).toHaveLength(0);
    });

    it('returns error response when rpop throws', async () => {
      mockRpop.mockRejectedValue(new Error('rpop error') as never);
      const result = await dequeue('q', 1);
      expect(result[0].error).toContain('rpop error');
    });

    it('returns error response when multi/exec throws', async () => {
      mockRpop.mockResolvedValue('some-uuid' as never);
      mockMultiExec.mockRejectedValue(new Error('exec error') as never);
      const result = await dequeue('q', 1);
      expect(result[0].error).toContain('exec error');
    });

    it('returns error when exec returns null', async () => {
      mockRpop.mockResolvedValue('some-uuid' as never);
      mockMultiExec.mockResolvedValue(null as never);
      const result = await dequeue('q', 1);
      expect(result[0].error).toContain('Dequeue Error');
    });

    it('dequeues with count=-1 using llen', async () => {
      mockLlen.mockResolvedValue(0 as never);
      const result = await dequeue('q', -1);
      expect(mockLlen).toHaveBeenCalledWith('q');
      expect(result).toHaveLength(0);
    });

    it('returns count=0 when llen throws', async () => {
      mockLlen.mockRejectedValue(new Error('llen error') as never);
      const result = await dequeue('q', -1);
      expect(result).toHaveLength(0);
    });

    it('disconnects a blocked Redis reader on abort and removes the listener', async () => {
      const controller = new AbortController();
      const { promise, reject } = Promise.withResolvers<never>();
      mockDuplicate.mockReturnValueOnce({ blmove: mockBlmove, disconnect: mockDisconnect });
      mockBlmove.mockReturnValueOnce(promise);
      mockDisconnect.mockImplementationOnce(() => reject(new Error('connection closed')));
      const pending = dequeue('q', 1, 600, controller.signal);
      expect(mockBlmove).toHaveBeenCalledWith('q', 'q', 'RIGHT', 'RIGHT', 600);
      controller.abort();
      await expect(pending).resolves.toEqual([]);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('does not start a cancelled read', async () => {
      await expect(dequeue('q', 1, 600, AbortSignal.abort())).resolves.toEqual([]);
      expect(mockDuplicate).not.toHaveBeenCalled();
    });

    it('releases the connection and listener when blmove rejects', async () => {
      const controller = new AbortController();
      mockDuplicate.mockReturnValueOnce({ blmove: mockBlmove, disconnect: mockDisconnect });
      mockBlmove.mockRejectedValueOnce(new Error('network error') as never);
      const result = await dequeue('q', 1, 5, controller.signal);
      expect(result[0].error).toContain('network error');
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('uses blmove when timeout is provided', async () => {
      mockDuplicate.mockReturnValue({
        blmove: mockBlmove,
        disconnect: mockDisconnect,
      } as never);
      mockBlmove.mockResolvedValue('uuid-1' as never);
      mockRpop.mockResolvedValueOnce('uuid-1' as never);
      mockMultiExec.mockResolvedValue([
        [null, JSON.stringify({ hello: 'world' })],
        [null, 1],
      ] as never);

      const controller = new AbortController();
      const result = await dequeue('q', 1, 5, controller.signal);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(mockBlmove).toHaveBeenCalledWith('q', 'q', 'RIGHT', 'RIGHT', 5);
      expect(result[0].message).toEqual({ hello: 'world' });
    });

    it('does not claim a song after a cancelled wakeup or timeout', async () => {
      const controller = new AbortController();
      mockDuplicate.mockReturnValue({ blmove: mockBlmove, disconnect: mockDisconnect });
      mockBlmove.mockResolvedValueOnce('id' as never).mockResolvedValueOnce(null as never);
      const pending = dequeue('q', 1, 5, controller.signal);
      controller.abort();
      expect(await pending).toEqual([]);
      expect(await dequeue('q', 1, 5, new AbortController().signal)).toEqual([]);
      expect(mockRpop).not.toHaveBeenCalled();
    });

    it('keeps atomic BRPOP for non-cancellable consumers', async () => {
      mockDuplicate.mockReturnValueOnce({ brpop: mockBrpop, disconnect: mockDisconnect });
      mockBrpop.mockResolvedValueOnce(['q', 'id'] as never);
      mockMultiExec.mockResolvedValueOnce([[null, '{}'], [null, 1]] as never);
      expect(await dequeue('q', 1, 0)).toEqual([{ uuid: 'id', message: {} }]);
      expect(mockBrpop).toHaveBeenCalledWith('q', 0);
      expect(mockRpop).not.toHaveBeenCalled();
    });

    it('returns empty when brpop times out (returns null)', async () => {
      mockDuplicate.mockReturnValue({
        brpop: mockBrpop,
        disconnect: mockDisconnect,
      } as never);
      mockBrpop.mockResolvedValue(null as never);
      const result = await dequeue('q', 1, 5);
      expect(result).toHaveLength(0);
    });

    it('includes jsonErr in error string when exec returns json error', async () => {
      mockRpop.mockResolvedValue('uuid-1' as never);
      mockMultiExec.mockResolvedValue([
        [new Error('json get failed'), null],
        [null, 1],
      ] as never);
      const result = await dequeue('q', 1);
      expect(result[0].error).toContain('JSON.GET error');
    });

    it('includes delErr in error string when exec returns del error', async () => {
      mockRpop.mockResolvedValue('uuid-1' as never);
      mockMultiExec.mockResolvedValue([
        [null, JSON.stringify({ test: 1 })],
        [new Error('del failed'), 1],
      ] as never);
      const result = await dequeue('q', 1);
      expect(result[0].error).toContain('del error');
    });

    it('includes both errorString and parseError when both occur', async () => {
      mockRpop.mockResolvedValue('uuid-1' as never);
      mockMultiExec.mockResolvedValue([
        [new Error('json get failed'), 'not-valid-json{{{'],
        [new Error('del failed'), 1],
      ] as never);
      const result = await dequeue('q', 1);
      expect(result[0].error).toContain('JSON.GET error');
      expect(result[0].error).toContain('JSON parse error');
    });
  });
});
