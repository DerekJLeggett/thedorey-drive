/**
 * The drive's spoken battle assistant, running on the user's own machine.
 *
 * A driver can press Voice (or V) and ask about the fight without looking away
 * from the road: "how much paint have I got", "who's near me", "who hit me",
 * "is the phoenix up". The answer is arithmetic over the room's own snapshot
 * (`battle-voice.util`), so it costs no model turn and cannot invent a fact the
 * scoreboard disagrees with.
 *
 * Speech never leaves the tab. In a browser, the microphone is captured here
 * and transcribed by Whisper running in the page through Transformers.js
 * (WASM, threaded when the page is cross-origin isolated); the answer is spoken
 * by an on-device OS voice. The models are fetched once and cached by the
 * browser. Inside the desktop shell, the microphone and speaker belong to the
 * app: its whisper install transcribes the same 16 kHz PCM, and its TTS speaks.
 *
 * Hands-free differs by home for the same reason. The app already runs a
 * "Hey Dorey" wake-word loop in its global assistant, which routes battle
 * questions into this page; the hosted page runs its own local loop — an
 * energy VAD cuts utterances out of the mic stream and the same on-device
 * Whisper hears them.
 */
import { Injectable, effect, inject, signal } from '@angular/core';

import { isBossId } from '../components/drive/boss-model';
import { NativeBridgeService } from './native-bridge.service';
import { MultiplayerService } from './multiplayer.service';
import {
  battleAnswer,
  battleName,
  parseBattleIntent,
  foeAlert,
  taggedAlert,
} from './battle-voice.util';
import type { BattleState } from './battle-voice.util';
import { isSleepPhrase, stripWakePhrase, wakeGreeting } from './voice-wake';
import { EnergyVad } from './voice-vad';
import type { Utterance } from './voice-vad';

/** Alerts are on unless this is '0'; the choice is per browser, like the drive's own. */
const MUTED_KEY = 'thedorey.drive.battle.voice';
/** A question clip is this long; the local model transcribes fixed audio well. */
const QUESTION_MS = 6_000;
/** The shell's whisper and the local model both want 16 kHz mono. */
const SAMPLE_RATE = 16_000;
/** The small English Whisper; about 40 MB once, then cached. */
// The onnx-community export's decoder graph is rejected by ORT-web (a
// subgraph returns the outer-scope "logits" directly), so use the export the
// browser Whisper demo ships with.
const MODEL = 'Xenova/whisper-tiny.en';
/** Two alerts closer than this are one event to a driver. */
const ALERT_GAP_MS = 4_000;
/** How long a bare "Hey Dorey" keeps the next utterance a command. */
const AWAKE_WINDOW_MS = 20_000;
/** A spoken answer can be at most this long, and still be fresh in the air. */
const ECHO_TAIL_MS = 12_000;

type LocalAsrOutput = { text?: string } | Array<{ text?: string }>;
type LocalAsr = (
  audio: Float32Array,
  options?: Record<string, unknown>,
) => Promise<LocalAsrOutput>;

interface QuestionClip {
  /** 16-bit little-endian mono PCM, for the shell's transcribe command. */
  pcm: string;
  /** The same audio as samples, for the in-page model. */
  samples: Float32Array;
  rate: number;
}

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTED_KEY) === '0';
  } catch {
    return false;
  }
}

function audioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const scope = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

/** Base64 for a byte array, in chunks a call stack can take. */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** Linear resample; the models only take 16 kHz of a 44.1/48 kHz capture. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to || !input.length) {
    return input;
  }
  const ratio = from / to;
  const length = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const fraction = position - left;
    output[index] = input[left] + (input[right] - input[left]) * fraction;
  }
  return output;
}

/** 16-bit little-endian mono PCM, as the shell's transcribe command takes it. */
function pcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return toBase64(new Uint8Array(pcm.buffer));
}

