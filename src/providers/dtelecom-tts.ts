/**
 * DtelecomTTS — real-time streaming TTS via dTelecom TTS server (realtime-tts-m2).
 *
 * Protocol:
 * - Connect to ws://<server>:<port> (address from options, no API key)
 * - Send config: {"config":{"voice":"af_heart","lang_code":"a","speed":1.0}}
 * - Send text: {"text":"Hello world"} — uses config defaults
 * - Send text with per-message override: {"text":"Hola","voice":"ef_dora","lang_code":"e","speed":1.0}
 * - Receive: {"type":"generating","text":"..."} then binary PCM16 48kHz chunks, then {"type":"done"}
 * - Cancel: {"type":"clear"} → {"type":"cleared"}
 *
 * Key differences from DeepgramTTS:
 * - Single WebSocket connection (not per-language pool)
 * - Per-message voice/language switching instead of separate connections
 * - Server outputs 48kHz PCM16 (resampled from Kokoro's native 24kHz)
 * - Uses legacy <lang> tags to route text segments to correct voice (same as DeepgramTTS)
 *
 * Two ways to authorise: a fixed `serverUrl` + `sessionKey` (x402), or `cloud`, a dTelecom Cloud
 * client. With `cloud`, the first connection opens a TTS session linked to the agent's WebRTC
 * session; characters are reserved before each text is sent, and the session is extended with
 * {"type":"extend","session_key":"..."} on the open socket.
 *
 * A session key serves one connection. After a disconnect, cloud mode opens a new session on the
 * next text; x402 mode asks `getSessionKey` for a new key, or fails the next text without it.
 */

import WebSocket from 'ws';
import type { CloudClient } from '@dtelecom/server-sdk-js';
import { CloudSpeechSession, type CloudTTSSessionOptions } from './cloud-speech-session';
import { toStreamUrl, type SessionKeyRefresh } from './stream-url';
import { parseLangSegments } from './deepgram-tts';
import type { TTSPlugin } from '../core/types';
import { createLogger } from '../utils/logger';

const log = createLogger('DtelecomTTS');
const CLEAR_TIMEOUT_MS = 5000;
// Eight 20 ms frames of 48 kHz mono PCM16, collected separately for each request.
const PREFILL_BYTES = 48_000 * 2 * 160 / 1000;

export interface VoiceConfig {
  voice: string;
  langCode: string;
}

export interface DtelecomTTSOptions {
  /** dTelecom Cloud client: opens and extends a TTS session. Instead of serverUrl + sessionKey. */
  cloud?: CloudClient;
  /** Cloud mode: how many characters each hold covers and when it is extended. */
  cloudSession?: CloudTTSSessionOptions;
  /** Server base URL, e.g. "https://tts-xxx.dtel.network" (x402) */
  serverUrl?: string;
  /** JWT session key from x402 gateway */
  sessionKey?: string;
  /**
   * x402 mode: returns a new session key for a reconnect (a key serves one connection). Without
   * it, a text after a lost connection fails.
   */
  getSessionKey?: () => Promise<SessionKeyRefresh>;
  /** Voice config per language: { en: { voice: "af_heart", langCode: "a" }, es: { voice: "ef_dora", langCode: "e" } } */
  voices: Record<string, VoiceConfig>;
  /** Default language code; the first language in `voices` when omitted */
  defaultLanguage?: string;
  /** Speech speed multiplier (default: 1.0) */
  speed?: number;
  /** Explicit opt-in to AudioSeal B. Default false; requires server support. */
  watermark?: boolean;
}

/** Per-request state for tracking an in-flight synthesis. */
interface FlushState {
  chunks: Buffer[];
  receivedBytes: number;
  done: boolean;
  cleared: boolean;
  cancelled: boolean;
  error: Error | null;
  wake: (() => void) | null;
  watermarkConfirmed: boolean;
}

