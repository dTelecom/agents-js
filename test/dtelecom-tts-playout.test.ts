import { once } from 'events';
import { describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { DtelecomTTS } from '../src/providers/dtelecom-tts';

async function fixture() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const tts = new DtelecomTTS({
    serverUrl: `http://127.0.0.1:${address.port}`, sessionKey: 'test',
    voices: { en: { voice: 'M5', langCode: 'en' } },
  });
  const connected = once(server, 'connection').then(async ([ws]) => {
    await once(ws, 'message'); // Session configuration, before the first synthesis request.
    return ws as WebSocket;
  });
  await tts.warmup();
  const ws = await connected;
  return { tts, ws, async close() {
    tts.close();
    ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

async function receivedByClient(ws: WebSocket) {
  const ack = once(ws, 'pong');
  ws.ping();
  await ack;
}

describe('dTelecom TTS playout', () => {
  it('buffers 160 ms of PCM per request, preserves chunk order and flushes short speech on done', async () => {
    const f = await fixture();
    try {
      for (const short of [false, true]) {
        const received: Buffer[] = [];
        const requested = once(f.ws, 'message');
        const playback = (async () => {
          for await (const data of f.tts.synthesize('Speak')) received.push(data);
        })();
        await requested;
        const packets = [Buffer.alloc(6000, 1), Buffer.alloc(short ? 600 : 9358, 2)];
        for (const packet of packets) f.ws.send(packet);
        await receivedByClient(f.ws);
        expect(received).toHaveLength(0);
        if (!short) {
          packets.push(Buffer.alloc(2, 3)); // Cross 15,360 bytes before EOF.
          f.ws.send(packets[2]);
          await receivedByClient(f.ws);
          expect(received).toEqual(packets);
          packets.push(Buffer.alloc(80, 4));
          f.ws.send(packets[3]);
        }
        f.ws.send(JSON.stringify({ type: 'done' }));
        await playback;
        expect(received).toEqual(packets);
      }
    } finally { await f.close(); }
  });

  it.each(['error', 'disconnect'])('discards the partial reserve on %s', async failure => {
    const f = await fixture();
    try {
      const stream = f.tts.synthesize('Interrupted synthesis');
      const requested = once(f.ws, 'message');
      const result = expect(stream.next()).rejects.toThrow(failure === 'error' ? /synthesis failed/ : /disconnected/);
      await requested;
      f.ws.send(Buffer.alloc(1920));
      await receivedByClient(f.ws);
      if (failure === 'error') f.ws.send(JSON.stringify({ type: 'error', message: 'synthesis failed' }));
      else f.ws.close();
      await result;
    } finally { await f.close(); }
  });
});