function mergeChunks(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

@Injectable({ providedIn: 'root' })
export class BattleVoiceService {
  private readonly multiplayer = inject(MultiplayerService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly desktop = this.bridge.isDesktop;
  private readonly micAvailable =
    typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  /** Whether a question can be heard here at all. */
  readonly canAsk = signal(this.micAvailable);
  readonly listening = signal(false);
  readonly transcribing = signal(false);
  /** 0..100 while the on-device model downloads; null when it is not. */
  readonly modelProgress = signal<number | null>(null);
  readonly lastHeard = signal('');
  readonly lastAnswer = signal('');
  readonly alertsMuted = signal(readMuted());
  /**
   * The hosted page's hands-free loop. The desktop app does not need one: its
   * global "Hey Dorey" assistant already owns the microphone there, and battle
   * questions are routed into this page (see `voice-battle-question`).
   */
  readonly handsFree = signal(false);
  readonly canListen = signal(!this.desktop && this.micAvailable);

  private localAsr: Promise<LocalAsr> | null = null;
  private lastAnswerText = '';
  private lastAlertAtMs = 0;
  private lastSpokeAtMs = 0;
  private seeded = false;
  private lastSplatId = 0;
  private foeWasAloft = false;
  /** The last monster seen, so a fall can name it after its row is gone. */
  private foeName = 'The monster';

  private handsFreeStream: MediaStream | null = null;
  private handsFreeContext: AudioContext | null = null;
  private handsFreeProcessor: ScriptProcessorNode | null = null;
  private handsFreeSink: GainNode | null = null;
  private handsFreeVad: EnergyVad | null = null;
  private handsFreeBusy = false;

  constructor() {
    // The desktop shell's global assistant hears "Hey Dorey" with its own
    // whisper loop and dispatches the words it stripped here.
    if (typeof window !== 'undefined') {
      window.addEventListener('voice-battle-question', this.onGlobalQuestion);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this.stopHandsFree();
        }
      });
    }

    // The room's splats are the whole alert story: a fresh hit on THIS car is
    // "tagged", and a hit that takes the last paint is "wrecked". Seeded on
    // join so the room's 2.5 s of remembered history is not announced as news.
    effect(() => {
      const selfId = this.multiplayer.playerId();
      const splats = this.multiplayer.splats();
      const players = this.multiplayer.players();
      const self = this.multiplayer.self();

      if (!selfId) {
        this.seeded = false;
        this.foeWasAloft = false;
        return;
      }

      if (!this.seeded) {
        this.seeded = true;
        this.lastSplatId = splats.reduce((best, splat) => Math.max(best, splat.id), 0);
        this.foeWasAloft = players.some((player) => isBossId(player.id));
        return;
      }

      const fresh = splats.filter((splat) => splat.id > this.lastSplatId);
      if (fresh.length) {
        this.lastSplatId = fresh.reduce(
          (best, splat) => Math.max(best, splat.id),
          this.lastSplatId,
        );
        const tagged = fresh.filter((splat) => splat.victim === selfId).pop();
        if (tagged) {
          this.announce(
            taggedAlert(this.nameOf(tagged.shooter), Math.max(0, Math.round(self?.health ?? 0))),
          );
        }
      }

      const foe = players.find((player) => isBossId(player.id));
      const aloft = foe !== null;
      if (foe) {
        this.foeName = foe.name;
      }
      if (aloft !== this.foeWasAloft) {
        this.foeWasAloft = aloft;
        this.announce(foeAlert(aloft, this.foeName));
      }
    });
  }

  /**
   * Fetch and load the speech model before anybody asks.
   *
   * The first question otherwise pays the whole download inside the press —
   * 20.5 s cold in a browser, measured 2026-12-07 — so a page starts it when a
   * player joins a room, while they are still reading the lobby. Nothing is
   * heard and nothing is sent: this only fetches weights the browser caches and
   * builds the pipeline, and `modelProgress` is what a page shows meanwhile.
   */
  warm(): void {
    if (this.desktop || !this.micAvailable) {
      return;
    }
    void this.ensureTranscriber().catch(() => {
      // A press will try again and say what failed; a prefetch that fails while
      // nobody is asking is not worth speaking.
    });
  }

  /** A press of the Voice button: listen once, answer once. */
  async ask(): Promise<void> {
    if (this.listening() || this.transcribing()) {
      return;
    }
    this.lastHeard.set('');
    this.stopSpeaking();
    // One microphone: a single question takes over from the continuous loop.
    this.stopHandsFree();
    if (this.desktop) {
      await this.askTheShell();
      return;
    }
    await this.askLocally();
  }

  /** Alerts on/off, spoken so a press confirms itself. */
  toggleAlerts(): void {
    this.setMuted(!this.alertsMuted());
  }

  /** The hosted page's local "Hey Dorey" loop, on demand and never by default. */
  async toggleHandsFree(): Promise<void> {
    if (this.handsFree()) {
      this.stopHandsFree('Hands-free off.');
      return;
    }
    if (this.desktop) {
      this.speakAnswer(
        'Say “Hey Dorey” to the app’s own assistant, then your battle question.',
      );
      return;
    }
    await this.startHandsFree();
  }

  speak(text: string): void {
    this.lastSpokeAtMs = Date.now();
    if (this.desktop) {
      void this.bridge.speakText(text);
      return;
    }
    if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 1.05;
    // Prefer a voice the OS owns: Chrome's "Google" voices are network-backed,
    // and a battle callout must not need the cloud to be heard.
    const local = speechSynthesis
      .getVoices()
      .find((voice) => voice.localService && voice.lang.toLowerCase().startsWith('en'));
    if (local) {
      utterance.voice = local;
    }
    speechSynthesis.cancel();
    speechSynthesis.speak(utterance);
  }

  stopSpeaking(): void {
    if (this.desktop) {
      void this.bridge.stopSpeaking();
      return;
    }
    if (typeof speechSynthesis !== 'undefined') {
      speechSynthesis.cancel();
    }
  }

  private setMuted(muted: boolean): void {
    this.alertsMuted.set(muted);
    try {
      localStorage.setItem(MUTED_KEY, muted ? '0' : '1');
    } catch {
      // Private mode: the choice just does not survive a reload.
    }
    this.speakAnswer(muted ? 'Alerts off.' : 'Alerts on.');
  }

  /**
   * The in-page Whisper, loaded once and kept for the life of the tab.
   *
   * The model weights come from the Hugging Face Hub on first use and are
   * cached by the browser; the audio itself is only ever in this page's memory.
   */
  private ensureTranscriber(): Promise<LocalAsr> {
    if (!this.localAsr) {
      this.localAsr = (async () => {
        const mod = await import('@huggingface/transformers');
        mod.env.allowLocalModels = false;
        const progress = (event: { status?: string; progress?: number }): void => {
          if (event?.status === 'progress' && typeof event.progress === 'number') {
            this.modelProgress.set(Math.round(event.progress));
          } else if (event?.status === 'ready') {
            this.modelProgress.set(null);
          }
        };
        // This export has no fp16 weights, so WASM q8 is the only build.
        const attempts: Array<{ device: 'wasm'; dtype: 'q8' }> = [
          { device: 'wasm', dtype: 'q8' },
        ];
        let lastError: unknown = null;
        for (const attempt of attempts) {
          try {
            const asr = await mod.pipeline('automatic-speech-recognition', MODEL, {
              ...attempt,
              progress_callback: progress,
            });
            return asr as unknown as LocalAsr;
          } catch (error) {
            lastError = error;
          }
        }
        throw lastError ?? new Error('no speech model could be loaded');
      })().catch((error) => {
        this.localAsr = null;
        this.modelProgress.set(null);
        throw error;
      });
    }
    return this.localAsr;
  }

  private async transcribe(samples: Float32Array): Promise<string> {
    const asr = await this.ensureTranscriber();
    const output = await asr(samples, { sampling_rate: SAMPLE_RATE });
    const text = Array.isArray(output) ? (output[0]?.text ?? '') : (output?.text ?? '');
    return text.trim();
  }

  private async askLocally(): Promise<void> {
    this.listening.set(true);
    const clip = await this.recordQuestion();
    this.listening.set(false);
    if (!clip) {
      this.speakAnswer('I could not open the microphone.');
      return;
    }
    this.transcribing.set(true);
    try {
      // A first press pays the model download; say so on screen, not aloud.
      if (!this.localAsr) {
        this.lastAnswer.set('Loading the on-device voice model (about 40 MB, once)…');
      }
      const heard = await this.transcribe(clip.samples);
      this.transcribing.set(false);
      if (heard) {
        this.handle(heard);
      } else {
        this.speakAnswer('I heard nothing. Press Voice and speak.');
      }
    } catch (error) {
      this.transcribing.set(false);
      console.error('Battle voice model:', error);
      const reason = (error instanceof Error ? error.message : String(error ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);
      this.speakAnswer(
        reason
          ? `The on-device model could not run — ${reason}.`
          : 'The on-device model could not run in this browser.',
      );
    }
  }

  private async askTheShell(): Promise<void> {
    this.listening.set(true);
    const clip = await this.recordQuestion();
    this.listening.set(false);
    if (!clip) {
      this.speakAnswer('I could not open the microphone.');
      return;
    }
    this.transcribing.set(true);
    try {
      const heard = (await this.bridge.sttTranscribeAudio(clip.pcm, clip.rate)).trim();
      this.transcribing.set(false);
      if (heard) {
        this.handle(heard);
      } else {
        this.speakAnswer('I heard nothing. Press Voice and speak.');
      }
    } catch (error) {
      this.transcribing.set(false);
      const reason = (error instanceof Error ? error.message : String(error ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);
      this.speakAnswer(
        reason
          ? `I could not hear that — ${reason}.`
          : 'I could not hear that. The shell’s speech-to-text is not answering.',
      );
    }
  }

  /** Record a fixed-length question and return it as 16 kHz PCM and samples. */
  private async recordQuestion(): Promise<QuestionClip | null> {
    const Ctor = audioContextCtor();
    if (!this.micAvailable || !Ctor) {
      return null;
    }
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let sink: GainNode | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      context = new Ctor();
      await context.resume();
      source = context.createMediaStreamSource(stream);
      processor = context.createScriptProcessor(4096, 1, 1);
      const chunks: Float32Array[] = [];
      processor.onaudioprocess = (event) => {
        chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      sink = context.createGain();
      sink.gain.value = 0;
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);

      await new Promise((resolve) => setTimeout(resolve, QUESTION_MS));
      const rate = context.sampleRate;

      source.disconnect();
      processor.disconnect();
      sink.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      await context.close();

      if (!chunks.length) {
        return null;
      }
      const samples = resample(mergeChunks(chunks), rate, SAMPLE_RATE);
      return { pcm: pcm16Base64(samples), samples, rate: SAMPLE_RATE };
    } catch {
      return null;
    } finally {
      try {
        source?.disconnect();
        processor?.disconnect();
        sink?.disconnect();
        stream?.getTracks().forEach((track) => track.stop());
        if (context && context.state !== 'closed') {
          void context.close();
        }
      } catch {
        // Cleanup is best-effort; the message already says what failed.
      }
    }
  }

  /**
   * The local hands-free loop: capture, cut utterances with the energy VAD,
   * and send each one through the same in-page Whisper. The wake phrase still
   * gates the answer, so the microphone hearing the engine does nothing.
   */
  private async startHandsFree(): Promise<void> {
    const Ctor = audioContextCtor();
    if (!Ctor || !this.micAvailable) {
      this.speakAnswer('No microphone is available, so hands-free is off.');
      return;
    }
    this.handsFree.set(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const context = new Ctor();
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      const vad = new EnergyVad({ maxMs: 10_000 });

      processor.onaudioprocess = (event) => {
        if (this.handsFreeBusy || !this.handsFree()) {
          return;
        }
        const chunk = new Float32Array(event.inputBuffer.getChannelData(0));
        const utterance = vad.push(chunk, performance.now());
        if (utterance) {
          void this.hearLocally(utterance, context.sampleRate);
        }
      };
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);

      this.handsFreeStream = stream;
      this.handsFreeContext = context;
      this.handsFreeProcessor = processor;
      this.handsFreeSink = sink;
      this.handsFreeVad = vad;
      this.speakAnswer('Hands-free on. Say “Hey Dorey”, then your question.');
    } catch {
      this.stopHandsFree();
      this.speakAnswer('The microphone could not be opened, so hands-free is off.');
    }
  }

  private async hearLocally(utterance: Utterance, rate: number): Promise<void> {
    if (this.handsFreeBusy) {
      return;
    }
    this.handsFreeBusy = true;
    this.transcribing.set(true);
    try {
      const samples = resample(mergeChunks(utterance.chunks), rate, SAMPLE_RATE);
      if (samples.length < SAMPLE_RATE * 0.3) {
        return;
      }
      const heard = await this.transcribe(samples);
      this.transcribing.set(false);
      if (heard) {
        this.routeWakeWord(heard);
      }
    } catch (error) {
      this.transcribing.set(false);
      const reason = (error instanceof Error ? error.message : String(error ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      this.stopHandsFree(
        reason
          ? `Hands-free stopped — ${reason}.`
          : 'Hands-free stopped because the on-device model failed.',
      );
    } finally {
      this.handsFreeBusy = false;
    }
  }

  private stopHandsFree(message?: string): void {
    const wasOn = this.handsFree();
    this.handsFree.set(false);
    this.handsFreeVad?.reset();
    this.handsFreeVad = null;
    try {
      this.handsFreeProcessor?.disconnect();
      this.handsFreeSink?.disconnect();
      this.handsFreeStream?.getTracks().forEach((track) => track.stop());
      if (this.handsFreeContext && this.handsFreeContext.state !== 'closed') {
        void this.handsFreeContext.close();
      }
    } catch {
      // Already torn down.
    }
    this.handsFreeProcessor = null;
    this.handsFreeSink = null;
    this.handsFreeStream = null;
    this.handsFreeContext = null;
    this.handsFreeBusy = false;
    if (message && wasOn) {
      this.speakAnswer(message);
    }
  }

  /**
   * The wake gate, as the hosted page hears it: the phrase must be said, or the
   * window it opened must still be warm, for a question to be answered.
   */
  private routeWakeWord(text: string): void {
    if (this.echoesAnswer(text)) {
      return;
    }
    const now = Date.now();
    const match = stripWakePhrase(text);
    if (match.woken) {
      this.awakeUntilMs = now + AWAKE_WINDOW_MS;
      if (match.rest) {
        this.handle(match.rest);
      } else {
        this.speakAnswer(wakeGreeting(''));
      }
      return;
    }
    if (this.awakeUntilMs <= now) {
      return;
    }
    if (isSleepPhrase(text)) {
      this.awakeUntilMs = 0;
      this.speakAnswer('Sleeping. Say “Hey Dorey” to wake me.');
      return;
    }
    this.awakeUntilMs = now + AWAKE_WINDOW_MS;
    this.handle(text);
  }

  private awakeUntilMs = 0;

  /** The global assistant's routed battle question (desktop hands-free). */
  private readonly onGlobalQuestion = (event: Event): void => {
    const heard = (event as CustomEvent<{ transcript?: string }>).detail?.transcript ?? '';
    if (!heard || this.echoesAnswer(heard)) {
      return;
    }
    this.handle(heard);
  };

  private handle(heard: string): void {
    this.lastHeard.set(heard);
    // A spoken question may still carry its wake phrase ("hey dorey, how much
    // paint"), and the parsers want the question, not the address.
    const match = stripWakePhrase(heard);
    const words = match.woken && match.rest ? match.rest : heard;
    const intent = parseBattleIntent(words);
    if (intent === 'quiet') {
      this.setMuted(true);
      return;
    }
    if (intent === 'alerts-on') {
      this.setMuted(false);
      return;
    }
    if (intent === 'repeat') {
      this.speakAnswer(this.lastAnswerText || 'Nothing to repeat yet.');
      return;
    }
    const answer =
      battleAnswer(intent, this.battleState()) ??
      'I did not catch a battle question. Try status, or who is near.';
    this.speakAnswer(answer);
  }

  private speakAnswer(text: string): void {
    this.lastAnswerText = text;
    this.lastAnswer.set(text);
    this.speak(text);
  }

  /** An automatic callout, unless alerts are off or the last one was a moment ago. */
  private announce(text: string): void {
    if (this.alertsMuted()) {
      return;
    }
    const now = Date.now();
    if (now - this.lastAlertAtMs < ALERT_GAP_MS) {
      return;
    }
    this.lastAlertAtMs = now;
    this.lastAnswerText = text;
    this.lastAnswer.set(text);
    this.speak(text);
  }

  /**
   * Is this transcript just the answer still in the air?
   *
   * An always-on microphone hears the speaker, and an answer that names the
   * monster would otherwise ask about it again for ever. A generous tail plus
   * the words themselves: a real follow-up seconds later is still answered.
   */
  private echoesAnswer(heard: string): boolean {
    if (Date.now() - this.lastSpokeAtMs > ECHO_TAIL_MS) {
      return false;
    }
    const clean = (text: string): string =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const said = clean(heard);
    const answer = clean(this.lastAnswerText);
    return said.length > 6 && answer.includes(said);
  }

  private nameOf(id: string): string {
    return battleName(this.battleState(), id);
  }

  private battleState(): BattleState {
    return {
      selfId: this.multiplayer.playerId(),
      players: this.multiplayer.players(),
      splats: this.multiplayer.splats(),
    };
  }
}