export class DtelecomTTS implements TTSPlugin {
  private serverUrl: string;
  private sessionKey: string;
  private readonly cloud: CloudClient | undefined;
  private readonly cloudOptions: CloudTTSSessionOptions | undefined;
  private cloudSession: CloudSpeechSession | null = null;
  private cloudReady: Promise<void> | null = null;
  private webrtcSessionId: string | undefined;
  private readonly getSessionKey: (() => Promise<SessionKeyRefresh>) | undefined;
  /** x402 mode: the current key has opened a connection, so a reconnect needs a new one. */
  private keyUsed = false;
  private keyRefresh: Promise<void> | null = null;
  private readonly voices: Record<string, VoiceConfig>;
  private readonly defaultLang: string;
  private readonly speed: number;
  private readonly watermark: boolean;

  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private flushState: FlushState | null = null;
  private capabilities = new WeakMap<WebSocket, { ssml: boolean; watermark: boolean }>();

  /** Single WebSocket — pipeline must not prefetch TTS concurrently. */
  readonly sequential = true;

  /** Default language code for untagged text (e.g. 'en'). */
  get defaultLanguage(): string {
    return this.defaultLang;
  }

  constructor(options: DtelecomTTSOptions) {
    if (!options.cloud) {
      if (!options.serverUrl) {
        throw new Error('DtelecomTTS requires a serverUrl (or cloud)');
      }
      if (!options.sessionKey) {
        throw new Error('DtelecomTTS requires a sessionKey (or cloud)');
      }
    }
    if (!options.voices || Object.keys(options.voices).length === 0) {
      throw new Error('DtelecomTTS requires at least one voice config');
    }

    this.serverUrl = options.serverUrl ?? '';
    this.sessionKey = options.sessionKey ?? '';
    this.cloud = options.cloud;
    this.cloudOptions = options.cloudSession;
    this.getSessionKey = options.getSessionKey;
    this.voices = { ...options.voices };
    this.defaultLang = options.defaultLanguage ?? Object.keys(this.voices)[0];
    this.speed = options.speed ?? 1.0;
    if (options.watermark !== undefined && typeof options.watermark !== 'boolean') {
      throw new Error('watermark must be a boolean');
    }
    this.watermark = options.watermark === true;
  }

  /** Cloud mode: links the TTS session to the agent's WebRTC session. Called by VoiceAgent. */
  setWebRTCSessionId(sessionId: string): void {
    this.webrtcSessionId = sessionId;
  }

  /** Pre-connect WebSocket to TTS server. */
  async warmup(): Promise<void> {
    log.info('Warming up TTS connection...');
    const start = performance.now();
    try {
      await this.ensureConnection();
      if (this.watermark && this.ws) await this.requireCapabilities(this.ws, false);
      log.info(`TTS warmup complete in ${(performance.now() - start).toFixed(0)}ms`);
    } catch (err) {
      log.warn('TTS warmup failed (non-fatal):', err);
    }
  }

  /** Close WebSocket connection. In cloud mode the session ends too; later use opens a new one. */
  close(): void {
    this.cloudSession?.close();
    this.cloudSession = null;
    this.cloudReady = null;
    if (this.ws) {
      log.debug('Closing TTS WebSocket');
      this.ws.close();
      this.ws = null;
    }
    this.connectPromise = null;
    this.flushState?.wake?.();
    this.flushState = null;
  }

