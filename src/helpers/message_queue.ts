
import { randomBytes } from 'crypto';
import { redisClient } from './redis';

export interface EnqueueResponseStatus {
  jsonSet: string | object;
  listPush: number | object;
}

export interface EnqueueResponse {
  status?: EnqueueResponseStatus;
  entryKey: string;
  message: unknown;
  error?: string;
}

export interface DequeueResponse {
  uuid?: string;
  message?: unknown;
  error?: string;
}

export interface EnqueueOptions {
  queueKey: string;
  entryKey: string;
  uuid: string;
  message: unknown;
  inFront?: boolean;
}


export async function enqueue(queueKey: string, messages: unknown[], inFront = false, replayId?: string) {
  const responses: Array<EnqueueResponse> = [];
  for(const message of messages) {
    const uuid = randomBytes(8).toString('base64url');
    const entryKey = `${queueKey}-entry:${uuid}`;
    let status;
    try {
      status = await redisClient?.enqueue(queueKey, entryKey, uuid, JSON.stringify(message), inFront.toString(),
        ...replayId ? [replayId] : []);
    } catch(err) {
      responses.push({ entryKey, message, error: `${err}` });
      continue;
    }
    if(!status) {
      responses.push({ entryKey, message, error: `Enqueue Error - no response from server for ${entryKey}` });
    } else {
      responses.push({ entryKey,  message, status: { jsonSet: status[0], listPush: status[1] } });
    }
  }
  return responses;
}


export async function dequeue(queueKey: string, count: number, timeout?: number, signal?: AbortSignal): Promise<DequeueResponse[]> {
  const responses: DequeueResponse [] = [];
  
  if(count < 0) {
    try {
      count = await redisClient?.llen(queueKey) || 0;
    } catch {
      count = 0;
    }
  }

  while(count > 0 && !signal?.aborted) {
    let uuid: string | null = null;
    try {
      if(timeout === undefined || timeout < 0) {
        uuid = await redisClient?.rpop(queueKey) as string | null;
      } else {
        // BRPOP needs its own connection. Cancelling just the JS promise would
        // leave a Redis consumer behind that could steal a future song.
        const tempClient = redisClient?.duplicate();
        if(!tempClient) break;
        const disconnect = () => tempClient.disconnect();
        signal?.addEventListener('abort', disconnect, { once: true });
        try {
          if(signal) {
            // An interrupted BRPOP can remove a song before its reply reaches us.
            // Wait without changing the list, then claim on the shared connection.
            // Once RPOP starts, always finish reading and deleting that entry.
            const ready = await tempClient.blmove(queueKey, queueKey, 'RIGHT', 'RIGHT', timeout);
            if(ready && !signal.aborted) uuid = await redisClient!.rpop(queueKey);
          } else {
            const res = await tempClient.brpop(queueKey, timeout);
            if(res) uuid = res[1];
          }
        } finally {
          signal?.removeEventListener('abort', disconnect);
          if(!signal?.aborted) disconnect();
        }
      }
    } catch(err) {
      if(signal?.aborted) break;
      responses.push({ error: `${err}` });
      count--;
      continue;
    }
  
    if(!uuid) {
      break;
    }
  
    const entryKey = `${queueKey}-entry:${uuid}`;
    let res; 
    try {
      res = await redisClient?.multi()
        .call('JSON.GET', entryKey)
        .del(entryKey)
        .exec();
    } catch(err) {
      responses.push({
        uuid: uuid,
        error: `${err}`
      });
      count--;
      continue;
    }

    if(res) {
      const [jsonErr, jsonRes] = res[0];
      const delErr = res[1][0];
      let errorString = '';

      if(jsonErr) errorString += `dequeue JSON.GET error for entryKey ${entryKey} - ${jsonErr}\n`;
      if(delErr) errorString += `dequeue del error for entryKey ${entryKey} - ${delErr}`;

      let message;
      try {
        message = JSON.parse(jsonRes as string);
      } catch(parseErr) {
        const parseErrorString = `JSON parse error - ${parseErr}`;
        responses.push({ uuid, error: errorString === '' ? parseErrorString : `${errorString}\n${parseErrorString}` });
        count--;
        continue;
      }
      responses.push({
        uuid: uuid,
        message: message,
        error: errorString === '' ? undefined : errorString
      });
    } else {
      responses.push({
        uuid: uuid,
        error: 'Dequeue Error - no response from server'
      });
    }
    count--;
  }

  return responses;
}