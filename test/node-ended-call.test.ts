import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceAgent } from '../src/core/voice-agent';
import { MockLLM, MockSTT, MockTTS } from './helpers/mock-providers';

vi.mock('../src/utils/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));

const sdk = vi.hoisted(() => ({
  rooms: [] as any[],
  sources: [] as any[],
}));

vi.mock('@dtelecom/server-sdk-node', () => ({
  // Like the SDK's Room: `disconnected` is emitted once, by a leave from the node or by disconnect().
  Room: class {
    remoteParticipants = new Map();
    localParticipant = { async publishTrack() {}, unpublishTrack: vi.fn(async () => {}) };
    isConnected = false;
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor() { sdk.rooms.push(this); }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }
    private emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args); }
    async connect() { this.isConnected = true; }
    updateConnectionToken() {}
    endedByNode(reason: string) {
      this.isConnected = false;
      this.emit('disconnected', reason);
    }
    async disconnect() {
      if (!this.isConnected) return;
      this.isConnected = false;
      this.emit('disconnected', 'client_initiated');
    }
  },
  LocalAudioTrack: { createAudioTrack: () => ({}) },
  AudioSource: class {
    ready = true;
    destroyed = 0;
    framesAfterDestroy = 0;
    frames = 0;
    constructor() { sdk.sources.push(this); }
    async captureFrame() { this.frames++; if (this.destroyed) this.framesAfterDestroy++; }
    flush() {}
    destroy() { this.destroyed++; }
  },
  AudioFrame: class { constructor(..._args: unknown[]) {} },
  TrackSource: { MICROPHONE: 1 },
}));

afterEach(() => {
  vi.useRealTimers();
  sdk.rooms.length = 0;
  sdk.sources.length = 0;
});

async function startedAgent() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const agent = new VoiceAgent({ stt: new MockSTT(), tts: new MockTTS(), llm: new MockLLM(), instructions: 'test' });
  const reasons: string[] = [];
  agent.on('disconnected', (reason) => reasons.push(String(reason)));
  await agent.start({ room: 'demo', token: 'token', wsUrl: 'wss://node.example' });
  return { agent, reasons, room: sdk.rooms[0], source: sdk.sources[0] };
}

describe('a call ended by the media node', () => {
  it('stops the agent and frees its audio source', async () => {
    const { agent, reasons, room, source } = await startedAgent();
    room.endedByNode('participant_removed');
    await vi.advanceTimersByTimeAsync(0);

    expect(reasons).toEqual(['participant_removed']);
    expect(agent.running).toBe(false);
    expect(source.destroyed).toBe(1);

    // No keepalive silence into a call that is over.
    const frames = source.frames;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(source.frames).toBe(frames);
  });

  it('lets the app call stop() from its disconnected handler', async () => {
    const { agent, reasons, room, source } = await startedAgent();
    agent.on('disconnected', () => { void agent.stop(); });
    room.endedByNode('room_deleted');
    await vi.advanceTimersByTimeAsync(0);

    expect(reasons[0]).toBe('room_deleted');
    expect(agent.running).toBe(false);
    expect(source.destroyed).toBe(1);
  });
});

describe('a call ended by the app', () => {
  it('still reports client_initiated and then agent_stopped', async () => {
    const { agent, reasons, source } = await startedAgent();
    await agent.stop();

    expect(reasons).toEqual(['client_initiated', 'agent_stopped']);
    expect(source.destroyed).toBe(1);
  });
});