  /** Strip SSML lang tags from text for display/events. */
  cleanText(text: string): string {
    return parseLangSegments(text, this.defaultLang)
      .map((s) => s.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async *synthesize(text: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    if (signal?.aborted) return;

    const rawSegments = parseLangSegments(text, this.defaultLang);

    // Merge punctuation-only segments into the previous segment.
    // After <lang> tag splitting, trailing punctuation (e.g. "?" or ".") can end up
    // in its own segment. It belongs to the previous phrase for correct intonation.
    const segments: typeof rawSegments = [];
    for (const seg of rawSegments) {
      if (!seg.text.trim()) continue;
      if (!/\p{L}/u.test(seg.text) && segments.length > 0) {
        segments[segments.length - 1].text += seg.text;
      } else {
        segments.push(seg);
      }
    }

    // 200ms silence buffer for gaps between language switches
    // PCM16 48kHz mono: 48000 * 0.2 * 2 = 19200 bytes
    const silenceBytes = Math.round(48000 * 0.2) * 2;
    const silence = Buffer.alloc(silenceBytes);

    let prevLang: string | null = null;
    for (const segment of segments) {
      if (signal?.aborted) break;
      const lang = this.voices[segment.lang] ? segment.lang : this.defaultLang;

      // Insert silence when switching between languages
      if (prevLang !== null && lang !== prevLang) {
        yield silence;
      }
      prevLang = lang;

      yield* this.synthesizeSegment(lang, segment.text, signal);
    }
  }

  /** Forward one complete document unchanged, without local language pauses. */
  async *synthesizeSSML(ssml: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    yield* this.synthesizeSegment(this.defaultLang, ssml, signal, 'ssml');
  }

  private async requireCapabilities(ws: WebSocket, ssml: boolean, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('TTS request aborted');
    const cached = this.capabilities.get(ws);
    if (cached) {
      if (this.watermark && !cached.watermark) throw new Error('Server does not enable TTS watermarking');
      if (ssml && !cached.ssml) throw new Error('Server does not enable dtelecom-ssml-v1');
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        ws.off('message', onMessage);
        ws.off('close', onClose);
        ws.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve();
      };
      const onClose = () => finish(new Error('TTS disconnected during capability negotiation'));
      const onError = (error: Error) => finish(error);
      const onAbort = () => finish(new Error('TTS request aborted'));
      const onMessage = (data: WebSocket.RawData, binary: boolean) => {
        if (binary) return;
        let message: { type?: string; ssml_profiles?: unknown; watermark?: unknown; message?: string };
        try { message = JSON.parse(data.toString()); } catch { return; }
        if (message.type === 'error') return finish(new Error(message.message || 'TTS negotiation failed'));
        if (message.type !== 'capabilities') return;
        this.capabilities.set(ws, {
          watermark: message.watermark === true,
          ssml: Array.isArray(message.ssml_profiles) && message.ssml_profiles.includes('dtelecom-ssml-v1'),
        });
        if (this.watermark && message.watermark !== true) {
          return finish(new Error('Server does not enable TTS watermarking'));
        }
        finish(!ssml || (Array.isArray(message.ssml_profiles) && message.ssml_profiles.includes('dtelecom-ssml-v1'))
          ? undefined : new Error('Server does not enable dtelecom-ssml-v1'));
      };
      const timer = setTimeout(() => finish(new Error('Server did not confirm requested TTS capabilities')), 2000);
      ws.on('message', onMessage);
      ws.once('close', onClose);
      ws.once('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      try { ws.send(JSON.stringify({ type: 'capabilities' })); } catch (error) { finish(error as Error); }
    });
  }

  private async *synthesizeSegment(
    lang: string,
    text: string,
    signal?: AbortSignal,
    inputFormat: 'text' | 'ssml' = 'text',
  ): AsyncGenerator<Buffer> {
    if (signal?.aborted) return;

    await this.ensureConnection();
    if (signal?.aborted) return;
    // Cloud mode: extend before this text would pass the session's character limit.
    await this.cloudSession?.reserveCharacters(billableCharacters(text, inputFormat));
    if (signal?.aborted) return;

    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('dTelecom TTS WebSocket not connected');
    }

    if (inputFormat === 'ssml' || this.watermark) {
      await this.requireCapabilities(ws, inputFormat === 'ssml', signal);
      if (signal?.aborted) return;
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) throw new Error('TTS connection changed during capability negotiation');
    }

    // Cancel any stale in-flight generation
    if (this.flushState) {
      this.flushState.done = true;
      this.flushState.wake?.();
      ws.send(JSON.stringify({ type: 'clear' }));
      this.flushState = null;
    }

    const state: FlushState = { chunks: [], receivedBytes: 0, done: false, cleared: false, cancelled: false, error: null, wake: null, watermarkConfirmed: false };
    this.flushState = state;

    // Handle abort — send clear to cancel
    const onAbort = () => {
      state.cancelled = true;
      state.chunks.length = 0;
      state.done = true;
      state.wake?.();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'clear' }));
        } catch {
          // The stream cannot be safely reused if cancellation was not sent.
          ws.terminate();
        }
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    // Send text with per-message voice/language override
    const voiceConfig = this.voices[lang];
    const msg: Record<string, unknown> = { text };
    if (this.watermark) msg.watermark = true;
    if (inputFormat === 'ssml') msg.input_format = 'ssml';
    if (voiceConfig) {
      msg.voice = voiceConfig.voice;
      msg.lang_code = voiceConfig.langCode;
      msg.speed = this.speed;
    }
    log.info(`TTS send [${lang}]: voice=${voiceConfig?.voice ?? 'default'} lang_code=${voiceConfig?.langCode ?? 'default'} "${text.slice(0, 60)}"`)
    ws.send(JSON.stringify(msg));

    try {
      while (this.flushState === state && !signal?.aborted && !state.cleared) {
        if (state.error) throw state.error;

        // A successfully completed short utterance can play immediately.
        if (state.chunks.length > 0 && (state.receivedBytes >= PREFILL_BYTES || state.done)) {
          yield state.chunks.shift()!;
          continue;
        }

        if (state.done) break;

        // Wait for next chunk or done signal
        await new Promise<void>((resolve) => {
          state.wake = resolve;
        });
        state.wake = null;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      // Keep the old request attached until the server confirms its clear.
      // Otherwise its late PCM/cleared event can be assigned to the next text.
      if (state.cancelled) await this.waitForClear(ws, state);
      if (this.flushState === state) this.flushState = null;
    }
  }

  private async waitForClear(ws: WebSocket, state: FlushState): Promise<void> {
    if (state.cleared || ws.readyState !== WebSocket.OPEN) return;
    const timeout = setTimeout(() => {
      log.warn('TTS cancellation acknowledgement timed out; closing connection');
      state.error = new Error('TTS cancellation acknowledgement timed out');
      ws.terminate();
      state.wake?.();
    }, CLEAR_TIMEOUT_MS);
    try {
      while (!state.cleared && !state.error && ws.readyState === WebSocket.OPEN) {
        await new Promise<void>((resolve) => { state.wake = resolve; });
        state.wake = null;
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Cloud mode: opens a TTS session; a lost connection drops it, so the next one opens anew. */
  private ensureCloudSession(): Promise<void> {
    if (!this.cloud) return Promise.resolve();
    if (!this.cloudReady) {
      const voice = this.voices[this.defaultLang]?.voice;
      const session = new CloudSpeechSession({
        kind: 'tts',
        cloud: this.cloud,
        language: this.defaultLang,
        voice,
        tts: this.cloudOptions,
        onExtended: (sessionKey) => {
          this.sessionKey = sessionKey;
          if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'extend', session_key: sessionKey }));
          }
        },
        onError: (error) => log.error('Cloud TTS session extension failed:', error),
      });
      this.cloudReady = session.open(this.webrtcSessionId).then(() => {
        this.cloudSession = session;
        this.serverUrl = session.streamUrl;
        this.sessionKey = session.token;
      }, (err) => {
        this.cloudReady = null;
        throw err;
      });
    }
    return this.cloudReady;
  }

  /** Cloud mode: a session key serves one connection, so a lost connection ends its session. */
  private dropCloudSession(): void {
    if (!this.cloudSession) return;
    this.cloudSession.close();
    this.cloudSession = null;
    this.cloudReady = null;
  }

  /** x402 mode: a new key for the next connection, from getSessionKey. */
  private refreshSessionKey(): Promise<void> {
    if (!this.getSessionKey) {
      return Promise.reject(new Error(
        'dTelecom TTS connection lost: a session key serves one connection; pass getSessionKey to reconnect',
      ));
    }
    if (!this.keyRefresh) {
      this.keyRefresh = this.getSessionKey().then(({ sessionKey, serverUrl }) => {
        this.sessionKey = sessionKey;
        if (serverUrl) this.serverUrl = serverUrl;
        this.keyUsed = false;
      }).finally(() => {
        this.keyRefresh = null;
      });
    }
    return this.keyRefresh;
  }

  /** Ensure a WebSocket connection exists and is open. */
  private ensureConnection(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.cloud && !this.cloudSession) {
      return this.ensureCloudSession().then(() => this.ensureConnection());
    }
    if (!this.cloud && this.keyUsed) {
      return this.refreshSessionKey().then(() => this.ensureConnection());
    }

    // Deduplicate concurrent connection attempts
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let wsUrl: string;
      try {
        wsUrl = toStreamUrl(this.serverUrl);
      } catch (err) {
        this.connectPromise = null;
        reject(err);
        return;
      }

      log.debug(`Connecting to dTelecom TTS: ${wsUrl}`);

      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.on('open', () => {
        this.connectPromise = null;
        this.keyUsed = true;

        // Send initial config with session_key and default voice
        const defaultVoice = this.voices[this.defaultLang];
        const msg: Record<string, unknown> = {
          session_key: this.sessionKey,
        };
        if (defaultVoice) {
          msg.config = {
            voice: defaultVoice.voice,
            lang_code: defaultVoice.langCode,
            speed: this.speed,
          };
        }
        ws.send(JSON.stringify(msg));

        log.info('dTelecom TTS WebSocket connected');
        resolve();
      });

      ws.on('message', (data, isBinary) => {
        if (this.ws !== ws) return;
        const state = this.flushState;
        if (!state) return;

        if (isBinary) {
          if (state.cancelled) return;
          if (this.watermark && !state.watermarkConfirmed) {
            state.error = new Error('Server sent audio without confirming watermark activation');
            state.wake?.();
            ws.terminate();
            return;
          }
          // Binary frame = raw PCM16 48kHz audio (server resamples from Kokoro's 24kHz)
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          state.receivedBytes += buf.byteLength;
          state.chunks.push(buf);
          state.wake?.();
        } else {
          // Text frame = JSON control message
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'done') {
              state.done = true;
              state.wake?.();
            } else if (msg.type === 'cleared') {
              state.cleared = true;
              state.done = true;
              state.wake?.();
            } else if (msg.type === 'generating') {
              state.watermarkConfirmed = msg.watermark === 'active';
              if (this.watermark) {
                if (!state.watermarkConfirmed) {
                  state.error = new Error('Server did not confirm watermark activation');
                  state.wake?.();
                  ws.terminate();
                  return;
                }
                log.info('TTS watermark=active (AudioSeal B)');
              }
              log.debug(`TTS generating: "${(msg.text as string)?.slice(0, 40)}"`);
            } else if (msg.type === 'error') {
              const errorMsg = (msg.message as string) || 'Unknown TTS error';
              log.error(`dTelecom TTS error: ${errorMsg}`);
              state.error = new Error(errorMsg);
              state.wake?.();
            }
          } catch {
            log.warn('Failed to parse dTelecom TTS message');
          }
        }
      });

      ws.on('error', (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        log.error('dTelecom TTS WebSocket error:', error);
        if (this.ws === ws) {
          const state = this.flushState;
          if (state) {
            state.error = error;
            state.wake?.();
          }
          this.ws = null;
          this.connectPromise = null;
          this.dropCloudSession();
        }
        reject(error);
      });

      ws.on('close', (code, reason) => {
        log.debug(`dTelecom TTS WebSocket closed: ${code} ${reason.toString()}`);
        if (this.ws === ws) {
          this.ws = null;
          this.connectPromise = null;
          this.dropCloudSession();
          const state = this.flushState;
          if (state) {
            if (!state.done && !state.error) state.error = new Error('TTS disconnected before synthesis completed');
            state.done = true;
            state.wake?.();
          }
        }
      });
    });

    return this.connectPromise;
  }
}

/** Characters the server counts for a text: Unicode code points, plain text trimmed. */
function billableCharacters(text: string, inputFormat: 'text' | 'ssml'): number {
  return Array.from(inputFormat === 'ssml' ? text : text.trim()).length;
}
